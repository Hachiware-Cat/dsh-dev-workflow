/**
 * relay-tool.js 单测(假 ctx/services,不连真实宿主)。
 *
 * 覆盖本次修复:
 *   1) P0-1 Team 发送契约(content[] + signal)与"失败回落 legacy";
 *   2) P1-1 台账按**真实投递结果**落账(成功/失败/并线/熔断);
 *   3) 投递失败 → 释放本次等待 + 回滚去重 + nextActions;
 *   4) noDeliver / 档案 autoDeliver=false 的"仅判定"回执;
 *   5) arbitrate 权限(协调者/主会话)+ 只读不放行;
 *   6) 超时释放前置、status 持久化、周期清扫;
 *   7) 死参数接线(project/targetAgentId/stateName)与状态观测面;
 *   8) F-02:kickoff 回执 `bypassed:string[]`(主会话放行未确认需求)与渲染留痕;
 *   9) F-03:回复投递失败 → 原等待边(含 since)保留 + replyWaitPreserved/nextActions,
 *      投递成功后才闭合;M2:arbitrate 默认 peek 不清空、drain=true 才取出;
 *  10) F-16b:status 无变更不落盘(persisted 未知)、真实变更落盘失败可观测。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createRelayTool } from '../lib/relay-tool.js'
import { createDelivery } from '../lib/delivery.js'
import { pruneUndefined } from '../lib/utils.js'

const ROOT = 'F:/fake/project'

function makeProfile(over = {}) {
  return {
    id: 'standard',
    label: '标准五角色',
    desc: '',
    coordinator: 'pm',
    roles: [
      { id: 'pm', label: '① 项目经理', readonly: false, persona: 'pm' },
      { id: 'arch', label: '② 架构师', readonly: false, persona: 'arch' },
      { id: 'qa', label: '④ 质检员', readonly: true, persona: 'qa' },
    ],
    relay: { limit: 5, windowMs: 600000, autoDeliver: true, waitTimeoutMs: 900000, replyClosesWait: true },
    state: { file: 'docs/workflow/流程状态.md', ledger: 'docs/workflow/协作台账.md' },
    requirementFile: 'docs/workflow/项目经理.md',
    ...over,
  }
}

function makeSlot() {
  return {
    project: ROOT,
    profile: 'standard',
    stateName: '',
    roleAgents: {},
    subagentNames: {},
    ledger: [],
    ledgerSeq: 0,
    arbitration: [],
    arbitrationDropped: 0,
    requirement: null,
    requirementHistory: [],
    contractLint: null,
    stats: {
      relayCalls: 0, spawns: 0, deliveries: 0, deliveryFailures: 0, duplicates: 0,
      busyMerged: 0, staleRebinds: 0, limitTrips: 0, deadlocks: 0, lastError: '',
    },
    createdAt: '', lastSeenAt: '', lastRootOkAt: '', enteredRoles: {},
  }
}

function makeTeam() {
  const calls = { sendMessage: [], spawnTeammate: [], listMembers: 0, tryMembership: 0 }
  const modes = { send: 'ok' }
  const roster = () => [
    { id: 'lead-member', name: 'lead', role: 'lead', status: 'running' },
    { id: 'm-pm', name: 'pm', role: 'teammate', status: 'active' },
    { id: 'm-arch', name: 'arch', role: 'teammate', status: 'inactive' },
    { id: 'm-qa', name: 'qa', role: 'teammate', status: 'active' },
  ]
  const team = {
    async spawnTeammate(caller, req) {
      calls.spawnTeammate.push({ caller, req })
      return { member: { id: 'm-new', name: req.name, status: 'inactive' } }
    },
    async sendMessage(caller, request) {
      calls.sendMessage.push({ caller, request })
      if (modes.send === 'throw-contract') {
        throw new TypeError('The "signals[0]" argument must be an instance of AbortSignal. Received undefined')
      }
      if (modes.send === 'throw-member') {
        const e = new Error('active teammate "arch" not found')
        e.code = 'TEAM_MEMBER_NOT_FOUND'
        throw e
      }
      return { messageId: `tm-${calls.sendMessage.length}` }
    },
    listMembers() { calls.listMembers += 1; return roster() },
    tryMembership(agent) {
      calls.tryMembership += 1
      const id = (agent && agent.id) || ''
      if (id === 'main') return { root: agent, id: 'team-main', role: 'lead', name: 'lead' }
      if (id.startsWith('role-')) return { root: { id: 'main' }, id: 'team-main', role: 'teammate', name: id.slice(5) }
      return undefined
    },
  }
  return { team, calls, modes }
}

function makeSubagents() {
  const calls = { sendMessage: [], interrupt: [] }
  const modes = { send: 'ok' }
  const sub = {
    async sendMessage(sender, targetId, content, options) {
      calls.sendMessage.push({ sender, targetId, content, options })
      if (modes.send === 'throw' || (modes.send === 'throw-role' && String((sender && sender.id) || '').startsWith('role-'))) {
        const e = new Error('UNAUTHORIZED: belongs to another parent session')
        e.code = 'UNAUTHORIZED'
        throw e
      }
      return `sub-msg-${calls.sendMessage.length}`
    },
    async startContinuable() { return { childId: 'child-1', messageId: 'init-1' } },
    async startActivation(spec) { return { childId: 'child-1', name: spec && spec.name, messageId: 'init-1' } },
    interrupt(targetId, authority) { calls.interrupt.push({ targetId, authority }) },
  }
  return { sub, calls, modes }
}

/** 假 Cordis ctx / 假 store / 假 gate / 假 roles + 真 delivery。 */
function build(opts = {}) {
  const profile = opts.profile || makeProfile()
  const { team, calls, modes } = makeTeam()
  const { sub, calls: subCalls, modes: subModes } = makeSubagents()
  const services = new Map()
  if (opts.withTeam !== false) services.set('agentTeams', team)
  services.set('subagents', sub)
  const ctx = {
    get: (n) => services.get(n) || null,
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    logger: { warn() {} },
  }
  const storeState = {
    projects: {}, activeProfiles: {}, activeProjects: {}, presetSuppressed: {}, dedupe: {},
    lifetime: { stateSaves: 0, relayCalls: 0, spawns: 0, toolCalls: 0, deliveries: 0, deliveryFailures: 0 },
  }
  const saveCalls = { count: 0 }
  const store = {
    state: storeState,
    enabled: true,
    warnBytes: 1024 * 1024,
    health: { ok: true, blocked: false, error: '', lastWriteBytes: 128, lastWriteAt: '' },
    statePath: () => '/fake/state.json',
    slotOf(root, profileId) {
      const key = String(root || '')
      if (!key) return null
      if (!storeState.projects[key]) storeState.projects[key] = makeSlot()
      if (profileId) storeState.projects[key].profile = String(profileId)
      return storeState.projects[key]
    },
    pushLedger(slot, row) {
      const entry = Object.assign({ ts: 'T', seq: (slot.ledgerSeq || 0) + 1 }, row)
      slot.ledgerSeq = entry.seq
      slot.ledger.push(entry)
      return entry
    },
    pushArbitration(slot, ev) { slot.arbitration.push(ev); return ev },
    drainArbitration(slot) { const out = slot.arbitration.slice(); slot.arbitration = []; return out },
    dedupeHit(key, now, windowMs) {
      const at = storeState.dedupe[key]
      if (typeof at === 'number' && now - at < windowMs) return true
      storeState.dedupe[key] = now
      return false
    },
    dedupeClear(key) {
      if (Object.prototype.hasOwnProperty.call(storeState.dedupe, key)) { delete storeState.dedupe[key]; return true }
      return false
    },
  }
  const gate = {
    resolveRootInfo(a, exec) {
      if (a && a.root) return { root: String(a.root), inferred: false, source: 'arg' }
      return { root: ROOT, inferred: true, source: 'agent-cwd' }
    },
    readActive: () => ({ off: false, stateName: '', profile: '', approvalSkip: false, exists: false }),
    gateStateOf: () => 'none',
    isActive: () => false,
    markActive: () => true,
    deactivate: () => true,
    isSuppressed: () => false,
    evaluateRequirement: () => ({
      state: 'confirmed', locked: false, doc: { chars: 0 }, approval: null,
      digestWas: '', digestNow: '', restored: false, docClaim: false,
    }),
    gatedRoles: () => [],
    stateFilePath: (p, name) => (name ? p.state.file.replace('.md', `-${name}.md`) : p.state.file),
    ledgerFilePath: (p) => p.state.ledger,
    requirementFilePath: (p) => p.requirementFile,
  }
  const roleBindings = {
    roleSlotOfAgent(storeRef, agent) {
      const id = (agent && agent.id) || ''
      if (id === 'role-pm') return { root: ROOT, role: 'pm' }
      if (id === 'role-arch') return { root: ROOT, role: 'arch' }
      if (id === 'role-be') return { root: ROOT, role: 'be' }
      if (id === 'role-qa') return { root: ROOT, role: 'qa' }
      return null
    },
    callerReadonly(storeRef, agent) {
      const id = (agent && agent.id) || ''
      if (id === 'role-qa') return { readonly: true, role: 'qa', root: ROOT }
      const hit = roleBindings.roleSlotOfAgent(storeRef, agent)
      return { readonly: false, role: hit ? hit.role : '', root: hit ? hit.root : '' }
    },
    unbindAll: () => [],
    bind: () => null,
    lookup: () => null,
    projectRootForCwd: () => ({ root: '', via: 'none', project: '' }),
    rootOfRoleAgent: () => '',
    isReadonlyRole: () => false,
    roleDef: () => null,
    cwdOf: () => ROOT,
  }
  const activity = { relayCalls: 0, deliveries: 0, deliveryFailures: 0, duplicates: 0, inFlight: 0, toolCalls: 0, stateSaves: 0, lastError: '' }
  const rt = {
    name: 'dsh-dev-workflow',
    version: '0.0.3',
    store,
    gate,
    roles: roleBindings,
    delivery: null, // 下面回填(需要同 ctx)
    skills: { roleSkillsView: () => ({ text: '技能:—' }), apiSkillView: () => ({ text: 'API:—' }) },
    teamBoard: opts.teamBoard || {
      enabled: () => false,
      unavailableReason: () => 'stub: Team 未启用',
      summary: () => ({ enabled: false, reason: 'stub: Team 未启用', total: 0, pending: 0, inProgress: 0, completed: 0, ready: 0, tasks: [] }),
    },
    activity,
    envNotes: '',
    teamNotes: '',
    readMaybe: () => ({ exists: false, text: null, size: 0, path: '' }),
    cwdOf: () => ROOT,
    parentOf: () => null,
    parentSessionOf: (ag) => (ag && ag.parentSession) || '',
    agentOf: (id) => ({ id: String(id) }),
    rootAgentOf: (ag) => (ag && String(ag.id || '').startsWith('role-') ? { id: 'main' } : ag),
    subagentsSvc: () => sub,
    schedulerIdOf: (ag) => String((ag && ag.id) || ''),
    isRuntimeRoot: (ag) => !!(ag && ag.id === 'main'),
    currentInitiator: () => null,
    resolveRoot: (a, exec) => gate.resolveRootInfo(a, exec).root,
    resolveProfile(root, requested) {
      const want = requested === undefined || requested === null ? '' : String(requested)
      if (want !== '' && want !== profile.id) return { profile, unknown: want, ids: ['standard'], table: { standard: profile } }
      return { profile, unknown: '', ids: ['standard'], table: { standard: profile } }
    },
    profileTable: () => ({ standard: profile }),
    currentProfileId: () => profile.id,
    setActiveProfile: () => {},
    reqMode: () => ({ mode: 'enforce', raw: '', known: true }),
    providerNames: () => ['spawn'],
    providerProbe: () => ({ names: ['spawn'], via: 'list', service: true, methods: ['list'] }),
    providerDiagnostics: () => 'provider=spawn(取自 list)',
    defaultProvider: () => 'spawn',
    markActive: () => true,
    save: () => {
      saveCalls.count += 1
      if (opts.saveResult === undefined) return true
      return opts.saveResult
    },
    bumpStat: (slot, k) => { if (slot && slot.stats) slot.stats[k] = (slot.stats[k] || 0) + 1 },
    presetRows: () => [],
    presetLine: () => '人工入口预设:未装',
    presetAutoPayload: () => ({ view: '预设自动激活:—' }),
    versionState: () => ({ loaded: '0.0.3', disk: '0.0.3', mismatch: false, unverifiable: false }),
    kickoffPrompt: () => '开工指令',
    renderInitialState: () => '# 流程状态',
    afterSpawn: () => {},
    rootHintFor: () => '',
    spawn: async (arg) => {
      // 默认:每个角色都"派出成功";F-02 用例可注入带 bypassed/bypassNote 的结果
      if (typeof opts.spawn === 'function') return opts.spawn(arg)
      return { status: 'spawned', agentId: 'agent-x', transport: 'legacy' }
    },
  }
  if (opts.presetAsync === true) {
    rt.presetRowsAsync = async () => [{ id: 'wf-pm', name: 'pm' }]
    rt.presetLineAsync = async () => '人工入口预设:async-line'
  }
  rt.delivery = createDelivery({ ctx, name: 'test' })
  const api = createRelayTool({ ctx, cfg: {}, rt })
  const slot = store.slotOf(ROOT, profile.id)
  const exec = { agent: { id: 'main', session: { header: {} } }, signal: new AbortController().signal }
  const execFor = (id) => ({ agent: { id, session: { header: {} } }, signal: new AbortController().signal })
  const cleanup = () => { try { api.stopTimeoutSweeper() } catch { /* ignore */ } }
  return { api, tool: api.tool, rt, store, slot, team, teamCalls: calls, teamModes: modes, sub, subCalls, subModes, saveCalls, exec, execFor, cleanup }
}

