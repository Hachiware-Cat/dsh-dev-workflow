/**
 * `check-host-contract.mjs` 自身的行为回归(WP-06 / B-11 / P-01)。
 *
 * 覆盖:
 *   · 参数解析:`--app <path>` 与 `--app=<path>`;缺值/空值/吞旗标 → UsageError(CLI exit 2);
 *   · 缺宿主:不带 --require → [SKIP] + exit 0(且写明“未检查 ≠ 通过”);--require → exit 2;
 *   · `--app` 指向不存在的路径 → exit 2,**不回落**默认安装路径;
 *   · 导出子路径:存在 / 不存在 / 导出目标文件缺失 / 包根入口缺失(含 group 子行递归);
 *   · 宿主预设缺失、形状检查源缺失在 --require 下的 exit 2 语义;
 *   · `import('yaml')` 失败的可操作提示。
 *
 * 不需要本机 DSH 安装:这里的宿主用临时目录里的**合成 asar 夹具**。
 * 真正需要本机 app.asar 的用例在 host-contract.test.mjs 里,并显式标注 skip 原因。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EXIT,
  UsageError,
  parseArgs,
  usageText,
  hostAsarCandidates,
  resolveHostAsar,
  packageSpecOf,
  collectPackageSpecs,
  resolveExportTarget,
  checkPackagePresence,
  inspectHistoricalSubpaths,
  explainYamlImportError,
  runCli,
} from '../scripts/check-host-contract.mjs'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(TEST_DIR, '..')
const REAL_PATCH = path.join(PLUGIN_ROOT, 'cordis.patch.yml')
const REAL_PKG = path.join(PLUGIN_ROOT, 'package.json')

const SUBAGENT_TYPES_REL = 'dsh/node_modules/@deepseek-ai/dsh-subagent/src/types.ts'
const AGENT_TEAM_REL = 'dsh/node_modules/@deepseek-ai/dsh-agent-team/src/index.ts'

function capture() {
  const lines = []
  const errors = []
  return {
    lines,
    errors,
    log: (line) => lines.push(String(line)),
    logError: (line) => errors.push(String(line)),
    output: () => [...lines, ...errors].join('\n'),
  }
}

function normalize(rel) {
  return String(rel).replace(/\\/g, '/').replace(/^\/+/, '')
}

function fakeReader(files) {
  const entries = new Map(Object.entries(files).map(([key, value]) => [normalize(key), value]))
  return {
    has: (rel) => entries.has(normalize(rel)),
    read: (rel) => entries.get(normalize(rel)),
  }
}

/* ── 合成 asar 夹具(与 scripts/asar-read.mjs 的读取格式一致) ───────────────── */

function writeMinimalAsar(file, entries) {
  const tree = { files: {} }
  const chunks = []
  let offset = 0
  for (const [rel, content] of Object.entries(entries)) {
    const parts = normalize(rel).split('/')
    let node = tree
    for (let index = 0; index < parts.length - 1; index += 1) {
      if (!node.files[parts[index]]) node.files[parts[index]] = { files: {} }
      node = node.files[parts[index]]
    }
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    node.files[parts[parts.length - 1]] = { offset, size: buffer.length }
    chunks.push(buffer)
    offset += buffer.length
  }
  const json = Buffer.from(JSON.stringify(tree), 'utf8')
  const payloadLength = 4 + json.length
  const payloadPadded = (payloadLength + 3) & ~3
  const headerSize = 4 + payloadPadded
  const head = Buffer.alloc(8)
  head.writeUInt32LE(4, 0)
  head.writeUInt32LE(headerSize, 4)
  const header = Buffer.alloc(headerSize)
  header.writeUInt32LE(payloadLength, 0)
  header.writeUInt32LE(json.length, 4)
  json.copy(header, 8)
  fs.writeFileSync(file, Buffer.concat([head, header, ...chunks]))
}

const FIXTURE_SUBAGENT_TYPES = [
  'export interface SubagentStartRequest {',
  '  readonly parent: Agent',
  '  readonly prompt: ContentBlock[]',
  '  readonly agentOptions?: AgentOptions',
  '}',
  '',
  'export interface ResolvedSubagentStartRequest {',
  '}',
  '',
  'export interface SubagentActivationSpec {',
  '}',
  '',
  'export interface SubagentActivation ',
  '{}',
  '',
].join('\n')

