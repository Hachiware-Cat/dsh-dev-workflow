/**
 * dsh-dev-workflow — API 契约 lint 子系统的单元测试(node:test,零第三方依赖)。
 *
 * 覆盖修复清单里"契约 lint"那一半:no_specs 优先级、80 文件上限进 coverage/verdict
 * 与确定性、AsyncAPI 判定、info.title/version 必填、模板归属单报、generic 口径。
 *
 * 跑法:`node --test test/utils.test.mjs test/lint.test.mjs`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  classifySpec,
  lintOpenApi,
  lintAsyncApi,
  lintApiFiles,
  summarizeLint,
  templateDumpFindings,
  discoverApiSpecs,
  apiSkipCoverage,
  apiSkipNote,
  apiSkipCountText,
  apiCoverageText,
  specDigest,
  sha256Hex,
} from '../lib/utils.js'
import { createApiTool } from '../lib/api-tool.js'
import {
  API_SCAN_MAX_FILES,
  API_SCAN_MAX_BYTES,
  API_SKILL_DIR,
  API_SCAN_DIRS,
  API_FINDINGS_INLINE_MAX,
} from '../lib/constants.js'

// ── 测试夹具 ────────────────────────────────────────────────────────────────

/** 一份"该过的"最小 OpenAPI 3.1:满足规则面,verdict=pass。 */
function openapiOk(title = 'Demo') {
  return [
    'openapi: 3.1.0',
    'info:',
    `  title: ${title}`,
    '  version: 1.0.0',
    'servers:',
    '  - url: https://api.example.com/v1',
    'security:',
    '  - bearerAuth: []',
    'paths:',
    '  /users:',
    '    get:',
    '      operationId: listUsers',
    '      responses:',
    "        '200':",
    '          description: ok',
    "        '404':",
    '          description: not found',
    'components:',
    '  securitySchemes:',
    '    bearerAuth:',
    '      type: http',
    '      scheme: bearer',
    '',
  ].join('\n')
}

/** 一份只有 AsyncAPI 根键的消息契约。 */
function asyncapiOk() {
  return [
    'asyncapi: 3.0.0',
    'info:',
    '  title: Order Events',
    '  version: 1.0.0',
    'channels:',
    '  orderCreated:',
    '    address: orders.created',
    '',
  ].join('\n')
}

function tmpRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wf-lint-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeSpecs(root, n, prefix = 'spec') {
  const rels = []
  for (let i = 0; i < n; i += 1) {
    const rel = `${prefix}-${String(i).padStart(3, '0')}.yaml`
    fs.writeFileSync(path.join(root, rel), openapiOk(`S${i}`))
    rels.push(rel)
  }
  return rels
}

// ── classifySpec / looksLikeContract 一致性 ────────────────────────────────

test('classifySpec:认 asyncapi(P2-12),非契约 yaml/json 落 generic', () => {
  assert.equal(classifySpec('a.yaml', asyncapiOk()), 'asyncapi')
  assert.equal(classifySpec('a.json', '{"asyncapi":"3.0.0"}'), 'asyncapi')
  assert.equal(classifySpec('a.yaml', openapiOk()), 'openapi')
  assert.equal(classifySpec('a.json', '{"openapi":"3.1.0"}'), 'openapi')
  assert.equal(classifySpec('a.yaml', 'kind: ConfigMap\nhost: localhost\n'), 'generic')
  assert.equal(classifySpec('a.json', '{"name":"x"}'), 'generic')
  assert.equal(classifySpec('a.graphql', 'type Query { a: String }'), 'graphql')
  assert.equal(classifySpec('a.proto', 'syntax = "proto3";'), 'proto')
})

// ── info.title / version 必填(与文案一致) ──────────────────────────────────

test('lintOpenApi:info 缺 version 判 ERROR(P2-13)', () => {
  const f = lintOpenApi('a.yaml', 'openapi: 3.1.0\ninfo:\n  title: T\npaths: {}\n')
  assert.ok(f.some((x) => x.rule === 'openapi-info-version' && x.level === 'error'))
  assert.ok(!f.some((x) => x.rule === 'openapi-info-title'), 'title 在,不该报缺 title')
})