/** 预置 Team 绑定:本项目 5 个角色 → Team 成员名。 */
function seedTeamSlot(h, names = { pm: 'pm', arch: 'arch', qa: 'qa' }) {
  h.slot.subagentNames = Object.assign({}, names)
  h.slot.roleAgents = {
    pm: { role: 'pm', agentId: 'm-pm', memberName: 'pm', channel: 'team', label: 'pm', readonly: false },
    arch: { role: 'arch', agentId: 'm-arch', memberName: 'arch', channel: 'team', label: 'arch', readonly: false },
    qa: { role: 'qa', agentId: 'm-qa', memberName: 'qa', channel: 'team', label: 'qa', readonly: true },
  }
  return h.slot
}

function render(h, value) {
  const blocks = h.tool.output.render({}, value)
  assert.ok(Array.isArray(blocks) && blocks[0] && blocks[0].type === 'text', 'render 必须返回 ContentBlock[]')
  return blocks[0].text
}

async function call(h, args, exec) {
  return await h.tool.execute(args, exec || h.exec)
}




test('F-03 回复闭合:投递失败时原等待边(含 since)保留并给 nextActions;投递成功后才闭合', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    // ① pm 问 arch 成功 → 等待边 pm→arch 建立
    const first = await call(h, { to: 'arch', msg: '问题A' })
    assert.equal(first.status, 'ok')
    assert.equal(h.slot.coord.waiting.pm, 'arch')
    const sinceBefore = h.slot.coord.waitMeta.pm.since
    assert.equal(typeof sinceBefore, 'number')

    // ② 让回覆的投递失败(Team 契约错误 → 回落旧通道也失败)
    h.teamModes.send = 'throw-contract'
    h.subModes.send = 'throw'
    const failed = await call(h, { from: 'arch', to: 'pm', msg: '回答A', release: true }, h.execFor('role-arch'))
    assert.equal(failed.status, 'delivery_failed')
    assert.equal(failed.replyClosed, '')
    // 原等待边原样保留:目标/since 都不能丢(丢了发起方就永远不知道还在等)
    assert.equal(h.slot.coord.waiting.pm, 'arch', '投递失败:原等待边必须保留')
    assert.equal(h.slot.coord.waitMeta.pm.since, sinceBefore, '保留的边要带原 since')
    // 失败回覆自己临时建立的新边仍应释放(不能留下"回覆者也在等"的假边)
    assert.equal(h.slot.coord.waiting.arch, undefined)
    assert.deepEqual(failed.replyWaitPreserved, { role: 'pm', waitingFor: 'arch', since: sinceBefore })
    assert.ok(Array.isArray(failed.nextActions) && failed.nextActions.some((n) => /等待关系已保留/.test(n)))
    assert.ok(failed.nextActions.some((n) => /relay action=release from=pm/.test(n)))
    const failText = render(h, failed)
    assert.match(failText, /回覆投递失败/)
    assert.match(failText, /已保留/)
    // status 的等待图与槽一致(不是只在内存里恢复)
    const st = await call(h, { action: 'status' })
    assert.equal(st.waiting.pm && st.waiting.pm.to, 'arch')

    // ③ 投递成功后才正式闭合
    h.teamModes.send = 'ok'
    h.subModes.send = 'ok'
    const ok = await call(h, { from: 'arch', to: 'pm', msg: '回答A2', release: true }, h.execFor('role-arch'))
    assert.equal(ok.status, 'ok')
    assert.match(String(ok.replyClosed), /@pm 的等待关系已释放/)
    assert.equal(h.slot.coord.waiting.pm, undefined, '投递成功后才闭合等待边')
  } finally { h.cleanup() }
})

