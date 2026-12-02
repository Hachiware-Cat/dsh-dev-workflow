/**
 * gate.js 回归测试:激活门词表/读失败、需求门空文档/BOM 归一、指纹漂移、stateName 消毒。
 * 全部用注入的 readMaybe(假工作区),不触碰真实文件系统与 ~/.dsh。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { createGate, parseActive, stateFilePath } from '../lib/gate.js'
import { newSlot } from '../lib/store.js'
import { canonicalRoot, normalizeProfile } from '../lib/utils.js'
import { effectiveWriteIsolation } from '../lib/write-guard.js'

const REQ_REL = 'docs/workflow/项目经理.md'
const STATE_REL = 'docs/workflow/流程状态.md'
const ACTIVE_REL = 'docs/workflow/.active'

const sha = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex')

const profile = {
  id: 'standard',
  coordinator: 'pm',
  roles: [{ id: 'pm' }, { id: 'arch' }, { id: 'be' }],
  state: { file: STATE_REL, ledger: 'docs/workflow/协作台账.md' },
  requirementFile: REQ_REL,
}

/** rel → 文件内容 / 读取错误。 */
function makeRead(files, errors) {
  const f = files || {}
  const e = errors || {}
  return (rel, root) => {
    const key = String(rel).replace(/\\/g, '/')
    if (e[key]) return { exists: false, text: null, size: 0, path: key, error: e[key] }
    if (!(key in f)) return { exists: false, text: null, size: 0, path: key }
    const text = f[key]
    return { exists: true, text, size: Buffer.byteLength(text, 'utf8'), path: key }
  }
}

function makeStore(root, slot, activeProjects, presetSuppressed) {
  // WP-09:store 的键现在是 canonicalRoot(大小写/尾斜杠/正反斜杠同一槽)
  const key = canonicalRoot(root)
  const theSlot = slot || Object.assign(newSlot(), { project: key })
  const remap = (m) => {
    const out = {}
    for (const k of Object.keys(m || {})) out[canonicalRoot(k) || k] = m[k]
    return out
  }
  const store = {
    state: {
      projects: { [key]: theSlot },
      activeProjects: remap(activeProjects),
      presetSuppressed: remap(presetSuppressed),
    },
    slotOf() { return theSlot },
  }
  return store
}

function gateFor(files, errors) {
  return createGate({
    readMaybe: makeRead(files, errors),
    cwdOf: () => '',
    rootOfRoleAgent: () => '',
    workspaceRoot: () => '/ws',
  })
}

const ROOT = '/proj'

test('parseActive: 独立行的 off 一族与键值行', () => {
  assert.equal(parseActive('off').off, true)
  assert.equal(parseActive('none').off, true)
  assert.equal(parseActive('active').off, false)
  const parsed = parseActive('# 注释\nprofile=mini\napproval=skip\nstateName=需求A\nfoo=bar')
  assert.equal(parsed.profile, 'mini')
  assert.equal(parsed.approvalSkip, true)
  assert.equal(parsed.stateName, '需求A')
  // D1:未知键进 warn(行为不变,但不能再静默)
  assert.equal(parsed.warn.length, 1)
  assert.match(parsed.warn[0], /无法识别/)
  assert.match(parsed.warn[0], /foo/)
})

test('D1: parseActive 拼错 off / 未知键 / approval 未知值 → 结构化 warn,判定行为不变', () => {
  for (const typo of ['offf', 'offr', 'of', 'offf \r\n']) {
    const p = parseActive(typo)
    assert.equal(p.off, false, `拼错 ${typo} 不得被判 off(否则会静默关停项目)`)
    assert.equal(p.warn.length, 1, `${typo}: ${JSON.stringify(p.warn)}`)
    assert.match(p.warn[0], /无法识别/)
    assert.match(p.warn[0], /是否想写 off/)
  }

  const unknown = parseActive('custom=1\n')
  assert.equal(unknown.warn.length, 1)
  assert.match(unknown.warn[0], /无法识别/)
  assert.match(unknown.warn[0], /custom/)

  const badApproval = parseActive('approval=maybe\n')
  assert.equal(badApproval.approvalSkip, false)
  assert.equal(badApproval.warn.length, 1)
  assert.match(badApproval.warn[0], /无法识别/)
  assert.match(badApproval.warn[0], /approval/)
  assert.match(badApproval.warn[0], /不会放行/)

  // 合法的 approval 值(大小写不敏感)不告警
  for (const val of ['skip', 'off', 'none', 'bypass', 'SKIP']) {
    const p = parseActive(`approval=${val}\n`)
    assert.equal(p.approvalSkip, true, val)
    assert.deepEqual(p.warn, [], val)
  }
})

