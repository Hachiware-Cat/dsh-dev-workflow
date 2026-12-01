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
} from '../lib/store.js'
import {
  LEDGER_MAX,
  LEDGER_SUMMARY_MAX,
  ARBITRATION_MAX,
  SWEEP_EMPTY_TTL_MS,
  DEAD_SLOT_TTL_MS,
} from '../lib/constants.js'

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
  const slotA = A.slotOf('R:/p', 'standard')
  A.pushLedger(slotA, { from: 'pm', to: 'be', status: 'ok', summary: 'A row' })
  assert.equal(A.save(), true)

  const warnsB = []
  const B = make(dir, 'B', warnsB)
  B.load()
  B.state.boot = 'B'
  const slotB = B.slotOf('R:/p', 'standard')
  B.pushLedger(slotB, { from: 'pm', to: 'qa', status: 'ok', summary: 'B row' })
  assert.equal(B.save(), true)

  // A 的内存是旧镜像:再 save 必须先把磁盘上 B 的行合并进来,而不是覆盖
  assert.equal(A.save(), true)
  const disk = readDisk(dir)
  const rows = disk.projects['R:/p'].ledger
  assert.equal(rows.length, 2, JSON.stringify(rows))
  assert.deepEqual(rows.map((r) => r.summary), ['A row', 'B row'])
  assert.equal(disk.owner.bootId, 'A')
  assert.ok(disk.lastMerge && disk.lastMerge.peer && disk.lastMerge.peer.bootId === 'B')
})

test('合并:requirement 取 at 新者,requirementHistory 并集', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('R:/p', 'standard')
  sa.requirement = { digest: 'old', at: '2026-01-01 00:00:00' }
  sa.requirementHistory = [{ digest: 'old', at: '2026-01-01 00:00:00' }]
  A.save()

  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('R:/p', 'standard')
  sb.requirement = { digest: 'new', at: '2026-01-02 00:00:00' }
  sb.requirementHistory = [{ digest: 'new', at: '2026-01-02 00:00:00' }]
  B.save()

  A.save()
  const disk = readDisk(dir)
  assert.equal(disk.projects['R:/p'].requirement.digest, 'new')
  assert.equal(disk.projects['R:/p'].requirementHistory.length, 2)
})

test('合并:等待边按 since 新者胜出,relayTs 做并集', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('R:/p', 'standard')
  sa.coord = { waiting: { pm: 'arch' }, waitMeta: { pm: { to: 'arch', since: 100 } }, relayTs: { 'pm\u0000arch': [1000] } }
  A.save()

  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('R:/p', 'standard')
  sb.coord = { waiting: { pm: 'qa' }, waitMeta: { pm: { to: 'qa', since: 200 } }, relayTs: { 'pm\u0000qa': [2000] } }
  B.save()

  A.save()
  const disk = readDisk(dir)
  const coord = disk.projects['R:/p'].coord
  assert.equal(coord.waiting.pm, 'qa', 'since 更新的等待边应胜出')
  assert.deepEqual(coord.relayTs['pm\u0000arch'], [1000])
  assert.deepEqual(coord.relayTs['pm\u0000qa'], [2000])
})

test('同 seq 不同内容的台账行两条都保留(重编 seq)', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const B = make(dir, 'B'); B.load(); B.state.boot = 'B'
  const sa = A.slotOf('R:/p', 'standard')
  const sb = B.slotOf('R:/p', 'standard')
  A.pushLedger(sa, { from: 'pm', to: 'be', status: 'ok', summary: 'A first' })
  B.pushLedger(sb, { from: 'pm', to: 'qa', status: 'ok', summary: 'B first' })
  B.save() // B 先写:disk 上只有 B 的 seq=1
  A.save() // A 的 seq=1 与之冲突 → 应重编后两条都在
  const disk = readDisk(dir)
  const rows = disk.projects['R:/p'].ledger
  assert.equal(rows.length, 2, JSON.stringify(rows))
  assert.deepEqual(rows.map((r) => r.summary).sort(), ['A first', 'B first'])
  assert.notEqual(rows[0].seq, rows[1].seq)
})