test('noDeliver:不投递、台账写「仅判定(未投递)」、不占去重', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const res = await call(h, { to: 'arch', msg: 'M4', noDeliver: true })
    assert.equal(res.status, 'dry_run')
    assert.equal(res.delivery.via, 'none')
    assert.equal(res.delivery.delivered, false)
    assert.equal(h.teamCalls.sendMessage.length, 0)
    assert.equal(h.slot.ledger.at(-1).status, '— 仅判定(未投递)')
    assert.equal(Object.keys(h.store.state.dedupe).length, 0)
    const text = render(h, res)
    assert.match(text, /仅判定,正文未投递/)
    assert.doesNotMatch(text, /投递:✓/)
  } finally { h.cleanup() }
})

test('档案 autoDeliver=false:同样只判定不投递,台账不写已转发', async () => {
  const h = build({ profile: makeProfile({ relay: { limit: 5, windowMs: 600000, autoDeliver: false, waitTimeoutMs: 900000, replyClosesWait: true } }) })
  try {
    seedTeamSlot(h)
    const res = await call(h, { to: 'arch', msg: 'M5' })
    assert.equal(res.status, 'dry_run')
    assert.equal(h.teamCalls.sendMessage.length, 0)
    assert.equal(res.delivery.delivered, false)
    assert.equal(h.slot.ledger.at(-1).status, '— 仅判定(未投递)')
    assert.match(h.slot.ledger.at(-1).note, /autoDeliver=false|仅做编排判定/)
  } finally { h.cleanup() }
})

test('busy 并线:真实送达记「🔀 并线送达」,等待图不改写', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    await call(h, { to: 'arch', msg: 'M6-1' })
    const res = await call(h, { to: 'qa', msg: 'M6-2' })
    assert.equal(res.status, 'busy')
    assert.equal(res.coordination, 'busy')
    assert.equal(res.delivery.ok, true)
    assert.equal(h.slot.ledger.at(-1).status, '🔀 并线送达')
    assert.match(h.slot.ledger.at(-1).note, /已在等 @arch/)
    assert.equal(h.slot.coord.waiting.pm, 'arch')
  } finally { h.cleanup() }
})

