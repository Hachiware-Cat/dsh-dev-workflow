/**
 * dsh-dev-workflow — **`relay_spawn` 工具**(DSH 0.2.2:subagent 树 + 任务板)。
 *
 * `relay action=kickoff` 复用本模块的 `spawnRole` —— 派角色的链路只有一条,
 * 免得两条路各写一遍、其中一条忘了挂闸门(那正是只读边界最容易漂移的地方)。
 *
 * 0.2.2 的契约:
 *   · 角色 = `subagents.startActivation(spec)` 派出的**同一棵 subagent 树**里的会话;
 *     `spec` 是扁平形状(`parent`/`prompt`/`agentOptions` 在顶层),没有 `request` 包装;
 *   · 子会话 `cwd` 显式给项目根(旧实现继承父 cwd,导致技能可见性/根解析各种绕);
 *   · 只读加固 = 子 agent 自己作用域上**逐名** `restrict({deny:[name]})` + `guard(prefix)` +
 *     执行期反查(三层各自在回执里自证);
 *   · Agent Teams 任务板:派角色前建任务、派成功后 reassign 给子会话;Team 未启用则跳过,
 *     绝不替用户打开。
 *
 * 需求确认门:生产角色**首次**入场处拦下,`deferred` **不是失败**。
 */

import {
  READONLY_ALLOW,
  READONLY_UNSAFE_ALLOW,
  READONLY_DENY,
  READONLY_SPAWN_DENY,
  READONLY_WRITE_GRANTS,
  ACTIVE_REL,
} from './constants.js'
import {
  makeTS,
  roleOf,
  requirementGatedRole,
  requirementStateText,
  sha256Hex,
  canonicalRoot,
  versionWarnLines,
  ROOT_PROP,
} from './utils.js'
import { effectiveWriteIsolation } from './write-guard.js'
import { allocateSubagentName, rootTagFor } from './delivery.js'
import {
  approvalCoversCycle,
  bindingCycleId,
  cycleChangedText,
  cycleLabel,
  cycleOf,
} from './requirement-cycle.js'