test('锁被持有:save 返回 false、不写盘、不等待 3s、不删别人的锁', () => {
  const dir = tmpDir()
  const S = make(dir, 'S')
  S.load()
  S.slotOf('R:/p', 'standard')
  assert.equal(S.save(), true)
  const before = fs.readFileSync(stateFile(dir), 'utf8')
  const lock = path.join(dir, 'state.json.lock')
  fs.writeFileSync(lock, '99999 2026-01-01 00:00:00 foreign-token\n')
  S.state.projects['R:/p'].profile = 'changed'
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
  S.slotOf('R:/p', 'standard')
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
    projects: { 'R:/bad': 5 },
    activeProjects: {},
    activeProfiles: {},
  }))
  const warns = []
  const S = make(dir, 'N', warns)
  const probe = S.load()
  assert.equal(probe.ok, true)
  assert.equal(S.state.projects['R:/bad'], undefined)
  assert.equal(S.state.projectQuarantine['R:/bad'], 5)
  assert.ok(S.health.slotQuarantined >= 1)
  assert.equal(S.save(), true)
  const disk = readDisk(dir)
  assert.equal(disk.projectQuarantine['R:/bad'], 5)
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
  S.state.projects['R:/empty'] = Object.assign(newSlot(), {
    project: 'R:/empty', profile: 'standard',
    createdAt: '2020-01-01 00:00:00', lastSeenAt: '2020-01-01 00:00:00',
  })
  const reclaimed = S.sweepEmptySlots()
  assert.deepEqual(reclaimed, ['R:/empty'])
  assert.equal(S.state.projects['R:/empty'], undefined)
  const archive = fs.readFileSync(path.join(dir, 'archive', 'dead-slots.jsonl'), 'utf8')
  assert.match(archive, /"kind":"empty-slot"/)
  assert.match(archive, /R:\/empty/)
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
  S.state.projects['R:/gone'] = Object.assign(newSlot(), {
    project: 'R:/gone', profile: 'standard',
    createdAt: fmt(old), lastSeenAt: fmt(old),
    ledger: [{ ts: fmt(old), from: 'pm', to: 'be', status: 'ok', summary: 'x', seq: 1 }],
  })
  const recent = new Date()
  S.state.activeProjects['R:/gone'] = { at: fmt(old), since: fmt(old), reason: 'kickoff' }
  S.state.activeProjects['R:/recent'] = { at: fmt(recent), since: fmt(recent), reason: 'kickoff' }
  S.state.activeProfiles['R:/gone'] = 'standard'
  const res = S.sweepDeadSlots((root) => root === 'R:/gone' || root === 'R:/recent')
  assert.ok(res.done.indexOf('R:/gone') !== -1)
  assert.equal(S.state.activeProjects['R:/gone'], undefined)
  assert.ok(S.state.activeProjects['R:/recent'], '未过 TTL 的开工记忆必须保留')
  assert.equal(S.state.activeProfiles['R:/gone'], undefined)
  const archive = fs.readFileSync(path.join(dir, 'archive', 'dead-slots.jsonl'), 'utf8')
  assert.match(archive, /"kind":"dead-slot"/)
  assert.match(archive, /"kind":"active-project"/)
  assert.match(archive, /"kind":"active-profile"/)
})