test('busy 并线投递失败:记「⚠️ 并线失败」,等待图仍指向原目标', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    await call(h, { to: 'arch', msg: 'M7-1' })
    h.teamModes.send = 'throw-contract'
    h.subModes.send = 'throw'
    const res = await call(h, { to: 'qa', msg: 'M7-2' })
    // 顶层状态如实报投递失败;coordination 仍保留 busy 语义
    assert.equal(res.status, 'delivery_failed')
    assert.equal(res.coordination, 'busy')
    assert.equal(res.delivery.ok, false)
    assert.equal(h.slot.ledger.at(-1).status, '⚠️ 并线失败')
    assert.match(h.slot.ledger.at(-1).note, /未送达/)
    assert.equal(h.slot.coord.waiting.pm, 'arch')
    assert.equal(res.releasedOnFailure, undefined)
    // note 不能沿用"已并线送达"的计划态文案
    assert.doesNotMatch(res.note, /已并线送达/)
  } finally { h.cleanup() }
})

test('窗口熔断:正文进仲裁队列、台账写「🔴 熔断-超限」、升级按真实结果记', async () => {
  const h = build({ profile: makeProfile({ relay: { limit: 1, windowMs: 600000, autoDeliver: true, waitTimeoutMs: 900000, replyClosesWait: true } }) })
  try {
    seedTeamSlot(h)
    await call(h, { to: 'arch', msg: 'M8-1' })
    await call(h, { action: 'release', from: 'pm' })
    const res = await call(h, { to: 'arch', msg: 'M8-2' })
    assert.equal(res.status, 'limit')
    assert.equal(h.slot.arbitration.length, 1)
    assert.equal(h.slot.arbitration[0].msg, 'M8-2')
    assert.equal(h.slot.ledger.at(-1).status, '🔴 熔断-超限')
    assert.match(h.slot.ledger.at(-1).note, /升级已投 @qa/)
    assert.ok(res.arbitrationHint)
    assert.match(render(h, res), /熔断|arbitrate/)
  } finally { h.cleanup() }
})

test('死锁熔断:拆环 + 中间节点按真实结果通知 + 台账「🔴 熔断-死锁」', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    // 预置等待链:pm→arch、arch→qa;本次 qa→pm 会成环(qa 自己不在等待)
    h.slot.coord = {
      waiting: { pm: 'arch', arch: 'qa' },
      waitMeta: {
        pm: { to: 'arch', ts: '2026-01-01 00:00:00', since: Date.now() - 1000, msg: 'a' },
        arch: { to: 'qa', ts: '2026-01-01 00:00:00', since: Date.now() - 1000, msg: 'b' },
      },
      relayTs: {},
    }
    const res = await call(h, { from: 'qa', to: 'pm', msg: 'M9' })
    assert.equal(res.status, 'deadlock')
    assert.equal(h.slot.arbitration.length, 1)
    assert.equal(h.slot.ledger.at(-1).status, '🔴 熔断-死锁')
    assert.match(h.slot.ledger.at(-1).note, /拆环/)
    assert.match(h.slot.ledger.at(-1).note, /已通知 2\/2/)
    assert.equal(h.slot.coord.waiting.pm, undefined)
    assert.equal(h.slot.coord.waiting.arch, undefined)
  } finally { h.cleanup() }
})

test('超时释放前置:过期等待在 send 前释放;status 只读,cleanup 才落盘', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.slot.coord = {
      waiting: { pm: 'arch' },
      waitMeta: { pm: { to: 'arch', ts: '2026-01-01 00:00:00', since: Date.now() - 2 * 900000, msg: 'old' } },
      relayTs: {},
    }
    const res = await call(h, { to: 'arch', msg: 'M10' })
    assert.equal(res.status, 'ok')
    assert.equal(res.coordination, 'done', '过期等待应已释放,本次是正常转发而不是 busy')
    assert.equal(res.timedOut.length, 1)
    assert.equal(res.timedOut[0].role, 'pm')
    assert.equal(h.slot.ledger[0].status, '⏱ 超时释放')
    assert.equal(h.slot.ledger.at(-1).status, '✅ 已转发')
    assert.equal(h.slot.coord.waiting.pm, 'arch')

    // status 只读:只报告 expired,不释放、不落盘
    const h2 = build()
    try {
      seedTeamSlot(h2)
      h2.slot.coord = {
        waiting: { pm: 'arch' },
        waitMeta: { pm: { to: 'arch', ts: '2026-01-01 00:00:00', since: Date.now() - 2 * 900000, msg: 'old' } },
        relayTs: {},
      }
      const before = h2.saveCalls.count
      const st = await call(h2, { action: 'status' })
      assert.equal(st.waiting.pm.expired, true)
      assert.equal(h2.slot.coord.waiting.pm, 'arch', 'status 不得释放')
      assert.equal(h2.saveCalls.count, before, 'status 不得落盘')
      assert.equal(st.persisted, undefined)

      const cl = await call(h2, { action: 'cleanup' })
      assert.equal(cl.released.length, 1)
      assert.equal(h2.slot.coord.waiting.pm, undefined)
      assert.ok(h2.saveCalls.count > before, 'cleanup 必须落盘')
      assert.equal(cl.persisted, true)
    } finally { h2.cleanup() }
  } finally { h.cleanup() }
})

test('周期清扫 sweepWaitTimeouts:释放全部过期等待并落盘', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.slot.coord = {
      waiting: { pm: 'arch' },
      waitMeta: { pm: { to: 'arch', ts: '2026-01-01 00:00:00', since: Date.now() - 2 * 900000, msg: 'old' } },
      relayTs: {},
    }
    const before = h.saveCalls.count
    const out = h.api.sweepWaitTimeouts()
    assert.equal(out.freed.length, 1)
    assert.equal(h.slot.coord.waiting.pm, undefined)
    assert.ok(h.saveCalls.count > before)
    assert.equal(h.slot.ledger.at(-1).status, '⏱ 超时释放')
  } finally { h.cleanup() }
})

test('arbitrate 权限:协调者/主会话可 peek,其他角色被拒且队列不丢;drain=true 才清空', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.slot.arbitration = [
      { ts: 'T', from: 'be', to: 'arch', reason: 'limit', msg: '正文A', bytes: 9 },
      { ts: 'T', from: 'be', to: 'arch', reason: 'deadlock', msg: '正文B', bytes: 9 },
    ]
    // 非协调者、非主会话的角色:拒绝且不清空
    const denied = await call(h, { action: 'arbitrate' }, h.execFor('role-arch'))
    assert.equal(denied.status, 'arbitrate_denied')
    assert.equal(h.slot.arbitration.length, 2)
    assert.match(render(h, denied), /只允许协调者/)
    // M2:协调者默认 **peek** —— 能读,但队列不清空
    const byPm = await call(h, { action: 'arbitrate' }, h.execFor('role-pm'))
    assert.equal(byPm.status, 'ok')
    assert.equal(byPm.mode, 'peek')
    assert.equal(byPm.count, 2)
    assert.equal(h.slot.arbitration.length, 2, '默认 peek 不得清空队列')
    assert.match(render(h, byPm), /未清空/)
    // 主会话同样默认 peek(不清空)
    const byMain = await call(h, { action: 'arbitrate' })
    assert.equal(byMain.mode, 'peek')
    assert.equal(h.slot.arbitration.length, 2)
    // drain=true 才是旧的"取出即清空",且必须给出不可逆警告
    const drained = await call(h, { action: 'arbitrate', drain: true }, h.execFor('role-pm'))
    assert.equal(drained.status, 'ok')
    assert.equal(drained.mode, 'drain')
    assert.equal(drained.count, 2)
    assert.equal(h.slot.arbitration.length, 0, 'drain=true 才清空')
    assert.match(render(h, drained), /队列剩余/)
  } finally { h.cleanup() }
})

