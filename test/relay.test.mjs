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
import { makeTS, pruneUndefined } from '../lib/utils.js'
import { goalDigest } from '../lib/requirement-cycle.js'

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
  const warns = []
  const ctx = {
    get: (n) => services.get(n) || null,
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    logger: {
      warn: (m) => { warns.push(String(m)) },
      error: () => {},
      info: () => {},
    },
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
    readActive: () => Object.assign(
      { off: false, stateName: '', profile: '', approvalSkip: false, exists: false, engine: '', unreadable: false },
      opts.active || {},
    ),
    gateStateOf: () => 'none',
    isActive: () => false,
    markActive: () => true,
    deactivate: () => true,
    isSuppressed: () => false,
    evaluateRequirement: () => (typeof opts.requirement === 'function'
      ? opts.requirement()
      : (opts.requirement || {
        state: 'confirmed', locked: false, doc: { chars: 0 }, approval: null,
        digestWas: '', digestNow: '', restored: false, docClaim: false,
      })),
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
    kickoffPrompt: (role, goal, profile, hints) => (typeof opts.kickoffPrompt === 'function'
      ? opts.kickoffPrompt(role, goal, profile, hints)
      : '开工指令'),
    /**
     * 0.3.3:项目类型探测由 feature 注入;测试默认按 ROOT 不存在 → new。
     * `opts.detectProjectKind` 可覆盖(返回 `{kind,evidence}`)。
     */
    detectProjectKind: typeof opts.detectProjectKind === 'function'
      ? opts.detectProjectKind
      : (root) => ({ kind: 'new', evidence: [], root: String(root) }),
    renderInitialState: () => '# 流程状态',
    afterSpawn: () => {},
    rootHintFor: () => '',
    spawn: async (arg) => {
      // 默认:每个角色都"派出成功";F-02 用例可注入带 bypassed/bypassNote 的结果
      if (typeof opts.spawn === 'function') return opts.spawn(arg)
      return { status: 'spawned', agentId: 'agent-x', transport: 'legacy' }
    },
    /**
     * WP-24:feature 装配后会把 `stateTools` 回填给自己;引擎 step 用 `statusTool` 读 phase。
     * 测试默认给一个可注入 phase 的桩(未显式给 phase 时为空 → 引擎不派角色)。
     */
    stateTools: opts.stateTools || {
      statusTool: {
        async execute() { return { op: 'status', status: 'active', phase: opts.phase === undefined ? '' : opts.phase } },
      },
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
  return { api, tool: api.tool, rt, store, slot, team, teamCalls: calls, teamModes: modes, sub, subCalls, subModes, saveCalls, exec, execFor, cleanup, warns }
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
    // ① pm 问 arch 成功 → 等待边 pm→arch 建立(pm 自己发起,不是主会话代记)
    const first = await call(h, { to: 'arch', msg: '问题A' }, h.execFor('role-pm'))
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

test('noDeliver:干跑不投递、不写台账、不落盘、不占去重', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const beforeSave = h.saveCalls.count
    const res = await call(h, { to: 'arch', msg: 'M4', noDeliver: true })
    assert.equal(res.status, 'dry_run')
    assert.equal(res.delivery.via, 'none')
    assert.equal(res.delivery.delivered, false)
    assert.equal(h.teamCalls.sendMessage.length, 0)
    assert.equal(h.slot.ledger.length, 0, '干跑不得写台账')
    assert.equal(Object.keys(h.store.state.dedupe).length, 0)
    assert.equal(res.persisted, undefined, '干跑不得落盘')
    assert.equal(h.saveCalls.count, beforeSave, '干跑不得调用 store.save')
    const text = render(h, res)
    assert.match(text, /仅判定,正文未投递/)
    assert.doesNotMatch(text, /投递:✓/)
  } finally { h.cleanup() }
})

test('档案 autoDeliver=false:同样只判定不投递,不写台账/不落盘', async () => {
  const h = build({ profile: makeProfile({ relay: { limit: 5, windowMs: 600000, autoDeliver: false, waitTimeoutMs: 900000, replyClosesWait: true } }) })
  try {
    seedTeamSlot(h)
    const beforeSave = h.saveCalls.count
    const res = await call(h, { to: 'arch', msg: 'M5' })
    assert.equal(res.status, 'dry_run')
    assert.equal(h.teamCalls.sendMessage.length, 0)
    assert.equal(res.delivery.delivered, false)
    assert.equal(h.slot.ledger.length, 0, 'autoDeliver=false 也是干跑,不得写台账')
    assert.equal(res.persisted, undefined)
    assert.equal(h.saveCalls.count, beforeSave)
  } finally { h.cleanup() }
})

test('B-15 干跑零副作用:预置超时等待也不释放、不写台账、不落盘', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const expiredSince = Date.now() - 2 * 900000
    h.slot.coord = {
      waiting: { pm: 'arch' },
      waitMeta: { pm: { to: 'arch', ts: '2026-01-01 00:00:00', since: expiredSince, msg: 'expired' } },
      relayTs: {},
    }
    const beforeSave = h.saveCalls.count
    const beforeLedger = h.slot.ledger.length
    const beforeSnap = JSON.stringify(h.slot.coord)
    const res = await call(h, { to: 'qa', msg: '干跑', noDeliver: true }, h.execFor('role-pm'))
    assert.equal(res.status, 'dry_run')
    assert.equal(h.slot.coord.waiting.pm, 'arch', '干跑不得释放超时等待边')
    assert.equal(JSON.stringify(h.slot.coord), beforeSnap, '干跑不得改等待图快照')
    assert.equal(h.slot.ledger.length, beforeLedger, '干跑不得写「超时释放」台账')
    assert.equal(h.slot.ledger.some((r) => r.status === '⏱ 超时释放'), false)
    assert.equal(res.timedOut, undefined)
    assert.equal(res.persisted, undefined)
    assert.equal(h.saveCalls.count, beforeSave, '干跑不得 save/persist')
  } finally { h.cleanup() }
})

test('busy 并线:真实送达记「🔀 并线送达」,等待图不改写', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    await call(h, { to: 'arch', msg: 'M6-1' }, h.execFor('role-pm'))
    const res = await call(h, { to: 'qa', msg: 'M6-2' }, h.execFor('role-pm'))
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
    await call(h, { to: 'arch', msg: 'M7-1' }, h.execFor('role-pm'))
    h.teamModes.send = 'throw-contract'
    h.subModes.send = 'throw'
    const res = await call(h, { to: 'qa', msg: 'M7-2' }, h.execFor('role-pm'))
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
    await call(h, { to: 'arch', msg: 'M8-1' }, h.execFor('role-pm'))
    await call(h, { action: 'release', from: 'pm' })
    const res = await call(h, { to: 'arch', msg: 'M8-2' }, h.execFor('role-pm'))
    assert.equal(res.status, 'limit')
    assert.equal(h.slot.arbitration.length, 1)
    assert.equal(h.slot.arbitration[0].msg, 'M8-2')
    assert.equal(h.slot.ledger.at(-1).status, '🔴 熔断-超限')
    assert.match(h.slot.ledger.at(-1).note, /升级已投 @\(主会话\)/)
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
    const res = await call(h, { to: 'arch', msg: 'M10' }, h.execFor('role-pm'))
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
    await call(h, { to: 'arch', msg: 'DUP' }, h.execFor('role-pm'))
    // 让刚建立的等待变成"已超时"(改的是进程内 coordinator 实例,不是快照)
    const coord = h.api.coordinatorFor(ROOT, h.rt.resolveProfile(ROOT, undefined).profile)
    coord.waitMeta.pm.since = Date.now() - 2 * 900000
    const dup = await call(h, { to: 'arch', msg: 'DUP' }, h.execFor('role-pm'))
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
    const res = await call(h, { action: 'kickoff', goal: 'F-02 验证', roles: ['all'] })
    assert.equal(res.status, 'ok')
    assert.ok(spawnCalls.includes('arch'), 'kickoff 应逐个派角色(显式 roles=all)')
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
    const res2 = await call(h2, { action: 'kickoff', goal: 'F-02 无放行', roles: ['all'] })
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
    assert.equal(row.status, '✅ 回覆', '回覆应记「已回覆」而不是「已转发等待回答」')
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

// ── WP-07 协作身份 / 回复闭合(B-04 / B-07 / A-03) ──────────────────────────

test('B-04: 回覆者自己也在等别人时,提问方的等待边仍闭合;回覆者原边保留', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    // pm 问 arch → pm 等 arch
    const a = await call(h, { to: 'arch', msg: '问1' }, h.execFor('role-pm'))
    assert.equal(a.status, 'ok')
    assert.equal(h.slot.coord.waiting.pm, 'arch')
    // arch 问 qa → arch 也在等(旧实现会让下面的回覆变成 busy,pm 白等)
    const b = await call(h, { to: 'qa', msg: '问2' }, h.execFor('role-arch'))
    assert.equal(b.status, 'ok')
    assert.equal(h.slot.coord.waiting.arch, 'qa')
    // arch 回覆 pm:不回覆者自己的等待影响闭合
    const r = await call(h, { to: 'pm', msg: '答1' }, h.execFor('role-arch'))
    assert.equal(r.status, 'ok')
    assert.equal(r.coordination, 'done')
    assert.equal(r.replyMode, true)
    assert.equal(h.slot.coord.waiting.pm, undefined, '提问方等待边必须闭合(不能白等 900s)')
    assert.equal(h.slot.coord.waiting.arch, 'qa', '回覆者自己的等待边保留')
    assert.match(String(r.replyClosed), /@pm/)
    const text = render(h, r)
    assert.match(text, /本次按\*\*回覆\*\*处理/)
  } finally { h.cleanup() }
})

test('B-07: 主会话给非协调者发消息省略 from → (主会话),不建立 @pm 假等待', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const res = await call(h, { to: 'arch', msg: '问 arch' }, h.exec)
    assert.equal(res.status, 'ok')
    assert.equal(res.from, '(主会话)', '主会话省略 from 一律记 (主会话)')
    assert.equal(h.slot.coord.waiting.pm, undefined, '不得把 @pm 变成假等待者')
    assert.equal(h.slot.coord.waiting['(主会话)'], undefined, '主会话不持有等待边')
    assert.equal(h.slot.ledger.at(-1).from, '(主会话)')
    assert.equal(h.slot.ledger.at(-1).to, 'arch')
    assert.equal(res.delegatedByMain, undefined)
  } finally { h.cleanup() }
})

test('B-07: 主会话显式 from=pm 代记账 → 不建 @pm 等待边,回执点名「代记账」', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const res = await call(h, { from: 'pm', to: 'arch', msg: '代 pm 派活' }, h.exec)
    assert.equal(res.status, 'ok')
    assert.equal(res.from, 'pm')
    assert.equal(res.delegatedByMain, 'pm')
    assert.equal(h.slot.coord.waiting.pm, undefined, '被代记的角色不是真正的等待者')
    assert.match(String(res.note), /代 @pm 记账/)
    assert.match(render(h, res), /代 @pm 记账/)
  } finally { h.cleanup() }
})

test('A-03: 投递层抛错 → 不冒异常、回滚去重、不留假等待', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.rt.delivery.deliver = () => { throw new Error('boom') }
    const res = await call(h, { to: 'arch', msg: '抛错测试' }, h.execFor('role-pm'))
    assert.equal(res.status, 'delivery_failed')
    assert.equal(res.delivery.ok, false)
    assert.match(String(res.delivery.reason), /抛错|boom/)
    assert.equal(h.slot.coord.waiting.pm, undefined, '投递失败不得留下等待边')
    assert.equal(res.dedupeRolledBack, true, '失败要回滚去重')
    assert.equal(res.windowRolledBack, true, '失败不得占用熔断窗口')
    const coord = h.api.coordinatorFor(ROOT, h.rt.resolveProfile(ROOT, undefined).profile)
    assert.equal(Object.values(coord.relayTs).every((a) => !Array.isArray(a) || a.length === 0), true, '窗口戳已回滚')
    const retry = await call(h, { to: 'arch', msg: '抛错测试' }, h.execFor('role-pm'))
    assert.notEqual(retry.status, 'duplicate', '失败后同一句话应能直接重发')
  } finally { h.cleanup() }
})

test('B-04: 目标超时释放后的迟到回覆按 reply 投递,不重建等待边', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    await call(h, { to: 'arch', msg: '问' }, h.execFor('role-pm'))
    const coord = h.api.coordinatorFor(ROOT, h.rt.resolveProfile(ROOT, undefined).profile)
    coord.waitMeta.pm.since = Date.now() - 2 * 900000
    const reply = await call(h, { to: 'pm', msg: '迟到回覆' }, h.execFor('role-arch'))
    assert.equal(reply.status, 'ok')
    assert.equal(reply.replyExpired, true)
    assert.equal(h.slot.coord.waiting.pm, undefined, '超时后回覆不得重建等待边')
    assert.equal(h.slot.coord.waiting.arch, undefined, '回覆者也不该因此变成等待者')
    assert.equal(h.slot.ledger.at(-1).status, '✅ 回覆(超时后)')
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
    const res = await call(h, { action: 'kickoff', goal: 'x', roles: ['all'] })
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
    const res = await call(h, { action: 'kickoff', goal: 'x', roles: ['all'] })
    assert.equal(res.status, 'deferred')
    assert.equal(res.deferred.length, 3)
    assert.match(String(res.note), /需求确认门/)
    assert.equal(markActiveCalls, 0)
    assert.equal(h.saveCalls.count, savesBefore)
  } finally { h.cleanup() }
})

