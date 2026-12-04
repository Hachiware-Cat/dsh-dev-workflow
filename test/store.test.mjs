/**
 * store.js 回归测试:跨实例合并 / 锁 / 隔离 / 清扫 / 台账口径。
 *
 * 约束:全部落在 os.tmpdir() 的临时目录,绝不读写真实 `~/.dsh` 状态;
 * 不依赖第三方测试框架,用 node:test。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createStore,
  isEmptySlot,
  newSlot,
  normalizeSlot,
  migrateState,
  storeDirFor,
  renameWithRetrySync,
  isRetryableRenameError,
  canonicalizeStateRoots,
  ROOT_STATE_SCHEMA,
} from '../lib/store.js'
import {
  LEDGER_MAX,
  LEDGER_SUMMARY_MAX,
  ARBITRATION_MAX,
  ARBITRATION_MSG_MAX,
  SWEEP_EMPTY_TTL_MS,
  DEAD_SLOT_TTL_MS,
  STATE_VERSION,
} from '../lib/constants.js'
import { makeTS } from '../lib/utils.js'
import { ensureRequirementCycle } from '../lib/requirement-cycle.js'

const TMP_DIRS = []
/** 临时目录一律登记,整套测试结束后统一清理(T-03:此前 18 次 mkdtemp 全部泄漏)。 */
const tmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-store-test-'))
  TMP_DIRS.push(dir)
  return dir
}
test.after(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 清不掉不影响断言 */ }
  }
})
const stateFile = (dir) => path.join(dir, 'state.json')
const readDisk = (dir) => JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'))
const make = (dir, bootId, warns) => createStore({ dir, bootId, onWarn: (e) => { if (Array.isArray(warns)) warns.push(e) } })

test('跨实例交替 save 走合并,不互相整份覆盖', () => {
  const dir = tmpDir()
  const warnsA = []
  const A = make(dir, 'A', warnsA)
  A.load()
  A.state.boot = 'A'
  const slotA = A.slotOf('r:/p', 'standard')
  A.pushLedger(slotA, { from: 'pm', to: 'be', status: 'ok', summary: 'A row' })
  assert.equal(A.save(), true)

  const warnsB = []
  const B = make(dir, 'B', warnsB)
  B.load()
  B.state.boot = 'B'
  const slotB = B.slotOf('r:/p', 'standard')
  B.pushLedger(slotB, { from: 'pm', to: 'qa', status: 'ok', summary: 'B row' })
  assert.equal(B.save(), true)

  // A 的内存是旧镜像:再 save 必须先把磁盘上 B 的行合并进来,而不是覆盖
  assert.equal(A.save(), true)
  const disk = readDisk(dir)
  const rows = disk.projects['r:/p'].ledger
  assert.equal(rows.length, 2, JSON.stringify(rows))
  assert.deepEqual(rows.map((r) => r.summary), ['A row', 'B row'])
  assert.equal(disk.owner.bootId, 'A')
  assert.ok(disk.lastMerge && disk.lastMerge.peer && disk.lastMerge.peer.bootId === 'B')
})

test('合并:requirement 取 at 新者,requirementHistory 并集', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.requirement = { digest: 'old', at: '2026-01-01 00:00:00' }
  sa.requirementHistory = [{ digest: 'old', at: '2026-01-01 00:00:00' }]
  A.save()

  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('r:/p', 'standard')
  sb.requirement = { digest: 'new', at: '2026-01-02 00:00:00' }
  sb.requirementHistory = [{ digest: 'new', at: '2026-01-02 00:00:00' }]
  B.save()

  A.save()
  const disk = readDisk(dir)
  assert.equal(disk.projects['r:/p'].requirement.digest, 'new')
  assert.equal(disk.projects['r:/p'].requirementHistory.length, 2)
})

test('合并:等待边按 since 新者胜出,relayTs 做并集', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.coord = { waiting: { pm: 'arch' }, waitMeta: { pm: { to: 'arch', since: 100 } }, relayTs: { 'pm\u0000arch': [1000] } }
  A.save()

  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('r:/p', 'standard')
  sb.coord = { waiting: { pm: 'qa' }, waitMeta: { pm: { to: 'qa', since: 200 } }, relayTs: { 'pm\u0000qa': [2000] } }
  B.save()

  A.save()
  const disk = readDisk(dir)
  const coord = disk.projects['r:/p'].coord
  assert.equal(coord.waiting.pm, 'qa', 'since 更新的等待边应胜出')
  assert.deepEqual(coord.relayTs['pm\u0000arch'], [1000])
  assert.deepEqual(coord.relayTs['pm\u0000qa'], [2000])
})

test('同 seq 不同内容的台账行两条都保留(重编 seq)', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sa = A.slotOf('r:/p', 'standard')
  const sb = B.slotOf('r:/p', 'standard')
  A.pushLedger(sa, { from: 'pm', to: 'be', status: 'ok', summary: 'A first' })
  B.pushLedger(sb, { from: 'pm', to: 'qa', status: 'ok', summary: 'B first' })
  B.save() // B 先写:disk 上只有 B 的 seq=1
  A.save() // A 的 seq=1 与之冲突 → 应重编后两条都在
  const disk = readDisk(dir)
  const rows = disk.projects['r:/p'].ledger
  assert.equal(rows.length, 2, JSON.stringify(rows))
  assert.deepEqual(rows.map((r) => r.summary).sort(), ['A first', 'B first'])
  assert.notEqual(rows[0].seq, rows[1].seq)
})

test('锁被持有:save 返回 false、不写盘、不等待 3s、不删别人的锁', () => {
  const dir = tmpDir()
  const S = make(dir, 'S')
  S.load()
  S.slotOf('r:/p', 'standard')
  assert.equal(S.save(), true)
  const before = fs.readFileSync(stateFile(dir), 'utf8')
  const lock = path.join(dir, 'state.json.lock')
  fs.writeFileSync(lock, '99999 2026-01-01 00:00:00 foreign-token\n')
  S.state.projects['r:/p'].profile = 'changed'
  const t0 = Date.now()
  const ok = S.save()
  const elapsed = Date.now() - t0
  assert.equal(ok, false)
  assert.ok(elapsed < 1000, `不该阻塞 3s,实际 ${elapsed}ms`)
  assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), before, '不得在无锁状态写盘')
  assert.ok(fs.readFileSync(lock, 'utf8').indexOf('foreign-token') !== -1, '不得删别人的锁')
  assert.match(String(S.health.error), /锁/)
})

test('陈旧锁可被接管;释放时只删自己的锁', () => {
  const dir = tmpDir()
  const S = make(dir, 'S')
  S.load()
  S.slotOf('r:/p', 'standard')
  const lock = path.join(dir, 'state.json.lock')
  fs.writeFileSync(lock, '12345 2020-01-01 00:00:00 stale\n')
  const old = new Date(Date.now() - 60 * 60 * 1000)
  fs.utimesSync(lock, old, old)
  assert.equal(S.save(), true)
  assert.equal(fs.existsSync(lock), false, '自己拿的锁应被释放')
})

test('quarantine 失败必须锁存:不落盘、原损坏文件原样保留', () => {
  const dir = tmpDir()
  const badText = '{ this is not json'
  fs.writeFileSync(stateFile(dir), badText)
  const original = fs.renameSync
  fs.renameSync = () => {
    const e = new Error('EPERM: simulated rename failure')
    e.code = 'EPERM'
    throw e
  }
  try {
    const warns = []
    const S = make(dir, 'Q', warns)
    const probe = S.load()
    assert.equal(probe.blocked, true)
    assert.equal(S.health.blocked, true)
    assert.ok(S.health.quarantineFailed, '应记录 quarantineFailed')
    assert.equal(S.save(), false, '锁存后不得落盘')
    assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), badText, '原始损坏文件必须保留')
    assert.ok(warns.length >= 1)
  } finally {
    fs.renameSync = original
  }
})

test('坏槽在 load 时被隔离,不崩且写回后仍可读', () => {
  const dir = tmpDir()
  fs.writeFileSync(stateFile(dir), JSON.stringify({
    version: 1,
    projects: { 'r:/bad': 5 },
    activeProjects: {},
    activeProfiles: {},
  }))
  const warns = []
  const S = make(dir, 'N', warns)
  const probe = S.load()
  assert.equal(probe.ok, true)
  assert.equal(S.state.projects['r:/bad'], undefined)
  assert.equal(S.state.projectQuarantine['r:/bad'], 5)
  assert.ok(S.health.slotQuarantined >= 1)
  assert.equal(S.save(), true)
  const disk = readDisk(dir)
  assert.equal(disk.projectQuarantine['r:/bad'], 5)
})

test('isEmptySlot 新口径:profile 不算内容,coord/apiLint/enteredRoles 算内容', () => {
  const empty = Object.assign(newSlot(), { profile: 'standard', stateName: 'x', project: 'R', createdAt: '2026-01-01 00:00:00' })
  assert.equal(isEmptySlot(empty), true)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { coord: { waiting: { pm: 'arch' }, relayTs: {} } })), false)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { apiLint: { verdict: 'pass' } })), false)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { enteredRoles: { pm: 't' } })), false)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { subagentNames: { pm: 'pm' } })), false)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { stats: { relayCalls: 1 } })), false)
})

test('空槽清扫:先归档再删除', () => {
  const dir = tmpDir()
  const S = make(dir, 'E')
  S.load()
  S.state.projects['r:/empty'] = Object.assign(newSlot(), {
    project: 'r:/empty', profile: 'standard',
    createdAt: '2020-01-01 00:00:00', lastSeenAt: '2020-01-01 00:00:00',
  })
  const reclaimed = S.sweepEmptySlots()
  assert.deepEqual(reclaimed, ['r:/empty'])
  assert.equal(S.state.projects['r:/empty'], undefined)
  const archive = fs.readFileSync(path.join(dir, 'archive', 'dead-slots.jsonl'), 'utf8')
  assert.match(archive, /"kind":"empty-slot"/)
  assert.match(archive, /r:\/empty/)
})