test('只读角色:arbitrate/kickoff 被拒,send 仍允许', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const denied = await call(h, { action: 'arbitrate' }, h.execFor('role-qa'))
    assert.equal(denied.status, 'readonly_denied')
    const denied2 = await call(h, { action: 'kickoff' }, h.execFor('role-qa'))
    assert.equal(denied2.status, 'readonly_denied')
    assert.ok(h.api.READONLY_OK_ACTIONS.indexOf('arbitrate') === -1)
    const sent = await call(h, { to: 'arch', msg: 'QA 提问' }, h.execFor('role-qa'))
    assert.equal(sent.status, 'ok')
    assert.equal(sent.from, 'qa')
  } finally { h.cleanup() }
})

test('直投:槽里没有 subagentNames 也能按 agentId 直投', async () => {
  const h = build()
  try {
    // 只有 legacy 绑定(subagentNames 空) → 不应报"本项目还没派"
    h.slot.roleAgents = {
      arch: { role: 'arch', agentId: 'legacy-arch', memberName: '', channel: 'legacy', label: 'arch', readonly: false },
    }
    const res = await call(h, { to: 'arch', msg: 'M12' })
    assert.equal(res.status, 'ok')
    assert.equal(res.delivery.ok, true)
    assert.equal(res.delivery.via, 'subagent-direct')
    assert.equal(h.subCalls.sendMessage[0].targetId, 'legacy-arch')
  } finally { h.cleanup() }
})

test('死参数接线:project 隔离熔断桶 / targetAgentId 精确投递 / stateName 影响台账落点', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    await call(h, { to: 'arch', msg: 'P1', project: 'p1' })
    await call(h, { action: 'release', from: 'pm' })
    await call(h, { to: 'arch', msg: 'P2', project: 'p2' })
    const keys = Object.keys(h.slot.coord.relayTs || {})
    assert.ok(keys.some((k) => k.endsWith('#p1')), `project 应进熔断桶:${keys.join(' | ')}`)
    assert.ok(keys.some((k) => k.endsWith('#p2')))

    // targetAgentId 按 Team 名册 id 精确命中(即使本项目映射是别名)
    await call(h, { action: 'release', from: 'pm' })
    seedTeamSlot(h, { arch: 'arch-alias' })
    const res = await call(h, { to: 'arch', msg: 'P3', targetAgentId: 'm-arch', skipDedupe: true })
    assert.equal(res.delivery.ok, true)
    assert.equal(h.subCalls.sendMessage.at(-1).targetId, 'm-arch')

    // stateName 影响台账投影里的状态文件落点
    const led = await call(h, { action: 'ledger', stateName: '需求A' })
    assert.equal(led.writeTo, 'docs/workflow/协作台账.md')
    assert.match(led.documentText, /状态文件=docs\/workflow\/流程状态-需求A\.md/)
  } finally { h.cleanup() }
})

test('legacy-only 部署:targetAgentId 直接投递到指定会话', async () => {
  const h = build({ withTeam: false })
  try {
    const res = await call(h, { to: 'arch', msg: 'M14', targetAgentId: 'custom-child-7' })
    assert.equal(res.status, 'ok')
    assert.equal(res.delivery.ok, true)
    assert.equal(h.subCalls.sendMessage[0].targetId, 'custom-child-7')
    assert.match(res.channel, /subagent 树/)
  } finally { h.cleanup() }
})

test('去重:60 秒内同文返回 duplicate;skipDedupe 可绕过;投递失败会回滚', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    await call(h, { to: 'arch', msg: 'SAME' })
    const dup = await call(h, { to: 'arch', msg: 'SAME' })
    assert.equal(dup.status, 'duplicate')
    assert.ok(dup.nextActions.length > 0)
    const bypass = await call(h, { to: 'arch', msg: 'SAME', skipDedupe: true })
    assert.notEqual(bypass.status, 'duplicate')
  } finally { h.cleanup() }
})

test('duplicate 早返回也要把"顺手释放的超时等待"落盘', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    await call(h, { to: 'arch', msg: 'DUP' })
    // 让刚建立的等待变成"已超时"(改的是进程内 coordinator 实例,不是快照)
    const coord = h.api.coordinatorFor(ROOT, h.rt.resolveProfile(ROOT, undefined).profile)
    coord.waitMeta.pm.since = Date.now() - 2 * 900000
    const dup = await call(h, { to: 'arch', msg: 'DUP' })
    assert.equal(dup.status, 'duplicate')
    assert.equal(dup.timedOut.length, 1)
    assert.equal(h.slot.ledger.at(-1).status, '⏱ 超时释放')
    assert.equal(h.slot.coord.waiting.pm, undefined, 'duplicate 早返回前必须 syncSlot')
  } finally { h.cleanup() }
})

test('状态观测面:store 阈值告警、无变更不落盘、真实变更落盘失败可观测、活动统计渲染', async () => {
  const h = build({ saveResult: false })
  try {
    seedTeamSlot(h)
    h.store.health.lastWriteBytes = h.store.warnBytes + 10
    h.rt.activity.deliveries = 3
    h.rt.activity.relayCalls = 4
    const before = h.saveCalls.count
    // 用 verbose 视图才能同时看到「进程活动 / Team 名册」(默认 brief 只留告警与摘要)
    const st = await call(h, { action: 'status', verbose: true })
    assert.equal(st.store.warn, true)
    // F-16b:status 是只读 —— 本次没有变更(没有超时释放)就不落盘,
    // persisted 只能是"未知"(undefined),既不谎报失败也不写放大。
    assert.equal(st.persisted, undefined)
    assert.equal(h.saveCalls.count, before, '无变更的 status 不得写盘')
    assert.equal(st.channel.includes('subagent'), true)
    assert.equal(st.tree.available, false)
    const text = render(h, st)
    assert.match(text, /阈值/)
    assert.doesNotMatch(text, /落盘失败/)
    assert.match(text, /进程活动:/)
    assert.match(text, /subagent 树:/)
  } finally { h.cleanup() }

  // status 只读:有超时等待也不释放;真正的清理走 cleanup
  const h2 = build({ saveResult: false })
  try {
    seedTeamSlot(h2)
    h2.slot.coord = {
      waiting: { pm: 'arch' },
      waitMeta: { pm: { to: 'arch', ts: '2026-01-01 00:00:00', since: Date.now() - 2 * 900000, msg: 'old' } },
      relayTs: {},
    }
    const st2 = await call(h2, { action: 'status' })
    assert.equal(h2.slot.coord.waiting.pm, 'arch', 'status 不得释放')
    assert.equal(st2.persisted, undefined)
    const cl = await call(h2, { action: 'cleanup' })
    assert.equal(cl.released.length, 1, '真实变更:cleanup 释放超时等待')
    assert.equal(cl.persisted, false, 'save 失败必须如实回 false')
    assert.match(render(h2, cl), /落盘失败/)
  } finally { h2.cleanup() }
})

