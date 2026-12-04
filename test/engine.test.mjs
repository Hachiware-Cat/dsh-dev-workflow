/**
 * lib/engine.js 单测(WP-24/25 引擎骨架)。
 *
 * 覆盖用户拍板的行为:
 *   · 双开关 opt-in(D-22):`.active engine=on` + `profile.engine !== false`;
 *   · 状态机:off/halted 不动作,running 派活,exists 跳过,连续失败 → halted;
 *   · D-7 硬停:deferred / bypass_required → paused_on_requirement_gate,立即停,
 *     **不**调用 approve/bypass/selfCertified(靠"注入的 spawn 只可能收到
 *     {role,prompt,exec}"来断言);
 *   · 预算(D-24):单步 ≤3 actions / ≤2 spawns / 连续 2 次失败停;
 *   · `engineSnapshot` 只读(不改槽、不落盘)。
 *
 * 全部用假 spawn / 假档案,不触碰真实文件系统与宿主服务。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  defaultAutoFlow,
  defaultEngine,
  engineAutoFlowOptIn,
  engineCandidates,
  engineOptIn,
  enginePrompt,
  engineSnapshot,
  autoFlowGate,
  autoFlowSnapshot,
  haltAutoFlow,
  markAutoFlowTick,
  normalizeAutoFlow,
  normalizeEngine,
  startAutoFlow,
  stepEngine,
  stopAutoFlow,
  ENGINE_LIMITS,
  ENGINE_STATES,
} from '../lib/engine.js'
import { newSlot } from '../lib/store.js'
import { normalizeProfile } from '../lib/utils.js'

const ROOT = 'F:/fake/engine-project'
const PROFILE = {
  id: 'standard',
  coordinator: 'pm',
  engine: true,
  roles: [{ id: 'pm' }, { id: 'arch' }, { id: 'be' }, { id: 'fe' }, { id: 'qa' }],
}
const ACTIVE_ON = { off: false, engine: 'on', unreadable: false }

function makeSlot(engineOver = {}) {
  const slot = newSlot()
  slot.engine = Object.assign(defaultEngine(), engineOver)
  return slot
}

function runningSlot(engineOver = {}) {
  return makeSlot(Object.assign({ state: 'running', updatedAt: '2026-12-02 10:00:00' }, engineOver))
}

/**
 * 跑一次 stepEngine;`results` 可以是固定结果、函数(按调用序生成)或 undefined(=spawned)。
 * @returns {{result:object, calls:object[]}}
 */
async function runStep(opts = {}) {
  const calls = []
  const results = opts.results
  const spawn = async (arg) => {
    calls.push(arg)
    const r = typeof results === 'function' ? results(arg, calls.length) : results
    return r === undefined ? { status: 'spawned', agentId: `agent-${arg.role}` } : r
  }
  const slot = opts.slot || runningSlot()
  const result = await stepEngine({
    slot,
    root: ROOT,
    profile: opts.profile || PROFILE,
    exec: { agent: { id: 'main' } },
    spawn: opts.spawn || spawn,
    phase: opts.phase === undefined ? 'pm' : opts.phase,
    logger: { warn() {} },
  })
  return { result, calls, slot }
}

/* ── 状态形状 / 归一 ─────────────────────────────────────────────────────── */

test('defaultEngine:默认 off,五态齐全,计数/字符串/暂停字段都有缺省', () => {
  const e = defaultEngine()
  assert.equal(e.state, 'off')
  for (const key of ['enabledAt', 'updatedAt', 'lastStepAt', 'lastAction', 'lastError', 'pausedReason']) {
    assert.equal(e[key], '', key)
  }
  assert.deepEqual(e.pausedRoles, [])
  assert.equal(e.pendingRequirement, null)
  for (const key of ['rounds', 'actions', 'spawns', 'failures']) assert.equal(e[key], 0, key)
  assert.deepEqual(ENGINE_STATES, ['off', 'running', 'idle', 'paused_on_requirement_gate', 'halted'])
})

