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
  READONLY_DENY,
  READONLY_SPAWN_DENY,
  READONLY_WRITE_GRANTS,
  READONLY_GUARD_DENY,
  READONLY_DENY_PREFIXES,
  ACTIVE_REL,
} from './constants.js'
import {
  makeTS,
  roleOf,
  requirementGatedRole,
  requirementStateText,
  sha256Hex,
} from './utils.js'
import { allocateSubagentName, rootTagFor } from './delivery.js'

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

/** 一个正常人都能读的任务主题(任务板 subject ≤200)。 */
function taskSubject(roleDef, goal) {
  const head = String(roleDef && roleDef.label ? roleDef.label : '').trim()
  const tail = String(goal || '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return `@${roleDef && roleDef.id ? roleDef.id : '?'} ${head}${tail ? `: ${tail}` : ''}`.slice(0, 200)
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

  // ── 只读加固 ───────────────────────────────────────────────────────────────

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
   */
  function installReadonlyRestriction(childId) {
    const { tools } = childToolsOf(childId)
    if (!tools || typeof tools.restrict !== 'function') {
      return { ok: false, why: '从 agent 的 ctx 上拿不到 tools.restrict', denied: [], spawnDenied: false }
    }
    const wanted = Array.from(new Set(READONLY_DENY.concat(READONLY_WRITE_GRANTS, READONLY_SPAWN_DENY)))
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

  /** 第二层:agent 级 guard;按名单 + 前缀拦派生/写入路径。 */
  function installReadonlyGuard(childId) {
    const { tools } = childToolsOf(childId)
    if (!tools || typeof tools.guard !== 'function') {
      return { ok: false, why: '从 agent 的 ctx 上拿不到 tools.guard' }
    }
    try {
      const dispose = tools.guard((execution) => {
        const nm = String((execution && execution.name) || '')
        const hit = READONLY_GUARD_DENY.indexOf(nm) !== -1
          || READONLY_DENY_PREFIXES.some((p) => nm.startsWith(p))
        if (!hit) return undefined
        return `只读角色不允许调用 ${nm}:它是写/派生路径工具(能绕开只读边界),`
          + '所以由这条 agent 级闸门拦下(dsh-dev-workflow)。需要更大权限时,把需求发给调度者,由它派有权限的角色。'
      })
      if (typeof dispose !== 'function') return { ok: false, why: 'guard() 没有返回 disposer' }
      rt.derivedGuards.set(`guard:${String(childId)}`, dispose)
      return { ok: true, why: '' }
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) }
    }
  }

  /** 对一个已上线的子 agent 装两层;返回自证形状。 */
  function applyReadonlyTo(ag, info) {
    const readonly = !!(info && info.readonly)
    const childId = String((ag && ag.id) || '')
    if (!readonly || childId === '') return { ok: false, why: 'not-readonly' }
    if (rt.readonlyApplied && rt.readonlyApplied.has(childId)) {
      return { ok: true, why: '', already: true, restriction: { ok: true, denied: [] }, guard: { ok: true } }
    }
    const restriction = installReadonlyRestriction(childId)
    const guard = installReadonlyGuard(childId)
    if (rt.readonlyApplied) rt.readonlyApplied.add(childId)
    return { ok: !!(restriction.ok || guard.ok), why: '', restriction, guard }
  }

  /** startActivation 返回时子 agent 可能还没上线:上线由 feature 的 agent/created 补装。 */
  function installReadonly(childId, info) {
    const { ag } = childToolsOf(childId)
    if (ag) {
      const r = applyReadonlyTo(ag, info)
      return Object.assign({ deferred: false }, r)
    }
    if (rt.expectReadonly) rt.expectReadonly(childId, info)
    return {
      ok: false, why: '子会话还没上线,已排程在 agent/created 时补装', deferred: true,
      restriction: { ok: false, why: 'deferred', denied: [], spawnDenied: false },
      guard: { ok: false, why: 'deferred' },
    }
  }

  // ── 需求确认门 ─────────────────────────────────────────────────────────────

  function requirementEntryDecision(opts) {
    const { roleDef, profile, slot, root, callerIsRoot } = opts
    const mode = rt.reqMode()
    if (mode.mode === 'off') return { blocked: false, state: 'disabled', mode }
    const decision = rt.gate.evaluateRequirement(rt.store, profile, root, rt.gate.readActive(root), mode)
    if (!decision.locked) return { blocked: false, state: decision.state, mode, decision }
    if (!requirementGatedRole(roleDef, profile.coordinator)) {
      return { blocked: false, state: decision.state, mode, decision, exempt: true }
    }
    const entered = (slot.enteredRoles && slot.enteredRoles[roleDef.id]) || ''
    const bound = !!(slot.roleAgents && slot.roleAgents[roleDef.id])
    if (entered !== '' || bound) return { blocked: false, state: decision.state, mode, decision, enteredBefore: true }
    if (callerIsRoot) return { blocked: false, state: decision.state, mode, decision, bypassByRoot: true }
    return { blocked: true, state: decision.state, mode, decision, reason: 'requirement_pending' }
  }

  function requirementNextActions(profile, role) {
    return [
      `① 主会话:ask_user_question 问过用户后 → workflow_state_save requirementApproval={by:"user", note:"…"}`,
      `② 用户(不经模型):${ACTIVE_REL} 里写一行 approval=skip(可接受 skip|off|none|bypass)`,
      '③ 配置:预设里 dsh-dev-workflow 那一行加 requirementApproval: "track"(只记账)或 "off"(都不做)',
      `④ 逐角色:档案里给 @${role} 写 awaitRequirement: false`,
    ]
  }

  function bypassNoteText() {
    return '⚠️ 未确认即派活(主会话放行):需求确认门未登记,主会话亲手派出生产角色'
      + '(已记台账一笔)。要真正拦截请先登记需求,或改由角色子会话派活'
  }

  // ── 派角色 ────────────────────────────────────────────────────────────────

  /**
   * @param {object} arg - `{ a, exec, root, role }`。
   * @returns {Promise<object>} 回执(给 relay/kickoff 汇总)。
   */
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

    // 需求确认门
    const reqEntry = requirementEntryDecision({ roleDef, profile, slot, root, callerIsRoot })
    if (reqEntry.blocked) {
      return {
        status: 'deferred', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
        requirement: { state: reqEntry.state, mode: reqEntry.mode.mode },
        note: `@${role} 被需求确认门拦下(**不是失败**):${requirementStateText({
          state: reqEntry.state, mode: reqEntry.mode.mode, raw: reqEntry.mode.raw, rawKnown: reqEntry.mode.known,
          docPath: rt.gate.requirementFilePath(profile),
          approval: reqEntry.decision && reqEntry.decision.approval,
          digestWas: reqEntry.decision && reqEntry.decision.digestWas,
          digestNow: reqEntry.decision && reqEntry.decision.digestNow,
          gatedRoles: rt.gate.gatedRoles(profile),
        })}`,
        nextActions: requirementNextActions(profile, role),
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    if (existing && existing.agentId && !force) {
      return {
        status: 'exists', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
        agentId: String(existing.agentId), subagentName: String(existing.memberName || ''),
        readonly, readonlyBasis,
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
        writeScopes: Array.isArray(a.writeScopes) ? a.writeScopes.map(String) : [],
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
    let interrupted = ''
    if (force && existing && existing.agentId && typeof sub.interrupt === 'function') {
      try {
        const oldAg = rt.agentOf(existing.agentId)
        if (oldAg) {
          sub.interrupt(String(existing.agentId), { kind: 'ancestor', agent: rootAgent })
          interrupted = String(existing.agentId)
        }
      } catch { /* 停不掉就继续派;回执会带 force 说明 */ }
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
    })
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
        note: '主会话在需求未确认时亲手派出生产角色(放行但留痕)', summary: String(a.prompt || ''),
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
    return {
      ...versionFieldsOf(),
      status: 'spawned', role, roleLabel: roleDef.label, profileId: profile.id, root, transport: 'subagent',
      provider, agentId: childId, subagentName: usedName, parentId: String(rootAgent.id || ''),
      ...(nameFallback !== '' ? { nameFallback } : {}),
      ...(interrupted !== '' ? { forceInterrupted: interrupted } : {}),
      personaMode: 'prompt', envNotesMode: 'prompt', envNotesInjected: true,
      readonly, readonlyBasis,
      ...(readonlyOverride !== '' ? { readonlyOverride } : {}),
      ...(reqEntry.bypassByRoot ? { bypassed: true, bypassNote: bypassNoteText() } : {}),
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
        readonlyInstall: install.deferred ? 'deferred' : (restriction.ok || guard.ok ? 'immediate' : 'failed'),
      } : {}),
      taskBoard,
      note: `已派出(subagent 树):@${role} → agent=${childId.slice(0, 8)}${usedName ? ` (name=${usedName})` : ''}`
        + (taskBoard.taskId ? `;任务板 ${taskBoard.taskId}${taskBoard.assigned ? '(已分配)' : '(待分配/未分配)'}` : '')
        + (nameFallback !== '' ? `;名字 ${primary.name} 被占,回退 ${nameFallback}` : '')
        + (interrupted !== '' ? `;已停止旧会话 ${interrupted.slice(0, 8)}` : '')
        + (readonly
          ? `\n▪ 只读收窄:${restriction.ok ? `✓ 逐名 restrict(${restriction.denied.join(', ') || '无'})` : `⚠️ 没补上(${restriction.why || 'unknown'})`}`
            + `\n▪ 派生路径闸门:${guard.ok ? '✓ 已挂上' : `⚠️ 没挂上(${guard.why || 'unknown'})`}`
            + (install.deferred ? '\n▪ ⏱ 子会话还没上线:加固已排程在 agent/created 时补装' : '')
          : '')
        + (agentOptionsNote ? `\n▪ ${agentOptionsNote}` : '')
        + `\n▪ 通道:同一棵 subagent 树(cwd=${root});任务板:${taskBoard.enabled ? (taskBoard.taskId ? '已接入' : `失败(${taskBoard.error || '未知'})`) : `未启用(${taskBoard.reason || ''})`}`,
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
        root: { type: 'string', description: '项目根;不传时按 agent cwd/角色绑定推断(回执标来源)' },
        profile: { type: 'string', description: '本次档案(仅协调者/主会话;不改项目记忆)' },
        persona: { type: 'string', description: '覆盖角色人格文本' },
        model: { type: 'string', description: '覆盖模型 id(透传到 agentOptions;provider 支持时生效)' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: '覆盖 reasoning effort(透传到 agentOptions)' },
        writeScopes: { type: 'array', items: { type: 'string' }, description: '任务板写作用域(工作区相对路径前缀,仅任务板记录)' },
      },
      required: ['role'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        const v = value || {}
        const lines = [`relay_spawn ${v.status || 'ok'}${v.role ? ` @${v.role}` : ''}`]
        if (v.version) lines.push(`插件:${NAME} v${v.version}(本进程已加载)`)
        if (v.versions && v.versions.mismatch) lines.push(`⚠️ 版本不一致:进程内 v${v.version} ≠ 磁盘 package.json v${v.versions.disk} —— 部署后没重启`)
        if (v.versions && v.versions.build && v.versions.build.changed) lines.push('⚠️ lib/ 源码已变但版本号未变:进程内仍是旧代码 —— 重启 DSH')
        if (v.unknownProfile) lines.push(`⚠️ 你请求的 profile「${v.unknownProfile}」不存在 → 本次按 profile=${v.profileId} 执行`)
        if (v.root) lines.push(`项目根:${v.root}`)
        if (v.profileId) lines.push(`档案:${v.profileId}`)
        if (v.transport) lines.push(`通道:${v.transport === 'subagent' ? 'subagent 树(直投/代投同树)' : String(v.transport)}`)
        if (v.provider) lines.push(`provider=${v.provider}`)
        if (v.agentId) lines.push(`agent=${String(v.agentId).slice(0, 12)}${v.subagentName ? ` | name=${v.subagentName}` : ''}${v.parentId ? ` | parent=${String(v.parentId).slice(0, 8)}` : ''}`)
        if (v.taskBoard) {
          const tb = v.taskBoard
          lines.push(`任务板:${tb.enabled
            ? (tb.taskId ? `${tb.taskId}${tb.assigned ? '(已分配)' : '(未分配)'}` : `失败(${tb.error || '未知'})`)
            : `未启用(${tb.reason || 'Team 未开启'})`}`)
        }
        if (v.personaMode) lines.push(`人格注入=${v.personaMode}${v.envNotesMode ? ` | 环境约束=${v.envNotesMode}` : ''}`)
        if (v.readonly !== undefined) lines.push(`只读=${v.readonly ? '是' : '否'}${v.readonlyBasis ? `(依据=${v.readonlyBasis})` : ''}${v.readonlyOverride ? ` | ${v.readonlyOverride}` : ''}`)
        if (v.agentOptionsApplied) lines.push(`档位已应用:${v.agentOptionsApplied}`)
        if (v.agentOptionsUnsupported) lines.push(`⚠️ 档位未生效:${v.agentOptionsUnsupported}${v.agentOptionsNote ? ` —— ${v.agentOptionsNote}` : ''}`)
        if (v.forceInterrupted) lines.push(`↻ 已停止旧会话 ${String(v.forceInterrupted).slice(0, 8)}`)
        if (v.nameFallback) lines.push(`名字回退:${v.nameFallback}`)
        if (v.bypassed) lines.push(v.bypassNote || '⚠️ 未确认即派活(主会话放行),已记台账一笔')
        if (v.requirement && v.requirement.state) lines.push(`需求门:${v.requirement.state}(${v.requirement.mode})`)
        if (v.readonlyRestriction !== undefined) {
          lines.push(`只读收窄:${v.readonlyRestriction ? `✓ 逐名 restrict(${(v.readonlyDenied || []).join(', ') || '无'})` : `⚠️ 没补上(${v.readonlyRestrictionWhy || '未知'})`}`)
          lines.push(`派生路径闸门:${v.derivedGuard ? '✓ 已挂上' : `⚠️ 没挂上(${v.derivedGuardWhy || '未知'})`}`)
          if (v.readonlyInstall === 'deferred') lines.push('⏱ 时序:子会话还没上线,加固在 agent/created 时补装 —— 第一轮工具面可能未覆盖')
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