test('F-02 kickoff:回执汇总「主会话放行未确认需求」的 bypassed:string[] 并渲染警示行', async () => {
  const bypassNote = '⚠️ 未确认即派活(主会话放行):需求确认门未登记,主会话亲手派出生产角色(已记台账一笔)。'
    + '要真正拦截请先登记需求,或改由角色子会话派活'
  const spawnCalls = []
  const h = build({
    spawn: (arg) => {
      const role = String((arg && arg.role) || '')
      spawnCalls.push(role)
      return role === 'arch'
        ? { status: 'spawned', agentId: 'agent-arch', transport: 'legacy', bypassed: true, bypassNote }
        : { status: 'spawned', agentId: `agent-${role}`, transport: 'legacy' }
    },
  })
  try {
    const res = await call(h, { action: 'kickoff', goal: 'F-02 验证' })
    assert.equal(res.status, 'ok')
    assert.ok(spawnCalls.includes('arch'), 'kickoff 应逐个派角色')
    // F-02:留痕字段与 relay_spawn 同口径(spawnRole 判门,这里只汇总)
    assert.ok(Array.isArray(res.bypassed))
    assert.deepEqual(res.bypassed, ['arch'])
    assert.match(String(res.bypassNote), /未确认即派活\(主会话放行\)/)
    const text = render(h, res)
    assert.match(text, /⚠️ 未确认即派活/)
    assert.match(text, /@arch/)
  } finally { h.cleanup() }

  // 没有放行时也必须回空数组:调用方不需要判 undefined
  const h2 = build()
  try {
    const res2 = await call(h2, { action: 'kickoff', goal: 'F-02 无放行' })
    assert.ok(Array.isArray(res2.bypassed), 'bypassed 必须是数组')
    assert.deepEqual(res2.bypassed, [])
    assert.doesNotMatch(render(h2, res2), /未确认即派活/)
  } finally { h2.cleanup() }
})

test('presets:优先用 async 版,未就绪时回退 sync 版', async () => {
  const h = build({ presetAsync: true })
  try {
    const ps = await call(h, { action: 'presets' })
    assert.equal(ps.note, '人工入口预设:async-line')
    assert.equal(ps.presets.length, 1)
  } finally { h.cleanup() }
  const h2 = build()
  try {
    const ps = await call(h2, { action: 'presets' })
    assert.equal(ps.note, '人工入口预设:未装')
  } finally { h2.cleanup() }
})

test('无通道可用(no_reply):台账写投递失败、回执 delivery_failed 且给 nextActions', async () => {
  const h = build({ withTeam: false })
  try {
    // 没有任何绑定/可代投身份 → 规划阶段就失败
    const res = await call(h, { to: 'arch', msg: 'M15' })
    assert.equal(res.status, 'delivery_failed')
    assert.equal(res.coordination, 'no_reply')
    assert.equal(res.delivery.ok, false)
    assert.match(res.delivery.reason, /没有已登记的 agent 会话|角色 @arch/)
    assert.equal(h.slot.ledger.at(-1).status, '⚠️ 投递失败')
    assert.ok(res.nextActions.length > 0)
  } finally { h.cleanup() }
})


test('主会话 arbitrate 默认 peek 不清空;drain=true 才取出清空并给不可逆警告', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.slot.arbitration = [{ ts: 'T', from: 'be', to: 'arch', reason: 'limit', msg: '正文', bytes: 6 }]
    const peek = await call(h, { action: 'arbitrate' })
    assert.equal(peek.status, 'ok')
    assert.equal(peek.mode, 'peek')
    assert.equal(peek.count, 1)
    assert.equal(h.slot.arbitration.length, 1, '默认 peek 不清空')
    assert.match(render(h, peek), /未清空/)
    const drained = await call(h, { action: 'arbitrate', drain: true })
    assert.equal(drained.status, 'ok')
    assert.equal(drained.mode, 'drain')
    assert.equal(drained.count, 1)
    assert.equal(h.slot.arbitration.length, 0)
    assert.match(render(h, drained), /队列剩余/)
  } finally { h.cleanup() }
})

test('跨文件接口未就绪:dedupeClear 缺失时仍回滚去重;memory 模式/未知 save 不谎报落盘', async () => {
  const h = build()
  try {
    h.teamModes.send = 'throw-contract'
    h.subModes.send = 'throw'
    delete h.store.dedupeClear
    seedTeamSlot(h)
    const res = await call(h, { to: 'arch', msg: 'M17' })
    assert.equal(res.status, 'delivery_failed')
    assert.equal(res.dedupeRolledBack, true)
    assert.equal(Object.keys(h.store.state.dedupe).length, 0)
  } finally { h.cleanup() }

  const h2 = build()
  try {
    h2.store.enabled = false // 模拟 stateStore=memory
    const st = await call(h2, { action: 'status' })
    assert.equal(st.persisted, undefined, 'memory 模式不应把"没落盘"报成失败')
    assert.doesNotMatch(render(h2, st), /落盘失败/)
  } finally { h2.cleanup() }

  const h3 = build({ saveResult: null })
  try {
    const st = await call(h3, { action: 'status' })
    assert.equal(st.persisted, undefined, '旧实现 save() 不返回值时记为未知')
  } finally { h3.cleanup() }
})

