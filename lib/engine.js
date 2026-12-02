/**
 * dsh-dev-workflow — **自动流程引擎(骨架,默认关)**。
 *
 * 对应 `docs/auto-engine-spike.md` 的 WP-24 / WP-25 与 D-20~D-25:
 *
 *   · **默认关**:项目级 opt-in = `.active` 里 `engine=on` **且** 档案 `engine !== false`;
 *     两个开关缺一不可(D-22)。插件**绝不**自动写 `.active` / 改档案 —— 不满足时只回
 *     `engine_not_opted_in` 并给出两条人工出路。
 *   · **纯逻辑为主**:本模块不读盘、不落盘、不持有定时器。`stepEngine()` 只改传入的槽
 *     对象并返回新状态,保存由调用方(`relay action=engine` / `relay.engineTick`)做。
 *   · **D-7 硬停**:spawn 结果 `deferred` / `bypass_required` → `paused_on_requirement_gate`,
 *     立即停止,把 `pausedRoles` / `pendingRequirement` 留给主会话;**绝不**调用
 *     approve / bypass / selfCertified。这是代码级约定,不依赖调用方自觉。
 *   · **预算(D-24)**:单次 step 最多 3 个动作、2 次 spawn;连续 2 次失败 → `halted`。
 *   · **事件驱动**:没有后台定时器;`relay.engineTick()` 由 feature 的 `tools/post-execute`
 *     触发(带 in-memory busy + 1500ms 节流),重启后状态从 `state.json` 恢复。
 *
 * 状态机(与 spike §5.1 一致,`awaiting_confirm` 留给后续 WP):
 *
 * ```text
 * off ──on──> running ──(无可派角色/角色已在)──> idle
 *                 ├──(D-7 门)──> paused_on_requirement_gate ──approve 后 step──> running
 *                 └──(连续失败 ≥2)──> halted ──on(重置计数)──> running
 * ```
 *
 * 只使用 `spawn({role, prompt, exec})` 这一条派活入口(由调用方注入,通常是
 * `spawn-tool.spawnRole`)。本模块**没有** approve / interrupt / archive 的任何引用。
 */

import { makeTS } from './text.js'
import { phaseNextSuggestion } from './state/doc.js'

/** 引擎状态机五态(与 spike §5.1 一致)。 */
export const ENGINE_STATES = ['off', 'running', 'idle', 'paused_on_requirement_gate', 'halted']

/** 允许 stepEngine 动作的三态(off / halted 直接返回;不动作也不改计数)。 */
export const ENGINE_ACTIVE_STATES = ['running', 'idle', 'paused_on_requirement_gate']

/** 控制面 `relay action=engine engineState=` 的合法值。 */
export const ENGINE_CONTROLS = ['on', 'off', 'halt', 'status', 'step']

/** D-24 预算(写死;要改口径先改 spike / 测试)。 */
export const ENGINE_LIMITS = Object.freeze({
  maxActionsPerStep: 3,
  maxSpawnsPerStep: 2,
  failuresBeforeHalt: 2,
  /** engineTick 的最小间隔(毫秒);配合 in-memory busy 防递归/风暴。 */
  tickThrottleMs: 1500,
})

/** 引擎回执/状态里 pauseReason 的取值(直接沿用 spawnRole 的 status)。 */
export const ENGINE_PAUSE_REASONS = ['deferred', 'bypass_required']

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