test('台账超过上限:计数并压一条溢出痕迹,长度不超过上限', () => {
  const dir = tmpDir()
  const S = make(dir, 'L')
  S.load()
  const slot = S.slotOf('R:/p', 'standard')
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
  const slot = S.slotOf('R:/p', 'standard')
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
  const sa = A.slotOf('R:/p', 'standard')
  sa.roleAgents = { pm: { agentId: 'old', at: '2026-01-01 00:00:00' }, be: { agentId: 'be-a', at: '2026-01-01 00:00:00' } }
  A.save()

  const warns = []
  const B = make(dir, 'B', warns); B.load(); B.state.boot = 'B'
  const sb = B.slotOf('R:/p', 'standard')
  // B 从磁盘水合后**解绑 be**、改绑 pm、新增 qa —— 这些差分(含删除)必须落盘
  sb.roleAgents = { pm: { agentId: 'new', at: '2026-01-02 00:00:00' }, qa: { agentId: 'qa-b', at: '2026-01-02 00:00:00' } }
  B.save()

  A.save() // A 的镜像没碰 roleAgents → 跟随磁盘(而不是把本地旧值合并回去)
  const disk = readDisk(dir)
  assert.equal(disk.projects['R:/p'].roleAgents.pm.agentId, 'new')
  assert.equal(disk.projects['R:/p'].roleAgents.be, undefined, 'B 解绑的 be 不得被 A 的旧镜像复活')
  assert.ok(disk.projects['R:/p'].roleAgents.qa)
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
  assert.equal(migrated.state.version, 1)
})

test('stats 扩展计数落盘后重载不丢(normalizeSlot 保留未知数值/字符串键)', () => {
  const dir = tmpDir()
  const A = make(dir, 'A')
  A.load()
  const slot = A.slotOf('F:/proj', 'standard')
  slot.stats.deliveryFallbacks = 2
  slot.stats.apiLints = 3
  slot.stats.stateSaves = 4
  slot.stats.futureMetric = 7
  slot.stats.futureNote = 'kept'
  assert.equal(A.save(), true)
  const disk = readDisk(dir)
  assert.equal(disk.projects['F:/proj'].stats.deliveryFallbacks, 2)
  const B = make(dir, 'B')
  B.load()
  const got = B.state.projects['F:/proj'].stats
  assert.equal(got.deliveryFallbacks, 2)
  assert.equal(got.apiLints, 3)
  assert.equal(got.stateSaves, 4)
  assert.equal(got.futureMetric, 7)
  assert.equal(got.futureNote, 'kept')
})

test('三向合并:本地删除 + 磁盘未变 → 删除生效(不再是并集复活)', () => {
  const dir = tmpDir()
  const S = make(dir, 'S'); S.load(); S.state.boot = 'S'
  const slot = S.slotOf('R:/p', 'standard')
  slot.roleAgents = { pm: { agentId: 'a', at: '2026-01-01 00:00:00' } }
  S.state.activeProjects['R:/p'] = { at: '2026-01-01 00:00:00', reason: 'kickoff' }
  assert.equal(S.save(), true)

  // 与 deactivate/unbindAll 同序:删内存里的绑定与开工记忆,再 save
  delete slot.roleAgents.pm
  delete S.state.activeProjects['R:/p']
  assert.equal(S.save(), true)

  const T = make(dir, 'T'); T.load()
  assert.equal(T.state.projects['R:/p'].roleAgents.pm, undefined, '删除不得被磁盘旧快照复活')
  assert.equal(T.state.activeProjects['R:/p'], undefined)
})

test('dirty/跳过写盘:F-16b 接口(读类无变更不重写,真实变更照写)', () => {
  const dir = tmpDir()
  const S = make(dir, 'S'); S.load(); S.state.boot = 'S'
  const slot = S.slotOf('R:/p', 'standard')
  S.pushLedger(slot, { from: 'pm', to: 'be', status: 'ok', summary: 'first' })
  assert.equal(S.save(), true)
  const written = fs.readFileSync(stateFile(dir), 'utf8')

  // 读类副作用(slotOf 刷新 lastSeenAt / 计数内存累加)不算真实变更
  S.slotOf('R:/p', 'standard')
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
  S.pushLedger(S.state.projects['R:/p'], { from: 'be', to: 'pm', status: 'ok', summary: 'reply' })
  assert.equal(S.hasDirty(), true)
  assert.equal(S.save({ skipIfClean: true }), true)
  assert.equal(readDisk(dir).projects['R:/p'].ledger.length, 2)
})