const FIXTURE_TEAM_SOURCE = [
  'export function createTask() {}',
  'export function updateTask() {}',
  'export function listTasks() {}',
  '',
].join('\n')

function fixturePatchYaml(subpath) {
  return [
    '- insert:',
    '    - id: preset-fixture',
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    '        id: fixture',
    '        name: 夹具预设',
    '        plugins:',
    '          - id: delegation',
    '            name: cordis:group',
    '            group: true',
    '            config:',
    '              - id: demo',
    `                name: '@deepseek-ai/dsh-demo/${subpath}'`,
    '',
  ].join('\n')
}

/**
 * 建一个临时“插件 + 合成宿主 asar”。
 * @param {{withPreset?:boolean, withShapeSources?:boolean, subpath?:string, exportSubpath?:boolean}} [options]
 */
function makeFixtureHost(options = {}) {
  const {
    withPreset = true,
    withShapeSources = true,
    subpath = 'tools',
    exportSubpath = true,
  } = options
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-checker-'))
  const patch = fixturePatchYaml(subpath)
  const exportsField = { '.': { default: './lib/index.js' } }
  if (exportSubpath) exportsField[`./${subpath}`] = { default: `./lib/${subpath}.js` }
  const entries = {
    'dsh/node_modules/@deepseek-ai/dsh/package.json': JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }),
    'dsh/node_modules/@deepseek-ai/dsh-demo/package.json': JSON.stringify({
      name: '@deepseek-ai/dsh-demo',
      version: '1.0.0',
      exports: exportsField,
    }),
    'dsh/node_modules/@deepseek-ai/dsh-demo/lib/index.js': 'export {}\n',
  }
  if (exportSubpath) entries[`dsh/node_modules/@deepseek-ai/dsh-demo/lib/${subpath}.js`] = 'export {}\n'
  if (withPreset) entries['dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml'] = patch
  if (withShapeSources) {
    entries[SUBAGENT_TYPES_REL] = FIXTURE_SUBAGENT_TYPES
    entries[AGENT_TEAM_REL] = FIXTURE_TEAM_SOURCE
  }
  const asarPath = path.join(dir, 'app.asar')
  writeMinimalAsar(asarPath, entries)
  const pluginDir = path.join(dir, 'plugin')
  fs.mkdirSync(pluginDir)
  fs.writeFileSync(path.join(pluginDir, 'cordis.patch.yml'), patch)
  fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'dsh-checker-fixture', version: '0.0.0' }))
  return {
    dir,
    asarPath,
    pluginPatchPath: path.join(pluginDir, 'cordis.patch.yml'),
    pluginPkgPath: path.join(pluginDir, 'package.json'),
  }
}

function fixtureRunArgs(fixture, extraArgv = []) {
  return {
    argv: extraArgv,
    options: {
      candidates: [fixture.asarPath],
      pluginPatchPath: fixture.pluginPatchPath,
      pluginPkgPath: fixture.pluginPkgPath,
    },
  }
}

/* ── 参数解析 ──────────────────────────────────────────────────────────────── */

test('parseArgs: 同时接受 --app <path> 与 --app=<path>', () => {
  assert.deepEqual(parseArgs(['--app', 'C:/host/app.asar']), { appPath: 'C:/host/app.asar', requireHost: false, help: false })
  assert.deepEqual(parseArgs(['--app=C:/host/app.asar']), { appPath: 'C:/host/app.asar', requireHost: false, help: false })
  assert.deepEqual(parseArgs(['--require', '--app', 'C:/host/app.asar']), { appPath: 'C:/host/app.asar', requireHost: true, help: false })
  assert.deepEqual(parseArgs(['--app=C:/host/app.asar', '--require']), { appPath: 'C:/host/app.asar', requireHost: true, help: false })
})

test('parseArgs: --app 缺值/空值/后面跟旗标都报 UsageError(不吞下一参数)', () => {
  for (const argv of [['--app'], ['--app='], ['--app', ''], ['--app', '   '], ['--app', '--require'], ['--app', '-h']]) {
    assert.throws(
      () => parseArgs(argv),
      (error) => error instanceof UsageError && /--app/.test(error.message),
      `argv=${JSON.stringify(argv)} 应报参数错误`,
    )
  }
})

test('parseArgs: 未知参数报 UsageError;--help 可用', () => {
  assert.throws(() => parseArgs(['--ap=x']), (error) => error instanceof UsageError && /未知参数/.test(error.message))
  assert.equal(parseArgs(['--help']).help, true)
  assert.match(usageText(), /--app <path>/)
})