test('死槽清扫:目录已删+超 TTL 才回收;开工记忆/档案记忆同样回收并归档', () => {
  const dir = tmpDir()
  const S = make(dir, 'D')
  S.load()
  const old = new Date(Date.now() - DEAD_SLOT_TTL_MS - 60 * 1000)
  const fmt = (d) => {
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  S.state.projects['r:/gone'] = Object.assign(newSlot(), {
    project: 'r:/gone', profile: 'standard',
    createdAt: fmt(old), lastSeenAt: fmt(old),
    ledger: [{ ts: fmt(old), from: 'pm', to: 'be', status: 'ok', summary: 'x', seq: 1 }],
  })
  const recent = new Date()
  S.state.activeProjects['r:/gone'] = { at: fmt(old), since: fmt(old), reason: 'kickoff' }
  S.state.activeProjects['r:/recent'] = { at: fmt(recent), since: fmt(recent), reason: 'kickoff' }
  S.state.activeProfiles['r:/gone'] = 'standard'
  const res = S.sweepDeadSlots((root) => root === 'r:/gone' || root === 'r:/recent')
  assert.ok(res.done.indexOf('r:/gone') !== -1)
  assert.equal(S.state.activeProjects['r:/gone'], undefined)
  assert.ok(S.state.activeProjects['r:/recent'], '未过 TTL 的开工记忆必须保留')
  assert.equal(S.state.activeProfiles['r:/gone'], undefined)
  const archive = fs.readFileSync(path.join(dir, 'archive', 'dead-slots.jsonl'), 'utf8')
  assert.match(archive, /"kind":"dead-slot"/)
  assert.match(archive, /"kind":"active-project"/)
  assert.match(archive, /"kind":"active-profile"/)
})

test('台账超过上限:计数并压一条溢出痕迹,长度不超过上限', () => {
  const dir = tmpDir()
  const S = make(dir, 'L')
  S.load()
  const slot = S.slotOf('r:/p', 'standard')
  const total = LEDGER_MAX + 3
  for (let i = 0; i < total; i += 1) S.pushLedger(slot, { from: 'pm', to: 'be', status: 'ok', summary: `row-${i}` })
  assert.equal(slot.ledger.length, LEDGER_MAX, `length=${slot.ledger.length}`)
  // 痕迹行也占一行:真正保留的记录行是 LEDGER_MAX-1 条
  assert.equal(slot.ledgerDropped, total - (LEDGER_MAX - 1))
  assert.equal(slot.ledger[0].seq, -1)
  assert.match(String(slot.ledger[0].status), /台账溢出/)
  assert.match(String(slot.ledger[0].note), new RegExp(`累计淘汰 ${slot.ledgerDropped} 行`))
})

test('摘要按 code point 截断,不产生孤立 surrogate', () => {
  const dir = tmpDir()
  const S = make(dir, 'U')
  S.load()
  const slot = S.slotOf('r:/p', 'standard')
  const full = 'a'.repeat(LEDGER_SUMMARY_MAX - 1) + '😀😀'
  const entry = S.pushLedger(slot, { from: 'pm', to: 'be', status: 'ok', summary: full })
  assert.equal(entry.summaryTruncated, true)
  assert.equal([...entry.summary].length, LEDGER_SUMMARY_MAX)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(entry.summary), false, '不得出现孤立高代理')
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(entry.summary), false, '不得出现孤立低代理')
})

test('dedupeHit / dedupeClear:失败后可回滚,重试不被判重复', () => {
  const dir = tmpDir()
  const S = make(dir, 'H')
  S.load()
  const now = Date.now()
  assert.equal(S.dedupeHit('k', now, 60000), false)
  assert.equal(S.dedupeHit('k', now + 10, 60000), true)
  assert.equal(S.dedupeClear('k'), true)
  assert.equal(S.dedupeHit('k', now + 20, 60000), false)
  assert.equal(S.dedupeClear('missing'), false)
})

test('角色绑定按 key 三向:跟随磁盘(对端删除的绑定不再复活,取 at 新者)', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.roleAgents = { pm: { agentId: 'old', at: '2026-01-01 00:00:00' }, be: { agentId: 'be-a', at: '2026-01-01 00:00:00' } }
  A.save()

  const warns = []
  const B = make(dir, 'B', warns); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('r:/p', 'standard')
  // B 从磁盘水合后**解绑 be**、改绑 pm、新增 qa —— 这些差分(含删除)必须落盘
  sb.roleAgents = { pm: { agentId: 'new', at: '2026-01-02 00:00:00' }, qa: { agentId: 'qa-b', at: '2026-01-02 00:00:00' } }
  B.save()

  A.save() // A 的镜像没碰 roleAgents → 跟随磁盘(而不是把本地旧值合并回去)
  const disk = readDisk(dir)
  assert.equal(disk.projects['r:/p'].roleAgents.pm.agentId, 'new')
  assert.equal(disk.projects['r:/p'].roleAgents.be, undefined, 'B 解绑的 be 不得被 A 的旧镜像复活')
  assert.ok(disk.projects['r:/p'].roleAgents.qa)
})

test('D-10 pendingAcks 跨实例合并:按 msgId 并集,状态取更后一档', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.pendingAcks = {
    m1: { from: 'pm', to: 'be', state: 'acked', sentAt: '2026-01-01 00:00:00', ackedAt: '2026-01-01 00:00:01', doneAt: '', summary: 'a' },
    m2: { from: 'pm', to: 'qa', state: 'sent', sentAt: '2026-01-01 00:00:02', ackedAt: '', doneAt: '', summary: 'b' },
  }
  A.save()

  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('r:/p', 'standard')
  sb.pendingAcks.m1 = Object.assign({}, sb.pendingAcks.m1, { state: 'done', doneAt: '2026-01-02 00:00:00' })
  sb.pendingAcks.m3 = { from: 'be', to: 'pm', state: 'sent', sentAt: '2026-01-01 00:00:03', ackedAt: '', doneAt: '', summary: 'c' }
  B.save()
  A.save()

  const disk = readDisk(dir)
  const acks = disk.projects['r:/p'].pendingAcks
  assert.equal(acks.m1.state, 'done', '对端把 m1 升到 done,合并不得回退')
  assert.ok(acks.m2, '对端未见过的 m2 必须保留')
  assert.equal(acks.m2.state, 'sent')
  assert.ok(acks.m3, '对端新增的 m3 必须进来')
})

test('lifetime 跨实例合并:按键取 max,不吞掉对方累计', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  A.state.lifetime.toolCalls = 100
  A.state.lifetime.relayCalls = 7
  A.save()
  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  B.state.lifetime.toolCalls = 150
  B.state.lifetime.relayCalls = 3
  B.state.lifetime.spawns = 2
  B.save()
  A.save()
  const disk = readDisk(dir)
  assert.equal(disk.lifetime.toolCalls, 150)
  assert.equal(disk.lifetime.relayCalls, 7)
  assert.equal(disk.lifetime.spawns, 2)
  assert.equal(typeof disk.lifetime.deliveries, 'number')
})

test('owner 写入 + 检测到另一个活跃实例时 health.peerActive 为真', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'; A.save()
  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  assert.equal(B.save(), true)
  assert.equal(B.health.peerActive, true)
  assert.equal(B.health.peerOwner.bootId, 'A')
  const disk = readDisk(dir)
  assert.equal(disk.owner.bootId, 'B')
})

test('清理崩溃残留的 .tmp 会跳过新文件', () => {
  const dir = tmpDir()
  const S = make(dir, 'T'); S.load()
  const fresh = path.join(dir, 'state.json.123-abc.tmp')
  const stale = path.join(dir, 'state.json.456-def.tmp')
  fs.writeFileSync(fresh, '{}')
  fs.writeFileSync(stale, '{}')
  const old = new Date(Date.now() - 60 * 60 * 1000)
  fs.utimesSync(stale, old, old)
  const swept = S.sweepStaleTmpFiles()
  assert.deepEqual(swept, ['state.json.456-def.tmp'])
  assert.equal(fs.existsSync(fresh), true)
  assert.equal(fs.existsSync(stale), false)
})

test('纯内存模式:不落盘、save 返回 false', () => {
  const S = createStore({ dir: '', bootId: 'M' })
  assert.equal(S.load().ok, false)
  assert.equal(S.save(), false)
  assert.equal(S.enabled, false)
})

test('stateDir 解析:DSH_HOME 优先,否则 ~/.dsh', () => {
  assert.equal(storeDirFor({ DSH_HOME: 'D:/home' }, 'C:/Users/x'), path.join('D:/home', 'dsh-dev-workflow'))
  assert.equal(storeDirFor({}, 'C:/Users/x'), path.join('C:/Users/x', '.dsh', 'dsh-dev-workflow'))
})

test('normalizeSlot / migrateState:形状异常不崩,未知字段保留', () => {
  assert.equal(normalizeSlot(5).slot, null)
  const norm = normalizeSlot({ project: 'R', ledger: 'bad', stats: { relayCalls: '3' }, extraField: { x: 1 } })
  assert.ok(norm.slot)
  assert.deepEqual(norm.slot.ledger, [])
  assert.equal(norm.slot.stats.relayCalls, 3)
  assert.deepEqual(norm.slot.extraField, { x: 1 })
  assert.ok(norm.fixups.indexOf('ledger') !== -1)
  assert.equal(migrateState({}).from, 0)
  const migrated = migrateState({ version: 1, projects: {} })
  assert.equal(migrated.from, 1)
  assert.equal(migrated.state.version, STATE_VERSION, '迁移后版本钉到本进程认识的 STATE_VERSION')
})

