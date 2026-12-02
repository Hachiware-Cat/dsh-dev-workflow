/**
 * dsh-dev-workflow — **utils.js 架构拆分(WP-20)回归**
 *
 * 拆分目标:把 `lib/utils.js`(约 3000 行)拆成
 *   `lib/text.js`(基础纯函数)、`lib/relay/coordinator.js`、`lib/state/doc.js`、
 *   `lib/api/lint.js`,并让 `utils.js` 退化成"兼容层 + 档案/预设纯函数"。
 *
 * 本文件锁三件事:
 *   1. **兼容面**:拆分前 `../lib/utils.js` 的 113 个具名导出逐一仍在,且仍是同一实现
 *      (引用相等,不是复制品);
 *   2. **依赖方向**:子模块不 import `utils.js`(否则成环),且 `utils.js` 只剩薄层
 *      (< 700 行,远超目标即视为拆分回退);
 *   3. **关键纯函数**从新入口直连调用时行为不变(与 utils.test.mjs 重复的部分刻意保留:
 *      那是"旧入口",这里验"新入口")。
 *
 * 跑法:`node --test test/utils-split.test.mjs`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as utils from '../lib/utils.js'
import * as text from '../lib/text.js'
import * as coordinator from '../lib/relay/coordinator.js'
import * as doc from '../lib/state/doc.js'
import * as lint from '../lib/api/lint.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LIB = path.join(HERE, '..', 'lib')

/** 拆分前(0.1.0-alpha HEAD)`lib/utils.js` 的具名导出面；少一个都算破坏兼容。 */
const LEGACY_EXPORTS = [
  'PHASE_VALUES',
  'RelayCoordinator',
  'STATE_NAME_MAX',
  'adjustProtoPackageLevel',
  'apiChecklist',
  'apiCoverageText',
  'apiGuide',
  'apiSkipBreakdown',
  'apiSkipCountText',
  'apiSkipCoverage',
  'apiSkipNote',
  'arbitrateHint',
  'boolTrue',
  'buildDocument',
  'buildProfileTable',
  'bulletList',
  'canonicalRoot',
  'classifySpec',
  'countOpenTodos',
  'countOverlap',
  'defaultHeader',
  'discoverApiSpecs',
  'extractRelayMarks',
  'extractRelayMarksAll',
  'findWaitCycles',
  'finding',
  'finish',
  'fmtBytes',
  'formatPresetAutoStats',
  'gateDecision',
  'hasGraphqlAnyRoot',
  'hasGraphqlQueryRoot',
  'hasInfoField',
  'hasKeyYamlOrJson',
  'hasUnclosedQuote',
  'hashText',
  'infoRegion',
  'isBlankStateNameToken',
  'isExplicitActivationReason',
  'isSkillName',
  'jsonDuplicateKeys',
  'lineOf',
  'lintApiFile',
  'lintApiFiles',
  'lintAsyncApi',
  'lintGeneric',
  'lintGraphql',
  'lintOpenApi',
  'lintProto',
  'looksLikeContract',
  'looksLikeGraphqlOperations',
  'makeTS',
  'normalizeDocText',
  'normalizePhase',
  'normalizeProfile',
  'parseJsonMaybe',
  'parsePackageVersion',
  'parseSimpleYaml',
  'parseSkillFrontmatter',
  'parseSpecDoc',
  'pathKeys',
  'pathsRegion',
  'phaseMarker',
  'phaseNextSuggestion',
  'phaseOf',
  'plainScalarHasColon',
  'probeContractsUnder',
  'pruneUndefined',
  'readHead',
  'readSection',
  'referenceStamp',
  'referenceTemplates',
  'renderLedger',
  'replaceSection',
  'reqApprovalFromSection',
  'reqApprovalMarker',
  'requirementDecision',
  'requirementGatedRole',
  'requirementSectionRows',
  'requirementStateText',
  'resolveAutoActivatePresets',
  'resolveRequirementMode',
  'resolveSessionPreset',
  'roleOf',
  'safeStateName',
  'sanitizeStateName',
  'sectionClaimsRegistered',
  'sectionRange',
  'sha256Hex',
  'sha256HexBytes',
  'skipEntryText',
  'sliceByBytes',
  'specDigest',
  'specKeyPaths',
  'specLeaves',
  'specLines',
  'stripYamlComment',
  'summarize',
  'summarizeLint',
  'templateDumpFindings',
  'topLevelKeySplit',
  'uniq',
  'validateBraceBalance',
  'validateJsonSyntax',
  'validateSpecSyntax',
  'validateYamlStructure',
  'verifyConfirmers',
  'withStateName',
  'yamlBlock',
  'yamlKeyValue',
  'yamlMap',
  'yamlScalar',
  'yamlSeq',
]

/** 拆分时从 `utils.js` 模块私有提升为 `text.js` 具名导出的唯一新增名字。 */
const NEW_EXPORTS = ['numOr', 'ROOT_PROP', 'clipCodePoints', 'versionWarnLines', 'normalizeKickoffRoles']