test('normalizeEngine:旧槽缺省=off;未知 state 回落 off;非法计数/暂停角色归一', () => {
  assert.deepEqual(normalizeEngine(undefined), defaultEngine())
  assert.deepEqual(normalizeEngine(null), defaultEngine())
  assert.equal(normalizeEngine({ state: 'bogus' }).state, 'off')
  const e = normalizeEngine({
    state: 'paused_on_requirement_gate',
    pausedReason: 'deferred',
    pausedRoles: ['be', 'be', '', 5, 'fe'],
    pendingRequirement: { state: 'pending' },
    rounds: '3',
    actions: -2,
    spawns: 1.9,
    failures: 'x',
  })
  assert.equal(e.state, 'paused_on_requirement_gate')
  assert.deepEqual(e.pausedRoles, ['be', 'fe'])
  assert.deepEqual(e.pendingRequirement, { state: 'pending' })
  assert.equal(e.rounds, 3)
  assert.equal(e.actions, 0)
  assert.equal(e.spawns, 1)
  assert.equal(e.failures, 0)
  // 归一幂等
  assert.deepEqual(normalizeEngine(e), e)
  // pendingRequirement 非对象 → null;返回的是副本(不给调用方共享引用)
  assert.equal(normalizeEngine({ pendingRequirement: 'x' }).pendingRequirement, null)
  const src = { pendingRequirement: { a: 1 } }
  const copy = normalizeEngine(src)
  copy.pendingRequirement.a = 2
  assert.equal(src.pendingRequirement.a, 1)
})

/* ── D-22 双开关 opt-in 三态 ─────────────────────────────────────────────── */

test('engineOptIn:active engine=on + profile 默认 true → 通过', () => {
  assert.deepEqual(engineOptIn(ACTIVE_ON, PROFILE).ok, true)
  assert.deepEqual(engineOptIn(ACTIVE_ON, { engine: undefined }).ok, true)
  assert.deepEqual(engineOptIn(ACTIVE_ON, {}).ok, true)
})

test('engineOptIn:active 缺 engine/off → 不通过(默认关,不猜)', () => {
  for (const active of [
    undefined, null, {},
    { engine: '' }, { engine: 'off' }, { engine: 'maybe' },
    { engine: 'on', off: true },
    { engine: 'on', unreadable: true },
  ]) {
    assert.equal(engineOptIn(active, PROFILE).ok, false, JSON.stringify(active))
  }
  assert.equal(engineOptIn({ engine: 'off' }, PROFILE).reason, 'active_engine_off')
  assert.equal(engineOptIn({ off: true, engine: 'on' }, PROFILE).reason, 'active_off')
})

test('engineOptIn:profile.engine === false 一票否决(即使 .active engine=on)', () => {
  const r = engineOptIn(ACTIVE_ON, { engine: false })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'profile_engine_off')
  assert.match(r.note, /档案/)
})

test('normalizeProfile:engine 默认 true;src/b 显式 false 才关(档案级开关)', () => {
  assert.equal(normalizeProfile('x', {}, {}).engine, true)
  assert.equal(normalizeProfile('x', {}, { roles: [{ id: 'pm' }] }).engine, true)
  assert.equal(normalizeProfile('x', { engine: false }, {}).engine, false)
  // 继承:base 档关了,自定义档不写也关
  assert.equal(normalizeProfile('x', {}, { engine: false }).engine, false)
  // 非布尔值不生效(只有严格 false 才关;写 "false" 字符串不算)
  assert.equal(normalizeProfile('x', { engine: 'false' }, {}).engine, true)
  // 与 opt-in 联动:.active engine=on + 档案 engine=false → 不启用
  assert.equal(engineOptIn(ACTIVE_ON, normalizeProfile('x', { engine: false }, {})).ok, false)
})

/* ── 候选角色 ────────────────────────────────────────────────────────────── */

test('engineCandidates:按 phaseNextSuggestion 拆 be/fe,并只保留本档案真实角色', () => {
  assert.deepEqual(engineCandidates('pm', PROFILE), ['arch'])
  assert.deepEqual(engineCandidates('arch', PROFILE), ['be', 'fe'])
  assert.deepEqual(engineCandidates('be', PROFILE), ['qa'])
  assert.deepEqual(engineCandidates('fe', PROFILE), ['qa'])
  assert.deepEqual(engineCandidates('qa', PROFILE), [])
  assert.deepEqual(engineCandidates('done', PROFILE), [])
  assert.deepEqual(engineCandidates('', PROFILE), [])
  // 档案里没有 fe → 不派
  const noFe = { roles: [{ id: 'be' }, { id: 'qa' }] }
  assert.deepEqual(engineCandidates('arch', noFe), ['be'])
})