test('lintOpenApi:info 缺 title 判 ERROR', () => {
  const f = lintOpenApi('a.yaml', 'openapi: 3.1.0\ninfo:\n  version: 1.0.0\npaths: {}\n')
  assert.ok(f.some((x) => x.rule === 'openapi-info-title' && x.level === 'error'))
  assert.ok(!f.some((x) => x.rule === 'openapi-info-version'))
})

test('lintOpenApi:整个 info 缺失只报一条,不重复报子字段', () => {
  const f = lintOpenApi('a.yaml', 'openapi: 3.1.0\npaths: {}\n')
  const info = f.filter((x) => x.rule.startsWith('openapi-info'))
  assert.equal(info.length, 1)
  assert.equal(info[0].rule, 'openapi-info')
})

test('lintOpenApi:JSON / flow 写法的 title、version 都能识别', () => {
  const json = '{"openapi":"3.1.0","info":{"title":"T","version":"1.0.0"},"paths":{}}'
  const f = lintOpenApi('a.json', json)
  assert.ok(!f.some((x) => x.rule.startsWith('openapi-info')))
  const flow = 'openapi: 3.1.0\ninfo: { title: T, version: 1.0.0 }\npaths: {}\n'
  const f2 = lintOpenApi('a.yaml', flow)
  assert.ok(!f2.some((x) => x.rule.startsWith('openapi-info')))
})

// ── AsyncAPI ────────────────────────────────────────────────────────────────

test('lintAsyncApi:合法最小契约 0 ERROR;缺 info.version 判 ERROR', () => {
  const ok = lintAsyncApi('a.yaml', asyncapiOk())
  assert.equal(ok.filter((x) => x.level === 'error').length, 0)
  assert.equal(ok.filter((x) => x.rule === 'asyncapi-channels').length, 0)

  const noVer = lintAsyncApi('a.yaml', 'asyncapi: 3.0.0\ninfo:\n  title: T\nchannels: {}\n')
  assert.ok(noVer.some((x) => x.rule === 'asyncapi-info-version' && x.level === 'error'))

  const noChannels = lintAsyncApi('a.yaml', 'asyncapi: 3.0.0\ninfo:\n  title: T\n  version: 1\n')
  assert.ok(noChannels.some((x) => x.rule === 'asyncapi-channels'))
})

// ── summarizeLint 阈值 ─────────────────────────────────────────────────────

test('summarizeLint:ERROR>0→fail;WARN>5→pass_with_warnings;否则 pass', () => {
  assert.equal(summarizeLint([]).verdict, 'pass')
  assert.equal(summarizeLint([{ level: 'warn' }, { level: 'warn' }, { level: 'warn' }, { level: 'warn' }, { level: 'warn' }]).verdict, 'pass')
  assert.equal(summarizeLint(Array.from({ length: 6 }, () => ({ level: 'warn' }))).verdict, 'pass_with_warnings')
  assert.equal(summarizeLint([{ level: 'warn' }, { level: 'error' }]).verdict, 'fail')
})

// ── lintApiFiles:no_specs 优先级与 generic 口径 ─────────────────────────────

test('lintApiFiles:只有 generic 文件 → no_specs,且 findings 为空(P2-10)', () => {
  const res = lintApiFiles([
    { rel: 'k8s.yaml', text: 'apiVersion: v1\nkind: ConfigMap\nhost: localhost\n' },
    { rel: 'a.json', text: '{"name":"x"}' },
  ])
  assert.equal(res.verdict, 'no_specs')
  assert.equal(res.files.length, 0)
  assert.equal(res.findings.length, 0, 'generic 不得污染 findings/verdict')
})

test('lintApiFiles:有 ERROR 时绝不被 no_specs 吞掉', () => {
  // asyncapi 契约缺 info → ERROR;此时 files.length>0,verdict 必须是 fail
  const res = lintApiFiles([{ rel: 'events.yaml', text: 'asyncapi: 3.0.0\nchannels: {}\n' }])
  assert.ok(res.files.length > 0)
  assert.equal(res.verdict, 'fail')
  assert.ok(res.errors > 0)
})

test('lintApiFiles:只有 AsyncAPI 契约不再是 no_specs(P2-12)', () => {
  const res = lintApiFiles([{ rel: 'events.yaml', text: asyncapiOk() }])
  assert.notEqual(res.verdict, 'no_specs')
  assert.equal(res.files.length, 1)
  assert.equal(res.kinds.asyncapi, 1)
})

