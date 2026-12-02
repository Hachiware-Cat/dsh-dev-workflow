/**
 * WP-03 只读边界 fail-closed 的专项回归。
 *
 * 覆盖三类事实:
 *   · A-04:allow-list 口径 + `READONLY_UNSAFE_ALLOW` 显式逃生口(默认空);
 *   · B-03:两层加固失败不记账、保留重试信息;agent/created / tools/execute 重试;
 *   · 失败窗口内工具执行期 fail-closed(写/派生工具拒绝,只读白名单放行)。
 *
 * 全部用注入的假 tools 服务 + 临时目录,不碰真实工作区/真实 profiles.json。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../lib/feature.js'
import {
  createReadonlyRetryQueue,
  normalizeReadonlyUnsafeAllow,
  isReadonlyToolAllowed,
} from '../lib/spawn-tool.js'

/* ── 白名单判定 / 例外配置归一化 ───────────────────────────────────────────── */

test('isReadonlyToolAllowed:白名单内才放行,例外必须显式列出', () => {
  assert.equal(isReadonlyToolAllowed('read'), true)
  assert.equal(isReadonlyToolAllowed('workflow_state_load'), true)
  assert.equal(isReadonlyToolAllowed('write'), false)
  assert.equal(isReadonlyToolAllowed('schedule_create'), false)
  assert.equal(isReadonlyToolAllowed('future_host_tool_not_inventoried'), false)
  assert.equal(isReadonlyToolAllowed(''), false)
  assert.equal(isReadonlyToolAllowed('schedule_create', ['schedule_create']), true)
  assert.equal(isReadonlyToolAllowed('schedule_create', ['write']), false)
  // 名字前后空白被归一化,但不能靠空白绕过
  assert.equal(isReadonlyToolAllowed('read', ['  read  ']), true)
})

test('normalizeReadonlyUnsafeAllow:只认显式字符串数组,cfg / profiles.json 两种来源', () => {
  assert.deepEqual(normalizeReadonlyUnsafeAllow(), [])
  assert.deepEqual(normalizeReadonlyUnsafeAllow(undefined, null, [], {}), [])
  assert.deepEqual(
    normalizeReadonlyUnsafeAllow({ readonlyUnsafeAllow: ['a', ' b ', 'a', 1, null, ''] }, { READONLY_UNSAFE_ALLOW: ['c'] }),
    ['a', 'b', 'c'],
  )
  assert.deepEqual(normalizeReadonlyUnsafeAllow(['x']), ['x'])
})

/* ── 重试队列:失败保留、成功移除、不因 already 跳过 ────────────────────────── */

test('readonly retry queue:失败不丢信息,成功才移除,之后不再重复尝试', () => {
  const logs = []
  const calls = []
  let result = { ok: false, why: 'tools not ready' }
  const retry = { attempts: 0, lastError: '', lastAt: '', applied: false }
  const q = createReadonlyRetryQueue({
    label: 'test',
    logger: { error: (m) => logs.push(String(m)) },
    apply: (ag, info) => { calls.push({ id: ag.id, retry: info.retry }); return result },
  })
  q.expect('child-1', { readonly: true, retry })
  const info = q.info('child-1')
  assert.equal(info.retry, retry, '队列必须复用同一份 retry 状态(回执能看见后续重试)')

  const first = q.retryFor({ id: 'child-1' }, 'agent/created')
  assert.equal(first.attempted, true)
  assert.equal(first.ok, false)
  assert.equal(q.pending('child-1'), true, '失败后必须继续保留重试信息')
  assert.equal(calls.length, 1)

  result = { ok: true, restriction: { ok: true }, guard: { ok: true } }
  const second = q.retryFor({ id: 'child-1' }, 'agent/created')
  assert.equal(second.ok, true)
  assert.equal(q.pending('child-1'), false, '成功后移除,避免无限重试')

  const third = q.retryFor({ id: 'child-1' }, 'agent/created')
  assert.equal(third.attempted, false)
  assert.equal(third.ok, false)
  assert.equal(calls.length, 2)
  assert.deepEqual(logs, [])
})

test('readonly retry queue:apply 抛错不冒充成功,并 logger.error', () => {
  const logs = []
  const q = createReadonlyRetryQueue({
    logger: { error: (m) => logs.push(String(m)) },
    apply: () => { throw new Error('boom tools') },
  })
  q.expect('child-2', { readonly: true })
  const r = q.retryFor({ id: 'child-2' }, 'tools/execute')
  assert.equal(r.attempted, true)
  assert.equal(r.ok, false)
  assert.equal(q.pending('child-2'), true)
  assert.ok(logs.some((m) => /boom tools/.test(m)), '异常必须进 logger.error')
})