/* ── 宿主选择 ──────────────────────────────────────────────────────────────── */

test('resolveHostAsar: 显式 --app 优先;缺省按候选;显式路径不存在时不回落', () => {
  const hits = [path.join(PLUGIN_ROOT, 'package.json'), path.join(PLUGIN_ROOT, 'README.md')]
  assert.equal(resolveHostAsar({ appPath: hits[0], candidates: [hits[1]] }).asar, hits[0])
  assert.equal(resolveHostAsar({ appPath: '', candidates: ['', hits[1]] }).asar, hits[1])
  const missing = resolveHostAsar({ appPath: path.join(PLUGIN_ROOT, 'definitely-missing.asar'), candidates: [hits[1]] })
  assert.equal(missing.asar, '')
  assert.equal(missing.source, '--app')
  assert.match(missing.reason, /不存在/)
})

test('hostAsarCandidates: DSH_APP_ASAR 与运行中宿主排在安装目录之前', () => {
  const candidates = hostAsarCandidates({
    DSH_APP_ASAR: 'C:/explicit.asar',
    DSH_INSTALL_DIR: 'D:/app/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh',
    LOCALAPPDATA: 'C:/Users/tester/AppData/Local',
  })
  assert.equal(candidates[0], 'C:/explicit.asar')
  assert.equal(candidates[1], 'D:/app/resources/app.asar')
  assert.match(candidates[2], /Programs[\\/]DeepSeek Harness[\\/]resources[\\/]app\.asar$/)
})

/* ── 缺宿主 / 参数错误的退出码(用进程内 runCli,不 spawn) ───────────────────── */

test('runCli: 缺宿主且不带 --require → [SKIP] + exit 0,并写明“未检查 ≠ 通过”', async () => {
  const io = capture()
  const code = await runCli([], { candidates: [], log: io.log, logError: io.logError })
  assert.equal(code, EXIT.OK)
  assert.match(io.output(), /\[SKIP\].*未找到宿主 app\.asar/)
  assert.match(io.output(), /未检查 ≠ 通过/)
  assert.doesNotMatch(io.output(), /结果: OK/)
})

test('runCli: 缺宿主且带 --require → exit 2,不再 [SKIP] + exit 0', async () => {
  const io = capture()
  const code = await runCli(['--require'], { candidates: [], log: io.log, logError: io.logError })
  assert.equal(code, EXIT.CANNOT_CHECK)
  assert.match(io.output(), /\[FAIL\] --require:未找到宿主 app\.asar/)
  assert.doesNotMatch(io.output(), /结果: OK/)
})

test('runCli: --app 指向不存在的路径 → exit 2,且不回落默认候选', async () => {
  const io = capture()
  const code = await runCli(['--app', path.join(PLUGIN_ROOT, 'definitely-missing.asar')], {
    candidates: [REAL_PKG],
    log: io.log,
    logError: io.logError,
  })
  assert.equal(code, EXIT.CANNOT_CHECK)
  assert.match(io.output(), /--app 指定的路径不存在/)
  assert.doesNotMatch(io.output(), /^宿主:/m)
})

test('runCli: --app 缺值 → 参数错误 exit 2,且打印用法', async () => {
  const io = capture()
  const code = await runCli(['--app'], { candidates: [], log: io.log, logError: io.logError })
  assert.equal(code, EXIT.CANNOT_CHECK)
  assert.match(io.output(), /参数错误: --app 缺少路径值/)
  assert.match(io.output(), /用法: node scripts\/check-host-contract\.mjs/)
})

/* ── 包与导出子路径(纯函数夹具;不需要真实宿主) ───────────────────────────── */

const DEMO_PKG_REL = 'dsh/node_modules/@deepseek-ai/dsh-demo/package.json'

function demoPackageReader(pkg, extraFiles = {}) {
  return fakeReader({
    [DEMO_PKG_REL]: JSON.stringify(pkg),
    'dsh/node_modules/@deepseek-ai/dsh-demo/lib/index.js': 'export {}\n',
    ...extraFiles,
  })
}