test('lintApiFiles:valid spec + 非契约 yaml → verdict 不受 generic 影响', () => {
  const withGeneric = lintApiFiles([
    { rel: 'openapi.yaml', text: openapiOk() },
    { rel: 'k8s.yaml', text: 'apiVersion: v1\nkind: ConfigMap\nhost: localhost\n' },
  ])
  assert.equal(withGeneric.errors, 0)
  assert.equal(withGeneric.verdict, 'pass', 'generic 里的 localhost WARN 不得把项目判成告警')
  assert.equal(withGeneric.files.length, 1)
  assert.equal(withGeneric.kinds.generic, undefined)
})

test('lintApiFiles:纯非契约输入 + 空列表都给 no_specs(空集不算通过)', () => {
  assert.equal(lintApiFiles([]).verdict, 'no_specs')
  assert.equal(lintApiFiles([{ rel: 'x.txt', text: 'hello' }]).verdict, 'no_specs')
})

// ── 模板归属:同一参考件只报一条 ───────────────────────────────────────────

test('templateDumpFindings:模板搬运只报一条(不再双报 vendor-template*)', () => {
  const template = fs.readFileSync(path.join(API_SKILL_DIR, 'references', 'openapi-spec.yaml'), 'utf8')
  // 逐行口径必然命中(正文就是模板原文,只是尾部多一行)
  const findings = templateDumpFindings('docs/api/openapi.yaml', `${template}\n# 只改了一行注释\n`)
  const vendor = findings.filter((f) => f.rule.startsWith('vendor-template'))
  assert.equal(vendor.length, 1, `同一参考件应只报一条,实际:${vendor.map((f) => f.rule).join(',')}`)
  assert.equal(vendor[0].rule, 'vendor-template')
})

test('templateDumpFindings:按项目真实端点改写后不再判模板搬运', () => {
  const text = [
    'openapi: 3.1.0',
    'info:',
    '  title: 订单服务',
    '  version: 2.0.0',
    'paths:',
    '  /orders:',
    '    post:',
    '      operationId: createOrder',
    '',
  ].join('\n')
  const findings = templateDumpFindings('docs/api/orders.yaml', text)
  assert.equal(findings.filter((f) => f.rule.startsWith('vendor-template')).length, 0)
})

// ── discoverApiSpecs:generic 口径 / 80 上限 / 确定性 ────────────────────────

test('discoverApiSpecs:generic yaml/json 不计候选、不占上限(P2-7)', (t) => {
  const root = tmpRoot(t)
  writeSpecs(root, 3)
  fs.writeFileSync(path.join(root, 'k8s.yaml'), 'apiVersion: v1\nkind: ConfigMap\nhost: localhost\n')
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"demo"}')
  fs.writeFileSync(path.join(root, 'schema.graphql'), 'type Query { users: [User] }\n')

  const found = discoverApiSpecs(root, [])
  assert.equal(found.length, 4, '3 份 OpenAPI + 1 份 GraphQL')
  assert.equal(found.genericDropped, 2)
  assert.equal(found.scanTruncated, false)
  assert.equal(found.capDropped, 0)
  assert.equal(found.candidateTotal, 4)
  assert.ok(found.every((f) => f.kind !== 'generic'))
})

test('discoverApiSpecs:恰好 80 个契约候选不算截断(修 P2-7 的误报)', (t) => {
  const root = tmpRoot(t)
  writeSpecs(root, API_SCAN_MAX_FILES)
  fs.writeFileSync(path.join(root, 'k8s.yaml'), 'kind: ConfigMap\nhost: localhost\n')
  const found = discoverApiSpecs(root, [])
  assert.equal(found.length, API_SCAN_MAX_FILES)
  assert.equal(found.scanTruncated, false)
  assert.equal(found.capDropped, 0)
  const cov = apiSkipCoverage(found.skipped, found.length, found.skippedTotal, {
    capDropped: found.capDropped, scanTruncated: found.scanTruncated,
  })
  assert.equal(cov.scanLimited, false)
})