test('stats 扩展计数落盘后重载不丢(normalizeSlot 保留未知数值/字符串键)', () => {
  const dir = tmpDir()
  const A = make(dir, 'A')
  A.load()
  const slot = A.slotOf('f:/proj', 'standard')
  slot.stats.deliveryFallbacks = 2
  slot.stats.apiLints = 3
  slot.stats.stateSaves = 4
  slot.stats.futureMetric = 7
  slot.stats.futureNote = 'kept'
  assert.equal(A.save(), true)
  const disk = readDisk(dir)
  assert.equal(disk.projects['f:/proj'].stats.deliveryFallbacks, 2)
  const B = make(dir, 'B')
  B.load()
  const got = B.state.projects['f:/proj'].stats
  assert.equal(got.deliveryFallbacks, 2)
  assert.equal(got.apiLints, 3)
  assert.equal(got.stateSaves, 4)
  assert.equal(got.futureMetric, 7)
  assert.equal(got.futureNote, 'kept')
})

test('三向合并:本地删除 + 磁盘未变 → 删除生效(不再是并集复活)', () => {
  const dir = tmpDir()
  const S = make(dir, 'S'); S.load(); S.state.boot = 'S'
  const slot = S.slotOf('r:/p', 'standard')
  slot.roleAgents = { pm: { agentId: 'a', at: '2026-01-01 00:00:00' } }
  S.state.activeProjects['r:/p'] = { at: '2026-01-01 00:00:00', reason: 'kickoff' }
  assert.equal(S.save(), true)

  // 与 deactivate/unbindAll 同序:删内存里的绑定与开工记忆,再 save
  delete slot.roleAgents.pm
  delete S.state.activeProjects['r:/p']
  assert.equal(S.save(), true)

  const T = make(dir, 'T'); T.load()
  assert.equal(T.state.projects['r:/p'].roleAgents.pm, undefined, '删除不得被磁盘旧快照复活')
  assert.equal(T.state.activeProjects['r:/p'], undefined)
})

test('dirty/跳过写盘:F-16b 接口(读类无变更不重写,真实变更照写)', () => {
  const dir = tmpDir()
  const S = make(dir, 'S'); S.load(); S.state.boot = 'S'
  const slot = S.slotOf('r:/p', 'standard')
  S.pushLedger(slot, { from: 'pm', to: 'be', status: 'ok', summary: 'first' })
  assert.equal(S.save(), true)
  const written = fs.readFileSync(stateFile(dir), 'utf8')

  // 读类副作用(slotOf 刷新 lastSeenAt / 计数内存累加)不算真实变更
  S.slotOf('r:/p', 'standard')
  S.state.lifetime.toolCalls += 1
  slot.stats.relayCalls += 1
  assert.equal(S.hasDirty(), false, '只有噪声字段变化时应判定为干净')
  assert.equal(S.save({ skipIfClean: true }), 'skipped')
  assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), written, '跳过时不得重写')

  // 显式标脏 → 必须写
  S.markDirty()
  assert.equal(S.isDirty(), true)
  assert.equal(S.save({ skipIfClean: true }), true)
  assert.equal(S.hasDirty(), false)
  assert.equal(S.health.skippedSaves, 1)

  // 真实变更(台账)→ 必须写
  S.pushLedger(S.state.projects['r:/p'], { from: 'be', to: 'pm', status: 'ok', summary: 'reply' })
  assert.equal(S.hasDirty(), true)
  assert.equal(S.save({ skipIfClean: true }), true)
  assert.equal(readDisk(dir).projects['r:/p'].ledger.length, 2)
})

test('archive 收口字段 archivedAt 透传:写入后跨 reload/合并保留', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.archivedAt = '2026-10-29 12:00:00'
  assert.equal(A.save(), true)

  const B = make(dir, 'B'); B.load()
  assert.equal(B.state.projects['r:/p'].archivedAt, '2026-10-29 12:00:00')
  // 未知/新槽字段的双向保真:B 加自己的字段,再让 A(旧基线)save,两者都要在
  B.state.projects['r:/p'].customField = { note: 'new-slot-field' }
  assert.equal(B.save(), true)
  assert.equal(A.save(), true)
  const disk = readDisk(dir)
  assert.equal(disk.projects['r:/p'].archivedAt, '2026-10-29 12:00:00')
  assert.deepEqual(disk.projects['r:/p'].customField, { note: 'new-slot-field' })
})

test('M1 lastSaveDigest:normalizeSlot 透传、跨 reload 保留、合并取较新', () => {
  const dir = tmpDir()
  const rec1 = { relPath: 'docs/workflow/流程状态.md', sha256: 'a'.repeat(64), bytes: 1024, at: '2026-01-01 00:00:00' }
  const rec2 = { relPath: 'docs/workflow/流程状态.md', sha256: 'b'.repeat(64), bytes: 2048, at: '2026-01-02 00:00:00' }

  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.lastSaveDigest = rec1
  assert.equal(A.save(), true)

  // 新实例重载:对账引用不能丢(否则重启后 status 无法对账)
  const B = make(dir, 'B'); B.load()
  assert.deepEqual(B.state.projects['r:/p'].lastSaveDigest, rec1)
  B.state.boot = 'B'
  B.state.projects['r:/p'].lastSaveDigest = rec2
  assert.equal(B.save(), true)

  // A 的旧镜像不得把 B 更新的记录盖回去(取 at 新者)
  assert.equal(A.save(), true)
  assert.deepEqual(readDisk(dir).projects['r:/p'].lastSaveDigest, rec2)

  // normalizeSlot:合法对象原样透传;非法形状复位 null(不崩)
  assert.deepEqual(normalizeSlot({ project: 'R', lastSaveDigest: rec1 }).slot.lastSaveDigest, rec1)
  assert.equal(normalizeSlot({ project: 'R', lastSaveDigest: 'bad' }).slot.lastSaveDigest, null)
})

// ── 修复轮:sticky blocked / 锁 TOCTOU / 原子写 / emptySince / 台账截断 ─────

test('store sticky blocked:磁盘恢复可读后 save() 重试读盘并解除锁存', () => {
  const dir = tmpDir()
  const bad = '{ broken json'
  fs.writeFileSync(stateFile(dir), bad)
  const originalRename = fs.renameSync
  fs.renameSync = () => {
    const e = new Error('EPERM: simulated rename failure')
    e.code = 'EPERM'
    throw e
  }
  const warns = []
  const S = make(dir, 'B', warns)
  try {
    const probe = S.load()
    assert.equal(probe.blocked, true)
    assert.equal(S.health.blocked, true)
  } finally {
    fs.renameSync = originalRename
  }
  // 磁盘恢复成可读状态:save() 不得因为上一轮的锁存永久拒绝写盘
  fs.writeFileSync(stateFile(dir), JSON.stringify({
    version: 1, projects: {}, activeProjects: {}, activeProfiles: {},
  }))
  assert.equal(S.health.blocked, true)
  assert.equal(S.save(), true, '磁盘可读后 save 应重试读盘并写盘')
  assert.equal(S.health.blocked, false, '读盘成功后必须解除锁存')
  assert.equal(S.health.ok, true)
  const disk = readDisk(dir)
  assert.equal(disk.owner.bootId, 'B')
  assert.ok(warns.length >= 1)
})

test('store sticky blocked:读失败只告警一次;成功 load 复位 blocked', () => {
  const dir = tmpDir()
  fs.writeFileSync(stateFile(dir), JSON.stringify({ version: 1, projects: {} }))
  const warns = []
  const S = make(dir, 'R', warns)
  const original = fs.readFileSync
  fs.readFileSync = (p, ...rest) => {
    if (String(p) === stateFile(dir)) {
      const e = new Error('EACCES: simulated read failure')
      e.code = 'EACCES'
      throw e
    }
    return original.call(fs, p, ...rest)
  }
  try {
    assert.equal(S.load().blocked, true)
    assert.equal(S.load().blocked, true, '锁存期间照样读失败')
  } finally {
    fs.readFileSync = original
  }
  const readWarns = warns.filter((e) => /读取状态失败/.test(String((e && e.message) || e)))
  assert.equal(readWarns.length, 1, '同类读失败只告警一次,不刷宿主日志')
  const ok = S.load()
  assert.equal(ok.ok, true)
  assert.equal(S.health.blocked, false, '成功 load 必须复位 blocked')
  assert.equal(S.save(), true)
})

test('锁接管 TOCTOU:陈旧锁先 rename 再删,不留 .stale 残留', () => {
  const dir = tmpDir()
  const S = make(dir, 'S')
  S.load()
  S.slotOf('r:/p', 'standard')
  const lock = path.join(dir, 'state.json.lock')
  fs.writeFileSync(lock, '12345 2020-01-01 00:00:00 stale-owner\n')
  const old = new Date(Date.now() - 60 * 60 * 1000)
  fs.utimesSync(lock, old, old)
  assert.equal(S.save(), true)
  assert.equal(fs.existsSync(lock), false, '自己拿的锁应被释放')
  const leftovers = fs.readdirSync(dir).filter((n) => n.startsWith('state.json.lock.'))
  assert.deepEqual(leftovers, [], '陈旧锁接管不得留下 .stale/.release 半截文件')
})

