/**
 * F-01 回归测试:store.save() 三向合并的**删除语义**。
 *
 * 背景:上一修复轮为跨实例安全加了"锁内重读 + 合并",但合并对等待图/角色绑定/
 * 开工记忆/仲裁队列/去重表全是并集或取新,**没有 tombstone**。于是单实例下
 * deactivate / release / arbitrate drain / dedupeClear 的删除会在下一次 save 时
 * 被磁盘旧快照复活(P0)。本文件用**真 store + 真 gate + 真 roles + 真
 * RelayCoordinator** 覆盖这四条删除路径与两个并发方向,防止回归。
 *
 * 约束:全部状态目录落在 os.tmpdir() 的临时目录,测试结束统一清理;不碰 ~/.dsh。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createStore, newSlot } from '../lib/store.js'
import { createGate } from '../lib/gate.js'
import { createRoles } from '../lib/roles.js'
import { RelayCoordinator } from '../lib/utils.js'
import { SWEEP_EMPTY_TTL_MS } from '../lib/constants.js'

const ROOT = 'R:/demo-project'
const STATE_REL = 'docs/workflow/流程状态.md'
const REQ_REL = 'docs/workflow/项目经理.md'

const TMP_DIRS = []
const tmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-merge-delete-'))
  TMP_DIRS.push(dir)
  return dir
}
test.after(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 清不掉不影响断言 */ }
  }
})

const profile = {
  id: 'standard',
  coordinator: 'pm',
  roles: [{ id: 'pm' }, { id: 'arch' }, { id: 'be' }],
  state: { file: STATE_REL, ledger: 'docs/workflow/协作台账.md' },
  requirementFile: REQ_REL,
}

/** 假工作区:默认什么都不存在(激活门只靠"开工记忆")。 */
function makeRead(files) {
  const f = files || {}
  return (rel) => {
    const key = String(rel).replace(/\\/g, '/')
    if (!(key in f)) return { exists: false, text: null, size: 0, path: key }
    const text = f[key]
    return { exists: true, text, size: Buffer.byteLength(text, 'utf8'), path: key }
  }
}

/** 建一套真实 store+gate+roles(同一个状态目录可以建多次 = 模拟重启/第二个实例)。 */
function makeEnv(opts) {
  const o = opts || {}
  const dir = o.dir || tmpDir()
  const bootId = String(o.bootId || 'S1')
  const warns = []
  const store = createStore({ dir, bootId, onWarn: (e) => warns.push(e) })
  store.load()
  store.state.boot = bootId
  const gate = createGate({
    readMaybe: makeRead(o.files),
    cwdOf: () => '',
    rootOfRoleAgent: () => '',
    workspaceRoot: () => ROOT,
  })
  const roles = createRoles({ slotOf: (r, p) => store.slotOf(r, p), profileForRoot: () => profile, store })
  return { dir, bootId, store, gate, roles, warns }
}

const readDisk = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))

test('deactivate → save → reload:开工记忆/角色绑定/gate 记忆都不复活', () => {
  const env = makeEnv()
  const { store, gate, roles } = env
  gate.markActive(store, ROOT, 'kickoff')
  roles.bind(ROOT, 'pm', { agentId: 'agent-pm', channel: 'team', memberName: 'pm', at: '2026-10-29 10:00:00' })
  roles.bind(ROOT, 'arch', { agentId: 'agent-arch', channel: 'team', memberName: 'arch', at: '2026-10-29 10:00:00' })
  const slot = store.state.projects[ROOT]
  const coord = new RelayCoordinator(8, 900000)
  coord.markWait('pm', 'arch', '等待回覆')
  slot.coord = coord.snapshot()
  assert.equal(gate.gateStateOf(ROOT, store, profile), 'remembered')
  assert.equal(store.save(), true)

  // 与 relay action=deactivate 同序(relay-tool.js:actionDeactivate):
  // 释放全部等待 → 解绑全部角色 → 删开工记忆并写抑制 → syncSlot → persist
  for (const who of Object.keys(coord.waiting)) coord.release(who)
  const unbound = roles.unbindAll(ROOT)
  gate.deactivate(store, ROOT)
  slot.coord = coord.snapshot()
  assert.deepEqual(unbound.sort(), ['arch', 'pm'])
  assert.equal(store.save(), true)

  // 同一实例:删除已生效
  assert.equal(store.state.activeProjects[ROOT], undefined)
  assert.deepEqual(store.state.projects[ROOT].roleAgents, {})
  // 重新 load:磁盘旧快照不得把删除复活
  const reloaded = makeEnv({ dir: env.dir, bootId: 'S2' })
  assert.equal(reloaded.gate.gateStateOf(ROOT, reloaded.store, profile), 'none', 'deactivate 后 gate 记忆不得复活')
  assert.equal(reloaded.store.state.activeProjects[ROOT], undefined, 'activeProjects 不得复活')
  assert.deepEqual(reloaded.store.state.projects[ROOT].roleAgents, {}, 'roleAgents 不得复活')
  assert.deepEqual(reloaded.store.state.projects[ROOT].subagentNames, {}, 'subagentNames 不得复活')
  assert.deepEqual(reloaded.store.state.projects[ROOT].coord.waiting, {}, '等待边不得复活')
  assert.equal(reloaded.gate.isSuppressed(reloaded.store, ROOT), true, '抑制记录必须保留')
})