test('D-6 kickoff 默认只派协调者;roles=["all"] 才一次派齐', async () => {
  const calls = []
  const h = build({
    spawn: (arg) => {
      calls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    const res = await call(h, { action: 'kickoff', goal: '默认只派协调者' })
    assert.equal(res.status, 'ok')
    assert.deepEqual(calls, ['pm'], '默认只派协调者,不再一次派齐生产角色')
    assert.equal(res.rolesDefaulted, true)
    assert.match(render(h, res), /默认\*\*只派协调者\*\*/)
    assert.match(render(h, res), /roles=\["all"\]/)
  } finally { h.cleanup() }

  const calls2 = []
  const h2 = build({
    spawn: (arg) => {
      calls2.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    const all = await call(h2, { action: 'kickoff', goal: '全派', roles: ['all'], bypass: true })
    assert.deepEqual(calls2.sort(), ['arch', 'pm', 'qa'].sort())
    assert.equal(all.rolesDefaulted, false)
  } finally { h2.cleanup() }
})

// ── §5.2 kickoffRoles:未传 roles 时按档案配置决定默认派谁 ──────────────────

test('§5.2 kickoffRoles:all / 角色数组 / 非法值分别决定默认派发;显式 roles 仍以调用方为准', async () => {
  const be = { id: 'be', label: '③ 后端', readonly: false, persona: 'be' }
  const rolesWithBe = [...makeProfile().roles, be]

  // ① kickoffRoles:'all' → 不传 roles 时派齐档案角色
  const allCalls = []
  const hall = build({
    profile: makeProfile({ kickoffRoles: 'all' }),
    spawn: (arg) => {
      allCalls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    const res = await call(hall, { action: 'kickoff', goal: 'g' })
    assert.equal(res.status, 'ok', res.note)
    assert.deepEqual(allCalls.slice().sort(), ['arch', 'pm', 'qa'].sort())
    assert.equal(res.rolesDefaulted, true, '未传 roles 才叫走默认')
    assert.equal(res.kickoffRolesMode, 'all')
    const text = render(hall, res)
    assert.match(text, /kickoffRoles=all/)
    assert.equal(/默认\*\*只派协调者\*\*/.test(text), false, '默认范围变了,不能仍渲染「只派协调者」')
  } finally { hall.cleanup() }

  // ② kickoffRoles:['pm','be'] → 默认列表,协调者已在列表里就不额外插队
  const listCalls = []
  const hlist = build({
    profile: makeProfile({ roles: rolesWithBe, kickoffRoles: ['pm', 'be'] }),
    spawn: (arg) => {
      listCalls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    const res = await call(hlist, { action: 'kickoff', goal: 'g' })
    assert.equal(res.status, 'ok')
    assert.deepEqual(listCalls, ['pm', 'be'])
    assert.equal(res.rolesDefaulted, true)
    assert.equal(res.kickoffRolesMode, 'list')
    assert.match(render(hlist, res), /kickoffRoles 列表/)
  } finally { hlist.cleanup() }

  // ③ 非法值 → 回落 coordinator(只派协调者),raw 留在回执里供告警
  //    这里传的是 normalizeProfile 归一后的对象(真实链路),验证 raw 不会被第二跳吞掉
  const badCalls = []
  const hbad = build({
    profile: makeProfile({ kickoffRoles: { mode: 'coordinator', roles: ['pm'], raw: 'everyone' } }),
    spawn: (arg) => {
      badCalls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    const res = await call(hbad, { action: 'kickoff', goal: 'g' })
    assert.equal(res.status, 'ok')
    assert.deepEqual(badCalls, ['pm'], '非法 kickoffRoles 必须回落 coordinator')
    assert.equal(res.rolesDefaulted, true)
    assert.equal(res.kickoffRolesMode, 'coordinator')
    assert.equal(res.kickoffRolesInvalid, 'everyone')
    assert.match(render(hbad, res), /kickoffRoles=everyone.*非法/)
  } finally { hbad.cleanup() }

  // ④ 显式 roles 仍优先于档案默认(哪怕档案写 all);rolesDefaulted=false
  const explicitCalls = []
  const hexp = build({
    profile: makeProfile({ kickoffRoles: 'all' }),
    spawn: (arg) => {
      explicitCalls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    const res = await call(hexp, { action: 'kickoff', goal: 'g', roles: ['pm'] })
    assert.equal(res.status, 'ok')
    assert.deepEqual(explicitCalls, ['pm'])
    assert.equal(res.rolesDefaulted, false)
    assert.equal(res.kickoffRolesMode, undefined)
  } finally { hexp.cleanup() }
})


// ── WP-21 / Q-03:relay 回执版本告警走单一实现,文案与历史逐字一致 ──────────

test('relay 回执版本告警:精简/全量视图都保留历史文案(磁盘来源 package.json 与 build.changed)', () => {
  const h = build()
  try {
    const versions = {
      loaded: '0.1.2', disk: '0.1.1', error: '', mismatch: true, unverifiable: false,
      build: { loaded: 'aaaa', disk: 'bbbb', changed: true },
    }
    const brief = render(h, { status: 'ok', brief: true, versions })
    assert.match(brief, /⚠️ 版本不一致:进程内 v0\.1\.2 ≠ 磁盘 package\.json v0\.1\.1 —— 部署后没重启/)
    assert.match(brief, /⚠️ lib\/ 源码已变但版本号没变:进程内仍是旧代码,重启 DSH 后生效/)

    const full = render(h, { status: 'ok', version: '0.1.2', versions })
    assert.match(full, /⚠️ 版本不一致:进程内 v0\.1\.2 ≠ 磁盘 package\.json v0\.1\.1 —— 部署后没重启/)
    assert.match(full, /⚠️ lib\/ 源码已变但版本号没变:进程内仍是旧代码,重启 DSH 后生效/)

    const unver = render(h, { status: 'ok', versions: { loaded: '0.1.2', disk: '', error: 'package.json 解析失败(x)', mismatch: false, unverifiable: true } })
    assert.match(unver, /⚠️ 版本自证失效:package\.json 解析失败\(x\)/)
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

// ── WP-08 等待图/熔断/仲裁/存储(B-15/B-16/B-17/B-18/A-01/A-02/M-07/M-10) ──

test('B-18 死锁:拆环通知是 notice,不是 main 正文;deliveries 统计不涨、去重按正文回滚', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.slot.coord = {
      waiting: { pm: 'arch', arch: 'qa' },
      waitMeta: {
        pm: { to: 'arch', ts: '2026-01-01 00:00:00', since: Date.now() - 1000, msg: 'a' },
        arch: { to: 'qa', ts: '2026-01-01 00:00:00', since: Date.now() - 1000, msg: 'b' },
      },
      relayTs: {},
    }
    // qa→pm 会成环;拆环会清掉 pm、arch,并给 pm(即本次 to)发一条拆环通知
    const res = await call(h, { from: 'qa', to: 'pm', msg: 'B-18 正文' })
    assert.equal(res.status, 'deadlock')
    assert.equal(res.delivery, null, 'main 不得取到发给 @pm 的拆环通知')
    const toPm = res.deliveries.filter((d) => d.role === 'pm')
    assert.ok(toPm.length >= 1, 'pm 应收到拆环通知')
    assert.ok(toPm.every((d) => d.kind === 'notice'), '发给 pm 的只能是 notice,不能是 forward')
    assert.equal(res.deliveries.some((d) => d.kind === 'forward'), false, '死锁时正文不投递,不存在 forward')
    assert.ok(res.deliveries.every((d) => ['forward', 'notice', 'escalate'].indexOf(d.kind) !== -1))
    assert.equal(h.slot.stats.deliveries, 0, '拆环通知不得计入 deliveries')
    assert.equal(h.slot.stats.deliveryFailures, 0, '拆环通知成功也不代表正文投递失败计数')
    assert.equal(res.dedupeRolledBack, true, '正文没送达,去重必须回滚')
    assert.equal(Object.keys(h.store.state.dedupe).length, 0)
  } finally { h.cleanup() }
})

test('B-16 仲裁截断可审计:peek/drain 回执与 render 写明「原文已截断,共 N 字节」', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const originalBytes = 9000
    h.slot.arbitration = [{
      ts: 'T', from: 'be', to: 'arch', reason: 'limit',
      msg: 'x'.repeat(8192), bytes: 8192, originalBytes, truncated: true,
    }]
    const peek = await call(h, { action: 'arbitrate' })
    assert.equal(peek.mode, 'peek', JSON.stringify(peek))
    assert.equal(peek.truncatedCount, 1)
    assert.equal(peek.events[0].bytes, 8192, 'bytes 是入库字节,不能被原文长度冒充')
    assert.equal(peek.events[0].originalBytes, originalBytes)
    assert.equal(peek.events[0].truncated, true)
    assert.match(peek.note, /原文已截断,共 9000 字节/)
    const peekText = render(h, peek)
    assert.match(peekText, /原文已截断,共 9000 字节/)
    assert.doesNotMatch(peekText, /\[limit\] 9000B/, '不得用截断后的长度冒充全文')

    const drained = await call(h, { action: 'arbitrate', drain: true })
    assert.equal(drained.mode, 'drain')
    assert.equal(drained.count, 1)
    assert.equal(drained.truncatedCount, 1)
    assert.equal(drained.events[0].truncated, true)
    assert.equal(drained.events[0].originalBytes, originalBytes)
    assert.match(String(drained.events[0].note), /原文已截断,共 9000 字节/)
    assert.match(drained.note, /原文已截断,共 9000 字节/)
    assert.match(render(h, drained), /原文已截断,共 9000 字节/)
    assert.equal(h.slot.arbitration.length, 0)
  } finally { h.cleanup() }
})

test('B-17 旧等待边:hydrate 后 since>0/legacy,status 可见,cleanup 对 since<=0 fail-safe 释放', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.slot.coord = {
      waiting: { pm: 'arch' },
      waitMeta: { pm: { to: 'arch', ts: '2026-01-01 00:00:00', msg: 'legacy edge' } },
      relayTs: {},
    }
    const st = await call(h, { action: 'status' })
    assert.ok(st.waiting.pm, '旧边必须保留')
    assert.equal(st.waiting.pm.legacy, true, 'status 应标出旧快照边')
    assert.equal(typeof st.waiting.pm.ageSec, 'number', '补 since 后必须能算出年龄')

    const profile = h.rt.resolveProfile(ROOT, undefined).profile
    const coord = h.api.coordinatorFor(ROOT, profile)
    assert.ok(Number(coord.waitMeta.pm.since) > 0, '水合必须补 since')
    assert.equal(coord.waitMeta.pm.legacy, true)

    // fail-safe:即便又出现 since<=0,也按超时处理而不是永不超时
    coord.waitMeta.pm.since = 0
    const cl = await call(h, { action: 'cleanup' })
    assert.equal(cl.released.length, 1)
    assert.equal(cl.released[0].role, 'pm')
    assert.equal(cl.released[0].legacy, true)
    assert.equal(h.slot.coord.waiting.pm, undefined)
    assert.match(h.slot.ledger.at(-1).note, /fail-safe/)
  } finally { h.cleanup() }
})

test('A-01/M-07 status 只读图扫描:有环报 waitCycles/suspectedDeadlock,不释放不落盘', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const since = Date.now() - 1000
    h.slot.coord = {
      waiting: { pm: 'arch', arch: 'qa', qa: 'pm' },
      waitMeta: {
        pm: { to: 'arch', ts: 'T', since, msg: 'a' },
        arch: { to: 'qa', ts: 'T', since, msg: 'b' },
        qa: { to: 'pm', ts: 'T', since, msg: 'c' },
      },
      relayTs: {},
    }
    const beforeSave = h.saveCalls.count
    const beforeSnap = JSON.stringify(h.slot.coord)
    const st = await call(h, { action: 'status' })
    assert.equal(st.suspectedDeadlock, true)
    assert.deepEqual(st.waitCycles, [['arch', 'qa', 'pm']])
    assert.equal(JSON.stringify(h.slot.coord), beforeSnap, 'status 不得改等待图')
    assert.equal(h.saveCalls.count, beforeSave, 'status 不得落盘')
    assert.equal(st.persisted, undefined)
    const text = render(h, st)
    assert.match(text, /疑似死锁/)
    assert.match(text, /未自动释放/)
    assert.match(text, /relay action=release/)
    assert.match(text, /cleanup/)
    // 无环时不误报
    const h2 = build()
    try {
      seedTeamSlot(h2)
      h2.slot.coord = {
        waiting: { pm: 'arch' }, waitMeta: { pm: { to: 'arch', ts: 'T', since, msg: 'a' } }, relayTs: {},
      }
      const st2 = await call(h2, { action: 'status' })
      assert.equal(st2.suspectedDeadlock, undefined)
      assert.equal(st2.waitCycles, undefined)
    } finally { h2.cleanup() }
  } finally { h.cleanup() }
})

test('A-02 槽被跨进程合并回灌:coordinatorFor 重新 hydrate,且不覆盖本进程未 sync 的内存改动', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const profile = h.rt.resolveProfile(ROOT, undefined).profile
    // 本进程先建立并同步一条边(pm→arch)
    const sent = await call(h, { to: 'arch', msg: 'A-02-1' }, h.execFor('role-pm'))
    assert.equal(sent.status, 'ok')
    assert.equal(h.slot.coord.waiting.pm, 'arch')

    // 模拟另一个实例三向合并写回:槽里多了一条 arch→qa
    h.slot.coord.waiting.arch = 'qa'
    h.slot.coord.waitMeta.arch = { to: 'qa', ts: 'T', since: Date.now(), msg: 'merged' }
    const c = h.api.coordinatorFor(ROOT, profile)
    assert.equal(c.waiting.arch, 'qa', '外部合并写回的边必须在下一次 sync 前回灌')

    // 本进程刚改、尚未 sync 的内存状态不能被回灌覆盖
    c.waiting.qa = 'pm'
    const c2 = h.api.coordinatorFor(ROOT, profile)
    assert.equal(c2.waiting.qa, 'pm', '槽仍停在上次 sync 快照时,不得覆盖内存改动')

    // 下一次 sync 必须带上合并结果,不能再用旧快照整份覆盖
    h.api.syncSlot(h.slot, c2)
    assert.equal(h.slot.coord.waiting.arch, 'qa', '合并结果不得被旧快照覆盖')
    assert.equal(h.slot.coord.waiting.qa, 'pm')
  } finally { h.cleanup() }
})

test('M-10 熔断阈值来自 profile.relay.limit(显式 0 生效),文案说明「节流不是惩罚」', async () => {
  const h = build({ profile: makeProfile({ relay: { limit: 1, windowMs: 600000, autoDeliver: true, waitTimeoutMs: 900000, replyClosesWait: true } }) })
  try {
    seedTeamSlot(h)
    await call(h, { to: 'arch', msg: 'M10-1' }, h.execFor('role-pm'))
    await call(h, { action: 'release', from: 'pm' })
    const res = await call(h, { to: 'arch', msg: 'M10-2' }, h.execFor('role-pm'))
    assert.equal(res.status, 'limit')
    assert.match(res.arbitrationHint, /节流/)
    assert.match(res.arbitrationHint, /不是惩罚/)
    assert.match(render(h, res), /节流/)
    assert.equal(h.api.coordinatorFor(ROOT, h.rt.resolveProfile(ROOT, undefined).profile).limit, 1, '阈值必须取档案值')
    const st = await call(h, { action: 'status', verbose: true })
    assert.match(render(h, st), /熔断阈值[\s\S]*不是惩罚/, 'status 全量面板必须写明阈值来源与"节流不是惩罚"')
  } finally { h.cleanup() }

  // 显式 limit=0 是配置(不是空值):必须立即熔断,不能被 `|| 默认值` 吞掉
  const h0 = build({ profile: makeProfile({ relay: { limit: 0, windowMs: 600000, autoDeliver: true, waitTimeoutMs: 900000, replyClosesWait: true } }) })
  try {
    seedTeamSlot(h0)
    const res0 = await call(h0, { to: 'arch', msg: 'limit=0' }, h0.execFor('role-pm'))
    assert.equal(res0.status, 'limit')
    assert.equal(h0.api.coordinatorFor(ROOT, h0.rt.resolveProfile(ROOT, undefined).profile).limit, 0)
  } finally { h0.cleanup() }
})

// ── WP-15 M-08/M-09:角色存活与切档清场 ─────────────────────────────────────

test('M-08: status 报悬空绑定;重派会自动重绑,不需要 force', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.rt.agentsSvc = () => ({ get: (id) => (String(id) === 'm-pm' ? { id: 'm-pm' } : null) })
    const st = await call(h, { action: 'status' })
    assert.equal(Array.isArray(st.staleBindings), true)
    const roles = st.staleBindings.map((x) => x.role).sort()
    assert.deepEqual(roles, ['arch', 'qa'], '只报宿主明确不认识的绑定')
    assert.match(render(h, st), /悬空绑定|绑定已悬空/)
    assert.match(render(h, st), /自动重绑/)
  } finally { h.cleanup() }
})

test('D-13: profile 切换默认先要确认;confirm=true 才解绑/清等待/清熔断桶/interrupt', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.rt.profileTable = () => ({ standard: makeProfile(), review: makeProfile({ id: 'review', roles: [{ id: 'arch' }, { id: 'qa', readonly: true }] }) })
    h.rt.currentProfileId = () => 'standard'
    const setCalls = []
    h.rt.setActiveProfile = (r, id) => { setCalls.push(id) }
    const unboundCalls = []
    h.rt.roles.unbindAll = () => {
      const keys = Object.keys(h.slot.roleAgents)
      h.slot.roleAgents = {}
      unboundCalls.push(keys)
      return keys
    }
    const coord = h.api.coordinatorFor(ROOT, h.rt.resolveProfile(ROOT, undefined).profile)
    coord.markWait('pm', 'arch', '在等')
    coord.relayTs['pm\u0000arch\u0000standard@F:/fake/project'] = [Date.now()]

    const needs = await call(h, { action: 'profile', profile: 'review' })
    assert.equal(needs.status, 'profile_switch_needs_confirm')
    assert.equal(setCalls.length, 0, '未经确认不得切换')
    assert.equal(Object.keys(h.slot.roleAgents).length, 3)
    assert.equal(Object.keys(coord.waiting).length, 1)
    assert.match(render(h, needs), /切档预览/)
    assert.match(String(needs.note), /confirm=true/)

    const ok = await call(h, { action: 'profile', profile: 'review', confirm: true })
    assert.equal(ok.status, 'ok')
    assert.deepEqual(setCalls, ['review'])
    assert.deepEqual(ok.cleanup.unboundRoles.sort(), ['arch', 'pm', 'qa'])
    assert.deepEqual(ok.cleanup.releasedWaits, ['pm'])
    assert.equal(ok.cleanup.clearedCircuits, 1)
    assert.deepEqual(ok.cleanup.stoppedSessions.sort(), ['arch', 'pm', 'qa'])
    assert.equal(h.subCalls.interrupt.length, 3)
    assert.equal(Object.keys(h.slot.roleAgents).length, 0)
    assert.equal(Object.keys(coord.waiting).length, 0)
    assert.equal(Object.keys(coord.relayTs).length, 0)
    assert.match(render(h, ok), /切档清场/)
  } finally { h.cleanup() }
})

// ── WP-11 只读台账(B-28/T-06)与 B-22/B-24 收尾 ─────────────────────────────

test('B-28 只读台账:只回行数+最近 5 行摘要,不回全文、不指示 write', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    for (let i = 0; i < 8; i += 1) {
      h.slot.ledger.push({ seq: i + 1, ts: 'T', from: 'pm', to: 'arch', status: '✅ 已转发', note: '', summary: `第${i + 1}行` })
    }
    h.slot.ledgerSeq = 8
    const res = await call(h, { action: 'ledger' }, h.execFor('role-qa'))
    assert.equal(res.status, 'ok')
    assert.equal(res.readonly, true)
    assert.equal(res.documentText, undefined, '只读角色不得收到整份台账全文')
    assert.equal(res.written, false)
    assert.equal(res.preview.length, 5)
    assert.deepEqual(res.preview.map((p) => p.seq), [8, 7, 6, 5, 4])
    assert.doesNotMatch(String(res.note), /write 到/)
    assert.ok(res.nextActions.some((n) => /主会话|协调者/.test(n)))
    const text = render(h, res)
    assert.match(text, /台账预览/)
    assert.doesNotMatch(text, /documentText/)
  } finally { h.cleanup() }
})

