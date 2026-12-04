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
/** 任务板里的既有任务(项目标签与 createTask 写入口径一致,走 description 前缀)。 */
function boardTask(over = {}) {
  const project = over.project === undefined ? 'f:/fake/project' : String(over.project)
  return Object.assign({
    id: 'task-x', revision: 1, subject: '既有任务', status: 'pending', ready: true,
    blockedBy: [], writeScopes: [], writeScopeWarnings: [],
    description: `[dsh-dev-workflow:project=${project}] 描述`,
  }, over)
}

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
  const errors = []
  const warnings = []
  const expected = []
  const bindings = []
  const calls = { startActivation: [], createTask: [], assign: [], interrupt: [], ledgers: [], listTasks: 0 }
  const boardHealth = { listFailures: 0, lastError: '' }
  /**
   * 假 tools 服务:`ready=false` 时 restrict/guard 都抛错 → 用一次真实的“两层都失败”。
   * 这是 WP-03/B-03 的关键注入点(不碰真实工作区/宿主)。
   */
  const tools = {
    ready: opts.toolsReady !== false,
    restrict(filter) {
      if (!tools.ready) throw new Error('tools service not ready')
      restrictions.push(filter)
      return () => {}
    },
    guard(fn) {
      if (!tools.ready) throw new Error('tools service not ready')
      guards.push(fn)
      return () => {}
    },
  }
  const child = {
    id: 'child-1',
    ctx: {
      get: (n) => (n === 'tools' ? tools : null),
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
    readActive: () => ({
      exists: false, off: false, stateName: '', profile: '',
      // 0.3.1:写隔离项目级覆盖(缺省空 = 不覆盖档案)
      writeIsolation: opts.activeWriteIsolation || '',
    }),
    evaluateRequirement: () => opts.requirement || ({ state: 'confirmed', locked: false, doc: { chars: 1 }, approval: null, digestWas: '', digestNow: '' }),
    requirementFilePath: () => 'docs/workflow/项目经理.md',
    gatedRoles: () => ['be'],
    isSuppressed: () => false,
  }
  const teamBoard = {
    enabled: () => opts.teamEnabled !== false,
    unavailableReason: () => opts.teamReason || 'stub: Team 未启用',
    async createTask(rootAgent, spec) {
      calls.createTask.push(spec)
      return { task: { id: 'task-1', revision: 1 } }
    },
    async assign(rootAgent, task, owner) {
      calls.assign.push({ task, owner })
      return { ok: true, task: Object.assign({}, task, { ownerId: owner, revision: 2 }) }
    },
    async drop() { return true },
    // 任务板现有任务:用于 blockedBy 依赖与 writeScopes 冲突检测(测试数据,不碰真实 Team)。
    list() {
      calls.listTasks += 1
      if (opts.listFails) {
        boardHealth.listFailures += 1
        boardHealth.lastError = String(opts.listFails)
        return []
      }
      return Array.isArray(opts.tasks) ? opts.tasks : []
    },
    health: () => ({ enabled: opts.teamEnabled !== false, listFailures: boardHealth.listFailures, lastError: boardHealth.lastError }),
    projectOf(task) {
      const desc = String((task && task.description) || '')
      const prefix = '[dsh-dev-workflow:project='
      const start = desc.indexOf(prefix)
      if (start === -1) return ''
      const end = desc.indexOf(']', start)
      return end === -1 ? '' : desc.slice(start + prefix.length, end)
    },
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
    expectReadonly: (childId, info) => { expected.push({ childId, info }); return true },
    readonlyApplied: new Set(),
    derivedGuards: new Map(),
    requirementStateText: (x) => `需求门:${x.state}`,
  }
  Object.assign(rt, opts.rtOver || {})
  const ctx = { get: () => null }
  if (opts.noLogger !== true) {
    ctx.logger = {
      error: (m) => errors.push(String(m)),
      warn: (m) => warnings.push(String(m)),
    }
  }
  const api = createSpawnTool({ ctx, cfg: opts.cfg || {}, rt })
  const exec = { agent: { id: 'main', session: { header: {} } }, signal: new AbortController().signal }
  return { api, rt, exec, slot, calls, restrictions, guards, bindings, child, tools, errors, warnings, expected }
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
  assert.equal(res.readonlyInstall, 'immediate')
})