test('release → save → reload:等待边不复活', () => {
  const env = makeEnv()
  const { store, gate } = env
  gate.markActive(store, ROOT, 'kickoff')
  const slot = store.slotOf(ROOT, 'standard')
  const coord = new RelayCoordinator(8, 900000)
  coord.markWait('pm', 'arch', '等待回覆')
  coord.markWait('be', 'qa', '等待回覆')
  slot.coord = coord.snapshot()
  assert.equal(store.save(), true)

  coord.release('pm') // 回复闭合 / 手动 release
  slot.coord = coord.snapshot()
  assert.equal(store.save(), true)
  assert.equal(store.state.projects[ROOT].coord.waiting.pm, undefined)

  const reloaded = makeEnv({ dir: env.dir, bootId: 'S2' })
  const waiting = reloaded.store.state.projects[ROOT].coord.waiting
  assert.equal(waiting.pm, undefined, '已释放的等待边不得被磁盘旧快照复活')
  assert.equal(waiting.be, 'qa', '未释放的等待边必须保留')
})

test('arbitrate drain → save → 再 drain:唯一副本不会被磁盘复活', () => {
  const env = makeEnv()
  const { store, gate } = env
  gate.markActive(store, ROOT, 'kickoff')
  const slot = store.slotOf(ROOT, 'standard')
  store.pushArbitration(slot, {
    ts: '2026-10-29 10:00:00', from: 'pm', to: 'arch', reason: 'deadlock', msg: '唯一副本',
  })
  assert.equal(store.save(), true)

  const first = store.drainArbitration(store.state.projects[ROOT])
  assert.equal(first.length, 1)
  assert.equal(store.save(), true)
  const second = store.drainArbitration(store.state.projects[ROOT])
  assert.equal(second.length, 0, '第二次取出必须为空(同一条正文不得取两次)')
  assert.equal(store.state.projects[ROOT].arbitration.length, 0)

  const reloaded = makeEnv({ dir: env.dir, bootId: 'S2' })
  assert.equal(reloaded.store.state.projects[ROOT].arbitration.length, 0, 'drain 后的空队列不得被磁盘复活')
})

test('dedupeClear → save → reload:去重键不复活', () => {
  const env = makeEnv()
  const { store, gate } = env
  gate.markActive(store, ROOT, 'kickoff')
  const now = Date.now()
  assert.equal(store.dedupeHit('pm\u0000arch', now, 60000), false)
  assert.equal(store.save(), true)
  assert.equal(store.dedupeClear('pm\u0000arch'), true)
  assert.equal(store.save(), true)
  assert.equal(store.state.dedupe['pm\u0000arch'], undefined)

  const reloaded = makeEnv({ dir: env.dir, bootId: 'S2' })
  assert.equal(reloaded.store.state.dedupe['pm\u0000arch'], undefined, 'dedupeClear 的删除不得被磁盘复活')
})

test('并发:A 删除等待边、B 只改 stats/ledger —— 删除保持且双方数据都不丢', () => {
  const dir = tmpDir()
  const A = makeEnv({ dir, bootId: 'A' })
  A.gate.markActive(A.store, ROOT, 'kickoff')
  A.store.slotOf(ROOT, 'standard')
  const coordA = new RelayCoordinator(8, 900000)
  coordA.markWait('pm', 'arch', '等待回覆')
  A.store.state.projects[ROOT].coord = coordA.snapshot()
  assert.equal(A.store.save(), true)

  // B 从磁盘水合(基线与 A 不同),只做"纯新增"类改动
  const B = makeEnv({ dir, bootId: 'B' })
  const slotB = B.store.slotOf(ROOT, 'standard')
  B.store.pushLedger(slotB, { from: 'pm', to: 'qa', status: 'ok', summary: 'B row' })
  slotB.stats.relayCalls = 5
  B.store.state.lifetime.toolCalls = 7
  assert.equal(B.store.save(), true)
  assert.equal(readDisk(dir).projects[ROOT].coord.waiting.pm, 'arch')

  // A 删除等待边后保存:B 的台账/统计必须被合并保留
  coordA.release('pm')
  A.store.state.projects[ROOT].coord = coordA.snapshot()
  assert.equal(A.store.save(), true)
  let disk = readDisk(dir)
  assert.equal(disk.projects[ROOT].coord.waiting.pm, undefined, 'A 的删除必须落盘')
  assert.deepEqual(disk.projects[ROOT].ledger.map((r) => r.summary), ['B row'], 'B 的台账行不得被 A 的旧镜像覆盖')
  assert.equal(disk.projects[ROOT].stats.relayCalls, 5, 'B 的统计不得丢')
  assert.ok(Number(disk.lifetime.toolCalls) >= 7, 'B 的 lifetime 不得丢')

  // B 用旧基线再保存:不得把 A 已删除的等待边写回来
  assert.equal(B.store.save(), true)
  disk = readDisk(dir)
  assert.equal(disk.projects[ROOT].coord.waiting.pm, undefined, 'B 的旧基线不得复活 A 已删除的等待边')
  assert.deepEqual(disk.projects[ROOT].ledger.map((r) => r.summary), ['B row'])
  assert.equal(disk.projects[ROOT].stats.relayCalls, 5)

  // 重启后结论一致
  const reloaded = makeEnv({ dir, bootId: 'S3' })
  assert.equal(reloaded.store.state.projects[ROOT].coord.waiting.pm, undefined)
  assert.deepEqual(reloaded.store.state.projects[ROOT].ledger.map((r) => r.summary), ['B row'])
})