test('B-22 archive/deactivate 主动失效技能缓存', async () => {
  const h = build()
  try {
    let n = 0
    h.rt.invalidateSkills = () => { n += 1 }
    seedTeamSlot(h)
    await call(h, { action: 'archive' })
    assert.equal(n, 1, 'archive 后技能目录缓存必须失效')
  } finally { h.cleanup() }

  const h2 = build()
  try {
    let m = 0
    h2.rt.invalidateSkills = () => { m += 1 }
    seedTeamSlot(h2)
    await call(h2, { action: 'deactivate' })
    assert.equal(m, 1, 'deactivate 后技能目录缓存必须失效')
  } finally { h2.cleanup() }
})

test('B-24: relay status 带 profilesHealth 并在渲染面点名', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.rt.profileDiagnostics = () => ({
      path: 'x', ok: false, error: 'profiles.json:Unexpected token } in JSON',
      invalid: [{ id: 'bad', field: 'relay.limit', value: '-1', reason: '必须是非负有限数字(已忽略并回落默认)' }],
      ids: ['standard'],
    })
    const st = await call(h, { action: 'status' })
    assert.match(String(st.profilesHealth.error), /Unexpected token/)
    const text = render(h, st)
    assert.match(text, /profiles\.json 解析失败/)
    assert.match(text, /relay\.limit=-1/)
  } finally { h.cleanup() }
})

test('E-05: status.health 聚合 store/profiles/team 失败,render 出健康检查', async () => {
  const board = {
    enabled: () => true,
    unavailableReason: () => '',
    summary: () => ({ enabled: true, total: 0, pending: 0, inProgress: 0, completed: 0, ready: 0, tasks: [] }),
    health: () => ({ enabled: true, lastError: 'TEAM_TASKS_UNAVAILABLE', listFailures: 2, lastErrorAt: 'T' }),
  }
  const h = build({ teamBoard: board })
  try {
    seedTeamSlot(h)
    h.rt.profileDiagnostics = () => ({ ok: false, error: 'bad json', invalid: [{}], ids: ['standard'] })
    const st = await call(h, { action: 'status' })
    assert.equal(st.health.team.error, 'TEAM_TASKS_UNAVAILABLE')
    assert.equal(st.health.profiles.ok, false)
    assert.equal(st.health.store.ok, true)
    const text = render(h, st)
    assert.match(text, /健康检查/)
    assert.match(text, /team:TEAM_TASKS_UNAVAILABLE/)
  } finally { h.cleanup() }
})

// ── WP-16 help / @ 归一 / WP-17 台账回落 ─────────────────────────────────────

test('WP-16: relay action=help 给 15 个 action 各一行示例,不解析项目状态', async () => {
  const h = build()
  try {
    // 故意不 seed 角色绑定/不建项目:help 仍必须可用
    const res = await call(h, { action: 'help' })
    assert.equal(res.status, 'help')
    assert.equal(res.examples.length, 15)
    assert.deepEqual(res.actions.sort(), [
      'ack', 'arbitrate', 'archive', 'cleanup', 'deactivate', 'engine', 'kickoff', 'ledger',
      'profile', 'providers', 'presets', 'release', 'send', 'status', 'task',
    ].sort())
    assert.match(String(res.note), /共 16 个 action/, 'action 总数 15 + help = 16')
    for (const row of res.examples) {
      assert.equal(typeof row.example, 'string')
      assert.match(row.example, /^relay action=/)
    }
    const text = render(h, res)
    assert.match(text, /relay help/)
    for (const row of res.examples) assert.ok(text.includes(`${row.action}: `), `help 缺少 ${row.action}`)
    assert.equal(h.tool.parameters.properties.action.enum.includes('help'), true)
    // M-06/D-14:task 的手动入口必须在 help 里,且 schema 带 taskId/taskStatus
    assert.ok(res.actions.includes('task'))
    const props = h.tool.parameters.properties
    assert.equal(props.taskId.type, 'string')
    assert.deepEqual(props.taskStatus.enum, ['completed', 'reopened'])
    assert.equal(h.tool.parameters.properties.action.enum.includes('task'), true)
    assert.equal(h.api.READONLY_OK_ACTIONS.includes('task'), false, 'task 是破坏性动作:只读角色不得放行')
    // WP-24/25:engine 进 action 枚举,且 engineState 有自己的 enum
    assert.equal(h.api.ACTIONS.length, 16)
    assert.ok(h.api.ACTIONS.includes('engine'))
    assert.deepEqual(props.action.enum, h.api.ACTIONS)
    assert.deepEqual(props.engineState.enum, ['on', 'off', 'halt', 'status', 'step'])
    assert.ok(h.api.READONLY_OK_ACTIONS.includes('engine'), 'engine 在只读白名单里(仅 status 由执行期再判)')
  } finally { h.cleanup() }
})

test('WP-16: to/from 接受 @ 前缀并归一;错误回执点名归一结果', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const dry = await call(h, { to: '@arch', msg: '问题', noDeliver: true }, h.exec)
    assert.equal(dry.to, 'arch', 'to=@arch 应归一成 arch')
    assert.equal(dry.from, '(主会话)')
    const asRole = await call(h, { from: '@arch', to: '@pm', msg: '回答', noDeliver: true }, h.execFor('role-arch'))
    assert.equal(asRole.from, 'arch')
    assert.equal(asRole.to, 'pm')
    const badTo = await call(h, { to: '@nobody', msg: 'x' })
    assert.equal(badTo.status, 'role_not_in_profile')
    assert.equal(badTo.role, 'nobody')
    assert.match(String(badTo.note), /已归一为 "nobody"/)
    const badFrom = await call(h, { from: '@nobody', to: 'pm', msg: 'x' }, h.execFor('role-arch'))
    assert.equal(badFrom.status, 'from_spoofed')
    assert.match(String(badFrom.note), /已按 @ 前缀归一为 "nobody"/)
  } finally { h.cleanup() }
})

test('WP-17: ledger 回落正文超 8000 字 → 默认只回摘要+写盘指令;full=true 才回全文', async () => {
  const h = build()
  try {
    for (let i = 1; i <= 200; i += 1) {
      h.store.pushLedger(h.slot, {
        ts: '2026-12-02 10:00:00', from: i % 2 ? 'pm' : 'be', to: i % 2 ? 'be' : 'pm',
        status: '✅ 已转发', note: 'relay action=send', summary: `第 ${i} 行:${'契约/实现/测试往返结论'.repeat(4)}`,
      })
    }
    h.rt.writeWorkspace = async () => ({ ok: false, code: 'EPERM', reason: 'denied' })
    const res = await call(h, { action: 'ledger' })
    assert.equal(res.documentText, undefined, '超阈值默认不贴全文')
    assert.equal(res.documentTextOmitted, true)
    assert.ok(res.documentChars > 8000)
    assert.ok(Array.isArray(res.preview) && res.preview.length === 5, '省全文时至少回最近 5 行摘要')
    assert.match(String(res.note), /full=true/)
    assert.match(render(h, res), /全文已省略/)
    const full = await call(h, { action: 'ledger', full: true })
    assert.equal(full.documentTextOmitted, undefined)
    assert.ok(String(full.documentText).length > 8000)
    assert.equal(full.documentChars, res.documentChars)
  } finally { h.cleanup() }
})

// ── WP-14 / D-10:显式 ack ──────────────────────────────────────────────────

/** 转义正则里的字面量(msgId 含 `-`,不转义也安全;统一处理避免踩坑)。 */
function reEsc(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

test('D-10 send expectsAck=true:生成 msgId、正文附确认指引、槽里记 pendingAcks(只存摘要)', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const res = await call(h, { to: 'arch', msg: '请确认问题正文', expectsAck: true }, h.execFor('role-pm'))
    assert.equal(res.status, 'ok')
    assert.equal(res.expectsAck, true)
    assert.match(String(res.msgId), /^m-[0-9a-z]+-[0-9a-z]{4}$/)

    // 投递正文 = 原有转发包装 + 原正文 + 一行指引;正文主体不得被改写
    const sent = h.subCalls.sendMessage.at(-1)
    const delivered = sent.content[0].text
    const guide = `【确认】收到后请调用 relay action=ack msgId=${res.msgId}(读完/处理完可 action=ack state=done)`
    assert.ok(delivered.includes('请确认问题正文'), `正文主体必须原样保留:${delivered}`)
    assert.ok(delivered.trimEnd().endsWith(guide), `指引必须在正文末尾:${delivered}`)
    assert.ok(delivered.indexOf('请确认问题正文') < delivered.indexOf('【确认】'), '先正文后指引')

    // pendingAcks 形状:跟台账一样只存摘要,不存全文
    const rec = h.slot.pendingAcks[res.msgId]
    assert.ok(rec, '槽里必须有 pendingAcks[msgId]')
    assert.equal(rec.from, 'pm')
    assert.equal(rec.to, 'arch')
    assert.equal(rec.expectsAck, true)
    assert.equal(rec.state, 'sent')
    assert.equal(rec.ackedAt, '')
    assert.equal(rec.doneAt, '')
    assert.equal(rec.delivery.ok, true)
    assert.match(String(rec.delivery.via), /subagent/)
    assert.equal(rec.summary, '请确认问题正文')
    assert.equal(typeof rec.sentAt, 'string')
    assert.ok(rec.sentAt.length >= 10)
    // 台账摘要仍是原文(指引行不算正文)
    assert.equal(h.slot.ledger.at(-1).summary, '请确认问题正文')
    // 随现有 persist 落盘
    assert.ok(h.saveCalls.count > 0, 'send expectsAck 必须落盘')

    const out = render(h, res)
    assert.match(out, new RegExp(`msgId=${reEsc(res.msgId)}`))
    assert.match(out, /确认回执/)
  } finally { h.cleanup() }
})

test('D-10 目标 ack:状态 acked、台账 ✅ 已确认、status 显示计数与行(只读 status 不改状态)', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const sent = await call(h, { to: 'arch', msg: '请确认 A', expectsAck: true }, h.execFor('role-pm'))
    assert.equal(sent.status, 'ok')
    const ledgerBefore = h.slot.ledger.length
    const acked = await call(h, { action: 'ack', msgId: sent.msgId }, h.execFor('role-arch'))
    assert.equal(acked.status, 'ok')
    assert.equal(acked.msgId, sent.msgId)
    assert.equal(acked.state, 'acked')
    assert.equal(acked.from, 'arch')
    assert.equal(acked.to, 'pm')
    assert.notEqual(acked.delegated, true, '目标本人确认不得标 delegated')
    assert.equal(acked.persisted, true)

    const rec = h.slot.pendingAcks[sent.msgId]
    assert.equal(rec.state, 'acked')
    assert.ok(rec.ackedAt)
    assert.equal(rec.doneAt, '')
    assert.equal(h.slot.ledger.length, ledgerBefore + 1)
    const row = h.slot.ledger.at(-1)
    assert.equal(row.status, '✅ 已确认')
    assert.equal(row.from, 'arch')
    assert.equal(row.to, 'pm')
    assert.equal(row.summary, '请确认 A')
    assert.match(String(row.note), new RegExp(`msgId=${reEsc(sent.msgId)}`))

    const before = h.saveCalls.count
    const st = await call(h, { action: 'status' }, h.execFor('role-pm'))
    assert.equal(st.pendingAcks.sent, 0)
    assert.equal(st.pendingAcks.acked, 1)
    assert.equal(st.pendingAcks.done, 0)
    assert.equal(st.pendingAcks.total, 1)
    assert.ok(st.pendingAcks.rows.some((r) => r.msgId === sent.msgId && r.state === 'acked'))
    assert.equal(h.saveCalls.count, before, 'status 只读:不得落盘')
    const text = render(h, st)
    assert.match(text, /确认回执/)
    assert.match(text, /已确认/)
    assert.match(text, new RegExp(reEsc(sent.msgId)))
    assert.match(text, /@pm→@arch/)
  } finally { h.cleanup() }
})

test('D-10 越权 ack → ack_denied(非目标、非协调者、非主会话)', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const sent = await call(h, { to: 'arch', msg: '询问 A', expectsAck: true }, h.execFor('role-pm'))
    const denied = await call(h, { action: 'ack', msgId: sent.msgId }, h.execFor('role-be'))
    assert.equal(denied.status, 'ack_denied')
    assert.equal(denied.callerRole, 'be')
    assert.equal(denied.target, 'arch')
    assert.match(String(denied.note), /只有消息目标 @arch 能确认/)
    assert.match(render(h, denied), /ack_denied/)
    // 被拒不得改状态/写台账
    assert.equal(h.slot.pendingAcks[sent.msgId].state, 'sent')
    assert.equal(h.slot.ledger.at(-1).status, '✅ 已转发')
  } finally { h.cleanup() }
})

test('D-10 未知/缺失 msgId → ack_unknown,不崩、不改台账', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const ledgerBefore = h.slot.ledger.length
    const unknown = await call(h, { action: 'ack', msgId: 'm-nope-0000' }, h.execFor('role-arch'))
    assert.equal(unknown.status, 'ack_unknown')
    assert.match(String(unknown.note), /没有 msgId=m-nope-0000/)
    const missing = await call(h, { action: 'ack' }, h.execFor('role-arch'))
    assert.equal(missing.status, 'ack_unknown')
    assert.match(String(missing.note), /需要 msgId/)
    const badState = await call(h, { action: 'ack', msgId: 'm-x-0000', state: 'read' }, h.execFor('role-arch'))
    assert.equal(badState.status, 'ack_unknown', '未知 id 先判存在性(bad state 不掩盖 unknown)')
    assert.equal(h.slot.ledger.length, ledgerBefore, '失败回执不得写台账')
  } finally { h.cleanup() }
})