test('锁释放 TOCTOU:锁被接管时按 nonce 校验,不删别人的锁', () => {
  const dir = tmpDir()
  const S = make(dir, 'S')
  S.load()
  S.slotOf('r:/p', 'standard')
  const lock = path.join(dir, 'state.json.lock')
  const original = fs.renameSync
  let injected = false
  fs.renameSync = (src, dest) => {
    const out = original(src, dest)
    // 在"数据文件已 rename"之后、"释放锁"之前,模拟另一个进程接管了锁
    if (!injected && String(dest) === stateFile(dir)) {
      injected = true
      fs.writeFileSync(lock, '99999 2026-01-01 00:00:00 foreign-token\n')
    }
    return out
  }
  try {
    assert.equal(S.save(), true)
  } finally {
    fs.renameSync = original
  }
  assert.equal(injected, true)
  assert.match(fs.readFileSync(lock, 'utf8'), /foreign-token/, '不得删除已被别人接管的锁')
  const leftovers = fs.readdirSync(dir).filter((n) => n.startsWith('state.json.lock.'))
  assert.deepEqual(leftovers, [], '校验失败后不得留下 .release 半截文件')
})

test('原子写:落盘前 fsync 临时文件;fsync 失败不 rename 覆盖原文件', () => {
  const dir = tmpDir()
  const S = make(dir, 'A')
  S.load()
  S.state.boot = 'A'
  S.slotOf('r:/p', 'standard')
  const originalFsync = fs.fsyncSync
  let fsyncs = 0
  fs.fsyncSync = (fd) => { fsyncs += 1; return originalFsync(fd) }
  try {
    assert.equal(S.save(), true)
  } finally {
    fs.fsyncSync = originalFsync
  }
  assert.ok(fsyncs >= 1, '写盘必须 fsync(而不是只 writeFileSync + rename)')
  const before = fs.readFileSync(stateFile(dir), 'utf8')

  const originalFsync2 = fs.fsyncSync
  fs.fsyncSync = () => {
    const e = new Error('EIO: simulated fsync failure')
    e.code = 'EIO'
    throw e
  }
  let failed
  try {
    S.state.boot = 'B'
    failed = S.save()
  } finally {
    fs.fsyncSync = originalFsync2
  }
  assert.equal(failed, false, 'fsync 失败必须如实返回 false')
  assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), before, 'fsync 失败时不得 rename 覆盖原文件')
  const tmps = fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))
  assert.deepEqual(tmps, [], '失败必须清掉半截临时文件')
})

test('台账备注按 code point 截 160;全文边车文件名用 16 位 hex', () => {
  const dir = tmpDir()
  const S = make(dir, 'L')
  S.load()
  const slot = S.slotOf('R:/ledger', 'standard')
  const note = 'a'.repeat(159) + '😀😀'
  const entry = S.pushLedger(slot, { from: 'pm', to: 'be', status: 'ok', summary: 's', note })
  assert.equal([...entry.note].length, 160)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(entry.note), false, '不得出现孤立高代理')
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(entry.note), false, '不得出现孤立低代理')

  // 长摘要触发全文边车:文件名必须是 16 位 hex(8 位在多项目下会撞名合并)
  S.pushLedger(slot, { from: 'pm', to: 'be', status: 'ok', summary: 'x'.repeat(LEDGER_SUMMARY_MAX + 5) })
  const files = fs.readdirSync(path.join(dir, 'ledger'))
  assert.equal(files.length, 1)
  assert.match(files[0], /^[0-9a-f]{16}\.jsonl$/, `边车文件名应为 16 位 hex:${files[0]}`)
})

test('空槽 TTL:slotOf 不刷新 emptySince;非空清除、变空重新计时', () => {
  const dir = tmpDir()
  const S = make(dir, 'E')
  S.load()
  const fmt = (d) => {
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  const old = new Date(Date.now() - SWEEP_EMPTY_TTL_MS - 60 * 1000)
  const nowText = fmt(new Date())

  const slot = S.slotOf('r:/old', 'standard')
  assert.notEqual(slot.emptySince, '', '新槽创建即记 emptySince')
  slot.createdAt = fmt(old)
  slot.emptySince = fmt(old)
  slot.lastSeenAt = nowText
  S.slotOf('r:/old', 'standard') // 只读访问:lastSeenAt 会刷新,但 emptySince 不许动
  assert.equal(slot.emptySince, fmt(old), 'slotOf 不得刷新 emptySince(否则 7 天永远不到点)')
  assert.deepEqual(S.sweepEmptySlots(), ['r:/old'], '老空槽只读后仍应到点回收')

  const fresh = S.slotOf('r:/fresh', 'standard')
  fresh.createdAt = fmt(old) // createdAt 很老,但它是刚变空的
  fresh.emptySince = nowText
  assert.deepEqual(S.sweepEmptySlots(), [], 'emptySince 未到 7 天不得回收')

  const busy = S.slotOf('r:/busy', 'standard')
  busy.stats.relayCalls = 1
  S.slotOf('r:/busy', 'standard')
  assert.equal(busy.emptySince, '', '有内容的槽必须清空 emptySince')
  busy.stats.relayCalls = 0
  S.slotOf('r:/busy', 'standard')
  assert.notEqual(busy.emptySince, '', '变回空槽时必须重新开始计时')
})


test('normalizeSlot:旧 teamNames 迁移到 subagentNames,旧键删除', () => {
  const slot = Object.assign(newSlot(), { teamNames: { pm: 'pm-abc', arch: 'arch' } })
  const { slot: norm } = normalizeSlot(slot)
  assert.deepEqual(norm.subagentNames, { pm: 'pm-abc', arch: 'arch' })
  assert.equal(Object.hasOwn(norm, 'teamNames'), false)
})

// ── WP-08:B-16 仲裁截断 / B-27 Windows 存储健壮性 ───────────────────────────

test('B-16 pushArbitration:超 8192 字节记 originalBytes/truncated,不劈多字节', () => {
  const dir = tmpDir()
  const S = make(dir, 'A')
  S.load()
  const slot = S.slotOf('R:/arb', 'standard')
  const ascii = 'x'.repeat(ARBITRATION_MSG_MAX + 100)
  const rec = S.pushArbitration(slot, { from: 'pm', to: 'be', reason: 'limit', msg: ascii })
  assert.equal(rec.truncated, true)
  assert.equal(rec.originalBytes, ARBITRATION_MSG_MAX + 100)
  assert.equal(rec.bytes, ARBITRATION_MSG_MAX)
  assert.equal(Buffer.byteLength(rec.msg, 'utf8'), ARBITRATION_MSG_MAX)

  // 多字节附件:按字节截且不能切出半个字符
  const mb = '你'.repeat(3000) // 9000 字节
  const rec2 = S.pushArbitration(slot, { from: 'pm', to: 'be', reason: 'deadlock', msg: mb })
  assert.equal(rec2.truncated, true)
  assert.equal(rec2.originalBytes, 9000)
  assert.ok(rec2.bytes <= ARBITRATION_MSG_MAX)
  assert.equal([...rec2.msg].length * 3, rec2.bytes, '存的是完整 code point')
  assert.doesNotMatch(rec2.msg, /\uFFFD/)

  // 未超限:不标截断
  const rec3 = S.pushArbitration(slot, { from: 'pm', to: 'be', reason: 'limit', msg: 'short' })
  assert.equal(rec3.truncated, false)
  assert.equal(rec3.originalBytes, undefined)
  assert.equal(rec3.bytes, 5)

  // 取出时元数据仍在(队列是正文唯一副本)
  const drained = S.drainArbitration(slot)
  assert.equal(drained[0].originalBytes, ARBITRATION_MSG_MAX + 100)
  assert.equal(drained[1].originalBytes, 9000)
  assert.equal(drained[2].truncated, false)
})

test('B-27 renameWithRetrySync:EPERM/EBUSY 指数退避重试 3 次;其它错误立即失败', () => {
  assert.equal(isRetryableRenameError({ code: 'EPERM' }), true)
  assert.equal(isRetryableRenameError({ code: 'EBUSY' }), true)
  assert.equal(isRetryableRenameError({ code: 'ENOENT' }), false)

  const sleeps = []
  let attempts = 0
  const fake = {
    renameSync() {
      attempts += 1
      if (attempts <= 2) {
        const e = new Error('locked')
        e.code = attempts === 1 ? 'EPERM' : 'EBUSY'
        throw e
      }
      return 'moved'
    },
  }
  const ok = renameWithRetrySync(fake, 'a', 'b', { sleep: (ms) => sleeps.push(ms) })
  assert.equal(ok.ok, true)
  assert.equal(ok.attempts, 3)
  assert.deepEqual(sleeps, [10, 20], '重试退避 10/20/40ms')

  // 三次重试仍失败:共 4 次尝试、退避 10/20/40
  const sleeps2 = []
  let n = 0
  const always = { renameSync() { n += 1; const e = new Error('busy'); e.code = 'EBUSY'; throw e } }
  const failed = renameWithRetrySync(always, 'a', 'b', { sleep: (ms) => sleeps2.push(ms) })
  assert.equal(failed.ok, false)
  assert.equal(failed.attempts, 4)
  assert.deepEqual(sleeps2, [10, 20, 40])

  // 非瞬时错误:不重试
  const sleeps3 = []
  let m = 0
  const denied = { renameSync() { m += 1; const e = new Error('denied'); e.code = 'EACCES'; throw e } }
  const bad = renameWithRetrySync(denied, 'a', 'b', { sleep: (ms) => sleeps3.push(ms) })
  assert.equal(bad.ok, false)
  assert.equal(bad.attempts, 1)
  assert.deepEqual(sleeps3, [])
})

test('B-27 save 对 state.json rename 的 EPERM 瞬时失败自动重试成功', () => {
  const dir = tmpDir()
  const S = make(dir, 'A')
  S.load()
  S.state.boot = 'A'
  S.slotOf('r:/retry', 'standard').stats.relayCalls = 1
  const original = fs.renameSync
  let stateRenameAttempts = 0
  fs.renameSync = (src, dest) => {
    if (String(dest) === stateFile(dir)) {
      stateRenameAttempts += 1
      if (stateRenameAttempts <= 2) {
        const e = new Error(`simulated ${stateRenameAttempts === 1 ? 'EPERM' : 'EBUSY'}`)
        e.code = stateRenameAttempts === 1 ? 'EPERM' : 'EBUSY'
        throw e
      }
    }
    return original(src, dest)
  }
  try {
    assert.equal(S.save(), true, '瞬时 EPERM/EBUSY 重试后必须写成功')
  } finally {
    fs.renameSync = original
  }
  assert.equal(stateRenameAttempts, 3)
  assert.equal(readDisk(dir).projects['r:/retry'].stats.relayCalls, 1, '重试后内容完整落盘')
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), [])
})