/* ── stepEngine 状态机 ───────────────────────────────────────────────────── */

test('stepEngine:off / halted 直接返回,不调用 spawn、不加轮次', async () => {
  for (const state of ['off', 'halted']) {
    const { result, calls } = await runStep({ slot: makeSlot({ state }) })
    assert.deepEqual(calls, [])
    assert.equal(result.state, state)
    assert.deepEqual(result.actions, [])
    assert.equal(result.engine.rounds, 0)
    assert.equal(result.engine.lastStepAt, '')
  }
})

test('stepEngine:running + phase=pm → 派 arch(固定 prompt 含阶段与"不要绕过需求门")', async () => {
  const { result, calls, slot } = await runStep({ phase: 'pm' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].role, 'arch')
  const prompt = String(calls[0].prompt)
  assert.match(prompt, /【自动流程引擎】/)
  assert.match(prompt, /阶段 pm/)
  assert.match(prompt, /不要绕过需求门/)
  // 只允许 {role,prompt,exec} 三个键 —— 引擎没有 approve/bypass/selfCertified 的入口
  assert.deepEqual(Object.keys(calls[0]).sort(), ['exec', 'prompt', 'role'])
  assert.equal(result.state, 'running', '成功派活后保持 running,供下一次 tick 继续')
  assert.equal(result.engine.spawns, 1)
  assert.equal(result.engine.actions, 1)
  assert.equal(result.engine.rounds, 1)
  assert.ok(result.engine.lastStepAt !== '')
  assert.equal(slot.engine.state, 'running', 'stepEngine 就地更新槽(slot.engine),调用方保存')
  assert.deepEqual(result.actions, [{ role: 'arch', status: 'spawned' }])
  assert.equal(enginePrompt('arch').includes('阶段 arch'), true)
})

test('stepEngine:phase=arch 的 be/fe 一次派两个角色(≤2 spawn 预算内)', async () => {
  const { result, calls } = await runStep({ phase: 'arch' })
  assert.deepEqual(calls.map((c) => c.role), ['be', 'fe'])
  assert.equal(result.engine.spawns, 2)
  assert.equal(result.engine.actions, 2)
  assert.equal(result.state, 'running')
  assert.deepEqual(result.actions.map((a) => a.status), ['spawned', 'spawned'])
})

test('stepEngine:exists → 跳过(不计失败/不计 spawn),无动作时进入 idle', async () => {
  const { result, calls } = await runStep({ phase: 'arch', results: { status: 'exists' } })
  assert.equal(calls.length, 2)
  assert.equal(result.state, 'idle')
  assert.equal(result.engine.spawns, 0)
  assert.equal(result.engine.failures, 0)
  assert.deepEqual(result.actions, [{ role: 'be', status: 'exists' }, { role: 'fe', status: 'exists' }])
})

test('D-7:deferred → paused_on_requirement_gate,立即停(不派 fe、不 approve/bypass)', async () => {
  const requirement = { state: 'pending', mode: 'enforce' }
  const { result, calls, slot } = await runStep({
    phase: 'arch',
    results: (arg) => (arg.role === 'be'
      ? { status: 'deferred', role: 'be', requirement, note: '@be 被需求确认门拦下' }
      : { status: 'spawned' }),
  })
  // 立即停:fe 一次都没被调用
  assert.deepEqual(calls.map((c) => c.role), ['be'])
  assert.equal(result.state, 'paused_on_requirement_gate')
  assert.equal(result.engine.state, 'paused_on_requirement_gate')
  assert.equal(result.engine.pausedReason, 'deferred')
  // pausedRoles 记录"待确认后将派"的候选(be + fe),pendingRequirement 原样带上
  assert.deepEqual(result.engine.pausedRoles, ['be', 'fe'])
  assert.deepEqual(result.engine.pendingRequirement, requirement)
  assert.equal(result.engine.spawns, 0, 'deferred 不是成功,也不是失败')
  assert.equal(result.engine.failures, 0)
  assert.equal(result.engine.actions, 0)
  assert.deepEqual(result.actions, [{ role: 'be', status: 'deferred', reason: '@be 被需求确认门拦下' }])
  // 槽内状态同样落成 paused(调用方随后落盘)
  assert.equal(slot.engine.state, 'paused_on_requirement_gate')
  // 注入的 spawn 只收到 {role,prompt,exec}:引擎没有 approve/bypass 的代码路径
  assert.equal(calls.some((c) => Object.prototype.hasOwnProperty.call(c, 'bypass')), false)
  assert.equal(calls.some((c) => Object.prototype.hasOwnProperty.call(c, 'selfCertified')), false)
  assert.equal(calls.some((c) => Object.prototype.hasOwnProperty.call(c, 'approve')), false)
})

