/**
 * 独立验收测试 —— 由验收员 e2e-evidence 从零编写，**不复用** test/ 下任何既有测试的假实现或断言。
 *
 * 目的：证明修复轮的"全绿"不是只对既有测试写法的过拟合。这里对 P0/P1 的关键机制
 * 用独立构造的 fake 服务与独立断言重建一遍；失败即说明相应修复未被真正落实。
 *
 * 运行（绕开沙箱禁管道 stdio 的限制）：
 *   node test/acceptance.test.mjs
 *   node scripts/run-tests.mjs acceptance      # 只加载本文件
 *
 * 独立性声明：本文件不修改插件源码；只用公开导出（delivery/store/gate/utils/roles/feature/install）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createDelivery } from '../lib/delivery.js'
import { createStore } from '../lib/store.js'
import { createGate, stateFilePath } from '../lib/gate.js'
import { createRoles } from '../lib/roles.js'
import { accumulateCounters } from '../lib/feature.js'
import {
  safeStateName,
  withStateName,
  normalizeDocText,
  hashText,
  sha256Hex,
  pruneUndefined,
} from '../lib/utils.js'
import { resolveProfileOption } from '../install.mjs'
import { sameDirectory } from '../lib/install-patch.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `wf-accept-${tag}-`))
const cleanup = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }

// ── P0-1a：Team 发送请求形状（独立 fake，自行断言契约） ─────────────────────

// ── P0-1b：契约不兼容的粘性标记 + 通道回落，不把业务失败误判成契约坏 ────────

// ── P0-2a：两实例交替 save 走锁内重读+合并 ────────────────────────────────
test('P0-2a 独立:两实例交替 save 不互抹 ledger/lifetime', () => {
  const dir = tmpDir('merge')
  try {
    const mk = (boot) => { const s = createStore({ dir, bootId: boot }); s.load(); s.state.boot = boot; return s }
    const A = mk('A')
    A.pushLedger(A.slotOf('r:/p', 'standard'), { from: 'pm', to: 'be', status: 'ok', summary: 'accept-A' })
    assert.equal(A.save(), true)

    const B = mk('B')
    B.pushLedger(B.slotOf('r:/p', 'standard'), { from: 'pm', to: 'qa', status: 'ok', summary: 'accept-B' })
    B.state.lifetime.toolCalls = 150
    assert.equal(B.save(), true)

    A.state.lifetime.toolCalls = 100
    assert.equal(A.save(), true, 'A 用旧镜像再 save 必须合并而不是整份覆盖')
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
    const rows = disk.projects['r:/p'].ledger
    assert.equal(rows.length, 2, JSON.stringify(rows.map((r) => r.summary)))
    assert.deepEqual(rows.map((r) => r.summary).sort(), ['accept-A', 'accept-B'])
    assert.equal(disk.lifetime.toolCalls, 150, 'lifetime 合并取 max,不得吃掉对方累计')
    assert.equal(disk.owner.bootId, 'A')
  } finally { cleanup(dir) }
})

// ── P0-2b：外来锁 → 不写盘、快返回、不删别人的锁 ──────────────────────────
test('P0-2b 独立:拿不到锁时 save=false 且磁盘零变化', () => {
  const dir = tmpDir('lock')
  try {
    const S = createStore({ dir, bootId: 'S' })
    S.load()
    S.slotOf('r:/p', 'standard')
    assert.equal(S.save(), true)
    const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8')
    const lock = path.join(dir, 'state.json.lock')
    fs.writeFileSync(lock, '99999 2026-01-01 00:00:00 foreign-token\n')
    S.state.projects['r:/p'].profile = 'CHANGED'
    const t0 = Date.now()
    assert.equal(S.save(), false)
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1000, `不得长时间阻塞(实际 ${elapsed}ms)`)
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before, '无锁时绝不可写盘')
    assert.match(fs.readFileSync(lock, 'utf8'), /foreign-token/, '不得删别人的锁')
    assert.match(String(S.health.error), /锁/)
  } finally { cleanup(dir) }
})

// ── P1-5：quarantine 失败必须锁存，绝不覆盖原损坏文件 ─────────────────────
test('P1-5 独立:隔离失败后 latch blocked,原文件逐字节保留', () => {
  const dir = tmpDir('quarantine')
  const bad = '{ not json at all'
  const statePath = path.join(dir, 'state.json')
  fs.writeFileSync(statePath, bad)
  const original = fs.renameSync
  fs.renameSync = () => { const e = new Error('EPERM: simulated'); e.code = 'EPERM'; throw e }
  try {
    const S = createStore({ dir, bootId: 'Q', onWarn: () => {} })
    const probe = S.load()
    assert.equal(probe.blocked, true)
    assert.equal(S.health.blocked, true)
    assert.ok(S.health.quarantineFailed, '必须记录 quarantineFailed')
    assert.equal(S.save(), false, '锁存后不得落盘')
    assert.equal(fs.readFileSync(statePath, 'utf8'), bad, '原始损坏文件必须原样保留')
  } finally { fs.renameSync = original; cleanup(dir) }
})

// ── P1-8 / P1-9：门禁区分读失败、拒空文档、指纹归一、docPath ───────────────
function makeGate(files) {
  const readMaybe = (rel) => {
    const hit = files[rel]
    if (!hit) return { exists: false, text: null, size: 0, path: rel, error: '', missing: true, unreadable: false }
    const text = hit.text === undefined || hit.text === null ? null : String(hit.text)
    return { exists: true, text, size: text === null ? 0 : text.length, path: rel, error: '', missing: false, unreadable: false, ...hit, text }
  }
  return createGate({ readMaybe, cwdOf: () => '', rootOfRoleAgent: () => '', workspaceRoot: () => 'r:/p' })
}
const PROFILE = {
  id: 'standard', coordinator: 'pm',
  roles: [{ id: 'pm', readonly: false }, { id: 'arch', readonly: false }, { id: 'qa', readonly: true }],
  relay: {}, state: { file: 'docs/workflow/流程状态.md', ledger: 'docs/workflow/协作台账.md' },
  requirementFile: 'docs/workflow/项目经理.md',
}
function fakeStore() {
  const slots = {}
  return {
    state: { projects: slots, activeProjects: {}, activeProfiles: {}, presetSuppressed: {} },
    slotOf(root, profile) {
      if (!slots[root]) slots[root] = { project: root, roleAgents: {}, ledger: [], subagentNames: {}, requirement: null, requirementHistory: [] }
      if (profile) slots[root].profile = profile
      return slots[root]
    },
  }
}

test('P1-8 独立:.active 读失败判 unreadable(绝不自动激活);none 属 off 一族', () => {
  const activeRel = 'docs/workflow/.active'
  const unreadable = makeGate({ [activeRel]: { exists: false, text: null, unreadable: true, missing: false, error: 'EACCES: denied' } })
  const st = fakeStore()
  assert.equal(unreadable.gateStateOf('r:/p', st, PROFILE), 'unreadable')
  assert.equal(unreadable.isActive('r:/p', st, PROFILE), false)

  const offGate = makeGate({ [activeRel]: { text: 'none\n' } })
  assert.equal(offGate.gateStateOf('r:/p', st, PROFILE), 'off')
})

test('P1-9 独立:空/纯空白文档拒登记;BOM/CRLF 归一后同指纹;登记带 docPath', () => {
  const reqRel = 'docs/workflow/项目经理.md'
  const gate = makeGate({ [reqRel]: { text: '\uFEFF# 需求\r\n正文\r\n' } })
  const st = fakeStore()
  const d1 = gate.requirementDoc(PROFILE, 'r:/p')
  assert.equal(d1.exists, true)
  assert.equal(d1.nonSpaceChars > 0, true)
  const d2 = gate.requirementDoc(PROFILE, 'r:/p')
  assert.equal(d1.digest, d2.digest)
  // 手工归一后等价:只剥 BOM、只转 CRLF
  const norm = normalizeDocText('\uFEFF# 需求\r\n正文\r\n')
  assert.equal(d1.digest, sha256Hex(norm))
  assert.equal(normalizeDocText('# 需求\r\nx').indexOf('\r'), -1)
  assert.equal(normalizeDocText(' a '), ' a ', '归一不得 trim(否则会掩盖真实改动)')

  const ok = gate.registerApproval(st, PROFILE, 'r:/p', { by: 'user', note: '验收' })
  assert.equal(ok.ok, true)
  assert.equal(ok.record.docPath, reqRel, '批准记录必须带 docPath')

  const blank = makeGate({ [reqRel]: { text: '  \n\t\n' } })
  const rej = blank.registerApproval(fakeStore(), PROFILE, 'r:/p', { by: 'user', note: 'x' })
  assert.equal(rej.ok, false)
  assert.equal(rej.reason, 'doc_empty', '纯空白文档不得被钉成"用户已确认"')
})

test('P1-10 独立:stateName 消毒后不得越出项目根', () => {
  assert.equal(safeStateName('正常需求名'), '正常需求名')
  assert.equal(safeStateName('x/../../../secret'), '')
  assert.equal(safeStateName('a\\b'), '')
  assert.equal(safeStateName('C:\\Windows'), '')
  assert.equal(withStateName('docs/workflow/流程状态.md', '../../etc/passwd'), 'docs/workflow/流程状态.md')
  const rel = stateFilePath(PROFILE, '../../etc/passwd', {})
  assert.ok(rel.startsWith('docs/workflow/'), rel)
  assert.equal(rel.includes('..'), false, `消毒后不得含 ..:${rel}`)
  assert.equal(path.isAbsolute(rel), false)
})

// ── P1-11：lifetime 六个计数器真实累加（不再恒 0） ─────────────────────────
test('P1-11 独立:accumulateCounters 按真实投递结果累加 lifetime/activity', () => {
  const lifetime = {}
  const activity = {}
  const res = accumulateCounters(lifetime, activity, 'relay', {
    isError: false,
    value: { coordination: 'busy', deliveries: [{ ok: true }, { ok: false }, { ok: false }], spawned: [{}, {}] },
  })
  assert.equal(lifetime.toolCalls, 1)
  assert.equal(lifetime.relayCalls, 1)
  assert.equal(lifetime.deliveries, 1)
  assert.equal(lifetime.deliveryFailures, 2)
  assert.equal(lifetime.spawns, 2)
  assert.equal(activity.busyMerged, 1)
  assert.equal(res.changed, true)

  const l2 = {}
  assert.equal(accumulateCounters(l2, {}, 'workflow_state', { isError: false, value: { op: 'save' } }).saved, true)
  assert.equal(l2.stateSaves, 1)
  // 0.2.0:只有 save action 才算状态落盘;status/load 等不得污染计数
  assert.equal(accumulateCounters(l2, {}, 'workflow_state', { isError: false, value: { op: 'status' } }).saved, false)
  assert.equal(l2.stateSaves, 1)
  // relay_spawn:只有 status=spawned 才记 spawns
  const l3 = {}
  accumulateCounters(l3, {}, 'relay_spawn', { isError: false, value: { status: 'deferred' } })
  assert.equal(l3.spawns, undefined)
  accumulateCounters(l3, {}, 'relay_spawn', { isError: false, value: { status: 'spawned' } })
  assert.equal(l3.spawns, 1)
})

// ── P1-6：只读判定绑定优先（切档不得漂移） ────────────────────────────────
test('P1-6 独立:callerReadonly 以绑定记录优先,并给出 readonlyBasis', () => {
  const profile = { id: 'custom', roles: [{ id: 'qa', readonly: false }] }
  const slots = {
    'r:/p': { project: 'r:/p', roleAgents: { qa: { role: 'qa', agentId: 'a1', root: 'r:/p', readonly: true, readonlyBasis: 'binding' } } },
  }
  const store = { state: { projects: slots } }
  const roles = createRoles({ slotOf: (root) => slots[root] || null, profileForRoot: () => profile, store })
  const hit = roles.callerReadonly(store, { id: 'a1' })
  assert.equal(hit.readonly, true, '绑定是只读时,当前档案写成可写也不得漂移')
  assert.equal(hit.readonlyBasis, 'binding')
})

// ── P1-13：安装器 --profile 语义 + 同源守卫判据 ───────────────────────────
test('P1-13 独立:--profile 裸名落 $DSH_HOME/profiles,同源目录判据可用', () => {
  const home = path.join(path.sep === '\\' ? 'C:\\' : '/', 'fake-dsh-home')
  assert.equal(resolveProfileOption('web', home), path.join(home, 'profiles', 'web'))
  assert.equal(resolveProfileOption(path.resolve(ROOT), home), path.resolve(ROOT))
  const dir = tmpDir('same')
  try {
    assert.equal(sameDirectory(ROOT, ROOT), true)
    assert.equal(sameDirectory(ROOT, dir), false)
    assert.equal(sameDirectory(ROOT, path.join(dir, 'nope')), false)
  } finally { cleanup(dir) }
})

// ── P1-14：打包元数据（不声明版本号/engines + test 入口） ───────────────────
test('P1-14 独立:package.json 版本与 constants.VERSION 一致、不声明 engines.dsh、test 入口可指、依赖未新增', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const constants = fs.readFileSync(path.join(ROOT, 'lib/constants.js'), 'utf8')
  const m = /export const VERSION = '([^']+)'/.exec(constants)
  assert.ok(m, 'constants.js 必须声明 VERSION')
  assert.equal(pkg.version, m[1], 'package.json 版本必须与 constants.VERSION 一致')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, '发布版本号(允许预发布后缀)')
  assert.equal(Object.hasOwn(pkg, 'engines'), false, '按用户要求删掉 engines 门禁')
  assert.match(pkg.scripts.test, /run-tests\.mjs/)
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/run-tests.mjs')), 'scripts.test 指向的文件必须真实存在')
  assert.deepEqual(Object.keys(pkg.dependencies || {}), ['yaml'], '本轮不得新增依赖')
  for (const f of ['lib', 'skills', 'install.mjs', 'cordis.patch.yml', 'README.md']) {
    assert.ok(pkg.files.indexOf(f) !== -1, `package.files 缺 ${f}`)
  }
})

// ── P2 抽查：hashText=sha256 / pruneUndefined 边界 / 文档归一 ───────────────
test('P2 独立:hashText=sha256、pruneUndefined 环与 NaN 安全、归一规则最小', () => {
  assert.equal(hashText('abc'), sha256Hex('abc'))
  assert.equal(hashText('abc').length, 64)
  const cyc = { x: 1 }
  cyc.self = cyc
  const out = pruneUndefined({ a: undefined, b: Number.NaN, c: [1, undefined, Number.POSITIVE_INFINITY], cyc })
  assert.equal(Object.hasOwn(out, 'a'), false)
  assert.equal(out.b, null)
  assert.deepEqual(out.c, [1, null])
  assert.equal(out.cyc.self, null, '循环引用必须换成 null,不能抛栈溢出')
  assert.equal(normalizeDocText('x\uFEFFy'), 'x\uFEFFy', '只剥开头 BOM,正文里的 U+FEFF 保留')
})