test('spawn:只读 guard 是 allow-list —— 白名单放行,未知/新宿主工具默认拒绝', async () => {
  const h = makeEnv()
  await h.api.spawnRole({ a: { role: 'qa', prompt: '验收' }, exec: h.exec })
  const guard = h.guards[0]
  assert.equal(typeof guard, 'function')
  for (const name of ['read', 'read_image', 'glob', 'grep', 'skill', 'relay', 'send_message', 'list_agents',
    'session_search', 'web_search', 'web_fetch', 'job_list', 'job_output',
    'workflow_state', 'api_contract']) {
    assert.equal(guard({ name }), undefined, `白名单工具被误拦: ${name}`)
  }
  for (const name of ['write', 'edit', 'pwsh', 'bash', 'relay_spawn', 'schedule_create', 'schedule_edit',
    'terminal_open', 'terminal_send', 'univer_execute', 'subagent', 'subagent_fork', 'workflow',
    'team_task_update', 'plugin_manager', 'present', 'create_goal', 'update_goal', 'create_worktree',
    'job_kill', 'future_host_tool_not_inventoried']) {
    const msg = guard({ name })
    assert.equal(typeof msg, 'string', `未知/副作用工具必须默认拒绝: ${name}`)
    assert.match(msg, /只读/, name)
  }
})

test('spawn:只读例外逃生口由显式配置提供(cfg / profiles.json 口径),默认不放行', async () => {
  const plain = makeEnv()
  await plain.api.spawnRole({ a: { role: 'qa', prompt: 'x' }, exec: plain.exec })
  assert.equal(typeof plain.guards[0]({ name: 'schedule_create' }), 'string', '默认不能放行例外工具')
  assert.deepEqual(plain.warnings, [], '默认不应有例外逃生口告警')

  const h = makeEnv({
    cfg: { readonlyUnsafeAllow: ['schedule_create'] },
    rtOver: { readonlyUnsafeAllow: () => ['schedule_list'] },
  })
  const res = await h.api.spawnRole({ a: { role: 'qa', prompt: 'x' }, exec: h.exec })
  const guard = h.guards[0]
  assert.equal(guard({ name: 'schedule_create' }), undefined, 'cfg 显式列出的工具应放行')
  assert.equal(guard({ name: 'schedule_list' }), undefined, 'profiles.json getter 显式列出的工具应放行')
  assert.match(guard({ name: 'write' }), /只读/, '例外不能变成整类放行')
  assert.deepEqual(res.readonlyUnsafeAllow, ['schedule_create', 'schedule_list'])
  assert.ok(h.warnings.some((m) => /例外|逃生口/.test(m)), '启用例外必须告警')
  assert.ok(!h.restrictions.some((r) => r.deny.includes('schedule_create')), '例外工具不能被 restrict 再收走')
})

