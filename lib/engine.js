/**
 * dsh-dev-workflow — **自动流程引擎(骨架,默认关)**。
 *
 * 对应 `docs/auto-engine-spike.md` 的 WP-24 / WP-25 与 D-20~D-25:
 *
 *   · **默认关**:项目级 opt-in = `.active` 里 `engine=on` **且** 档案 `engine !== false`;
 *     两个开关缺一不可(D-22)。插件**绝不**自动写 `.active` / 改档案 —— 不满足时只回
 *     `engine_not_opted_in` 并给出两条人工出路。
 *   · **阶段2(0.4.0)自动续跑 `autoFlow`**:`relay action=kickoff auto=true` 在**至少一个
 *     角色成功**后把 `slot.autoFlow` 置为 `enabled=true` 并把引擎置 `running`
 *     (`slot.engine.optIn='autoFlow'`) —— 这条路**不需要** `.active engine=on`(D-28c 阶段2),
 *     但仍受档案 `engine===false` / `.active off` / `.active unreadable` 一票否决。
 *     `engineTick` 的放行 = 手动双开关(`engineOptIn`)**或**自动流(`engineAutoFlowOptIn`);
 *     autoFlow 仍受同一套 `ENGINE_LIMITS` 预算与 1500ms 节流。autoFlow **没有**任何
 *     approve / bypass / interrupt / archive 入口。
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
    /**
     * 0.4.0 / 阶段2:**开启来源**标记(`'autoFlow'` / `'manual'`;旧槽空串)。
     * 只是观测字段:`engineTick` 的放行判定看 `engineOptIn` / `engineAutoFlowOptIn`,
     * 不看这个字段(手写脏值不能成为开关)。
     */
    optIn: '',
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
    optIn: strOf(o.optIn),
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

/* ── 0.4.0 / 阶段2:自动续跑(autoFlow)记录 ────────────────────────────────── */

/**
 * 自动续跑记录的**唯一默认形状**(`slot.autoFlow`)。
 *
 * 口径:
 *   · `enabled`=自动流是否开启(只有严格 `true` 算开);
 *   · `halted`=引擎急停/连续失败后的硬停标记(**保留 enabled**,人工重开或新 kickoff auto 才清);
 *   · `goal`/`goalDigest`/`startedAt`=起跑那一句话需求与轮次指纹(审计/状态展示);
 *   · `lastTickAt`/`lastError`=最近一次自动 tick 的观测面。
 *
 * 本模块**不**读盘、不落盘;store 负责归一/合并保真,relay 负责生命周期。
 */
export function defaultAutoFlow() {
  return {
    enabled: false,
    goal: '',
    goalDigest: '',
    startedAt: '',
    halted: false,
    lastTickAt: '',
    lastError: '',
  }
}

/**
 * 归一自动续跑记录(纯函数,幂等)。缺省/坏形状 → 默认关;`enabled`/`halted`
 * 只认严格 `true`(字符串 `'true'` 不猜 —— 写错绝不能悄悄打开自动派活)。
 */
export function normalizeAutoFlow(raw) {
  const o = isPlainObject(raw) ? raw : {}
  return {
    enabled: o.enabled === true,
    goal: strOf(o.goal),
    goalDigest: strOf(o.goalDigest),
    startedAt: strOf(o.startedAt),
    halted: o.halted === true,
    lastTickAt: strOf(o.lastTickAt),
    lastError: strOf(o.lastError),
  }
}

/**
 * 自动续跑的**静态开关**判定(不看 `autoFlow` 记录本身):档案 `engine===false`
 * 一票否决;`.active` 写 `off` 一票否决;`.active` 读不出按未 opt-in 处理。
 * 供 kickoff auto 决定"能不能启动自动流"与 `engineAutoFlowOptIn` 共用。
 *
 * @returns {{ok:boolean, reason:string, note:string}}
 */