test('回执可被宿主 lossless-JSON 接受:pruneUndefined 后没有 undefined 残留', async () => {
  const collect = []
  const h = build()
  try {
    seedTeamSlot(h)
    collect.push(await call(h, { to: 'arch', msg: 'J1' }))                       // ok
    collect.push(await call(h, { to: 'qa', msg: 'J2' }))                         // busy
    collect.push(await call(h, { to: 'arch', msg: 'J3', noDeliver: true }))      // dry_run
    collect.push(await call(h, { action: 'status' }))
    collect.push(await call(h, { action: 'ledger' }))
  } finally { h.cleanup() }
  const h2 = build()
  try {
    h2.teamModes.send = 'throw-contract'
    h2.subModes.send = 'throw'
    seedTeamSlot(h2)
    collect.push(await call(h2, { to: 'arch', msg: 'J4' }))                     // delivery_failed
  } finally { h2.cleanup() }
  const h3 = build({ withTeam: false })
  try {
    collect.push(await call(h3, { action: 'arbitrate' }))                       // arbitrate_denied
    collect.push(await call(h3, { action: 'presets' }))
  } finally { h3.cleanup() }

  const checkNoUndefined = (value, path) => {
    if (value === undefined) assert.fail(`回执在 ${path} 处含 undefined(宿主会判 not lossless JSON)`)
    if (value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      value.forEach((item, i) => checkNoUndefined(item, `${path}[${i}]`))
      return
    }
    for (const key of Object.keys(value)) checkNoUndefined(value[key], `${path}.${key}`)
  }
  for (const res of collect) {
    checkNoUndefined(pruneUndefined(res), res.status || '?')
    // 与 feature.js 注册口同一道漏斗:剪过的值必须能无损 JSON 往返
    const roundTrip = JSON.parse(JSON.stringify(pruneUndefined(res)))
    assert.deepEqual(roundTrip, pruneUndefined(res))
  }
})

test('工具 schema:stateName 可发现、project/targetAgentId 描述准确、arbitrate 描述不叫"查询"', () => {
  const h = build()
  try {
    const props = h.tool.parameters.properties
    assert.ok(props.stateName && typeof props.stateName.description === 'string')
    assert.match(props.project.description, /隔离/)
    assert.match(props.targetAgentId.description, /精确/)
    assert.match(props.action.description, /limit/)
    assert.ok(!/providers\/presets\/arbitrate=查询/.test(props.action.description))
  } finally { h.cleanup() }
})







test('角色 → 主会话:to=lead 解析为 subagent 树根并直投', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const res = await call(h, { from: 'pm', to: 'lead', msg: '需要用户拍板:选 A 还是 B?' }, h.execFor('role-pm'))
    assert.equal(res.status, 'ok')
    assert.equal(res.to, '(主会话)')
    assert.equal(res.delivery.ok, true)
    assert.equal(h.subCalls.sendMessage.at(-1).targetId, 'main')
    assert.equal(h.slot.ledger.at(-1).to, '(主会话)')
    assert.match(render(h, res), /投递:✓ subagent-direct/)
  } finally { h.cleanup() }
})

test('ledger: writer 成功时写全量台账(即使只显示增量),不再回全文', async () => {
  const h = build()
  try {
    const written = []
    h.rt.writeWorkspace = async (root, rel, text) => { written.push({ root, rel, text }); return { ok: true } }
    h.slot.ledger = [
      { ts: 'T1', from: 'pm', to: 'arch', status: '✅ 已转发', summary: '第一条', seq: 1 },
      { ts: 'T2', from: 'arch', to: 'be', status: '✅ 已转发', summary: '第二条', seq: 2 },
    ]
    h.slot.ledgerSeq = 2
    const res = await call(h, { action: 'ledger', sinceSeq: 1 })
    assert.equal(res.status, 'ok')
    assert.equal(res.written, true)
    assert.equal(res.rows, 1)
    assert.equal(res.documentText, undefined)
    assert.equal(res.writeTo, undefined)
    assert.equal(written.length, 1)
    assert.match(written[0].text, /第一条/)
    assert.match(written[0].text, /第二条/)
    assert.equal(h.slot.ledger.length, 2, '写全量不得清空槽里的台账')
  } finally { h.cleanup() }
})

test('主会话回覆角色:from=(主会话) → 闭合对方的等待边', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const ask = await call(h, { from: 'pm', to: 'lead', msg: '需要拍板' }, h.execFor('role-pm'))
    assert.equal(ask.status, 'ok')
    assert.equal(h.slot.coord.waiting.pm, '(主会话)')
    const reply = await call(h, { from: '(主会话)', to: 'pm', msg: '选 A' }, h.exec)
    assert.equal(reply.status, 'ok')
    assert.equal(h.slot.coord.waiting.pm, undefined, '主会话回覆后应闭合等待')
    assert.match(String(reply.replyClosed), /@pm/)
  } finally { h.cleanup() }
})

test('主会话回覆角色:省略 from 也按 (主会话) 推断,闭合等待并正确落账', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const ask = await call(h, { from: 'pm', to: 'lead', msg: '需要拍板' }, h.execFor('role-pm'))
    assert.equal(ask.status, 'ok')
    assert.equal(h.slot.coord.waiting.pm, '(主会话)')
    const reply = await call(h, { to: 'pm', msg: '选 A' }, h.exec)
    assert.equal(reply.from, '(主会话)')
    assert.equal(reply.to, 'pm')
    assert.equal(reply.status, 'ok', '回覆不应被当成 busy/并线')
    assert.equal(reply.coordination, 'done')
    assert.equal(h.slot.coord.waiting.pm, undefined, '省略 from 的回覆也必须闭合等待')
    assert.equal(h.slot.coord.waiting['(主会话)'], undefined, '主会话不持有等待边')
    assert.match(String(reply.replyClosed), /@pm/)
    const row = h.slot.ledger.at(-1)
    assert.equal(row.from, '(主会话)', '台账发起方必须是主会话,不能自指 @pm')
    assert.equal(row.to, 'pm')
    assert.equal(row.status, '✅ 已转发')
  } finally { h.cleanup() }
})

test('主会话给空闲协调者发消息:省略 from → (主会话),不产生 @pm 自环', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const res = await call(h, { to: 'pm', msg: '开工' }, h.exec)
    assert.equal(res.status, 'ok')
    assert.equal(res.from, '(主会话)')
    assert.equal(h.slot.coord.waiting.pm, undefined, '不能出现 waiting.pm = pm 的自环')
    assert.equal(h.slot.coord.waiting['(主会话)'], undefined, '主会话不持有等待边')
  } finally { h.cleanup() }
})

test('from===to 硬拦:self_send,不动等待图也不落台账', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const res = await call(h, { from: 'pm', to: 'pm', msg: '自己问自己' }, h.execFor('role-pm'))
    assert.equal(res.status, 'self_send')
    assert.equal(h.api.coordinatorFor(ROOT, makeProfile()).waiting.pm, undefined)
    assert.equal(h.slot.ledger.length, 0)
    const mainToMain = await call(h, { to: 'lead', msg: '发给自己' }, h.exec)
    assert.equal(mainToMain.status, 'self_send')
  } finally { h.cleanup() }
})