test('discoverApiSpecs:超过 80 个 → 排序后确定性截断,并进 coverage(P2-11)', (t) => {
  const root = tmpRoot(t)
  writeSpecs(root, 85)
  const d1 = discoverApiSpecs(root, [])
  const d2 = discoverApiSpecs(root, [])
  assert.equal(d1.length, API_SCAN_MAX_FILES)
  assert.equal(d1.capDropped, 5)
  assert.equal(d1.candidateTotal, 85)
  assert.equal(d1.scanTruncated, true)
  // 候选按路径排序:两次调用顺序完全一致,specDigest 才稳定
  assert.deepEqual(d1.map((f) => f.rel), d2.map((f) => f.rel))
  assert.deepEqual(d1.map((f) => f.rel), d1.map((f) => f.rel).slice().sort())
  assert.equal(specDigest(d1.map((f) => ({ rel: f.rel, sha256: sha256Hex(f.text) }))),
    specDigest(d2.map((f) => ({ rel: f.rel, sha256: sha256Hex(f.text) }))))

  const cov = apiSkipCoverage(d1.skipped, d1.length, d1.skippedTotal, {
    capDropped: d1.capDropped, scanTruncated: d1.scanTruncated,
  })
  assert.equal(cov.covered, API_SCAN_MAX_FILES)
  assert.equal(cov.capDropped, 5)
  assert.equal(cov.total, 85)
  assert.equal(cov.exactTotal, true)
  assert.equal(cov.scanLimited, true)
  assert.equal(apiCoverageText(cov, true), `${API_SCAN_MAX_FILES}/85`)
  assert.ok(apiSkipNote(cov).includes('扫描上限触发'), 'cap 必须在回执说明面出现')
  assert.equal(apiSkipCountText(cov), '5')
})

test('discoverApiSpecs:显式 paths 的候选优先,不被默认候选挤出窗口', (t) => {
  const root = tmpRoot(t)
  const rels = writeSpecs(root, 85)
  assert.equal(discoverApiSpecs(root, []).some((f) => f.rel === rels[84]), false)
  const withPaths = discoverApiSpecs(root, [rels[84]])
  assert.equal(withPaths.length, API_SCAN_MAX_FILES)
  assert.ok(withPaths.some((f) => f.rel === rels[84]))
  assert.equal(withPaths.capDropped, 5)
})

test('discoverApiSpecs:超大文件进 skipped(oversize),coverage 降级口径可见', (t) => {
  const root = tmpRoot(t)
  fs.writeFileSync(path.join(root, 'huge.yaml'), `openapi: 3.1.0\n# ${'x'.repeat(API_SCAN_MAX_BYTES + 16)}\n`)
  writeSpecs(root, 1)
  const found = discoverApiSpecs(root, [])
  assert.equal(found.length, 1)
  assert.ok(found.skipped.some((s) => s.reason === 'oversize'))
  const cov = apiSkipCoverage(found.skipped, found.length, found.skippedTotal, {
    capDropped: found.capDropped, scanTruncated: found.scanTruncated,
  })
  assert.equal(cov.skipped, 1)
  assert.equal(cov.files, 1)
  assert.equal(cov.total, 2)
  assert.equal(cov.exactTotal, true)
  assert.ok(apiSkipNote(cov).includes('oversize'))
})

test('discoverApiSpecs:超深度子树被跳过并标 depth(P2-11 的留痕面)', (t) => {
  const root = tmpRoot(t)
  const deep = path.join(root, 'docs', 'a', 'b', 'c')
  fs.mkdirSync(deep, { recursive: true })
  fs.writeFileSync(path.join(deep, 'x.yaml'), openapiOk('deep'))
  const found = discoverApiSpecs(root, [])
  assert.equal(found.length, 0)
  assert.ok(found.skipped.some((s) => s.reason === 'depth'))
  const cov = apiSkipCoverage(found.skipped, found.length, found.skippedTotal)
  assert.ok(cov.regions >= 1)
  assert.equal(cov.exactTotal, false)
})

test('discoverApiSpecs:只扫到 AsyncAPI 时不再 no_specs(P2-12)', (t) => {
  const root = tmpRoot(t)
  fs.writeFileSync(path.join(root, 'events.yaml'), asyncapiOk())
  const found = discoverApiSpecs(root, [])
  assert.equal(found.length, 1)
  assert.equal(found[0].kind, 'asyncapi')
  const res = lintApiFiles(found.map((f) => ({ rel: f.rel, text: f.text })))
  assert.notEqual(res.verdict, 'no_specs')
  assert.equal(res.files.length, 1)
})