test('D1: 正常 .active 不产生告警(注释/开关词/合法键值行)', () => {
  assert.deepEqual(parseActive('').warn, [])
  assert.deepEqual(parseActive('off\n').warn, [])
  assert.deepEqual(parseActive('active\n').warn, [])
  const normal = parseActive('# 注释\nactive\nprofile=mini\nstateName=需求A\napproval=skip\n')
  assert.deepEqual(normal.warn, [])
  assert.equal(normal.off, false)
})

test('D1: readActive 透传 gateWarn,gateWarnings(root) 同源;缺失文件不编造告警', () => {
  const gate = gateFor({ [ACTIVE_REL]: 'offf\n' })
  const active = gate.readActive(ROOT)
  assert.equal(active.off, false)
  assert.equal(active.warn.length, 1)
  assert.deepEqual(active.gateWarn, active.warn)
  assert.deepEqual(gate.gateWarnings(ROOT), active.gateWarn)
  // 拼错的行**仍按文件激活**判定(行为不变),但必须能在回执里看到告警
  assert.equal(gate.gateStateOf(ROOT, makeStore(ROOT), profile), 'file')
  assert.equal(gate.isActive(ROOT, makeStore(ROOT), profile), true)

  const missing = gateFor({})
  assert.deepEqual(missing.gateWarnings(ROOT), [])
  assert.deepEqual(missing.readActive(ROOT).gateWarn, [])
})

test('激活门:.active 的 off 词表全部生效(含 none)', () => {
  for (const word of ['off', 'inactive', 'false', '0', 'disabled', 'disable', 'none']) {
    const gate = gateFor({ [ACTIVE_REL]: `${word}\n` })
    assert.equal(gate.gateStateOf(ROOT, makeStore(ROOT), profile), 'off', `词 ${word} 应判 off`)
    assert.equal(gate.isActive(ROOT, makeStore(ROOT), profile), false)
  }
})

test('激活门:.active 读失败 → unreadable(不当不存在、不自动激活)', () => {
  const gate = gateFor({}, { [ACTIVE_REL]: 'EACCES: permission denied' })
  assert.equal(gate.gateStateOf(ROOT, makeStore(ROOT), profile), 'unreadable')
  assert.equal(gate.isActive(ROOT, makeStore(ROOT), profile), false)
  const detail = {}
  assert.equal(gate.gateStateOf(ROOT, makeStore(ROOT), profile, detail), 'unreadable')
  assert.match(detail.activeFileError, /EACCES/)
})

test('激活门优先级:文件 > 记忆 > 状态文档 > 未激活', () => {
  const remembered = { [ROOT]: { at: '2026-01-01 00:00:00', reason: 'kickoff' } }
  const gateFile = gateFor({ [ACTIVE_REL]: 'active\n' })
  assert.equal(gateFile.gateStateOf(ROOT, makeStore(ROOT, null, remembered), profile), 'file')
  const gateRemembered = gateFor({})
  assert.equal(gateRemembered.gateStateOf(ROOT, makeStore(ROOT, null, remembered), profile), 'remembered')
  const gateStateDoc = gateFor({ [STATE_REL]: '# 流程状态\n' })
  assert.equal(gateStateDoc.gateStateOf(ROOT, makeStore(ROOT), profile), 'state-doc')
  const gateNone = gateFor({})
  assert.equal(gateNone.gateStateOf(ROOT, makeStore(ROOT), profile), 'none')
})