test('反向防回归:两侧都新增台账行/角色绑定时不丢', () => {
  const dir = tmpDir()
  const A = makeEnv({ dir, bootId: 'A' })
  A.gate.markActive(A.store, ROOT, 'kickoff')
  const slotA = A.store.slotOf(ROOT, 'standard')
  A.roles.bind(ROOT, 'pm', { agentId: 'agent-pm', at: '2026-10-29 10:00:00' })
  A.store.pushLedger(slotA, { from: 'pm', to: 'be', status: 'ok', summary: 'A row' })
  assert.equal(A.store.save(), true)

  const B = makeEnv({ dir, bootId: 'B' })
  const slotB = B.store.slotOf(ROOT, 'standard')
  B.roles.bind(ROOT, 'arch', { agentId: 'agent-arch', at: '2026-10-29 10:01:00' })
  B.store.pushLedger(slotB, { from: 'arch', to: 'qa', status: 'ok', summary: 'B row' })
  assert.equal(B.store.save(), true)

  // A 的旧镜像再保存:两边的台账行/绑定都在(并集语义不回退)
  assert.equal(A.store.save(), true)
  const disk = readDisk(dir)
  assert.deepEqual(disk.projects[ROOT].ledger.map((r) => r.summary), ['A row', 'B row'])
  assert.ok(disk.projects[ROOT].roleAgents.pm, 'A 的绑定保留')
  assert.ok(disk.projects[ROOT].roleAgents.arch, 'B 的绑定保留')
})

test('死槽/空槽回收 → save → reload:被回收的槽不复活,归档仍在', () => {
  const env = makeEnv()
  const { store } = env
  store.state.projects['R:/empty'] = Object.assign(newSlot(), {
    project: 'R:/empty', profile: 'standard',
    createdAt: '2020-01-01 00:00:00', lastSeenAt: '2020-01-01 00:00:00',
  })
  assert.equal(store.save(), true)
  assert.deepEqual(store.sweepEmptySlots(), ['R:/empty'])
  assert.equal(store.save(), true)
  assert.equal(store.state.projects['R:/empty'], undefined)

  const reloaded = makeEnv({ dir: env.dir, bootId: 'S2' })
  assert.equal(reloaded.store.state.projects['R:/empty'], undefined, '被回收的槽不得被磁盘旧快照复活')
  assert.match(fs.readFileSync(path.join(env.dir, 'archive', 'dead-slots.jsonl'), 'utf8'), /"kind":"empty-slot"/)
})

test('空槽 emptySince 跨 save/reload 保真:老空槽按时回收、回收后不复活', () => {
  const env = makeEnv()
  const { store } = env
  const fmt = (ms) => {
    const d = new Date(ms)
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  const old = fmt(Date.now() - SWEEP_EMPTY_TTL_MS - 60 * 1000)
  const now = fmt(Date.now())
  store.state.projects['R:/empty'] = Object.assign(newSlot(), {
    project: 'R:/empty', profile: 'standard',
    createdAt: old, emptySince: old, lastSeenAt: now,
  })
  assert.equal(store.save(), true)

  const reloaded = makeEnv({ dir: env.dir, bootId: 'S2' })
  assert.equal(reloaded.store.state.projects['R:/empty'].emptySince, old, 'emptySince 不得在 save/reload 时被重置成 now')
  assert.deepEqual(reloaded.store.sweepEmptySlots(), ['R:/empty'], '老空槽重载后 7 天 TTL 必须到点')
  assert.equal(reloaded.store.save(), true)

  const again = makeEnv({ dir: env.dir, bootId: 'S3' })
  assert.equal(again.store.state.projects['R:/empty'], undefined, '被回收的空槽不得被磁盘旧快照复活')
})