test('discoverApiSpecs:只有非契约 yaml → 空集 + genericDropped,不降级也不误报', (t) => {
  const root = tmpRoot(t)
  fs.writeFileSync(path.join(root, 'a.yaml'), 'kind: Deployment\nhost: localhost\n')
  fs.writeFileSync(path.join(root, 'b.yml'), 'foo: bar\n')
  const found = discoverApiSpecs(root, [])
  assert.equal(found.length, 0)
  assert.equal(found.genericDropped, 2)
  assert.equal(found.scanTruncated, false)
  const cov = apiSkipCoverage(found.skipped, found.length, found.skippedTotal, {
    capDropped: found.capDropped, scanTruncated: found.scanTruncated,
  })
  assert.equal(cov.skipped, 0)
  assert.equal(cov.scanLimited, false)
  assert.equal(apiSkipNote(cov), '')
  assert.equal(lintApiFiles([]).verdict, 'no_specs')
})

test('discoverApiSpecs:压缩成一行的 JSON 契约也认(与 classifySpec 口径一致)', (t) => {
  const root = tmpRoot(t)
  fs.writeFileSync(path.join(root, 'openapi.min.json'),
    JSON.stringify({ openapi: '3.1.0', info: { title: 'T', version: '1.0.0' }, paths: {} }))
  const found = discoverApiSpecs(root, [])
  assert.equal(found.length, 1)
  assert.equal(found[0].kind, 'openapi')
})

// ── specDigest 稳定性 ──────────────────────────────────────────────────────

test('specDigest:与文件顺序无关,内容变化才变', () => {
  const a = { rel: 'a.yaml', sha256: sha256Hex('a') }
  const b = { rel: 'b.yaml', sha256: sha256Hex('b') }
  assert.equal(specDigest([a, b]), specDigest([b, a]))
  assert.notEqual(specDigest([a, b]), specDigest([a, { rel: 'b.yaml', sha256: sha256Hex('c') }]))
  assert.equal(specDigest([]), '')
})

// ── 扫描目录常量口径不变(回归护栏) ────────────────────────────────────────

// ── api_contract 工具接线(假 rt) ───────────────────────────────────────────

/** 只实现 api-tool 真正用到的 rt 面;用于验证 lint/status 的判定与回执口径。 */
function fakeApiRt(root, overrides) {
  const slot = { apiLint: null, stats: {}, ledger: [] }
  const rt = {
    name: 'dsh-dev-workflow',
    version: '0.0.0-test',
    versionState: () => ({ mismatch: false, unverifiable: false }),
    gate: { resolveRoot: () => root, gateStateOf: () => 'file' },
    resolveProfile: (r, want) => (want && want !== 'standard'
      ? { profile: { id: 'standard' }, unknown: String(want), ids: ['standard', 'platform6'] }
      : { profile: { id: 'standard' }, unknown: '', ids: ['standard'] }),
    skills: {
      readApiSkill: () => ({ file: 'x' }),
      // active 是激活门(项目是否激活);apiVisible 另叠了 enableApi/apiSkill 开关。
      visibilityForCwd: () => ({ apiVisible: true, active: true }),
      apiSkillView: () => ({ text: 'api skill visible' }),
      modes: { api: { mode: 'on' } },
    },
    store: { slotOf: () => slot, save: () => true },
    save: () => true,
    bumpStat: () => {},
  }
  return { rt: Object.assign(rt, overrides || {}), slot }
}