test('B-27 遗留锁临时文件:清扫 .stale-*/.release-*,新文件保留', () => {
  const dir = tmpDir()
  const S = make(dir, 'S')
  S.load()
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  const staleOld = path.join(dir, 'state.json.lock.stale-123-abc')
  const releaseOld = path.join(dir, 'state.json.lock.release-456-def')
  const staleFresh = path.join(dir, 'state.json.lock.stale-789-fresh')
  const lockItself = path.join(dir, 'state.json.lock')
  fs.writeFileSync(staleOld, 'x')
  fs.writeFileSync(releaseOld, 'y')
  fs.writeFileSync(staleFresh, 'z')
  for (const f of [staleOld, releaseOld]) fs.utimesSync(f, old, old)
  const swept = S.sweepStaleTmpFiles()
  assert.ok(swept.includes('state.json.lock.stale-123-abc'))
  assert.ok(swept.includes('state.json.lock.release-456-def'))
  assert.equal(fs.existsSync(staleOld), false)
  assert.equal(fs.existsSync(releaseOld), false)
  assert.equal(fs.existsSync(staleFresh), true, '新临时文件可能正被别的进程使用,不得删')
  assert.equal(fs.existsSync(lockItself), false, '锁文件本身不在清扫范围')
  assert.equal(S.health.sweptLockTemps, 2)
})

// ── WP-09 根 key 归一 / state.json 迁移 ──────────────────────────────────────

/** 构造一个带内容的槽(createdAt 可控,ledger 行数可控)。 */
function slotAt(project, at, profile, ledgerRows) {
  const slot = Object.assign(newSlot(), { project, profile, createdAt: at })
  for (let i = 0; i < (ledgerRows || 0); i += 1) {
    slot.ledger.push({ ts: 'T', from: 'pm', to: 'be', status: 'ok', summary: `row${i}` })
  }
  return slot
}

test('WP-09 canonicalizeStateRoots:旧 key 归一、冲突保留最新/最多、迁移记录、二次幂等', () => {
  const empty = {
    version: 1, projects: {}, projectQuarantine: {}, activeProjects: {},
    activeProfiles: {}, presetSuppressed: {}, dedupe: {},
  }
  // 已经是 canonical 的键:不迁移、不产生记录
  const same = canonicalizeStateRoots(Object.assign({}, empty, {
    projects: { 'r:/same': slotAt('r:/same', '2026-01-01 00:00:00', 'standard', 1) },
  }))
  assert.equal(same.changed, false)
  assert.deepEqual(same.records, [])
  assert.equal(same.state.migrations, undefined, '未迁移不得凭空写 migrations')

  const out = canonicalizeStateRoots({
    ...empty,
    projects: {
      'R:/P': slotAt('R:/P', '2026-01-01 00:00:00', 'old', 1),
      'r:/P/': slotAt('r:/P/', '2026-02-01 00:00:00', 'newest', 0),
      'r:/P': slotAt('r:/P', '2026-01-15 00:00:00', 'canonical', 5),
    },
    activeProjects: { 'R:/P': { at: '2026-01-01 00:00:00' }, 'r:/P/': { at: '2026-02-01 00:00:00' } },
    activeProfiles: { 'R:/P': 'standard', 'r:/P/': 'standard' },
    presetSuppressed: { 'R:/P': { at: '2026-01-01 00:00:00' } },
  })
  assert.equal(out.changed, true)
  assert.deepEqual(Object.keys(out.state.projects), ['r:/P'])
  assert.equal(out.state.projects['r:/P'].profile, 'newest', '同一 canonical key 冲突时最新 at 胜出')
  assert.equal(out.state.projects['r:/P'].project, 'r:/P', '槽的 project 字段同步成 canonical')
  assert.deepEqual(Object.keys(out.state.activeProjects), ['r:/P'])
  assert.equal(out.state.activeProjects['r:/P'].at, '2026-02-01 00:00:00')
  assert.deepEqual(Object.keys(out.state.activeProfiles), ['r:/P'])
  assert.equal(out.state.activeProfiles['r:/P'], 'standard')
  assert.equal(out.state.schemaVersion, ROOT_STATE_SCHEMA)
  assert.match(String(out.state.migratedAt), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  const rows = out.state.migrations
  const byFrom = {}
  for (const r of rows) byFrom[`${r.field}|${r.from}`] = r
  assert.equal(byFrom['projects|R:/P'].to, 'r:/P')
  assert.equal(byFrom['projects|R:/P'].reason, 'root-conflict')
  assert.equal(byFrom['projects|r:/P/'].to, 'r:/P')
  assert.equal(byFrom['projects|r:/P/'].reason, 'root-conflict')
  assert.ok(byFrom['projects|R:/P'].keptBytes > 0)
  assert.ok(byFrom['projects|R:/P'].droppedBytes > 0)
  assert.equal(byFrom['activeProjects|R:/P'].reason, 'root-canonical')
  assert.equal(byFrom['activeProjects|r:/P/'].reason, 'root-conflict')
  assert.equal(byFrom['activeProfiles|R:/P'].to, 'r:/P')
  assert.equal(byFrom['presetSuppressed|R:/P'].to, 'r:/P')
  // 本来就是 canonical 的 'r:/P' 不产生迁移记录
  assert.equal(rows.some((r) => r.from === 'r:/P'), false)
  assert.equal(rows.some((r) => !r.from || !r.to || !r.reason || !r.at), false, '每条形如 {at,from,to,reason,...}')

  // 同一份样本的二次调用:改动数为 0、记录不追加(幂等)
  const again = canonicalizeStateRoots(JSON.parse(JSON.stringify(out.state)))
  assert.equal(again.changed, false)
  assert.equal(again.records.length, 0)
  assert.deepEqual(again.state.migrations, out.state.migrations)

  // 平手 at 时"内容最多"胜出
  const tie = canonicalizeStateRoots(Object.assign({}, empty, {
    projects: {
      'R:/T': slotAt('R:/T', '2026-01-01 00:00:00', 'small', 0),
      'r:/T': slotAt('r:/T', '2026-01-01 00:00:00', 'big', 3),
    },
  }))
  assert.equal(tie.state.projects['r:/T'].profile, 'big')
})

test('WP-09 state.json 迁移:load 先备份、写回 canonical;第二次 load 幂等不再备份', () => {
  const dir = tmpDir()
  const raw = JSON.stringify({
    version: 1,
    boot: 'OLD',
    projects: {
      'R:/Demo': slotAt('R:/Demo', '2020-01-01 00:00:00', 'standard', 2),
      'r:/Demo': slotAt('r:/Demo', '2026-01-01 00:00:00', 'standard', 1),
    },
    activeProjects: {
      'R:/Demo': { at: '2020-01-01 00:00:00', reason: 'kickoff' },
      'r:/Demo/': { at: '2026-01-01 00:00:00', reason: 'kickoff' },
    },
    activeProfiles: { 'R:/Demo': 'standard' },
    presetSuppressed: { 'R:/Demo': { at: '2020-01-01 00:00:00' } },
    dedupe: {},
  }, null, 1)
  fs.writeFileSync(stateFile(dir), raw)

  const A = make(dir, 'A')
  const res = A.load()
  assert.equal(res.ok, true)
  assert.equal(res.migration, 'ok')
  assert.equal(A.health.migration, 'ok')
  assert.ok(A.health.migrationCount > 0, '回执/健康度要能看见迁移了多少条')
  assert.match(String(res.migrationBackup), /state\.json\.bak-/)
  assert.match(String(res.migrationBackup), /state\.json\.bak-\d{14}$/, '备份名带时间戳')

  const disk = readDisk(dir)
  assert.equal(disk.projects['R:/Demo'], undefined, '旧 key 必须消失(否则会继续分裂)')
  assert.ok(disk.projects['r:/Demo'], '归一后的槽必须写回磁盘')
  assert.equal(disk.projects['r:/Demo'].profile, 'standard')
  assert.equal(disk.activeProjects['R:/Demo'], undefined)
  assert.equal(disk.activeProjects['r:/Demo'].reason, 'kickoff')
  assert.equal(disk.activeProfiles['R:/Demo'], undefined)
  assert.equal(disk.activeProfiles['r:/Demo'], 'standard')
  assert.equal(disk.presetSuppressed['R:/Demo'], undefined)
  assert.ok(disk.presetSuppressed['r:/Demo'])
  assert.equal(disk.schemaVersion, ROOT_STATE_SCHEMA)
  assert.ok(String(disk.migratedAt).length > 0)
  assert.ok(Array.isArray(disk.migrations) && disk.migrations.length >= 4, JSON.stringify(disk.migrations))

  const baks = fs.readdirSync(dir).filter((n) => /^state\.json\.bak-/.test(n))
  assert.equal(baks.length, 1, '迁移备份只写一次')
  assert.equal(fs.readFileSync(path.join(dir, baks[0]), 'utf8'), raw, '备份必须是迁移前的原始字节')

  // 迁移后三个等价写法命中同一个槽
  assert.equal(A.slotOf('R:/Demo', undefined), A.slotOf('r:/Demo/', undefined))
  assert.equal(A.slotOf('r:\\Demo', undefined), A.slotOf('r:/Demo', undefined))

  // 第二次 load:已无旧 key → 不再备份、不再新增迁移记录、不改写文件
  const before = fs.readFileSync(stateFile(dir), 'utf8')
  const B = make(dir, 'B')
  const res2 = B.load()
  assert.equal(res2.migration, undefined)
  assert.equal(B.health.migration, '', '没有迁移发生就不该报迁移态')
  assert.equal(fs.readdirSync(dir).filter((n) => /^state\.json\.bak-/.test(n)).length, 1, '第二次不得再备份')
  assert.deepEqual(readDisk(dir).migrations, disk.migrations, '第二次不得新增迁移记录')
  assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), before, '第二次 load 不应重写 state.json')
})