test('D-7:bypass_required 同样硬停,并记录 requirement 字段', async () => {
  const { result, calls } = await runStep({
    phase: 'be',
    results: { status: 'bypass_required', requirement: { state: 'unconfirmed' } },
  })
  assert.deepEqual(calls.map((c) => c.role), ['qa'])
  assert.equal(result.state, 'paused_on_requirement_gate')
  assert.equal(result.engine.pausedReason, 'bypass_required')
  assert.deepEqual(result.engine.pendingRequirement, { state: 'unconfirmed' })
  assert.deepEqual(result.engine.pausedRoles, ['qa'])
})

test('paused_on_requirement_gate 允许重试:门已 approve 后成功 → 恢复 running 并清暂停字段', async () => {
  const slot = makeSlot({
    state: 'paused_on_requirement_gate',
    pausedReason: 'deferred',
    pausedRoles: ['qa'],
    pendingRequirement: { state: 'pending' },
  })
  const { result, calls } = await runStep({ slot, phase: 'be' })
  assert.deepEqual(calls.map((c) => c.role), ['qa'])
  assert.equal(result.state, 'running')
  assert.equal(result.engine.pausedReason, '')
  assert.deepEqual(result.engine.pausedRoles, [])
  assert.equal(result.engine.pendingRequirement, null)
})

test('其它失败(含抛错/spawn_denied)累计 failures;连续 2 次 → halted', async () => {
  const slot = runningSlot()
  const first = await runStep({ slot, phase: 'be', results: { status: 'spawn_denied', note: '只有协调者能派角色' } })
  assert.equal(first.result.state, 'running')
  assert.equal(first.result.engine.failures, 1)
  assert.deepEqual(first.result.actions, [{ role: 'qa', status: 'spawn_denied', reason: '只有协调者能派角色' }])
  const second = await runStep({ slot, phase: 'be', results: { status: 'spawn_denied' } })
  assert.equal(second.result.state, 'halted')
  assert.equal(second.result.engine.failures, 2)
  // 成功一次会把连续失败清零
  const slot2 = runningSlot({ failures: 1 })
  const ok = await runStep({ slot: slot2, phase: 'be' })
  assert.equal(ok.result.engine.failures, 0)
  assert.equal(ok.result.state, 'running')
  // spawn 抛错也按失败处理(不冒异常)
  const slot3 = runningSlot()
  const thrown = await runStep({ slot: slot3, phase: 'be', spawn: async () => { throw new Error('boom') } })
  assert.equal(thrown.result.engine.failures, 1)
  assert.match(String(thrown.result.engine.lastError), /boom/)
})

test('预算(D-24):常量口径 3 actions / 2 spawns;单步只派 2 个(arch 的 be/fe 上限)', async () => {
  assert.deepEqual({ ...ENGINE_LIMITS }, {
    maxActionsPerStep: 3,
    maxSpawnsPerStep: 2,
    failuresBeforeHalt: 2,
    tickThrottleMs: 1500,
  })
  const { result, calls } = await runStep({ phase: 'arch' })
  assert.equal(calls.length, 2, '候选已在上限内')
  assert.equal(result.engine.spawns, ENGINE_LIMITS.maxSpawnsPerStep)
  assert.ok(result.engine.actions <= ENGINE_LIMITS.maxActionsPerStep)
  assert.equal(result.budget.maxActionsPerStep, 3)
  assert.equal(result.budget.maxSpawnsPerStep, 2)
})

test('stepEngine:空阶段不派活,rounds++ 后 idle(不猜下一步)', async () => {
  const { result, calls } = await runStep({ phase: '' })
  assert.deepEqual(calls, [])
  assert.equal(result.state, 'idle')
  assert.equal(result.engine.rounds, 1)
})