test('api_contract:paths 只收项目根内相对路径;越界 ../ 与绝对路径都拒绝且不读', async (t) => {
  const root = tmpRoot(t)
  // 项目外放一份**能过 lint 的**契约:一旦被读进来,verdict 就不可能是 no_specs
  const outside = path.join(path.dirname(root), `dsh-wf-secret-${path.basename(root)}.yaml`)
  fs.writeFileSync(outside, openapiOk('LEAK-FROM-OUTSIDE'))
  t.after(() => fs.rmSync(outside, { force: true }))
  const { rt } = fakeApiRt(root)
  const api = createApiTool({ rt })
  const v = await api.tool.execute({
    action: 'lint',
    paths: [`../${path.basename(outside)}`, outside],
  })
  assert.equal(v.pathsRejected, 2, '越界 ../ 与绝对路径各计一次拒绝')
  assert.deepEqual(v.pathsGiven, [], '被拒的 paths 不得再交给 discoverApiSpecs')
  assert.equal(v.scanned, 0, '项目外文件绝不能被读进来')
  assert.equal(v.verdict, 'no_specs')
  assert.equal(v.findingsTotal, 0)
  assert.ok(v.rejectedPaths.some((r) => r.reason === 'outside-root'), JSON.stringify(v.rejectedPaths))
  assert.ok(v.rejectedPaths.some((r) => r.reason === 'absolute'), JSON.stringify(v.rejectedPaths))
  const rendered = api.renderApi(v)[0].text
  assert.ok(rendered.includes('paths 被拒绝'), '拒绝必须渲染出来(只写 payload 等于没写)')

  // 合法相对路径照常生效(收窄闸不能把正常用法一起拦掉)
  fs.writeFileSync(path.join(root, 'ok.yaml'), openapiOk('OK'))
  const good = await api.tool.execute({ action: 'lint', paths: ['ok.yaml'] })
  assert.equal(good.pathsRejected, 0)
  assert.deepEqual(good.pathsGiven, ['ok.yaml'])
  assert.equal(good.scanned, 1)
  assert.equal(good.verdict, 'pass')
})

test('api_contract status:apiSkillView 收到 rootActive,未激活时不再自相矛盾', async (t) => {
  const root = tmpRoot(t)
  const seen = []
  const state = { active: false, apiVisible: false }
  const { rt } = fakeApiRt(root, {
    skills: {
      readApiSkill: () => ({ file: 'x' }),
      visibilityForCwd: () => ({ apiVisible: state.apiVisible, active: state.active }),
      apiSkillView: (active) => {
        seen.push(active)
        return { text: active === false
          ? 'skill api-architect=已注册但隐藏(项目未激活;apiSkill=active)'
          : 'skill api-architect=已注册(active)' }
      },
      modes: { api: { mode: 'active' } },
    },
  })
  const api = createApiTool({ rt })
  const inactive = await api.tool.execute({ action: 'status' })
  assert.deepEqual(seen, [false], '必须把 rootActive=false 传下去')
  assert.equal(inactive.skillVisible, false)
  assert.match(inactive.apiSkill, /已注册但隐藏/, '不能再报「已注册(active)」')

  state.active = true
  state.apiVisible = true
  const active = await api.tool.execute({ action: 'status' })
  assert.deepEqual(seen, [false, true])
  assert.match(active.apiSkill, /已注册\(active\)/)
})

test('api_contract lint:启发式漏掉的坏 YAML 由真解析判 ERROR(spec-parse 带行号)', async (t) => {
  const root = tmpRoot(t)
  // ① flow map 里的重复键:启发式只在缩进块同层查重 → 它放过;yaml.parse(uniqueKeys:true) 必须拒
  fs.writeFileSync(path.join(root, 'dup-in-flow.yaml'),
    'openapi: 3.1.0\ninfo: {title: T, version: 1.0.0, title: X}\npaths: {}\n')
  // ② Tab 缩进:启发式本来就报 —— 验证原 findings 保留,且不被真解析重复报
  fs.writeFileSync(path.join(root, 'tab.yaml'), 'openapi: 3.1.0\n\tinfo: x\n')
  const { rt } = fakeApiRt(root)
  const api = createApiTool({ rt })
  const v = await api.tool.execute({ action: 'lint' })

  assert.equal(v.verdict, 'fail', '真解析失败必须进 verdict')
  const parseFindings = v.findings.filter((f) => f.rule === 'spec-parse')
  const flow = parseFindings.filter((f) => f.file === 'dup-in-flow.yaml')
  assert.equal(flow.length, 1, `flow 重复键应只报一条真解析错误,实际 ${JSON.stringify(parseFindings)}`)
  assert.equal(flow[0].level, 'error')
  assert.equal(flow[0].line, 2, 'YAMLParseError 的 linePos 必须落到 finding.line')
  assert.ok(flow[0].message.includes('第 2 行'), flow[0].message)

  const tab = parseFindings.filter((f) => f.file === 'tab.yaml')
  assert.equal(tab.length, 1, 'Tab 缩进保留原启发式 finding,不重复报')
  assert.ok(tab[0].message.includes('Tab'), tab[0].message)

  // 计数/verdict 跟着合并后的 findings 走,不能只往数组里塞一条
  assert.equal(v.errors, 2, `ERROR 计数要含真解析那条,实际 ${v.errors}`)
  assert.ok(v.parseFailed.includes('dup-in-flow.yaml'))
  assert.ok(v.parseFailed.includes('tab.yaml'))
})