test('spawn:B-03 两层都失败 → 不记账 + readonlyInstall=failed;agent/created 重试成功后才记账', async () => {
  const h = makeEnv({ toolsReady: false })
  const res = await h.api.spawnRole({ a: { role: 'qa', prompt: '验收' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(res.readonly, true)
  assert.equal(res.readonlyRestriction, false)
  assert.equal(res.derivedGuard, false)
  assert.equal(res.readonlyInstall, 'failed')
  assert.equal(h.rt.readonlyApplied.has('child-1'), false, '两层都失败时不能记账')
  assert.equal(h.expected.length, 1, '必须保留 childId/信息供 agent/created 重试')
  assert.equal(h.expected[0].childId, 'child-1')
  assert.equal(res.readonlyRetry.applied, false)
  assert.equal(res.readonlyRetry.attempts, 1)
  assert.ok(res.readonlyRetry.lastError, '失败必须带原因')
  assert.ok(h.errors.some((m) => /只读加固/.test(m) && /child-1/.test(m)), '必须 logger.error,不能静默')

  const text = h.api.tool.output.render({ role: 'qa' }, res)[0].text
  assert.match(text, /只读加固失败/)
  assert.match(text, /只读边界:allow-list/)
  assert.match(text, /未知工具默认拒绝/)
  assert.match(text, /只读重试/)
  assert.match(text, /白名单/)

  // 模拟 agent/created 重试:工具面就绪后同样的 info 再装一次必须真的执行,不能因 already 跳过。
  h.tools.ready = true
  const retried = h.api.applyReadonlyTo(h.child, h.expected[0].info)
  assert.equal(retried.ok, true, JSON.stringify(retried))
  assert.equal(h.rt.readonlyApplied.has('child-1'), true, '重试成功后必须记账')
  assert.equal(res.readonlyRetry.applied, true, '回执里的重试状态要能反映成功')
  assert.ok(res.readonlyRetry.attempts >= 2)
  assert.equal(h.guards.length, 1)

  const again = h.api.applyReadonlyTo(h.child, h.expected[0].info)
  assert.equal(again.ok, true)
  assert.equal(again.already, true)
  assert.equal(h.guards.length, 1, '已经成功之后不重复挂 guard')
})

test('spawn:deferred 窗口保留重试信息(次数/最后错误/是否已应用)', async () => {
  const h = makeEnv()
  h.rt.agentsSvc = () => ({ get: () => null })
  const res = await h.api.spawnRole({ a: { role: 'qa', prompt: 'x' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(res.readonlyInstall, 'deferred')
  assert.equal(res.readonlyRetry.deferred, true)
  assert.equal(res.readonlyRetry.attempts, 0)
  assert.equal(res.readonlyRetry.applied, false)
  assert.equal(h.expected.length, 1, 'deferred 必须进 pending 重试队列')
  assert.equal(h.rt.readonlyApplied.has('child-1'), false)
  const text = h.api.tool.output.render({ role: 'qa' }, res)[0].text
  assert.match(text, /deferred|补装/)
  assert.match(text, /只读边界:allow-list/)

  // deferred 窗口里的重试必须累计 attempts / lastError,并与回执共享同一份状态。
  const failed = h.api.applyReadonlyTo(h.child, h.expected[0].info)
  assert.equal(failed.ok, false)
  assert.ok(Number(res.readonlyRetry.attempts) >= 1, '重试次数要记录进回执状态')
  assert.ok(res.readonlyRetry.lastError, '最后错误要记录进回执状态')
  assert.equal(res.readonlyRetry.applied, false)
})

test('spawn:没有 logger 服务时,两层失败的原因必须进回执(不静默)', async () => {
  const h = makeEnv({ toolsReady: false, noLogger: true })
  const res = await h.api.spawnRole({ a: { role: 'qa', prompt: 'x' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(res.readonlyInstall, 'failed')
  assert.match(res.readonlyRestrictionWhy, /restrict/)
  assert.match(res.derivedGuardWhy, /tools service not ready/)
  assert.match(res.readonlyRetry.lastError, /两层都失败/)
  assert.equal(res.derivedGuard, false)
})

test('spawn:restrict 继续逐名收走已知写/派生工具(扩展新宿主工具面,不回退)', async () => {
  const h = makeEnv()
  await h.api.spawnRole({ a: { role: 'qa', prompt: 'x' }, exec: h.exec })
  const denied = [...new Set(h.restrictions.flatMap((r) => (r.deny || [])))]
  for (const name of ['write', 'edit', 'apply_patch', 'pwsh', 'bash', 'relay_spawn',
    'schedule_create', 'schedule_edit', 'team_task_update', 'plugin_manager', 'present',
    'create_worktree', 'job_kill', 'subagent', 'workflow']) {
    assert.ok(denied.includes(name), `restrict 没有收走 ${name}`)
  }
})


test('需求门:主会话放行留痕(bypassed),非主会话 deferred', async () => {
  const h = makeEnv({ requirement: { state: 'requirement_pending', locked: true, doc: { chars: 1 }, approval: null, digestWas: '', digestNow: '' } })
  // D-1:主会话默认不再放行,必须先显式 bypass=true
  const denied = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(denied.status, 'bypass_required')
  assert.match(String(denied.note), /bypass=true/)
  assert.equal(h.calls.startActivation.length, 0)
  const byMain = await h.api.spawnRole({ a: { role: 'be', prompt: 'x', bypass: true }, exec: h.exec })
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

test('M-06:建任务时把角色写进 spec.role(供任务板打 role 标签,按角色回写完成)', async () => {
  const h = makeEnv()
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: '做后端' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(h.calls.createTask.length, 1)
  assert.equal(h.calls.createTask[0].role, 'be')
  // 项目根继续写归一后的值(B-10);role 与 project 同时存在
  assert.equal(h.calls.createTask[0].project, 'f:/fake/project')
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

test('B-05:归档项目拒绝 relay_spawn(不派活、不绑定、不建任务)', async () => {
  const h = makeEnv({ slot: { archivedAt: '2026-12-01 10:00:00' } })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(res.status, 'archived')
  assert.equal(res.archivedAt, '2026-12-01 10:00:00')
  assert.match(String(res.note), /归档/)
  assert.match(String(res.note), /kickoff/)
  assert.equal(h.calls.startActivation.length, 0, '归档后不得派出子会话')
  assert.equal(h.bindings.length, 0, '归档后不得绑定角色')
  assert.equal(h.calls.createTask.length, 0, '归档后不得建任务')
})

test('B-10:任务板建任务带项目标签(project=root)', async () => {
  const h = makeEnv()
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(h.calls.createTask.length, 1)
  assert.equal(h.calls.createTask[0].project, 'f:/fake/project', '任务标签写归一后的根')
})

test('M-08:悬空绑定自动重绑(live 绑定仍回 exists)', async () => {
  const dead = makeEnv({
    slot: { roleAgents: { be: { role: 'be', agentId: 'old-dead', memberName: 'be-old', at: 'T', readonly: false } } },
  })
  const res = await dead.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: dead.exec })
  assert.equal(res.status, 'spawned', '宿主不认识旧 agent → 允许自动重绑,不再要求 force')
  assert.equal(res.reboundFrom, 'old-dead')
  assert.equal(res.reboundReason, 'agent-not-found')
  assert.match(String(res.note), /自动重绑/)

  const live = makeEnv({
    slot: { roleAgents: { be: { role: 'be', agentId: 'child-1', memberName: 'be-live', at: 'T', readonly: false } } },
  })
  const exists = await live.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: live.exec })
  assert.equal(exists.status, 'exists', '宿主仍认识该 agent 时保持幂等')
})

test('B-21/B-25:profile= 默认单次不落盘;setProfile=true 才交给 afterSpawn 落盘', async () => {
  const seen = []
  const h = makeEnv({
    rtOver: { afterSpawn: (slot, profile, root, a) => { seen.push({ profileId: profile.id, a }) } },
  })
  const single = await h.api.spawnRole({ a: { role: 'be', prompt: 'x', profile: 'standard' }, exec: h.exec })
  assert.equal(single.status, 'spawned')
  assert.equal(single.profilePersisted, false)
  assert.equal(single.profileApplied, 'single')
  assert.match(String(single.note), /仅本次派活生效/)
  assert.equal(seen[0].a.setProfile, undefined)

  const persisted = await h.api.spawnRole({
    a: { role: 'arch', prompt: 'y', profile: 'standard', setProfile: true }, exec: h.exec,
  })
  assert.equal(persisted.profilePersisted, 'standard')
  assert.equal(persisted.profileApplied, undefined)
  assert.match(String(persisted.note), /项目档案已切到/)
})

// ── D-11 / M-04:任务依赖(blockedBy)与写作用域(writeScopes)预检 ──────────────

test('D-11 blockedBy:依赖未完成默认只警告,照常派活;建任务带 blockedBy', async () => {
  const h = makeEnv({ tasks: [
    boardTask({ id: 'task-9', status: 'pending', subject: '前置任务' }),
    boardTask({ id: 'task-10', status: 'in_progress', subject: '另一前置' }),
    boardTask({ id: 'task-8', status: 'completed', subject: '已完成' }),
  ] })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: '实现', blockedBy: ['task-9', 'task-10', 'task-8'] }, exec: h.exec,
  })
  assert.equal(res.status, 'spawned', '默认(不 enforce)必须照常派活')
  assert.deepEqual(res.blockedByPending, [
    { id: 'task-9', status: 'pending' },
    { id: 'task-10', status: 'in_progress' },
  ])
  assert.equal(res.blockedByUnavailable, undefined)
  assert.match(String(res.note), /默认只警告/)
  assert.match(String(res.note), /enforce=true/)
  assert.equal(h.calls.startActivation.length, 1)
  assert.deepEqual(h.calls.createTask[0].blockedBy, ['task-9', 'task-10', 'task-8'],
    'blockedBy 原样透传给任务板(含已完成项)')
  const text = h.api.tool.output.render({ role: 'be' }, res)[0].text
  assert.match(text, /task-9/)
  assert.match(text, /默认只警告/)
})

test('D-11 blockedBy:enforce=true 依赖未完成 → status=blocked,不建任务/不派活', async () => {
  const h = makeEnv({ tasks: [boardTask({ id: 'task-9', status: 'pending' })] })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: '实现', blockedBy: ['task-9', 'task-missing'], enforce: true }, exec: h.exec,
  })
  assert.equal(res.status, 'blocked')
  assert.deepEqual(res.blockedByPending, [
    { id: 'task-9', status: 'pending' },
    { id: 'task-missing', status: 'missing' },
  ], '找不到的依赖按 missing 算未完成')
  assert.match(String(res.note), /enforce=true/)
  assert.match(String(res.note), /前置任务/)
  assert.ok(Array.isArray(res.nextActions) && res.nextActions.some((s) => /完成|去掉 enforce/.test(s)))
  assert.equal(h.calls.createTask.length, 0, '硬拦时不得建任务')
  assert.equal(h.calls.startActivation.length, 0, '硬拦时不得派活')
  assert.equal(h.bindings.length, 0, '硬拦时不得绑定角色')
  const text = h.api.tool.output.render({ role: 'be' }, res)[0].text
  assert.match(text, /blocked/)
})

test('D-11 blockedBy:依赖全部已完成 → 放行且无告警', async () => {
  const h = makeEnv({ tasks: [boardTask({ id: 'task-9', status: 'completed' })] })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x', blockedBy: ['task-9'] }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(res.blockedByPending, undefined)
  assert.deepEqual(h.calls.createTask[0].blockedBy, ['task-9'])
  assert.ok(!/默认只警告/.test(String(res.note)), '依赖已完成时不应出现警告')
})

test('D-11 任务板不可用(Team 未启用):不因依赖/写作用域拒绝,回执注明 unavailable', async () => {
  const h = makeEnv({ teamEnabled: false })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: 'x', blockedBy: ['task-9'], writeScopes: ['src/api'] }, exec: h.exec,
  })
  assert.equal(res.status, 'spawned', '任务板不可用时无数据可查,不得拒绝派活')
  assert.match(String(res.blockedByUnavailable), /未启用|stub/)
  assert.match(String(res.writeScopeUnavailable), /未启用|stub/)
  assert.match(String(res.note), /任务板不可用/)
  assert.equal(h.calls.createTask.length, 0, 'Team 未启用时不建任务')
  assert.equal(h.calls.startActivation.length, 1)
})