/** 非负整数计数(脏值一律 0,不猜)。 */
function countOf(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function strOf(v) {
  if (typeof v === 'string') return v
  if (v === undefined || v === null) return ''
  return String(v)
}

function cloneJson(v) {
  try { return JSON.parse(JSON.stringify(v)) } catch { return null }
}

/**
 * 引擎状态的**唯一默认形状**。任何缺省/旧槽都归一到这里。
 *
 * 说明:`failures` 是**连续失败**计数(成功一次即清零),用于"连续 2 次失败 → halted";
 * `rounds/actions/spawns` 是单调累计(跨实例合并取 max),`enabledAt` 只在 `engineState=on`
 * 时刷新,`updatedAt/lastStepAt` 由每次 step 刷新。
 *
 * @returns {object}
 */
export function defaultEngine() {
  return {
    state: 'off',
    enabledAt: '',
    updatedAt: '',
    lastStepAt: '',
    lastAction: '',
    lastError: '',
    pausedReason: '',
    pausedRoles: [],
    pendingRequirement: null,
    rounds: 0,
    actions: 0,
    spawns: 0,
    failures: 0,
  }
}

/**
 * 归一一个引擎状态(纯函数,幂等)。旧槽没有 `engine` 字段 → 默认 `off`;
 * 未知 `state` 回落 `off`,非法计数回落 0,`pendingRequirement` 只认普通对象。
 *
 * @param {any} raw
 * @returns {object} 与 `defaultEngine()` 同形状的新对象(不持有入参引用)。
 */
export function normalizeEngine(raw) {
  const o = isPlainObject(raw) ? raw : {}
  const state = ENGINE_STATES.indexOf(strOf(o.state)) !== -1 ? strOf(o.state) : 'off'
  const pausedRoles = []
  for (const item of Array.isArray(o.pausedRoles) ? o.pausedRoles : []) {
    const id = typeof item === 'string' ? item.trim() : ''
    if (id !== '' && pausedRoles.indexOf(id) === -1) pausedRoles.push(id)
  }
  return {
    state,
    enabledAt: strOf(o.enabledAt),
    updatedAt: strOf(o.updatedAt),
    lastStepAt: strOf(o.lastStepAt),
    lastAction: strOf(o.lastAction),
    lastError: strOf(o.lastError),
    pausedReason: strOf(o.pausedReason),
    pausedRoles,
    pendingRequirement: isPlainObject(o.pendingRequirement) ? cloneJson(o.pendingRequirement) : null,
    rounds: countOf(o.rounds),
    actions: countOf(o.actions),
    spawns: countOf(o.spawns),
    failures: countOf(o.failures),
  }
}

/**
 * 双开关判定(D-22):`.active` 里 `engine=on` **且** 档案 `engine !== false`。
 *
 * 纯函数、只读;不满足时**不改任何文件/状态**,由调用方回 `engine_not_opted_in`。
 *
 * @param {object} active - `gate.readActive()` / `parseActive()` 的结果。
 * @param {object} profile - 已归一化档案(读 `profile.engine`)。
 * @returns {{ok:boolean, reason:string, note:string}}
 */
export function engineOptIn(active, profile) {
  if (profile && profile.engine === false) {
    return {
      ok: false,
      reason: 'profile_engine_off',
      note: '档案里 engine=false(档案级关了自动流程引擎)',
    }
  }
  const a = isPlainObject(active) ? active : {}
  if (a.unreadable === true) {
    return {
      ok: false,
      reason: 'active_unreadable',
      note: '.active 读不出来:无法证明 engine=on,按未 opt-in 处理(修好权限后重试)',
    }
  }
  if (a.off === true) {
    return {
      ok: false,
      reason: 'active_off',
      note: '.active 里写了 off(项目被显式关闭):引擎不会启用',
    }
  }
  if (strOf(a.engine).toLowerCase() !== 'on') {
    return {
      ok: false,
      reason: 'active_engine_off',
      note: '.active 里没有 engine=on(项目级开关未打开)',
    }
  }
  return { ok: true, reason: '', note: '' }
}

/**
 * 当前阶段允许派哪些角色。
 *
 * 口径(用户拍板):`phaseNextSuggestion(phase)` 的 `be/fe` 拆开,只保留**本档案真实角色**。
 * 例:`phase=pm → ['arch']`;`phase=arch → ['be','fe']`;`phase=be → ['qa']`;`phase=done → []`。
 * 纯函数,便于单测。
 *
 * @param {string} phase - `pm|arch|be|fe|qa|done`(空/未知 → 没有候选)。
 * @param {object} profile
 * @returns {string[]}
 */
export function engineCandidates(phase, profile) {
  const suggestion = phaseNextSuggestion(phase)
  if (strOf(suggestion) === '') return []
  const known = new Set(((profile && profile.roles) || []).map((r) => String((r && r.id) || '')))
  const out = []
  for (const raw of String(suggestion).split('/')) {
    const id = raw.trim()
    if (id !== '' && known.has(id) && out.indexOf(id) === -1) out.push(id)
  }
  return out
}

/** 自动流程引擎的固定 prompt(用户拍板:一句话,含"不要绕过需求门")。 */
export function enginePrompt(phase) {
  const p = strOf(phase).trim() === '' ? '(未设置)' : strOf(phase).trim()
  return `【自动流程引擎】阶段 ${p}:按人格/项目档案推进;遇需求未确认或需要用户决策时停下回报,不要绕过需求门。`
}

/**
 * **只读**快照(不改槽、不落盘)。`engineSnapshot(slot, active, profile)` 供
 * `relay action=engine engineState=status` / 回执渲染使用。
 *
 * @returns {object} 固定形状:`{state,enabled,optIn,enabledAt,updatedAt,lastStepAt,lastAction,
 *   lastError,pausedReason,pausedRoles,pendingRequirement,rounds,actions,spawns,failures,budget}`
 */
export function engineSnapshot(slot, active, profile) {
  const e = normalizeEngine(slot && slot.engine)
  const optIn = engineOptIn(active, profile)
  return {
    state: e.state,
    enabled: optIn.ok === true,
    optIn: { ok: optIn.ok === true, reason: optIn.reason, note: optIn.note },
    enabledAt: e.enabledAt,
    updatedAt: e.updatedAt,
    lastStepAt: e.lastStepAt,
    lastAction: e.lastAction,
    lastError: e.lastError,
    pausedReason: e.pausedReason,
    pausedRoles: e.pausedRoles.slice(),
    pendingRequirement: e.pendingRequirement ? cloneJson(e.pendingRequirement) : null,
    rounds: e.rounds,
    actions: e.actions,
    spawns: e.spawns,
    failures: e.failures,
    budget: {
      maxActionsPerStep: ENGINE_LIMITS.maxActionsPerStep,
      maxSpawnsPerStep: ENGINE_LIMITS.maxSpawnsPerStep,
      failuresBeforeHalt: ENGINE_LIMITS.failuresBeforeHalt,
    },
  }
}

/** 失败原因(回执里 `reason` 字段;只取一句可读文本)。 */
function reasonOf(res) {
  if (!res || typeof res !== 'object') return ''
  return strOf(res.reason || res.note || res.error || '')
}

/** 从 spawn 结果里取需求门信息(`requirement` / `gate` 字段);取不到给 null。 */
function requirementOf(res) {
  if (!res || typeof res !== 'object') return null
  for (const key of ['requirement', 'gate']) {
    if (isPlainObject(res[key])) return cloneJson(res[key])
  }
  return null
}

/**
 * 执行**一个 step**(纯逻辑:不落盘;由调用方保存 `slot.engine`)。
 *
 * 只在 `running / idle / paused_on_requirement_gate` 时动作;`off / halted` 原样返回。
 * 候选角色来自调用方传入的 `phase`(`stateTools.statusTool` 读出)——
 * `phaseNextSuggestion` 是唯一映射来源。
 *
 * spawn 结果映射(严格按用户拍板):
 *   · `spawned` → 成功:`spawns++ / actions++`,连续失败清零;
 *   · `exists` → 跳过(不计失败、不计 actions);
 *   · `deferred` / `bypass_required` → `state='paused_on_requirement_gate'`,
 *     记录 `pausedRoles/pendingRequirement`,**立即停止**(不 approve、不 bypass);
 *   · 其它(含抛错/`spawn_denied`/`unavailable`…)→ `failures++ / actions++`;
 *     连续 2 次失败 → `halted`。
 *
 * 单步预算:动作 ≤3、spawn ≤2;`rounds++` 每次实际 step 一次。
 *
 * @param {object} input
 * @param {object} input.slot - 项目槽(会被就地改 `slot.engine`;调用方负责保存)
 * @param {string} [input.root]
 * @param {object} input.profile
 * @param {object} [input.exec]
 * @param {(arg:{role:string,prompt:string,exec:object})=>Promise<object>} input.spawn
 * @param {object} [input.logger]
 * @param {string} [input.phase]
 * @returns {Promise<{state:string, actions:Array<{role:string,status:string,reason?:string}>, engine:object, phase:string}>}
 */
export async function stepEngine(input) {
  const o = input || {}
  const slot = o.slot
  const profile = o.profile
  const phase = strOf(o.phase)
  const spawn = typeof o.spawn === 'function' ? o.spawn : null
  const engine = normalizeEngine(slot && slot.engine)
  const actions = []
  const out = () => ({ state: engine.state, actions, engine, phase, budget: ENGINE_LIMITS })

  // 就地持有归一后的对象(不落盘):调用方负责 `slot.engine = result.engine` + 保存。
  if (!slot) return out()
  slot.engine = engine
  // off / halted:直接返回(不改时间戳、不加轮次)
  if (ENGINE_ACTIVE_STATES.indexOf(engine.state) === -1) return out()
  if (!spawn) {
    engine.state = 'idle'
    engine.lastAction = 'engine:no-spawn'
    return out()
  }

  const now = makeTS()
  engine.updatedAt = now
  engine.lastStepAt = now
  engine.rounds += 1

  const candidates = engineCandidates(phase, profile)
  let actionsTaken = 0
  let spawnsTaken = 0
  let spawnedThisStep = 0
  let failedThisStep = 0
  let stopped = false

  for (let i = 0; i < candidates.length; i += 1) {
    if (actionsTaken >= ENGINE_LIMITS.maxActionsPerStep) break
    if (spawnsTaken >= ENGINE_LIMITS.maxSpawnsPerStep) break
    const role = candidates[i]
    let res = null
    try {
      res = await spawn({ role, prompt: enginePrompt(phase), exec: o.exec })
    } catch (e) {
      // 派活入口抛错:按一次失败处理,绝不把异常冒给宿主(日志由调用方打)。
      res = { status: 'error', role, reason: String((e && e.message) || e) }
    }
    const status = strOf(res && res.status)
    if (status === 'spawned') {
      actionsTaken += 1
      spawnsTaken += 1
      spawnedThisStep += 1
      engine.spawns += 1
      engine.actions += 1
      engine.failures = 0
      engine.lastError = ''
      engine.lastAction = `engine:spawn:${role}`
      actions.push({ role, status })
      continue
    }
    if (status === 'exists') {
      // 已绑定:不是失败、不占动作预算;继续看下一个候选。
      engine.lastAction = `engine:exists:${role}`
      actions.push({ role, status })
      continue
    }
    if (ENGINE_PAUSE_REASONS.indexOf(status) !== -1) {
      // D-7 硬停:只记录,不 approve / 不 bypass / 不重试;把剩余候选一并列出。
      engine.state = 'paused_on_requirement_gate'
      engine.pausedReason = status
      engine.pausedRoles = candidates.slice(i)
      engine.pendingRequirement = requirementOf(res)
      engine.lastAction = `engine:paused:${role}`
      actions.push({ role, status, ...(reasonOf(res) !== '' ? { reason: reasonOf(res) } : {}) })
      stopped = true
      break
    }
    // 其它状态(含 error / spawn_denied / unavailable / archived …):算一次失败动作。
    const reason = reasonOf(res)
    engine.failures += 1
    engine.actions += 1
    actionsTaken += 1
    failedThisStep += 1
    engine.lastError = `${status || 'error'}${reason !== '' ? `:${reason}` : ''}`
    engine.lastAction = `engine:failed:${role}`
    actions.push({ role, status: status || 'error', ...(reason !== '' ? { reason } : {}) })
    if (engine.failures >= ENGINE_LIMITS.failuresBeforeHalt) {
      engine.state = 'halted'
      stopped = true
      break
    }
  }

  if (!stopped) {
    if (engine.state === 'paused_on_requirement_gate') {
      // 门可能已被 approve:重试成功才解除暂停;仍是 paused 说明这一步没走到门。
      if (spawnedThisStep > 0) {
        engine.state = 'running'
        engine.pausedReason = ''
        engine.pausedRoles = []
        engine.pendingRequirement = null
      }
    } else if (spawnedThisStep === 0 && failedThisStep === 0) {
      // running 但没有可派角色/角色都已在 → idle(等下一次显式 step)。
      engine.state = 'idle'
      engine.lastAction = engine.lastAction || 'engine:idle'
    }
    // 单次失败(<2)保持 running:让下一次 tick 自动重试,连续 2 次才 halted。
  }

  return out()
}