test('api_contract action=lint:80 上限 degraded 口径进 verdict/回执(P2-7/P2-11)', async (t) => {
  const root = tmpRoot(t)
  writeSpecs(root, 85)
  fs.writeFileSync(path.join(root, 'k8s.yaml'), 'kind: ConfigMap\nhost: localhost\n')
  const { rt, slot } = fakeApiRt(root)
  const api = createApiTool({ rt })
  const v = await api.tool.execute({ action: 'lint' })

  assert.equal(v.verdict, 'pass_with_skips', '本来 pass + 候选被上限挤掉 → 必须降级')
  assert.equal(v.scanTruncated, true)
  assert.equal(v.scanCapDropped, 5)
  assert.equal(v.candidates, 85)
  assert.ok(String(v.scanNote).includes('扫描上限'))
  assert.ok(String(v.scanSkippedNote).includes('扫描上限触发'))
  assert.equal(v.scanGenericDropped, 1)
  assert.ok(String(v.scanGenericNote).includes('不是契约'))
  assert.equal(slot.apiLint.verdict, 'pass_with_skips')
  assert.equal(slot.apiLint.coverage.capDropped, 5)
  assert.equal(slot.apiLint.coverage.scanLimited, true)

  // 渲染面必须让模型看得见(只写 payload 等于没写)
  const rendered = api.renderApi(v)[0].text
  assert.ok(rendered.includes('扫描上限'))
  assert.ok(rendered.includes('pass_with_skips'))
})

test('api_contract action=status:截断时不许把"没扫到"说成"没 spec"', async (t) => {
  const root = tmpRoot(t)
  // 85 个非契约 yaml + 0 个契约:候选全部是 generic → found 为空,但 generic 说明要出现
  for (let i = 0; i < 3; i += 1) fs.writeFileSync(path.join(root, `g${i}.yaml`), `kind: ConfigMap\nhost: localhost\n`)
  const { rt } = fakeApiRt(root)
  const api = createApiTool({ rt })
  const v = await api.tool.execute({ action: 'status' })
  assert.equal(v.status, 'ok')
  assert.equal(v.specs.length, 0)
  assert.ok(String(v.note).includes('没有契约头'))
  assert.equal(v.specDigest, '')
  assert.equal(v.specDrift, null)
})

test('api_contract:未知 profile 回落要可纠错(P2-7)', async (t) => {
  const root = tmpRoot(t)
  const { rt } = fakeApiRt(root)
  const api = createApiTool({ rt })
  const v = await api.tool.execute({ action: 'guide', profile: 'platform6x' })
  assert.equal(v.profileId, 'standard')
  assert.equal(v.unknownProfile, 'platform6x')
  assert.equal(v.profileFallback.requested, 'platform6x')
  const rendered = api.renderApi(v)[0].text
  assert.ok(rendered.includes('未知档案'))
  assert.ok(rendered.includes('platform6x'))
})

test('api_contract:guide/template/checklist 基本自证字段不丢', async (t) => {
  const root = tmpRoot(t)
  const { rt } = fakeApiRt(root)
  const api = createApiTool({ rt })
  const guide = await api.tool.execute({ action: 'guide' })
  assert.equal(guide.status, 'ok')
  assert.ok(String(guide.text).includes('API 契约'))
  const tpl = await api.tool.execute({ action: 'template', kind: 'openapi' })
  assert.equal(tpl.status, 'ok')
  assert.ok(String(tpl.documentText).includes('openapi'))
  const bad = await api.tool.execute({ action: 'template', kind: 'nope' })
  assert.equal(bad.status, 'invalid_kind')
  const checklist = await api.tool.execute({ action: 'checklist' })
  assert.ok(String(checklist.text).includes('质量清单'))
  const invalid = await api.tool.execute({ action: 'nope' })
  assert.equal(invalid.status, 'invalid_action')
})