export function autoFlowGate(active, profile) {
  if (profile && profile.engine === false) {
    return {
      ok: false,
      reason: 'profile_engine_off',
      note: '档案里 engine=false(档案级关了自动流程引擎):自动续跑不会启动',
    }
  }
  const a = isPlainObject(active) ? active : {}
  if (a.off === true) {
    return {
      ok: false,
      reason: 'active_off',
      note: '.active 里写了 off(项目被显式关闭):自动续跑不会启动',
    }
  }
  if (a.unreadable === true) {
    return {
      ok: false,
      reason: 'active_unreadable',
      note: '.active 读不出来:无法证明项目允许自动推进,自动续跑不启动(修好权限后重新 kickoff auto=true)',
    }
  }
  return { ok: true, reason: '', note: '' }
}

/**
 * **自动续跑放行**(阶段2,D-28c):不需要 `.active engine=on`,但静态开关
 * (`profile.engine===false` / `.active off` / `.active unreadable`)仍一票否决;
 * 记录必须 `enabled===true` 且 `halted!==true`。
 *
 * @param {object} slot - 项目槽。
 * @param {object} active - `gate.readActive()` 结果。
 * @param {object} profile - 已归一化档案。
 * @returns {{ok:boolean, reason:string, note:string}}
 */
export function engineAutoFlowOptIn(slot, active, profile) {
  const gate = autoFlowGate(active, profile)
  if (!gate.ok) return gate
  const af = normalizeAutoFlow(slot && slot.autoFlow)
  if (af.enabled === true && af.halted !== true) return { ok: true, reason: '', note: '' }
  if (af.halted === true) {
    return {
      ok: false,
      reason: 'autoflow_halted',
      note: '自动续跑已急停(autoFlow.halted=true);要恢复自动续跑请重新 relay action=kickoff auto=true(会重建一轮并清 halted)',
    }
  }
  return {
    ok: false,
    reason: 'autoflow_off',
    note: '自动续跑未开启(autoFlow.enabled=false):先用 relay action=kickoff auto=true 开工',
  }
}

/**
 * 开一条自动续跑记录(**就地**写 `slot.autoFlow`,返回归一后的新对象)。
 * 起跑时 `halted=false`、tick 观测清零 —— 新 kickoff auto 是显式重开信号。
 */
export function startAutoFlow(slot, input) {
  const o = input || {}
  const rec = {
    enabled: true,
    goal: strOf(o.goal),
    goalDigest: strOf(o.goalDigest),
    startedAt: strOf(o.now) || makeTS(),
    halted: false,
    lastTickAt: '',
    lastError: '',
  }
  if (slot && typeof slot === 'object') slot.autoFlow = rec
  return rec
}

/**
 * 关掉自动续跑(engine off / archive / deactivate / 切档):`enabled=false`,
 * 保留 goal/startedAt 作审计(状态面能看出"曾经自动跑过哪一轮")。
 * @returns {{record:object, wasEnabled:boolean}}
 */
export function stopAutoFlow(slot) {
  const cur = normalizeAutoFlow(slot && slot.autoFlow)
  const record = Object.assign({}, cur, { enabled: false })
  if (slot && typeof slot === 'object') slot.autoFlow = record
  return { record, wasEnabled: cur.enabled === true }
}

/**
 * 急停自动续跑(engine halt / 连续失败):**保留 enabled**,只把 `halted` 置真,
 * 下次 tick 因 `engineAutoFlowOptIn` 不通过而停止;人工 `engineState=on` 或新的
 * kickoff auto 才会重开(后者会重建一条 `halted=false` 的记录)。
 */
export function haltAutoFlow(slot, error) {
  const cur = normalizeAutoFlow(slot && slot.autoFlow)
  const err = strOf(error)
  const record = Object.assign({}, cur, {
    halted: true,
    lastError: err !== '' ? err : cur.lastError,
  })
  if (slot && typeof slot === 'object') slot.autoFlow = record
  return record
}

/**
 * 解除自动续跑的 halt(`engineState=on` 的显式恢复):保留 enabled,只清 halted/lastError。
 * 只由人工控制面调用;新的 kickoff auto 会重建记录。
 * @returns {{record:object, wasHalted:boolean}}
 */
export function resumeAutoFlow(slot) {
  const cur = normalizeAutoFlow(slot && slot.autoFlow)
  const record = Object.assign({}, cur, { halted: false, lastError: '' })
  if (slot && typeof slot === 'object') slot.autoFlow = record
  return { record, wasHalted: cur.halted === true }
}