test('stepEngine:0.4.0 idle 被 tick 唤醒并成功派活 → 回到 running(继续自动推进)', async () => {
  const slot = makeSlot({ state: 'idle', updatedAt: '2026-12-02 10:00:00' })
  const { result, calls } = await runStep({ slot, phase: 'pm' })
  assert.deepEqual(calls.map((c) => c.role), ['arch'])
  assert.equal(result.state, 'running', 'idle + 成功派活 = running(不是继续 idle)')
  // idle 且没有可派角色:保持 idle
  const empty = await runStep({ slot: makeSlot({ state: 'idle' }), phase: 'done' })
  assert.equal(empty.result.state, 'idle')
})

/* ── snapshot 只读 ───────────────────────────────────────────────────────── */

/* ── 0.4.0 / 阶段2:自动续跑(autoFlow) ────────────────────────────────────── */

test('defaultAutoFlow/normalizeAutoFlow:固定形状、旧槽缺省、脏值不猜、幂等且不共享引用', () => {
  assert.deepEqual(defaultAutoFlow(), {
    enabled: false, goal: '', goalDigest: '', startedAt: '', halted: false, lastTickAt: '', lastError: '',
  })
  // 旧槽没有 autoFlow / null / 非对象 → 默认关(不报错)
  assert.deepEqual(normalizeAutoFlow(undefined), defaultAutoFlow())
  assert.deepEqual(normalizeAutoFlow(null), defaultAutoFlow())
  assert.deepEqual(normalizeAutoFlow('x'), defaultAutoFlow())
  assert.deepEqual(normalizeAutoFlow([]), defaultAutoFlow())
  // 只有严格 true 才算开启;字符串 'true' 不猜
  assert.equal(normalizeAutoFlow({ enabled: 'true' }).enabled, false)
  assert.equal(normalizeAutoFlow({ enabled: 1 }).enabled, false)
  assert.equal(normalizeAutoFlow({ halted: 'yes' }).halted, false)
  const n = normalizeAutoFlow({
    enabled: true, goal: '做一个待办', goalDigest: 'd1', startedAt: '2026-12-04 10:00:00',
    halted: true, lastTickAt: '2026-12-04 10:01:00', lastError: 'boom', extra: 'drop',
  })
  assert.deepEqual(n, {
    enabled: true, goal: '做一个待办', goalDigest: 'd1', startedAt: '2026-12-04 10:00:00',
    halted: true, lastTickAt: '2026-12-04 10:01:00', lastError: 'boom',
  })
  assert.equal(Object.prototype.hasOwnProperty.call(n, 'extra'), false)
  assert.deepEqual(normalizeAutoFlow(n), n, '归一幂等')
})

test('engineAutoFlowOptIn:profile.engine=false / .active off / unreadable 一票否决;autoFlow 开启且未 halted 才放行', () => {
  // 关键口径:不需要 .active engine=on
  const noEngineSwitch = { off: false, engine: '', unreadable: false }
  const slot = makeSlot()
  slot.autoFlow = Object.assign(defaultAutoFlow(), { enabled: true, goal: 'g', startedAt: '2026-12-04 10:00:00' })
  assert.equal(engineAutoFlowOptIn(slot, noEngineSwitch, PROFILE).ok, true)
  assert.equal(engineAutoFlowOptIn(slot, undefined, PROFILE).ok, true)

  // 档案级一票否决 —— 即使 autoFlow 已开启
  const pOff = engineAutoFlowOptIn(slot, noEngineSwitch, { engine: false })
  assert.equal(pOff.ok, false)
  assert.equal(pOff.reason, 'profile_engine_off')
  // .active off / unreadable
  assert.equal(engineAutoFlowOptIn(slot, { off: true }, PROFILE).reason, 'active_off')
  assert.equal(engineAutoFlowOptIn(slot, { unreadable: true }, PROFILE).reason, 'active_unreadable')
  // halted:保留 enabled 但不放行
  slot.autoFlow.halted = true
  const halted = engineAutoFlowOptIn(slot, noEngineSwitch, PROFILE)
  assert.equal(halted.ok, false)
  assert.equal(halted.reason, 'autoflow_halted')
  // 未开启
  assert.equal(engineAutoFlowOptIn(makeSlot(), noEngineSwitch, PROFILE).reason, 'autoflow_off')
  assert.equal(engineAutoFlowOptIn({}, noEngineSwitch, PROFILE).ok, false)
  // autoFlowGate 只判"静态开关"(不看 autoFlow 记录),kickoff 用它决定是否允许启动
  assert.equal(autoFlowGate(noEngineSwitch, PROFILE).ok, true)
  assert.equal(autoFlowGate(noEngineSwitch, { engine: false }).ok, false)
  assert.equal(autoFlowGate({ off: true }, PROFILE).ok, false)
  assert.equal(autoFlowGate({ unreadable: true }, PROFILE).ok, false)
})