test('WP-09 迁移备份失败:不写盘、回 migration_failed + 备份路径', () => {
  const dir = tmpDir()
  const raw = JSON.stringify({
    version: 1, projects: { 'R:/P': slotAt('R:/P', '2020-01-01 00:00:00', 'standard', 1) },
    activeProjects: {}, activeProfiles: {}, presetSuppressed: {}, dedupe: {},
  }, null, 1)
  fs.writeFileSync(stateFile(dir), raw)
  const originalCopy = fs.copyFileSync
  fs.copyFileSync = () => { const e = new Error('EPERM: simulated'); e.code = 'EPERM'; throw e }
  try {
    const S = make(dir, 'X')
    // 迁移需要锁:此处不模拟锁冲突,只看备份失败路径
    const res = S.load()
    assert.equal(res.migration, 'failed')
    assert.equal(res.migrationCode, 'backup')
    assert.match(String(res.migrationError), /备份失败|未写盘/)
    assert.match(String(res.migrationBackup), /state\.json\.bak-/)
    assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), raw, '迁移失败不得改写 state.json')
    // 内存态仍是可用的(旧 key 已在内存归一),但绝不能再写盘成"无备份的迁移"
    assert.ok(S.state.projects['r:/P'])
  } finally {
    fs.copyFileSync = originalCopy
  }
  // 恢复后再次 load 能正常迁移
  const ok = make(dir, 'Y')
  assert.equal(ok.load().migration, 'ok')
  assert.ok(readDisk(dir).projects['r:/P'])
})

test('WP-09 迁移写盘失败:磁盘原样保留、回 migration_failed + 备份', () => {
  const dir = tmpDir()
  const raw = JSON.stringify({
    version: 1, projects: { 'R:/W': slotAt('R:/W', '2020-01-01 00:00:00', 'standard', 1) },
    activeProjects: {}, activeProfiles: {}, presetSuppressed: {}, dedupe: {},
  }, null, 1)
  fs.writeFileSync(stateFile(dir), raw)
  const originalRename = fs.renameSync
  fs.renameSync = (src, dest) => {
    if (String(dest) === stateFile(dir)) {
      const e = new Error('EACCES: simulated'); e.code = 'EACCES'; throw e
    }
    return originalRename(src, dest)
  }
  try {
    const S = make(dir, 'Z')
    const res = S.load()
    assert.equal(res.migration, 'failed')
    assert.equal(res.migrationCode, 'write')
    assert.match(String(res.migrationError), /未写盘|备份在/)
    assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), raw, '写盘失败必须保留原文件')
    const baks = fs.readdirSync(dir).filter((n) => /^state\.json\.bak-/.test(n))
    assert.equal(baks.length, 1, '失败前已备份(可回滚/取证)')
  } finally {
    fs.renameSync = originalRename
  }
})

// ── WP-14 / D-10:显式 ack 的槽字段 pendingAcks ─────────────────────────────

test('D-10 pendingAcks:旧槽缺省归一为 {},条目字段补默认,非法条目丢弃', () => {
  // 旧槽(盘上没有 pendingAcks)必须静默兼容,不报形状异常
  const old = normalizeSlot({ project: 'R' })
  assert.deepEqual(old.slot.pendingAcks, {})
  assert.equal(old.slot.pendingAcksDropped, 0)
  assert.equal(old.fixups.indexOf('pendingAcks'), -1, '旧槽缺字段是兼容,不是形状异常')

  const norm = normalizeSlot({
    project: 'R',
    pendingAcks: {
      'm-abc-0001': { from: 'pm', to: 'arch', sentAt: '2026-12-02 10:00:00', delivery: { ok: true, via: 'subagent-direct' } },
      'm-abc-0002': {
        from: 'pm', to: 'qa', expectsAck: true, state: 'done', sentAt: '2026-12-02 10:01:00',
        ackedAt: '2026-12-02 10:02:00', doneAt: '2026-12-02 10:03:00',
        delivery: { ok: false, via: '' }, summary: '摘要',
      },
      'm-bad-1': 'not-an-object',
      'm-bad-2': { state: 'weird', delivery: 'nope' },
    },
  })
  const live = norm.slot.pendingAcks['m-abc-0001']
  assert.equal(live.expectsAck, true, 'expectsAck 缺省补 true')
  assert.equal(live.state, 'sent', 'state 缺省补 sent')
  assert.equal(live.ackedAt, '')
  assert.equal(live.doneAt, '')
  assert.equal(live.summary, '')
  assert.deepEqual(live.delivery, { ok: true, via: 'subagent-direct' })
  const done = norm.slot.pendingAcks['m-abc-0002']
  assert.equal(done.state, 'done')
  assert.equal(done.ackedAt, '2026-12-02 10:02:00')
  assert.equal(done.summary, '摘要')
  const bad = norm.slot.pendingAcks['m-bad-2']
  assert.equal(bad.state, 'sent', '未知 state 归一成 sent(不崩)')
  assert.deepEqual(bad.delivery, { ok: false, via: '' })
  assert.equal(norm.slot.pendingAcks['m-bad-1'], undefined, '非对象条目丢弃')
  assert.ok(norm.fixups.some((f) => String(f).indexOf('pendingAcks') !== -1))
})

test('D-10 pendingAcks 上限 200:按 sentAt 最旧淘汰并累计 pendingAcksDropped,重复归一幂等', () => {
  const acks = {}
  for (let i = 0; i < 205; i += 1) {
    const hh = String(10 + Math.floor(i / 60)).padStart(2, '0')
    const mm = String(i % 60).padStart(2, '0')
    acks[`m-t-${String(i).padStart(4, '0')}`] = {
      from: 'pm', to: 'arch', expectsAck: true, state: 'sent',
      sentAt: `2026-12-02 ${hh}:${mm}:00`, ackedAt: '', doneAt: '',
      delivery: { ok: true, via: 'subagent-direct' }, summary: `s${i}`,
    }
  }
  const first = normalizeSlot({ project: 'R', pendingAcks: acks })
  assert.equal(Object.keys(first.slot.pendingAcks).length, 200)
  assert.equal(first.slot.pendingAcksDropped, 5, '淘汰数必须累计可见')
  // 淘汰的正是 sentAt 最旧的 5 条
  for (let i = 0; i < 5; i += 1) {
    assert.equal(first.slot.pendingAcks[`m-t-${String(i).padStart(4, '0')}`], undefined, `最旧第 ${i} 条应被淘汰`)
  }
  assert.ok(first.slot.pendingAcks['m-t-0204'], '最新一条必须保留')
  assert.ok(first.fixups.some((f) => /pendingAcks/.test(String(f))))
  // 幂等:再归一一次不再淘汰、不再加计数
  const again = normalizeSlot(first.slot)
  assert.equal(Object.keys(again.slot.pendingAcks).length, 200)
  assert.equal(again.slot.pendingAcksDropped, 5)
})

test('D-10 pendingAcks 落盘/重载保真(旧 state 没有该字段也能正常加载)', () => {
  const dir = tmpDir()
  const A = make(dir, 'A')
  A.load()
  A.state.boot = 'A'
  const slot = A.slotOf('r:/p', 'standard')
  slot.pendingAcks['m-rt-0001'] = {
    from: 'pm', to: 'arch', expectsAck: true, state: 'sent',
    sentAt: '2026-12-02 10:00:00', ackedAt: '', doneAt: '',
    delivery: { ok: true, via: 'subagent-direct' }, summary: '摘要',
  }
  assert.equal(A.save(), true)

  const B = make(dir, 'B')
  B.load()
  const got = B.state.projects['r:/p'].pendingAcks['m-rt-0001']
  assert.ok(got, '重载后 pendingAcks 不能丢')
  assert.equal(got.from, 'pm')
  assert.equal(got.to, 'arch')
  assert.equal(got.expectsAck, true)
  assert.equal(got.state, 'sent')
  assert.equal(got.summary, '摘要')
  assert.deepEqual(got.delivery, { ok: true, via: 'subagent-direct' })

  // 旧 state 文件(槽里没有 pendingAcks)照样加载成 {} —— 不需要迁移脚本
  const C = make(dir, 'C')
  C.load()
  const raw = readDisk(dir)
  delete raw.projects['r:/p'].pendingAcks
  fs.writeFileSync(stateFile(dir), JSON.stringify(raw, null, 1))
  const D = make(dir, 'D')
  const res = D.load()
  assert.equal(res.ok, true, `旧 state 必须能加载:${JSON.stringify(res)}`)
  assert.deepEqual(D.state.projects['r:/p'].pendingAcks, {})
})

// ── WP-24 / D-22:自动流程引擎状态(槽字段 engine) ───────────────────────────