test('WP-17: guide/checklist 默认 brief(只回目录/关键段);brief=false 才回全文', async (t) => {
  const root = tmpRoot(t)
  const { rt } = fakeApiRt(root)
  const api = createApiTool({ rt })
  const guideBrief = await api.tool.execute({ action: 'guide' })
  const guideFull = await api.tool.execute({ action: 'guide', brief: false })
  assert.equal(guideBrief.brief, true)
  assert.equal(guideFull.brief, false)
  assert.ok(guideBrief.text.length < guideFull.text.length, '默认必须比全文短')
  assert.ok(guideBrief.text.includes('API 契约'), '目录标题不能丢')
  assert.ok(guideBrief.text.includes('brief=false'), '必须告诉模型怎么拿全文')
  assert.ok(guideFull.text.includes('范式') && guideFull.text.includes('接下来'))

  const checklistBrief = await api.tool.execute({ action: 'checklist' })
  const checklistFull = await api.tool.execute({ action: 'checklist', brief: false })
  assert.equal(checklistBrief.brief, true)
  assert.equal(checklistFull.brief, false)
  assert.ok(checklistBrief.text.length < checklistFull.text.length)
  assert.ok(checklistBrief.text.includes('质量清单'))
  assert.ok(checklistFull.text.includes('判据'))
  // 默认 brief 不能改变 lint 判定/字段
  const lint = await api.tool.execute({ action: 'lint' })
  assert.equal(lint.verdict, 'no_specs')
  assert.equal(lint.brief, undefined)
})

test('api_contract lint:S9 findings 默认内联 40 条(单一常量来源)+ full=true 看全', async (t) => {
  const root = tmpRoot(t)
  // 每份都缺 info.version 且缺 servers/security → 每份产出多条 findings
  for (let i = 0; i < 45; i += 1) {
    fs.writeFileSync(path.join(root, `bad-${String(i).padStart(2, '0')}.yaml`), 'openapi: 3.1.0\ninfo:\n  title: T\npaths: {}\n')
  }
  const { rt } = fakeApiRt(root)
  const api = createApiTool({ rt })
  assert.equal(API_FINDINGS_INLINE_MAX, 40, '内联上限的唯一来源是 constants')

  const v = await api.tool.execute({ action: 'lint' })
  assert.ok(v.findingsTotal > API_FINDINGS_INLINE_MAX, `夹具应产出 >40 条 findings,实际 ${v.findingsTotal}`)
  assert.equal(v.findings.length, API_FINDINGS_INLINE_MAX, `默认只内联前 ${API_FINDINGS_INLINE_MAX} 条`)
  assert.equal(v.findingsInline, API_FINDINGS_INLINE_MAX)
  assert.equal(v.findingsInlineLimit, API_FINDINGS_INLINE_MAX)
  assert.equal(v.findingsFull, false)
  assert.equal(v.errors, 45)
  const rendered = api.renderApi(v)[0].text
  assert.ok(rendered.includes(`内联 ${API_FINDINGS_INLINE_MAX}/${v.findingsTotal}`))
  assert.ok(rendered.includes(`另有 ${v.findingsTotal - API_FINDINGS_INLINE_MAX} 条(full=true 查看全量`), '渲染面必须告诉模型怎么拿全')

  const all = await api.tool.execute({ action: 'lint', full: true })
  assert.equal(all.findings.length, all.findingsTotal, 'full=true 回全量')
  assert.equal(all.findingsFull, true)
  assert.ok(!api.renderApi(all)[0].text.includes('另有 '), '无截断时不应出现 full 提示')
})

test('扫描目录常量包含默认候选根与常见 spec 目录', () => {
  for (const d of ['.', 'api', 'docs/api', 'specs']) assert.ok(API_SCAN_DIRS.includes(d))
})

test('E-06: lint 首行带 verdict(通过/不通过可区分),status 与结论分离', async (t) => {
  const root = tmpRoot(t)
  const { rt } = fakeApiRt(root)
  const api = createApiTool({ rt })
  const none = await api.tool.execute({ action: 'lint' })
  assert.equal(none.status, 'ok', '调用本身成功')
  assert.equal(none.ok, false, 'no_specs 不算通过')
  assert.match(api.renderApi(none)[0].text, /verdict=no_specs\(\*\*不通过\*\*\)/)

  fs.writeFileSync(path.join(root, 'ok.yaml'), openapiOk('OK'))
  const pass = await api.tool.execute({ action: 'lint' })
  assert.equal(pass.ok, true)
  assert.match(api.renderApi(pass)[0].text, /verdict=pass\(通过\)/)
})