/**
 * 本轮自动流收口(phase=done):`enabled=false`,保留 goal/startedAt 作审计;
 * 下一轮需求必须重新 `kickoff auto=true`。
 * @returns {{record:object, wasEnabled:boolean}}
 */
export function finishAutoFlow(slot) {
  const cur = normalizeAutoFlow(slot && slot.autoFlow)
  const record = Object.assign({}, cur, { enabled: false, halted: false })
  if (slot && typeof slot === 'object') slot.autoFlow = record
  return { record, wasEnabled: cur.enabled === true }
}

/**
 * 一次实际 tick 后的观测更新:`lastTickAt` 刷新、成功清 `lastError`、
 * `halted:true` 时置硬停(引擎连续失败 → 自动流停)。
 */
export function markAutoFlowTick(slot, input) {
  const o = input || {}
  const cur = normalizeAutoFlow(slot && slot.autoFlow)
  const record = Object.assign({}, cur, {
    lastTickAt: strOf(o.at) || makeTS(),
    lastError: strOf(o.error),
    ...(o.halted === true ? { halted: true } : {}),
  })
  if (slot && typeof slot === 'object') slot.autoFlow = record
  return record
}

/**
 * `relay status` / `workflow_state status` / `relay action=engine` 共用的
 * autoFlow **只读摘要**。字段:记录键 + `source` + `optIn` + `budget`。
 * 纯函数:不改槽。
 */
export function autoFlowSnapshot(slot, active, profile) {
  const af = normalizeAutoFlow(slot && slot.autoFlow)
  const opt = engineAutoFlowOptIn(slot, active, profile)
  return {
    enabled: af.enabled,
    halted: af.halted,
    goal: af.goal,
    goalDigest: af.goalDigest,
    startedAt: af.startedAt,
    lastTickAt: af.lastTickAt,
    lastError: af.lastError,
    source: af.enabled ? 'autoFlow' : '',
    optIn: { ok: opt.ok === true, reason: opt.reason, note: opt.note },
    budget: {
      maxActionsPerStep: ENGINE_LIMITS.maxActionsPerStep,
      maxSpawnsPerStep: ENGINE_LIMITS.maxSpawnsPerStep,
      failuresBeforeHalt: ENGINE_LIMITS.failuresBeforeHalt,
    },
  }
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
 * @returns {object} 固定形状:`{state,enabled,tickable,origin,optIn,autoFlowOptIn,enabledAt,updatedAt,
 *   lastStepAt,lastAction,lastError,pausedReason,pausedRoles,pendingRequirement,rounds,actions,spawns,
 *   failures,budget}`(`enabled`=手动双开关;`tickable`=手动或 autoFlow 任一放行;
 *   `origin`=最近一次开启来源 `autoFlow|manual|''`)
 */
export function engineSnapshot(slot, active, profile) {
  const e = normalizeEngine(slot && slot.engine)
  const optIn = engineOptIn(active, profile)
  const autoOptIn = engineAutoFlowOptIn(slot, active, profile)
  return {
    state: e.state,
    enabled: optIn.ok === true,
    /**
     * 阶段2:tick **实际会不会动** = 手动双开关 或 自动续跑放行。
     * `enabled` 仍只表示手动双开关结论(旧语义不变),`origin` 表示最近一次开启来源。
     */
    tickable: optIn.ok === true || autoOptIn.ok === true,
    origin: e.optIn,
    optIn: { ok: optIn.ok === true, reason: optIn.reason, note: optIn.note },
    autoFlowOptIn: { ok: autoOptIn.ok === true, reason: autoOptIn.reason, note: autoOptIn.note },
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
    } else if (spawnedThisStep > 0) {
      // 阶段2:idle 被 post-execute tick 唤醒并成功派活 → 回到 running(继续推进);
      // running 保持 running。
      engine.state = 'running'
    } else if (spawnedThisStep === 0 && failedThisStep === 0) {
      // running 但没有可派角色/角色都已在 → idle(等下一次显式 step)。
      engine.state = 'idle'
      engine.lastAction = engine.lastAction || 'engine:idle'
    }
    // 单次失败(<2)保持 running:让下一次 tick 自动重试,连续 2 次才 halted。
  }

  return out()
}