// ── 1. 兼容面 ───────────────────────────────────────────────────────────────

test('拆分后 utils.js 的旧导出面一个不少(113 个),只多 numOr/ROOT_PROP', () => {
  assert.equal(LEGACY_EXPORTS.length, 113)
  const missing = LEGACY_EXPORTS.filter((n) => !(n in utils))
  assert.deepEqual(missing, [], `旧具名导出丢失:${missing.join(', ')}`)
  const actual = Object.keys(utils).sort()
  const expected = [...LEGACY_EXPORTS, ...NEW_EXPORTS].sort()
  assert.deepEqual(actual, expected, '导出面与拆分前不一致(丢名或新增未登记的名字)')
  // 旧导出面的类型也要保持:只有这两个是值,其余都是函数/类。
  assert.equal(typeof utils.STATE_NAME_MAX, 'number')
  assert.equal(utils.STATE_NAME_MAX, 60)
  assert.deepEqual(utils.PHASE_VALUES, ['pm', 'arch', 'be', 'fe', 'qa', 'done'])
  for (const name of LEGACY_EXPORTS) {
    if (name === 'STATE_NAME_MAX' || name === 'PHASE_VALUES') continue
    assert.equal(typeof utils[name], 'function', `${name} 应仍是可调用的函数/类`)
  }
})

test('re-export 是同一实现(引用相等),不是复制品', () => {
  for (const mod of [text, coordinator, doc, lint]) {
    for (const name of Object.keys(mod)) {
      assert.equal(utils[name], mod[name], `${name} 在 utils.js 与子模块里不是同一个值`)
    }
  }
  // 典型跨层引用:RelayCoordinator 类身份必须唯一(relay-tool 用 instanceof 语义)
  assert.equal(utils.RelayCoordinator, coordinator.RelayCoordinator)
  assert.equal(utils.sha256Hex, text.sha256Hex)
  assert.equal(utils.buildDocument, doc.buildDocument)
  assert.equal(utils.lintOpenApi, lint.lintOpenApi)
})

test('每个新模块的导出都是实现层,而不是再次转发的 utils.js', () => {
  // text.js:基础层,不应出现任何业务模块的函数
  for (const name of ['RelayCoordinator', 'buildDocument', 'lintOpenApi', 'normalizeProfile']) {
    assert.equal(name in text, false, `text.js 不应导出 ${name}`)
  }
  // coordinator/state/api 各自只包含本域实现
  assert.equal('sectionRange' in coordinator, false)
  assert.equal('lintOpenApi' in coordinator, false)
  assert.equal('RelayCoordinator' in doc, false)
  assert.equal('RelayCoordinator' in lint, false)
})

// ── 2. 依赖方向 / 无环 / 薄层 ───────────────────────────────────────────────

test('子模块不 import utils.js(依赖方向单一,不可能成环)', () => {
  const files = ['text.js', 'relay/coordinator.js', 'state/doc.js', 'api/lint.js']
  for (const rel of files) {
    const src = fs.readFileSync(path.join(LIB, rel), 'utf8')
    assert.equal(/from\s+['"][^'"]*utils\.js['"]/.test(src), false, `${rel} 不应 import utils.js`)
  }
})