test('D-11 任务板 list 失败:按不可用降级(不误拦),原因进回执', async () => {
  const h = makeEnv({ listFails: 'TEAM_TASKS_UNAVAILABLE' })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x', blockedBy: ['task-9'] }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.match(String(res.blockedByUnavailable), /TEAM_TASKS_UNAVAILABLE/)
  assert.equal(h.calls.startActivation.length, 1)
})

test('D-11 writeScopes:与同项目未完成任务的写作用域重叠 → 默认只警告,照常派活', async () => {
  const h = makeEnv({ tasks: [
    boardTask({ id: 'task-2', status: 'in_progress', subject: 'BE 改 API', writeScopes: ['src/api'] }),
    boardTask({ id: 'task-3', status: 'completed', subject: '已完成的 BE', writeScopes: ['src/api'] }),
    boardTask({ id: 'task-4', status: 'pending', subject: '别的项目', project: 'f:/fake/other', writeScopes: ['src/api'] }),
  ] })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: '实现', writeScopes: ['src/api/v2'] }, exec: h.exec,
  })
  assert.equal(res.status, 'spawned', '默认(不 enforce)必须照常派活')
  assert.deepEqual(res.writeScopeConflicts, [
    { taskId: 'task-2', subject: 'BE 改 API', scopes: ['src/api/v2'], withScopes: ['src/api'] },
  ], '只报同项目、未完成、前缀重叠的任务')
  assert.match(String(res.note), /默认只警告/)
  assert.match(String(res.note), /enforce=true/)
  assert.equal(h.calls.startActivation.length, 1)
})