test('readonly retry queue:过期条目被清扫,不留下假 pending', () => {
  let now = 1000
  const q = createReadonlyRetryQueue({
    ttlMs: 100,
    now: () => now,
    apply: () => ({ ok: false, why: 'nope' }),
  })
  q.expect('child-3', { readonly: true })
  assert.equal(q.pending('child-3'), true)
  now = 2000
  assert.equal(q.retryFor({ id: 'child-3' }, 'agent/created').attempted, false)
  assert.equal(q.pending('child-3'), false)
})

/* ── feature 装配层:agent/created 与 tools/execute 的重试/兜底 ─────────────── */

function fakeFeatureCtx(opts = {}) {
  const root = opts.root
  const registered = []
  const listeners = []
  const logs = { info: [], warn: [], error: [] }
  const main = { id: 'main', session: { header: { cwd: root } } }
  const childTools = {
    ready: opts.toolsReady === true,
    guards: [],
    restrict() {
      if (!childTools.ready) throw new Error('tools service not ready')
      return () => {}
    },
    guard(fn) {
      if (!childTools.ready) throw new Error('tools service not ready')
      childTools.guards.push(fn)
      return () => {}
    },
  }
  const child = { id: 'child-1', session: { header: { cwd: root } }, ctx: { get: (n) => (n === 'tools' ? childTools : null) } }
  let childVisible = opts.childVisible === true
  const services = {
    tools: { register: (def) => { registered.push(def); return () => {} }, schemas: () => [] },
    skills: { registerProvider: () => () => {} },
    agentPresets: { list: async () => [{ id: 'dsh-dev-workflow' }] },
    agents: {
      get: (id) => (String(id) === 'main' ? main : (String(id) === 'child-1' && childVisible ? child : null)),
      roots: () => [main],
      currentInitiator: () => null,
    },
    subagents: {
      list: () => ['spawn'],
      getProvider: () => ({ name: 'spawn', capabilities: {} }),
      rootOf: () => main,
      startActivation: async (spec) => ({ childId: 'child-1', name: spec && spec.name }),
      sendMessage: async () => 'm',
      interrupt: () => {},
    },
    sessionProjections: { stateOf: () => '' },
  }
  const ctx = {
    get: (n) => services[n],
    on: (name, fn) => { listeners.push({ name, fn }); return () => {} },
    effect: (fn, label) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    logger: {
      info: (m) => logs.info.push(String(m)),
      warn: (m) => logs.warn.push(String(m)),
      error: (m) => logs.error.push(String(m)),
    },
    tools: services.tools,
  }
  return {
    ctx, registered, listeners, logs, main, child, childTools, services,
    setChildVisible: (v) => { childVisible = v === true },
    setToolsReady: (v) => { childTools.ready = v === true },
  }
}

function spawnToolOf(h) {
  const tool = h.registered.find((t) => t.name === 'relay_spawn')
  assert.ok(tool, 'apply 必须注册 relay_spawn')
  return tool
}

function listenerOf(h, name) {
  const hit = h.listeners.find((l) => l.name === name)
  assert.ok(hit, `apply 必须监听 ${name}`)
  return hit
}

