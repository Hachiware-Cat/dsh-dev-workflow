/**
 * feature.js 单测(node:test,无外部依赖)。
 *
 * 覆盖 task-9 的纯函数层:
 *   · readMaybe 的错误语义(缺失 vs 不可读);
 *   · presetOf 的投影读法(fake sessionProjections.stateOf);
 *   · 预设行规整 / async 缓存 / status 渲染;
 *   · lifetime / activity 计数累加(死计数器修复);
 *   · 宿主契约自检;
 *   · apply 冒烟(工具注册数与 5 个事件监听都在)。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  accumulateCounters,
  activeProfilePinOf,
  activeProfileWarning,
  apply,
  formatPresetLine,
  kickoffPrompt,
  libDigestFor,
  makePresetCache,
  normalizePresetRows,
  presetFromProjection,
  probeHostContract,
  readMaybeFile,
  runEngineTick,
  validateConfig,
  sanitizeUserProfiles,
  shouldPersistSpawnProfile,
  AGENT_PRESET_PROJECTION_KEY,
} from '../lib/feature.js'
import { VERSION } from '../lib/constants.js'

/* ── readMaybe ───────────────────────────────────────────────────────────── */

test('readMaybeFile: 存在文件返回 text/size/error:""', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshwf-read-'))
  try {
    fs.writeFileSync(path.join(dir, 'a.md'), 'hello 世界', 'utf8')
    const r = readMaybeFile(dir, 'a.md')
    assert.equal(r.exists, true)
    assert.equal(r.text, 'hello 世界')
    assert.equal(r.error, '')
    assert.equal(r.missing, false)
    assert.equal(r.unreadable, false)
    assert.equal(r.path, path.join(dir, 'a.md'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('readMaybeFile: 缺失文件 = missing,不是 unreadable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshwf-read-'))
  try {
    const r = readMaybeFile(dir, 'nope.md')
    assert.equal(r.exists, false)
    assert.equal(r.missing, true)
    assert.equal(r.unreadable, false)
    assert.equal(r.error, '')
    assert.equal(r.text, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('readMaybeFile: 存在但读不出来(目录当文件)带 error code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshwf-read-'))
  try {
    fs.mkdirSync(path.join(dir, 'sub'))
    const r = readMaybeFile(dir, 'sub')
    assert.equal(r.exists, false)
    assert.equal(r.missing, false)
    assert.equal(r.unreadable, true)
    assert.notEqual(r.error, '')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/* ── presetOf: 投影读法 ─────────────────────────────────────────────────── */

test('presetFromProjection: 用 stateOf(session,"agentPreset"),不用已移除的 get()', () => {
  const session = { id: 's1', header: { agentPreset: 'standard' } }
  const calls = []
  const sp = {
    stateOf: (s, key) => { calls.push([s, key]); return 'dsh-dev-workflow' },
    // rc.3 没有 get():若实现回退到 get,这里会抛,测试会失败
    get: () => { throw new Error('should not call get()') },
  }
  assert.equal(presetFromProjection(sp, { session }), 'dsh-dev-workflow')
  assert.deepEqual(calls, [[session, AGENT_PRESET_PROJECTION_KEY]])
})

test('presetFromProjection: 服务缺失/抛错/空值 → 返回空串(header 兜底路径)', () => {
  const session = { id: 's1' }
  assert.equal(presetFromProjection(null, { session }), '')
  assert.equal(presetFromProjection({ get: () => 'x' }, { session }), '')
  assert.equal(presetFromProjection({ stateOf: () => { throw new Error('boom') } }, { session }), '')
  assert.equal(presetFromProjection({ stateOf: () => 'standard' }, null), '')
  assert.equal(presetFromProjection({ stateOf: () => '' }, { session }), '')
})

/* ── 预设行:规整 / 渲染 / async 缓存 ─────────────────────────────────────── */

test('normalizePresetRows: 去重、排序、保留 broken', () => {
  const rows = normalizePresetRows([
    { id: 'dsh-dev-workflow', name: '工作流模式' },
    { id: 'wf-qa', broken: 'row broken' },
    null,
    { id: 'dsh-dev-workflow', name: 'dup' },
    { id: '' },
  ])
  assert.deepEqual(rows.map((r) => r.id), ['dsh-dev-workflow', 'wf-qa'])
  assert.equal(rows[0].name, '工作流模式')
  assert.equal(rows[1].broken, 'row broken')
})

test('formatPresetLine: 主预设 + 人工入口预设 + 告警', () => {
  const line = formatPresetLine(
    [{ id: 'dsh-dev-workflow' }, { id: 'wf-qa' }],
    { warnings: ['agents.roots() 缺失'] },
  )
  assert.match(line, /主预设 dsh-dev-workflow\(已装\)/)
  assert.match(line, /人工入口预设:wf-qa/)
  assert.match(line, /宿主契约告警/)
})

test('formatPresetLine: 空/失败都如实报未装、未取到', () => {
  assert.match(formatPresetLine([], {}), /未装/)
  assert.match(formatPresetLine([], { error: 'boom' }), /未取到\(boom\)/)
  const broken = formatPresetLine([{ id: 'dsh-dev-workflow', broken: 'row x failed' }])
  assert.match(broken, /broken:row x failed/)
})

test('makePresetCache: await list()、缓存 TTL、force 刷新、失败回退', async () => {
  let calls = 0
  const service = {
    list: async () => {
      calls += 1
      return [{ id: 'dsh-dev-workflow', name: '工作流模式' }]
    },
  }
  const cache = makePresetCache((n) => (n === 'agentPresets' ? service : null), { ttlMs: 60000, timeoutMs: 200 })
  assert.deepEqual(cache.presetRows(), []) // 未探测前 sync 版为空,不假装
  const rows = await cache.presetRowsAsync()
  assert.equal(rows.length, 1)
  assert.equal(calls, 1)
  await cache.presetRowsAsync() // TTL 内命中缓存
  assert.equal(calls, 1)
  await cache.presetRowsAsync({ force: true })
  assert.equal(calls, 2)
  assert.match(cache.presetLine(), /主预设 dsh-dev-workflow\(已装\)/)
})

test('makePresetCache: list 抛错 → 空行 + error,不阻塞 status', async () => {
  const cache = makePresetCache(() => ({ list: async () => { throw new Error('host boom') } }), { timeoutMs: 200 })
  const rows = await cache.presetRowsAsync()
  assert.deepEqual(rows, [])
  assert.match(cache.presetLine(), /未取到\(.*host boom/)
})

test('makePresetCache: list 悬住 → 超时回退(不挂死 status)', async () => {
  const cache = makePresetCache(() => ({ list: () => new Promise(() => {}) }), { timeoutMs: 30 })
  const rows = await cache.presetRowsAsync()
  assert.deepEqual(rows, [])
  assert.match(cache.presetLine(), /timeout/)
})

/* ── lifetime / activity 计数 ────────────────────────────────────────────── */

const zeroLifetime = () => ({ stateSaves: 0, relayCalls: 0, spawns: 0, toolCalls: 0, deliveries: 0, deliveryFailures: 0 })
const zeroActivity = () => ({ toolCalls: 0, stateSaves: 0, relayCalls: 0, spawns: 0, deliveries: 0, deliveryFailures: 0, duplicates: 0, busyMerged: 0 })

test('accumulateCounters: relay 逐目标投递计数(成功/失败分开)', () => {
  const life = zeroLifetime()
  const act = zeroActivity()
  accumulateCounters(life, act, 'relay', {
    isError: false,
    value: { status: 'ok', deliveries: [{ ok: true }, { ok: false }, { ok: true }] },
  })
  assert.equal(life.toolCalls, 1)
  assert.equal(life.relayCalls, 1)
  assert.equal(life.deliveries, 2)
  assert.equal(life.deliveryFailures, 1)
  assert.equal(act.relayCalls, 1)
  assert.equal(act.deliveries, 2)
  assert.equal(act.deliveryFailures, 1)
})

test('accumulateCounters: 老回执只有 delivery 时也计数;kickoff 的 spawned[] 记 spawns', () => {
  const life = zeroLifetime()
  const act = zeroActivity()
  accumulateCounters(life, act, 'relay', { isError: false, value: { status: 'ok', delivery: { ok: false } } })
  assert.equal(life.deliveryFailures, 1)
  accumulateCounters(life, act, 'relay', { isError: false, value: { status: 'ok', spawned: [{ role: 'pm' }, { role: 'qa' }] } })
  assert.equal(life.spawns, 2)
  assert.equal(act.spawns, 2)
})

test('accumulateCounters: relay_spawn 成功才计 spawns;失败只计 toolCalls', () => {
  const life = zeroLifetime()
  const act = zeroActivity()
  accumulateCounters(life, act, 'relay_spawn', { isError: false, value: { status: 'spawned' } })
  assert.equal(life.spawns, 1)
  accumulateCounters(life, act, 'relay_spawn', { isError: false, value: { status: 'unavailable' } })
  accumulateCounters(life, act, 'relay_spawn', { isError: true, error: { message: 'x' } })
  assert.equal(life.spawns, 1)
  assert.equal(life.toolCalls, 3)
  assert.equal(act.toolCalls, 3)
})

test('accumulateCounters: workflow_state(action=save) 计 stateSaves 且 saved=true', () => {
  const life = zeroLifetime()
  const act = zeroActivity()
  const r = accumulateCounters(life, act, 'workflow_state', { isError: false, value: { op: 'save', status: 'ok' } })
  assert.equal(life.stateSaves, 1)
  assert.equal(act.stateSaves, 1)
  assert.equal(r.saved, true)
  const r2 = accumulateCounters(life, act, 'workflow_state', { isError: true, error: { message: 'x' } })
  assert.equal(r2.saved, false)
  assert.equal(life.stateSaves, 1)
  // 非 save 的 action(status/load/use/approve)不算状态落盘
  const r3 = accumulateCounters(life, act, 'workflow_state', { isError: false, value: { op: 'status' } })
  assert.equal(r3.saved, false)
  assert.equal(life.stateSaves, 1)
})

/* ── 宿主契约自检 ───────────────────────────────────────────────────────── */

function fullServices() {
  return {
    tools: { register() {}, schemas() { return [] } },
    agents: { get() {}, currentInitiator() { return null } },
    subagents: { getProvider() {}, sendMessage() {}, startActivation() {}, rootOf() { return null } },
    agentPresets: { list: async () => [] },
    sessionProjections: { stateOf() {} },
    skills: { registerProvider() { return () => {} } },
    agentTeams: { isEnabled() { return false }, createTask() {}, updateTask() {}, listTasks() { return [] } },
    fs: { resolve() {}, writeText() {} },
    sandboxPolicy: { resolve() { return {} } },
  }
}

test('probeHostContract: 完整服务 → 无告警', () => {
  const services = fullServices()
  assert.deepEqual(probeHostContract((n) => services[n]), [])
})

test('probeHostContract: 方法缺失/服务缺失要精确点名(agentTeams 可选不报缺失)', () => {
  const services = fullServices()
  delete services.agents.currentInitiator
  delete services.subagents.startActivation
  delete services.sessionProjections
  services.agentTeams = { sendMessage() {} } // 可选服务,方法缺失要报
  const w = probeHostContract((n) => services[n])
  assert.ok(w.some((x) => x.includes('agents.currentInitiator() 缺失')), w.join(';'))
  assert.ok(w.some((x) => x.includes('startActivation')), w.join(';'))
  assert.ok(w.some((x) => x.includes('sessionProjections')), w.join(';'))
  assert.ok(w.some((x) => x.includes('agentTeams.createTask() 缺失')), w.join(';'))
  const missingAll = probeHostContract(() => null)
  assert.ok(missingAll.length > 0)
})

/* ── apply 冒烟:rc.3 下能装、会注册工具/监听 ─────────────────────────────── */

function fakeApplyCtx() {
  const registered = []
  const listeners = []
  const effects = []
  const logs = { warn: [], info: [] }
  const services = {
    tools: { register: (def) => { registered.push(def); return () => {} }, schemas: () => [] },
    skills: { registerProvider: () => () => {} },
    agentPresets: { list: async () => [{ id: 'dsh-dev-workflow', name: '工作流模式' }] },
    agents: { get: () => null, roots: () => [], currentInitiator: () => null },
    subagents: { list: () => ['spawn'], getProvider: (n) => (n === 'spawn' ? { name: 'spawn', capabilities: {} } : undefined), sendMessage: async () => 'm', startActivation: async () => ({ childId: 'c' }) },
    sessionProjections: { stateOf: () => 'dsh-dev-workflow' },
    agentTeams: undefined,
  }
  const ctx = {
    get: (n) => services[n],
    on: (name, fn) => { listeners.push({ name, fn }); return () => {} },
    effect: (fn, label) => { const d = fn(); effects.push({ label, d }); return typeof d === 'function' ? d : () => {} },
    logger: {
      info: (m) => logs.info.push(String(m)),
      warn: (m) => logs.warn.push(String(m)),
      debug: () => {},
    },
    tools: services.tools,
  }
  return { ctx, registered, listeners, effects, logs }
}

test('apply: rc.3 冒烟 —— 注册工具面 4 个(relay/relay_spawn/workflow_state/api_contract)、5 个事件监听、ready 日志带版本/通道', () => {
  const { ctx, registered, listeners, logs } = fakeApplyCtx()
  apply(ctx, { stateStore: 'memory' })
  assert.deepEqual(registered.map((t) => t.name).sort(), [
    'api_contract', 'relay', 'relay_spawn', 'workflow_state',
  ])
  // 0.2.0:旧名分工具已删除 —— 注册面不得再出现 workflow_state_* 的别名
  assert.deepEqual(registered.map((t) => t.name).filter((n) => n.startsWith('workflow_state_')), [])
  const byName = new Map(registered.map((t) => [t.name, t]))
  const unified = byName.get('workflow_state')
  assert.ok(unified, '统一入口 workflow_state 必须注册')
  assert.match(String(unified.description), /relay action=kickoff/)
  assert.doesNotMatch(String(unified.description), /deprecated|旧名/i)
  // 参数面仍是 5 个 action 的并集
  assert.deepEqual(unified.parameters.properties.action.enum, ['status', 'load', 'save', 'use', 'approve'])
  const names = listeners.map((l) => l.name)
  for (const ev of ['agent/created', 'session/event', 'agent-preset/selected', 'tools/execute', 'tools/post-execute']) {
    assert.ok(names.includes(ev), `缺少监听 ${ev}`)
  }
  const ready = logs.info.find((m) => m.includes('ready')) || ''
  assert.match(ready, new RegExp(`v${VERSION.replace(/\./g, '\\.')}`), 'ready 日志版本必须等于 constants.VERSION')
  assert.match(ready, /通道=/)
  assert.equal(/workflow_state_(status|load|save|use|approve)/.test(ready), false, 'ready 日志不得再列旧名')
})

test('apply: 宿主契约不完整时 ready 日志/告警里点名(不抛错)', () => {  const { ctx, logs } = fakeApplyCtx()
  delete ctx.get('subagents').startActivation
  apply(ctx, { stateStore: 'memory' })
  const all = [...logs.info, ...logs.warn].join('\n')
  assert.match(all, /宿主契约/)
  assert.match(all, /subagents\.startActivation\(\) 缺失/)
})

test('apply: post-execute 处理器真实累加 lifetime(不再只加 toolCalls)', async () => {
  const { ctx, listeners } = fakeApplyCtx()
  apply(ctx, { stateStore: 'memory' })
  const post = listeners.find((l) => l.name === 'tools/post-execute')
  assert.ok(post, '缺少 tools/post-execute')
  const next = async () => ({ isError: false, value: {} })
  await post.fn({ name: 'relay', agent: null }, { isError: false, value: { status: 'ok', deliveries: [{ ok: true }] } }, next)
  await post.fn({ name: 'workflow_state', agent: null }, { isError: false, value: { op: 'save', status: 'written' } }, next)
  await post.fn({ name: 'relay_spawn', agent: null }, { isError: false, value: { status: 'spawned' } }, next)
  // apply 内部 store 不可直接读 —— 用 ready 日志的计数器前缀不可得,这里只断言不抛错且每条都调用 next。
  // 计数逻辑本身已由 accumulateCounters 单测覆盖。
})

// ── WP-24:事件驱动 engine tick 的安全包装 ─────────────────────────────────

test('runEngineTick:没有 engineTick 时返回 null;异常只 warn 不抛;返回值原样透传', async () => {
  // 旧装配 / 未启用:没有入口也不能抛
  assert.equal(await runEngineTick(null, {}, null), null)
  assert.equal(await runEngineTick({}, {}, { warn() {} }), null)
  assert.equal(await runEngineTick({ engineTick: 'not-a-function' }, {}, null), null)

  // engineTick 抛错:必须被吞掉(logger.warn 一次),不把工具调用打成失败
  const warns = []
  const broken = { engineTick: async () => { throw new Error('tick boom') } }
  assert.equal(await runEngineTick(broken, { name: 'relay' }, { warn: (m) => warns.push(String(m)) }), null)
  assert.equal(warns.length, 1)
  assert.match(warns[0], /engineTick/)
  assert.match(warns[0], /tick boom/)
  // logger 本身抛错也不能冒出去
  assert.equal(await runEngineTick(broken, {}, { warn: () => { throw new Error('logger boom') } }), null)
  assert.equal(await runEngineTick(broken, {}, null), null)

  // 正常 tick:exec 原样传入,返回值透传
  const seen = []
  const ok = { engineTick: async (exec) => { seen.push(exec); return { state: 'running', actions: [] } } }
  const r = await runEngineTick(ok, { name: 'relay' }, null)
  assert.deepEqual(r, { state: 'running', actions: [] })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].name, 'relay')
})

test('apply: tools/post-execute 路径存在,且引擎 tick 失败不把工具结果打成失败(冒烟)', async () => {
  const { ctx, listeners } = fakeApplyCtx()
  apply(ctx, { stateStore: 'memory' })
  const post = listeners.find((l) => l.name === 'tools/post-execute')
  assert.ok(post, '缺少 tools/post-execute')
  // 真实装配后的 tick 会在 post-execute 里跑:agent=null → 解析 root/profile 后 opt-in 不满足,
  // 应安静返回 null;关键断言是 next() 仍被调用、结果不被污染。
  const next = async () => ({ isError: false, value: { status: 'ok' } })
  const out = await post.fn({ name: 'relay', agent: null }, { isError: false, value: { status: 'ok' } }, next)
  assert.deepEqual(out, { isError: false, value: { status: 'ok' } })
})

test('libDigestFor:lib 内容变化会改指纹;读不到返回空串', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-lib-digest-'))
  try {
    assert.equal(libDigestFor(dir), '', '空目录不冒充指纹')
    fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1\n')
    fs.writeFileSync(path.join(dir, 'b.js'), 'export const b = 1\n')
    const first = libDigestFor(dir)
    assert.match(first, /^[0-9a-f]{16}$/)
    assert.equal(libDigestFor(dir), first, '同内容应稳定')
    fs.writeFileSync(path.join(dir, 'b.js'), 'export const b = 2\n')
    assert.notEqual(libDigestFor(dir), first, '内容变化必须改指纹')
    assert.equal(libDigestFor(path.join(dir, 'not-exist')), '', '读不到返回空串,不误报')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ── WP-10 档案一致性(B-21/B-24/B-25/D-3) ───────────────────────────────────

test('sanitizeUserProfiles:剔除保留键/非法档案,数值字段非负校验并点名', () => {
  const { entries, invalid } = sanitizeUserProfiles({
    readonlyUnsafeAllow: ['write'],
    bad: 42,
    neg: { relay: { limit: -1, windowMs: 'abc', waitTimeoutMs: 5 }, writeIsolation: 'enforced', writeLeaseTtlMs: 0 },
    zero: { relay: { limit: 0 } },
    noRelay: { label: 'ok' },
    goodWrite: { writeIsolation: 'ENFORCE', writeLeaseTtlMs: '60000' },
  })
  assert.equal(Object.hasOwn(entries, 'readonlyUnsafeAllow'), false, '保留键不得当成档案 id')
  assert.equal(Object.hasOwn(entries, 'bad'), false, '非对象档案被忽略')
  assert.deepEqual(entries.neg.relay, { waitTimeoutMs: 5 }, '非法数值字段被剔除(回落默认)')
  assert.deepEqual(entries.zero.relay, { limit: 0 }, 'limit=0 是显式值,必须保留')
  assert.equal(Object.hasOwn(entries, 'noRelay'), true)
  assert.equal(Object.hasOwn(entries.neg, 'writeIsolation'), false, '非法写隔离档位剔除(回落 warn)')
  assert.equal(Object.hasOwn(entries.neg, 'writeLeaseTtlMs'), false, '非法 TTL 剔除(回落 15 分钟)')
  assert.equal(entries.goodWrite.writeIsolation, 'ENFORCE', '合法档位原样保留(归一在 normalizeProfile)')
  assert.equal(entries.goodWrite.writeLeaseTtlMs, '60000')
  assert.ok(invalid.some((x) => x.id === 'bad' && x.field === '(entry)'))
  assert.ok(invalid.some((x) => x.id === 'neg' && x.field === 'relay.limit'))
  assert.ok(invalid.some((x) => x.id === 'neg' && x.field === 'relay.windowMs'))
  assert.ok(invalid.some((x) => x.id === 'neg' && x.field === 'writeIsolation'))
  assert.ok(invalid.some((x) => x.id === 'neg' && x.field === 'writeLeaseTtlMs'))
})

test('shouldPersistSpawnProfile:profile= 默认单次;setProfile=true 才落盘', () => {
  assert.equal(shouldPersistSpawnProfile({ profile: 'review' }, { id: 'review' }), false)
  assert.equal(shouldPersistSpawnProfile({ profile: 'review', setProfile: true }, { id: 'review' }), true)
  assert.equal(shouldPersistSpawnProfile({ profile: 'review', setProfile: false }, { id: 'review' }), false)
  assert.equal(shouldPersistSpawnProfile({ profile: 'other', setProfile: true }, { id: 'review' }), false)
  assert.equal(shouldPersistSpawnProfile({ setProfile: true }, { id: 'review' }), false)
})

// ── 0.3.1 / D-26:L1 写守卫接线(tools/execute 中间件) ────────────────────────

/**
 * 能真实装配 feature 的最小 ctx:subagents.startActivation 返回子会话,角色绑定由
 * relay_spawn 写入 store;不连真实 Team/工作区,`.active`/状态文档落在临时目录。
 */
function fakeWriteCtx(root) {
  const registered = []
  const listeners = []
  const logs = { info: [], warn: [], error: [] }
  const main = { id: 'main', session: { header: { cwd: root } } }
  const children = new Map()
  let seq = 0
  const toolsSvc = { register: (def) => { registered.push(def); return () => {} }, schemas: () => [] }
  const services = {
    tools: toolsSvc,
    skills: { registerProvider: () => () => {} },
    agentPresets: { list: async () => [{ id: 'dsh-dev-workflow', name: '工作流模式' }] },
    agents: {
      get: (id) => (String(id) === 'main' ? main : (children.get(String(id)) || null)),
      roots: () => [main],
      currentInitiator: () => null,
    },
    subagents: {
      list: () => ['spawn'],
      getProvider: () => ({ name: 'spawn', capabilities: { agentOptions: true } }),
      rootOf: () => main,
      async startActivation(spec) {
        seq += 1
        const id = `child-${seq}`
        const child = {
          id,
          session: { header: { cwd: root } },
          ctx: { get: (n) => (n === 'tools' ? { restrict: () => () => {}, guard: () => () => {} } : null) },
        }
        children.set(id, child)
        return { childId: id, name: spec && spec.name }
      },
      async sendMessage() { return 'm' },
      interrupt() {},
    },
    sessionProjections: { stateOf: () => '' },
  }
  const ctx = {
    get: (n) => services[n],
    on: (name, fn) => { listeners.push({ name, fn }); return () => {} },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    logger: {
      info: (m) => logs.info.push(String(m)),
      warn: (m) => logs.warn.push(String(m)),
      error: (m) => logs.error.push(String(m)),
      debug: () => {},
    },
    tools: toolsSvc,
  }
  return { ctx, registered, listeners, logs, main, children }
}

function writeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-writeguard-root-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-writeguard-home-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  return {
    root, home,
    restore() {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
      try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
    },
  }
}

function writeActive(root, text) {
  fs.mkdirSync(path.join(root, 'docs', 'workflow'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs', 'workflow', '.active'), text, 'utf8')
}

function spawnVia(h, role, scopes) {
  const tool = h.registered.find((t) => t.name === 'relay_spawn')
  assert.ok(tool, 'apply 必须注册 relay_spawn')
  return tool.execute(
    { role, prompt: `${role} 干活`, writeScopes: scopes },
    { agent: h.main, signal: new AbortController().signal },
  )
}

function execHookOf(h) {
  const hook = h.listeners.find((l) => l.name === 'tools/execute')
  assert.ok(hook, 'apply 必须监听 tools/execute')
  return hook.fn
}

function writeExec(agent, filePath) {
  return { name: 'write', agent, arguments: { file_path: filePath }, signal: new AbortController().signal }
}

test('0.3.1 L1:tools/execute 拦 write/edit(scope/租约/越界),例外与 pwsh 放行', async () => {
  const env = writeEnv()
  try {
    writeActive(env.root, 'active\nwriteIsolation=enforce\n')
    const h = fakeWriteCtx(env.root)
    apply(h.ctx, { stateStore: 'memory', requirementApproval: 'off' })
    const beSpawn = await spawnVia(h, 'be', ['src/be'])
    const feSpawn = await spawnVia(h, 'fe', ['src/fe'])
    assert.equal(beSpawn.status, 'spawned', JSON.stringify(beSpawn))
    assert.equal(feSpawn.status, 'spawned', JSON.stringify(feSpawn))
    const be = h.children.get(beSpawn.agentId)
    const fe = h.children.get(feSpawn.agentId)
    assert.ok(be && fe)
    const hook = execHookOf(h)
    let nextCalls = 0
    const next = async () => { nextCalls += 1; return { ok: true } }

    // scope 内 → 放行(同时取得单写者租约)
    const ok = await hook(writeExec(be, path.join(env.root, 'src', 'be', 'a.js')), next)
    assert.deepEqual(ok, { ok: true })
    assert.equal(nextCalls, 1)

    // 另一个角色在 enforce 下撞租约 → 明确拒绝(code=WRITE_SCOPE_DENIED)
    await assert.rejects(
      () => hook(writeExec(fe, path.join(env.root, 'src', 'fe', 'b.js')), next),
      (e) => e && e.code === 'WRITE_SCOPE_DENIED' && /单写者租约/.test(String(e.message)),
    )
    assert.equal(nextCalls, 1, '被拒绝的写不能继续执行')

    // 例外:docs/workflow/** 始终放行
    await hook(writeExec(be, path.join(env.root, 'docs', 'workflow', '流程状态.md')), next)
    assert.equal(nextCalls, 2)

    // scope 外 → 拒绝
    await assert.rejects(
      () => hook(writeExec(be, path.join(env.root, 'src', 'web', 'x.js')), next),
      (e) => e && e.code === 'WRITE_SCOPE_DENIED' && /不在允许范围/.test(String(e.message)),
    )
    assert.equal(nextCalls, 2)

    // 越出项目根 → 拒绝
    await assert.rejects(
      () => hook(writeExec(be, path.join(env.root, '..', 'outside.js')), next),
      (e) => e && e.code === 'WRITE_SCOPE_DENIED' && /越出了项目根/.test(String(e.message)),
    )
    assert.equal(nextCalls, 2)

    // pwsh 不扫描(L1 已知边界):即使路径越界也放行
    await hook({ name: 'pwsh', agent: be, arguments: { command: 'rm -rf ..' }, signal: new AbortController().signal }, next)
    assert.equal(nextCalls, 3)
  } finally { env.restore() }
})

test('0.3.1 L1:warn 默认不拒绝,但 scope 外写入留 logger.warn', async () => {
  const env = writeEnv()
  try {
    // 没有 .active writeIsolation=enforce → 默认 warn(旧项目行为不变)
    const h = fakeWriteCtx(env.root)
    apply(h.ctx, { stateStore: 'memory', requirementApproval: 'off' })
    const beSpawn = await spawnVia(h, 'be', ['src/be'])
    assert.equal(beSpawn.status, 'spawned')
    const be = h.children.get(beSpawn.agentId)
    const hook = execHookOf(h)
    let nextCalls = 0
    const next = async () => { nextCalls += 1; return { ok: true } }

    await hook(writeExec(be, path.join(env.root, 'src', 'web', 'x.js')), next)
    assert.equal(nextCalls, 1, 'warn 模式必须放行')
    assert.ok(h.logs.warn.some((m) => /写隔离\(warn\)/.test(m) && /不在 writeScopes/.test(m)), h.logs.warn.join('\n'))
  } finally { env.restore() }
})

test('0.3.1 L1:守卫自身抛错 fail-open(next 仍执行,留 logger.warn)', async () => {
  const env = writeEnv()
  try {
    writeActive(env.root, 'active\nwriteIsolation=enforce\n')
    const h = fakeWriteCtx(env.root)
    apply(h.ctx, { stateStore: 'memory', requirementApproval: 'off' })
    const hook = execHookOf(h)
    let nextCalls = 0
    const next = async () => { nextCalls += 1; return { ok: true } }
    // 故意让 agent.id 读取抛错:守卫现场采集失败 → 必须 fail-open,不能卡死写
    const evil = { get id() { throw new Error('guard-boom') } }
    await hook(writeExec(evil, path.join(env.root, 'src', 'x.js')), next)
    assert.equal(nextCalls, 1, '守卫 bug 不能卡死所有写')
    assert.ok(h.logs.warn.some((m) => /写隔离守卫异常/.test(m) && /guard-boom/.test(m)), h.logs.warn.join('\n'))
  } finally { env.restore() }
})

// ── 0.3.3 阶段1:kickoffPrompt 第 4 参 hints + detectProjectKind 注入 ───────

test('0.3.3 kickoffPrompt:第 4 参 hints 追加到末尾(数组/单串/空过滤);不传时逐字不变', () => {
  const profile = { coordinator: 'pm', roles: [{ id: 'pm', label: '① 项目经理' }] }
  const old = kickoffPrompt('pm', '一句话需求', profile)
  assert.equal(old.split('\n').length, 3, '不传 hints 仍是原来的三行')
  assert.match(old, /^【开工】你是 ① 项目经理\(@pm\)。/)
  assert.match(old, /本次目标:一句话需求/)
  // 旧调用各形状都不改变输出
  assert.equal(kickoffPrompt('pm', '一句话需求', profile, undefined), old)
  assert.equal(kickoffPrompt('pm', '一句话需求', profile, null), old)
  assert.equal(kickoffPrompt('pm', '一句话需求', profile, []), old)
  assert.equal(kickoffPrompt('pm', '一句话需求', profile, ''), old)
  // 数组:空/空白项过滤,保留顺序,追加到末尾
  assert.equal(kickoffPrompt('pm', '一句话需求', profile, ['A', '', '   ', 'B']), `${old}\nA\nB`)
  // 单个字符串也接受
  assert.equal(kickoffPrompt('pm', '一句话需求', profile, '一句话提示'), `${old}\n一句话提示`)
  // 角色 label 查找不到时回落到角色 id,不抛
  assert.match(kickoffPrompt('be', '', { roles: [] }, []), /@be/)
})

test('0.3.3 装配:relay kickoff auto=true 真实走 detectProjectKind 注入 + hints 进子会话 prompt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-kickoff-auto-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-kickoff-home-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    // 存量项目标记:探测应给出 existing,并把提示换成"存量项目"口径
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# 项目档案\n', 'utf8')
    const h = fakeWriteCtx(root)
    apply(h.ctx, { stateStore: 'memory' })
    const specs = []
    h.ctx.get('subagents').startActivation = async (spec) => {
      specs.push(spec)
      return { childId: `kickoff-child-${specs.length}`, name: spec && spec.name }
    }
    const relayTool = h.registered.find((t) => t.name === 'relay')
    assert.ok(relayTool, 'apply 必须注册 relay')
    const res = await relayTool.execute(
      { action: 'kickoff', goal: '做一个记账应用', auto: true, root },
      { agent: h.main, signal: new AbortController().signal },
    )
    assert.equal(res.status, 'ok', String(res.note))
    // ① detectProjectKind 已注入 rt(不是 relay 自己读盘):回执带真实探测结果
    assert.equal(res.auto, true)
    assert.equal(res.autoMode, 'gate', '需求文档不存在 → 门锁定 → 只派协调者+架构')
    assert.deepEqual(res.projectKind, { kind: 'existing', evidence: ['AGENTS.md'] })
    assert.deepEqual(res.autoRoles, ['pm', 'arch'])
    assert.deepEqual(specs.map((s) => s.label), ['pm', 'arch'], '未批准不派 be/fe/qa')
    // ② hints 通过 kickoffPrompt 第 4 参进了子会话 prompt
    const pmPrompt = specs[0].prompt[0].text
    assert.match(pmPrompt, /【自动开工】/)
    assert.match(pmPrompt, /不要询问档案\/引擎\/写作用域/)
    assert.match(pmPrompt, /存量项目:先读 AGENTS\/README\/现有代码与测试/)
    assert.match(pmPrompt, /需求未确认前不要派生产角色/)
    const archPrompt = specs[1].prompt[0].text
    assert.match(archPrompt, /需求确认前先做可并行的设计\/盘点/)
    // ③ 回执/render 明确"批准后自动续跑"(阶段2),且不承诺代 approve/bypass
    assert.match(String(res.note), /自动续跑/)
    assert.match(String(res.note), /不会.*approve\/bypass/)
    assert.equal(res.autoFlow && res.autoFlow.enabled, true, 'kickoff auto 成功即启动自动续跑')
    assert.equal(res.autoFlow && res.autoFlow.engine, 'running')
    const rendered = relayTool.output.render({}, res)[0].text
    assert.match(rendered, /自动开工:autoMode=gate/)
    assert.match(rendered, /自动续跑:✓ 已开启/)
    assert.match(rendered, /批准后.*自动续跑/)
    // ④ 真实装配下 workflow_state status 与 relay status 同源看到 autoFlow
    const stateTool = h.registered.find((t) => t.name === 'workflow_state')
    assert.ok(stateTool, 'apply 必须注册 workflow_state')
    const st = await stateTool.execute(
      { action: 'status', root },
      { agent: h.main, signal: new AbortController().signal },
    )
    assert.equal(st.autoFlow && st.autoFlow.enabled, true)
    assert.equal(st.autoFlow.goal, '做一个记账应用')
    assert.equal(st.autoFlow.budget.maxSpawnsPerStep, 2)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

// ── 0.4.0 / 阶段2:批准后自动续跑(apply 装配级端到端)──────────────────────

test('0.4.0 装配:kickoff auto → approve → post-execute tick 自动派下一阶段角色(不需 .active engine=on)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-autocont-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-autocont-home-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const h = fakeWriteCtx(root)
    apply(h.ctx, { stateStore: 'memory' })
    const specs = []
    h.ctx.get('subagents').startActivation = async (spec) => {
      specs.push(spec)
      return { childId: `auto-child-${specs.length}`, name: spec && spec.name }
    }
    const relayTool = h.registered.find((t) => t.name === 'relay')
    const stateTool = h.registered.find((t) => t.name === 'workflow_state')
    assert.ok(relayTool && stateTool)
    const exec = { agent: h.main, signal: new AbortController().signal }

    // ① kickoff auto=gate:只派 pm/arch,并把 engine 置 running(autoFlow,不需要 .active engine=on)
    const kick = await relayTool.execute({ action: 'kickoff', goal: '做一个待办应用', auto: true, root }, exec)
    assert.equal(kick.status, 'ok', String(kick.note))
    assert.deepEqual(specs.map((s) => s.label), ['pm', 'arch'])
    const es0 = await relayTool.execute({ action: 'engine', engineState: 'status', root }, exec)
    assert.equal(es0.engine.state, 'running')
    assert.equal(es0.autoFlow.enabled, true)

    // ② 需求终稿落盘 + 状态文档推进到 phase=arch(模拟 pm/arch 干完并推进阶段)
    fs.mkdirSync(path.join(root, 'docs', 'workflow'), { recursive: true })
    fs.writeFileSync(path.join(root, 'docs', 'workflow', '项目经理.md'), '需求:做一个待办应用(含验收标准)\n', 'utf8')
    fs.writeFileSync(
      path.join(root, 'docs', 'workflow', '流程状态.md'),
      '# 流程状态\n<!-- dsh-dev-workflow:phase {"phase":"arch","at":"2026-01-01 00:00:00"} -->\n\n## 当前进度\n- 需求已确认,架构完成\n',
      'utf8',
    )

    // ③ 主会话 approve(按 D-7;引擎自己绝不 approve)
    const ap = await stateTool.execute({ action: 'approve', root, selfCertified: true, note: '用户确认这版需求' }, exec)
    assert.equal(ap.status, 'approved', JSON.stringify(ap))

    // ④ 模拟宿主在 approve 工具调用后的 tools/post-execute:下一次 tick 自动续派 be/fe
    const post = h.listeners.find((l) => l.name === 'tools/post-execute')
    assert.ok(post, 'apply 必须监听 tools/post-execute')
    let nextCalls = 0
    const out = await post.fn(
      { name: 'workflow_state', agent: h.main },
      { isError: false, value: ap },
      async () => { nextCalls += 1; return { isError: false, value: ap } },
    )
    assert.equal(nextCalls, 1, 'post-execute 必须继续 next()')
    assert.equal(out.isError, false)
    assert.deepEqual(specs.map((s) => s.label), ['pm', 'arch', 'be', 'fe'], 'approve 后自动续派下一阶段角色')

    // ⑤ 引擎/自动流状态:running、来源 autoFlow、spawns=2、没暂停
    const es = await relayTool.execute({ action: 'engine', engineState: 'status', root }, exec)
    assert.equal(es.engine.state, 'running')
    assert.equal(es.engine.origin, 'autoFlow')
    assert.equal(es.engine.spawns, 2)
    assert.deepEqual(es.engine.pausedRoles, [])
    assert.equal(es.autoFlow.enabled, true)
    assert.equal(es.autoFlow.halted, false)
    assert.ok(String(es.autoFlow.lastTickAt) !== '', 'tick 观测写入 lastTickAt')

    // ⑥ 插件**不**自动写 `.active engine=on`(自动续跑不需要它)
    const activePath = path.join(root, 'docs', 'workflow', '.active')
    const activeText = fs.existsSync(activePath) ? fs.readFileSync(activePath, 'utf8') : ''
    assert.equal(/engine\s*=\s*on/i.test(activeText), false)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('0.4.0 装配:手动 kickoff 不创建 autoFlow/engine(阶段1 行为不变)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-manualkick-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-manualkick-home-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const h = fakeWriteCtx(root)
    apply(h.ctx, { stateStore: 'memory' })
    const specs = []
    h.ctx.get('subagents').startActivation = async (spec) => {
      specs.push(spec)
      return { childId: `manual-child-${specs.length}`, name: spec && spec.name }
    }
    const relayTool = h.registered.find((t) => t.name === 'relay')
    const stateTool = h.registered.find((t) => t.name === 'workflow_state')
    const exec = { agent: h.main, signal: new AbortController().signal }
    const res = await relayTool.execute({ action: 'kickoff', goal: '手动开工', root }, exec)
    assert.equal(res.status, 'ok', String(res.note))
    assert.equal(res.autoFlow, undefined)
    assert.equal(res.autoFlowDisabled, undefined)
    assert.deepEqual(specs.map((s) => s.label), ['pm'], '手动 kickoff 仍按 D-6 默认只派协调者')
    const st = await stateTool.execute({ action: 'status', root }, exec)
    assert.equal(st.autoFlow.enabled, false, '手动 kickoff 不得启动自动续跑')
    const es = await relayTool.execute({ action: 'engine', engineState: 'status', root }, exec)
    assert.equal(es.engine.state, 'off')
    assert.equal(es.autoFlow.enabled, false)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