test('D-10 幂等:重复 ack 回 already:true;done 不可回退;done 后再 ack 仍幂等', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    const sent = await call(h, { to: 'arch', msg: '确认幂等', expectsAck: true }, h.execFor('role-pm'))
    const first = await call(h, { action: 'ack', msgId: sent.msgId }, h.execFor('role-arch'))
    assert.equal(first.state, 'acked')
    const ledgerAfterFirst = h.slot.ledger.length
    const ackedAt = h.slot.pendingAcks[sent.msgId].ackedAt
    const second = await call(h, { action: 'ack', msgId: sent.msgId }, h.execFor('role-arch'))
    assert.equal(second.status, 'ok')
    assert.equal(second.already, true)
    assert.equal(second.state, 'acked')
    assert.equal(h.slot.ledger.length, ledgerAfterFirst, '重复 ack 不得重复写台账')
    assert.equal(h.slot.pendingAcks[sent.msgId].ackedAt, ackedAt, '重复 ack 不得改时间')

    // ack → done 升级
    const done = await call(h, { action: 'ack', msgId: sent.msgId, state: 'done' }, h.execFor('role-arch'))
    assert.equal(done.status, 'ok')
    assert.equal(done.state, 'done')
    assert.notEqual(done.already, true)
    assert.equal(h.slot.pendingAcks[sent.msgId].ackedAt, ackedAt, 'done 升级保留首次 ack 时间')
    assert.ok(h.slot.pendingAcks[sent.msgId].doneAt)
    assert.equal(h.slot.ledger.at(-1).status, '✅ 已处理')
    const ledgerAfterDone = h.slot.ledger.length

    // done 后再 ack(或不改)是幂等,不降级
    const late = await call(h, { action: 'ack', msgId: sent.msgId }, h.execFor('role-arch'))
    assert.equal(late.status, 'ok')
    assert.equal(late.already, true)
    assert.equal(late.state, 'done')
    assert.equal(h.slot.pendingAcks[sent.msgId].state, 'done')
    assert.equal(h.slot.ledger.length, ledgerAfterDone)
    assert.equal(h.slot.pendingAcks[sent.msgId].doneAt, done.doneAt)
  } finally { h.cleanup() }
})

test('D-10 协调者/主会话可代 ack,回执点 delegated=true', async () => {
  // ① 主会话发给目标 → 协调者代确认
  const h = build()
  try {
    seedTeamSlot(h)
    const sent = await call(h, { to: 'arch', msg: '主会话问 arch', expectsAck: true })
    assert.equal(sent.from, '(主会话)')
    const byCoord = await call(h, { action: 'ack', msgId: sent.msgId }, h.execFor('role-pm'))
    assert.equal(byCoord.status, 'ok')
    assert.equal(byCoord.delegated, true)
    assert.equal(byCoord.from, 'pm')
    assert.equal(byCoord.to, '(主会话)')
    assert.match(String(byCoord.delegatedNote), /delegated=true/)
    assert.equal(h.slot.ledger.at(-1).from, 'pm', '台账 from = 实际 ack 人')
    assert.equal(h.slot.ledger.at(-1).to, '(主会话)', '台账 to = 原 from')
  } finally { h.cleanup() }

  // ② 角色发给目标 → 主会话代确认(actor 记 (主会话))
  const h2 = build()
  try {
    seedTeamSlot(h2)
    const sent = await call(h2, { to: 'arch', msg: 'pm 问 arch', expectsAck: true }, h2.execFor('role-pm'))
    const byMain = await call(h2, { action: 'ack', msgId: sent.msgId, state: 'done' })
    assert.equal(byMain.status, 'ok')
    assert.equal(byMain.delegated, true)
    assert.equal(byMain.from, '(主会话)')
    assert.equal(byMain.to, 'pm')
    assert.equal(byMain.state, 'done')
    assert.equal(h2.slot.ledger.at(-1).from, '(主会话)')
  } finally { h2.cleanup() }
})

test('D-10 投递失败仍可追溯:pendingAcks 记 delivery_failed,status 计数可见', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.subModes.send = 'throw'
    const res = await call(h, { to: 'arch', msg: '失败也要留下痕迹', expectsAck: true }, h.execFor('role-pm'))
    assert.equal(res.status, 'delivery_failed')
    assert.ok(res.msgId, '投递失败也必须回 msgId 供追溯')
    assert.equal(res.expectsAck, true)
    const rec = h.slot.pendingAcks[res.msgId]
    assert.ok(rec)
    assert.equal(rec.state, 'delivery_failed')
    assert.equal(rec.delivery.ok, false)
    assert.equal(rec.summary, '失败也要留下痕迹')
    const st = await call(h, { action: 'status' }, h.execFor('role-pm'))
    assert.equal(st.pendingAcks.failed, 1)
    assert.equal(st.pendingAcks.sent, 0)
    const text = render(h, st)
    assert.match(text, /投递失败/)
    // 失败不假装已送达:回执渲染点名
    assert.match(render(h, res), /投递失败/)
  } finally { h.cleanup() }
})

test('D-10 只读角色可以 ack(ack 在白名单,只写插件私有状态)', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    assert.ok(h.api.READONLY_OK_ACTIONS.includes('ack'), 'ack 必须在只读 action 白名单')
    // pm → qa(qa 是只读角色,也是本条消息的目标)
    const sent = await call(h, { to: 'qa', msg: '请 QA 确认', expectsAck: true }, h.execFor('role-pm'))
    const acked = await call(h, { action: 'ack', msgId: sent.msgId }, h.execFor('role-qa'))
    assert.equal(acked.status, 'ok')
    assert.equal(acked.state, 'acked')
    assert.equal(h.slot.pendingAcks[sent.msgId].state, 'acked')
  } finally { h.cleanup() }
})

test('D-10 旧槽无 pendingAcks:status 正常给零计数,send 时才创建', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    assert.equal(h.slot.pendingAcks, undefined, '夹具故意是旧槽形状')
    const st = await call(h, { action: 'status' }, h.execFor('role-pm'))
    assert.equal(st.pendingAcks.total, 0)
    assert.equal(st.pendingAcks.dropped, 0)
    assert.equal(h.slot.pendingAcks, undefined, 'status 只读:不得顺手创建 pendingAcks')
    const sent = await call(h, { to: 'arch', msg: '旧槽也能 ack', expectsAck: true }, h.execFor('role-pm'))
    assert.equal(sent.status, 'ok')
    assert.ok(h.slot.pendingAcks[sent.msgId])
  } finally { h.cleanup() }
})

test('D-10 pendingAcks 上限 200:新增淘汰最旧,回执/status 显示 pendingAcksDropped', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.slot.pendingAcks = {}
    for (let i = 0; i < 200; i += 1) {
      h.slot.pendingAcks[`m-old-${String(i).padStart(4, '0')}`] = {
        from: 'pm', to: 'arch', expectsAck: true, state: 'done',
        sentAt: `2026-01-${String(1 + (i % 28)).padStart(2, '0')} 00:00:00`,
        ackedAt: '', doneAt: '', delivery: { ok: true, via: 'x' }, summary: 'old',
      }
    }
    const res = await call(h, { to: 'arch', msg: '第 201 条待确认', expectsAck: true }, h.execFor('role-pm'))
    assert.equal(res.status, 'ok')
    assert.equal(Object.keys(h.slot.pendingAcks).length, 200)
    assert.ok(h.slot.pendingAcks[res.msgId])
    assert.equal(h.slot.pendingAcksDropped, 1)
    assert.equal(res.pendingAcksDropped, 1)
    const st = await call(h, { action: 'status' }, h.execFor('role-pm'))
    assert.equal(st.pendingAcks.dropped, 1)
    assert.match(render(h, st), /淘汰/)
  } finally { h.cleanup() }
})

// ── M-06 / D-14:relay action=task(手动任务状态回写)────────────────────────────

/** 任务板桩:list + changeStatus(host updateTask 的薄封装在 team.js 里)。 */
function makeTaskBoard(tasks, opts = {}) {
  const calls = { list: 0, changeStatus: [] }
  const health = { listFailures: 0, lastError: '' }
  const board = {
    enabled: () => opts.enabled !== false,
    unavailableReason: () => opts.reason || 'stub: Team 未启用',
    summary: () => ({ enabled: opts.enabled !== false, total: tasks.length, pending: 0, inProgress: 0, completed: 0, ready: 0, tasks: [] }),
    list() {
      calls.list += 1
      if (opts.listFails) { health.listFailures += 1; health.lastError = String(opts.listFails); return [] }
      return tasks
    },
    health: () => ({ enabled: opts.enabled !== false, listFailures: health.listFailures, lastError: health.lastError }),
    projectOf: () => '',
    async changeStatus(rootAgent, task, next) {
      calls.changeStatus.push({ rootAgentId: String((rootAgent && rootAgent.id) || ''), taskId: String((task && task.id) || ''), next, revision: Number(task && task.revision) })
      if (opts.updateThrows) throw new Error(opts.updateThrows)
      if (opts.updateResult) return opts.updateResult
      return { ok: true, task: Object.assign({}, task, { status: next === 'completed' ? 'completed' : 'in_progress' }) }
    },
  }
  return { board, calls, health }
}

function taskRow(over = {}) {
  return Object.assign({
    id: 'task-1', revision: 3, subject: '后端任务', status: 'in_progress', ownerName: 'be',
    ready: false, blockedBy: [], writeScopes: [], writeScopeWarnings: [],
  }, over)
}

test('D-14 action=task 权限:只有协调者/主会话可改任务状态,被拒连列表都不读', async () => {
  const tb = makeTaskBoard([taskRow()])
  const h = build({ teamBoard: tb.board })
  try {
    seedTeamSlot(h)
    const denied = await call(h, { action: 'task', taskId: 'task-1' }, h.execFor('role-arch'))
    assert.equal(denied.status, 'destructive_denied')
    assert.equal(denied.action, 'task')
    assert.equal(denied.callerRole, 'arch')
    assert.equal(tb.calls.list, 0, '被拒不得触碰任务板')
    assert.match(render(h, denied), /destructive_denied/)
    // 协调者放行
    const byCoord = await call(h, { action: 'task', taskId: 'task-1' }, h.execFor('role-pm'))
    assert.equal(byCoord.status, 'ok')
    assert.equal(tb.calls.changeStatus.length, 1)
  } finally { h.cleanup() }
})

test('D-14 action=task completed:in_progress → complete;已 completed 幂等;不写台账', async () => {
  const tb = makeTaskBoard([taskRow()])
  const h = build({ teamBoard: tb.board })
  try {
    seedTeamSlot(h)
    const ledgerBefore = h.slot.ledger.length
    const res = await call(h, { action: 'task', taskId: 'task-1', note: '验收通过' }, h.exec)
    assert.equal(res.status, 'ok')
    assert.equal(res.action, 'task')
    assert.equal(res.taskId, 'task-1')
    assert.equal(res.taskStatus, 'completed')
    assert.equal(res.changed, true)
    assert.equal(res.previousStatus, 'in_progress')
    assert.match(String(res.note), /备注:验收通过/, 'note 只是回执备注')
    assert.equal(tb.calls.changeStatus.length, 1)
    assert.equal(tb.calls.changeStatus[0].next, 'completed')
    assert.equal(tb.calls.changeStatus[0].revision, 3, 'expectedRevision 取任务 revision')
    assert.equal(h.slot.ledger.length, ledgerBefore, '任务回写不写台账')
    const text = render(h, res)
    assert.match(text, /task:task-1/)
    assert.match(text, /已完成/)
  } finally { h.cleanup() }

  // 已经是 completed → 幂等 ok,不再调任务板
  const tb2 = makeTaskBoard([taskRow({ status: 'completed' })])
  const h2 = build({ teamBoard: tb2.board })
  try {
    const again = await call(h2, { action: 'task', taskId: 'task-1' }, h2.exec)
    assert.equal(again.status, 'ok')
    assert.equal(again.changed, false)
    assert.equal(again.already, true)
    assert.equal(tb2.calls.changeStatus.length, 0, '幂等不得重复改状态')
    assert.match(render(h2, again), /幂等/)
  } finally { h2.cleanup() }
})

test('D-14 action=task completed:pending → task_not_in_progress(不替 owner claim)', async () => {
  const tb = makeTaskBoard([taskRow({ status: 'pending' })])
  const h = build({ teamBoard: tb.board })
  try {
    const res = await call(h, { action: 'task', taskId: 'task-1' }, h.exec)
    assert.equal(res.status, 'task_not_in_progress')
    assert.equal(res.taskId, 'task-1')
    assert.equal(res.previousStatus, 'pending')
    assert.equal(tb.calls.changeStatus.length, 0)
    assert.match(String(res.note), /claim|in_progress/)
    assert.ok(Array.isArray(res.nextActions) && res.nextActions.length > 0)
    assert.match(render(h, res), /task_not_in_progress/)
  } finally { h.cleanup() }
})

test('D-14 action=task reopened:completed → reopen;其它 → task_not_completed', async () => {
  const tb = makeTaskBoard([taskRow({ status: 'completed' })])
  const h = build({ teamBoard: tb.board })
  try {
    const res = await call(h, { action: 'task', taskId: 'task-1', taskStatus: 'reopened' }, h.exec)
    assert.equal(res.status, 'ok')
    assert.equal(res.taskStatus, 'reopened')
    assert.equal(res.changed, true)
    assert.equal(tb.calls.changeStatus[0].next, 'reopened')
    assert.match(render(h, res), /已重开/)
  } finally { h.cleanup() }

  const tb2 = makeTaskBoard([taskRow({ status: 'in_progress' })])
  const h2 = build({ teamBoard: tb2.board })
  try {
    const bad = await call(h2, { action: 'task', taskId: 'task-1', taskStatus: 'reopened' }, h2.exec)
    assert.equal(bad.status, 'task_not_completed')
    assert.equal(bad.previousStatus, 'in_progress')
    assert.equal(tb2.calls.changeStatus.length, 0)
  } finally { h2.cleanup() }
})

test('D-14 action=task 查不到/不可用/参数错/任务板报错:状态名都明确', async () => {
  // 不存在
  const tb = makeTaskBoard([taskRow()])
  const h = build({ teamBoard: tb.board })
  try {
    const missing = await call(h, { action: 'task', taskId: 'task-nope' }, h.exec)
    assert.equal(missing.status, 'task_not_found')
    assert.equal(missing.taskId, 'task-nope')
    assert.equal(tb.calls.changeStatus.length, 0)
    // 没传 taskId
    const noId = await call(h, { action: 'task' }, h.exec)
    assert.equal(noId.status, 'task_not_found')
    assert.match(String(noId.note), /taskId/)
    // taskStatus 非法
    const badStatus = await call(h, { action: 'task', taskId: 'task-1', taskStatus: 'done' }, h.exec)
    assert.equal(badStatus.status, 'task_bad_status')
    assert.deepEqual(badStatus.available, ['completed', 'reopened'])
    assert.equal(tb.calls.changeStatus.length, 0)
    // 已删除任务按不存在处理
    const tbDel = makeTaskBoard([taskRow({ status: 'deleted' })])
    const hDel = build({ teamBoard: tbDel.board })
    try {
      const del = await call(hDel, { action: 'task', taskId: 'task-1' }, hDel.exec)
      assert.equal(del.status, 'task_not_found')
      assert.equal(tbDel.calls.changeStatus.length, 0)
    } finally { hDel.cleanup() }
  } finally { h.cleanup() }

  // Team 未启用 → task_unavailable
  const hOff = build()
  try {
    const off = await call(hOff, { action: 'task', taskId: 'task-1' }, hOff.exec)
    assert.equal(off.status, 'task_unavailable')
    assert.match(String(off.note), /任务板/)
  } finally { hOff.cleanup() }

  // 列表失败 → task_unavailable(不拿空列表冒充"没有任务")
  const tbBad = makeTaskBoard([], { listFails: 'TEAM_TASKS_UNAVAILABLE' })
  const hBad = build({ teamBoard: tbBad.board })
  try {
    const bad = await call(hBad, { action: 'task', taskId: 'task-1' }, hBad.exec)
    assert.equal(bad.status, 'task_unavailable')
    assert.match(String(bad.error || bad.note), /TEAM_TASKS_UNAVAILABLE/)
  } finally { hBad.cleanup() }
})