test('D-11 writeScopes:enforce=true 冲突 → status=write_scope_conflict,不建任务/不派活', async () => {
  const h = makeEnv({ tasks: [boardTask({ id: 'task-2', status: 'pending', subject: 'BE', writeScopes: ['src/api'] })] })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: '实现', writeScopes: ['src/api'], enforce: true }, exec: h.exec,
  })
  assert.equal(res.status, 'write_scope_conflict')
  assert.deepEqual(res.writeScopeConflicts, [
    { taskId: 'task-2', subject: 'BE', scopes: ['src/api'], withScopes: ['src/api'] },
  ])
  assert.match(String(res.note), /写作用域/)
  assert.ok(Array.isArray(res.nextActions) && res.nextActions.some((s) => /writeScopes|完成/.test(s)))
  assert.equal(h.calls.createTask.length, 0, '硬拦时不得建任务')
  assert.equal(h.calls.startActivation.length, 0, '硬拦时不得派活')
  const text = h.api.tool.output.render({ role: 'be' }, res)[0].text
  assert.match(text, /write_scope_conflict/)
})

test('D-11 writeScopes:不重叠放行(路径边界/跨项目/已完成都不算冲突)', async () => {
  const h = makeEnv({ tasks: [
    boardTask({ id: 'task-2', status: 'in_progress', writeScopes: ['src/api'] }),
    boardTask({ id: 'task-3', status: 'pending', project: 'f:/fake/other', writeScopes: ['src/api'] }),
    boardTask({ id: 'task-4', status: 'completed', writeScopes: ['src/api'] }),
  ] })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: 'x', writeScopes: ['src/apix', 'src/web'] }, exec: h.exec,
  })
  assert.equal(res.status, 'spawned')
  assert.equal(res.writeScopeConflicts, undefined)
  assert.equal(res.writeScopeUnavailable, undefined)
  assert.ok(!/写作用域冲突/.test(String(res.note)))
  assert.deepEqual(h.calls.createTask[0].writeScopes, ['src/apix', 'src/web'], 'writeScopes 继续透传任务板')
})