test('archive 收口字段 archivedAt 透传:写入后跨 reload/合并保留', () => {
  const dir = tmpDir()
  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('R:/p', 'standard')
  sa.archivedAt = '2026-10-29 12:00:00'
  assert.equal(A.save(), true)

  const B = make(dir, 'B'); B.load()
  assert.equal(B.state.projects['R:/p'].archivedAt, '2026-10-29 12:00:00')
  // 未知/新槽字段的双向保真:B 加自己的字段,再让 A(旧基线)save,两者都要在
  B.state.projects['R:/p'].customField = { note: 'new-slot-field' }
  assert.equal(B.save(), true)
  assert.equal(A.save(), true)
  const disk = readDisk(dir)
  assert.equal(disk.projects['R:/p'].archivedAt, '2026-10-29 12:00:00')
  assert.deepEqual(disk.projects['R:/p'].customField, { note: 'new-slot-field' })
})

test('M1 lastSaveDigest:normalizeSlot 透传、跨 reload 保留、合并取较新', () => {
  const dir = tmpDir()
  const rec1 = { relPath: 'docs/workflow/流程状态.md', sha256: 'a'.repeat(64), bytes: 1024, at: '2026-01-01 00:00:00' }
  const rec2 = { relPath: 'docs/workflow/流程状态.md', sha256: 'b'.repeat(64), bytes: 2048, at: '2026-01-02 00:00:00' }

  const A = make(dir, 'A'); A.load(); A.state.boot = 'A'
  const sa = A.slotOf('R:/p', 'standard')
  sa.lastSaveDigest = rec1
  assert.equal(A.save(), true)

  // 新实例重载:对账引用不能丢(否则重启后 status 无法对账)
  const B = make(dir, 'B'); B.load()
  assert.deepEqual(B.state.projects['R:/p'].lastSaveDigest, rec1)
  B.state.boot = 'B'
  B.state.projects['R:/p'].lastSaveDigest = rec2
  assert.equal(B.save(), true)

  // A 的旧镜像不得把 B 更新的记录盖回去(取 at 新者)
  assert.equal(A.save(), true)
  assert.deepEqual(readDisk(dir).projects['R:/p'].lastSaveDigest, rec2)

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
  S.slotOf('R:/p', 'standard')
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
  S.slotOf('R:/p', 'standard')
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
  S.slotOf('R:/p', 'standard')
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

  const slot = S.slotOf('R:/old', 'standard')
  assert.notEqual(slot.emptySince, '', '新槽创建即记 emptySince')
  slot.createdAt = fmt(old)
  slot.emptySince = fmt(old)
  slot.lastSeenAt = nowText
  S.slotOf('R:/old', 'standard') // 只读访问:lastSeenAt 会刷新,但 emptySince 不许动
  assert.equal(slot.emptySince, fmt(old), 'slotOf 不得刷新 emptySince(否则 7 天永远不到点)')
  assert.deepEqual(S.sweepEmptySlots(), ['R:/old'], '老空槽只读后仍应到点回收')

  const fresh = S.slotOf('R:/fresh', 'standard')
  fresh.createdAt = fmt(old) // createdAt 很老,但它是刚变空的
  fresh.emptySince = nowText
  assert.deepEqual(S.sweepEmptySlots(), [], 'emptySince 未到 7 天不得回收')

  const busy = S.slotOf('R:/busy', 'standard')
  busy.stats.relayCalls = 1
  S.slotOf('R:/busy', 'standard')
  assert.equal(busy.emptySince, '', '有内容的槽必须清空 emptySince')
  busy.stats.relayCalls = 0
  S.slotOf('R:/busy', 'standard')
  assert.notEqual(busy.emptySince, '', '变回空槽时必须重新开始计时')
})


test('normalizeSlot:旧 teamNames 迁移到 subagentNames,旧键删除', () => {
  const slot = Object.assign(newSlot(), { teamNames: { pm: 'pm-abc', arch: 'arch' } })
  const { slot: norm } = normalizeSlot(slot)
  assert.deepEqual(norm.subagentNames, { pm: 'pm-abc', arch: 'arch' })
  assert.equal(Object.hasOwn(norm, 'teamNames'), false)
})