test('依赖方向:基础层 text.js 不 import 任何本项目模块', () => {
  const src = fs.readFileSync(path.join(LIB, 'text.js'), 'utf8')
  const imports = src.match(/^import[\s\S]*?from\s+['"]([^'"]+)['"]/gm) || []
  const project = imports.filter((m) => /\.\/|\.\.\//.test(m))
  assert.deepEqual(project, [], `text.js 只应依赖 Node 内置模块,实际:${project.join(' / ')}`)
})

test('utils.js 已退化成兼容层(目标 < 700 行)', () => {
  const src = fs.readFileSync(path.join(LIB, 'utils.js'), 'utf8')
  const lines = src.split('\n').length - (src.endsWith('\n') ? 1 : 0)
  assert.ok(lines < 700, `utils.js 现有 ${lines} 行,应 < 700 行(WP-20)`)
})

// ── 3. 新入口的关键纯函数 ───────────────────────────────────────────────────

test('text.js:sha256/裁剪/根归一/stateName 行为不变', () => {
  assert.equal(text.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(text.sha256HexBytes(Buffer.from('abc')), text.sha256Hex('abc'))
  assert.equal(text.hashText('x'), text.sha256Hex('x'))
  // 按字节裁剪不劈开多字节字符(UTF-8 下汉字 3 字节、emoji 4 字节)
  assert.equal(text.sliceByBytes('中文', 4), '中')
  assert.equal(text.sliceByBytes('中文', 5), '中')
  assert.equal(text.sliceByBytes('中文', 6), '中文')
  assert.equal(text.sliceByBytes('😀', 3), '')
  assert.equal(text.sliceByBytes('😀', 4), '😀')
  // 项目根归一:盘符大小写/尾斜杠/反斜杠 → 同一个 key
  assert.equal(text.canonicalRoot('F:\\p\\'), 'f:/p')
  assert.equal(text.canonicalRoot('f:/p'), 'f:/p')
  assert.equal(text.canonicalRoot('F:/p/'), 'f:/p')
  assert.equal(text.canonicalRoot(''), '')
  // stateName 消毒(路径语义硬拒绝 + 非法字符替换)
  assert.equal(text.safeStateName('需求A'), '需求A')
  assert.equal(text.safeStateName('a/../b'), '')
  assert.equal(text.safeStateName('a..b'), 'a..b')
  assert.equal(text.sanitizeStateName('a..b').ok, true)
  assert.equal(text.sanitizeStateName('a*b').reason, 'chars')
  assert.equal(text.withStateName('流程状态.md', '需求A'), '流程状态-需求A.md')
})

test('text.js:numOr 保留显式 0(拆分时唯一新增导出)', () => {
  assert.equal(text.numOr(8, 0), 0)
  assert.equal(text.numOr(8, '0'), 0)
  assert.equal(text.numOr(8, null, undefined, ''), 8)
  assert.equal(text.numOr(8, '  ', '3'), 3)
})

test('relay/coordinator.js:等待环/快照水合/回覆闭合同 utils.test 口径', () => {
  assert.deepEqual(coordinator.findWaitCycles({ be: 'fe', fe: 'be' }), [['be', 'fe']])
  assert.deepEqual(coordinator.findWaitCycles({ be: 'main' }), [])
  assert.deepEqual(coordinator.extractRelayMarksAll('a\n@relay:be 你好'), [{ to: 'be', msg: '你好' }])

  const c = new coordinator.RelayCoordinator(8, 600000)
  const sent = []
  const r = c.tryRelay('be', 'qa', '问题', 'proj', (to, msg, kind) => { sent.push({ to, msg, kind }); return true })
  assert.equal(r.status, 'done')
  assert.equal(r.limitToken.key, 'be\u0000qa\u0000proj')
  assert.deepEqual(c.waiting, { be: 'qa' })
  // 回覆:不新建等待边、不判 busy
  const reply = c.tryRelay('qa', 'be', '答复', 'proj', () => true, { reply: true })
  assert.equal(reply.status, 'done')
  assert.deepEqual(c.waiting, { be: 'qa' }, '回覆不应改写等待图')
  c.release('be')
  assert.deepEqual(c.waiting, {})
  // 快照/水合后旧 since 被补
  const c2 = new coordinator.RelayCoordinator()
  c2.hydrate({ waiting: { be: 'qa' }, waitMeta: { be: { to: 'qa', since: 0 } } })
  assert.ok(c2.waitMeta.be.since > 0)
  assert.equal(c2.waitMeta.be.legacy, true)
})

test('state/doc.js:小节读写/文档构建/需求门渲染不变', () => {
  const base = doc.defaultHeader({})
  assert.equal(doc.readSection(base, '当前进度').includes('- 已完成:(无)'), true)
  const replaced = doc.replaceSection(base, '当前进度', '- 新进度')
  assert.equal(doc.readSection(replaced, '当前进度'), '- 新进度')
  assert.equal(doc.sectionRange(replaced.split('\n'), '不存在'), null)

  assert.equal(doc.normalizePhase('BE').phase, 'be')
  assert.equal(doc.phaseOf('<!-- dsh-dev-workflow:phase {"phase":"qa","at":"x"} -->').phase, 'qa')
  assert.equal(doc.phaseNextSuggestion('be'), 'qa')

  const decision = doc.requirementDecision({ mode: 'enforce', approval: null })
  assert.equal(decision.state, 'unregistered')
  assert.equal(decision.locked, true)
  assert.equal(doc.requirementDecision({ mode: 'off' }).state, 'disabled')
  assert.equal(doc.requirementGatedRole({ id: 'be' }, 'pm'), true)
  assert.equal(doc.requirementGatedRole({ id: 'pm' }, 'pm'), false)
  assert.equal(doc.gateDecision({ fileExists: true, fileText: 'none' }), 'off')
})

test('api/lint.js:分类/结构闸/verdict 不变', () => {
  assert.equal(lint.classifySpec('a.proto', 'syntax = "proto3";'), 'proto')
  assert.equal(lint.classifySpec('a.yaml', 'openapi: 3.1.0'), 'openapi')
  assert.equal(lint.classifySpec('a.yaml', 'asyncapi: 3.0.0'), 'asyncapi')
  assert.equal(lint.classifySpec('a.yaml', 'foo: bar'), 'generic')
  assert.equal(lint.validateYamlStructure('a.yaml', 'a: 1\na: 2\n').some((f) => f.rule === 'spec-parse'), true)
  const r = lint.lintApiFiles([{ rel: 'a.yaml', text: 'openapi: 3.1.0\ninfo: {}\n' }])
  assert.ok(r.verdict === 'fail' || r.verdict === 'pass_with_warnings')
  assert.equal(lint.lintApiFiles([]).verdict, 'no_specs')
  assert.equal(lint.specDigest([]), '')
})
