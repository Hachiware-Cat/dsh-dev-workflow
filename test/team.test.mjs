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

// ── M-06 / D-14:任务角色标签 + 按角色回写完成 ────────────────────────────────

/** 角色任务夹具:项目标签在最前、role 标签紧随其后(与 createTask 写入口径一致)。 */
function roleTask(over = {}) {
  return Object.assign({
    id: 'task-r1',
    revision: 4,
    subject: '@be 后端',
    status: 'pending',
    description: '[dsh-dev-workflow:project=f:/proj] [dsh-dev-workflow:role=be] 描述',
    blockedBy: [],
    writeScopes: [],
    writeScopeWarnings: [],
  }, over)
}

/** 只覆盖 completeRoleTask 需要的服务面(建任务/改状态/列表均可注入失败)。 */
function makeRoleCtx(tasks, over = {}) {
  const calls = { updateTask: [], listTasks: 0, createTask: [] }
  const svc = {
    isEnabled: () => over.enabled !== false,
    async createTask(root, request) {
      calls.createTask.push({ root, request })
      if (over.createThrows) throw new Error(over.createThrows)
      return { id: 'created-1', revision: 1, ...request }
    },
    async updateTask(root, request) {
      calls.updateTask.push({ root, request })
      if (over.updateThrows) throw new Error(over.updateThrows)
      return { id: request.taskId, revision: Number(request.expectedRevision) + 1, status: 'completed' }
    },
    listTasks: () => {
      calls.listTasks += 1
      if (over.listThrows) throw new Error(over.listThrows)
      return tasks
    },
  }
  return { ctx: { get: (n) => (n === 'agentTeams' ? svc : null) }, calls, svc }
}

test('M-06:createTask 在项目标签之后追加 role 标签;roleOf 解析;无 role 不写标签', async () => {
  const { ctx, calls } = makeCtx()
  const b = createTeamBoard({ ctx })
  const root = 'F:/proj'
  const tagProject = `[dsh-dev-workflow:project=${root}]`
  const tagBe = '[dsh-dev-workflow:role=be]'
  await b.createTask({ id: 'main' }, { project: root, subject: 's', description: 'D', role: 'be' })
  assert.equal(calls.createTask[0].description, `${tagProject} ${tagBe} D`, '项目标签在前,role 标签紧随')
  assert.equal(b.roleOf({ description: calls.createTask[0].description }), 'be')
  assert.equal(b.projectOf({ description: calls.createTask[0].description }), root, 'role 标签不破坏 projectOf')
  assert.equal(b.roleTag('qa'), '[dsh-dev-workflow:role=qa]')
  assert.equal(b.roleOf(null), '')
  assert.equal(b.roleOf({}), '')
  assert.equal(b.roleOf({ description: '没有标签' }), '')
  assert.equal(b.roleOf({ description: '[dsh-dev-workflow:role=]' }), '')

  // 不传 role → 只有项目标签(不写空标签)
  await b.createTask({ id: 'main' }, { project: root, subject: 's', description: 'D' })
  assert.equal(calls.createTask[1].description, `${tagProject} D`)
  // 空白 role 视同没传
  await b.createTask({ id: 'main' }, { project: root, subject: 's', description: 'D', role: '  ' })
  assert.equal(calls.createTask[2].description, `${tagProject} D`)

  // 描述超长截断后两个标签都还在(project 最前,role 次之)
  await b.createTask({ id: 'main' }, { project: root, subject: 's', description: 'D'.repeat(20000), role: 'qa' })
  const desc = calls.createTask[3].description
  assert.equal(desc.length, 16384)
  assert.equal(desc.indexOf(tagProject), 0)
  assert.equal(b.roleOf({ description: desc }), 'qa')
  assert.equal(b.projectOf({ description: desc }), root)
})

test('M-06:completeRoleTask 有 in_progress → updateTask complete(expectedRevision 取任务 revision)', async () => {
  const { ctx, calls } = makeRoleCtx([roleTask({ status: 'in_progress' })])
  const b = createTeamBoard({ ctx })
  const r = await b.completeRoleTask({ id: 'main' }, { root: 'F:/proj', role: 'be' })
  assert.equal(r.ok, true)
  assert.equal(r.taskId, 'task-r1')
  assert.equal(calls.updateTask.length, 1)
  assert.equal(calls.updateTask[0].root.id, 'main', '用 Team Lead(根 Agent)作 caller')
  assert.equal(calls.updateTask[0].request.taskId, 'task-r1')
  assert.equal(calls.updateTask[0].request.action, 'complete')
  assert.equal(calls.updateTask[0].request.expectedRevision, 4)
})