// ── 0.3.1 / D-26:写隔离档位(L0 冲突预检默认值 + 回执 + 绑定 scopes) ────────────

test('0.3.1 warn(默认):回执 writeIsolationMode=warn;writeScopes 写进角色绑定', async () => {
  const h = makeEnv()
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: '实现', writeScopes: ['src/api', ' src\\web/ '] }, exec: h.exec,
  })
  assert.equal(res.status, 'spawned')
  assert.equal(res.writeIsolationMode, 'warn', '旧项目默认必须保持 warn')
  assert.deepEqual(res.writeIsolationScopes, ['src/api', 'src/web'], 'scope 归一后回执')
  assert.deepEqual(h.slot.roleAgents.be.writeScopes, ['src/api', 'src/web'], 'L1 运行期守卫靠绑定里的 scopes')
  assert.equal(h.slot.roleAgents.be.writeIsolation, 'warn')
  const text = h.api.tool.output.render({ role: 'be' }, res)[0].text
  assert.match(text, /写隔离:warn/)
  assert.match(text, /writeScopes=src\/api, src\/web/)
})

test('0.3.1 enforce:写作用域重叠默认硬拦(不需要显式 enforce);回执可复核', async () => {
  const h = makeEnv({
    profile: makeProfile({ writeIsolation: 'enforce' }),
    tasks: [boardTask({ id: 'task-2', status: 'pending', subject: 'BE', writeScopes: ['src/api'] })],
  })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: '实现', writeScopes: ['src/api'] }, exec: h.exec,
  })
  assert.equal(res.status, 'write_scope_conflict', 'enforce 模式默认硬拦')
  assert.equal(res.enforce, true)
  assert.equal(res.writeIsolationMode, 'enforce')
  assert.match(String(res.note), /生效写隔离=enforce/)
  assert.match(String(res.note), /enforce=false/)
  assert.equal(h.calls.createTask.length, 0)
  assert.equal(h.calls.startActivation.length, 0)
  assert.equal(h.bindings.length, 0)
  const text = h.api.tool.output.render({ role: 'be' }, res)[0].text
  assert.match(text, /写隔离:enforce/)
})

test('0.3.1 enforce + 显式 enforce=false:降级为警告,照常派活', async () => {
  const h = makeEnv({
    profile: makeProfile({ writeIsolation: 'enforce' }),
    tasks: [boardTask({ id: 'task-2', status: 'pending', subject: 'BE', writeScopes: ['src/api'] })],
  })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: '实现', writeScopes: ['src/api'], enforce: false }, exec: h.exec,
  })
  assert.equal(res.status, 'spawned', '显式 enforce=false 必须能放行')
  assert.equal(res.writeIsolationMode, 'enforce')
  assert.deepEqual(res.writeScopeConflicts.map((c) => c.taskId), ['task-2'])
  assert.match(String(res.note), /仅警告|默认只警告/)
  assert.equal(h.calls.createTask.length, 1)
  assert.equal(h.calls.startActivation.length, 1)
})