/** 项目根标记(`[wf:<rootSha8>]`),用于任务/日志归属,不再当 Team 名字池。 */
export function rootTagMarker(root) {
  let s = String(root === undefined || root === null ? '' : root).trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (/^[A-Za-z]:\//.test(s)) s = s[0].toLowerCase() + s.slice(1)
  try { return `[wf:${sha256Hex(s).slice(0, 8)}]` } catch { return '' }
}

/** 只有真 signal 才喂给服务。 */
export function isRealSignal(s) {
  return !!s && typeof s.addEventListener === 'function' && typeof s.aborted === 'boolean'
    && !!s.constructor && s.constructor.name === 'AbortSignal'
}

/** 拿一个真 signal;拿不到返回 undefined(调用方如实拒绝,不喂假的)。 */
export function realSignal(preferred) {
  if (isRealSignal(preferred)) return preferred
  try {
    if (typeof AbortController === 'function') return new AbortController().signal
  } catch { /* ignore */ }
  return undefined
}

// ── 只读白名单口径(WP-03 / A-04) ───────────────────────────────────────────

/**
 * 归一化**只读例外逃生口**名单(不传 = 空,未知工具默认拒绝)。
 *
 * 每个 source 可以是数组,也可以是对象(cfg / profiles.json 原始对象):
 * 对象只认 `readonlyUnsafeAllow` 与 `READONLY_UNSAFE_ALLOW` 两个键。
 * 只接受非空字符串并去重;数字/对象/空白一律忽略(不猜、不强制转字符串)。
 *
 * @param {...(string[]|object)} sources
 * @returns {string[]}
 */
export function normalizeReadonlyUnsafeAllow(...sources) {
  const out = []
  const add = (v) => {
    if (!Array.isArray(v)) return
    for (const x of v) {
      if (typeof x !== 'string') continue
      const n = x.trim()
      if (n !== '' && out.indexOf(n) === -1) out.push(n)
    }
  }
  for (const src of sources) {
    if (Array.isArray(src)) add(src)
    else if (src && typeof src === 'object') {
      add(src.readonlyUnsafeAllow)
      add(src.READONLY_UNSAFE_ALLOW)
    }
  }
  return out
}

/**
 * 执行期判定:**白名单内放行;白名单外只有用户显式列进例外才放行**。
 * 空名字按"不在名单"拒绝(fail-closed)。
 */
export function isReadonlyToolAllowed(name, unsafeAllow) {
  const nm = String(name === undefined || name === null ? '' : name).trim()
  if (nm === '') return false
  if (READONLY_ALLOW.indexOf(nm) !== -1) return true
  if (!Array.isArray(unsafeAllow)) return false
  for (const x of unsafeAllow) {
    if (typeof x === 'string' && x.trim() === nm) return true
  }
  return false
}

/**
 * 只读加固**失败重试队列**(B-03)。
 *
 * `installReadonly` 发现子会话还没上线 / 两层都失败时,把 `{readonly, retry}` 放进这里;
 * `agent/created` 与每次 `tools/execute` 前调用 `retryFor()` 再试 —— **只有成功才从队列移除**,
 * 失败会累计 `retry.attempts/lastError/lastAt` 并保留,避免"记一次 already 就永远不再装"。
 *
 * 队列不直接维护"哪层失败"的细节:那是 `applyReadonlyTo` 的返回值;队列只负责
 * "在窗口期内反复给机会,且失败可观察"。
 *
 * @param {object} deps
 * @param {(ag:object, info:object)=>object} deps.apply - 真正装加固的函数(返回 `{ok,why,retry?}`)。
 * @param {object} [deps.logger] - `logger.error` 存在的宿主日志。
 * @param {number} [deps.ttlMs] - 窗口期(默认 5 分钟)。
 * @param {()=>number} [deps.now] - 注入时钟(测试用)。
 * @param {string} [deps.label] - 日志里的来源标签。
 */
export function createReadonlyRetryQueue(deps = {}) {
  const ttlMs = Number(deps.ttlMs) > 0 ? Number(deps.ttlMs) : 5 * 60 * 1000
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const apply = typeof deps.apply === 'function' ? deps.apply : () => ({ ok: false, why: 'apply 未配置' })
  const logger = deps.logger || null
  const label = String(deps.label || 'readonly')
  /** @type {Map<string, object>} */
  const pending = new Map()

  function logError(message) {
    try { if (logger && typeof logger.error === 'function') logger.error(message) } catch { /* 日志失败不影响重试 */ }
  }

  /** 记住一个待加固会话;已存在时保留旧的 retry 状态(回执/日志能看到累计重试)。 */
  function expect(childId, info) {
    const id = String(childId === undefined || childId === null ? '' : childId)
    if (id === '') return false
    const prev = pending.get(id) || null
    const next = Object.assign({}, prev || {}, info || {}, { at: now() })
    if (prev && prev.retry && (!info || !info.retry)) next.retry = prev.retry
    if (!next.retry || typeof next.retry !== 'object') {
      next.retry = { attempts: 0, retries: 0, lastError: '', lastAt: '', applied: false, deferred: false }
    }
    pending.set(id, next)
    return true
  }

  function info(childId) {
    const id = String(childId === undefined || childId === null ? '' : childId)
    return id === '' ? null : (pending.get(id) || null)
  }

  function isPending(childId) {
    const id = String(childId === undefined || childId === null ? '' : childId)
    return id !== '' && pending.has(id)
  }

  /** 清理超窗口期条目;返回清理数量。 */
  function sweep() {
    const at = now()
    let removed = 0
    for (const [id, item] of pending) {
      if (at - Number((item && item.at) || 0) > ttlMs) { pending.delete(id); removed += 1 }
    }
    return removed
  }

  /**
   * 对已上线的子 agent 再试一次。
   * @returns {{attempted:boolean, ok:boolean, pending:boolean, why:string, retry?:object, result?:object}}
   */
  function retryFor(ag, via) {
    const id = String((ag && ag.id) || '')
    if (id === '') return { attempted: false, ok: false, pending: false, why: 'no-agent-id' }
    const item = pending.get(id)
    if (!item) return { attempted: false, ok: false, pending: false, why: 'not-pending' }
    if (now() - Number(item.at || 0) > ttlMs) {
      pending.delete(id)
      return { attempted: false, ok: false, pending: false, why: 'expired' }
    }
    const retry = item.retry && typeof item.retry === 'object'
      ? item.retry
      : (item.retry = { attempts: 0, retries: 0, lastError: '', lastAt: '', applied: false, deferred: false })
    let result = null
    try {
      result = apply(ag, item)
    } catch (e) {
      const why = String((e && e.message) || e)
      retry.attempts = (Number(retry.attempts) || 0) + 1
      retry.retries = Math.max(0, retry.attempts - 1)
      retry.lastError = why
      retry.lastAt = new Date(now()).toISOString()
      retry.applied = false
      logError(`[dsh-dev-workflow] ${label} 只读加固重试异常(via=${String(via || '?')}, child=${id}, attempts=${retry.attempts}):${why}`)
      return { attempted: true, ok: false, pending: true, why, retry }
    }
    if (result && result.ok === true) {
      pending.delete(id)
      return { attempted: true, ok: true, pending: false, result, retry }
    }
    const why = String((result && (result.why || result.readonlyInstall)) || 'unknown')
    // applyReadonlyTo 自己维护 retry(它知道是哪层失败);其它 apply 实现则由队列兜底计数。
    if (!result || result.retry !== retry) {
      retry.attempts = (Number(retry.attempts) || 0) + 1
      retry.retries = Math.max(0, retry.attempts - 1)
      retry.lastError = why
      retry.lastAt = new Date(now()).toISOString()
      retry.applied = false
    }
    return { attempted: true, ok: false, pending: true, why, retry, result }
  }

  function clear() { pending.clear() }
  function size() { return pending.size }

  return { expect, info, pending: isPending, sweep, retryFor, clear, size }
}

/** 一个正常人都能读的任务主题(任务板 subject ≤200)。 */
function taskSubject(roleDef, goal) {
  const head = String(roleDef && roleDef.label ? roleDef.label : '').trim()
  const tail = String(goal || '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return `@${roleDef && roleDef.id ? roleDef.id : '?'} ${head}${tail ? `: ${tail}` : ''}`.slice(0, 200)
}

// ── 任务依赖 / 写作用域冲突(D-11 / M-04)的纯判定 ─────────────────────────────

/** `blockedBy` 归一:只认数组里的非空项(转字符串),去重保序。 */
function normalizeTaskIds(v) {
  if (!Array.isArray(v)) return []
  const out = []
  for (const item of v) {
    const id = String(item === undefined || item === null ? '' : item).trim()
    if (id !== '' && out.indexOf(id) === -1) out.push(id)
  }
  return out
}

/** 写作用域前缀归一:`src\a` / `./src/a/` → `src/a`;空项返回空串(不参与比较)。 */
function normalizeWriteScope(v) {
  let s = String(v === undefined || v === null ? '' : v).trim()
  if (s === '') return ''
  s = s.replace(/\\/g, '/').replace(/^\.\//, '')
  return s.replace(/\/+$/, '')
}

/**
 * 前缀重叠判定(与任务板 advisory 同口径):
 * 相等,或一方是另一方的父目录(`a` 以 `b + '/'` 开头 / 反之)。
 * `src/api` 与 `src/apix` **不算**重叠(必须带目录分隔符)。
 */
function writeScopesOverlap(a, b) {
  if (a === '' || b === '') return false
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}


/**
 * 建 `relay_spawn`。
 *
 * @param {object} deps - `{ ctx, cfg, rt }`。
 */
export function createSpawnTool(deps) {
  const ctx = deps.ctx
  const rt = deps.rt
  const NAME = rt.name

  /**
   * 版本字段:每条 relay_spawn 回执都带进程内版本,失败时还能拿到磁盘版本/差异。
   * 版本状态读取失败不影响派活(降级为只带 loaded version)。
   */
  function versionFieldsOf() {
    let versions = null
    try {
      versions = typeof rt.versionState === 'function' ? rt.versionState() : null
    } catch { versions = null }
    return { version: rt.version, ...(versions ? { versions } : {}) }
  }

  /** 内存里跑的是旧代码时,把"重启"写进失败回执,别让 TypeErrors 冒充宿主契约问题。 */
  function versionMismatchHint(versions) {
    if (!versions) return ''
    const buildChanged = !!(versions.build && versions.build.changed)
    if (!versions.mismatch && !buildChanged) return ''
    const loaded = String(versions.loaded || rt.version || '?')
    const disk = String(versions.disk || '')
    return '\n⚠️ ' + `进程内 v${loaded}`
      + (versions.mismatch && disk !== '' ? ` ≠ 磁盘 package.json v${disk}` : '')
      + (buildChanged ? ';lib/ 源码已变化' : '')
      + ' —— 改过 lib/ 需重启 DSH 后再试'
  }

  // ── 只读加固(0.0.6:allow-list fail-closed) ────────────────────────────────
  const cfg = deps.cfg || {}

  /**
   * 生效的**例外逃生口**名单:常量(默认空)+ 插件 cfg + profiles.json 的 getter。
   * 只认用户显式列出的字符串;不猜、不整类放行。
   */
  function readonlyUnsafeAllowList() {
    let fromRt = []
    try {
      const v = rt && rt.readonlyUnsafeAllow
      fromRt = typeof v === 'function' ? v() : v
    } catch { fromRt = [] }
    return normalizeReadonlyUnsafeAllow(READONLY_UNSAFE_ALLOW, cfg, fromRt)
  }

  /** 回执里的白名单口径快照(保留哪些、例外哪些)。 */
  function readonlyPolicySnapshot() {
    const unsafe = readonlyUnsafeAllowList()
    const allow = READONLY_ALLOW.slice()
    for (const name of unsafe) if (allow.indexOf(name) === -1) allow.push(name)
    return { mode: 'allow-list', allow, unsafe }
  }

  // 例外逃生口是用户显式承担风险的动作:启用时留一条 warn,别让"只读角色为何能写"变悬案。
  try {
    const unsafe = readonlyUnsafeAllowList()
    if (unsafe.length > 0) {
      ctx.logger?.warn?.(`[${NAME}] 只读例外逃生口已启用(用户显式承担风险):${unsafe.join(', ')}`)
    }
  } catch { /* 读取例外配置失败不能挡住插件装载 */ }

  function childToolsOf(childId) {
    const a = rt.agentsSvc()
    const ag = a && typeof a.get === 'function' ? a.get(String(childId)) : null
    if (!ag || !ag.ctx || typeof ag.ctx.get !== 'function') return { ag: null, tools: null }
    let tools = null
    try { tools = ag.ctx.get('tools') || null } catch { tools = null }
    return { ag, tools }
  }

  /**
   * 第一层:**逐名** restrict。
   *
   * 旧实现先拿全局 `tools.schemas()` 求交,而 write/edit/pwsh/relay_spawn 都注册在预设
   * 作用域,全局视图里根本看不到 → `denied=[]` → 第一层空转。现在对每个名字单独
   * `restrict({deny:[name]})`:存在就收走,不存在只让这一次抛错并跳过,不会整条失败。
   * 用户显式例外的工具名不再 restrict(例外就是"保留")。
   */
  function installReadonlyRestriction(childId) {
    const { tools } = childToolsOf(childId)
    if (!tools || typeof tools.restrict !== 'function') {
      return { ok: false, why: '从 agent 的 ctx 上拿不到 tools.restrict', denied: [], spawnDenied: false }
    }
    const unsafe = new Set(readonlyUnsafeAllowList())
    const wanted = Array.from(new Set(READONLY_DENY.concat(READONLY_WRITE_GRANTS, READONLY_SPAWN_DENY)))
      .filter((name) => !unsafe.has(name))
    const denied = []
    const disposers = []
    for (const name of wanted) {
      try {
        const dispose = tools.restrict({ deny: [name] })
        if (typeof dispose === 'function') {
          denied.push(name)
          disposers.push(dispose)
        }
      } catch { /* 该名字不在这个子会话的工具面:跳过,不影响其它名字 */ }
    }
    if (disposers.length === 0) {
      return { ok: false, why: '没有任何名字能被 restrict 收走(工具面可能还没就绪)', denied: [], spawnDenied: false }
    }
    for (const dispose of disposers) {
      rt.derivedGuards.set(`restrict:${String(childId)}:${Math.random().toString(36).slice(2, 8)}`, dispose)
    }
    return {
      ok: true, why: '', denied,
      spawnDenied: denied.indexOf('relay_spawn') !== -1,
    }
  }

  /**
   * 第二层:agent 级 guard —— **allow-list**。
   *
   * 不在白名单、也不在 `READONLY_UNSAFE_ALLOW` 例外里的工具名一律拒绝。宿主 0.2.2
   * 新增的 schedule_* / 未来任何工具都不需要先补 deny 名单;白名单之外默认拒绝。
   * `relay_spawn` 不在白名单 → 自动被收走。
   */
  function installReadonlyGuard(childId) {
    const { tools } = childToolsOf(childId)
    const policy = readonlyPolicySnapshot()
    if (!tools || typeof tools.guard !== 'function') {
      return { ok: false, why: '从 agent 的 ctx 上拿不到 tools.guard', mode: policy.mode, allow: policy.allow, unsafe: policy.unsafe }
    }
    const allowed = new Set(policy.allow)
    try {
      const dispose = tools.guard((execution) => {
        const nm = String((execution && execution.name) || '').trim()
        if (allowed.has(nm)) return undefined
        return `只读角色不允许调用 ${nm || '(未命名工具)'}:它不在只读白名单(allow-list)里。`
          + '宿主新增/未盘点工具默认拒绝;确需放行时,由用户在插件配置或 '
          + '~/.dsh/dsh-dev-workflow/profiles.json 里显式配置 readonlyUnsafeAllow(用户显式承担风险)。'
      })
      if (typeof dispose !== 'function') {
        return { ok: false, why: 'guard() 没有返回 disposer', mode: policy.mode, allow: policy.allow, unsafe: policy.unsafe }
      }
      rt.derivedGuards.set(`guard:${String(childId)}`, dispose)
      return { ok: true, why: '', mode: policy.mode, allow: policy.allow, unsafe: policy.unsafe }
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e), mode: policy.mode, allow: policy.allow, unsafe: policy.unsafe }
    }
  }

  /** 回执里可见的 retry 状态;与 feature 的重试队列共享同一个对象,后续重试会更新它。 */
  function retryStateOf(info) {
    if (!info || typeof info !== 'object') return null
    if (!info.retry || typeof info.retry !== 'object') {
      info.retry = { attempts: 0, retries: 0, lastError: '', lastAt: '', applied: false, deferred: false }
    }
    return info.retry
  }

  function bumpRetry(retry, ok, failureWhy) {
    if (!retry) return
    retry.attempts = (Number(retry.attempts) || 0) + 1
    retry.retries = Math.max(0, retry.attempts - 1)
    retry.lastAt = makeTS()
    retry.deferred = false
    if (ok) {
      retry.applied = true
      retry.lastError = ''
    } else {
      retry.applied = false
      retry.lastError = String(failureWhy || 'unknown')
    }
  }

  /**
   * 对一个已上线的子 agent 装两层;返回自证形状。
   *
   * B-03:只有 `restriction.ok || guard.ok` 才写 `readonlyApplied`;两层都失败时
   * **不记账**、logger.error、保留 `info.retry` 供 agent/created / tools/execute 重试。
   */
  function applyReadonlyTo(ag, info) {
    const readonly = !!(info && info.readonly)
    const childId = String((ag && ag.id) || '')
    const retry = retryStateOf(info)
    if (!readonly || childId === '') {
      return { ok: false, why: 'not-readonly', restriction: { ok: false, denied: [] }, guard: { ok: false }, retry }
    }
    if (rt.readonlyApplied && rt.readonlyApplied.has(childId)) {
      if (retry) { retry.applied = true; retry.deferred = false }
      return {
        ok: true, why: '', already: true,
        restriction: { ok: true, denied: [] },
        guard: { ok: true, mode: 'allow-list' },
        retry,
      }
    }
    const restriction = installReadonlyRestriction(childId)
    const guard = installReadonlyGuard(childId)
    const ok = !!(restriction.ok || guard.ok)
    if (ok) {
      if (rt.readonlyApplied) rt.readonlyApplied.add(childId)
      bumpRetry(retry, true, '')
      return { ok: true, why: '', restriction, guard, retry }
    }
    const why = `两层都失败:restrict=${restriction.why || 'unknown'};guard=${guard.why || 'unknown'}`
    bumpRetry(retry, false, why)
    try {
      ctx.logger?.error?.(`[${NAME}] 只读加固失败(child=${childId}, attempts=${retry ? retry.attempts : 1}):${why}`
        + ' —— 本次不记账,已保留重试信息(agent/created 与每次 tools/execute 会继续重试)')
    } catch { /* 日志失败不影响返回:why 已经在回执里 */ }
    return { ok: false, why, restriction, guard, retry, retryable: true }
  }

  /**
   * startActivation 返回时子 agent 可能还没上线:上线由 feature 的 agent/created 补装。
   * 两层都失败 / deferred 都**不记账**,并把 retry 状态交给 feature 的重试队列。
   */
  function installReadonly(childId, info) {
    const retryable = Object.assign({}, info || {})
    retryStateOf(retryable)
    const { ag } = childToolsOf(childId)
    if (ag) {
      const r = applyReadonlyTo(ag, retryable)
      if (r.ok !== true && typeof rt.expectReadonly === 'function') {
        try { rt.expectReadonly(childId, retryable) } catch { /* 排程失败不改变"未加固"的事实 */ }
      }
      return Object.assign({ deferred: false, retry: retryable.retry }, r)
    }
    retryable.retry.deferred = true
    retryable.retry.applied = false
    if (typeof rt.expectReadonly === 'function') {
      try { rt.expectReadonly(childId, retryable) } catch { /* ignore */ }
    }
    return {
      ok: false, why: '子会话还没上线,已排程在 agent/created 时补装', deferred: true,
      retry: retryable.retry,
      restriction: { ok: false, why: 'deferred', denied: [], spawnDenied: false },
      guard: { ok: false, why: 'deferred', mode: 'allow-list', allow: readonlyPolicySnapshot().allow, unsafe: readonlyUnsafeAllowList() },
    }
  }

  // ── 需求确认门 ─────────────────────────────────────────────────────────────

  /**
   * 需求门的入场判定(0.3.2:按**需求轮次**判,不再有 entered/bound 免检)。
   *
   *   · 锁定时按角色分:主会话无 `bypass=true` → `bypass_required`;角色 → `requirement_pending`;
   *   · **批准必须属于当前轮**:`evaluateRequirement` 判 approved 但批准是旧轮(或第 2 轮
   *     起从状态文档恢复的旧标记)→ `state='cycle_changed'`、`locked=true`;
   *   · `mode=track` 仍不拦(只记账),`off` 直接放行。
   */
  function requirementEntryDecision(opts) {
    const { roleDef, profile, slot, root, callerIsRoot, bypass } = opts
    const mode = rt.reqMode()
    const cycle = cycleOf(slot)
    const cycleId = cycle.id
    const cycleText = cycleLabel(cycle)
    if (mode.mode === 'off') return { blocked: false, state: 'disabled', mode, cycleId, cycleText }
    const decision = rt.gate.evaluateRequirement(rt.store, profile, root, rt.gate.readActive(root), mode)
    let state = String(decision.state || '')
    let locked = decision.locked === true
    let cycleChanged = false
    if (state === 'approved' && !approvalCoversCycle(slot, cycleId, { restored: decision.restored === true })) {
      cycleChanged = true
      state = 'cycle_changed'
      locked = mode.mode === 'enforce'
    }
    const base = {
      state, mode, decision, cycleId, cycleText,
      ...(cycleChanged
        ? {
          cycleChanged: true,
          digestWas: String((decision.approval && decision.approval.digest) || cycle.approvedDigest || ''),
          digestNow: String((decision.doc && decision.doc.digest) || decision.digestNow || ''),
        }
        : {}),
    }
    if (!locked) return Object.assign({ blocked: false }, base)
    if (!requirementGatedRole(roleDef, profile.coordinator)) {
      return Object.assign({ blocked: false, exempt: true }, base)
    }
    // D-1(2026-12-02 用户拍板):主会话派未确认的生产角色**默认拒绝**;必须显式 bypass=true。
    // 0.3.2:主会话的 bypass 是**每轮**都要重新给的 —— 旧轮批准不能当免检。
    if (callerIsRoot) {
      if (bypass === true) return Object.assign({ blocked: false, bypassByRoot: true }, base)
      return Object.assign({ blocked: true, reason: 'bypass_required' }, base)
    }
    return Object.assign({ blocked: true, reason: 'requirement_pending' }, base)
  }

  /** 门回执的需求文案:**第 N 轮** + 具体状态;cycle_changed 单独说清"旧轮批准失效"。 */
  function requirementEntryText(reqEntry, profile, role) {
    const mode = reqEntry.mode || {}
    if (reqEntry.state === 'cycle_changed') {
      return `${reqEntry.cycleText}:${cycleChangedText({
        cycleId: reqEntry.cycleId, digestWas: reqEntry.digestWas, digestNow: reqEntry.digestNow,
      })} —— @${role} 当前不能接新活`
    }
    return `${reqEntry.cycleText}:${requirementStateText({
      state: reqEntry.state, mode: mode.mode, raw: mode.raw, rawKnown: mode.known,
      docPath: rt.gate.requirementFilePath(profile),
      approval: reqEntry.decision && reqEntry.decision.approval,
      digestWas: reqEntry.decision && reqEntry.decision.digestWas,
      digestNow: reqEntry.decision && reqEntry.decision.digestNow,
      gatedRoles: rt.gate.gatedRoles(profile),
    })}`
  }

  function requirementNextActions(profile, role, cycleId) {
    return [
      `① 主会话:ask_user_question 问过用户后 → workflow_state action=approve note="…"(只登记**当前${cycleLabel(cycleId)}**;旧轮批准已失效)`,
      `② 用户(不经模型):${ACTIVE_REL} 里写一行 approval=skip(可接受 skip|off|none|bypass)`,
      '③ 配置:预设里 dsh-dev-workflow 那一行加 requirementApproval: "track"(只记账)或 "off"(都不做)',
      `④ 逐角色:档案里给 @${role} 写 awaitRequirement: false`,
    ]
  }

  function bypassNoteText(cycleText) {
    return `⚠️ ${String(cycleText || '')}未确认即派活(主会话 bypass=true):需求确认门未登记,主会话显式放行了生产角色`
      + '(台账/回执红字留痕)。要真正拦截请先登记需求,或改由角色子会话派活'
  }

  // ── 任务依赖 / 写作用域冲突预检(D-11 / M-04) ─────────────────────────────

  /** 任务板是否可用(服务缺失 / Team 未启用都算不可用)。 */
  function taskBoardReady(rootAgent) {
    try {
      return !!(rt.teamBoard && typeof rt.teamBoard.enabled === 'function' && rt.teamBoard.enabled(rootAgent))
    } catch { return false }
  }

  /**
   * 读任务板快照。
   * `teamBoard.list()` 失败时自己会回空数组,所以用 `health().listFailures` 的**增量**判断:
   * 增长即本次 list 失败 → 按"任务板不可用"降级,**绝不拿空数组冒充"没有任务"**。
   */
  function readBoardTasks(rootAgent) {
    const board = rt.teamBoard
    if (!board || typeof board.list !== 'function') return { ok: false, tasks: [], reason: '任务板服务不提供 list' }
    let before = null
    try { before = typeof board.health === 'function' ? board.health(rootAgent) : null } catch { before = null }
    let rows = []
    try { rows = board.list(rootAgent) } catch (e) {
      return { ok: false, tasks: [], reason: `list 失败:${String((e && e.message) || e)}` }
    }
    let after = null
    try { after = typeof board.health === 'function' ? board.health(rootAgent) : null } catch { after = null }
    if (after && Number(after.listFailures) > Number(before && before.listFailures)) {
      return { ok: false, tasks: [], reason: String(after.lastError || 'list 失败') }
    }
    return { ok: true, tasks: Array.isArray(rows) ? rows : [] }
  }

  /** 任务的项目标签(解析不到回空串 → 不和任何项目算同项目)。 */
  function taskProjectTag(task) {
    try {
      if (!rt.teamBoard || typeof rt.teamBoard.projectOf !== 'function') return ''
      return String(rt.teamBoard.projectOf(task) || '')
    } catch { return '' }
  }

  function boardUnavailableNote(reason) {
    return `▪ 任务板不可用(${String(reason || '任务板未启用')}):没有任务数据,`
      + '本次**不因依赖/写作用域拒绝派活**'
  }

  /**
   * 派活前的任务板预检(D-11 + 0.3.1 D-26)。
   *
   *   · `blockedBy` 里 `status!=='completed'` 的 id(含任务板里找不到的 → `missing`)
   *     → 默认只警告;`enforce=true` 返回 `status:'blocked'`,不建任务/不派活;
   *   · `writeScopes` 与**同项目**(项目标签)未完成任务的前缀重叠
   *     → **默认值由生效的 writeIsolation 决定**:`enforce` 默认硬拦
   *     (`status:'write_scope_conflict'`),`warn` 保持旧行为(只警告);
   *     显式 `enforce=true/false` 覆盖默认,与依赖检查共用同一个显式开关;
   *   · 任务板不可用 → 跳过检查并注明(不拒绝)。
   *
   * @param {string} writeIsolationMode - 生效档位 `warn|enforce`。
   * @returns {{blocked:boolean,status:string,enforce:boolean,explicitEnforce:boolean|null,
   *   enforceWriteScopes:boolean,enforceBlockedBy:boolean,writeIsolationMode:string,
   *   pending:object[],conflicts:object[],fields:object,noteLines:string[],wantedScopes:string[]}}
   */
  function taskBoardPreflight(rootAgent, root, a, writeIsolationMode) {
    const blockedByIds = normalizeTaskIds(a.blockedBy)
    const wantedScopes = []
    for (const raw of (Array.isArray(a.writeScopes) ? a.writeScopes : [])) {
      const s = normalizeWriteScope(raw)
      if (s !== '' && wantedScopes.indexOf(s) === -1) wantedScopes.push(s)
    }
    const mode = writeIsolationMode === 'enforce' ? 'enforce' : 'warn'
    /**
     * `a.enforce` 是**同一个显式开关**,但两项检查的默认值不同:
     *   · 依赖检查保持 D-11 旧口径(默认只警告,只有显式 true 才拦);
     *   · 写作用域检查在 `writeIsolation=enforce` 时默认硬拦(显式 false 可降级为警告),
     *     在 `warn` 时保持旧口径。
     */
    const explicitEnforce = a.enforce === true ? true : (a.enforce === false ? false : null)
    const enforceBlockedBy = explicitEnforce === true
    const enforceWriteScopes = explicitEnforce === null ? mode === 'enforce' : explicitEnforce
    const out = {
      blocked: false, status: '', enforce: enforceWriteScopes,
      explicitEnforce, enforceWriteScopes, enforceBlockedBy, writeIsolationMode: mode,
      pending: [], conflicts: [], fields: {}, noteLines: [], wantedScopes,
    }
    if (blockedByIds.length === 0 && wantedScopes.length === 0) return out

    const board = rt.teamBoard
    if (!taskBoardReady(rootAgent)) {
      const reason = String((board && typeof board.unavailableReason === 'function' && board.unavailableReason(rootAgent))
        || '任务板未启用')
      if (blockedByIds.length > 0) out.fields.blockedByUnavailable = reason
      if (wantedScopes.length > 0) out.fields.writeScopeUnavailable = reason
      out.noteLines.push(boardUnavailableNote(reason))
      return out
    }
    const snapshot = readBoardTasks(rootAgent)
    if (!snapshot.ok) {
      if (blockedByIds.length > 0) out.fields.blockedByUnavailable = snapshot.reason
      if (wantedScopes.length > 0) out.fields.writeScopeUnavailable = snapshot.reason
      out.noteLines.push(boardUnavailableNote(snapshot.reason))
      return out
    }

    const tasks = snapshot.tasks
    if (blockedByIds.length > 0) {
      const byId = new Map()
      for (const task of tasks) {
        const id = String((task && task.id) || '')
        if (id !== '') byId.set(id, task)
      }
      for (const id of blockedByIds) {
        const task = byId.get(id)
        const status = task ? String(task.status || 'unknown') : 'missing'
        if (status !== 'completed') out.pending.push({ id, status })
      }
      if (out.pending.length > 0) {
        out.fields.blockedByPending = out.pending
        out.noteLines.push('⚠️ 前置任务未完成(默认只警告;要硬拦传 enforce=true):'
          + out.pending.map((p) => `${p.id}=${p.status}`).join(', '))
        if (enforceBlockedBy) {
          out.blocked = true
          out.status = 'blocked'
        }
      }
    }

    const projectKey = canonicalRoot(root)
    if (wantedScopes.length > 0 && projectKey !== '') {
      for (const task of tasks) {
        const status = String((task && task.status) || '')
        if (status === 'completed' || status === 'deleted') continue
        if (canonicalRoot(taskProjectTag(task)) !== projectKey) continue
        const taskScopes = []
        for (const raw of (Array.isArray(task && task.writeScopes) ? task.writeScopes : [])) {
          const s = normalizeWriteScope(raw)
          if (s !== '' && taskScopes.indexOf(s) === -1) taskScopes.push(s)
        }
        if (taskScopes.length === 0) continue
        const scopes = []
        const withScopes = []
        for (const wanted of wantedScopes) {
          for (const existing of taskScopes) {
            if (!writeScopesOverlap(wanted, existing)) continue
            if (scopes.indexOf(wanted) === -1) scopes.push(wanted)
            if (withScopes.indexOf(existing) === -1) withScopes.push(existing)
          }
        }
        if (scopes.length === 0) continue
        out.conflicts.push({
          taskId: String((task && task.id) || ''),
          subject: String((task && task.subject) || ''),
          scopes,
          withScopes,
        })
      }
      if (out.conflicts.length > 0) {
        out.fields.writeScopeConflicts = out.conflicts
        out.noteLines.push('⚠️ 写作用域与未完成任务重叠('
          + (mode === 'enforce' && explicitEnforce === null
            ? '写隔离=enforce:默认硬拦;要放行请显式 enforce=false'
            : '默认只警告;要硬拦传 enforce=true')
          + '):'
          + out.conflicts.map((c) => `${c.taskId}${c.subject ? `「${c.subject}」` : ''}[${c.scopes.join(', ')}]`).join('; '))
        if (enforceWriteScopes && out.status !== 'blocked') {
          out.blocked = true
          out.status = 'write_scope_conflict'
        }
      }
    }
    return out
  }

  // ── 派角色 ────────────────────────────────────────────────────────────────

  /**
   * @param {object} arg - `{ a, exec, root, role }`。
   * @returns {Promise<object>} 回执(给 relay/kickoff 汇总)。
   */
  /**
   * M-08:宿主是否还认识这个 agent。agents 服务缺失/读取抛错 → `known:false`
   * (不能证明已死,不误判、不自动重绑);只有明确 `get()` 返回空才判悬空。
   */
  function agentLivenessOf(id) {
    const key = String(id === undefined || id === null ? '' : id)
    if (key === '') return { known: false, live: false }
    const a = rt.agentsSvc && rt.agentsSvc()
    if (!a || typeof a.get !== 'function') return { known: false, live: false }
    try { return { known: true, live: !!a.get(key) } } catch { return { known: false, live: false } }
  }

  async function spawnRole(arg) {
    const a = (arg && arg.a) || {}
    const exec = arg && arg.exec
    const role = String((arg && arg.role) || a.role || '')
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = String((arg && arg.root) || rootInfo.root || '')
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const unknown = resolved.unknown || ''
    const profileFallback = unknown
      ? `⚠️ 你请求的 profile「${unknown}」不存在 → 本次按 profile=${profile.id} 执行;`
      : ''
    const roleDef = profile.roles.find((r) => r.id === role)
    // D-3:`profile=` 默认**单次、不落盘**;只有显式 setProfile=true 才改项目档案。
    const persistProfile = a.setProfile === true
      && a.profile !== undefined && a.profile !== null && String(a.profile) !== ''
      && String(profile.id) === String(a.profile)
    if (!roleDef) {
      const holders = (resolved.ids || []).filter((id) => {
        const p = (resolved.table || {})[id]
        return p && p.roles.some((r) => r.id === role)
      })
      return {
        status: 'role_not_in_profile', role, profileId: profile.id, root,
        note: profileFallback + `profile=${profile.id} 不含角色 @${role};其角色集是 ${profile.roles.map((r) => r.id).join('/')};`
          + (holders.length > 0
            ? `**含 @${role} 的档:${holders.join('/')}** —— 先 relay action=profile profile=${holders[0]} 切换后再派`
            : `当前**没有任何一档含 @${role}**(可用档:${resolved.ids.join('/')})—— 请换角色,或往 ~/.dsh/dsh-dev-workflow/profiles.json 里加一档`),
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    const callerAg = (exec && exec.agent) || rt.currentInitiator()
    if (!callerAg) {
      return { status: 'error', role, profileId: profile.id, root, note: profileFallback + '没有调用者 agent,无法确定 subagent 树的根' }
    }
    const callerIsRoot = rt.isRuntimeRoot(callerAg)
    const rootAgent = (rt.rootAgentOf && rt.rootAgentOf(callerAg)) || rt.agentOf(rt.schedulerIdOf(callerAg)) || callerAg
    const callerRole = rt.roles.callerReadonly(rt.store, callerAg)
    if (callerRole.readonly) {
      return {
        status: 'readonly_denied', role, roleLabel: roleDef.label, profileId: profile.id, root,
        callerRole: callerRole.role, readonlyBasis: callerRole.readonlyBasis,
        note: `只读角色 @${callerRole.role} 不允许派角色:派出的新会话只读与否取决于**目标角色**,`
          + '不拦的话只读角色用 relay_spawn role=be 就能造一个持有 write 的 @be。',
        nextActions: ['由**调度者(主会话)**派这个角色', '或把"要谁、为什么"写成一条消息发给调度者,由它决定'],
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    const slot = rt.store.slotOf(root, profile.id)
    if (!slot) return { status: 'error', role, profileId: profile.id, root, note: '拿不到项目槽(项目根为空?)' }
    /**
     * 0.3.1 / D-26:生效写隔离 = `.active writeIsolation=`(项目级)**覆盖**档案顶层
     * `writeIsolation`;都没配 = warn(旧项目行为不变)。本值决定 writeScopes 冲突预检
     * 的默认动作,也会写进回执供复核。
     */
    let activeView = {}
    try { activeView = rt.gate.readActive(root) || {} } catch { activeView = {} }
    const writeIsolationMode = effectiveWriteIsolation(profile, activeView)

    // B-05:归档是"只读历史",不得再派活。要重新开工必须走 kickoff(它会清归档标记)。
    const archivedAt = String(slot.archivedAt || '')
    if (archivedAt !== '') {
      return {
        status: 'archived', role, roleLabel: roleDef.label, profileId: profile.id, root,
        archivedAt,
        note: `本项目已于 ${archivedAt} **归档**(只读历史):本次**没有派角色**、也没有改绑定/任务/状态。`
          + '要重新开工请 relay action=kickoff(显式重开会清除归档标记);查历史用 relay action=status / ledger。',
        nextActions: [
          'relay action=kickoff goal="<一句话需求>"(显式重新开工)',
          'relay action=status 看归档状态与历史',
        ],
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    // 需求轮次(0.3.2):绑定记录自己属于哪一轮;当前轮未批准时,连已绑定的旧角色也不能接活。
    const currentCycle = cycleOf(slot).id
    const existing = slot.roleAgents ? slot.roleAgents[role] : null
    const profileReadonly = roleDef.readonly === true
    const bindingReadonly = existing && typeof existing.readonly === 'boolean' ? existing.readonly : undefined
    let readonly = bindingReadonly !== undefined ? bindingReadonly : profileReadonly
    let readonlyBasis = bindingReadonly !== undefined ? 'binding' : 'profile'
    let readonlyOverride = ''
    if (a.readonly !== undefined && a.readonly !== null) {
      if (callerIsRoot) {
        readonly = a.readonly === true
        readonlyBasis = 'caller'
        readonlyOverride = `a.readonly=${readonly}`
      } else {
        readonlyOverride = `ignored(a.readonly 只有主会话可覆盖;已按 ${readonlyBasis} 判定)`
      }
    }
    const force = a.force === true
    // 显式 profile 与 force 都是破坏性动作:与 relay action=profile 同权限(协调者/主会话)。
    const currentProfile = rt.resolveProfile(root, undefined).profile
    const callerIsCoordinator = callerIsRoot || (callerRole.role !== '' && callerRole.role === currentProfile.coordinator)
    // 派角色是新增并行会话的破坏性编排:只给协调者/主会话。普通角色要人,先 relay 给协调者。
    if (!callerIsCoordinator) {
      return {
        status: 'spawn_denied', role, profileId: currentProfile.id, root,
        callerRole: callerRole.role,
        note: `只有协调者 @${currentProfile.coordinator} 或主会话能派角色;@${callerRole.role || '(未登记角色)'} 请把"缺哪个角色、要他做什么"发给协调者。`,
        nextActions: [
          `relay action=send to=${currentProfile.coordinator} msg="需要 @${role}:<任务与验收标准>"`,
          '主会话也可以直接 relay_spawn',
        ],
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }
    if (a.profile !== undefined && a.profile !== null && String(a.profile) !== '' && String(a.profile) !== currentProfile.id && !callerIsCoordinator) {
      return {
        status: 'profile_denied', role, profileId: currentProfile.id, root,
        note: `显式 profile=${String(a.profile)} 会把这个项目的档案钉死;只有协调者 @${currentProfile.coordinator} 或主会话能改`,
        nextActions: [`请协调者 @${currentProfile.coordinator} 或主会话执行`, '或删掉 profile=,用当前档案派角色'],
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }
    if (force && !callerIsCoordinator) {
      return {
        status: 'force_denied', role, profileId: profile.id, root,
        note: `force=true 会替换 @${role} 的会话;只有协调者 @${currentProfile.coordinator} 或主会话能重派`,
        nextActions: ['把"为什么必须重派"发给协调者/主会话', '或直接 relay action=send to=' + role + ' 投递'],
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    // 需求确认门(0.3.2:**每轮**都要重新确认;旧轮的 entered/bound 不再免检)
    const reqEntry = requirementEntryDecision({ roleDef, profile, slot, root, callerIsRoot, bypass: a.bypass === true })
    if (reqEntry.blocked) {
      // D-1:主会话派未确认的生产角色 → 默认拒绝,要求显式 bypass=true(不是 deferred)。
      if (reqEntry.reason === 'bypass_required') {
        return {
          status: 'bypass_required', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
          requirement: {
            state: reqEntry.state, mode: reqEntry.mode.mode,
            cycleId: reqEntry.cycleId, cycle: reqEntry.cycleText,
          },
          cycle: reqEntry.cycleId,
          ...(reqEntry.cycleChanged
            ? {
              cycleChanged: true,
              digestWas: reqEntry.digestWas,
              digestNow: reqEntry.digestNow,
            }
            : {}),
          note: `${reqEntry.cycleText}需求未确认,@${role} 受需求确认门约束 —— 主会话**默认拒绝**派活(不是失败,是等确认)。`
            + (reqEntry.cycleChanged
              ? `\n▪ ${cycleChangedText({ cycleId: reqEntry.cycleId, digestWas: reqEntry.digestWas, digestNow: reqEntry.digestNow })}`
              : '')
            + '要显式放行请传 bypass=true:回执/台账会红字留痕,状态文档也会记一笔;更推荐先登记需求终稿。',
          nextActions: [
            `relay_spawn role=${role} bypass=true(显式放行,三处红字留痕)`,
            `workflow_state action=approve note="<用户原话>"(登记**当前${reqEntry.cycleText}**需求终稿;旧轮批准已失效)`,
            `.active 写一行 approval=skip(用户侧逃生阀)`,
          ],
          ...(unknown ? { unknownProfile: unknown } : {}),
        }
      }
      return {
        status: 'deferred', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
        requirement: {
          state: reqEntry.state, mode: reqEntry.mode.mode,
          cycleId: reqEntry.cycleId, cycle: reqEntry.cycleText,
        },
        cycle: reqEntry.cycleId,
        reason: 'requirement_pending',
        ...(reqEntry.cycleChanged ? { cycleChanged: true, digestWas: reqEntry.digestWas, digestNow: reqEntry.digestNow } : {}),
        note: `@${role} 被需求确认门拦下(**不是失败**,${reqEntry.cycleText}):${requirementEntryText(reqEntry, profile, role)}`,
        nextActions: requirementNextActions(profile, role, reqEntry.cycleId),
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    const existingLive = existing && existing.agentId ? agentLivenessOf(existing.agentId) : { known: false, live: false }
    // M-08:已登记但宿主不认识该 agent(重启/会话被回收)→ 允许**自动重绑**,不再要求先 force。
    const staleBinding = !!(existing && existing.agentId && existingLive.known && !existingLive.live)
    const reboundFrom = staleBinding ? String(existing.agentId) : ''
    /**
     * 0.3.2 需求轮次重绑:批准已覆盖当前轮,但旧绑定属于旧轮 → 旧角色不能接新活。
     * 下一次 `relay_spawn` 自动 interrupt 旧会话并按当前轮重派(不需要 force);
     * 回执带 `cycleRebound:true` / `cycleReboundFrom`(旧轮 id)/`bindingCycle` / `cycle`。
     */
    const bindingCycle = existing ? bindingCycleId(existing) : currentCycle
    const cycleRebind = !!(existing && existing.agentId && bindingCycle !== currentCycle)
    if (existing && existing.agentId && !force && !staleBinding && !cycleRebind) {
      return {
        status: 'exists', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
        agentId: String(existing.agentId), subagentName: String(existing.memberName || ''),
        readonly, readonlyBasis,
        cycle: currentCycle, bindingCycle,
        note: `@${role} 已在本项目登记(${String(existing.memberName || existing.agentId).slice(0, 12)});要重派请传 force=true`,
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    const sub = rt.subagentsSvc()
    if (!sub || typeof sub.startActivation !== 'function') {
      return {
        status: 'unavailable', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
        note: profileFallback + '宿主不提供 subagents.startActivation(0.2.2 需要它)',
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }
    const providers = rt.providerNames()
    const provider = String(a.provider || rt.defaultProvider(providers) || '')
    if (provider === '') {
      return {
        status: 'unavailable', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
        providers,
        note: profileFallback + '取不到可用的 subagent provider'
          + `\n▪ 现场:${rt.providerDiagnostics ? rt.providerDiagnostics() : '无'}`
          + '\n▪ 可用 relay action=providers 看插件读到的 provider;急救可直接传 provider=<名字>。',
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }
    try { if (typeof sub.getProvider === 'function' && !sub.getProvider(provider)) throw new Error(`provider "${provider}" 未注册`) } catch (e) {
      return {
        status: 'unavailable', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent', providers,
        note: profileFallback + `provider "${provider}" 未注册:${String((e && e.message) || e)}`
          + `\n▪ 现场:${rt.providerDiagnostics ? rt.providerDiagnostics() : '无'}`,
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    // D-11/M-04 + 0.3.1:派活前查任务板(blockedBy 依赖 / writeScopes 冲突)。
    // 依赖默认只警告;写冲突在 writeIsolation=enforce 时默认硬拦(显式 enforce=false 可降级)。
    const preflight = taskBoardPreflight(rootAgent, root, a, writeIsolationMode)
    const blockedByIds = normalizeTaskIds(a.blockedBy)
    if (preflight.blocked) {
      if (preflight.status === 'blocked') {
        return {
          ...versionFieldsOf(),
          status: 'blocked', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
          enforce: true,
          writeIsolationMode: preflight.writeIsolationMode,
          blockedByPending: preflight.pending,
          ...(preflight.conflicts.length > 0 ? { writeScopeConflicts: preflight.conflicts } : {}),
          note: `@${role} 未派出:前置任务未完成,且你传了 enforce=true(硬拦)。`
            + `未完成依赖:${preflight.pending.map((p) => `${p.id}=${p.status}`).join(', ')}。`
            + '默认行为只警告;要照常派活请去掉 enforce=true(回执会保留 blockedByPending 警告)。',
          nextActions: [
            '完成依赖后重试:team_task_update taskId=<依赖id> action=complete',
            '或去掉 enforce=true(默认只警告,照常派活)',
            '或换掉 blockedBy=,只保留已完成/确实存在的前置任务',
          ],
          ...(unknown ? { unknownProfile: unknown } : {}),
        }
      }
      return {
        ...versionFieldsOf(),
        status: 'write_scope_conflict', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
        enforce: true,
        writeIsolationMode: preflight.writeIsolationMode,
        writeScopeConflicts: preflight.conflicts,
        ...(preflight.pending.length > 0 ? { blockedByPending: preflight.pending } : {}),
        note: `@${role} 未派出:写作用域与同项目未完成任务重叠`
          + (preflight.explicitEnforce === null && preflight.writeIsolationMode === 'enforce'
            ? '(生效写隔离=enforce:默认硬拦;要放行请显式 enforce=false)。'
            : ',且你传了 enforce=true(硬拦)。')
          + `冲突:${preflight.conflicts.map((c) => `${c.taskId}${c.subject ? `「${c.subject}」` : ''}[${c.scopes.join(', ')}]`).join('; ')}。`
          + (preflight.explicitEnforce === null && preflight.writeIsolationMode === 'enforce'
            ? '默认行为由 .active 的 writeIsolation=enforce 决定;可显式 enforce=false 或把项目切回 warn。'
            : '默认行为只警告;要照常派活请去掉 enforce=true。'),
        nextActions: [
          '改 writeScopes=(换到不重叠的目录,或把共享目录拆开)',
          '或等对方任务完成后再派(team_task_list 看进度)',
          preflight.explicitEnforce === null && preflight.writeIsolationMode === 'enforce'
            ? '或显式 enforce=false(本次仅警告)/ 把 .active 的 writeIsolation 改回 warn'
            : '或去掉 enforce=true(默认只警告,照常派活)',
        ],
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    const persona = String(a.persona || roleDef.persona || '')
    const taskText = String(a.prompt || '')
    const providersMeta = (() => { try { return sub.getProvider(provider) } catch { return null } })()
    const caps = (providersMeta && providersMeta.capabilities) || {}
    const model = String(a.model || roleDef.model || '')
    const effort = String(a.reasoningEffort || roleDef.reasoningEffort || '')
    const askedAgentOptions = [model ? `model=${model}` : '', effort ? `reasoningEffort=${effort}` : ''].filter(Boolean).join(' ')
    let agentOptionsNote = ''
    const agentOptions = {}
    if (askedAgentOptions !== '') {
      if (caps.agentOptions === false) {
        agentOptionsNote = `⚠️ 该 provider 不支持子会话 agentOptions;${askedAgentOptions} 未生效`
      } else {
        if (model) agentOptions.model = model
        if (effort) agentOptions.reasoningEffort = effort
      }
    }

    // 子会话名:裸角色名 → 项目后缀 → 自动名;DUPLICATE_AGENT_NAME 时逐个退。
    const namePlan = []
    const primary = allocateSubagentName(role, root, slot)
    namePlan.push(primary.name)
    const tag = rootTagFor(root)
    const alias = `${role}-${tag}`.slice(0, 32)
    if (namePlan.indexOf(alias) === -1) namePlan.push(alias)
    for (let i = 2; i <= 4; i += 1) {
      const n = `${role}-${tag}-${i}`.slice(0, 32)
      if (namePlan.indexOf(n) === -1) namePlan.push(n)
    }
    namePlan.push('') // 省略 name → 宿主分配 agent-N

    const rootHint = rt.rootHintFor(root, callerAg)
    const basePrompt = [
      persona,
      rt.teamNotes,
      rt.envNotes,
      readonly
        ? '【只读角色】你**不直接写盘**:产出文档请**贴全文发回调度者**代落盘(由它 write)。'
          + '插件已逐名收走写/派生工具并挂上闸门(结果见派出回执),但"不写盘"首先是你**签下的契约**。'
        : '',
      taskText,
      rootHint.replace(/^\s+/, ''),
    ].filter((x) => String(x || '') !== '').join('\n\n')

    // 任务板:派之前建任务(未分配),派成功后 reassign 给子会话。
    let taskObj = null
    let taskBoard = { enabled: false, reason: '' }
    if (rt.teamBoard && typeof rt.teamBoard.enabled === 'function' && rt.teamBoard.enabled(rootAgent)) {
      const created = await rt.teamBoard.createTask(rootAgent, {
        subject: taskSubject(roleDef, a.prompt || a.goal || ''),
        description: basePrompt,
        // B-10:任务按项目打标;归档只删本项目的任务,不再按 root agent 全量删。
        project: canonicalRoot(root),
        // M-06/D-14:角色标签 —— 角色 save 完成后按 role 回写"这条任务完成了"(不靠 subject 猜)。
        role,
        writeScopes: Array.isArray(a.writeScopes) ? a.writeScopes.map(String) : [],
        // D-11/M-04:任务依赖留档;完成度由上面的预检负责(默认警告,enforce 才拦)。
        ...(blockedByIds.length > 0 ? { blockedBy: blockedByIds } : {}),
      }, exec && exec.signal)
      if (created.task) {
        taskObj = created.task
        taskBoard = { enabled: true, taskId: String(created.task.id || ''), assigned: false }
      } else {
        taskBoard = { enabled: true, error: String(created.error || 'createTask 失败') }
      }
    } else if (rt.teamBoard) {
      taskBoard = { enabled: false, reason: rt.teamBoard.unavailableReason ? rt.teamBoard.unavailableReason(rootAgent) : '任务板未启用' }
    }
    const taskNote = taskBoard.taskId
      ? `【任务板】你的任务 id=${taskBoard.taskId}。开工前用 team_task_list 看依赖,完成产出后用 team_task_update action=complete 标记;`
        + '任务板只做协作记录,不阻塞互呼。'
      : ''
    const promptText = [basePrompt, taskNote].filter(Boolean).join('\n\n')

    // 替换旧绑定前先停掉旧会话的当前执行(force 的语义是"换人",不是"留一个孤儿")。
    // M-08:悬空绑定(宿主已不认识)没有可停的会话,直接跳过。
    // 0.3.2:旧轮绑定重绑也先 interrupt —— 新需求开工前不能让旧角色继续跑旧活。
    let interrupted = ''
    let cycleInterrupted = ''
    if ((force || reboundFrom !== '' || cycleRebind) && existing && existing.agentId && typeof sub.interrupt === 'function') {
      try {
        const oldAg = rt.agentOf(existing.agentId)
        if (oldAg) {
          sub.interrupt(String(existing.agentId), { kind: 'ancestor', agent: rootAgent })
          interrupted = String(existing.agentId)
          if (cycleRebind) cycleInterrupted = interrupted
        }
      } catch { /* 停不掉就继续派;回执会带 force/重绑说明 */ }
    }

    let res = null
    let usedName = ''
    let nameFallback = ''
    let activationError = null
    const tried = []
    for (const requestedName of namePlan) {
      const spec = {
        provider,
        label: role,
        delivery: 'parent',
        signal: rt.delivery.lifetimeSignal,
        parent: rootAgent,
        prompt: [{ type: 'text', text: promptText }],
        cwd: root,
      }
      if (requestedName !== '') spec.name = requestedName
      if (Object.keys(agentOptions).length > 0) spec.agentOptions = agentOptions
      try {
        res = await sub.startActivation(spec)
        usedName = String((res && res.name) || requestedName || '')
        if (requestedName !== primary.name) nameFallback = requestedName === '' ? 'auto' : `alias:${requestedName}`
        break
      } catch (e) {
        const code = String((e && e.code) || '')
        tried.push(`${requestedName || '(auto)'}:${code || (e && e.message) || 'error'}`)
        if (code === 'DUPLICATE_AGENT_NAME' || code === 'INVALID_AGENT_NAME') continue
        if (code === 'UNSUPPORTED_CAPABILITY' && Object.keys(agentOptions).length > 0) {
          // 有些 provider 不支持子会话 agentOptions:去掉再试一次。
          delete spec.agentOptions
          try {
            res = await sub.startActivation(spec)
            usedName = String((res && res.name) || requestedName || '')
            agentOptionsNote = `⚠️ 该 provider 拒绝了 ${askedAgentOptions};已按继承档位派出`
            break
          } catch (e2) {
            activationError = e2
            tried.push(`${requestedName || '(auto)'}:${String((e2 && e2.code) || '') || String((e2 && e2.message) || e2)}`)
            if (String((e2 && e2.code) || '') === 'DUPLICATE_AGENT_NAME') continue
            break
          }
        }
        activationError = e
        break
      }
    }
    if (!res) {
      if (taskObj && rt.teamBoard) await rt.teamBoard.drop(rootAgent, taskObj, exec && exec.signal)
      const code = String((activationError && activationError.code) || '')
      const vf = versionFieldsOf()
      return {
        ...vf,
        status: 'error', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
        provider, tried,
        note: profileFallback + `派出失败(startActivation):${String((activationError && activationError.message) || activationError || '未知错误')}`
          + `\n▪ provider=${provider};已尝试名字:${tried.join(' / ') || '无'}`
          + versionMismatchHint(vf.versions),
        ...(code === 'UNAUTHORIZED'
          ? { nextActions: ['主会话根 Agent 可能已不在线:在本会话重试,或新开一个工作流会话', 'relay action=status 看 subagent 树'] }
          : { nextActions: ['relay action=providers 看 provider 现场', 'relay action=status 看当前绑定与树'] }),
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    const childId = String((res && res.childId) || '')
    if (childId === '') {
      if (taskObj && rt.teamBoard) await rt.teamBoard.drop(rootAgent, taskObj, exec && exec.signal)
      const vf = versionFieldsOf()
      return {
        ...vf,
        status: 'error', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
        note: 'startActivation 返回了,但拿不到子会话 id —— 本次不算派出成功。' + versionMismatchHint(vf.versions),
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }
    if (usedName === '') usedName = String((res && res.name) || primary.name || '')
    rt.roles.bind(root, role, {
      agentId: childId, memberName: usedName, channel: 'subagent',
      label: roleDef.label, readonly, readonlyBasis, at: makeTS(), cwd: root,
      parentSession: String(rootAgent.id || ''),
      cycleId: currentCycle,
    })
    /**
     * 0.3.1:把本次 `writeScopes` 写进**角色绑定记录** —— L1 运行期写守卫按它判定
     * `write`/`edit` 目标是否在允许范围。`roles.bind` 的记录字段是固定白名单(本批
     * 不改 roles.js),所以绑完后直接补在这个角色记录上(store 会原样持久化)。
     * 0.3.2:`cycleId` 同理(绑定属于哪一轮;旧轮绑定在下次 spawn 时自动重绑)。
     */
    {
      const boundRec = slot.roleAgents && slot.roleAgents[role]
      if (boundRec && typeof boundRec === 'object') {
        boundRec.writeScopes = preflight.wantedScopes.slice()
        boundRec.writeIsolation = writeIsolationMode
        boundRec.cycleId = currentCycle
      }
    }
    slot.enteredRoles = slot.enteredRoles && typeof slot.enteredRoles === 'object' ? slot.enteredRoles : {}
    slot.enteredRoles[role] = makeTS()
    if (usedName !== '' && slot.subagentNames) slot.subagentNames[role] = usedName

    if (taskObj && rt.teamBoard && taskBoard.taskId) {
      const assigned = await rt.teamBoard.assign(rootAgent, taskObj, childId, exec && exec.signal)
      if (assigned.ok) {
        taskBoard.assigned = true
        if (assigned.task) taskObj = assigned.task
      } else {
        taskBoard.error = String(assigned.reason || '分配失败')
      }
    }

    const install = readonly
      ? installReadonly(childId, { readonly: true, readonlyBasis })
      : null
    if (reqEntry.bypassByRoot) {
      rt.store.pushLedger(slot, {
        ts: makeTS(), from: rt.MAIN_SESSION_ROLE, to: role, status: '⚠️ 未确认即派活',
        note: `${reqEntry.cycleText}主会话在需求未确认时亲手派出生产角色(放行但留痕)`, summary: String(a.prompt || ''),
      })
    }
    // 项目级统计:此前只有 lifetime/activity 加了 spawns,项目槽的 spawns 永远是 0。
    // 放在 afterSpawn 之前,让它的 store.save() 一并落盘。
    if (typeof rt.bumpStat === 'function') rt.bumpStat(slot, 'spawns')
    else if (slot && slot.stats && typeof slot.stats === 'object') slot.stats.spawns = (Number(slot.stats.spawns) || 0) + 1
    rt.markActive(root, `relay_spawn:${role}`)
    rt.afterSpawn(slot, profile, root, a)

    const restriction = install && install.restriction ? install.restriction : { ok: false, denied: [] }
    const guard = install && install.guard ? install.guard : { ok: false }
    const policy = readonlyPolicySnapshot()
    const retry = install && install.retry ? install.retry : null
    const readonlyInstallState = !install
      ? ''
      : (install.deferred === true ? 'deferred' : (install.ok === true ? 'immediate' : 'failed'))
    return {
      ...versionFieldsOf(),
      status: 'spawned', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
      provider, agentId: childId, subagentName: usedName, parentId: String(rootAgent.id || ''),
      writeIsolationMode,
      writeIsolationScopes: preflight.wantedScopes.slice(),
      ...(writeIsolationMode === 'enforce' && preflight.wantedScopes.length === 0
        ? { writeIsolationWarning: `写隔离=enforce,但本次没有传 writeScopes —— @${role} 运行期 write/edit 会被拒(no_write_scope;docs/workflow/**、AGENTS.md、.active 除外)` }
        : {}),
      ...(nameFallback !== '' ? { nameFallback } : {}),
      ...(interrupted !== '' ? { forceInterrupted: interrupted } : {}),
      // 0.3.2:绑定属于当前轮;旧轮绑定会自动 interrupt 并重绑(无需 force)
      cycle: currentCycle, bindingCycle,
      ...(cycleRebind
        ? {
          cycleRebound: true,
          cycleReboundFrom: bindingCycle,
          cycleReboundAgent: String(existing.agentId),
          cycleReboundNote: `旧绑定属于${cycleLabel(bindingCycle)},当前为${cycleLabel(currentCycle)};本次已 interrupt 旧会话并按当前轮重派(无需 force)`,
          ...(cycleInterrupted !== '' ? { cycleInterrupted } : {}),
        }
        : {}),
      ...(reboundFrom !== ''
        ? { reboundFrom, reboundReason: 'agent-not-found', reboundNote: '旧绑定在宿主里已不存在,本次自动重绑(无需 force)' }
        : {}),
      personaMode: 'prompt', envNotesMode: 'prompt', envNotesInjected: true,
      readonly, readonlyBasis,
      ...(readonlyOverride !== '' ? { readonlyOverride } : {}),
      ...(reqEntry.bypassByRoot ? { bypassed: true, bypassNote: bypassNoteText(reqEntry.cycleText) } : {}),
      ...(askedAgentOptions !== ''
        ? (agentOptionsNote !== '' ? { agentOptionsUnsupported: askedAgentOptions, agentOptionsNote } : { agentOptionsApplied: askedAgentOptions })
        : {}),
      ...(readonly ? {
        readonlyRestriction: restriction.ok,
        readonlyDenied: restriction.denied || [],
        readonlySpawnDenied: restriction.spawnDenied === true,
        ...(restriction.ok ? {} : { readonlyRestrictionWhy: restriction.why || '' }),
        derivedGuard: guard.ok === true,
        ...(guard.ok ? {} : { derivedGuardWhy: guard.why || '' }),
        readonlyInstall: readonlyInstallState,
        readonlyPolicy: policy.mode,
        readonlyAllowCount: policy.allow.length,
        readonlyDeniedCount: (restriction.denied || []).length,
        ...(policy.unsafe.length > 0 ? { readonlyUnsafeAllow: policy.unsafe } : {}),
        // 直接返回共享的 retry 状态:后续 agent/created / tools/execute 的重试会更新它
        // (宿主返回给模型时会做一次 JSON 快照,与普通回执语义一致)。
        readonlyRetry: retry || {
          attempts: 0, retries: 0, lastError: '', lastAt: '', applied: false, deferred: false,
        },
      } : {}),
      taskBoard,
      // D-11/M-04:默认(未 enforce)的依赖/写作用域告警;不可用时带 unavailable 说明。
      ...preflight.fields,
      ...(a.profile !== undefined && a.profile !== null && String(a.profile) !== ''
        ? {
          profileRequested: String(a.profile),
          profilePersisted: persistProfile ? profile.id : false,
          ...(persistProfile ? {} : { profileApplied: 'single' }),
        }
        : {}),
      note: `已派出(subagent 树):@${role} → agent=${childId.slice(0, 8)}${usedName ? ` (name=${usedName})` : ''}`
        + (taskBoard.taskId ? `;任务板 ${taskBoard.taskId}${taskBoard.assigned ? '(已分配)' : '(待分配/未分配)'}` : '')
        + (nameFallback !== '' ? `;名字 ${primary.name} 被占,回退 ${nameFallback}` : '')
        + (interrupted !== '' ? `;已停止旧会话 ${interrupted.slice(0, 8)}` : '')
        + (cycleRebind
          ? `;旧绑定属于${cycleLabel(bindingCycle)}(当前${cycleLabel(currentCycle)}),已自动重绑(无需 force)`
          : '')
        + (reboundFrom !== '' ? `;旧绑定 ${reboundFrom.slice(0, 8)} 已失联,自动重绑(无需 force)` : '')
        + (a.profile !== undefined && a.profile !== null && String(a.profile) !== '' && !persistProfile
          ? `;profile=${a.profile} **仅本次派活生效**,项目档案未改(要固定请 setProfile=true)`
          : '')
        + (persistProfile ? `;项目档案已切到 ${profile.id}` : '')
        + (readonly
          ? `\n▪ 只读边界:${policy.mode} 白名单(保留 ${policy.allow.length} 个只读工具;逐名 restrict 收走 ${(restriction.denied || []).length} 个;未知工具默认拒绝)`
            + `\n▪ 只读收窄:${restriction.ok ? `✓ 逐名 restrict(${restriction.denied.join(', ') || '无'})` : `⚠️ 没补上(${restriction.why || 'unknown'})`}`
            + `\n▪ 派生路径闸门:${guard.ok ? '✓ 已挂上(白名单外一律拒绝)' : `⚠️ 没挂上(${guard.why || 'unknown'})`}`
            + (policy.unsafe.length > 0 ? `\n▪ ⚠️ 只读例外逃生口已启用(用户显式承担风险):${policy.unsafe.join(', ')}` : '')
            + (install.deferred
              ? `\n▪ ⏱ 子会话还没上线:加固已排程在 agent/created 时补装(重试 attempts=${retry ? retry.attempts : 0})`
              : '')
            + (readonlyInstallState === 'failed'
              ? `\n▪ ❌ 只读加固失败:${install.why || '未知原因'};本次**不记账**,已保留重试信息,`
                + '后续 agent/created 与每次工具调用前会继续重试 —— 在成功前该会话的写/派生工具由工具执行期闸门拒绝'
              : '')
            + (retry && Number(retry.attempts) > 0 && !install.deferred
              ? `\n▪ 只读重试:attempts=${retry.attempts};最后错误=${retry.lastError || '无'}`
              : '')
          : '')
        + (agentOptionsNote ? `\n▪ ${agentOptionsNote}` : '')
        + `\n▪ 通道:同一棵 subagent 树(cwd=${root});任务板:${taskBoard.enabled ? (taskBoard.taskId ? '已接入' : `失败(${taskBoard.error || '未知'})`) : `未启用(${taskBoard.reason || ''})`}`
        + `\n▪ 需求轮次:${cycleLabel(currentCycle)}${cycleRebind ? `(旧绑定${cycleLabel(bindingCycle)} → 已重绑)` : ''}`
        + `\n▪ 写隔离=${writeIsolationMode}(生效值;项目 .active 可覆盖档案);本角色 writeScopes=${preflight.wantedScopes.length > 0 ? preflight.wantedScopes.join(', ') : '(未登记)'}`
        + (writeIsolationMode === 'enforce' && preflight.wantedScopes.length === 0
          ? `\n⚠️ 写隔离=enforce 且未登记 writeScopes:@${role} 的 write/edit 会在运行期被拒(no_write_scope;docs/workflow/**、AGENTS.md、.active 例外)`
          : '')
        + (preflight.noteLines.length > 0 ? `\n${preflight.noteLines.join('\n')}` : ''),
      ...(unknown ? { unknownProfile: unknown } : {}),
    }
  }

  // ── 工具定义 ──────────────────────────────────────────────────────────────

  const tool = {
    name: 'relay_spawn',
    description: '派一个角色会话(dsh-dev-workflow,DSH 0.2.2):用 subagents.startActivation 在**同一棵 subagent 树**里建子会话,'
      + '显式 cwd 到项目根;有 Agent Teams 任务板时顺手建任务并分配。首条成功的 relay_spawn 即激活项目(记私有状态,无需建文件)。'
      + '只读角色不能调用;force/profile 只有协调者或主会话能用。',
    parameters: {
      type: 'object',
      properties: {
        role: { type: 'string', description: '角色 id(必填);须匹配 ^[a-z0-9]+(?:-[a-z0-9]+)*$,且在档案角色集里' },
        prompt: { type: 'string', description: '初始指令(随开场指令下发)' },
        provider: { type: 'string', description: 'subagent provider;默认挑名字含 spawn 的' },
        readonly: { type: 'boolean', description: '只读工具集;默认取档案设定(只有主会话可覆盖)' },
        force: { type: 'boolean', description: '已登记时强制重派(仅协调者/主会话);会先 interrupt 旧会话' },
        bypass: { type: 'boolean', description: '主会话在需求未确认时显式放行生产角色(每轮都要重新给;默认 false=bypass_required;台账/回执红字留痕)' },
        ...ROOT_PROP,
        profile: { type: 'string', description: '本次档案(仅协调者/主会话;默认**不改项目记忆**,单次生效)' },
        setProfile: { type: 'boolean', description: 'true=把项目档案切到 profile 并落盘(默认 false:单次生效)' },
        persona: { type: 'string', description: '覆盖角色人格文本' },
        model: { type: 'string', description: '覆盖模型 id(透传到 agentOptions;provider 支持时生效)' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: '覆盖 reasoning effort(透传到 agentOptions)' },
        writeScopes: { type: 'array', items: { type: 'string' }, description: '任务板写作用域/运行期写守卫范围(项目相对路径前缀);与同项目未完成任务重叠时,写隔离=enforce 默认硬拦、warn 只警告;enforce=true/false 可显式覆盖' },
        blockedBy: { type: 'array', items: { type: 'string' }, description: '前置任务 id 列表(写进任务板);未完成时默认只警告,enforce=true 才拦' },
        enforce: { type: 'boolean', description: '显式覆盖:true=依赖/写冲突硬拦;false=只警告;缺省时写冲突按生效 writeIsolation、依赖按旧默认(只警告)' },
      },
      required: ['role'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        const v = value || {}
        const lines = [`relay_spawn ${v.status || 'ok'}${v.role ? ` @${v.role}` : ''}`]
        if (v.version) lines.push(`插件:${NAME} v${v.version}(本进程已加载)`)
        // relay_spawn 历史口径:build 用「—— 重启 DSH」,且不单独报自证失效 —— options 逐字保留
        lines.push(...versionWarnLines(v.versions, { build: 'short', unverifiable: false }))
        if (v.unknownProfile) lines.push(`⚠️ 你请求的 profile「${v.unknownProfile}」不存在 → 本次按 profile=${v.profileId} 执行`)
        if (v.root) lines.push(`项目根:${v.root}`)
        if (v.profileId) lines.push(`档案:${v.profileId}`)
        if (v.writeIsolationMode) {
          lines.push(`写隔离:${v.writeIsolationMode}`
            + (Array.isArray(v.writeIsolationScopes) && v.writeIsolationScopes.length > 0
              ? ` | 本角色 writeScopes=${v.writeIsolationScopes.join(', ')}`
              : ''))
        }
        if (v.writeIsolationWarning) lines.push(`⚠️ ${v.writeIsolationWarning}`)
        if (v.transport) lines.push(`通道:${v.transport === 'subagent' ? 'subagent 树(直投/代投同树)' : String(v.transport)}`)
        if (v.provider) lines.push(`provider=${v.provider}`)
        if (v.agentId) lines.push(`agent=${String(v.agentId).slice(0, 12)}${v.subagentName ? ` | name=${v.subagentName}` : ''}${v.parentId ? ` | parent=${String(v.parentId).slice(0, 8)}` : ''}`)
        if (v.taskBoard) {
          const tb = v.taskBoard
          lines.push(`任务板:${tb.enabled
            ? (tb.taskId ? `${tb.taskId}${tb.assigned ? '(已分配)' : '(未分配)'}` : `失败(${tb.error || '未知'})`)
            : `未启用(${tb.reason || 'Team 未开启'})`}`)
        }
        if (Array.isArray(v.blockedByPending) && v.blockedByPending.length > 0) {
          lines.push(`依赖未完成(${v.enforce === true ? '已硬拦' : '仅警告'}):`
            + v.blockedByPending.map((p) => `${p.id}=${p.status}`).join(', '))
        }
        if (Array.isArray(v.writeScopeConflicts) && v.writeScopeConflicts.length > 0) {
          lines.push(`写作用域冲突(${v.enforce === true ? '已硬拦' : '仅警告'}):`
            + v.writeScopeConflicts.map((c) => `${c.taskId}${c.subject ? `「${c.subject}」` : ''}[${(c.scopes || []).join(', ')}]`).join(' / '))
        }
        if (v.blockedByUnavailable) lines.push(`依赖未检查:任务板不可用(${v.blockedByUnavailable})—— 不因依赖拒绝派活`)
        if (v.writeScopeUnavailable) lines.push(`写作用域未检查:任务板不可用(${v.writeScopeUnavailable})`)
        if (v.personaMode) lines.push(`人格注入=${v.personaMode}${v.envNotesMode ? ` | 环境约束=${v.envNotesMode}` : ''}`)
        if (v.readonly !== undefined) lines.push(`只读=${v.readonly ? '是' : '否'}${v.readonlyBasis ? `(依据=${v.readonlyBasis})` : ''}${v.readonlyOverride ? ` | ${v.readonlyOverride}` : ''}`)
        if (v.agentOptionsApplied) lines.push(`档位已应用:${v.agentOptionsApplied}`)
        if (v.agentOptionsUnsupported) lines.push(`⚠️ 档位未生效:${v.agentOptionsUnsupported}${v.agentOptionsNote ? ` —— ${v.agentOptionsNote}` : ''}`)
        if (v.forceInterrupted) lines.push(`↻ 已停止旧会话 ${String(v.forceInterrupted).slice(0, 8)}`)
        if (v.cycle) lines.push(`需求轮次:第 ${v.cycle} 轮${v.bindingCycle && v.bindingCycle !== v.cycle ? `(旧绑定属于第 ${v.bindingCycle} 轮)` : ''}`)
        if (v.cycleRebound) lines.push(`↻ ${v.cycleReboundNote || '旧绑定属于上一轮,本次已自动重绑(无需 force)'}`)
        if (v.reboundFrom) lines.push(`↻ 旧绑定已失联,自动重绑:${String(v.reboundFrom).slice(0, 8)}(无需 force)`)
        if (Array.isArray(v.blockedByPending) && v.blockedByPending.length > 0) {
          lines.push(`⚠️ 任务依赖未完成:${v.blockedByPending.map((x) => `${x.id}[${x.status}]`).join('、')}(默认只警告;要硬拦传 enforce=true)`)
        }
        if (Array.isArray(v.writeScopeConflicts) && v.writeScopeConflicts.length > 0) {
          lines.push(`⚠️ 写作用域重叠:${v.writeScopeConflicts.map((c) => `${c.taskId}(${(c.scopes || []).join(',')})`).join('、')}(默认只警告;要硬拦传 enforce=true)`)
        }
        if (v.nameFallback) lines.push(`名字回退:${v.nameFallback}`)
        if (v.bypassed) lines.push(v.bypassNote || '⚠️ 未确认即派活(主会话放行),已记台账一笔')
        if (v.requirement && v.requirement.state) lines.push(`需求门:${v.requirement.state}(${v.requirement.mode})${v.requirement.cycle ? ` | ${v.requirement.cycle}` : ''}`)
        if (v.readonlyRestriction !== undefined) {
          lines.push(`只读边界:${v.readonlyPolicy || 'allow-list'} 白名单(保留 ${v.readonlyAllowCount ?? '?'} 个只读工具;逐名收走 ${v.readonlyDeniedCount ?? '?'} 个;未知工具默认拒绝)`)
          lines.push(`只读收窄:${v.readonlyRestriction ? `✓ 逐名 restrict(${(v.readonlyDenied || []).join(', ') || '无'})` : `⚠️ 没补上(${v.readonlyRestrictionWhy || '未知'})`}`)
          lines.push(`派生路径闸门:${v.derivedGuard ? '✓ 已挂上(白名单外一律拒绝)' : `⚠️ 没挂上(${v.derivedGuardWhy || '未知'})`}`)
          if (Array.isArray(v.readonlyUnsafeAllow) && v.readonlyUnsafeAllow.length > 0) {
            lines.push(`⚠️ 只读例外逃生口已启用(用户显式承担风险):${v.readonlyUnsafeAllow.join(', ')}`)
          }
          if (v.readonlyInstall === 'deferred') {
            lines.push('⏱ 时序:子会话还没上线,加固在 agent/created 时补装 —— 第一轮工具面可能未覆盖')
          }
          if (v.readonlyInstall === 'failed') {
            lines.push('❌ 只读加固失败:两层都没装上;本次不记账,后续 agent/created 与每次工具调用前会继续重试')
            if (v.readonlyRestrictionWhy) lines.push(`   restrict:${v.readonlyRestrictionWhy}`)
            if (v.derivedGuardWhy) lines.push(`   guard:${v.derivedGuardWhy}`)
          }
          if (v.readonlyRetry) {
            lines.push(`只读重试:attempts=${v.readonlyRetry.attempts}${v.readonlyRetry.lastError ? ` | 最后错误=${v.readonlyRetry.lastError}` : ''} | 已应用=${v.readonlyRetry.applied ? '是' : '否'}`)
          }
        }
        if (v.note) for (const seg of String(v.note).split('\n')) lines.push(seg)
        if (Array.isArray(v.nextActions) && v.nextActions.length > 0) for (const n of v.nextActions) lines.push(`→ ${n}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(a, exec) {
      try {
        return await spawnRole({ a: a || {}, exec })
      } catch (e) {
        return {
          status: 'error', role: String((a && a.role) || ''),
          note: `relay_spawn 执行失败:${String((e && e.message) || e)}`,
          stack: String((e && e.stack) || '').split('\n').slice(0, 4).join('\n'),
        }
      }
    },
  }

  return { tool, spawnRole, applyReadonlyTo, installReadonly }
}
