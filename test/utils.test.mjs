/**
 * dsh-dev-workflow — `lib/utils.js` 的单元测试(node:test,零第三方依赖)。
 *
 * 覆盖修复清单里"纯函数"那一半:gateDecision 词表、normalizeDocText、safeStateName、
 * verifyConfirmers 转义、hashText=sha256、pruneUndefined 深度安全、buildDocument 三坑、
 * renderLedger 截断口径。
 *
 * 跑法:`node --test test/utils.test.mjs test/lint.test.mjs`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import {
  boolTrue,
  makeTS,
  hashText,
  sha256Hex,
  normalizeDocText,
  sliceByBytes,
  clipCodePoints,
  versionWarnLines,
  pruneUndefined,
  withStateName,
  safeStateName,
  sanitizeStateName,
  canonicalRoot,
  verifyConfirmers,
  buildDocument,
  defaultHeader,
  readSection,
  sectionRange,
  summarize,
  renderLedger,
  gateDecision,
  normalizeProfile,
  normalizeKickoffRoles,
  buildProfileTable,
  requirementGatedRole,
  requirementStateText,
  extractRelayMarks,
  extractRelayMarksAll,
  sha256HexBytes,
  findWaitCycles,
  RelayCoordinator,
} from '../lib/utils.js'
import { DEFAULT_STATE_REL, MAIN_SESSION_ROLE, RELAY_LIMIT, RELAY_WINDOW_MS } from '../lib/constants.js'

// ── gateDecision:off 词表必须与 gate.js 的 OFF_WORDS 对齐 ────────────────────

test('gateDecision: none 属于 off 一族(P2-1)', () => {
  for (const w of ['none', 'None', 'NONE', 'off', 'OFF', 'inactive', 'false', '0', 'disabled', 'disable']) {
    assert.equal(gateDecision({ fileExists: true, fileText: w }), 'off', `单独一行 ${w} 应判 off`)
    assert.equal(gateDecision({ fileExists: true, fileText: `  ${w}  ` }), 'off', `${w} 前后空白也应判 off`)
  }
  // 多行文件里任意一行是 off 一族都算显式关闭
  assert.equal(gateDecision({ fileExists: true, fileText: 'active\nnone\n' }), 'off')
})

test('gateDecision: 其他内容仍按"文件开启",且优先级不变', () => {
  assert.equal(gateDecision({ fileExists: true, fileText: 'active' }), 'file')
  assert.equal(gateDecision({ fileExists: true, fileText: '' }), 'file')
  assert.equal(gateDecision({ fileExists: true, fileText: 'stateName=abc' }), 'file')
  // 文件(含 off)一票否决记忆/状态文档
  assert.equal(gateDecision({ fileExists: true, fileText: 'none', remembered: true, stateDocExists: true }), 'off')
  assert.equal(gateDecision({ fileExists: false, remembered: true, stateDocExists: true }), 'remembered')
  assert.equal(gateDecision({ fileExists: false, remembered: false, stateDocExists: true }), 'state-doc')
  assert.equal(gateDecision({}), 'none')
  assert.equal(gateDecision(null), 'none')
})

// ── normalizeDocText:去 BOM + CRLF→LF,其余不动 ─────────────────────────────

test('normalizeDocText: 只剥开头 BOM、只把 CRLF 换成 LF', () => {
  assert.equal(normalizeDocText('\uFEFF# 标题\r\n正文\r\n'), '# 标题\n正文\n')
  assert.equal(normalizeDocText('\uFEFFabc'), 'abc')
  // 正文中间的 U+FEFF 是真实字符,保留;孤立 CR 也不动("其余字符不变")
  assert.equal(normalizeDocText('a\uFEFFb\rc\r\nd'), 'a\uFEFFb\rc\nd')
  // 不 trim、不合并空行
  assert.equal(normalizeDocText('  a  \n\n\n b  '), '  a  \n\n\n b  ')
  assert.equal(normalizeDocText(null), '')
  assert.equal(normalizeDocText(undefined), '')
  assert.equal(normalizeDocText(123), '123')
  // 换行风格不同的同一份需求,归一后指纹必须一致
  assert.equal(hashText(normalizeDocText('需求\r\n确认')), hashText(normalizeDocText('\uFEFF需求\n确认')))
})

// ── canonicalRoot:项目根唯一归一(WP-09 / B-19)────────────────────────────────

test('canonicalRoot:path.resolve + 盘符小写 + / + 去尾斜杠;等价写法同值', () => {
  assert.equal(canonicalRoot(''), '')
  assert.equal(canonicalRoot('   '), '')
  assert.equal(canonicalRoot(undefined), '')
  assert.equal(canonicalRoot(null), '')
  // 尾斜杠 / 反斜杠 / 盘符大小写 → 同一个 key
  const a = canonicalRoot('C:\\Proj\\')
  const b = canonicalRoot('c:/Proj')
  assert.equal(a, b)
  assert.equal(a, 'c:/Proj')
  assert.equal(canonicalRoot('F:/x/'), canonicalRoot('f:\\x'))
  // 相对写法按 cwd 解析,`.`/`..` 被 path.resolve 归一
  assert.equal(canonicalRoot('.'), canonicalRoot(process.cwd()))
  assert.equal(canonicalRoot('sub/..'), canonicalRoot('.'))
  // 文件系统根:保留一个尾斜杠(Windows 下 `/` 解析成当前盘根,如 f:/)
  assert.equal(canonicalRoot('/'), canonicalRoot(path.parse(process.cwd()).root))
  assert.match(canonicalRoot('/'), /^[A-Za-z]:\/$|^\/$/)
  assert.match(canonicalRoot('C:\\'), /^c:\/$/)
})

// ── safeStateName / sanitizeStateName:唯一消毒器 ─────────────────────────────

test('sanitizeStateName:返回 {name,changed,ok,raw};非法字符替换、路径语义硬拒绝', () => {
  const clean = sanitizeStateName('登录重构')
  assert.deepEqual(clean, { name: '登录重构', changed: false, ok: true, raw: '登录重构', reason: '' })

  // 首尾空白是 benign 归一(不算"改过名")
  assert.deepEqual(sanitizeStateName(' 登录重构 '), { name: '登录重构', changed: false, ok: true, raw: ' 登录重构 ', reason: '' })

  // 非法文件名字符被替换:changed=true / ok=false,名字仍可用
  const replaced = sanitizeStateName('a?b')
  assert.equal(replaced.name, 'a-b')
  assert.equal(replaced.changed, true)
  assert.equal(replaced.ok, false)
  assert.equal(replaced.reason, 'chars')

  // 控制字符 / 换行:替换,不再整串拒绝(旧实现会返回空)
  for (const bad of ['a\u0000b', 'a\nb', 'a\tb', 'a\u001Fb', 'a\u007Fb', 'a\u2028b']) {
    const out = sanitizeStateName(bad)
    assert.equal(out.name, 'a-b', JSON.stringify(bad))
    assert.equal(out.changed, true)
    assert.equal(out.ok, false)
  }

  // 路径语义:硬拒绝(name='' → 调用方回落默认文件,不产生路径穿越)
  for (const evil of ['x/../../../secret', 'x\\..\\secret', '/etc/passwd', '\\\\server\\share', 'C:\\Windows', 'C:tmp', '..', '...', '.hidden', 'trail.']) {
    const out = sanitizeStateName(evil)
    assert.equal(out.name, '', `非法值应被拒绝:${JSON.stringify(evil)}`)
    assert.equal(out.ok, false, JSON.stringify(evil))
    assert.equal(out.changed, true, JSON.stringify(evil))
  }

  // 占位写法与"没传"等价,但显式占位要标 changed/ok=false(回执能点名)
  for (const blank of ['-', '--', '(空)', '无', 'none', 'NONE']) {
    const out = sanitizeStateName(blank)
    assert.equal(out.name, '', JSON.stringify(blank))
    assert.equal(out.changed, true, JSON.stringify(blank))
    assert.equal(out.ok, false, JSON.stringify(blank))
    assert.equal(out.reason, 'placeholder')
  }
  assert.deepEqual(sanitizeStateName('   '), { name: '', changed: false, ok: true, raw: '   ', reason: 'blank' })

  // 长度上限按 code point 截断,不劈 emoji
  const long = sanitizeStateName('需'.repeat(80))
  assert.equal([...long.name].length, 60)
  assert.equal(long.changed, true)
  assert.equal(long.reason, 'length')
  const emoji = sanitizeStateName(`${'😀'.repeat(70)}`)
  assert.equal([...emoji.name].length, 60)
  assert.equal(emoji.name.includes('\uFFFD'), false)
})

test('safeStateName:a..b 与 a.b 不得折叠成同一个文件名(B-20)', () => {
  assert.equal(safeStateName('a..b'), 'a..b')
  assert.equal(safeStateName('a.b'), 'a.b')
  assert.notEqual(safeStateName('a..b'), safeStateName('a.b'))
  // 路径语义仍按旧口径返回空串(验收测试依赖)
  assert.equal(safeStateName('x/../../../secret'), '')
  assert.equal(safeStateName('a\\b'), '')
  assert.equal(safeStateName('C:\\Windows'), '')
  assert.equal(safeStateName('登录重构'), '登录重构')
  assert.equal(safeStateName(' 登录重构 '), '登录重构')
  assert.equal(safeStateName(''), '')
  assert.equal(safeStateName(undefined), '')
  assert.equal(safeStateName(null), '')
  assert.equal(safeStateName('需'.repeat(80)).length, 60)
})

test('withStateName:合法名拼接、路径语义回落基名;a..b/a.b 不撞(P2-8 + B-20)', () => {
  assert.equal(withStateName('docs/workflow/流程状态.md', '登录'), 'docs/workflow/流程状态-登录.md')
  assert.equal(withStateName('docs/workflow/state.md', '登录'), 'docs/workflow/state-登录.md')
  assert.equal(withStateName('docs/workflow/state', '登录'), 'docs/workflow/state-登录')
  assert.equal(withStateName(DEFAULT_STATE_REL, 'a..b'), 'docs/workflow/流程状态-a..b.md')
  assert.equal(withStateName(DEFAULT_STATE_REL, 'a.b'), 'docs/workflow/流程状态-a.b.md')
  assert.notEqual(withStateName(DEFAULT_STATE_REL, 'a..b'), withStateName(DEFAULT_STATE_REL, 'a.b'))
  // 路径语义输入不得拼出路径穿越,必须回落默认文件名
  for (const bad of ['x/../../../secret', '..', 'C:\\tmp\\x', '', '.hidden']) {
    assert.equal(withStateName(DEFAULT_STATE_REL, bad), DEFAULT_STATE_REL)
  }
  assert.equal(withStateName(DEFAULT_STATE_REL, null), DEFAULT_STATE_REL)
})

// ── hashText:sha256(不再有 32 位碰撞面) ─────────────────────────────────────

test('hashText:输出完整 sha256 hex,与 sha256Hex 一致', () => {
  // 已知向量:sha256("abc") = ba7816bf…
  assert.equal(hashText('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(hashText('abc'), sha256Hex('abc'))
  assert.match(hashText(''), /^[0-9a-f]{64}$/)
  assert.equal(hashText('a'), hashText('a'))
  assert.notEqual(hashText('a'), hashText('b'))
  // 旧 djb2 只有 1~8 位 hex;长度本身就是"已换实现"的证据
  assert.equal(hashText('x'.repeat(1000)).length, 64)
})

// ── pruneUndefined:深度安全 + 保持 lossless JSON ────────────────────────────

test('pruneUndefined:对象键逐层剪、数组项过滤 undefined', () => {
  assert.deepEqual(pruneUndefined({ a: 1, b: undefined }), { a: 1 })
  assert.deepEqual(pruneUndefined({ a: { b: undefined, c: 2 } }), { a: { c: 2 } })
  assert.deepEqual(pruneUndefined([1, undefined, 2]), [1, 2])
  assert.deepEqual(pruneUndefined({ a: [undefined, { b: undefined, c: 3 }] }), { a: [{ c: 3 }] })
  assert.deepEqual(pruneUndefined({ a: null }), { a: null })
  assert.equal(pruneUndefined(undefined), undefined)
  // 纯函数:不改原对象/数组
  const src = { a: [1, undefined] }
  const out = pruneUndefined(src)
  assert.notEqual(out, src)
  assert.equal(src.a.length, 2)
})

test('pruneUndefined:NaN/Infinity → null,-0 → 0(与 JSON.stringify 输出对齐)', () => {
  assert.deepEqual(pruneUndefined({ a: NaN, b: Infinity, c: -Infinity, d: -0 }), { a: null, b: null, c: null, d: 0 })
  assert.equal(JSON.stringify(pruneUndefined({ a: NaN })), '{"a":null}')
})

test('pruneUndefined:循环引用换成 null,不再栈溢出', () => {
  const o = { a: 1 }
  o.self = o
  const pruned = pruneUndefined(o)
  assert.deepEqual(pruned, { a: 1, self: null })
  assert.doesNotThrow(() => JSON.stringify(pruned))

  const arr = [1]
  arr.push(arr)
  assert.deepEqual(pruneUndefined(arr), [1, null])

  // 同一对象被两处引用但无环 = 普通 DAG,不应被当成环
  const shared = { x: 1 }
  assert.deepEqual(pruneUndefined({ p: shared, q: shared }), { p: { x: 1 }, q: { x: 1 } })
})

test('pruneUndefined:非纯对象/无法表示的原始值显式抛错', () => {
  assert.throws(() => pruneUndefined(new Date()), /非纯对象/)
  assert.throws(() => pruneUndefined(new Map()), /非纯对象/)
  assert.throws(() => pruneUndefined({ a: new (class Foo {})() }), /Foo/)
  assert.throws(() => pruneUndefined({ a: 10n }), /BigInt/)
  assert.throws(() => pruneUndefined(Symbol('s')), /symbol/)
  assert.throws(() => pruneUndefined(() => {}), /function/)
})

test('pruneUndefined:null 原型对象归一成纯对象(仍可 JSON 化)', () => {
  const o = Object.create(null)
  o.a = 1
  const pruned = pruneUndefined(o)
  assert.equal(Object.getPrototypeOf(pruned), Object.prototype)
  assert.deepEqual(pruned, { a: 1 })
})

// ── verifyConfirmers:角色 id 里的正则元字符要转义 ───────────────────────────

test('verifyConfirmers:自定义角色 id 含正则元字符不抛错(P2-9)', () => {
  assert.doesNotThrow(() => verifyConfirmers('c++ and qa 已确认', { roles: ['c++', 'qa'] }))
  const r = verifyConfirmers('c++ and qa 已确认', { roles: ['c++', 'qa'] })
  assert.deepEqual(r.mentioned, ['c++', 'qa'])
  assert.equal(r.empty, false)
})

test('verifyConfirmers:@ 点名、计划标记、证据判定', () => {
  const at = verifyConfirmers('已由 @arch 确认,等待 @be', { roles: ['arch', 'be'] })
  assert.deepEqual(at.mentioned, ['arch', 'be'])

  assert.equal(verifyConfirmers('待确认,稍后补', { roles: ['arch'] }).planned, true)
  assert.equal(verifyConfirmers('  ', { roles: ['arch'] }).empty, true)

  const verified = verifyConfirmers('arch 已确认', {
    roles: ['arch'],
    roleAgents: { arch: 'agent-1' },
    ledger: [{ from: 'arch', to: 'pm' }],
  })
  assert.deepEqual(verified.verified, [{ role: 'arch', why: '已派会话' }])

  // 点到了角色名、但项目里没有任何绑定/互呼记录 → 进 unverified(而不是"没提")
  const unverified = verifyConfirmers('arch 已确认', { roles: ['arch'], ledger: [] })
  assert.equal(unverified.mentioned.length, 1)
  assert.equal(unverified.unverified.length, 1)
  // 完全没提到任何角色 → mentioned 为空,也就没有 unverified
  assert.deepEqual(verifyConfirmers('nobody 已确认', { roles: ['arch'] }).mentioned, [])
})

// ── buildDocument:更新行只在头部、空数组清空、重复标题首现 ──────────────────

test('buildDocument:空文本生成默认文档,头部只有一行 更新:', () => {
  const out = buildDocument(null, {})
  assert.ok(out.startsWith('# 流程状态\n'))
  const lines = out.split('\n')
  assert.match(lines[1], /^更新:\d{4}-/)
  assert.equal(lines.filter((l) => l.startsWith('更新:')).length, 1)
  for (const name of ['当前进度', '需求确认', '产出文件', 'API 契约', '待办', '契约修订台账', '遗留风险']) {
    assert.ok(out.includes(`## ${name}`), `缺少小节 ${name}`)
  }
  // projectName 会写进标题
  assert.ok(buildDocument(null, { projectName: '演示项目' }).startsWith('# 流程状态:演示项目'))
  // 标题前的 BOM 被剥掉
  assert.ok(buildDocument('\uFEFF# 流程状态\n\n## 待办\n- [ ] a\n', {}).startsWith('# 流程状态'))
})

test('buildDocument:正文里的 更新: 行必须保留,头部旧行只留一行(P2-15)', () => {
  const base = '# 流程状态\n\n更新:2000-01-01 00:00:00\n\n## 当前进度\n- 下一步:旧的\n\n## 待办\n- [ ] a\n'
  const out = buildDocument(base, { nextStep: '继续' })
  assert.ok(out.includes('- 下一步:继续'))
  assert.ok(!out.includes('更新:2000-01-01'), '旧的头部更新行应被替换')
  assert.equal(out.split('\n').filter((l) => l.startsWith('更新:')).length, 1)

  // 正文小节里以 更新: 开头的业务行不得被删
  const withBody = buildDocument(null, {}).replace('## 当前进度', '## 当前进度\n更新:这是正文业务行')
  const out2 = buildDocument(withBody, { nextStep: '下一步' })
  assert.ok(out2.includes('更新:这是正文业务行'))
  assert.equal(out2.split('\n').filter((l) => l.startsWith('更新:')).length, 2) // 头部 1 + 正文 1
})

test('buildDocument:传空数组 = 清空小节(P2-15)', () => {
  const doc = '# 流程状态\n\n更新:x\n\n## 产出文件\n- a.md\n\n## 待办\n- [ ] 旧的\n\n## 遗留风险\n- 旧风险\n'
  const out = buildDocument(doc, { outputs: [], apiSpecs: [], todos: [], risks: [] })
  assert.equal(readSection(out, '产出文件'), '- (无)')
  assert.equal(readSection(out, 'API 契约'), '- (无)')
  assert.equal(readSection(out, '待办'), '- (无)')
  assert.equal(readSection(out, '遗留风险'), '- (无)')
  // 不传(undefined)时保持原样
  const kept = buildDocument(doc, {})
  assert.equal(readSection(kept, '产出文件'), '- a.md')
  assert.equal(readSection(kept, '待办'), '- [ ] 旧的')
})

test('buildDocument / sectionRange:重复同名标题取首现(P2-15)', () => {
  assert.deepEqual(sectionRange(['## 待办', 'a', '## 待办', 'b'], '待办'), { start: 0, end: 2 })
  const doc = '# 流程状态\n\n更新:x\n\n## 待办\n- [ ] 第一处\n\n## 待办\n- [ ] 第二处\n'
  const out = buildDocument(doc, { todos: ['新待办'] })
  const idxNew = out.indexOf('- [ ] 新待办')
  const idxSecond = out.indexOf('- [ ] 第二处')
  assert.notEqual(idxNew, -1)
  assert.notEqual(idxSecond, -1)
  assert.ok(idxNew < idxSecond, '改写的是首现小节,第二处保持原样')
})

test('buildDocument:role/nextStep/产出/待办/风险 的渲染口径', () => {
  const out = buildDocument(null, {
    role: 'arch',
    nextStep: '评审接口',
    outputs: ['a.md', { name: 'b', path: 'docs/b.md' }],
    todos: [{ text: '写测试', done: true }, '做联调'],
    risks: ['无'],
  })
  assert.ok(readSection(out, '当前进度').includes('已完成:② 架构师'))
  assert.ok(readSection(out, '当前进度').includes('- 下一步:评审接口'))
  assert.ok(readSection(out, '产出文件').includes('- b:docs/b.md'))
  assert.ok(readSection(out, '待办').includes('- [x] 写测试'))
  assert.ok(readSection(out, '待办').includes('- [ ] 做联调'))
  assert.equal(readSection(out, '遗留风险'), '- 无')
})

test('summarize / countOpenTodos 跟着首现小节走', () => {
  const doc = defaultHeader({ coordinator: 'pm' })
  const s = summarize(doc)
  assert.equal(s.title, '# 流程状态')
  assert.equal(typeof s.todoOpen, 'number')
  assert.equal(summarize(buildDocument(null, { todos: ['a', { text: 'b', done: true }] })).todoOpen, 1)
})

// ── renderLedger:截断给省略号/总长 + 边车标记 ───────────────────────────────

test('renderLedger:空台账与行序(新→旧)', () => {
  const empty = renderLedger([], {})
  assert.ok(empty.includes('(暂无)'))
  const out = renderLedger([
    { ts: 't1', from: 'a', to: 'b', summary: '旧', status: 's', note: 'n' },
    { ts: 't2', from: 'b', to: 'a', summary: '新', status: 's', note: 'n' },
  ], { profile: 'standard' })
  assert.ok(out.indexOf('新') < out.indexOf('旧'))
  assert.ok(out.includes('| 时间 | 发起 | 目标 | 摘要 | 状态 | 备注 |'))
})

test('renderLedger:长摘要截 80 码点并标总长,emoji 不劈半(P2-14)', () => {
  const long = '甲'.repeat(100)
  const out = renderLedger([{ ts: 't', from: 'a', to: 'b', summary: long, status: 's', note: '' }], {})
  assert.ok(out.includes(`${'甲'.repeat(80)}…(共 100 字)`))
  assert.ok(!out.includes('甲'.repeat(81)))

  const emoji = '😀'.repeat(90)
  const out2 = renderLedger([{ ts: 't', from: 'a', to: 'b', summary: emoji, status: 's', note: '' }], {})
  assert.ok(out2.includes(`${'😀'.repeat(80)}…(共 90 字)`))
  assert.doesNotMatch(out2, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, '不得出现孤立代理项')
})

test('renderLedger:入库摘要被 store 截断时行内可见(P2-20)', () => {
  const out = renderLedger([{
    ts: 't', from: 'a', to: 'b', summary: '短', status: 's', note: 'n',
    summaryTruncated: true, summaryFullBytes: 2048,
  }], {})
  assert.ok(out.includes('摘要入库已截断'))
  assert.ok(out.includes('ledger 边车'))
  const normal = renderLedger([{ ts: 't', from: 'a', to: 'b', summary: '短', status: 's', note: 'n' }], {})
  assert.ok(!normal.includes('摘要入库已截断'))
})

test('renderLedger:表格元字符(| 与换行)被转义/压平', () => {
  const out = renderLedger([{ ts: 't', from: 'a', to: 'b', summary: 'x|y\nz', status: 's', note: 'n|m' }], {})
  assert.ok(out.includes('x\\|y z'))
  assert.ok(out.includes('n\\|m'))
})

// ── normalizeProfile:awaitRequirement 透传(A1 / findings-08 A1) ─────────────

test('normalizeProfile:awaitRequirement 透传,自定义档 false 让需求门豁免(A1)', () => {
  const base = { roles: [{ id: 'pm' }, { id: 'be' }, { id: 'qa' }], coordinator: 'pm' }
  // 自定义档只写一个角色:false 必须真的落到归一化后的角色对象上
  const custom = normalizeProfile('custom', { roles: [{ id: 'be', awaitRequirement: false }] }, base)
  const be = custom.roles.find((r) => r.id === 'be')
  assert.equal(be.awaitRequirement, false)
  assert.equal(requirementGatedRole(be, 'pm'), false, '自定义档给 false 后必须豁免需求门')

  // 缺省:键存在但为 undefined —— 旧判定不变,门照拦生产角色
  const std = normalizeProfile('standard', {}, base)
  const be2 = std.roles.find((r) => r.id === 'be')
  assert.equal(be2.awaitRequirement, undefined)
  assert.equal(requirementGatedRole(be2, 'pm'), true, '缺省不得改变旧行为')

  // base(内置档)里给了 false 时,自定义档不写就继承
  const inherited = normalizeProfile('x', {}, { roles: [{ id: 'pm' }, { id: 'be', awaitRequirement: false }], coordinator: 'pm' })
  const be3 = inherited.roles.find((r) => r.id === 'be')
  assert.equal(be3.awaitRequirement, false)
  assert.equal(requirementGatedRole(be3, 'pm'), false)

  // 非布尔值不生效(不把 "false" 字符串当 false)
  const bad = normalizeProfile('x', { roles: [{ id: 'be', awaitRequirement: 'false' }] }, base)
  assert.equal(bad.roles.find((r) => r.id === 'be').awaitRequirement, undefined)
  // 显式 true 仍然照旧拦
  const explicitTrue = normalizeProfile('x', { roles: [{ id: 'be', awaitRequirement: true }] }, base)
  assert.equal(requirementGatedRole(explicitTrue.roles.find((r) => r.id === 'be'), 'pm'), true)
})

// ── RelayCoordinator.preview / tryRelay dryRun:零副作用判定(F-06) ──────────

test('RelayCoordinator:supportsDryRun/preview 零副作用,状态与快照不变(F-06)', () => {
  const coord = new RelayCoordinator(5, 60000)
  assert.equal(coord.supportsDryRun, true)
  assert.equal(coord.supportsPreview, true)

  const before = JSON.stringify(coord.snapshot())
  // 外部写的 writeBack 在 dry-run 里一次都不该被调用("不投递"是硬语义)
  const forbiddenDeliver = () => { throw new Error('dry-run 不得调用 writeBack(投递)') }

  const done = coord.tryRelay('pm', 'be', 'hi', 'demo', forbiddenDeliver, { dryRun: true })
  assert.equal(done.status, 'done')
  assert.equal(done.dryRun, true)
  assert.equal(typeof done.note, 'string')
  assert.ok(Array.isArray(done.attempts))
  assert.equal(JSON.stringify(coord.snapshot()), before, 'dry-run 后 waiting/relayTs 必须逐字不变')

  // 直接调 preview 也一样:返回形状对齐 tryRelay(status/note/attempts)
  const pv = coord.preview('pm', 'be', 'hi', 'demo', {})
  assert.equal(pv.status, 'done')
  assert.equal(pv.dryRun, true)
  assert.deepEqual(coord.waiting, {})
  assert.deepEqual(coord.relayTs, {})
})

test('RelayCoordinator:主会话发送不建立等待边(preview 也不预告等待)', () => {
  const coord = new RelayCoordinator(5, 60000)
  const res = coord.tryRelay(MAIN_SESSION_ROLE, 'pm', 'hi', 'demo', () => true, { roles: ['pm', 'arch'], coordinator: 'pm' })
  assert.equal(res.status, 'done')
  assert.deepEqual(coord.waiting, {}, '主会话是调度者,不应出现在等待图')
  const pv = coord.preview(MAIN_SESSION_ROLE, 'pm', 'hi2', 'demo', {})
  assert.equal(pv.status, 'done')
  assert.equal(pv.wouldWait, null)
})

test('RelayCoordinator:链尾到主会话不是死锁环(主会话不持有等待边)', () => {
  const coord = new RelayCoordinator(5, 60000)
  assert.equal(coord.tryRelay('pm', 'arch', 'q1', 'demo', () => true, {}).status, 'done')
  assert.equal(coord.tryRelay('arch', MAIN_SESSION_ROLE, '要拍板', 'demo', () => true, {}).status, 'done')
  assert.equal(coord.waiting.pm, 'arch')
  assert.equal(coord.waiting.arch, MAIN_SESSION_ROLE)
  assert.equal(coord.checkDeadlock(MAIN_SESSION_ROLE, 'pm'), false, '主会话发消息不应把 pm→arch→主会话 判成环')
  assert.equal(coord.checkDeadlock('pm', MAIN_SESSION_ROLE), false, '角色等主会话是终点,不是环')
})

test('RelayCoordinator.preview:busy/limit/deadlock 判定与明细(F-06)', () => {
  // busy:pm 已在等 be,再发 pm→qa 会并线,等待关系不改写
  const c = new RelayCoordinator(5, 60000)
  const sent = c.tryRelay('pm', 'be', 'q1', 'demo', () => true, {})
  assert.equal(sent.status, 'done')
  const snap = JSON.stringify(c.snapshot())
  const busy = c.preview('pm', 'qa', 'q2', 'demo', {})
  assert.equal(busy.status, 'busy')
  assert.equal(busy.busyOn, 'be')
  assert.equal(busy.merged, true)
  assert.equal(JSON.stringify(c.snapshot()), snap, 'busy 预览不得改等待图/窗口')

  // deadlock:be 回 pm 会成环;应给"将拆掉哪条链"而不真的拆
  const dl = c.preview('be', 'pm', 'reply', 'demo', {})
  assert.equal(dl.status, 'deadlock')
  assert.equal(dl.wouldDeadlock, true)
  assert.deepEqual(dl.deadlockWouldClear, ['pm'])
  assert.equal(JSON.stringify(c.snapshot()), snap, 'deadlock 预览不得真拆环')

  // limit:limit=1 的窗口里发过一条后,预览同方向即判熔断(不写 arbitration)
  const tiny = new RelayCoordinator(1, 60000)
  tiny.tryRelay('pm', 'be', 'a', 'demo', () => true, {})
  tiny.release('pm')
  const tinySnap = JSON.stringify(tiny.snapshot())
  const lim = tiny.preview('pm', 'be', 'b', 'demo', {})
  assert.equal(lim.status, 'limit')
  assert.deepEqual(lim.limit, { used: 1, limit: 1 })
  assert.equal(lim.arbitration.reason, 'limit')
  assert.equal(lim.arbitration.from, 'pm')
  assert.equal(JSON.stringify(tiny.snapshot()), tinySnap, 'limit 预览不得改窗口/等待图')
  assert.deepEqual(tiny.waiting, {}, 'limit 预览不得建等待边')
})

// ── B-17:旧等待边水合 / A-01:等待环扫描 / B-18:投递种类 ───────────────────

test('B-17 hydrate:缺 since / since<=0 的旧等待边补 now 并标 legacy,正常 since 不动', () => {
  const before = Date.now()
  const c = new RelayCoordinator(5, 60000)
  c.hydrate({
    waiting: { pm: 'arch', arch: 'qa', qa: 'be', be: 'lead' },
    waitMeta: {
      pm: { to: 'arch', ts: '2026-01-01 00:00:00', msg: 'missing since' },
      arch: { to: 'qa', since: 0, msg: 'zero' },
      qa: { to: 'be', since: -5, msg: 'negative' },
      // be 没有 waitMeta(旧快照缺整条) → 也要补
    },
    relayTs: {},
  })
  for (const role of ['pm', 'arch', 'qa', 'be']) {
    assert.ok(Number(c.waitMeta[role].since) > 0, `@${role} 的 since 必须补成正数`)
    assert.ok(c.waitMeta[role].since >= before, `@${role} 的 since 应补成 now 附近`)
    assert.equal(c.waitMeta[role].legacy, true, `@${role} 必须标 legacy`)
  }
  assert.equal(c.waitMeta.be.to, 'lead', '缺 waitMeta 的边按 waiting 回填 to')

  // 正常 since 原样保留,不打 legacy
  const c2 = new RelayCoordinator(5, 60000)
  c2.hydrate({ waiting: { pm: 'arch' }, waitMeta: { pm: { to: 'arch', since: 123456789 } } })
  assert.equal(c2.waitMeta.pm.since, 123456789)
  assert.equal(c2.waitMeta.pm.legacy, undefined)
  // 水合不改入参快照
  const snap = { waiting: { pm: 'arch' }, waitMeta: { pm: { to: 'arch' } } }
  new RelayCoordinator(5, 60000).hydrate(snap)
  assert.equal(snap.waitMeta.pm.since, undefined, 'hydrate 不得改写入参对象')
})

test('A-01/M-07 findWaitCycles:只读全图扫描,识别多环/自环,不把主会话终点当环', () => {
  const waiting = {
    pm: 'arch', arch: 'qa', qa: 'pm', // 三元环,规范化后从 @arch 开头
    be: 'fe', fe: 'be', // 二元环
    solo: 'solo', // 自环
    x: 'lead', // 指向主会话:终点,不是环
  }
  const before = JSON.stringify(waiting)
  const cycles = findWaitCycles(waiting)
  assert.equal(JSON.stringify(waiting), before, '扫描不得修改等待图')
  const text = cycles.map((cyc) => cyc.join('→')).sort()
  assert.deepEqual(text, ['arch→qa→pm', 'be→fe', 'solo'].sort())
  // 同一个环只有一种写法(轮转到字典序最小角色)
  assert.deepEqual(cycles.find((cyc) => cyc.indexOf('pm') !== -1), ['arch', 'qa', 'pm'])
  assert.deepEqual(findWaitCycles({ pm: 'arch', arch: 'lead' }), [], '无环')
  assert.deepEqual(findWaitCycles({}), [])
  assert.deepEqual(findWaitCycles(null), [])
})

test('B-18 tryRelay:deliver 带 kind,死锁拆环通知不是 forward 正文', () => {
  // 正常转发:kind=forward
  const a = new RelayCoordinator(5, 60000)
  const normal = []
  a.tryRelay('pm', 'arch', 'hi', 'demo', (target, text, kind) => { normal.push({ target, kind }); return true }, { bucket: 'demo', coordinator: 'pm', roles: ['pm', 'arch'] })
  assert.deepEqual(normal, [{ target: 'arch', kind: 'forward' }])

  // 死锁:预置 pm→arch、arch→qa,qa→pm 成环
  const b = new RelayCoordinator(5, 60000)
  b.waiting = { pm: 'arch', arch: 'qa' }
  b.waitMeta = {
    pm: { to: 'arch', since: Date.now(), msg: 'a' },
    arch: { to: 'qa', since: Date.now(), msg: 'b' },
  }
  const calls = []
  const res = b.tryRelay('qa', 'pm', '正文', 'demo', (target, text, kind) => { calls.push({ target, kind }); return true }, { bucket: 'demo', coordinator: 'pm', roles: ['pm', 'arch', 'qa'] })
  assert.equal(res.status, 'deadlock')
  assert.equal(calls.some((x) => x.kind === 'forward'), false, '死锁熔断时正文不投递,不得有 forward')
  assert.ok(calls.some((x) => x.target === 'pm' && x.kind === 'notice'), '拆环通知到 @pm 必须是 notice')
  assert.ok(calls.some((x) => x.kind === 'escalate'), '升级必须是 escalate')
  assert.ok(calls.every((x) => ['notice', 'escalate'].indexOf(x.kind) !== -1))
})

// ── 其他基础工具(回归护栏) ─────────────────────────────────────────────────

test('基础工具:boolTrue / sliceByBytes / makeTS 形状', () => {
  assert.equal(boolTrue(true), true)
  assert.equal(boolTrue('true'), true)
  assert.equal(boolTrue(1), true)
  assert.equal(boolTrue('no'), false)
  assert.equal(sliceByBytes('你好', 3), '你', '按 UTF-8 字节截且不劈多字节字符')
  assert.equal(sliceByBytes('ab', 10), 'ab')
  assert.match(makeTS(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
})

// ── 修复轮:relay 标记口径 / 数值 0 / code point 截断 / doc_unreadable / null 容忍 ─

test('extractRelayMarksAll:只认最后一个非空行、只认第一个 @relay: 标记', () => {
  // 正文里的 @relay: 一律不算 —— 取最后一个非空行的标记
  const answer = '正文里提到 @relay:pm 不算数\n\n@relay:be 请看这个问题\n'
  const marks = extractRelayMarksAll(answer)
  assert.equal(marks.length, 1)
  assert.equal(marks[0].to, 'be')
  assert.equal(marks[0].msg, '请看这个问题')

  // 末行之后的空行不影响"最后一个非空行"
  assert.deepEqual(extractRelayMarksAll('x\n@relay:pm hi\n\n  \n'), [{ to: 'pm', msg: 'hi' }])

  // 同一末行写了多个 @relay::只解析第一个,其余是正文,不产生第二条互呼
  const two = extractRelayMarksAll('@relay:be 第一条 @relay:qa 第二条')
  assert.equal(two.length, 1, JSON.stringify(two))
  assert.equal(two[0].to, 'be')
  assert.match(two[0].msg, /第一条/)

  // 末行不是标记 → 没有标记(不能从正文里捞)
  assert.equal(extractRelayMarksAll('@relay:pm 这是正文\n普通结尾\n'), null)
  // CR-only 换行也要能识别
  assert.deepEqual(extractRelayMarksAll('处理完成\r@relay:be 请复核\r'), [{ to: 'be', msg: '请复核' }])
  // 只有空白 / 非字符串
  assert.equal(extractRelayMarksAll('   '), null)
  assert.equal(extractRelayMarksAll(null), null)
  // extractRelayMarks 与 All 口径一致(最多一条)
  assert.deepEqual(extractRelayMarks('a\n@relay:qa 问题\n'), { to: 'qa', msg: '问题' })
  assert.equal(extractRelayMarks('a\nb'), null)
})

test('RelayCoordinator.markWait:按 code point 截 120,不劈 emoji', () => {
  const c = new RelayCoordinator(5, 60000)
  const msg = 'a'.repeat(119) + '😀😀'
  c.markWait('pm', 'arch', msg)
  const got = c.waitMeta.pm.msg
  assert.equal([...got].length, 120)
  assert.equal(got.endsWith('😀'), true)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(got), false, '不得出现孤立高代理')
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(got), false, '不得出现孤立低代理')
  assert.equal(c.waitMeta.pm.msg.length <= 'a'.repeat(119).length + 2, true, '不得超过 120 个 code point')
})

test('normalizeProfile / RelayCoordinator:显式 0 生效(null/脏值才回落默认值)', () => {
  const p = normalizeProfile('x', { relay: { limit: 0, windowMs: 0, waitTimeoutMs: 0 } }, { relay: { limit: 5, windowMs: 600000 } })
  assert.equal(p.relay.limit, 0, 'limit=0 不得被 || 吞成默认 5')
  assert.equal(p.relay.windowMs, 0, 'windowMs=0 不得被吞成默认值')
  assert.equal(p.relay.waitTimeoutMs, 0)

  const d = normalizeProfile('x', { relay: { limit: null, windowMs: 'abc' } }, {})
  assert.equal(d.relay.limit, RELAY_LIMIT, '缺省阈值必须取常量 RELAY_LIMIT(0.0.7 起为 8)')
  assert.equal(d.relay.windowMs, RELAY_WINDOW_MS)

  const c = new RelayCoordinator(0, 0)
  assert.equal(c.limit, 0)
  assert.equal(c.windowMs, 0)
  assert.equal(c.preview('pm', 'be', 'm', 'demo', {}).status, 'limit', 'limit=0 应立刻熔断')
  const dc = new RelayCoordinator()
  assert.equal(dc.limit, RELAY_LIMIT)
  assert.equal(dc.windowMs, RELAY_WINDOW_MS)
})

test('requirementStateText:doc_unreadable 有独立文案(不再显示"未登记")', () => {
  const text = requirementStateText({
    state: 'doc_unreadable', mode: 'enforce', docPath: 'docs/workflow/项目经理.md',
    docError: 'EACCES', gatedRoles: ['be'],
  })
  assert.match(text, /需求文档读不出/)
  assert.match(text, /EACCES/)
  assert.match(text, /@be 会被拦下/)
  assert.equal(/未登记/.test(text), false, '读不出 ≠ 未登记,不得落到默认分支')
})

test('buildDocument:outputs/apiSpecs 里的 null/undefined 项不崩、不渲染成 null', () => {
  const out = buildDocument(null, {
    outputs: [null, { name: 'b', path: 'docs/b.md' }, undefined],
    apiSpecs: [undefined, null, { path: '/api/login', kind: 'openapi' }],
  })
  const outputs = readSection(out, '产出文件')
  assert.match(outputs, /- b:docs\/b\.md/)
  assert.equal(/null|undefined/.test(outputs), false)
  const specs = readSection(out, 'API 契约')
  assert.match(specs, /\/api\/login/)
  assert.match(specs, /类型=openapi/)
  assert.equal(/null|undefined/.test(specs), false)

  // 全空项 → 与空数组一致,清成占位
  const cleared = buildDocument(null, { outputs: [null, undefined], apiSpecs: [undefined] })
  assert.equal(readSection(cleared, '产出文件'), '- (无)')
  assert.equal(readSection(cleared, 'API 契约'), '- (无)')
})

test('gateDecision:CR-only 的 .active 与 parseActive 同口径判 off', () => {
  // CR-only 换行:旧实现 parseActive 不分行、gateDecision 靠 /m 各自为政
  assert.equal(gateDecision({ fileExists: true, fileText: 'active\roff' }), 'off')
  assert.equal(gateDecision({ fileExists: true, fileText: 'active\r\nnone' }), 'off')
  assert.equal(gateDecision({ fileExists: true, fileText: 'off\rprofile=mini' }), 'off')
  // 键值行里的 off 不是开关(必须独立成行)
  assert.equal(gateDecision({ fileExists: true, fileText: 'stateName=off\ractive' }), 'file')
})

test('sha256HexBytes:对原始字节哈希,与文本指纹同一 64 位 hex 口径', () => {
  assert.equal(sha256HexBytes(Buffer.from('abc')), sha256Hex('abc'))
  const normalized = Buffer.from('需求:登录\n第二行\n', 'utf8')
  assert.equal(sha256HexBytes(normalized), sha256Hex('需求:登录\n第二行\n'))

  // 两份不同的 GBK 字节,按 UTF-8 解码后**完全相同**(都塌成替换符)→ 文本指纹会误判没改;
  // 字节指纹必须不同。这正是 gate 需求门改用原始字节的理由。
  const gbkA = Buffer.from([0xD0, 0xE8])
  const gbkB = Buffer.from([0xD0, 0xE9])
  assert.equal(gbkA.toString('utf8'), gbkB.toString('utf8'), '前提:UTF-8 解码会丢信息')
  assert.notEqual(sha256HexBytes(gbkA), sha256HexBytes(gbkB))
})

// ── WP-21 / Q-03:版本告警单一实现 + 码点截断 ───────────────────────────────

test('versionWarnLines:mismatch/build.changed/unverifiable 三种语义,逐字保留历史文案', () => {
  // 默认口径(relay / api_contract / workflow_state):磁盘来源写 package.json
  assert.deepEqual(versionWarnLines({
    loaded: '0.1.2', disk: '0.1.1', error: '', mismatch: true, unverifiable: false,
    build: { loaded: 'aaaa', disk: 'bbbb', changed: true },
  }), [
    '⚠️ 版本不一致:进程内 v0.1.2 ≠ 磁盘 package.json v0.1.1 —— 部署后没重启',
    '⚠️ lib/ 源码已变但版本号没变:进程内仍是旧代码,重启 DSH 后生效',
  ])

  // api_contract / workflow_state 的历史文案是「磁盘 v」(不点名 package.json),用 diskSource='' 保住
  assert.deepEqual(versionWarnLines({
    loaded: '0.1.2', disk: '0.1.1', mismatch: true, unverifiable: false,
  }, { diskSource: '' }), [
    '⚠️ 版本不一致:进程内 v0.1.2 ≠ 磁盘 v0.1.1 —— 部署后没重启',
  ])

  // 自证失效
  assert.deepEqual(versionWarnLines({
    loaded: '0.1.2', disk: '', error: 'package.json 解析失败(x)', mismatch: false, unverifiable: true,
  }), ['⚠️ 版本自证失效:package.json 解析失败(x)'])

  // relay_spawn 的历史口径:build 用「—— 重启 DSH」,且不单独报自证失效
  assert.deepEqual(versionWarnLines({
    loaded: 'a', disk: 'b', error: 'e', mismatch: true, unverifiable: true, build: { changed: true },
  }, { build: 'short', unverifiable: false }), [
    '⚠️ 版本不一致:进程内 va ≠ 磁盘 package.json vb —— 部署后没重启',
    '⚠️ lib/ 源码已变但版本号未变:进程内仍是旧代码 —— 重启 DSH',
  ])

  // 正常 / 缺字段 / null:不告警、不崩
  assert.deepEqual(versionWarnLines({ loaded: '0.1.2', disk: '0.1.2', mismatch: false, unverifiable: false, build: { changed: false } }), [])
  assert.deepEqual(versionWarnLines(undefined), [])
  assert.deepEqual(versionWarnLines(null, { diskSource: '' }), [])
})

test('clipCodePoints:默认不劈 emoji;支持 suffix / totalText 标注', () => {
  const emoji = '😀'.repeat(12)
  assert.equal(clipCodePoints(emoji, 12), emoji, '未超限必须原样返回(不附加 suffix)')
  assert.equal(clipCodePoints(`${emoji}x`, 12), emoji, '无 suffix 时只裁码点')
  const out = clipCodePoints(`${emoji}x`, 12, { suffix: '…' })
  assert.equal(out, `${emoji}…`)
  assert.equal([...out].length, 13)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), false, '不得留下孤立高代理')
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out), false, '不得留下孤立低代理')

  // totalText:字符串模板 {total} 与函数两种形态;只在截断时追加,且在 suffix 之后
  assert.equal(clipCodePoints('abcde', 3, { suffix: '…', totalText: '(共 {total} 字)' }), 'abc…(共 5 字)')
  assert.equal(clipCodePoints('abcde', 3, { totalText: (n) => `(共 ${n} 字)` }), 'abc(共 5 字)')
  assert.equal(clipCodePoints('abc', 3, { suffix: '…', totalText: '(共 {total} 字)' }), 'abc')

  // 边界:空值 / 0 / 非字符串
  assert.equal(clipCodePoints(undefined, 5), '')
  assert.equal(clipCodePoints(null, 5, { suffix: '…' }), '', '空串未超限,不附加 suffix')
  assert.equal(clipCodePoints('', 0, { suffix: '…' }), '')
  assert.equal(clipCodePoints('abc', 0, { suffix: '…' }), '…')
  assert.equal(clipCodePoints(12345, 2, { suffix: '…' }), '12…')
})

// ── WP-21 / §5.2:profile.kickoffRoles 兼容开关 ──────────────────────────────

test('normalizeProfile:kickoffRoles 三档归一;非法值回落 coordinator 并保留 raw', () => {
  const base = { roles: ['pm', 'be', 'qa'], coordinator: 'pm' }

  // 缺省(内置档案口径):coordinator
  assert.deepEqual(normalizeProfile('x', {}, base).kickoffRoles, { mode: 'coordinator', roles: ['pm'], raw: '' })
  assert.deepEqual(normalizeProfile('x', { kickoffRoles: 'coordinator' }, base).kickoffRoles, { mode: 'coordinator', roles: ['pm'], raw: '' })
  // 显式 'all':roles 为当前档案角色集
  assert.deepEqual(normalizeProfile('x', { kickoffRoles: 'all' }, base).kickoffRoles, { mode: 'all', roles: ['pm', 'be', 'qa'], raw: '' })
  // 角色数组:只保留本档案里的角色、去重保序
  assert.deepEqual(normalizeProfile('x', { kickoffRoles: ['be', 'pm', 'be', 'unknown'] }, base).kickoffRoles, { mode: 'list', roles: ['be', 'pm'], raw: '' })

  // 非法字符串 / 没有任何合法角色的数组 / 非法类型:回落 coordinator,raw 供告警
  const bad = normalizeProfile('x', { kickoffRoles: 'everyone' }, base).kickoffRoles
  assert.equal(bad.mode, 'coordinator')
  assert.deepEqual(bad.roles, ['pm'])
  assert.equal(bad.raw, 'everyone')
  const badArr = normalizeProfile('x', { kickoffRoles: ['nope'] }, base).kickoffRoles
  assert.equal(badArr.mode, 'coordinator')
  assert.equal(badArr.raw, '["nope"]')
  const badType = normalizeProfile('x', { kickoffRoles: { mode: 'nope' } }, base).kickoffRoles
  assert.equal(badType.mode, 'coordinator')
  assert.equal(badType.raw, '{"mode":"nope"}')

  // 继承:base 里已经是归一对象时,自定义档不写 kickoffRoles 要能继承
  const inherited = normalizeProfile('x', {}, {
    roles: [{ id: 'pm' }, { id: 'be' }], coordinator: 'pm',
    kickoffRoles: { mode: 'list', roles: ['be'], raw: '' },
  })
  assert.deepEqual(inherited.kickoffRoles, { mode: 'list', roles: ['be'], raw: '' })

  // 幂等:归一对象再过一遍(relay kickoff 拿到的就是归一对象)不能把非法 raw 吞掉
  const badNorm = normalizeProfile('x', { kickoffRoles: 'everyone' }, base).kickoffRoles
  const again = normalizeKickoffRoles(badNorm, ['pm', 'be', 'qa'], 'pm')
  assert.deepEqual(again, { mode: 'coordinator', roles: ['pm'], raw: 'everyone' })

  // 内置档案(buildProfileTable)默认 coordinator
  const table = buildProfileTable({}, {})
  assert.equal(table.standard.kickoffRoles.mode, 'coordinator')
  assert.deepEqual(table.standard.kickoffRoles.roles, ['pm'])
  assert.equal(table.review.kickoffRoles.mode, 'coordinator')
  assert.deepEqual(table.review.kickoffRoles.roles, ['arch'])

  // profiles.json 自定义档同样走归一(kickoffRoles 不被 sanitizeUserProfiles 丢掉)
  const customTable = buildProfileTable({ custom: { roles: ['pm', 'be'], kickoffRoles: 'all' } }, {})
  assert.equal(customTable.custom.kickoffRoles.mode, 'all')
  assert.deepEqual(customTable.custom.kickoffRoles.roles, ['pm', 'be'])
})