test('子路径检查:exports 导出且目标文件存在 → 通过', () => {
  const reader = demoPackageReader({
    exports: { '.': { default: './lib/index.js' }, './tools': { default: './lib/tools.js' } },
  }, { 'dsh/node_modules/@deepseek-ai/dsh-demo/lib/tools.js': 'export {}\n' })
  const result = checkPackagePresence(reader, ['@deepseek-ai/dsh-demo/tools'])
  assert.deepEqual(result.failures, [])
  assert.equal(result.packages, 1)
  assert.equal(result.subpaths, 1)
})

test('子路径检查:exports 没有该键 → 报“未被宿主导出”(list-agents 事故类)', () => {
  const reader = demoPackageReader({
    exports: { '.': { default: './lib/index.js' }, './src/*': './src/*' },
  }, {
    // 源文件在,但 exports 不导出 ./list-agents —— 不能拿文件存在当可用。
    'dsh/node_modules/@deepseek-ai/dsh-demo/src/list-agents.ts': 'export {}\n',
  })
  const result = checkPackagePresence(reader, ['@deepseek-ai/dsh-demo/list-agents'])
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0], /未被宿主导出/)
  assert.match(result.failures[0], /list-agents/)
})

test('子路径检查:exports 键存在但指向的文件不在 asar → 失败', () => {
  const reader = demoPackageReader({
    exports: { '.': { default: './lib/index.js' }, './tools': { default: './lib/gone.js' } },
  })
  const result = checkPackagePresence(reader, ['@deepseek-ai/dsh-demo/tools'])
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0], /导出目标不在宿主 asar 里/)
})

test('包检查:包根名引用时根入口缺失 → 失败;包不存在 → 失败', () => {
  const missingEntry = checkPackagePresence(
    fakeReader({ [DEMO_PKG_REL]: JSON.stringify({ exports: { '.': { default: './lib/index.js' } } }) }),
    ['@deepseek-ai/dsh-demo'],
  )
  assert.equal(missingEntry.failures.length, 1)
  assert.match(missingEntry.failures[0], /包入口不在宿主 asar 里/)

  const missingPackage = checkPackagePresence(fakeReader({}), ['@deepseek-ai/dsh-nope'])
  assert.equal(missingPackage.failures.length, 1)
  assert.match(missingPackage.failures[0], /在宿主 asar 里不存在/)
})

test('包检查:group 的 config 子行也会被递归检查(历史事故点在子行里)', () => {
  const specs = collectPackageSpecs([
    { id: 'grp', name: 'cordis:group', config: [{ id: 'demo', name: '@deepseek-ai/dsh-demo/tools' }] },
    { id: 'root', name: 'dsh-dev-workflow' },
  ])
  assert.deepEqual(specs.names, ['@deepseek-ai/dsh-demo/tools'])
  assert.deepEqual(packageSpecOf('@scope/pkg/sub'), { root: '@scope/pkg', subpath: 'sub' })
  assert.equal(packageSpecOf('cordis:group'), null)
  assert.deepEqual(packageSpecOf('dsh-dev-workflow'), { root: 'dsh-dev-workflow', subpath: '' })
})

test('resolveExportTarget:通配键与条件对象都按 exports 口径解析', () => {
  const pkg = {
    exports: {
      '.': { types: './lib/index.d.ts', default: './lib/index.js' },
      './src/*': './src/*',
      './feature': { import: './lib/feature.mjs', require: './lib/feature.cjs' },
    },
  }
  assert.equal(resolveExportTarget(pkg, '').target, './lib/index.js')
  assert.equal(resolveExportTarget(pkg, 'src/list-agents.ts').target, './src/list-agents.ts')
  assert.equal(resolveExportTarget(pkg, 'feature').target, './lib/feature.mjs')
  assert.equal(resolveExportTarget(pkg, 'missing').missing, true)
})

test('inspectHistoricalSubpaths:list-agents 在 exports 删除后报 removed,并提示源文件仍在', () => {
  const reader = fakeReader({
    'dsh/node_modules/@deepseek-ai/dsh-tool-subagent-control/package.json': JSON.stringify({
      exports: { '.': { default: './lib/index.js' }, './src/*': './src/*' },
    }),
    'dsh/node_modules/@deepseek-ai/dsh-tool-subagent-control/src/list-agents.ts': 'export {}\n',
  })
  const [probe] = inspectHistoricalSubpaths(reader)
  assert.equal(probe.status, 'removed')
  assert.match(probe.message, /exports 已不再导出/)
  assert.match(probe.message, /src\/list-agents\.ts 仍在/)
})

/* ── 合成宿主上的端到端退出码 ─────────────────────────────────────────────── */