function tempRoot(prefix = 'wf-readonly-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('feature:B-03 两层失败 → agent/tools 重试成功前 write fail-closed,失败窗口不记账', async () => {
  const root = tempRoot()
  try {
    const h = fakeFeatureCtx({ root, childVisible: true, toolsReady: false })
    apply(h.ctx, { stateStore: 'memory', requirementApproval: 'off' })
    const exec = { agent: h.main, signal: new AbortController().signal }

    const res = await spawnToolOf(h).execute({ role: 'qa', prompt: '验收' }, exec)
    assert.equal(res.status, 'spawned')
    assert.equal(res.readonly, true)
    assert.equal(res.readonlyInstall, 'failed')
    assert.equal(res.readonlyRetry.applied, false)
    assert.ok(res.readonlyRetry.lastError, '回执必须带失败原因')
    assert.ok(h.logs.error.some((m) => /只读加固/.test(m)), '两层都失败必须 logger.error')

    const executeHook = listenerOf(h, 'tools/execute')
    let nextCalls = 0
    const next = async () => { nextCalls += 1; return { ok: true } }

    // 失败窗口:写工具必须被拒绝,且不能悄悄放行。
    await assert.rejects(
      () => executeHook.fn({ name: 'write', agent: h.child }, next),
      (e) => e && e.code === 'READONLY_NOT_READY' && /只读/.test(String(e.message)),
    )
    assert.equal(nextCalls, 0, '被拒绝的写工具不能继续执行')

    // 失败窗口:只读工具仍可用(重试一次后放行)。
    await executeHook.fn({ name: 'read', agent: h.child }, next)
    assert.equal(nextCalls, 1)

    // 工具面就绪:agent/created 补装成功,随后 write 放行。
    h.setToolsReady(true)
    listenerOf(h, 'agent/created').fn({ agent: h.child })
    assert.equal(h.childTools.guards.length, 1)
    assert.ok(h.logs.error.length >= 1, '失败必须留下 logger.error 证据')

    await executeHook.fn({ name: 'write', agent: h.child }, next)
    assert.equal(nextCalls, 2)

    // 再次 agent/created:已记账 → 不重复挂 guard,也不重复失败。
    listenerOf(h, 'agent/created').fn({ agent: h.child })
    assert.equal(h.childTools.guards.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('feature:deferred 窗口记录重试次数/最后错误,回执可见', async () => {
  const root = tempRoot()
  try {
    const h = fakeFeatureCtx({ root, childVisible: false, toolsReady: false })
    apply(h.ctx, { stateStore: 'memory', requirementApproval: 'off' })
    const res = await spawnToolOf(h).execute({ role: 'qa', prompt: 'x' }, { agent: h.main, signal: new AbortController().signal })
    assert.equal(res.readonlyInstall, 'deferred')
    assert.equal(res.readonlyRetry.deferred, true)
    assert.equal(res.readonlyRetry.attempts, 0)

    // 子会话上线,但工具面仍未就绪:工具执行期触发一次失败重试并记录 logger.error。
    h.setChildVisible(true)
    const executeHook = listenerOf(h, 'tools/execute')
    await assert.rejects(
      () => executeHook.fn({ name: 'pwsh', agent: h.child }, async () => ({ ok: true })),
      /只读/,
    )
    assert.ok(h.logs.error.length >= 1, '工具执行期重试失败必须 logger.error')

    // 工具面就绪后,agent/created 补装成功,同一个子会话的写工具不再被拦。
    h.setToolsReady(true)
    listenerOf(h, 'agent/created').fn({ agent: h.child })
    const ok = await executeHook.fn({ name: 'pwsh', agent: h.child }, async () => ({ ok: true }))
    assert.deepEqual(ok, { ok: true })
    assert.equal(h.childTools.guards.length, 1)
    const text = spawnToolOf(h).output.render({ role: 'qa' }, res)[0].text
    assert.match(text, /只读边界:allow-list/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('feature:profiles.json 的 readonlyUnsafeAllow 生效,且不会被当成档案 id', async () => {
  const root = tempRoot()
  const home = tempRoot('wf-readonly-home-')
  const prevHome = process.env.DSH_HOME
  try {
    fs.mkdirSync(path.join(home, 'dsh-dev-workflow'), { recursive: true })
    fs.writeFileSync(path.join(home, 'dsh-dev-workflow', 'profiles.json'), JSON.stringify({
      readonlyUnsafeAllow: ['schedule_create'],
    }), 'utf8')
    process.env.DSH_HOME = home

    const h = fakeFeatureCtx({ root, childVisible: true, toolsReady: true })
    apply(h.ctx, { requirementApproval: 'off' })
    const res = await spawnToolOf(h).execute({ role: 'qa', prompt: 'x' }, { agent: h.main, signal: new AbortController().signal })
    assert.equal(res.status, 'spawned')
    assert.equal(res.profileId, 'standard', '保留键不能把档案解析带偏')
    assert.deepEqual(res.readonlyUnsafeAllow, ['schedule_create'])
    const guard = h.childTools.guards[0]
    assert.equal(guard({ name: 'schedule_create' }), undefined)
    assert.equal(typeof guard({ name: 'write' }), 'string')
    const text = spawnToolOf(h).output.render({ role: 'qa' }, res)[0].text
    assert.match(text, /例外|逃生口/)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})
