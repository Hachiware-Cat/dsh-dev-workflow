/**
 * team.js 单测:Agent Teams 任务板薄适配。
 *
 * 只做三件事:能力探测、建任务、reassign。任何一步失败都只回 error,不影响派角色。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createTeamBoard } from '../lib/team.js'

function makeCtx(over = {}) {
  const calls = { createTask: [], updateTask: [], listTasks: 0 }
  const modes = { enabled: true, create: 'ok', update: 'ok' }
  const tasks = [{ id: 't1', revision: 1, subject: 'S', status: 'pending', ready: true, blockedBy: [], writeScopes: [], writeScopeWarnings: [] }]
  const svc = {
    isEnabled: () => modes.enabled,
    async createTask(root, request) {
      calls.createTask.push(request)
      if (modes.create === 'throw') throw new Error('TEAM_DISABLED')
      return { id: 't1', revision: 1 }
    },
    async updateTask(root, request) {
      calls.updateTask.push(request)
      if (modes.update === 'throw') throw new Error('TEAM_TASK_UNAUTHORIZED')
      return Object.assign({}, tasks[0], { revision: 2, ownerId: request.owner })
    },
    listTasks: () => { calls.listTasks += 1; return tasks },
    ...(over.svc || {}),
  }
  return { ctx: { get: (n) => (n === 'agentTeams' ? svc : null) }, calls, modes }
}

test('team:服务缺失/Team 未启用 → enabled=false,不建任务', async () => {
  const none = createTeamBoard({ ctx: { get: () => null } })
  assert.equal(none.available(), false)
  assert.equal(none.enabled({ id: 'main' }), false)
  const r = await none.createTask({ id: 'main' }, { subject: 'x', description: 'y' })
  assert.equal(r.enabled, false)
  assert.match(r.error, /agentTeams/)

  const { ctx } = makeCtx()
  const b = createTeamBoard({ ctx })
  ctx.get('agentTeams').isEnabled = () => false
  assert.equal(b.enabled({ id: 'main' }), false)
  const r2 = await b.createTask({ id: 'main' }, { subject: 'x', description: 'y' })
  assert.equal(r2.enabled, false)
  assert.match(r2.error, /未启用/)
})

test('team:createTask 截断 subject/description、带 writeScopes;assign 用 reassign', async () => {
  const { ctx, calls } = makeCtx()
  const b = createTeamBoard({ ctx })
  const root = { id: 'main' }
  const created = await b.createTask(root, {
    subject: 'S'.repeat(300),
    description: 'D'.repeat(20000),
    writeScopes: ['src/a', 'docs/b'],
  })
  assert.equal(created.enabled, true)
  assert.equal(created.task.id, 't1')
  assert.equal(calls.createTask[0].subject.length, 200)
  assert.equal(calls.createTask[0].description.length, 16384)
  assert.deepEqual(calls.createTask[0].writeScopes, ['src/a', 'docs/b'])
  const assigned = await b.assign(root, created.task, 'child-1')
  assert.equal(assigned.ok, true)
  assert.equal(calls.updateTask[0].action, 'reassign')
  assert.equal(calls.updateTask[0].owner, 'child-1')
  assert.equal(calls.updateTask[0].expectedRevision, 1)
})

test('team:updateTask 失败只回 error;summary 统计状态/ready', async () => {
  const { ctx, modes } = makeCtx()
  const b = createTeamBoard({ ctx })
  modes.update = 'throw'
  const created = await b.createTask({ id: 'main' }, { subject: 'x', description: 'y' })
  const assigned = await b.assign({ id: 'main' }, created.task, 'child-1')
  assert.equal(assigned.ok, false)
  assert.match(assigned.reason, /TEAM_TASK_UNAUTHORIZED/)
  const s = b.summary({ id: 'main' })
  assert.equal(s.enabled, true)
  assert.equal(s.total, 1)
  assert.equal(s.ready, 1)
  assert.equal(s.tasks[0].id, 't1')
})

test('team:B-10 项目标签写在描述最前,超长截断也保留;projectOf 解析/无标签回空', async () => {
  const { ctx, calls } = makeCtx()
  const b = createTeamBoard({ ctx })
  const root = 'F:/fake/project'
  const created = await b.createTask({ id: 'main' }, {
    project: root,
    subject: 'x',
    description: 'D'.repeat(20000),
  })
  assert.equal(created.enabled, true)
  const desc = calls.createTask[0].description
  assert.equal(desc.length, 16384)
  assert.equal(desc.indexOf(`[dsh-dev-workflow:project=${root}]`), 0, '标签必须在最前,截断后仍在')
  assert.equal(b.projectOf({ description: desc }), root)
  assert.equal(b.projectOf({ description: '没有标签' }), '')
  assert.equal(b.projectOf(null), '')
  assert.equal(b.projectTag(root), `[dsh-dev-workflow:project=${root}]`)
})

test('Q-06/E-05: listTasks 抛错 → 空数组但 health/summary.error 可见(不静默)', () => {
  const { ctx } = makeCtx({ svc: { listTasks: () => { throw new Error('TEAM_TASKS_UNAVAILABLE') } } })
  const b = createTeamBoard({ ctx })
  const s = b.summary({ id: 'main' })
  assert.equal(s.total, 0)
  assert.match(String(s.error), /TEAM_TASKS_UNAVAILABLE/)
  const h = b.health({ id: 'main' })
  assert.match(String(h.lastError), /TEAM_TASKS_UNAVAILABLE/)
  assert.equal(h.listFailures, 1)
})

test('D-11/M-04:createTask 透传 blockedBy(依赖);空列表不写该字段', async () => {
  const { ctx, calls } = makeCtx()
  const b = createTeamBoard({ ctx })
  const created = await b.createTask({ id: 'main' }, {
    subject: 'x', description: 'y', blockedBy: ['t9', 7],
  })
  assert.equal(created.enabled, true)
  assert.deepEqual(calls.createTask[0].blockedBy, ['t9', '7'], 'blockedBy 归一成字符串后透传')
  await b.createTask({ id: 'main' }, { subject: 'x', description: 'y', blockedBy: [] })
  assert.equal(calls.createTask[1].blockedBy, undefined, '空 blockedBy 不写字段')
})