test('D-14 action=task 任务板改状态失败(返回失败/抛错)→ task_error,绝不冒异常', async () => {
  const tb = makeTaskBoard([taskRow()], { updateResult: { ok: false, reason: 'TEAM_TASK_UNAUTHORIZED' } })
  const h = build({ teamBoard: tb.board })
  try {
    const res = await call(h, { action: 'task', taskId: 'task-1' }, h.exec)
    assert.equal(res.status, 'task_error')
    assert.match(String(res.error), /TEAM_TASK_UNAUTHORIZED/)
    assert.equal(h.slot.ledger.length, 0, '失败不写台账')
  } finally { h.cleanup() }

  const tb2 = makeTaskBoard([taskRow()], { updateThrows: 'TEAM_TASK_REVISION_CONFLICT' })
  const h2 = build({ teamBoard: tb2.board })
  try {
    const thrown = await call(h2, { action: 'task', taskId: 'task-1' }, h2.exec)
    assert.equal(thrown.status, 'task_error')
    assert.match(String(thrown.error), /TEAM_TASK_REVISION_CONFLICT/)
  } finally { h2.cleanup() }
})

// ── D-15:ack TTL(30 分钟 overdue,只提醒)────────────────────────────────────

/** 生成 `NOW - ms` 的本地时间戳(与 makeTS / sentAt 同一口径)。 */
function tsAgo(ms) {
  const d = new Date(Date.now() - ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function seedAcks(slot, rows) {
  slot.pendingAcks = {}
  for (const [id, over] of Object.entries(rows)) {
    slot.pendingAcks[id] = Object.assign({
      from: 'pm', to: 'arch', expectsAck: true, state: 'sent', sentAt: tsAgo(60 * 1000),
      ackedAt: '', doneAt: '', delivery: { ok: true, via: 'subagent-direct' }, summary: '消息摘要',
    }, over)
  }
}

test('D-15 ack TTL:sent 超 30 分钟标 overdue(只提醒,不改状态/不重发/不落盘)', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    seedAcks(h.slot, {
      'm-old-0001': { sentAt: tsAgo(31 * 60 * 1000) },
      'm-new-0002': { sentAt: tsAgo(60 * 1000) },
      'm-acked-0003': { state: 'acked', sentAt: tsAgo(120 * 60 * 1000), ackedAt: tsAgo(100 * 60 * 1000) },
      'm-done-0004': { state: 'done', sentAt: tsAgo(180 * 60 * 1000), ackedAt: tsAgo(170 * 60 * 1000), doneAt: tsAgo(160 * 60 * 1000) },
    })
    const before = h.saveCalls.count
    const st = await call(h, { action: 'status' }, h.execFor('role-pm'))
    assert.equal(st.pendingAcks.sent, 2)
    assert.equal(st.pendingAcks.overdue, 1)
    assert.equal(st.pendingAcks.ttlMs, 30 * 60 * 1000)
    const rowOf = (id) => st.pendingAcks.rows.find((r) => r.msgId === id)
    assert.equal(rowOf('m-old-0001').overdue, true)
    assert.equal(rowOf('m-new-0002').overdue, false)
    assert.equal(rowOf('m-acked-0003').overdue, false)
    assert.equal(rowOf('m-done-0004').overdue, false)
    assert.equal(h.slot.pendingAcks['m-old-0001'].state, 'sent', 'TTL 只提醒:不得自动改状态')
    assert.equal(h.saveCalls.count, before, 'status 只读:不得落盘')
    assert.ok(st.nextActions.some((x) => /超过 30 分钟/.test(x)), `brief nextActions 要有提醒:${st.nextActions.join(' | ')}`)
    const text = render(h, st)
    assert.match(text, /待确认 2 条,其中 1 条已超过 30 分钟未确认\(仅提醒,不自动改状态\/不重发\)/)
    assert.match(text, /⚠️ overdue/)
    // verbose 面板每条也带 overdue 标记
    const full = await call(h, { action: 'status', verbose: true }, h.execFor('role-pm'))
    const fullText = render(h, full)
    assert.match(fullText, /待确认 2 条,其中 1 条已超过 30 分钟未确认\(仅提醒,不自动改状态\/不重发\)/)
    assert.match(fullText, /m-old-0001[^\n]*⚠️ overdue/)
  } finally { h.cleanup() }
})

test('D-15 ack TTL 无 overdue 时不啰嗦;profile.relay.ackTtlMs 可覆盖(Number(...)||默认)', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    seedAcks(h.slot, { 'm-new-0002': { sentAt: tsAgo(60 * 1000) } })
    const st = await call(h, { action: 'status' }, h.execFor('role-pm'))
    assert.equal(st.pendingAcks.overdue, 0)
    const text = render(h, st)
    assert.equal(/已超过 30 分钟未确认/.test(text), false, '没有 overdue 不出现 TTL 行')
    assert.equal(/⚠️ overdue/.test(text), false)
    assert.equal(st.nextActions.some((x) => /超过 30 分钟/.test(x)), false)
  } finally { h.cleanup() }

  // 档案覆盖:1 分钟 TTL → 5 分钟前的 sent 就 overdue(默认 30 分钟不会)
  const profile = makeProfile({
    relay: { limit: 5, windowMs: 600000, autoDeliver: true, waitTimeoutMs: 900000, replyClosesWait: true, ackTtlMs: 60 * 1000 },
  })
  const h2 = build({ profile })
  try {
    seedTeamSlot(h2)
    seedAcks(h2.slot, { 'm-old-0001': { sentAt: tsAgo(5 * 60 * 1000) } })
    const st = await call(h2, { action: 'status' }, h2.execFor('role-pm'))
    assert.equal(st.pendingAcks.ttlMs, 60 * 1000, 'profile.relay.ackTtlMs 生效')
    assert.equal(st.pendingAcks.overdue, 1)
    assert.match(render(h2, st), /其中 1 条已超过 1 分钟未确认/)
  } finally { h2.cleanup() }
})

// ── WP-24 / D-25:relay action=engine 控制面 + engineTick 事件驱动 ─────────────

test('WP-24 engine status/on:未 opt-in → engine_not_opted_in(不写文件/不落盘);status 只读', async () => {
  const h = build() // .active 没有 engine=on
  try {
    const before = h.saveCalls.count
    const on = await call(h, { action: 'engine', engineState: 'on' })
    assert.equal(on.status, 'engine_not_opted_in')
    assert.equal(on.optIn.ok, false)
    assert.match(String(on.note), /engine=on/)
    assert.match(String(on.note), /档案/)
    assert.match(String(on.note), /不会自动写/)
    assert.equal(h.slot.engine, undefined, '未 opt-in 不得把槽改成 running')
    assert.equal(h.saveCalls.count, before, '未 opt-in 不落盘')

    // status:只读 —— 任何人可看,不改状态、不落盘
    const st = await call(h, { action: 'engine', engineState: 'status' })
    assert.equal(st.status, 'ok')
    assert.equal(st.engine.state, 'off')
    assert.equal(st.engine.enabled, false)
    assert.equal(st.engine.optIn.reason, 'active_engine_off')
    assert.equal(h.slot.engine, undefined, 'status 不得顺手创建/修改槽内 engine')
    assert.equal(h.saveCalls.count, before, 'status 只读不落盘')
    assert.match(render(h, st), /opt-in=✗/)
  } finally { h.cleanup() }
})

test('WP-24 engine on:校验双开关后 state=running、重置计数、save,且本次不自动 step', async () => {
  const spawned = []
  const h = build({ active: { engine: 'on' }, phase: 'pm', spawn: async (arg) => { spawned.push(arg); return { status: 'spawned' } } })
  try {
    h.slot.engine = {
      state: 'halted', enabledAt: '2026-01-01 00:00:00', updatedAt: '2026-01-01 00:00:00',
      lastStepAt: '2026-01-01 00:00:00', lastAction: 'engine:halt', lastError: 'spawn_denied',
      pausedReason: 'deferred', pausedRoles: ['be'], pendingRequirement: { state: 'pending' },
      rounds: 9, actions: 9, spawns: 9, failures: 2,
    }
    const before = h.saveCalls.count
    const res = await call(h, { action: 'engine', engineState: 'on' })
    assert.equal(res.status, 'ok')
    assert.equal(res.engine.state, 'running')
    assert.equal(res.engine.enabled, true)
    assert.ok(res.engine.enabledAt !== '')
    for (const k of ['rounds', 'actions', 'spawns', 'failures']) assert.equal(res.engine[k], 0, `on 必须重置 ${k}`)
    assert.deepEqual(res.engine.pausedRoles, [])
    assert.equal(res.engine.pendingRequirement, null)
    assert.equal(h.slot.engine.lastAction, 'engine:on')
    assert.equal(h.slot.engine.lastStepAt, '')
    assert.ok(h.saveCalls.count > before, 'on 必须落盘')
    assert.equal(spawned.length, 0, 'on 本身不自动 step')
    assert.match(render(h, res), /relay engine on/)
    assert.match(render(h, res), /state=running/)
  } finally { h.cleanup() }
})

test('0.4.1 engine on:autoFlow 已开启时无需 .active engine=on,且解除 halted', async () => {
  const h = build({ active: {}, phase: 'pm' })
  try {
    h.slot.autoFlow = {
      enabled: true, goal: '继续', goalDigest: 'd', startedAt: '2026-01-01 00:00:00',
      halted: true, lastTickAt: '', lastError: 'engine:halt',
    }
    const res = await call(h, { action: 'engine', engineState: 'on' })
    assert.equal(res.status, 'ok')
    assert.equal(res.autoFlowResumed, true)
    assert.equal(res.autoFlowWasHalted, true)
    assert.equal(res.autoFlow.halted, false, 'on 必须清 autoFlow.halted')
    assert.equal(res.autoFlow.enabled, true, 'on 不关闭 autoFlow')
    assert.equal(res.engine.state, 'running')
    assert.equal(h.slot.autoFlow.halted, false)
  } finally { h.cleanup() }
})

test('0.4.1 engine step:phase=done 自动关闭 autoFlow', async () => {
  const h = build({ active: { engine: 'on' }, phase: 'done', spawn: async () => ({ status: 'spawned' }) })
  try {
    h.slot.autoFlow = {
      enabled: true, goal: '收口', goalDigest: 'd', startedAt: '2026-01-01 00:00:00',
      halted: false, lastTickAt: '', lastError: '',
    }
    h.slot.engine = { state: 'running', enabledAt: '', updatedAt: '', lastStepAt: '', lastAction: '', lastError: '', pausedReason: '', pausedRoles: [], pendingRequirement: null, rounds: 0, actions: 0, spawns: 0, failures: 0 }
    const res = await call(h, { action: 'engine', engineState: 'step' })
    assert.equal(res.status, 'ok')
    assert.equal(res.autoFlowFinished, true)
    assert.equal(res.autoFlow.enabled, false, 'done 后 autoFlow 关闭')
    assert.equal(h.slot.autoFlow.enabled, false)
  } finally { h.cleanup() }
})

test('WP-24 engine 状态机:step 派活并保存;off/halted 后 step 被拒且不再派活', async () => {
  const spawned = []
  const h = build({ active: { engine: 'on' }, phase: 'pm', spawn: async (arg) => { spawned.push(arg); return { status: 'spawned', agentId: `a-${arg.role}` } } })
  try {
    assert.equal((await call(h, { action: 'engine', engineState: 'on' })).status, 'ok')
    const step = await call(h, { action: 'engine', engineState: 'step' })
    assert.equal(step.status, 'ok')
    assert.equal(step.phase, 'pm')
    assert.deepEqual(step.actions, [{ role: 'arch', status: 'spawned' }])
    assert.equal(step.engine.spawns, 1)
    assert.equal(step.engine.rounds, 1)
    assert.equal(step.engine.state, 'running')
    assert.equal(step.paused, false)
    assert.equal(spawned.length, 1)
    // 引擎 -> 适配器是扁平 {role,prompt,exec};适配器再映射成 spawnRole 的 {a,exec,root,role}
    assert.deepEqual(Object.keys(spawned[0]).sort(), ['a', 'exec', 'role', 'root'])
    assert.equal(spawned[0].role, 'arch')
    assert.equal(spawned[0].a.role, 'arch')
    assert.match(String(spawned[0].a.prompt), /【自动流程引擎】阶段 pm/)
    assert.equal(Object.prototype.hasOwnProperty.call(spawned[0].a, 'bypass'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(spawned[0].a, 'selfCertified'), false)
    assert.match(render(h, step), /本次动作:@arch=spawned/)

    const off = await call(h, { action: 'engine', engineState: 'off' })
    assert.equal(off.engine.state, 'off')
    const stepOff = await call(h, { action: 'engine', engineState: 'step' })
    assert.equal(stepOff.status, 'engine_off')
    assert.equal(stepOff.engine.state, 'off')

    const halt = await call(h, { action: 'engine', engineState: 'halt' })
    assert.equal(halt.engine.state, 'halted')
    const stepHalt = await call(h, { action: 'engine', engineState: 'step' })
    assert.equal(stepHalt.status, 'engine_halted')
    assert.equal(spawned.length, 1, 'off/halted 后不再派活')
    assert.match(render(h, stepHalt), /已急停/)
  } finally { h.cleanup() }
})

test('WP-24 engine step:paused_on_requirement_gate 允许重试一次(门已 approve 则恢复 running)', async () => {
  const h = build({ active: { engine: 'on' }, phase: 'be' })
  try {
    h.slot.engine = {
      state: 'paused_on_requirement_gate', pausedReason: 'deferred', pausedRoles: ['qa'],
      pendingRequirement: { state: 'pending' }, updatedAt: '2026-01-01 00:00:00',
    }
    const res = await call(h, { action: 'engine', engineState: 'step' })
    assert.equal(res.status, 'ok')
    assert.equal(res.engine.state, 'running')
    assert.equal(res.engine.pausedReason, '')
    assert.deepEqual(res.engine.pausedRoles, [])
    assert.equal(res.paused, false)
    assert.equal(res.actions.length, 1)
  } finally { h.cleanup() }
})

test('WP-24 engine step:D-7 deferred → paused_on_requirement_gate,立即停,回执可见且不 approve/bypass', async () => {
  const calls = []
  // phase=arch → 建议 be/fe;这里用含 be/fe 的档案验证"遇到门立即停,不派第二个"
  const profile = makeProfile({
    roles: [
      { id: 'pm', label: '① 项目经理', readonly: false, persona: 'pm' },
      { id: 'arch', label: '② 架构师', readonly: false, persona: 'arch' },
      { id: 'be', label: '③ 后端', readonly: false, persona: 'be' },
      { id: 'fe', label: '③ 前端', readonly: false, persona: 'fe' },
      { id: 'qa', label: '④ 质检员', readonly: true, persona: 'qa' },
    ],
  })
  const h = build({
    profile,
    active: { engine: 'on' },
    phase: 'arch',
    spawn: async (arg) => {
      calls.push(arg)
      return { status: 'deferred', requirement: { state: 'pending', mode: 'enforce' }, note: '被需求门拦下' }
    },
  })
  try {
    h.slot.engine = { state: 'running', updatedAt: '2026-01-01 00:00:00' }
    const before = h.saveCalls.count
    const res = await call(h, { action: 'engine', engineState: 'step' })
    assert.equal(res.status, 'ok')
    assert.equal(res.engine.state, 'paused_on_requirement_gate')
    assert.equal(res.paused, true)
    assert.equal(res.pausedReason, 'deferred')
    assert.deepEqual(res.pausedRoles, ['be', 'fe'])
    assert.deepEqual(res.pendingRequirement, { state: 'pending', mode: 'enforce' })
    assert.deepEqual(res.actions, [{ role: 'be', status: 'deferred', reason: '被需求门拦下' }])
    assert.equal(calls.length, 1, '遇到门立即停,不派 fe')
    assert.equal(h.slot.engine.state, 'paused_on_requirement_gate')
    assert.ok(h.saveCalls.count > before, '暂停状态必须落盘')
    assert.deepEqual(Object.keys(calls[0]).sort(), ['a', 'exec', 'role', 'root'])
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0].a, 'bypass'), false, '不携带 bypass/approve 参数')
    assert.match(String(calls[0].a.prompt), /不要绕过需求门/)
    const text = render(h, res)
    assert.match(text, /D-7 硬停/)
    assert.match(text, /不会 approve/)
    assert.match(text, /workflow_state action=approve/)
  } finally { h.cleanup() }
})