test('0.3.1 项目级 .active writeIsolation=enforce 覆盖档案 warn', async () => {
  const h = makeEnv({
    profile: makeProfile({ writeIsolation: 'warn' }),
    activeWriteIsolation: 'enforce',
    tasks: [boardTask({ id: 'task-2', status: 'pending', writeScopes: ['src/api'] })],
  })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: '实现', writeScopes: ['src/api'] }, exec: h.exec,
  })
  assert.equal(res.status, 'write_scope_conflict')
  assert.equal(res.writeIsolationMode, 'enforce')
})

test('0.3.1 enforce + 未传 writeScopes:照常派活,但回执警告运行期会被拒', async () => {
  const h = makeEnv({ profile: makeProfile({ writeIsolation: 'enforce' }) })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: '实现' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(res.writeIsolationMode, 'enforce')
  assert.deepEqual(res.writeIsolationScopes, [])
  assert.match(String(res.writeIsolationWarning), /no_write_scope/)
  assert.match(String(res.note), /writeScopes=\(未登记\)/)
  assert.deepEqual(h.slot.roleAgents.be.writeScopes, [])
})

test('0.3.1 enforce 只改写冲突默认值:blockedBy 仍按 D-11 默认只警告', async () => {
  const h = makeEnv({
    profile: makeProfile({ writeIsolation: 'enforce' }),
    tasks: [boardTask({ id: 'task-9', status: 'pending' })],
  })
  const res = await h.api.spawnRole({
    a: { role: 'be', prompt: '实现', blockedBy: ['task-9'] }, exec: h.exec,
  })
  assert.equal(res.status, 'spawned', '依赖检查的默认值不在本次改动范围')
  assert.equal(res.writeIsolationMode, 'enforce')
  assert.deepEqual(res.blockedByPending, [{ id: 'task-9', status: 'pending' }])
  assert.match(String(res.note), /前置任务未完成/)
  assert.equal(h.calls.startActivation.length, 1)
})

// ── 0.3.2 需求轮次:未批准当前轮时旧角色也不能接活;批准后旧绑定自动重绑 ──────

test('0.3.2 需求轮次:第 2 轮未批准时,已绑定/已入场的 @be 也拦(不再 entered/bound 免检)', async () => {
  const requirement = {
    state: 'unregistered', locked: true, doc: { chars: 10, digest: 'd2' },
    approval: null, digestWas: '', digestNow: 'd2',
  }
  const slot = {
    requirementCycle: { id: 2, goalDigest: 'g2', goalText: '新需求', startedAt: 'T2' },
    requirement: null,
    roleAgents: { be: { role: 'be', agentId: 'child-1', memberName: 'be-live', at: 'T', readonly: false, cycleId: 1 } },
    enteredRoles: { be: 'T' },
  }
  const h = makeEnv({ requirement, slot })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: '接新活' }, exec: h.exec })
  assert.equal(res.status, 'bypass_required', '已绑定的旧角色在未批准的第 2 轮同样被拦')
  assert.equal(res.requirement.cycleId, 2)
  assert.match(String(res.note), /第2轮/)
  assert.equal(h.calls.startActivation.length, 0, '拦截必须发生在 startActivation 之前')

  const h2 = makeEnv({ requirement, slot, callerRole: 'pm' })
  h2.rt.isRuntimeRoot = () => false
  h2.rt.roles.callerReadonly = () => ({ readonly: false, role: 'pm', root: ROOT, readonlyBasis: 'binding' })
  const byRole = await h2.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: { agent: { id: 'role-pm', session: {} } } })
  assert.equal(byRole.status, 'deferred')
  assert.equal(byRole.requirement.state, 'unregistered')
  assert.equal(byRole.requirement.cycleId, 2)
  // 角色不能 bypass:传了也只当没传
  const roleBypass = await h2.api.spawnRole({ a: { role: 'be', prompt: 'x', bypass: true }, exec: { agent: { id: 'role-pm', session: {} } } })
  assert.equal(roleBypass.status, 'deferred', '角色子会话不能 bypass 需求门')
})