test('startAutoFlow/stopAutoFlow/haltAutoFlow/markAutoFlowTick:就地改槽,关保留 goal,halt 保留 enabled', () => {
  const slot = makeSlot()
  const rec = startAutoFlow(slot, { goal: '需求A', goalDigest: 'dA', now: '2026-12-04 10:00:00' })
  assert.equal(rec.enabled, true)
  assert.equal(rec.goal, '需求A')
  assert.equal(rec.goalDigest, 'dA')
  assert.equal(rec.startedAt, '2026-12-04 10:00:00')
  assert.equal(rec.halted, false)
  assert.equal(rec.lastTickAt, '')
  assert.equal(slot.autoFlow, rec, '就地写回槽')
  // 空 goal/digest 不抛
  const empty = startAutoFlow({}, {})
  assert.equal(empty.enabled, true)
  assert.ok(empty.startedAt !== '')

  markAutoFlowTick(slot, { at: '2026-12-04 10:05:00', error: 'spawn_denied' })
  assert.equal(slot.autoFlow.lastTickAt, '2026-12-04 10:05:00')
  assert.equal(slot.autoFlow.lastError, 'spawn_denied')
  markAutoFlowTick(slot, { at: '2026-12-04 10:06:00', error: '' })
  assert.equal(slot.autoFlow.lastError, '', '成功 tick 清掉旧错误')
  // halted=true 时置 halted(引擎连续失败 → 自动流停)
  markAutoFlowTick(slot, { at: '2026-12-04 10:07:00', error: 'x', halted: true })
  assert.equal(slot.autoFlow.halted, true)

  const halted = haltAutoFlow(slot, '')
  assert.equal(halted.enabled, true, 'halt 保留 enabled')
  assert.equal(halted.halted, true)

  startAutoFlow(slot, { goal: '需求A', goalDigest: 'dA', now: '2026-12-04 11:00:00' })
  const stopped = stopAutoFlow(slot)
  assert.equal(stopped.wasEnabled, true)
  assert.equal(stopped.record.enabled, false)
  assert.equal(stopped.record.goal, '需求A', '关掉不清 goal(审计)')
  assert.equal(slot.autoFlow.enabled, false)
  // 本来就没开:wasEnabled=false,幂等
  const again = stopAutoFlow(slot)
  assert.equal(again.wasEnabled, false)
  assert.equal(stopAutoFlow({}).wasEnabled, false)
})

test('autoFlowSnapshot:摘要(enabled/halted/goal/budget/opt-in)齐全,且只读不改槽', () => {
  const slot = makeSlot()
  slot.autoFlow = Object.assign(defaultAutoFlow(), {
    enabled: true, goal: '做记账', goalDigest: 'd1', startedAt: '2026-12-04 10:00:00', lastTickAt: '2026-12-04 10:01:00',
  })
  const before = JSON.stringify(slot)
  const snap = autoFlowSnapshot(slot, { engine: '' }, PROFILE)
  assert.equal(JSON.stringify(slot), before, 'snapshot 不改槽')
  assert.equal(snap.enabled, true)
  assert.equal(snap.halted, false)
  assert.equal(snap.goal, '做记账')
  assert.equal(snap.goalDigest, 'd1')
  assert.equal(snap.startedAt, '2026-12-04 10:00:00')
  assert.equal(snap.lastTickAt, '2026-12-04 10:01:00')
  assert.equal(snap.optIn.ok, true, '没有 .active engine=on 也放行 autoFlow')
  assert.equal(snap.source, 'autoFlow')
  assert.deepEqual(snap.budget, {
    maxActionsPerStep: ENGINE_LIMITS.maxActionsPerStep,
    maxSpawnsPerStep: ENGINE_LIMITS.maxSpawnsPerStep,
    failuresBeforeHalt: ENGINE_LIMITS.failuresBeforeHalt,
  })
  // halted / 静态开关关闭时 optIn 给原因
  slot.autoFlow.halted = true
  assert.equal(autoFlowSnapshot(slot, { engine: '' }, PROFILE).optIn.reason, 'autoflow_halted')
  assert.equal(autoFlowSnapshot(slot, { off: true }, PROFILE).optIn.reason, 'active_off')
  // 旧槽(没有 autoFlow)也安全
  const old = autoFlowSnapshot({}, {}, PROFILE)
  assert.equal(old.enabled, false)
  assert.equal(old.halted, false)
  assert.equal(old.goal, '')
})

