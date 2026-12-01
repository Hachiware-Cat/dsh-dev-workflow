/**
 * spawn-tool.js 单测(DSH 0.2.2:subagent 树 + 任务板)。
 *
 * 关键回归:
 *   · `startActivation` 必须是**扁平** spec(`parent`/`prompt`/`cwd`/`agentOptions` 顶层,
 *     没有 `request` 包装)—— 旧实现套 `request` 会被宿主读 `spec.parent.id` 时 TypeError;
 *   · 子会话 cwd 显式给项目根(旧实现继承父 cwd);
 *   · 只读三层:逐名 restrict + guard + 执行期(这里覆盖前两层);
 *   · 需求确认门首次入场拦下(主会话放行留痕);
 *   · 任务板建任务 + reassign;
 *   · profile/force 只有协调者或主会话能用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createSpawnTool } from '../lib/spawn-tool.js'

const ROOT = 'F:/fake/project'

function makeProfile(over = {}) {
  return {
    id: 'standard', coordinator: 'pm',
    roles: [
      { id: 'pm', label: '① 项目经理', persona: 'PM 人格', readonly: false },
      { id: 'arch', label: '② 架构师', persona: 'ARCH 人格', readonly: false },
      { id: 'be', label: '③ 后端开发', persona: 'BE 人格', readonly: false },
      { id: 'qa', label: '④ 质检员', persona: 'QA 人格', readonly: true },
    ],
    relay: { limit: 5, windowMs: 600000, autoDeliver: true },
    ...over,
  }
}

function makeEnv(opts = {}) {
  const profile = opts.profile || makeProfile()
  const slot = Object.assign({
    project: ROOT, profile: 'standard', roleAgents: {}, subagentNames: {}, enteredRoles: {},
    ledger: [], ledgerSeq: 0, stats: {},
  }, opts.slot || {})
  const restrictions = []
  const guards = []
  const bindings = []
  const calls = { startActivation: [], createTask: [], assign: [], interrupt: [], ledgers: [] }
  const child = {
    id: 'child-1',
    ctx: {
      get: (n) => (n === 'tools' ? {
        restrict: (filter) => { restrictions.push(filter); return () => {} },
        guard: (fn) => { guards.push(fn); return () => {} },
      } : null),
    },
  }
  const sub = {
    async startActivation(spec) {
      calls.startActivation.push(spec)
      if (opts.throwActivation) throw opts.throwActivation
      return { childId: 'child-1', name: spec && spec.name, messageId: 'msg-1' }
    },
    getProvider: () => ({ name: 'spawn', capabilities: { agentOptions: true } }),
    interrupt: (...args) => { calls.interrupt.push(args) },
  }
  const gate = {
    resolveRootInfo: () => ({ root: ROOT, source: 'arg', inferred: false }),
    readActive: () => ({ exists: false, off: false, stateName: '', profile: '' }),
    evaluateRequirement: () => opts.requirement || ({ state: 'confirmed', locked: false, doc: { chars: 1 }, approval: null, digestWas: '', digestNow: '' }),
    requirementFilePath: () => 'docs/workflow/项目经理.md',
    gatedRoles: () => ['be'],
    isSuppressed: () => false,
  }
  const teamBoard = {
    enabled: () => opts.teamEnabled !== false,
    unavailableReason: () => 'stub: Team 未启用',
    async createTask(rootAgent, spec) {
      calls.createTask.push(spec)
      return { task: { id: 'task-1', revision: 1 } }
    },
    async assign(rootAgent, task, owner) {
      calls.assign.push({ task, owner })
      return { ok: true, task: Object.assign({}, task, { ownerId: owner, revision: 2 }) }
    },
    async drop() { return true },
    summary: () => ({ enabled: true, total: 1, pending: 0, inProgress: 1, completed: 0, ready: 0, tasks: [] }),
  }
  const store = {
    state: { projects: { [ROOT]: slot }, lifetime: {} },
    slotOf: () => slot,
    pushLedger: (s, row) => { calls.ledgers.push(row); return row },
    save: () => true,
  }
  const rt = {
    name: 'dsh-dev-workflow',
    version: '0.0.4',
    store, gate,
    roles: {
      callerReadonly: () => ({ readonly: false, role: '', root: ROOT, readonlyBasis: 'none' }),
      roleSlotOfAgent: () => (opts.callerRole ? { root: ROOT, role: opts.callerRole } : null),
      bind: (...args) => { bindings.push(args); slot.roleAgents[args[1]] = args[2]; return args[2] },
    },
    delivery: { lifetimeSignal: new AbortController().signal },
    teamBoard,
    envNotes: 'ENV-NOTES', teamNotes: 'TEAM-NOTES', MAIN_SESSION_ROLE: '(主会话)',
    agentsSvc: () => ({ get: (id) => (String(id) === 'child-1' ? child : null) }),
    subagentsSvc: () => sub,
    agentOf: (id) => (String(id) === 'child-1' ? child : String(id) === 'main' ? { id: 'main' } : null),
    rootAgentOf: (ag) => (ag && String(ag.id || '').startsWith('main') ? ag : { id: 'main' }),
    isRuntimeRoot: (ag) => !!(ag && String(ag.id) === 'main'),
    cwdOf: () => ROOT,
    rootHintFor: () => '',
    resolveRootInfo: () => ({ root: ROOT, source: 'arg', inferred: false }),
    resolveRoot: () => ROOT,
    resolveProfile: (root, requested) => {
      const want = requested === undefined || requested === null ? '' : String(requested)
      if (want !== '' && want !== profile.id) return { profile, unknown: want, ids: [profile.id], table: { standard: profile } }
      return { profile, unknown: '', ids: [profile.id], table: { standard: profile } }
    },
    profileTable: () => ({ standard: profile }),
    currentProfileId: () => profile.id,
    reqMode: () => ({ mode: 'enforce', raw: '', known: true }),
    providerNames: () => ['spawn'],
    defaultProvider: () => 'spawn',
    providerDiagnostics: () => 'provider=spawn',
    markActive: () => true,
    afterSpawn: () => {},
    storeSave: () => true,
    expectReadonly: () => true,
    readonlyApplied: new Set(),
    derivedGuards: new Map(),
    requirementStateText: (x) => `需求门:${x.state}`,
  }
  const api = createSpawnTool({ ctx: { get: () => null }, cfg: {}, rt })
  const exec = { agent: { id: 'main', session: { header: {} } }, signal: new AbortController().signal }
  return { api, rt, exec, slot, calls, restrictions, guards, bindings, child }
}

test('spawn:startActivation 必须是扁平 spec,且 cwd/name/parent 在顶层', async () => {
  const h = makeEnv()
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: '实现订单' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(res.transport, 'subagent')
  assert.equal(res.agentId, 'child-1')
  const spec = h.calls.startActivation[0]
  assert.equal(spec.parent.id, 'main')
  assert.equal(spec.cwd, ROOT)
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, 'be')
  assert.equal(spec.delivery, 'parent')
  assert.equal(spec.request, undefined, '不能再套旧 rc.3 的 request 包装')
  assert.ok(Array.isArray(spec.prompt) && spec.prompt[0].type === 'text')
  assert.match(spec.prompt[0].text, /BE 人格/)
  assert.match(spec.prompt[0].text, /实现订单/)
  assert.ok(spec.signal && typeof spec.signal.aborted === 'boolean')
  assert.equal(h.bindings[0][2].channel, 'subagent')
  assert.equal(h.slot.roleAgents.be.agentId, 'child-1')
})

test('spawn:agentOptions 放顶层;provider 支持时生效', async () => {
  const h = makeEnv()
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x', model: 'deepseek-pro', reasoningEffort: 'high' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.deepEqual(h.calls.startActivation[0].agentOptions, { model: 'deepseek-pro', reasoningEffort: 'high' })
  assert.match(res.agentOptionsApplied, /deepseek-pro/)
})

test('spawn:只读角色逐名 restrict + guard,回执自证', async () => {
  const h = makeEnv()
  const res = await h.api.spawnRole({ a: { role: 'qa', prompt: '验收' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(res.readonly, true)
  assert.equal(h.restrictions.length > 0, true)
  assert.ok(h.restrictions.some((r) => r.deny && r.deny.includes('write')))
  assert.ok(h.restrictions.some((r) => r.deny && r.deny.includes('relay_spawn')))
  assert.equal(h.guards.length, 1)
  assert.equal(res.readonlyRestriction, true)
  assert.equal(res.derivedGuard, true)
})

test('需求门:主会话放行留痕(bypassed),非主会话 deferred', async () => {
  const h = makeEnv({ requirement: { state: 'requirement_pending', locked: true, doc: { chars: 1 }, approval: null, digestWas: '', digestNow: '' } })
  const byMain = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(byMain.status, 'spawned')
  assert.equal(byMain.bypassed, true)
  assert.ok(h.calls.ledgers.some((r) => /未确认即派活/.test(r.status)))

  const h2 = makeEnv({ requirement: { state: 'requirement_pending', locked: true, doc: { chars: 1 }, approval: null, digestWas: '', digestNow: '' }, callerRole: 'pm' })
  h2.rt.isRuntimeRoot = () => false
  h2.rt.roles.callerReadonly = () => ({ readonly: false, role: 'pm', root: ROOT, readonlyBasis: 'binding' })
  const byRole = await h2.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: { agent: { id: 'role-pm', session: {} } } })
  assert.equal(byRole.status, 'deferred')
  assert.equal(byRole.requirement.state, 'requirement_pending')
})

test('profile/force 只有协调者或主会话能用', async () => {
  const h = makeEnv({ callerRole: 'pm' })
  h.rt.isRuntimeRoot = () => false
  h.rt.roles.callerReadonly = () => ({ readonly: false, role: 'pm', root: ROOT, readonlyBasis: 'binding' })
  const exec = { agent: { id: 'role-pm', session: {} } }
  // pm 是协调者:允许
  const ok = await h.api.spawnRole({ a: { role: 'be', prompt: 'x', profile: 'standard' }, exec })
  assert.equal(ok.status, 'spawned')
  // 非协调者角色:拒绝(普通派活与 force 都拒绝;force 不再单独报 force_denied)
  h.rt.roles.callerReadonly = () => ({ readonly: false, role: 'be', root: ROOT, readonlyBasis: 'binding' })
  h.rt.roles.roleSlotOfAgent = () => ({ root: ROOT, role: 'be' })
  const plainDenied = await h.api.spawnRole({ a: { role: 'arch', prompt: 'x' }, exec: { agent: { id: 'role-be', session: {} } } })
  assert.equal(plainDenied.status, 'spawn_denied')
  const denied = await h.api.spawnRole({ a: { role: 'arch', prompt: 'x', force: true }, exec: { agent: { id: 'role-be', session: {} } } })
  assert.equal(denied.status, 'spawn_denied')
  assert.equal(denied.callerRole, 'be')
})

test('任务板:先建任务,派成功后 reassign 给子会话', async () => {
  const h = makeEnv()
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: '实现', writeScopes: ['src/backend'] }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(h.calls.createTask.length, 1)
  assert.deepEqual(h.calls.createTask[0].writeScopes, ['src/backend'])
  assert.equal(h.calls.assign.length, 1)
  assert.equal(h.calls.assign[0].owner, 'child-1')
  assert.equal(res.taskBoard.taskId, 'task-1')
  assert.equal(res.taskBoard.assigned, true)
  assert.match(h.calls.startActivation[0].prompt[0].text, /任务板/)
})

test('DUPLICATE_AGENT_NAME:换项目后缀/自动名重试', async () => {
  let n = 0
  const h = makeEnv()
  h.rt.subagentsSvc = () => ({
    async startActivation(spec) {
      h.calls.startActivation.push(spec)
      n += 1
      if (n === 1) {
        const e = new Error('dup')
        e.code = 'DUPLICATE_AGENT_NAME'
        throw e
      }
      return { childId: 'child-1', name: spec.name, messageId: 'm' }
    },
    getProvider: () => ({ name: 'spawn', capabilities: { agentOptions: true } }),
    interrupt: () => {},
  })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(h.calls.startActivation.length, 2)
  assert.ok(h.calls.startActivation[1].name)
  assert.match(res.nameFallback || '', /alias|auto/)
})

test('startActivation 抛错:如实回 status=error,不谎报成功', async () => {
  const h = makeEnv()
  const e = new Error('parent not live')
  e.code = 'UNAUTHORIZED'
  h.rt.subagentsSvc = () => ({
    async startActivation() { throw e },
    getProvider: () => ({ name: 'spawn', capabilities: { agentOptions: true } }),
    interrupt: () => {},
  })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(res.status, 'error')
  assert.match(res.note, /parent not live/)
  assert.ok(Array.isArray(res.nextActions))
})

test('spawn 失败:进程内版本/磁盘版本不一致时,回执明确提示重启', async () => {
  const h = makeEnv({ throwActivation: new TypeError("Cannot read properties of undefined (reading 'id')") })
  h.rt.versionState = () => ({
    loaded: '0.0.4', disk: '0.0.5', error: '', mismatch: true, unverifiable: false,
    build: { loaded: 'aaaa', disk: 'bbbb', changed: true },
  })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(res.status, 'error')
  assert.equal(res.version, '0.0.4')
  assert.equal(res.versions.mismatch, true)
  assert.match(res.note, /重启 DSH/)
  assert.match(res.note, /lib\/ 源码已变化/)
  const text = h.api.tool.output.render({ role: 'be' }, res)[0].text
  assert.match(text, /版本不一致/)
  assert.match(text, /lib\/ 源码已变/)
})

test('spawn 成功:项目级 stats.spawns 递增(不再恒 0)', async () => {
  const h = makeEnv()
  assert.equal(Number(h.slot.stats.spawns || 0), 0)
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(h.slot.stats.spawns, 1)
  assert.equal(res.version, '0.0.4')
})