test('0.3.2 需求轮次:门判 approved 但批准属于旧轮 → cycle_changed,主会话仍要 bypass', async () => {
  const h = makeEnv({
    requirement: {
      state: 'approved', locked: false, approval: { digest: 'd1', at: 'T1', by: 'user', cycleId: 1 },
      doc: { chars: 10, digest: 'd2' }, digestWas: 'd1', digestNow: 'd2', restored: false,
    },
    slot: {
      requirementCycle: { id: 2, goalDigest: 'g2', goalText: '新需求', startedAt: 'T2' },
      requirement: { digest: 'd1', at: 'T1', by: 'user', cycleId: 1 },
    },
  })
  const denied = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(denied.status, 'bypass_required')
  assert.equal(denied.requirement.state, 'cycle_changed')
  assert.equal(denied.cycleChanged, true)
  assert.equal(denied.digestWas, 'd1')
  assert.equal(denied.digestNow, 'd2')
  assert.match(String(denied.note), /旧轮|上一轮|第2轮/)

  const bypassed = await h.api.spawnRole({ a: { role: 'be', prompt: 'x', bypass: true }, exec: h.exec })
  assert.equal(bypassed.status, 'spawned')
  assert.equal(bypassed.bypassed, true)
  assert.match(String(bypassed.bypassNote), /第2轮/)
  assert.ok(h.calls.ledgers.some((r) => /未确认即派活/.test(r.status) && /第2轮/.test(String(r.note))))
})

test('0.3.2 需求轮次:批准当前轮后 spawn 旧绑定 → 自动 interrupt 并重绑(无需 force)', async () => {
  const h = makeEnv({
    requirement: {
      state: 'approved', locked: false, approval: { digest: 'd2', at: 'T', by: 'user', cycleId: 2 },
      doc: { chars: 10, digest: 'd2' }, digestWas: 'd2', digestNow: 'd2', restored: false,
    },
    slot: {
      requirementCycle: { id: 2, goalDigest: 'g2', goalText: '需求B', startedAt: 'T2', approvedDigest: 'd2', approvedAt: 'T', approvedBy: 'user' },
      requirement: { digest: 'd2', at: 'T', by: 'user', cycleId: 2 },
      roleAgents: { be: { role: 'be', agentId: 'old-child', memberName: 'be-old', at: 'T', readonly: false, cycleId: 1 } },
      enteredRoles: { be: 'T' },
    },
    rtOver: {
      agentsSvc: () => ({ get: (id) => ({ id }) }),
      agentOf: (id) => ({ id }),
    },
  })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: '做新需求' }, exec: h.exec })
  assert.equal(res.status, 'spawned')
  assert.equal(res.cycle, 2)
  assert.equal(res.bindingCycle, 1)
  assert.equal(res.cycleRebound, true, '旧轮绑定视为需要重绑')
  assert.equal(res.cycleReboundFrom, 1)
  assert.equal(res.cycleReboundAgent, 'old-child')
  assert.equal(res.forceInterrupted, 'old-child')
  assert.equal(h.calls.interrupt.length, 1)
  assert.equal(h.calls.interrupt[0][0], 'old-child')
  assert.match(String(res.note), /自动重绑/)
  assert.equal(h.slot.roleAgents.be.agentId, 'child-1')
  assert.equal(h.slot.roleAgents.be.cycleId, 2, '新绑定写入当前轮')
})

test('0.3.2 需求轮次:当前轮已批准 + 绑定当前轮 + 存活 → exists(幂等)', async () => {
  const h = makeEnv({
    requirement: {
      state: 'approved', locked: false, approval: { digest: 'd2', at: 'T', by: 'user', cycleId: 2 },
      doc: { chars: 10, digest: 'd2' }, digestWas: 'd2', digestNow: 'd2', restored: false,
    },
    slot: {
      requirementCycle: { id: 2, goalDigest: 'g2', goalText: '需求B', startedAt: 'T2', approvedDigest: 'd2', approvedAt: 'T', approvedBy: 'user' },
      requirement: { digest: 'd2', at: 'T', by: 'user', cycleId: 2 },
      roleAgents: { be: { role: 'be', agentId: 'child-1', memberName: 'be-live', at: 'T', readonly: false, cycleId: 2 } },
    },
  })
  const res = await h.api.spawnRole({ a: { role: 'be', prompt: 'x' }, exec: h.exec })
  assert.equal(res.status, 'exists')
  assert.equal(res.agentId, 'child-1')
  assert.equal(res.cycle, 2)
  assert.equal(res.bindingCycle, 2)
  assert.equal(h.calls.startActivation.length, 0)
  assert.equal(h.calls.interrupt.length, 0)
})