test('WP-24 engine:newSlot 默认 off;旧槽缺省静默归一;坏形状复位并记 fixup', () => {
  const fresh = newSlot()
  assert.equal(fresh.engine.state, 'off')
  assert.deepEqual(fresh.engine.pausedRoles, [])
  assert.equal(fresh.engine.pendingRequirement, null)
  for (const k of ['rounds', 'actions', 'spawns', 'failures']) assert.equal(fresh.engine[k], 0, k)

  // 旧槽(盘上没有 engine)是兼容,不是形状异常
  const old = normalizeSlot({ project: 'R' })
  assert.equal(old.slot.engine.state, 'off')
  assert.equal(old.fixups.indexOf('engine'), -1)

  // 非对象 → 复位为默认并点名
  const bad = normalizeSlot({ project: 'R', engine: 'not-an-object' })
  assert.equal(bad.slot.engine.state, 'off')
  assert.ok(bad.fixups.includes('engine'))

  // 部分字段/脏值:逐字段归一(未知 state 回落 off、计数取非负整数、暂停角色去重)
  const partial = normalizeSlot({
    project: 'R',
    engine: {
      state: 'paused_on_requirement_gate',
      pausedReason: 'deferred',
      pausedRoles: ['be', 'be', '', 5],
      pendingRequirement: { state: 'pending' },
      rounds: '4',
      actions: -1,
      spawns: 2.7,
      failures: 'x',
    },
  })
  assert.equal(partial.slot.engine.state, 'paused_on_requirement_gate')
  assert.equal(partial.slot.engine.pausedReason, 'deferred')
  assert.deepEqual(partial.slot.engine.pausedRoles, ['be'])
  assert.deepEqual(partial.slot.engine.pendingRequirement, { state: 'pending' })
  assert.equal(partial.slot.engine.rounds, 4)
  assert.equal(partial.slot.engine.actions, 0)
  assert.equal(partial.slot.engine.spawns, 2)
  assert.equal(partial.slot.engine.failures, 0)
  const unknownState = normalizeSlot({ project: 'R', engine: { state: 'weird' } })
  assert.equal(unknownState.slot.engine.state, 'off')
  // 归一幂等
  assert.deepEqual(normalizeSlot(partial.slot).slot.engine, partial.slot.engine)
})

test('WP-24 engine 参与空槽判定:显式开过/跑过的槽不被空槽 TTL 回收', () => {
  const idle = newSlot()
  assert.equal(isEmptySlot(idle), true, '默认 off 的空槽仍是空槽')
  assert.equal(isEmptySlot(Object.assign(newSlot(), { engine: { state: 'running' } })), false)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { engine: { state: 'off', rounds: 1 } })), false)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { engine: { state: 'off', enabledAt: '2026-12-02 10:00:00' } })), false)
})

test('WP-24 engine 合并:按 updatedAt 新者保真(不改回旧状态),单调计数取 max', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.engine = Object.assign(newSlot().engine, { state: 'off', updatedAt: '2026-01-01 00:00:00' })
  assert.equal(A.save(), true)

  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('r:/p', 'standard')
  sb.engine = Object.assign(newSlot().engine, {
    state: 'running',
    enabledAt: '2026-01-02 00:00:00',
    updatedAt: '2026-01-02 00:00:00',
    lastAction: 'engine:on',
    rounds: 2,
    actions: 3,
    spawns: 1,
    failures: 0,
  })
  assert.equal(B.save(), true)

  // A 的内存是更旧的状态:合并必须保留 B 的 running,不能把状态改回旧值
  const sa2 = A.slotOf('r:/p', 'standard')
  sa2.engine = Object.assign(newSlot().engine, {
    state: 'idle',
    updatedAt: '2026-01-01 12:00:00',
    lastAction: 'engine:step',
    rounds: 1,
    actions: 1,
    spawns: 1,
    failures: 2,
  })
  assert.equal(A.save(), true)
  const disk = readDisk(dir).projects['r:/p'].engine
  assert.equal(disk.state, 'running', 'updatedAt 更新的 running 必须胜出')
  assert.equal(disk.lastAction, 'engine:on')
  assert.equal(disk.enabledAt, '2026-01-02 00:00:00')
  assert.equal(disk.rounds, 2, '单调计数取 max,不因合并回退')
  assert.equal(disk.actions, 3)
  assert.equal(disk.spawns, 1)
  assert.equal(disk.failures, 2, '任一侧的失败计数不能被合并吃掉')

  // 新进程重载后引擎状态保真
  const C = make(dir, 'C'); C.load()
  assert.equal(C.state.projects['r:/p'].engine.state, 'running')
  assert.equal(C.state.projects['r:/p'].engine.rounds, 2)
})

// ── 0.4.0 / 阶段2:自动续跑状态(槽字段 autoFlow) ──────────────────────────

test('0.4.0 autoFlow:newSlot 默认关;旧槽缺省静默;坏形状复位并记 fixup;脏值归一', () => {
  const fresh = newSlot()
  assert.deepEqual(fresh.autoFlow, {
    enabled: false, goal: '', goalDigest: '', startedAt: '', halted: false, lastTickAt: '', lastError: '',
  })
  // 旧槽(盘上没有 autoFlow)是兼容,不是形状异常
  const old = normalizeSlot({ project: 'R' })
  assert.deepEqual(old.slot.autoFlow, fresh.autoFlow)
  assert.equal(old.fixups.indexOf('autoFlow'), -1)
  // 非对象 → 复位为默认并点名(null/undefined 视为缺省,不点名)
  const bad = normalizeSlot({ project: 'R', autoFlow: 'on' })
  assert.equal(bad.slot.autoFlow.enabled, false)
  assert.ok(bad.fixups.includes('autoFlow'))
  assert.equal(normalizeSlot({ project: 'R', autoFlow: null }).fixups.includes('autoFlow'), false)
  // 部分字段/脏值:enabled/halted 只认严格 true,计数/字符串归一,未知字段丢弃
  const partial = normalizeSlot({
    project: 'R',
    autoFlow: {
      enabled: 'yes', halted: 1, goal: '做记账', goalDigest: 'd1', startedAt: '2026-12-04 10:00:00',
      lastTickAt: '2026-12-04 10:01:00', lastError: 'x', extra: 'drop',
    },
  })
  assert.equal(partial.slot.autoFlow.enabled, false)
  assert.equal(partial.slot.autoFlow.halted, false)
  assert.equal(partial.slot.autoFlow.goal, '做记账')
  assert.equal(partial.slot.autoFlow.lastError, 'x')
  assert.equal(Object.prototype.hasOwnProperty.call(partial.slot.autoFlow, 'extra'), false)
  // 归一幂等
  assert.deepEqual(normalizeSlot(partial.slot).slot.autoFlow, partial.slot.autoFlow)
})

test('0.4.0 autoFlow 参与空槽判定:开启/急停/起跑过的槽不被空槽 TTL 回收', () => {
  assert.equal(isEmptySlot(Object.assign(newSlot(), { autoFlow: { enabled: false } })), true, '默认关仍是空槽')
  assert.equal(isEmptySlot(Object.assign(newSlot(), { autoFlow: { enabled: true } })), false)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { autoFlow: { enabled: false, halted: true } })), false)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { autoFlow: { enabled: false, goal: '需求A' } })), false)
  assert.equal(isEmptySlot(Object.assign(newSlot(), { autoFlow: { enabled: false, startedAt: '2026-12-04 10:00:00' } })), false)
})

test('0.4.0 autoFlow 合并:startedAt 较新者胜出;同起跑 enabled=true 优先;同轮 halt 不被合并复活', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.autoFlow = {
    enabled: true, goal: '旧目标', goalDigest: 'd-old', startedAt: '2026-01-01 00:00:00',
    halted: false, lastTickAt: '', lastError: '',
  }
  assert.equal(A.save(), true)

  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('r:/p', 'standard')
  // B 起跑更新的一轮(startedAt 更晚)——合并必须保留新起跑,不被 A 的旧镜像改回
  sb.autoFlow = {
    enabled: true, goal: '新目标', goalDigest: 'd-new', startedAt: '2026-01-02 00:00:00',
    halted: false, lastTickAt: '2026-01-02 00:01:00', lastError: '',
  }
  assert.equal(B.save(), true)

  const sa2 = A.slotOf('r:/p', 'standard')
  sa2.autoFlow = Object.assign({}, sa2.autoFlow, { lastError: 'local' })
  assert.equal(A.save(), true)
  let disk = readDisk(dir).projects['r:/p'].autoFlow
  assert.equal(disk.goal, '新目标', 'startedAt 较新者胜出')
  assert.equal(disk.goalDigest, 'd-new')
  assert.equal(disk.startedAt, '2026-01-02 00:00:00')
  assert.equal(disk.enabled, true)

  // 同一 startedAt:两侧都改了记录(enabled 不同)→ enabled=true 优先(明确口径)
  const C = make(dir, 'C'); C.load(); C.state.boot = 'C'
  const sc = C.slotOf('r:/p', 'standard')
  sc.autoFlow = Object.assign({}, sc.autoFlow, { enabled: false, lastError: '关了' })
  assert.equal(C.save(), true)
  const D = make(dir, 'D'); D.load(); D.state.boot = 'D'
  const sd = D.slotOf('r:/p', 'standard')
  sd.autoFlow = Object.assign({}, sd.autoFlow, { enabled: true, lastTickAt: '2026-01-02 00:02:00' })
  assert.equal(D.save(), true)
  const c2 = C.slotOf('r:/p', 'standard')
  c2.autoFlow = Object.assign({}, c2.autoFlow, { enabled: false, lastError: '又关了' })
  assert.equal(C.save(), true)
  disk = readDisk(dir).projects['r:/p'].autoFlow
  assert.equal(disk.enabled, true, '同 startedAt 并发:enabled=true 优先(不静默复活/丢失开启信号)')
})