test('B-09 kickoff 全员派失败:status=failed,不激活/不清归档/不写文档', async () => {
  const h = build()
  try {
    let markActiveCalls = 0
    h.rt.markActive = () => { markActiveCalls += 1; return true }
    h.slot.archivedAt = '2026-01-01 00:00:00'
    const savesBefore = h.saveCalls.count
    h.rt.spawn = async () => ({ status: 'error', note: 'startActivation TypeError' })
    const res = await call(h, { action: 'kickoff', goal: 'x' })
    assert.equal(res.status, 'failed')
    assert.equal(res.spawned.length, 0)
    assert.equal(res.failed.length, 3)
    assert.match(String(res.note), /没有任何角色成功/)
    assert.equal(h.slot.archivedAt, '2026-01-01 00:00:00', '全失败不得清归档标记')
    assert.equal(markActiveCalls, 0, '全失败不得激活')
    assert.equal(h.saveCalls.count, savesBefore, '全失败不得落盘')
  } finally { h.cleanup() }
})

test('B-09 kickoff 全部被需求门拦下:status=deferred,不激活/不写文档', async () => {
  const h = build()
  try {
    let markActiveCalls = 0
    h.rt.markActive = () => { markActiveCalls += 1; return true }
    const savesBefore = h.saveCalls.count
    h.rt.spawn = async () => ({ status: 'deferred', requirement: { state: 'unregistered' } })
    const res = await call(h, { action: 'kickoff', goal: 'x' })
    assert.equal(res.status, 'deferred')
    assert.equal(res.deferred.length, 3)
    assert.match(String(res.note), /需求确认门/)
    assert.equal(markActiveCalls, 0)
    assert.equal(h.saveCalls.count, savesBefore)
  } finally { h.cleanup() }
})


test('status:inactive 不是下线,不释放不标 stale;cleanup 只清超时', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const ask = await call(h, { from: 'pm', to: 'lead', msg: '需要拍板' }, h.execFor('role-pm'))
    assert.equal(ask.status, 'ok')
    const coord = h.api.coordinatorFor(ROOT, makeProfile())
    coord.waitMeta.pm.since = Date.now() - 120000
    h.sub.listDescendants = async () => [{ kind: 'child', id: 'm-pm', name: 'pm', activity: 'inactive' }]
    const before = h.saveCalls.count
    const st = await call(h, { action: 'status' })
    assert.ok(st.waiting.pm, 'inactive 不等于下线,等待边必须保留')
    assert.equal(st.waiting.pm.stale, undefined)
    assert.equal(st.inactiveReleased, undefined)
    assert.equal(h.saveCalls.count, before, 'status 只读')
    const cl0 = await call(h, { action: 'cleanup' })
    assert.equal(cl0.released.length, 0, '未超时,cleanup 也不释放')
    assert.ok(h.slot.coord.waiting.pm, 'cleanup 不按 inactive 释放')
    coord.waitMeta.pm.since = Date.now() - 2 * 900000
    const cl = await call(h, { action: 'cleanup' })
    assert.equal(cl.released.length, 1, '超时后才由 cleanup 释放')
    assert.equal(h.slot.coord.waiting.pm, undefined)
  } finally { h.cleanup() }
})


test('dispatch:kickoff 与普通角色 spawn 只给协调者/主会话', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const kick = await call(h, { action: 'kickoff', goal: 'x' }, h.execFor('role-be'))
    assert.equal(kick.status, 'kickoff_denied')
    assert.equal(kick.callerRole, 'be')
    const cl = await call(h, { action: 'cleanup' }, h.execFor('role-qa'))
    assert.equal(cl.status, 'readonly_denied')
    const clBe = await call(h, { action: 'cleanup' }, h.execFor('role-be'))
    assert.equal(clBe.status, 'destructive_denied')
  } finally { h.cleanup() }
})

test('B-10 archive:停绑定子会话 + 只删本项目任务(带项目标签)', async () => {
  const dropped = []
  const board = {
    enabled: () => true,
    summary: () => ({ enabled: true, total: 2, pending: 2, inProgress: 0, completed: 0, ready: 2, tasks: [] }),
    list: () => [
      { id: 't1', revision: 1, status: 'pending', description: `[dsh-dev-workflow:project=${ROOT}] a` },
      { id: 't2', revision: 1, status: 'in_progress', description: `[dsh-dev-workflow:project=${ROOT}] b` },
    ],
    projectOf(task) {
      const m = /\[dsh-dev-workflow:project=([^\]]*)\]/.exec(String((task && task.description) || ''))
      return m ? m[1] : ''
    },
    async drop(rootAgent, task) { dropped.push(String(task.id)); return true },
  }
  const h = build({ teamBoard: board })
  try {
    seedTeamSlot(h)
    const res = await call(h, { action: 'archive' })
    assert.equal(res.status, 'ok')
    assert.deepEqual(res.stoppedSessions.sort(), ['arch', 'pm', 'qa'])
    assert.equal(h.subCalls.interrupt.length, 3)
    assert.equal(res.tasksDeleted, 2)
    assert.deepEqual(dropped, ['t1', 't2'])
    assert.equal(res.tasksKeptOtherProject, undefined)
    assert.equal(res.tasksKeptUntagged, undefined)
    assert.equal(h.slot.archivedAt !== '', true)
  } finally { h.cleanup() }
})

test('B-10 archive 跨项目:只删本项目任务;其它项目/无标签旧任务保留并告警', async () => {
  const dropped = []
  const other = 'F:/fake/other'
  const board = {
    enabled: () => true,
    summary: () => ({ enabled: true, total: 3, pending: 3, inProgress: 0, completed: 0, ready: 3, tasks: [] }),
    list: () => [
      { id: 'a1', revision: 1, status: 'pending', description: `[dsh-dev-workflow:project=${ROOT}] 本项目` },
      { id: 'b1', revision: 1, status: 'pending', description: `[dsh-dev-workflow:project=${other}] 另一个项目` },
      { id: 'u1', revision: 1, status: 'pending' },
    ],
    projectOf(task) {
      const m = /\[dsh-dev-workflow:project=([^\]]*)\]/.exec(String((task && task.description) || ''))
      return m ? m[1] : ''
    },
    async drop(rootAgent, task) { dropped.push(String(task.id)); return true },
  }
  const h = build({ teamBoard: board })
  try {
    seedTeamSlot(h)
    const res = await call(h, { action: 'archive' })
    assert.equal(res.status, 'ok')
    assert.deepEqual(dropped, ['a1'], '只删本项目任务')
    assert.equal(res.tasksDeleted, 1)
    assert.deepEqual(res.tasksKeptOtherProject, ['b1'])
    assert.deepEqual(res.tasksKeptUntagged, ['u1'])
    assert.match(String(res.note), /保守.*未删除/)
  } finally { h.cleanup() }
})