test('需求文档指纹:BOM/CRLF 归一后同内容同指纹', () => {
  const gate = gateFor({ [REQ_REL]: '\uFEFF需求:登录\r\n第二行\r\n' })
  const doc = gate.requirementDoc(profile, ROOT)
  assert.equal(doc.exists, true)
  assert.equal(doc.digest, sha('需求:登录\n第二行\n'))
  assert.equal(doc.nonSpaceChars > 0, true)
  // 同样内容再存一次(不同 BOM/换行)→ 指纹不变
  const gate2 = gateFor({ [REQ_REL]: '需求:登录\n第二行\n' })
  assert.equal(gate2.requirementDoc(profile, ROOT).digest, doc.digest)
})

test('需求文档缺失 / 读不出 / 空文档三档分开', () => {
  const missing = gateFor({})
  assert.equal(missing.requirementDoc(profile, ROOT).exists, false)
  assert.equal(missing.requirementDoc(profile, ROOT).unreadable, false)
  assert.equal(missing.registerApproval(makeStore(ROOT), profile, ROOT, {}).reason, 'doc_missing')

  const unreadable = gateFor({}, { [REQ_REL]: 'EACCES: permission denied' })
  const docU = unreadable.requirementDoc(profile, ROOT)
  assert.equal(docU.exists, false)
  assert.equal(docU.unreadable, true)
  assert.equal(unreadable.registerApproval(makeStore(ROOT), profile, ROOT, {}).reason, 'doc_unreadable')

  const empty = gateFor({ [REQ_REL]: '' })
  assert.equal(empty.requirementDoc(profile, ROOT).nonSpaceChars, 0)
  assert.equal(empty.registerApproval(makeStore(ROOT), profile, ROOT, {}).reason, 'doc_empty')

  const blank = gateFor({ [REQ_REL]: '   \r\n\t \n' })
  assert.equal(blank.registerApproval(makeStore(ROOT), profile, ROOT, {}).reason, 'doc_empty')
})

test('登记成功:记录带 docPath/指纹;门判 approved;文档改动后 drift', () => {
  const files = { [REQ_REL]: '需求:登录\n' }
  const gate = gateFor(files)
  const store = makeStore(ROOT)
  const reg = gate.registerApproval(store, profile, ROOT, { by: 'user', note: '用户确认' })
  assert.equal(reg.ok, true)
  assert.equal(reg.record.docPath, REQ_REL)
  assert.equal(reg.record.digest, sha('需求:登录\n'))
  const active = gate.readActive(ROOT)
  const mode = { mode: 'enforce', raw: '', known: true }
  const d1 = gate.evaluateRequirement(store, profile, ROOT, active, mode)
  assert.equal(d1.state, 'approved')
  assert.equal(d1.locked, false)

  // 只改 BOM/换行:归一后同内容,仍是 approved
  files[REQ_REL] = '\uFEFF需求:登录\r\n'
  const d2 = gate.evaluateRequirement(store, profile, ROOT, active, mode)
  assert.equal(d2.state, 'approved')

  // 真改内容:drift + 锁门
  files[REQ_REL] = '需求:登录 + 注册\n'
  const d3 = gate.evaluateRequirement(store, profile, ROOT, active, mode)
  assert.equal(d3.state, 'drifted')
  assert.equal(d3.locked, true)
})

test('需求文档读不出时,已有批准也要判 doc_unreadable 并锁门', () => {
  const files = { [REQ_REL]: '需求:登录\n' }
  const gate = gateFor(files)
  const store = makeStore(ROOT, Object.assign(newSlot(), {
    project: ROOT,
    requirement: { digest: sha('需求:登录\n'), at: '2026-01-01 00:00:00' },
  }))
  const mode = { mode: 'enforce', raw: '', known: true }
  const d = gate.evaluateRequirement(store, profile, ROOT, gate.readActive(ROOT), mode)
  assert.equal(d.state, 'approved')

  const broken = gateFor(files, { [REQ_REL]: 'EACCES: permission denied' })
  const d2 = broken.evaluateRequirement(store, profile, ROOT, broken.readActive(ROOT), mode)
  assert.equal(d2.state, 'doc_unreadable')
  assert.equal(d2.locked, true)
  assert.match(d2.docError, /EACCES/)
})