test('M-06:completeRoleTask 只有 pending → not_in_progress,绝不替角色 claim/改 owner', async () => {
  const { ctx, calls } = makeRoleCtx([roleTask({ status: 'pending' })])
  const b = createTeamBoard({ ctx })
  const r = await b.completeRoleTask({ id: 'main' }, { root: 'F:/proj', role: 'be' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'not_in_progress')
  assert.equal(r.taskId, 'task-r1')
  assert.equal(calls.updateTask.length, 0, 'pending 不得被 complete/reassign(否则会改 owner)')
})

test('M-06:completeRoleTask 只认同项目 + 同 role + 未 deleted/completed 的任务', async () => {
  // 其它项目 / 其它角色 / 已完成 / 已删除 / 无标签 → 都不算匹配
  const { ctx, calls } = makeRoleCtx([
    roleTask({ id: 't-other-proj', status: 'in_progress', description: '[dsh-dev-workflow:project=f:/other] [dsh-dev-workflow:role=be] x' }),
    roleTask({ id: 't-other-role', status: 'in_progress', description: '[dsh-dev-workflow:project=f:/proj] [dsh-dev-workflow:role=qa] x' }),
    roleTask({ id: 't-done', status: 'completed' }),
    roleTask({ id: 't-deleted', status: 'deleted' }),
    roleTask({ id: 't-no-tag', status: 'in_progress', description: '无标签描述' }),
    roleTask({ id: 't-root-as-given', status: 'in_progress', description: '[dsh-dev-workflow:project=F:/proj] [dsh-dev-workflow:role=be] 盘符大小写不同也算同项目' }),
  ])
  const b = createTeamBoard({ ctx })
  const r = await b.completeRoleTask({ id: 'main' }, { root: 'f:/proj', role: 'be' })
  assert.equal(r.ok, true)
  assert.equal(r.taskId, 't-root-as-given', '项目/角色标签都归一后比较')
  assert.equal(calls.updateTask.length, 1)
  assert.equal(calls.updateTask[0].request.taskId, 't-root-as-given')

  const none = await b.completeRoleTask({ id: 'main' }, { root: 'F:/proj', role: 'arch' })
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'no_task')
})

test('M-06:completeRoleTask 未启用/服务缺失/列表失败/更新失败都只回原因,绝不抛', async () => {
  const off = makeRoleCtx([roleTask({ status: 'in_progress' })], { enabled: false })
  const bOff = createTeamBoard({ ctx: off.ctx })
  const rOff = await bOff.completeRoleTask({ id: 'main' }, { root: 'F:/proj', role: 'be' })
  assert.equal(rOff.ok, false)
  assert.equal(rOff.reason, 'unavailable')
  assert.match(String(rOff.error), /未启用/)
  assert.equal(off.calls.updateTask.length, 0)

  const none = createTeamBoard({ ctx: { get: () => null } })
  const rNone = await none.completeRoleTask({ id: 'main' }, { root: 'F:/proj', role: 'be' })
  assert.equal(rNone.ok, false)
  assert.equal(rNone.reason, 'unavailable')

  const listBad = makeRoleCtx([], { listThrows: 'TEAM_TASKS_UNAVAILABLE' })
  const bList = createTeamBoard({ ctx: listBad.ctx })
  const rList = await bList.completeRoleTask({ id: 'main' }, { root: 'F:/proj', role: 'be' })
  assert.equal(rList.ok, false)
  assert.equal(rList.reason, 'unavailable')
  assert.match(String(rList.error), /TEAM_TASKS_UNAVAILABLE/)

  const updateBad = makeRoleCtx([roleTask({ status: 'in_progress' })], { updateThrows: 'TEAM_TASK_UNAUTHORIZED' })
  const bUpd = createTeamBoard({ ctx: updateBad.ctx })
  const rUpd = await bUpd.completeRoleTask({ id: 'main' }, { root: 'F:/proj', role: 'be' })
  assert.equal(rUpd.ok, false)
  assert.equal(rUpd.taskId, 'task-r1')
  assert.match(String(rUpd.error), /TEAM_TASK_UNAUTHORIZED/)
  assert.equal(updateBad.calls.updateTask.length, 1)

  // 没有 root agent / 空 role 一律不抛
  const ok = makeRoleCtx([roleTask({ status: 'in_progress' })])
  const bOk = createTeamBoard({ ctx: ok.ctx })
  const noRole = await bOk.completeRoleTask({ id: 'main' }, { root: 'F:/proj', role: '' })
  assert.equal(noRole.ok, false)
  assert.equal(noRole.reason, 'no_task', '空 role 不匹配任何任务')
})