test('0.4.0 autoFlow 合并:同轮 halt 是粘性的(不被并发 tick 复活);新起跑可重开', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.autoFlow = {
    enabled: true, goal: '需求A', goalDigest: 'dA', startedAt: '2026-01-01 00:00:00',
    halted: false, lastTickAt: '', lastError: '',
  }
  assert.equal(A.save(), true)

  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('r:/p', 'standard')
  sb.autoFlow = Object.assign({}, sb.autoFlow, { halted: true, lastError: '连续失败' })
  assert.equal(B.save(), true)

  // A 的旧镜像是"未停 + 晚一点的 tick":合并后必须仍是 halted(安全标记粘性)
  const sa2 = A.slotOf('r:/p', 'standard')
  sa2.autoFlow = Object.assign({}, sa2.autoFlow, { lastTickAt: '2026-01-01 00:05:00' })
  assert.equal(A.save(), true)
  let disk = readDisk(dir).projects['r:/p'].autoFlow
  assert.equal(disk.halted, true, '同 startedAt 下任一侧 halted → 合并后 halted')
  assert.ok(String(disk.lastError) !== '')

  // 新 kickoff auto(startedAt 更新,halted=false)可以重开:新起跑胜过旧轮的安全标记
  const C = make(dir, 'C'); C.load(); C.state.boot = 'C'
  const sc = C.slotOf('r:/p', 'standard')
  sc.autoFlow = Object.assign({}, sc.autoFlow, {
    goal: '需求B', goalDigest: 'dB', startedAt: '2026-01-02 00:00:00', halted: false, lastError: '',
  })
  assert.equal(C.save(), true)
  disk = readDisk(dir).projects['r:/p'].autoFlow
  assert.equal(disk.halted, false, '新起跑(startedAt 更新)重置 halted')
  assert.equal(disk.goal, '需求B')
})

// ── 0.3.1 / D-26:单写者租约(槽字段 writeLease) ─────────────────────────────

test('0.3.1 writeLease:newSlot 默认 null;旧槽缺省静默;坏形状复位 null 并记 fixup', () => {
  assert.equal(newSlot().writeLease, null)

  // 旧槽没有这个字段是兼容,不是形状异常
  const old = normalizeSlot({ project: 'R' })
  assert.equal(old.slot.writeLease, null)
  assert.equal(old.fixups.indexOf('writeLease'), -1)

  // 非对象 / 缺 role / 缺 expiresAt → null + fixup
  for (const bad of ['nope', 42, [], { role: 'be' }, { expiresAt: '2026-12-02 10:15:00' }, { role: 'be', expiresAt: 'not-a-time' }]) {
    const r = normalizeSlot({ project: 'R', writeLease: bad })
    assert.equal(r.slot.writeLease, null, JSON.stringify(bad))
    assert.ok(r.fixups.includes('writeLease'), JSON.stringify(bad))
  }

  // 合法形状归一(保留 role/agentId/at/expiresAt;数字 expiresAt 转 makeTS)
  const valid = normalizeSlot({
    project: 'R',
    writeLease: { role: 'be', agentId: 'agent-be', at: '2026-12-02 10:00:00', expiresAt: '2026-12-02 10:15:00' },
  })
  assert.deepEqual(valid.slot.writeLease, {
    role: 'be', agentId: 'agent-be', at: '2026-12-02 10:00:00', expiresAt: '2026-12-02 10:15:00',
  })
  assert.equal(valid.fixups.indexOf('writeLease'), -1)

  const numeric = normalizeSlot({ project: 'R', writeLease: { role: 'fe', expiresAt: 1000 } })
  assert.equal(numeric.slot.writeLease.expiresAt, makeTS(1000))

  // 幂等
  assert.deepEqual(normalizeSlot(valid.slot).slot.writeLease, valid.slot.writeLease)
})

test('0.3.1 writeLease 合并:取 expiresAt 较晚者;释放(null)不被旧租约复活', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.writeLease = { role: 'be', agentId: 'a-be', at: '2026-01-01 00:00:00', expiresAt: '2026-01-01 00:15:00' }
  assert.equal(A.save(), true)

  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('r:/p', 'standard')
  sb.writeLease = { role: 'fe', agentId: 'b-fe', at: '2026-01-02 00:00:00', expiresAt: '2026-01-02 00:15:00' }
  assert.equal(B.save(), true)

  // A 的内存仍是旧租约:再 save 必须留 expiresAt 更晚的那份
  assert.equal(A.save(), true)
  const merged = readDisk(dir).projects['r:/p'].writeLease
  assert.equal(merged.role, 'fe', 'expiresAt 较晚者胜出')
  assert.equal(merged.expiresAt, '2026-01-02 00:15:00')
  assert.equal(merged.agentId, 'b-fe')

  // A 显式释放(写 null)后 save:磁盘上的新租约不能把它复活
  const sa2 = A.slotOf('r:/p', 'standard')
  sa2.writeLease = null
  assert.equal(A.save(), true)
  assert.equal(readDisk(dir).projects['r:/p'].writeLease, null, '释放优先,不被合并复活')

  // 新进程重载后保持 null
  const C = make(dir, 'C'); C.load()
  assert.equal(C.state.projects['r:/p'].writeLease, null)
})

// ── 0.3.2 需求轮次(slot.requirementCycle)──────────────────────────────────

test('0.3.2 requirementCycle:newSlot 默认第 1 轮;旧槽静默归一;旧 requirement 按 legacy 填 approved*', () => {
  const fresh = newSlot()
  assert.equal(fresh.requirementCycle.id, 1)
  assert.equal(fresh.requirementCycle.goalDigest, '')
  assert.equal(fresh.requirementCycle.approvedDigest, '')

  // 旧槽没有该字段是兼容,不是形状异常
  const old = normalizeSlot({ project: 'R' })
  assert.equal(old.slot.requirementCycle.id, 1)
  assert.equal(old.fixups.indexOf('requirementCycle'), -1)

  // 旧槽有 requirement(升级前登记)→ approved* 按第 1 轮 legacy 填充
  const legacy = normalizeSlot({
    project: 'R',
    requirement: { digest: 'abc', at: '2026-01-01 00:00:00', by: 'user' },
  })
  assert.equal(legacy.slot.requirementCycle.id, 1)
  assert.equal(legacy.slot.requirementCycle.approvedDigest, 'abc')
  assert.equal(legacy.slot.requirementCycle.approvedAt, '2026-01-01 00:00:00')
  assert.equal(legacy.slot.requirementCycle.approvedBy, 'user')

  // 非法形状 → 复位第 1 轮 + fixup(不崩)
  for (const bad of ['nope', 42, []]) {
    const r = normalizeSlot({ project: 'R', requirementCycle: bad })
    assert.equal(r.slot.requirementCycle.id, 1, JSON.stringify(bad))
    assert.ok(r.fixups.includes('requirementCycle'), JSON.stringify(bad))
  }

  // 合法形状透传;重复归一幂等
  const valid = normalizeSlot({
    project: 'R',
    requirementCycle: {
      id: 2, goalDigest: 'g2', goalText: '需求 B', startedAt: '2026-01-02 00:00:00',
      approvedDigest: 'd2', approvedAt: '2026-01-02 00:00:00', approvedBy: 'user',
    },
  })
  assert.equal(valid.slot.requirementCycle.id, 2)
  assert.deepEqual(normalizeSlot(valid.slot).slot.requirementCycle, valid.slot.requirementCycle)
})

test('0.3.2 requirementCycle 合并:id 大者胜出;新轮清空的旧批准不被旧快照复活', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('r:/p', 'standard')
  sa.requirementCycle = {
    id: 1, goalDigest: 'g1', goalText: '需求A', startedAt: '2026-01-01 00:00:00',
    approvedDigest: 'd1', approvedAt: '2026-01-01 00:00:00', approvedBy: 'user',
  }
  sa.requirement = { digest: 'd1', at: '2026-01-01 00:00:00', by: 'user', cycleId: 1 }
  assert.equal(A.save(), true)

  // B 在 A 开新轮之前加载:内存里仍是第 1 轮 + 旧批准
  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  assert.equal(B.state.projects['r:/p'].requirementCycle.id, 1)
  assert.equal(B.state.projects['r:/p'].requirement.digest, 'd1')

  // A 的内存里推进到第 2 轮(清批准)并落盘
  const sa2 = A.slotOf('r:/p', 'standard')
  const changed = ensureRequirementCycle(sa2, '需求B', '2026-01-02 00:00:00')
  assert.equal(changed.changed, true)
  assert.equal(changed.id, 2)
  assert.equal(sa2.requirement, null)
  assert.equal(A.save(), true)

  // B 拿着旧快照再保存:合并必须收下 id 更大的第 2 轮,不能复活旧批准
  const sb = B.slotOf('r:/p', 'standard')
  B.pushLedger(sb, { from: 'pm', to: 'be', status: 'ok', summary: 'B row' })
  assert.equal(B.save(), true)
  const merged = readDisk(dir).projects['r:/p']
  assert.equal(merged.requirementCycle.id, 2, 'id 大者胜出')
  assert.equal(merged.requirementCycle.goalText, '需求B')
  assert.equal(merged.requirement, null, '新轮清空的批准不得被旧快照复活')

  // 新进程重载后仍是第 2 轮
  const C = make(dir, 'C'); C.load()
  assert.equal(C.state.projects['r:/p'].requirementCycle.id, 2)
  assert.equal(C.state.projects['r:/p'].requirement, null)
})