test('状态文档机读标记可恢复批准(track 档不锁门)', () => {
  const text = '需求:登录\n'
  const digest = sha(text)
  const files = {
    [REQ_REL]: text,
    [STATE_REL]: `# 流程状态\n\n## 需求确认\n<!-- dsh-dev-workflow:req-approval ${JSON.stringify({ digest, by: 'user', at: '2026-01-01 00:00:00' })} -->\n`,
  }
  const gate = gateFor(files)
  const store = makeStore(ROOT)
  const d = gate.evaluateRequirement(store, profile, ROOT, gate.readActive(ROOT), { mode: 'enforce', raw: '', known: true })
  assert.equal(d.state, 'approved')
  assert.equal(d.restored, true)
})

test('stateName 消毒:路径分隔/.. 不得越出项目根', () => {
  const evil = '../../evil/x'
  const out = stateFilePath(profile, '', { stateName: evil })
  assert.equal(/\.\./.test(out), false, out)
  assert.equal(/evil\//.test(out), false, out)
  assert.ok(out.indexOf('docs/workflow/') === 0, out)

  const out2 = stateFilePath(profile, evil, {})
  assert.equal(/\.\./.test(out2), false, out2)

  const normal = stateFilePath(profile, '', { stateName: '需求A' })
  assert.ok(normal.indexOf('流程状态-需求A') !== -1, normal)
})

test('WP-09: .active 与工具参数走同一消毒器;a..b 与 a.b 不撞、非法回落基名', () => {
  // `.active` 的 stateName 与工具参数同一结果(同一实现)
  assert.equal(stateFilePath(profile, '', { stateName: 'a?b' }), stateFilePath(profile, 'a?b', {}))
  assert.equal(stateFilePath(profile, '', { stateName: 'a?b' }), 'docs/workflow/流程状态-a-b.md')
  // 点不折叠:两个不同文件
  const dots2 = stateFilePath(profile, 'a..b', {})
  const dots1 = stateFilePath(profile, 'a.b', {})
  assert.equal(dots2, 'docs/workflow/流程状态-a..b.md')
  assert.equal(dots1, 'docs/workflow/流程状态-a.b.md')
  assert.notEqual(dots2, dots1)
  // 路径语义(参数或 .active)一律回落基名,绝不拼出穿越
  for (const evil of ['../../evil/x', 'x\\..\\y', 'C:\\tmp\\x', '..']) {
    assert.equal(stateFilePath(profile, evil, {}), STATE_REL, evil)
    assert.equal(stateFilePath(profile, '', { stateName: evil }), STATE_REL, evil)
  }
})

test('WP-09: 盘符大小写/尾斜杠/正反斜杠解析成同一个 root 与同一个记忆键', () => {
  const gate = createGate({
    readMaybe: makeRead({}),
    cwdOf: () => '', rootOfRoleAgent: () => '', workspaceRoot: () => '/ws',
  })
  const variants = ['F:/Proj', 'f:/Proj', 'F:\\Proj', 'F:/Proj/', 'f:\\Proj\\']
  const roots = variants.map((v) => gate.resolveRoot({ root: v }, {}))
  assert.equal(new Set(roots).size, 1, JSON.stringify(roots))
  assert.equal(roots[0], canonicalRoot('F:/Proj'))

  const store = makeStore(roots[0])
  assert.equal(gate.markActive(store, 'F:/Proj/', 'kickoff'), true)
  assert.ok(store.state.activeProjects[roots[0]], '记忆键必须是 canonical')
  assert.equal(gate.isSuppressed(store, 'f:\\Proj'), false, '等价写法查同一抑制键')
  assert.equal(gate.deactivate(store, 'F:/Proj/'), true)
  assert.ok(store.state.presetSuppressed[roots[0]])
  assert.equal(gate.isActive('f:/Proj', store, profile), false)
})

test('resolveRootInfo:参数 > 角色绑定 > agent cwd > 宿主 cwd;root 一律 canonicalRoot', () => {
  const gate = createGate({
    readMaybe: makeRead({}),
    cwdOf: (ag) => (ag && ag.cwd) || '',
    rootOfRoleAgent: (ag) => (ag && ag.roleRoot) || '',
    workspaceRoot: () => '/ws',
  })
  assert.deepEqual(gate.resolveRootInfo({ root: '/r' }, {}), {
    root: canonicalRoot('/r'), rootRaw: '/r', inferred: false, source: 'arg',
  })
  assert.deepEqual(gate.resolveRootInfo({}, { agent: { roleRoot: '/role' } }), {
    root: canonicalRoot('/role'), rootRaw: '/role', inferred: false, source: 'role-binding',
  })
  assert.deepEqual(gate.resolveRootInfo({}, { agent: { cwd: '/cwd' } }), {
    root: canonicalRoot('/cwd'), rootRaw: '/cwd', inferred: true, source: 'agent-cwd',
  })
  assert.deepEqual(gate.resolveRootInfo({}, {}), {
    root: canonicalRoot('/ws'), rootRaw: '/ws', inferred: true, source: 'workspace-cwd',
  })
  // 返回的 root 本身必须是 canonical(等价写法 → 同一个值)
  assert.equal(gate.resolveRootInfo({ root: 'F:/Proj/' }, {}).root, gate.resolveRootInfo({ root: 'f:\\Proj' }, {}).root)
  assert.equal(gate.resolveRootInfo({ root: '  ' }, {}).source, 'workspace-cwd', '空白 root 不得当成显式参数')
})

test('readMaybe 新形状({missing,unreadable})也能区分不可读与缺失', () => {
  const gateMissing = createGate({
    readMaybe: () => ({ exists: false, text: null, size: 0, path: ACTIVE_REL, error: '', missing: true, unreadable: false }),
    cwdOf: () => '', rootOfRoleAgent: () => '', workspaceRoot: () => '',
  })
  assert.equal(gateMissing.readActive(ROOT).unreadable, false)
  const gateBad = createGate({
    readMaybe: () => ({ exists: false, text: null, size: 0, path: ACTIVE_REL, error: 'EACCES', missing: false, unreadable: true }),
    cwdOf: () => '', rootOfRoleAgent: () => '', workspaceRoot: () => '',
  })
  const active = gateBad.readActive(ROOT)
  assert.equal(active.unreadable, true)
  assert.match(active.error, /EACCES/)
})

test('off 词表对外可见,且与 README 口径一致', () => {
  const gate = gateFor({})
  assert.deepEqual(gate.offWords.slice().sort(), ['0', 'disable', 'disabled', 'false', 'inactive', 'none', 'off'].sort())
})

// ── 修复轮:CR-only .active / 需求指纹按原始字节(GBK) ──────────────────────

test('parseActive:CR-only 换行也逐行解析(off / profile / approval)', () => {
  const p = parseActive('off\rprofile=mini\rapproval=skip\r')
  assert.equal(p.off, true)
  assert.equal(p.profile, 'mini')
  assert.equal(p.approvalSkip, true)
  assert.deepEqual(p.warn, [], JSON.stringify(p.warn))
  // CRLF / LF / CR 混排都要能分行
  const mixed = parseActive('active\r\nprofile=x\rstateName=需求A\n')
  assert.equal(mixed.off, false)
  assert.equal(mixed.profile, 'x')
  assert.equal(mixed.stateName, '需求A')
  assert.deepEqual(mixed.warn, [])
})

test('激活门:CR-only 的 .active 与 utils.gateDecision 同口径(不出现一边 off 一边 file)', () => {
  const gate = gateFor({ [ACTIVE_REL]: 'active\roff\r' })
  assert.equal(gate.readActive(ROOT).off, true)
  assert.equal(gate.gateStateOf(ROOT, makeStore(ROOT), profile), 'off')
  assert.equal(gate.isActive(ROOT, makeStore(ROOT), profile), false)
  // 键值行里的 off 不是开关
  const notOff = gateFor({ [ACTIVE_REL]: 'stateName=off\ractive' })
  assert.equal(notOff.gateStateOf(ROOT, makeStore(ROOT), profile), 'file')
})

/** 只给 readBytes(原始字节)的门:模拟 feature.js 的 deps.readBytes。 */
function gateForBytes(bytesByRel) {
  const files = bytesByRel || {}
  return createGate({
    readMaybe: makeRead({}, {}),
    readBytes: (rel) => {
      const key = String(rel).replace(/\\/g, '/')
      const buf = files[key]
      if (!buf) return { exists: false, buffer: null, size: 0, path: key, error: '', missing: true, unreadable: false }
      return { exists: true, buffer: buf, size: buf.length, path: key, error: '', missing: false, unreadable: false }
    },
    cwdOf: () => '', rootOfRoleAgent: () => '', workspaceRoot: () => '/ws',
  })
}

test('需求指纹:readBytes 存在时按原始字节算,GBK 字节一改指纹就变', () => {
  // GBK:需求(0xD0E8 0xC7F3)—— 这些字节不是合法 UTF-8,解码后两份文本完全相同
  const gbkA = Buffer.from([0xD0, 0xE8, 0xC7, 0xF3, 0x0A])
  const gbkB = Buffer.from([0xD0, 0xE9, 0xC7, 0xF3, 0x0A])
  const dA = gateForBytes({ [REQ_REL]: gbkA }).requirementDoc(profile, ROOT)
  const dB = gateForBytes({ [REQ_REL]: gbkB }).requirementDoc(profile, ROOT)
  assert.equal(dA.exists, true)
  assert.equal(dA.digestFrom, 'bytes')
  assert.equal(dA.digest, createHash('sha256').update(gbkA).digest('hex'))
  assert.notEqual(dA.digest, dB.digest, 'GBK 字节改一个字节,指纹必须变')
  // 对照:按 UTF-8 文本算这两份字节会撞成同一个指纹(旧实现的假阴性)
  assert.equal(sha(gbkA.toString('utf8')), sha(gbkB.toString('utf8')), '前提:文本口径会撞')
})

test('需求指纹:字节口径与文本口径对 UTF-8(BOM/CRLF)一致;无 readBytes 时回落文本', () => {
  const raw = '\uFEFF需求:登录\r\n第二行\r\n'
  const bytes = Buffer.from(raw, 'utf8')
  const byBytes = gateForBytes({ [REQ_REL]: bytes })
  const byText = gateFor({ [REQ_REL]: raw })
  const dB = byBytes.requirementDoc(profile, ROOT)
  const dT = byText.requirementDoc(profile, ROOT)
  assert.equal(dB.digest, sha('需求:登录\n第二行\n'))
  assert.equal(dB.digest, dT.digest, 'UTF-8 文档两条口径必须同指纹')
  assert.equal(dT.digestFrom, 'text')

  // 字节路径同样能走完登记 → 批准 → 改字节 → 漂移
  const store = makeStore(ROOT)
  const files = { [REQ_REL]: bytes }
  const gate1 = gateForBytes(files)
  const reg = gate1.registerApproval(store, profile, ROOT, { by: 'user' })
  assert.equal(reg.ok, true)
  assert.equal(reg.record.digest, dB.digest)
  const mode = { mode: 'enforce', raw: '', known: true }
  assert.equal(gate1.evaluateRequirement(store, profile, ROOT, gate1.readActive(ROOT), mode).state, 'approved')

  const changed = Buffer.from('\uFEFF需求:登录 + 注册\r\n', 'utf8')
  const gate2 = gateForBytes({ [REQ_REL]: changed })
  const d3 = gate2.evaluateRequirement(store, profile, ROOT, gate2.readActive(ROOT), mode)
  assert.equal(d3.state, 'drifted')
  assert.equal(d3.locked, true)
})

// ── WP-24 自动流程引擎的项目级开关:.active engine=on|off ───────────────────

test('parseActive:engine=on/off 值大小写不敏感,不产生告警', () => {
  for (const [raw, want] of [['engine=on', 'on'], ['engine=ON', 'on'], ['ENGINE=On', 'on'], ['engine=off', 'off'], ['engine=OFF', 'off']]) {
    const p = parseActive(`${raw}\n`)
    assert.equal(p.engine, want, raw)
    assert.deepEqual(p.warn, [], `${raw}: ${JSON.stringify(p.warn)}`)
  }
  // 缺省 = 空串(未 opt-in);不影响其它键
  const p = parseActive('active\nstateName=需求A\n')
  assert.equal(p.engine, '')
  assert.equal(p.off, false)
  assert.equal(p.stateName, '需求A')
})

test('parseActive:engine 未知值进 warn 且不启用(写错绝不能悄悄开)', () => {
  for (const raw of ['engine=maybe', 'engine=1', 'engine=true', 'engine=']) {
    const p = parseActive(`${raw}\n`)
    assert.equal(p.engine, '', raw)
    assert.equal(p.warn.length, 1, `${raw}: ${JSON.stringify(p.warn)}`)
    assert.match(p.warn[0], /无法识别/)
    assert.match(p.warn[0], /engine/)
    assert.match(p.warn[0], /on\/off/)
  }
  // 大小写不敏感的合法值不告警
  assert.deepEqual(parseActive('ENGINE=Off\n').warn, [])
})

test('gate.readActive:engine=on 原样透传,且未知 engine 值走 gateWarn', () => {
  const gate = gateFor({ [ACTIVE_REL]: 'active\nengine=on\n' })
  const act = gate.readActive(ROOT)
  assert.equal(act.engine, 'on')
  assert.equal(act.exists, true)
  assert.deepEqual(act.gateWarn, [])
  assert.deepEqual(gate.gateWarnings(ROOT), [])

  const bad = gateFor({ [ACTIVE_REL]: 'engine=onoff\n' })
  assert.equal(bad.readActive(ROOT).engine, '')
  assert.ok(bad.gateWarnings(ROOT).some((w) => /engine/.test(w)), JSON.stringify(bad.gateWarnings(ROOT)))
})

test('未识别键的提示已包含 engine=(文档/回执口径同步)', () => {
  const p = parseActive('foo=bar\n')
  assert.equal(p.warn.length, 1)
  assert.match(p.warn[0], /stateName= \/ profile= \/ approval= \/ engine=/)
})

// ── 0.3.1 / D-26:写隔离配置(项目级 .active 覆盖档案) ───────────────────────

test('parseActive:writeIsolation=warn/enforce 大小写不敏感,不产生告警', () => {
  for (const [raw, want] of [
    ['writeIsolation=warn', 'warn'], ['writeIsolation=WARN', 'warn'],
    ['WRITEISOLATION=Enforce', 'enforce'], ['writeisolation=enforce', 'enforce'],
  ]) {
    const p = parseActive(`${raw}\n`)
    assert.equal(p.writeIsolation, want, raw)
    assert.deepEqual(p.warn, [], `${raw}: ${JSON.stringify(p.warn)}`)
  }
  // 缺省 = 空串(不覆盖档案)
  assert.equal(parseActive('active\n').writeIsolation, '')
})

test('parseActive:writeIsolation 未知值进 warn 且留空(不覆盖档案,绝不悄悄 enforce)', () => {
  for (const raw of ['writeIsolation=maybe', 'writeIsolation=1', 'writeIsolation=', 'writeIsolation=Enforced']) {
    const p = parseActive(`${raw}\n`)
    assert.equal(p.writeIsolation, '', raw)
    assert.equal(p.warn.length, 1, `${raw}: ${JSON.stringify(p.warn)}`)
    assert.match(p.warn[0], /writeIsolation/)
    assert.match(p.warn[0], /warn\/enforce/)
  }
})

test('gate.readActive:writeIsolation 原样透传;未知值走 gateWarn;未知键提示补 writeIsolation=', () => {
  const gate = gateFor({ [ACTIVE_REL]: 'active\nengine=on\nwriteIsolation=enforce\n' })
  const act = gate.readActive(ROOT)
  assert.equal(act.engine, 'on')
  assert.equal(act.writeIsolation, 'enforce')
  assert.deepEqual(act.gateWarn, [])

  const bad = gateFor({ [ACTIVE_REL]: 'writeIsolation=on\n' })
  assert.equal(bad.readActive(ROOT).writeIsolation, '')
  assert.ok(bad.gateWarnings(ROOT).some((w) => /writeIsolation/.test(w)))

  const unknown = parseActive('foo=bar\n')
  assert.match(unknown.warn[0], /writeIsolation=/)
})

test('normalizeProfile:writeIsolation 默认 warn;合法/非法/继承三种口径', () => {
  const fallback = normalizeProfile('x', {}, {})
  assert.equal(fallback.writeIsolation, 'warn', '旧项目不配 = warn(行为不变)')
  assert.equal(fallback.writeIsolationRaw, '')

  assert.equal(normalizeProfile('x', { writeIsolation: 'ENFORCE' }, {}).writeIsolation, 'enforce')
  assert.equal(normalizeProfile('x', { writeIsolation: 'warn' }, {}).writeIsolation, 'warn')

  // 非法值回落 warn,原始值保留 raw 供告警
  const bad = normalizeProfile('x', { writeIsolation: 'enforced' }, {})
  assert.equal(bad.writeIsolation, 'warn')
  assert.equal(bad.writeIsolationRaw, 'enforced')

  // src 非法 + base 合法 → 继承 base,但仍保留 src 的 raw
  const inherited = normalizeProfile('x', { writeIsolation: 'bad' }, { writeIsolation: 'enforce' })
  assert.equal(inherited.writeIsolation, 'enforce')
  assert.equal(inherited.writeIsolationRaw, 'bad')

  // src/base 都非法 → warn(src 的 raw 优先)
  const bothBad = normalizeProfile('x', { writeIsolation: 'bad-src' }, { writeIsolation: 'bad-base' })
  assert.equal(bothBad.writeIsolation, 'warn')
  assert.equal(bothBad.writeIsolationRaw, 'bad-src')
})

test('normalizeProfile:writeLeaseTtlMs 默认 900000;正数覆盖;脏值/0 回落默认', () => {
  assert.equal(normalizeProfile('x', {}, {}).writeLeaseTtlMs, 900000)
  assert.equal(normalizeProfile('x', { writeLeaseTtlMs: 60000 }, {}).writeLeaseTtlMs, 60000)
  assert.equal(normalizeProfile('x', { writeLeaseTtlMs: '120000' }, {}).writeLeaseTtlMs, 120000)
  assert.equal(normalizeProfile('x', { writeLeaseTtlMs: -1 }, {}).writeLeaseTtlMs, 900000)
  assert.equal(normalizeProfile('x', { writeLeaseTtlMs: 'abc' }, {}).writeLeaseTtlMs, 900000)
  assert.equal(normalizeProfile('x', { writeLeaseTtlMs: 0 }, {}).writeLeaseTtlMs, 900000)
})

test('effectiveWriteIsolation:项目级覆盖档案;空不覆盖;脏值容错按 warn', () => {
  assert.equal(effectiveWriteIsolation({ writeIsolation: 'warn' }, { writeIsolation: 'enforce' }), 'enforce')
  assert.equal(effectiveWriteIsolation({ writeIsolation: 'enforce' }, { writeIsolation: '' }), 'enforce')
  assert.equal(effectiveWriteIsolation({ writeIsolation: 'warn' }, {}), 'warn')
  assert.equal(effectiveWriteIsolation({}, {}), 'warn')
  assert.equal(effectiveWriteIsolation({ writeIsolation: 'nonsense' }, { writeIsolation: '' }), 'warn')
  // 大小写容错(档案/active 都是归一后的值,这里只防手搓对象)
  assert.equal(effectiveWriteIsolation({ writeIsolation: 'ENFORCE' }, {}), 'enforce')
})