test('WP-24 只读角色:engine 只放行 status;on/off/halt/step 一律 readonly_denied', async () => {
  const h = build({ active: { engine: 'on' } })
  try {
    const st = await call(h, { action: 'engine', engineState: 'status' }, h.execFor('role-qa'))
    assert.equal(st.status, 'ok')
    assert.equal(st.engine.enabled, true, '只读角色可以看:opt-in 已满足')
    for (const es of ['on', 'off', 'halt', 'step']) {
      const r = await call(h, { action: 'engine', engineState: es }, h.execFor('role-qa'))
      assert.equal(r.status, 'readonly_denied', `${es} 不能放行`)
    }
    assert.equal(h.slot.engine, undefined, '被拒的只读控制动作不得改槽')
  } finally { h.cleanup() }
})

test('WP-24 engine on/off/halt/step 非协调者/非主会话 → destructive_denied', async () => {
  const h = build({ active: { engine: 'on' } })
  try {
    for (const es of ['on', 'off', 'halt', 'step']) {
      const r = await call(h, { action: 'engine', engineState: es }, h.execFor('role-arch'))
      assert.equal(r.status, 'destructive_denied', es)
      assert.match(String(r.note), /协调者|主会话/)
    }
    assert.equal(h.slot.engine, undefined)
  } finally { h.cleanup() }
})

test('WP-24 engineTick:仅可动作状态 + opt-in 才动作;1500ms 节流;异常只 warn 不抛', async () => {
  // ① 非 running/idle/paused(off)→ null
  const spawned = []
  const h = build({ active: { engine: 'on' }, phase: 'pm', spawn: async (arg) => { spawned.push(arg); return { status: 'spawned' } } })
  try {
    assert.equal(await h.api.engineTick(h.exec), null)
    // 0.4.0:idle 现在也允许 tick(阶段推进后自动接着派)—— 用独立 build 避免共享内存节流
    const idleSpawned = []
    const hIdle = build({ active: { engine: 'on' }, phase: 'pm', spawn: async (arg) => { idleSpawned.push(arg); return { status: 'spawned' } } })
    try {
      hIdle.slot.engine = { state: 'idle', updatedAt: '2026-01-01 00:00:00' }
      const idle = await hIdle.api.engineTick(hIdle.exec)
      assert.ok(idle, 'idle 可被 tick 重新推进')
      assert.equal(idleSpawned.length, 1)
    } finally { hIdle.cleanup() }
    // ② 槽内 lastStepAt 太新 → 节流跳过
    h.slot.engine = { state: 'running', lastStepAt: makeTS(), updatedAt: '2026-01-01 00:00:00' }
    assert.equal(await h.api.engineTick(h.exec), null, '距 lastStepAt < 1500ms 必须跳过')
    // ③ 正常 tick:派活、写回槽、落盘
    h.slot.engine = { state: 'running', updatedAt: '2026-01-01 00:00:00' }
    const first = await h.api.engineTick(h.exec)
    assert.ok(first, 'running 且未节流时必须 step')
    assert.equal(first.state, 'running')
    assert.equal(spawned.length, 1)
    assert.equal(h.slot.engine.spawns, 1)
    // ④ 同一窗口内第二次(内存节流)→ null,不重复派活
    assert.equal(await h.api.engineTick(h.exec), null)
    assert.equal(spawned.length, 1)
    // ⑤ 异常只 logger.warn,绝不抛出
    h.rt.gate.readActive = () => { throw new Error('boom-active') }
    const crashed = await h.api.engineTick(h.exec)
    assert.equal(crashed, null)
    assert.ok(h.warns.some((w) => /engineTick/.test(w)), JSON.stringify(h.warns))
  } finally { h.cleanup() }
})

test('WP-24 engineTick:以树根(调度者)身份派活,避免子会话触发时被 spawn_denied 熔断', async () => {
  const execs = []
  const h = build({ active: { engine: 'on' }, phase: 'pm', spawn: async (arg) => { execs.push(arg.exec); return { status: 'spawned' } } })
  try {
    h.slot.engine = { state: 'running', updatedAt: '2026-01-01 00:00:00' }
    const r = await h.api.engineTick(h.execFor('role-arch'))
    assert.ok(r)
    assert.equal(execs.length, 1)
    assert.equal(execs[0].agent.id, 'main', 'tick 用树根身份执行 spawnRole,不是触发 tick 的 @arch')
    assert.equal(execs[0].signal && typeof execs[0].signal.aborted, 'boolean', '原 exec 的 signal 等上下文字段保留')
  } finally { h.cleanup() }
})

// ── 0.3.1 / D-26:写隔离状态显示 + 生命周期收口清租约 ────────────────────────

function leaseOf(role = 'be', ms = 15 * 60 * 1000, now = Date.now()) {
  return { role, agentId: `agent-${role}`, at: makeTS(now), expiresAt: makeTS(now + ms) }
}

test('0.3.1 status:显示生效 writeIsolation 与未过期租约;过期/无租约显示 null', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    // 默认 warn + 有效租约
    h.slot.writeLease = leaseOf('be', 60000)
    const st = await call(h, { action: 'status' })
    assert.equal(st.writeIsolation.mode, 'warn')
    assert.equal(st.writeIsolation.lease.role, 'be')
    assert.equal(st.writeIsolation.lease.expiresAt, h.slot.writeLease.expiresAt)
    const text = render(h, st)
    assert.match(text, /写隔离:warn/)
    assert.match(text, /单写者租约:@be/)
    assert.match(text, /至 /)

    // 已过期 → 视为无租约(守卫同口径)
    h.slot.writeLease = leaseOf('be', -1000)
    const st2 = await call(h, { action: 'status' })
    assert.equal(st2.writeIsolation.lease, null)
    assert.match(render(h, st2), /单写者租约:无/)

    // 项目级 .active 覆盖档案
    const h2 = build({ active: { writeIsolation: 'enforce' } })
    try {
      seedTeamSlot(h2)
      const st3 = await call(h2, { action: 'status' })
      assert.equal(st3.writeIsolation.mode, 'enforce')
      assert.match(render(h2, st3), /写隔离:enforce/)
    } finally { h2.cleanup() }
  } finally { h.cleanup() }
})

test('0.3.1 archive 收口清租约,回执/渲染留痕', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.slot.writeLease = leaseOf('be')
    const res = await call(h, { action: 'archive' })
    assert.equal(res.status, 'ok')
    assert.equal(h.slot.writeLease, null, 'archive 后不得留租约')
    assert.equal(res.writeLeaseReleased.role, 'be')
    assert.match(String(res.note), /已释放单写者租约 @be/)
    assert.match(render(h, res), /写租约:已释放 @be/)
  } finally { h.cleanup() }
})

test('0.3.1 deactivate 清租约(彻底停工时不留保护债)', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.slot.writeLease = leaseOf('be')
    const res = await call(h, { action: 'deactivate' })
    assert.equal(res.status, 'ok')
    assert.equal(h.slot.writeLease, null)
    assert.equal(res.writeLeaseReleased.role, 'be')
    assert.match(String(res.note), /已释放单写者租约 @be/)
  } finally { h.cleanup() }
})

test('0.3.1 profile 切档清租约;切到同一档不清', async () => {
  const h = build()
  try {
    seedTeamSlot(h)
    h.rt.profileTable = () => ({ standard: makeProfile(), review: makeProfile({ id: 'review', roles: [{ id: 'arch' }] }) })
    h.rt.currentProfileId = () => 'standard'
    h.slot.writeLease = leaseOf('be')

    // 同一档:不是切档,不清
    const same = await call(h, { action: 'profile', profile: 'standard' })
    assert.equal(same.status, 'ok')
    assert.equal(h.slot.writeLease.role, 'be', '没有真正切档不得清租约')

    const res = await call(h, { action: 'profile', profile: 'review', confirm: true })
    assert.equal(res.status, 'ok')
    assert.equal(h.slot.writeLease, null)
    assert.equal(res.writeLeaseReleased.role, 'be')
    assert.match(String(res.note), /已释放单写者租约 @be/)
  } finally { h.cleanup() }
})

// ── 0.3.2 需求轮次:send 门 / kickoff 新轮 ───────────────────────────────────

/** gated 生产角色 @be(不在档案默认角色里时补一个)。 */
function profileWithBe(over = {}) {
  const be = { id: 'be', label: '③ 后端开发', readonly: false, persona: 'be' }
  return makeProfile(Object.assign({ roles: [...makeProfile().roles, be] }, over))
}

/** 已批准第 2 轮的项目槽(可选旧轮绑定)。 */
function seedApprovedCycle(h, opts = {}) {
  h.slot.requirementCycle = {
    id: 2, goalDigest: 'g2', goalText: '需求B', startedAt: '2026-01-01 00:00:00',
    approvedDigest: 'd2', approvedAt: '2026-01-01 00:00:00', approvedBy: 'user',
  }
  h.slot.requirement = { digest: 'd2', at: '2026-01-01 00:00:00', by: 'user', cycleId: 2, docPath: 'docs/workflow/项目经理.md' }
  h.slot.roleAgents.be = {
    role: 'be', agentId: opts.agentId || 'agent-be', memberName: 'be', channel: 'legacy', label: 'be',
    readonly: false, cycleId: opts.cycleId === undefined ? 2 : opts.cycleId,
  }
}

const APPROVED_REQ = {
  state: 'approved', locked: false,
  approval: { digest: 'd2', at: '2026-01-01 00:00:00', by: 'user', cycleId: 2 },
  doc: { chars: 12, digest: 'd2' }, digestWas: 'd2', digestNow: 'd2', restored: false,
}
const UNREGISTERED_REQ = {
  state: 'unregistered', locked: true, approval: null,
  doc: { chars: 12, digest: 'd2' }, digestWas: '', digestNow: 'd2', restored: false,
}

test('0.3.2 send 门:当前轮未批准 → 主会话 bypass_required / 角色 requirement_pending,不投递', async () => {
  const h = build({ profile: profileWithBe(), requirement: UNREGISTERED_REQ })
  try {
    seedTeamSlot(h)
    h.slot.roleAgents.be = { role: 'be', agentId: 'agent-be', memberName: 'be', channel: 'legacy', readonly: false }
    const denied = await call(h, { to: 'be', msg: '做新活' })
    assert.equal(denied.status, 'bypass_required')
    assert.equal(denied.requirement.state, 'unregistered')
    assert.equal(denied.requirementCycle.id, 1)
    assert.equal(denied.requirementCycle.approved, false)
    assert.match(String(denied.note), /第1轮/)
    assert.equal(h.subCalls.sendMessage.length, 0, '门拦在真正投递之前')
    assert.equal(h.slot.ledger.filter((r) => r.to === 'be').length, 0, '不写台账')

    const byRole = await call(h, { to: 'be', msg: '做新活' }, h.execFor('role-pm'))
    assert.equal(byRole.status, 'requirement_pending')
    assert.equal(byRole.from, 'pm')
    assert.match(String(byRole.note), /角色不能 bypass/)
    assert.equal(h.subCalls.sendMessage.length, 0)
  } finally { h.cleanup() }
})

test('0.3.2 send 门:已批准但绑定属于旧轮 → requirement_stale,提示 relay_spawn 自动重绑', async () => {
  const h = build({ profile: profileWithBe(), requirement: APPROVED_REQ })
  try {
    seedTeamSlot(h)
    seedApprovedCycle(h, { cycleId: 1 })
    const res = await call(h, { to: 'be', msg: '做新活' })
    assert.equal(res.status, 'requirement_stale')
    assert.equal(res.requirementCycle.approved, true)
    assert.equal(res.requirementCycle.id, 2)
    assert.equal(res.requirementCycle.bindingCycle, 1)
    assert.match(String(res.cycleReboundHint), /relay_spawn role=be/)
    assert.match(String(res.cycleReboundHint), /第2轮/)
    assert.equal(h.subCalls.sendMessage.length, 0)

    // 角色不能 bypass:同样 requirement_stale
    const byRole = await call(h, { to: 'be', msg: '做新活', bypass: true }, h.execFor('role-pm'))
    assert.equal(byRole.status, 'requirement_stale', '角色传 bypass 也不放行')
    assert.equal(byRole.bypassed, undefined)
    assert.equal(h.subCalls.sendMessage.length, 0)
  } finally { h.cleanup() }
})

test('0.3.2 send 门:主会话 bypass=true 可放行(未批准/旧绑定均适用,回执红字留痕)', async () => {
  const h = build({ profile: profileWithBe(), requirement: UNREGISTERED_REQ })
  try {
    seedTeamSlot(h)
    h.slot.roleAgents.be = { role: 'be', agentId: 'agent-be', memberName: 'be', channel: 'legacy', readonly: false }
    const res = await call(h, { to: 'be', msg: '做新活', bypass: true })
    assert.equal(res.status, 'ok')
    assert.equal(res.bypassed, true)
    assert.match(String(res.bypassNote), /第1轮.*bypass=true/)
    assert.equal(res.delivery.ok, true)
    assert.equal(h.subCalls.sendMessage.length, 1)
  } finally { h.cleanup() }

  const h2 = build({ profile: profileWithBe(), requirement: APPROVED_REQ })
  try {
    seedTeamSlot(h2)
    seedApprovedCycle(h2, { cycleId: 1 })
    const res = await call(h2, { to: 'be', msg: '做新活', bypass: true })
    assert.equal(res.status, 'ok')
    assert.equal(res.bypassed, true)
    assert.match(String(res.bypassNote), /第2轮/)
    assert.equal(h2.subCalls.sendMessage.length, 1)
  } finally { h2.cleanup() }
})

test('0.3.2 send 门:目标 @pm/@arch/@qa/主会话 不受影响(未批准也照常投递)', async () => {
  const h = build({ profile: profileWithBe(), requirement: UNREGISTERED_REQ })
  try {
    seedTeamSlot(h)
    for (const to of ['arch', 'qa']) {
      const r = await call(h, { to, msg: `找 ${to}` })
      assert.equal(r.status, 'ok', `@${to} 不在需求门对象内`)
      assert.equal(r.requirement, undefined)
      assert.equal(r.requirementCycle, undefined)
    }
    const pm = await call(h, { action: 'send', to: 'pm', msg: '找 pm' })
    assert.equal(pm.status, 'ok')
    assert.equal(h.subCalls.sendMessage.length, 3, 'arch/qa/pm 三条都真实投递')
    assert.ok(pm.delivery)
  } finally { h.cleanup() }
})