test('runCli(合成宿主):完整通过 → exit 0,包/子路径(含 group 子行)检查生效', async (t) => {
  const fixture = makeFixtureHost()
  t.after(() => fs.rmSync(fixture.dir, { recursive: true, force: true }))
  const io = capture()
  const { argv, options } = fixtureRunArgs(fixture)
  const code = await runCli(argv, { ...options, log: io.log, logError: io.logError })
  assert.equal(code, EXIT.OK, io.output())
  assert.match(io.output(), /结果: OK\(0 项告警\)/)
  assert.match(io.output(), /快照引用包与子路径检查:1 个包 \/ 1 个子路径/)
})

test('runCli(合成宿主):引用未导出的子路径 → exit 1', async (t) => {
  const fixture = makeFixtureHost({ subpath: 'missing', exportSubpath: false })
  t.after(() => fs.rmSync(fixture.dir, { recursive: true, force: true }))
  const io = capture()
  const { argv, options } = fixtureRunArgs(fixture)
  const code = await runCli(argv, { ...options, log: io.log, logError: io.logError })
  assert.equal(code, EXIT.MISMATCH)
  assert.match(io.output(), /未被宿主导出/)
  assert.match(io.output(), /结果: 1 项失败/)
})

test('runCli(合成宿主):缺宿主预设 → 非 --require 失败 exit 1,--require exit 2', async (t) => {
  const fixture = makeFixtureHost({ withPreset: false })
  t.after(() => fs.rmSync(fixture.dir, { recursive: true, force: true }))

  const plain = capture()
  const plainArgs = fixtureRunArgs(fixture)
  const plainCode = await runCli(plainArgs.argv, { ...plainArgs.options, log: plain.log, logError: plain.logError })
  assert.equal(plainCode, EXIT.MISMATCH)
  assert.match(plain.output(), /找不到 @deepseek-ai\/dsh-web-app\/presets\/standard\.patch\.yml/)

  const strict = capture()
  const strictCode = await runCli(['--require'], { ...plainArgs.options, log: strict.log, logError: strict.logError })
  assert.equal(strictCode, EXIT.CANNOT_CHECK)
  assert.match(strict.output(), /结果: 无法检查/)
})

test('runCli(合成宿主):形状检查源缺失 → 非 --require 告警 exit 0;--require exit 2', async (t) => {
  const fixture = makeFixtureHost({ withShapeSources: false })
  t.after(() => fs.rmSync(fixture.dir, { recursive: true, force: true }))
  const { argv, options } = fixtureRunArgs(fixture)

  const plain = capture()
  const plainCode = await runCli(argv, { ...options, log: plain.log, logError: plain.logError })
  assert.equal(plainCode, EXIT.OK)
  assert.match(plain.output(), /未检查 ≠ 通过/)
  assert.match(plain.output(), /结果: OK\(2 项告警\)/)

  const strict = capture()
  const strictCode = await runCli(['--require'], { ...options, log: strict.log, logError: strict.logError })
  assert.equal(strictCode, EXIT.CANNOT_CHECK)
  assert.match(strict.output(), /结果: 无法检查\(2 项缺宿主预设\/源,exit 2\)/)
})

/* ── yaml 依赖缺失提示 ─────────────────────────────────────────────────────── */

test('explainYamlImportError:给出依赖名/安装位置/修复动作,不要求裸栈', () => {
  const error = Object.assign(new Error("Cannot find package 'yaml' imported from check-host-contract.mjs"), { code: 'ERR_MODULE_NOT_FOUND' })
  const message = explainYamlImportError(error, 'C:/plugin/dsh-dev-workflow')
  assert.match(message, /YAML 解析依赖 'yaml'/)
  assert.match(message, /ERR_MODULE_NOT_FOUND/)
  assert.match(message, /node_modules[\\/]yaml/)
  assert.match(message, /npm install/)
  assert.match(message, /C:\/plugin\/dsh-dev-workflow/)
  assert.doesNotMatch(message, /at .*check-host-contract\.mjs:\d+:\d+/)
})

/* 显式使用真实插件路径，避免“夹具路径写错但测试仍然绿”的假象。 */
test('测试夹具的插件路径存在(防止测试自欺)', () => {
  assert.ok(fs.existsSync(REAL_PATCH), REAL_PATCH)
  assert.ok(fs.existsSync(REAL_PKG), REAL_PKG)
})