test('engineSnapshot:新增 origin/tickable —— autoFlow 放行时 tickable=true(即使 .active 没有 engine=on)', () => {
  const slot = makeSlot({ state: 'running' })
  slot.autoFlow = Object.assign(defaultAutoFlow(), { enabled: true, startedAt: '2026-12-04 10:00:00' })
  const auto = engineSnapshot(slot, { engine: '' }, PROFILE)
  assert.equal(auto.enabled, false, 'enabled 仍是"手动双开关"结论')
  assert.equal(auto.tickable, true, 'tick 放行 = 手动 opt-in 或 autoFlow opt-in')
  assert.equal(auto.optIn.reason, 'active_engine_off')
  // origin 来自 slot.engine.optIn(阶段2:autoFlow 启动引擎时打标)
  slot.engine.optIn = 'autoFlow'
  assert.equal(engineSnapshot(slot, { engine: '' }, PROFILE).origin, 'autoFlow')
  // 手动双开关满足时 tickable=true,origin 为空(旧槽)
  assert.equal(engineSnapshot(slot, ACTIVE_ON, PROFILE).tickable, true)
  // autoFlow halted 且手动开关不满足 → tickable=false
  slot.autoFlow.halted = true
  assert.equal(engineSnapshot(slot, { engine: '' }, PROFILE).tickable, false)
  // normalizeEngine 认识 optIn(旧槽缺省空串)
  assert.equal(normalizeEngine({ optIn: 'autoFlow' }).optIn, 'autoFlow')
  assert.equal(normalizeEngine({}).optIn, '')
})

test('engineSnapshot:只读(不改槽、不改计数、不落盘);opt-in 结论与暂停信息可见', () => {
  const slot = makeSlot({
    state: 'paused_on_requirement_gate',
    pausedReason: 'deferred',
    pausedRoles: ['be'],
    pendingRequirement: { state: 'pending' },
    rounds: 2,
    actions: 3,
    spawns: 1,
    failures: 0,
  })
  const before = JSON.stringify(slot)
  const snap = engineSnapshot(slot, ACTIVE_ON, PROFILE)
  assert.equal(JSON.stringify(slot), before, 'snapshot 不能改槽')
  assert.equal(snap.state, 'paused_on_requirement_gate')
  assert.equal(snap.enabled, true)
  assert.equal(snap.pausedReason, 'deferred')
  assert.deepEqual(snap.pausedRoles, ['be'])
  assert.deepEqual(snap.pendingRequirement, { state: 'pending' })
  assert.equal(snap.rounds, 2)
  assert.equal(snap.budget.maxActionsPerStep, 3)
  // 返回的数组/对象是副本:调用方改它不影响槽
  snap.pausedRoles.push('fe')
  snap.pendingRequirement.state = 'confirmed'
  assert.deepEqual(slot.engine.pausedRoles, ['be'])
  assert.equal(slot.engine.pendingRequirement.state, 'pending')
  // 未 opt-in 时 enabled=false 且带原因
  const off = engineSnapshot(slot, { engine: 'off' }, PROFILE)
  assert.equal(off.enabled, false)
  assert.equal(off.optIn.reason, 'active_engine_off')
  // 旧槽(没有 engine 字段)也安全
  assert.equal(engineSnapshot({}, ACTIVE_ON, PROFILE).state, 'off')
})