test('0.3.2 kickoff:goal 指纹变化才开新轮并清旧批准;同 goal/空 goal 不新开', async () => {
  const spawnCalls = []
  const h = build({
    profile: makeProfile({ kickoffRoles: 'coordinator' }),
    spawn: (arg) => {
      spawnCalls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    const first = await call(h, { action: 'kickoff', goal: '需求A' })
    assert.equal(first.status, 'ok')
    assert.deepEqual(first.requirementCycle, { id: 1, changed: true, goalDigest: goalDigest('需求A') })
    assert.equal(h.slot.requirementCycle.id, 1)
    assert.equal(h.slot.requirementCycle.goalDigest, goalDigest('需求A'))

    // 预置第 1 轮批准
    h.slot.requirement = { digest: 'apA', at: '2026-01-01 00:00:00', by: 'user', cycleId: 1 }
    h.slot.requirementCycle = Object.assign({}, h.slot.requirementCycle, {
      approvedDigest: 'apA', approvedAt: '2026-01-01 00:00:00', approvedBy: 'user',
    })

    // 同一个 goal(空白写法不同)→ 不新开,批准保留
    const retry = await call(h, { action: 'kickoff', goal: '  需求A ' })
    assert.equal(retry.requirementCycle, undefined)
    assert.equal(h.slot.requirementCycle.id, 1)
    assert.equal(h.slot.requirement.digest, 'apA', '同 goal 不打断/不作废旧批准')

    // 新 goal → 第 2 轮,旧批准作废
    const second = await call(h, { action: 'kickoff', goal: '需求B' })
    assert.equal(second.status, 'ok')
    assert.equal(second.requirementCycle.id, 2)
    assert.equal(second.requirementCycle.changed, true)
    assert.equal(second.requirementCycle.goalDigest, goalDigest('需求B'))
    assert.equal(h.slot.requirement, null, '新轮必须清空旧批准')
    assert.equal(h.slot.requirementCycle.id, 2)
    assert.equal(h.slot.requirementCycle.approvedDigest, '')

    // 空 goal → 不新开
    const empty = await call(h, { action: 'kickoff' })
    assert.equal(empty.requirementCycle, undefined)
    assert.equal(h.slot.requirementCycle.id, 2)
    assert.match(String(second.note), /需求轮次:第2轮/)
  } finally { h.cleanup() }
})

// ── 0.3.3 阶段1:kickoff auto=true(一句话开工)────────────────────────────────
//
// 口径:auto 只是"按需求轮次自动决定派谁",**不绕过需求门**、**不自动续跑**:
//   · 当前轮未批准(含旧轮批准)→ 只派协调者+arch;
//   · 当前轮已批准 / skipped / track / off → 全档;
//   · 显式 roles 完全按现有逻辑(coordinator 缺则补,autoMode=explicit)。

/** 含生产角色 be/fe 的档案(基线档案只有 pm/arch/qa)。 */
function profileWithProduction(over = {}) {
  return makeProfile(Object.assign({
    roles: [
      ...makeProfile().roles,
      { id: 'be', label: '③ 后端开发', readonly: false, persona: 'be' },
      { id: 'fe', label: '③ 前端开发', readonly: false, persona: 'fe' },
    ],
  }, over))
}

/** 第 1 轮已批准的项目槽(approval 与 requirement 都指向第 1 轮)。 */
function seedApprovedCycle1(h, goal = '需求A') {
  h.slot.requirementCycle = {
    id: 1, goalDigest: goalDigest(goal), goalText: goal, startedAt: '2026-01-01 00:00:00',
    approvedDigest: 'd1', approvedAt: '2026-01-01 00:00:00', approvedBy: 'user',
  }
  h.slot.requirement = {
    digest: 'd1', at: '2026-01-01 00:00:00', by: 'user', cycleId: 1,
    docPath: 'docs/workflow/项目经理.md',
  }
}

const APPROVED_CYCLE_REQ = {
  state: 'approved', locked: false,
  approval: { digest: 'd1', at: '2026-01-01 00:00:00', by: 'user', cycleId: 1 },
  doc: { chars: 12, digest: 'd1' }, digestWas: 'd1', digestNow: 'd1', restored: false,
}

test('0.3.3 kickoff auto:当前轮未批准 → 只派协调者+arch(不含 be/fe),回执 auto 字段齐全', async () => {
  const calls = []
  const h = build({
    profile: profileWithProduction(),
    requirement: UNREGISTERED_REQ,
    detectProjectKind: () => ({ kind: 'existing', evidence: ['README.md', 'src'], root: ROOT }),
    spawn: (arg) => {
      calls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    const res = await call(h, { action: 'kickoff', goal: '从零做一个待办应用', auto: true })
    assert.equal(res.status, 'ok', res.note)
    assert.deepEqual(calls, ['pm', 'arch'], '未批准只派协调者+架构,不派生产角色')
    assert.equal(res.auto, true)
    assert.equal(res.autoMode, 'gate')
    assert.deepEqual(res.autoRoles, ['pm', 'arch'])
    assert.deepEqual(res.projectKind, { kind: 'existing', evidence: ['README.md', 'src'] })
    assert.equal(res.rolesDefaulted, true)
    // 0.4.0 阶段2:note/render 点明"批准后自动续跑",且引擎不会 approve/bypass(auto 仍不绕门)
    assert.match(String(res.note), /自动开工/)
    assert.match(String(res.note), /自动续跑/)
    assert.match(String(res.note), /不会.*approve\/bypass/)
    const text = render(h, res)
    assert.match(text, /自动开工:autoMode=gate/)
    assert.match(text, /项目类型=存量项目\(证据:README\.md、src\)/)
    assert.match(text, /自动角色:@pm\/@arch/)
    assert.match(text, /批准后.*自动续跑/)
    assert.match(text, /自动续跑:✓ 已开启/)
    assert.equal(/默认\*\*只派协调者\*\*(D-6)/.test(text), false, 'auto 不能渲染成 D-6 默认范围')
  } finally { h.cleanup() }
})

test('0.3.3 kickoff auto:当前轮已批准 → 全档角色;新 goal 开新轮后又只派 pm/arch', async () => {
  const calls = []
  const h = build({
    profile: profileWithProduction(),
    requirement: APPROVED_CYCLE_REQ,
    spawn: (arg) => {
      calls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    seedApprovedCycle1(h)
    const full = await call(h, { action: 'kickoff', goal: '需求A', auto: true })
    assert.equal(full.status, 'ok', full.note)
    assert.deepEqual(calls, ['pm', 'arch', 'qa', 'be', 'fe'], '当前轮已批准 → 全档(协调者在前)')
    assert.equal(full.autoMode, 'continue')
    assert.deepEqual(full.autoRoles, ['pm', 'arch', 'qa', 'be', 'fe'])

    // 新 goal → 第 2 轮,旧批准作废 → auto 退回 gate
    calls.length = 0
    const next = await call(h, { action: 'kickoff', goal: '需求B', auto: true })
    assert.equal(next.status, 'ok', next.note)
    assert.equal(next.requirementCycle.id, 2)
    assert.equal(next.requirementCycle.changed, true)
    assert.equal(next.autoMode, 'gate')
    assert.deepEqual(calls, ['pm', 'arch'], '新轮未批准 → 又只派协调者+架构')
    assert.deepEqual(next.autoRoles, ['pm', 'arch'])
    assert.match(String(next.note), /需求轮次:第2轮/)
  } finally { h.cleanup() }
})

test('0.3.3 kickoff auto:旧轮批准不算(locked);skipped/track/off 才算 unlocked', async () => {
  // ① 门判 approved,但批准登记在第 1 轮、当前是第 2 轮 → 视为 locked
  const staleCalls = []
  const h = build({
    profile: profileWithProduction(),
    requirement: APPROVED_REQ,
    spawn: (arg) => {
      staleCalls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: 'x' }
    },
  })
  try {
    seedApprovedCycle2StaleApproval(h)
    const res = await call(h, { action: 'kickoff', goal: '需求B', auto: true })
    assert.equal(res.status, 'ok', res.note)
    assert.equal(res.autoMode, 'gate', '旧轮批准不能把生产角色带进新轮')
    assert.deepEqual(staleCalls, ['pm', 'arch'])
  } finally { h.cleanup() }

  // ② skipped(approval=skip 逃生阀)→ unlocked → 全档
  const skipCalls = []
  const skipReq = { state: 'skipped', locked: false, approval: null, doc: { chars: 0 }, digestWas: '', digestNow: '', restored: false }
  const h2 = build({
    profile: profileWithProduction(),
    requirement: skipReq,
    spawn: (arg) => {
      skipCalls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: 'x' }
    },
  })
  try {
    const res = await call(h2, { action: 'kickoff', goal: '跳过确认直接干', auto: true })
    assert.equal(res.autoMode, 'continue')
    assert.deepEqual(skipCalls, ['pm', 'arch', 'qa', 'be', 'fe'])
  } finally { h2.cleanup() }
})

/** 第 2 轮 + 批准记录属于第 1 轮(旧轮批准)。 */
function seedApprovedCycle2StaleApproval(h) {
  h.slot.requirementCycle = {
    id: 2, goalDigest: goalDigest('需求B'), goalText: '需求B', startedAt: '2026-01-01 00:00:00',
    approvedDigest: 'd2', approvedAt: '2026-01-01 00:00:00', approvedBy: 'user',
  }
  h.slot.requirement = {
    digest: 'd2', at: '2026-01-01 00:00:00', by: 'user', cycleId: 1,
    docPath: 'docs/workflow/项目经理.md',
  }
}

test('0.3.3 kickoff auto:显式 roles 优先 → autoMode=explicit,派发范围完全按现有逻辑', async () => {
  const calls = []
  const hintRoles = []
  const h = build({
    profile: profileWithProduction(),
    requirement: UNREGISTERED_REQ,
    kickoffPrompt: (role) => {
      hintRoles.push(String(role))
      return `prompt-${role}`
    },
    spawn: (arg) => {
      calls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
  })
  try {
    const res = await call(h, { action: 'kickoff', goal: '只要后端', auto: true, roles: ['be'] })
    assert.equal(res.status, 'ok', res.note)
    // 现有逻辑:显式 roles 里没有协调者 → 补到最前,生产角色 @be 由需求门自己拦(本用例 spawn 是桩)
    assert.deepEqual(calls, ['pm', 'be'])
    assert.equal(res.auto, true)
    assert.equal(res.autoMode, 'explicit')
    assert.deepEqual(res.autoRoles, ['pm', 'be'], 'autoRoles 必须等于实际派发名单')
    assert.equal(res.rolesDefaulted, false)
    assert.deepEqual(hintRoles, ['pm', 'be'])
  } finally { h.cleanup() }
})

test('0.3.3 kickoff auto:只有 auto=true 才追加 hints;手动 kickoff 提示词/回执不变', async () => {
  const calls = []
  const hintsByRole = {}
  const h = build({
    profile: profileWithProduction(),
    requirement: UNREGISTERED_REQ,
    spawn: (arg) => {
      calls.push(String((arg && arg.role) || ''))
      return { status: 'spawned', agentId: `agent-${arg && arg.role}` }
    },
    kickoffPrompt: (role, goal, profile, hints) => {
      hintsByRole[String(role)] = hints
      return '开工指令'
    },
  })
  try {
    // 手动 kickoff(无 auto):hints 必须是 undefined,回执没有 auto 字段
    const manual = await call(h, { action: 'kickoff', goal: '手动开工' })
    assert.equal(manual.auto, undefined)
    assert.equal(manual.autoMode, undefined)
    assert.equal(manual.projectKind, undefined)
    assert.equal(hintsByRole.pm, undefined, '手动 kickoff 不得传 hints')

    // auto:每个角色都拿到公共/项目 + 角色专属 hints
    hintsByRole.pm = undefined
    hintsByRole.arch = undefined
    await call(h, { action: 'kickoff', goal: '自动开工', auto: true })
    const pm = hintsByRole.pm || []
    const arch = hintsByRole.arch || []
    assert.ok(pm.some((x) => x.includes('【自动开工】')), pm.join('|'))
    assert.ok(pm.some((x) => x.includes('不要询问档案/引擎/写作用域')), pm.join('|'))
    assert.ok(pm.some((x) => x.startsWith('新项目:')), '测试默认探测 new → 新项目提示')
    assert.ok(pm.some((x) => x.includes('需求未确认前不要派生产角色')), pm.join('|'))
    assert.equal(pm.some((x) => x.includes('设计/盘点')), false, 'pm 不该拿 arch 的 hint')
    assert.ok(arch.some((x) => x.includes('需求确认前先做可并行的设计/盘点')), arch.join('|'))
    assert.equal(arch.some((x) => x.includes('写完需求稿')), false, 'arch 不该拿 pm 的 hint')
  } finally { h.cleanup() }
})

test('0.3.3 kickoff auto:存量项目提示语按探测结果切换', async () => {
  const hintsByRole = {}
  const h = build({
    profile: profileWithProduction(),
    requirement: UNREGISTERED_REQ,
    detectProjectKind: () => ({ kind: 'existing', evidence: ['AGENTS.md'] }),
    spawn: () => ({ status: 'spawned', agentId: 'x' }),
    kickoffPrompt: (role, goal, profile, hints) => { hintsByRole[String(role)] = hints; return 'p' },
  })
  try {
    await call(h, { action: 'kickoff', goal: '改已有系统', auto: true })
    const pm = hintsByRole.pm || []
    assert.ok(pm.some((x) => x.startsWith('存量项目:') && x.includes('最小改动与兼容边界')), pm.join('|'))
    assert.equal(pm.some((x) => x.startsWith('新项目:')), false)
  } finally { h.cleanup() }
})

// ── 0.4.0 / 阶段2:批准后自动续跑(autoFlow)──────────────────────────────────

/** 已开启的 autoFlow 记录(测试里直接预置)。 */
function autoFlowOn(over = {}) {
  return Object.assign({
    enabled: true, goal: '需求A', goalDigest: 'dA', startedAt: '2026-12-04 10:00:00',
    halted: false, lastTickAt: '', lastError: '',
  }, over)
}

function runningEngine(over = {}) {
  return Object.assign({ state: 'running', updatedAt: '2026-01-01 00:00:00' }, over)
}

test('0.4.0 kickoff auto:没有 .active engine=on 也启动 autoFlow + engine running(重置预算/打来源标记)', async () => {
  const calls = []
  const h = build({
    profile: profileWithProduction(),
    requirement: UNREGISTERED_REQ,
    spawn: (arg) => { calls.push(String(arg && arg.role)); return { status: 'spawned', agentId: `a-${arg && arg.role}` } },
  })
  try {
    const before = h.saveCalls.count
    const res = await call(h, { action: 'kickoff', goal: '做一个待办应用', auto: true })
    assert.equal(res.status, 'ok', String(res.note))
    // 门未批准 → 先 gate 模式派 pm/arch;autoFlow 仍然开启(批准后由 tick 续派)
    assert.equal(res.autoMode, 'gate')
    assert.deepEqual(calls, ['pm', 'arch'])
    assert.equal(res.autoFlow && res.autoFlow.enabled, true)
    assert.equal(res.autoFlow && res.autoFlow.engine, 'running')
    assert.match(String(res.autoFlow && res.autoFlow.note), /自动续跑/)
    assert.equal(res.autoFlowDisabled, undefined)

    // 槽:autoFlow 记录 + engine running(来源 autoFlow)
    assert.equal(h.slot.autoFlow.enabled, true)
    assert.equal(h.slot.autoFlow.goal, '做一个待办应用')
    assert.equal(h.slot.autoFlow.goalDigest, goalDigest('做一个待办应用'))
    assert.ok(h.slot.autoFlow.startedAt !== '')
    assert.equal(h.slot.autoFlow.halted, false)
    assert.equal(h.slot.autoFlow.lastTickAt, '')
    assert.equal(h.slot.autoFlow.lastError, '')
    assert.equal(h.slot.engine.state, 'running')
    assert.equal(h.slot.engine.lastAction, 'autoFlow:start')
    assert.equal(h.slot.engine.optIn, 'autoFlow')
    assert.ok(h.slot.engine.enabledAt !== '')
    assert.equal(h.slot.engine.lastStepAt, '', '新起跑清掉节流时间戳,下一次 tick 立刻可跑')
    assert.deepEqual(h.slot.engine.pausedRoles, [])
    assert.equal(h.slot.engine.pendingRequirement, null)
    for (const k of ['rounds', 'actions', 'spawns', 'failures']) assert.equal(h.slot.engine[k], 0, `新起跑重置 ${k}`)
    assert.ok(h.saveCalls.count > before, 'autoFlow/engine 必须落盘')
    // `.active` 没有 engine=on 也允许(阶段2 的核心口径)
    assert.equal(h.rt.gate.readActive().engine, '')
    const text = render(h, res)
    assert.match(text, /自动续跑:✓ 已开启/)
  } finally { h.cleanup() }
})

test('0.4.0 kickoff auto:profile.engine=false 一票否决 → autoFlowDisabled,不启动 running', async () => {
  const h = build({
    profile: makeProfile({ engine: false }),
    requirement: UNREGISTERED_REQ,
    spawn: () => ({ status: 'spawned', agentId: 'x' }),
  })
  try {
    const res = await call(h, { action: 'kickoff', goal: '需求A', auto: true })
    assert.equal(res.status, 'ok', String(res.note))
    assert.equal(res.autoFlow, undefined)
    assert.equal(res.autoFlowDisabled && res.autoFlowDisabled.reason, 'profile_engine_off')
    assert.match(String(res.autoFlowDisabled && res.autoFlowDisabled.note), /engine=false/)
    assert.equal(h.slot.autoFlow, undefined, '被否决时不得创建 autoFlow')
    assert.equal(h.slot.engine, undefined, '被否决时不得把 engine 改成 running')
    assert.match(String(res.note), /自动续跑.*未开启/)
    assert.match(render(h, res), /自动续跑:✗ 未开启/)
  } finally { h.cleanup() }
})

test('0.4.0 kickoff auto:.active off → kickoff 仍 inactive(op off 一票否决);unreadable → 派角色但不开自动流', async () => {
  // ① .active off:kickoff 原有 inactive 早退,回执补 autoFlowDisabled(原因可追溯)
  const offSpawn = []
  const h = build({ active: { off: true }, spawn: (arg) => { offSpawn.push(arg); return { status: 'spawned' } } })
  try {
    const res = await call(h, { action: 'kickoff', goal: '需求A', auto: true })
    assert.equal(res.status, 'inactive')
    assert.equal(res.autoFlowDisabled && res.autoFlowDisabled.reason, 'active_off')
    assert.equal(offSpawn.length, 0, 'off 时一个角色都不派')
    assert.equal(h.slot.autoFlow, undefined)
    assert.equal(h.slot.engine, undefined)
  } finally { h.cleanup() }

  // ② .active 读不出:不启动自动流(现有 kickoff 派角色行为不变,但引擎不能 running)
  const h2 = build({ active: { unreadable: true }, requirement: UNREGISTERED_REQ, spawn: () => ({ status: 'spawned' }) })
  try {
    const res = await call(h2, { action: 'kickoff', goal: '需求A', auto: true })
    assert.equal(res.status, 'ok', String(res.note))
    assert.equal(res.autoFlowDisabled && res.autoFlowDisabled.reason, 'active_unreadable')
    assert.equal(h2.slot.autoFlow, undefined)
    assert.equal(h2.slot.engine, undefined)
  } finally { h2.cleanup() }
})

test('0.4.0 手动 kickoff 不变:不创建/不改 autoFlow,也不动 engine', async () => {
  // ① 全新项目:手动 kickoff 后两个字段都不存在
  const h = build({ spawn: () => ({ status: 'spawned', agentId: 'x' }) })
  try {
    const res = await call(h, { action: 'kickoff', goal: '手动开工' })
    assert.equal(res.status, 'ok', String(res.note))
    assert.equal(res.autoFlow, undefined)
    assert.equal(res.autoFlowDisabled, undefined)
    assert.equal(h.slot.autoFlow, undefined)
    assert.equal(h.slot.engine, undefined)
  } finally { h.cleanup() }

  // ② 已有 autoFlow:手动 kickoff 原样保留(不改 engine,不重新起跑)
  const h2 = build({ spawn: () => ({ status: 'spawned', agentId: 'x' }) })
  try {
    h2.slot.autoFlow = autoFlowOn()
    h2.slot.engine = runningEngine({ lastAction: 'engine:tick' })
    const prev = JSON.stringify({ af: h2.slot.autoFlow, en: h2.slot.engine })
    const res = await call(h2, { action: 'kickoff', goal: '手动补派' })
    assert.equal(res.status, 'ok', String(res.note))
    assert.equal(JSON.stringify({ af: h2.slot.autoFlow, en: h2.slot.engine }), prev, '手动 kickoff 不得改自动流/引擎')
  } finally { h2.cleanup() }
})

test('0.4.0 engineTick:autoFlow 放行(running/idle/paused),halted/off 不 tick;手动 engine 仍要双开关', async () => {
  /** 新 build = 新闭包(内存节流清空),等价于"下一次 post-execute(>=1500ms)"。 */
  function autoTickBuild(engineState, opts = {}) {
    const spawned = []
    const h = build(Object.assign({
      phase: 'pm',
      spawn: async (arg) => { spawned.push(String(arg.role)); return { status: 'spawned' } },
    }, opts))
    h.slot.autoFlow = autoFlowOn()
    h.slot.engine = runningEngine({ state: engineState })
    return { h, spawned }
  }

  // ① running:autoFlow enabled + 无 .active engine=on 也必须 step
  {
    const { h, spawned } = autoTickBuild('running')
    try {
      const first = await h.api.engineTick(h.exec)
      assert.ok(first, 'autoFlow enabled + 无 .active engine=on 也必须 step')
      assert.deepEqual(spawned, ['arch'])
      assert.equal(h.slot.engine.state, 'running')
      assert.ok(h.slot.autoFlow.lastTickAt !== '', 'tick 观测写入 lastTickAt')
      // 1500ms 节流仍生效(同一闭包内第二次)
      assert.equal(await h.api.engineTick(h.exec), null)
      assert.deepEqual(spawned, ['arch'])
    } finally { h.cleanup() }
  }
  // ② idle 也允许 tick(阶段推进后自动接着派)
  {
    const { h, spawned } = autoTickBuild('idle')
    try {
      const idle = await h.api.engineTick(h.exec)
      assert.ok(idle, 'idle 状态可被 tick 重新推进')
      assert.deepEqual(spawned, ['arch'])
      assert.equal(h.slot.engine.state, 'running')
    } finally { h.cleanup() }
  }
  // ③ paused_on_requirement_gate 也允许 tick(approve 后重试)
  {
    const { h, spawned } = autoTickBuild('paused_on_requirement_gate')
    h.slot.engine.pausedReason = 'deferred'
    h.slot.engine.pausedRoles = ['qa']
    h.slot.engine.pendingRequirement = { state: 'pending' }
    try {
      const paused = await h.api.engineTick(h.exec)
      assert.ok(paused, 'paused 状态可被下一次 post-execute 重试')
      assert.equal(h.slot.engine.state, 'running')
      assert.deepEqual(spawned, ['arch'])
    } finally { h.cleanup() }
  }
  // ④ halted / off 不 tick
  for (const state of ['halted', 'off']) {
    const { h, spawned } = autoTickBuild(state)
    try {
      assert.equal(await h.api.engineTick(h.exec), null, `${state} 不 tick`)
      assert.deepEqual(spawned, [])
    } finally { h.cleanup() }
  }

  // ⑤ 手动 engine:state=running 但 .active 没有 engine=on 且没有 autoFlow → 不 tick
  const manualSpawned = []
  const h2 = build({ phase: 'pm', spawn: async (arg) => { manualSpawned.push(String(arg.role)); return { status: 'spawned' } } })
  try {
    h2.slot.engine = runningEngine()
    assert.equal(await h2.api.engineTick(h2.exec), null, '手动 engine 缺 .active engine=on → 不 tick')
    assert.deepEqual(manualSpawned, [])
    // 双开关补齐 → 恢复原有手动语义
    h2.rt.gate.readActive = () => ({ off: false, engine: 'on', unreadable: false, exists: true })
    const ok = await h2.api.engineTick(h2.exec)
    assert.ok(ok)
    assert.equal(manualSpawned.length, 1)
  } finally { h2.cleanup() }
})

test('0.4.0 批准后自动续跑:deferred → paused;approve 后下一次 tick 派下一阶段角色;仍被门拦则保持 paused', async () => {
  // ① 门未过:一次 tick → paused(D-7 硬停,不 approve/bypass)
  {
    const spawned = []
    const h = build({
      profile: profileWithProduction(),
      phase: 'arch',
      spawn: async (arg) => {
        spawned.push(String(arg.role))
        return { status: 'deferred', requirement: { state: 'pending', mode: 'enforce' }, note: '被需求门拦下' }
      },
    })
    try {
      h.slot.autoFlow = autoFlowOn()
      h.slot.engine = runningEngine()
      const first = await h.api.engineTick(h.exec)
      assert.ok(first)
      assert.equal(h.slot.engine.state, 'paused_on_requirement_gate')
      assert.equal(h.slot.engine.pausedReason, 'deferred')
      assert.deepEqual(h.slot.engine.pausedRoles, ['be', 'fe'], '记录待派角色,不 approve/bypass')
      assert.deepEqual(spawned, ['be'], '遇门立即停,不派 fe')
      assert.equal(h.slot.autoFlow.halted, false)
    } finally { h.cleanup() }
  }
  // ② approve 前的新一次 post-execute 仍被门拦 → 保持 paused(不刷屏、不重复派)
  {
    const spawned = []
    const h = build({
      profile: profileWithProduction(),
      phase: 'arch',
      spawn: async (arg) => { spawned.push(String(arg.role)); return { status: 'deferred', requirement: { state: 'pending' } } },
    })
    try {
      h.slot.autoFlow = autoFlowOn()
      h.slot.engine = runningEngine({
        state: 'paused_on_requirement_gate', pausedReason: 'deferred', pausedRoles: ['be', 'fe'],
        pendingRequirement: { state: 'pending' },
      })
      const second = await h.api.engineTick(h.exec)
      assert.ok(second)
      assert.equal(second.state, 'paused_on_requirement_gate', '门仍未过 → 保持 paused')
      assert.deepEqual(spawned, ['be'])
      assert.equal(h.slot.autoFlow.halted, false)
    } finally { h.cleanup() }
  }
  // ③ 模拟 workflow_state approve 已落盘 → 下一次 post-execute 的 tick 自动派下一阶段角色
  {
    const spawned = []
    const h = build({
      profile: profileWithProduction(),
      phase: 'arch',
      spawn: async (arg) => { spawned.push(String(arg.role)); return { status: 'spawned', agentId: `a-${arg.role}` } },
    })
    try {
      h.slot.autoFlow = autoFlowOn()
      h.slot.engine = runningEngine({
        state: 'paused_on_requirement_gate', pausedReason: 'deferred', pausedRoles: ['be', 'fe'],
        pendingRequirement: { state: 'pending' },
      })
      const third = await h.api.engineTick(h.exec)
      assert.ok(third)
      assert.equal(third.state, 'running', 'approve 后暂停解除')
      assert.deepEqual(spawned, ['be', 'fe'], '自动续派下一阶段角色')
      assert.equal(h.slot.engine.spawns, 2)
      assert.equal(h.slot.engine.failures, 0)
      assert.deepEqual(h.slot.engine.pausedRoles, [])
      assert.equal(h.slot.engine.pendingRequirement, null)
    } finally { h.cleanup() }
  }
})

test('0.4.0 engine halt:保留 autoFlow.enabled 但 halted=true,tick 停止;engine off:autoFlow.enabled=false', async () => {
  const spawned = []
  const h = build({ active: { engine: 'on' }, phase: 'pm', spawn: async (arg) => { spawned.push(String(arg.role)); return { status: 'spawned' } } })
  try {
    h.slot.autoFlow = autoFlowOn()
    h.slot.engine = runningEngine()
    const halt = await call(h, { action: 'engine', engineState: 'halt' })
    assert.equal(halt.engine.state, 'halted')
    assert.equal(h.slot.autoFlow.halted, true, 'halt 必须置 halted')
    assert.equal(h.slot.autoFlow.enabled, true, 'halt 保留 enabled(等人工重开)')
    assert.equal(await h.api.engineTick(h.exec), null, 'halted 后 tick 停止')
    // 手动 on 再 off:off 必须把 autoFlow.enabled 关掉
    await call(h, { action: 'engine', engineState: 'on' })
    const off = await call(h, { action: 'engine', engineState: 'off' })
    assert.equal(off.engine.state, 'off')
    assert.equal(h.slot.autoFlow.enabled, false, 'engine off 必须关闭 autoFlow')
    assert.equal(await h.api.engineTick(h.exec), null)
    assert.equal(spawned.length, 0)
  } finally { h.cleanup() }
})

test('0.4.0 autoFlow 仍受预算/节流/熔断约束:单步 ≤2 spawn;连续失败 2 次 → halted + autoFlow.halted', async () => {
  // 单步预算:phase=arch → be/fe,最多 2 次 spawn
  {
    const spawned = []
    const h = build({
      profile: profileWithProduction(),
      phase: 'arch',
      spawn: async (arg) => { spawned.push(String(arg.role)); return { status: 'spawned' } },
    })
    try {
      h.slot.autoFlow = autoFlowOn()
      h.slot.engine = runningEngine()
      const first = await h.api.engineTick(h.exec)
      assert.ok(first)
      assert.equal(spawned.length, 2, '单步最多 2 次 spawn(be/fe)')
      assert.equal(h.slot.engine.spawns, 2)
      assert.equal(h.slot.engine.actions, 2)
    } finally { h.cleanup() }
  }
  // 已累计 spawns=2 的项目:下一轮 tick 只再派 2 个(预算按步算,不累计封锁)
  {
    const spawned = []
    const h = build({
      profile: profileWithProduction(),
      phase: 'arch',
      spawn: async (arg) => { spawned.push(String(arg.role)); return { status: 'spawned' } },
    })
    try {
      h.slot.autoFlow = autoFlowOn()
      h.slot.engine = runningEngine({ spawns: 2, actions: 2, rounds: 1 })
      const second = await h.api.engineTick(h.exec)
      assert.ok(second)
      assert.equal(spawned.length, 2, '每步仍最多 2 次 spawn')
      assert.equal(h.slot.engine.spawns, 4, '单调累计')
    } finally { h.cleanup() }
  }
  // 连续失败 2 次 → engine halted,autoFlow.halted=true,tick 停止
  {
    const h = build({ phase: 'be', spawn: async () => ({ status: 'spawn_denied', note: '只有协调者能派角色' }) })
    try {
      h.slot.autoFlow = autoFlowOn()
      h.slot.engine = runningEngine({ failures: 1 })
      const first = await h.api.engineTick(h.exec)
      assert.ok(first)
      assert.equal(h.slot.engine.state, 'halted')
      assert.equal(h.slot.engine.failures, 2)
      assert.equal(h.slot.autoFlow.halted, true, '引擎熔断 → 自动流 halted')
      assert.ok(String(h.slot.autoFlow.lastError) !== '')
      // 新闭包 = 下一次 post-execute:autoFlow halted + engine halted → 不再 tick
      const h2 = build({ phase: 'be', spawn: async () => ({ status: 'spawned' }) })
      try {
        h2.slot.autoFlow = Object.assign(autoFlowOn(), { halted: true })
        h2.slot.engine = runningEngine({ state: 'halted', failures: 2 })
        assert.equal(await h2.api.engineTick(h2.exec), null)
      } finally { h2.cleanup() }
    } finally { h.cleanup() }
  }
})

test('0.4.0 status/engine status 呈现 autoFlow;archive 关闭自动流', async () => {
  const h = build({
    profile: profileWithProduction(),
    requirement: UNREGISTERED_REQ,
    spawn: () => ({ status: 'spawned', agentId: 'x' }),
  })
  try {
    const kick = await call(h, { action: 'kickoff', goal: '做一个待办', auto: true })
    assert.equal(kick.status, 'ok', String(kick.note))
    // relay status:结构化摘要 + 渲染行
    const st = await call(h, { action: 'status' })
    assert.equal(st.autoFlow.enabled, true)
    assert.equal(st.autoFlow.halted, false)
    assert.equal(st.autoFlow.goal, '做一个待办')
    assert.equal(st.autoFlow.budget.maxSpawnsPerStep, 2)
    assert.match(render(h, st), /自动续跑/)
    // engine status:来源/状态 + 渲染行
    const es = await call(h, { action: 'engine', engineState: 'status' })
    assert.equal(es.autoFlow.enabled, true)
    assert.equal(es.engine.origin, 'autoFlow')
    assert.equal(es.engine.tickable, true, '.active 没有 engine=on 但 autoFlow 放行')
    const esText = render(h, es)
    assert.match(esText, /自动续跑/)
    // archive:自动流必须关掉(只保留 goal 审计)
    const ar = await call(h, { action: 'archive' })
    assert.equal(ar.status, 'ok', String(ar.note))
    assert.equal(h.slot.autoFlow.enabled, false)
    assert.equal(h.slot.autoFlow.goal, '做一个待办')
    const st2 = await call(h, { action: 'status' })
    assert.equal(st2.autoFlow.enabled, false)
  } finally { h.cleanup() }
})

