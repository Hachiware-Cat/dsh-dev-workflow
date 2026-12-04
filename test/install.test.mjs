// dsh-dev-workflow 安装层测试:受管段幂等/清理、同源守卫判据、--profile 语义、渲染稳定。
// 运行:node --test --experimental-test-isolation=none test/install.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as ip from '../lib/install-patch.mjs'
import { resolveProfileOption, resolveDefaultProfile, copyPackage, runInstall } from '../install.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PACKAGE_PATCH = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8').replace(/\r\n/g, '\n')
const SECTION = ip.renderPresetSection(PACKAGE_PATCH, { reason: 'test' })
const BODY_HEADER = '# dsh-dev-workflow 的 bundle 层'

/** 模拟一次 install 的纯逻辑:strip 旧段 → upsert 新段。 */
function installOnce(text) {
  return ip.upsertManagedSection(ip.stripManagedSection(text).text, SECTION.text).text
}

test('renderPresetSection 稳定且确实声明 preset 行', () => {
  const again = ip.renderPresetSection(PACKAGE_PATCH, { reason: 'test' })
  assert.equal(again.text, SECTION.text)
  assert.equal(again.declares, true)
  assert.ok(SECTION.text.startsWith(ip.MANAGED_BEGIN))
  assert.match(SECTION.text, new RegExp(ip.PRESET_ROW_ID))
})

test('受管段幂等:连续 3 次 install 文件长度/内容稳定', () => {
  let text = '# profile template\n[]\n'
  let last = null
  for (let i = 0; i < 3; i += 1) {
    text = installOnce(text)
    assert.equal((text.match(ip.MANAGED_BEGIN) ? text.match(new RegExp(ip.MANAGED_BEGIN, 'g')).length : 0), 1)
    if (last !== null) assert.equal(text, last, `第 ${i + 1} 次 install 与上一次不一致`)
    last = text
  }
  assert.equal((text.split(BODY_HEADER).length - 1), 1, '包根正文的顶层注释只应出现一次')
})

test('卸载回到空壳且无残留注释', () => {
  const installed = installOnce('')
  assert.ok(installed.length > 0)
  const uninstalled = ip.stripManagedSection(installed)
  assert.equal(uninstalled.removed, true)
  assert.equal(uninstalled.text, ip.EMPTY_PATCH)
  assert.equal(uninstalled.text.includes(BODY_HEADER), false)
})

test('DSH 在段内追加的顶层条目被保留,且重装幂等', () => {
  const installed = installOnce('# h\n[]\n')
  const withUser = installed.replace(
    ip.MANAGED_END,
    '- id: ui-chat\n  config:\n    transcriptView: compact\n' + ip.MANAGED_END,
  )
  const stripped = ip.stripManagedSection(withUser)
  assert.ok(stripped.text.includes('- id: ui-chat'))
  assert.deepEqual(stripped.keptIds, ['ui-chat'])
  const reinstalled = installOnce(withUser)
  assert.equal((reinstalled.match(/- id: ui-chat/g) || []).length, 1)
  assert.equal(installOnce(reinstalled), reinstalled, '含用户条目时重装仍需幂等')
})

test('旧 agent-presets 死行被清掉,其它条目不动', () => {
  const text = '- id: agent-presets\n  config:\n    roots: []\n- id: keepme\n  config: {}\n'
  const out = ip.stripDeadRosterEntry(text)
  assert.equal(out.removed, true)
  assert.equal(out.text.includes('agent-presets'), false)
  assert.ok(out.text.includes('- id: keepme'))
})

test('sameDirectory:同路目录为真、不同目录/不存在为假', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-same-'))
  try {
    assert.equal(ip.sameDirectory(ROOT, ROOT), true)
    assert.equal(ip.sameDirectory(ROOT, tmp), false)
    assert.equal(ip.sameDirectory(ROOT, path.join(tmp, 'missing')), false)
    assert.equal(ip.sameDirectory(path.join(tmp, '.'), tmp), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('--profile:裸名解析到 $DSH_HOME/profiles/<name>,路径写法按路径 resolve', () => {
  const home = path.join(path.sep === '\\' ? 'C:\\' : '/', 'fake-home')
  assert.equal(resolveProfileOption('web', home), path.join(home, 'profiles', 'web'))
  assert.equal(resolveProfileOption('desktop', home), path.join(home, 'profiles', 'desktop'))
  const abs = path.resolve(ROOT)
  assert.equal(resolveProfileOption(abs, home), abs)
  const withSep = path.join('some', 'profile', 'dir')
  assert.equal(resolveProfileOption(withSep, home), path.resolve(withSep))
})

test('空壳/坏文本的判据:hasNoEntry 与 listEntryIds', () => {
  assert.equal(ip.hasNoEntry('# only comments\n[]\n'), true)
  assert.equal(ip.hasNoEntry('- id: x\n  config: {}\n'), false)
  assert.deepEqual(ip.listEntryIds('- id: a\n  config: {}\n- id: b\n'), ['a', 'b'])
})

test('P-02:默认 profile 读 $DSH_PROFILE,空值回落 web', () => {
  const home = path.join(path.sep === '\\' ? 'C:\\' : '/', 'fake-home')
  assert.equal(resolveDefaultProfile({}, home), path.join(home, 'profiles', 'web'))
  assert.equal(resolveDefaultProfile({ DSH_PROFILE: 'desktop' }, home), path.join(home, 'profiles', 'desktop'))
  const abs = path.resolve(ROOT)
  assert.equal(resolveDefaultProfile({ DSH_PROFILE: abs }, home), abs)
  assert.equal(resolveDefaultProfile({ DSH_PROFILE: '   ' }, home), path.join(home, 'profiles', 'web'))
})

test('P-02:LICENSE 随包复制;copyPackage 的 keepPrevious 保留旧包供回滚', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-install-'))
  try {
    const target = path.join(tmp, 'node_modules', 'dsh-dev-workflow')
    const first = copyPackage(target)
    assert.equal(typeof first, 'number')
    assert.ok(first > 0)
    assert.ok(fs.existsSync(path.join(target, 'LICENSE')), 'LICENSE 必须随包复制')
    fs.writeFileSync(path.join(target, 'MARK-OLD.txt'), 'old')
    const second = copyPackage(target, { keepPrevious: true })
    assert.equal(typeof second, 'object')
    assert.ok(second.previous && fs.existsSync(second.previous), '旧包留档必须存在')
    assert.ok(fs.existsSync(path.join(second.previous, 'MARK-OLD.txt')), '留档里是旧包内容')
    assert.equal(fs.existsSync(path.join(target, 'MARK-OLD.txt')), false, '新包不继承旧文件')
    fs.rmSync(second.previous, { recursive: true, force: true })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ── 0.1.2 安装器 CLI 端到端(进程内,不 spawn 子进程) ─────────────────────────
// 全部走导出的 runInstall({ argv, env, log }):用 os.tmpdir() 临时 DSH_HOME + 最小
// web profile,断言退出码与磁盘副作用。子进程在沙箱里会踩 stdio pipe EPERM,故必须进程内。

const USER_PATCH = [
  '# 使用者自己的 profile 补丁层(端到端夹具)',
  '- id: ui-chat',
  '  config:',
  '    transcriptView: compact',
  '- id: keepme',
  '  config: {}',
  '',
].join('\n')
const USER_IDS = ['ui-chat', 'keepme']

/** 建一个临时 DSH_HOME + 最小 web profile:`node_modules` 为空,`cordis.patch.yml` 有其它条目。 */
function makeTempProfile() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'))
  const profileDir = path.join(home, 'profiles', 'web')
  const nodeModules = path.join(profileDir, 'node_modules')
  const packageDir = path.join(nodeModules, 'dsh-dev-workflow')
  const patchFile = path.join(profileDir, 'cordis.patch.yml')
  fs.mkdirSync(nodeModules, { recursive: true })
  fs.writeFileSync(patchFile, USER_PATCH, 'utf8')
  return { home, profileDir, nodeModules, packageDir, patchFile }
}

/** 进程内日志口:一个函数同时接收 stdout / stderr,逐条留存。 */
function captureLog() {
  const lines = []
  const log = (message) => { lines.push(String(message)) }
  log.lines = lines
  return log
}

/** 以临时 DSH_HOME 跑一次 runInstall(端到端;不 spawn)。 */
async function runInProfile(fixture, argv) {
  const log = captureLog()
  const code = await runInstall({ argv, env: { DSH_HOME: fixture.home }, log })
  return { log, code }
}

test('E2E:profile 目录不存在 → runInstall 返回 1,不创建 profile', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'))
  try {
    const log = captureLog()
    const code = await runInstall({ argv: ['--profile', 'missing'], env: { DSH_HOME: home }, log })
    assert.equal(code, 1)
    assert.equal(fs.existsSync(path.join(home, 'profiles')), false, '失败路径不许创建 profile 目录')
    assert.match(log.lines.join('\n'), /profile 目录不存在/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('E2E:--dry-run 返回 0,不铺包、不改组合层、不留备份', async () => {
  const fixture = makeTempProfile()
  try {
    const { code, log } = await runInProfile(fixture, ['--profile', 'web', '--dry-run'])
    assert.equal(code, 0)
    assert.equal(fs.existsSync(fixture.packageDir), false, 'dry-run 不许铺包')
    assert.equal(fs.readFileSync(fixture.patchFile, 'utf8'), USER_PATCH, 'dry-run 不许改组合层')
    assert.deepEqual(
      fs.readdirSync(fixture.profileDir).filter(name => /\.install-|\.bak/.test(name)),
      [],
      'dry-run 不许留备份或临时文件',
    )
    const text = log.lines.join('\n')
    assert.equal(text.includes(ip.MANAGED_BEGIN), true, '预览里应出现受管段')
    assert.equal(text.includes('✓ 已写入组合层'), false)
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('E2E:真装返回 0 —— 包被复制(含 LICENSE/package.json),受管段落盘且原有条目保留', async () => {
  const fixture = makeTempProfile()
  try {
    assert.deepEqual(fs.readdirSync(fixture.nodeModules), [], '前置:临时 profile 的 node_modules 为空')
    const { code, log } = await runInProfile(fixture, ['--profile', 'web'])
    assert.equal(code, 0)
    assert.equal(log.lines.join('\n').includes('✗'), false, '成功安装不应有错误输出')

    assert.ok(fs.existsSync(fixture.packageDir), '包目录必须被复制')
    for (const file of ['LICENSE', 'package.json', 'cordis.patch.yml', 'install.mjs', 'README.md']) {
      assert.ok(fs.existsSync(path.join(fixture.packageDir, file)), `${file} 必须随包复制`)
    }
    assert.ok(fs.existsSync(path.join(fixture.packageDir, 'lib', 'feature.js')), 'lib/ 必须随包复制')
    assert.ok(fs.existsSync(path.join(fixture.packageDir, 'docs', 'getting-started.md')), 'docs/ 必须随包复制(README 直链,缺了就是死链)')
    assert.ok(fs.existsSync(path.join(fixture.packageDir, 'docs', 'reference.md')), 'docs/reference.md 必须随包复制')
    const copiedPackage = JSON.parse(fs.readFileSync(path.join(fixture.packageDir, 'package.json'), 'utf8'))
    assert.equal(copiedPackage.name, 'dsh-dev-workflow')

    const patchText = fs.readFileSync(fixture.patchFile, 'utf8')
    assert.equal(patchText.split(ip.MANAGED_BEGIN).length - 1, 1, '受管段应只有一份')
    assert.equal(patchText.split(ip.MANAGED_END).length - 1, 1)
    assert.equal(patchText.includes(`id: ${ip.PRESET_ROW_ID}`), true, '受管段必须声明 preset-dsh-dev-workflow')
    assert.deepEqual(ip.listEntryIds(patchText), USER_IDS, '原有其它条目必须仍在且顺序不变')
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('E2E:--uninstall 返回 0,受管段被摘掉、原有条目保留、包文件不动', async () => {
  const fixture = makeTempProfile()
  try {
    assert.equal((await runInProfile(fixture, ['--profile', 'web'])).code, 0)
    const { code, log } = await runInProfile(fixture, ['--profile', 'web', '--uninstall'])
    assert.equal(code, 0)

    const patchText = fs.readFileSync(fixture.patchFile, 'utf8')
    assert.equal(patchText.includes(ip.MANAGED_BEGIN), false, '受管段已被摘掉')
    assert.equal(patchText.includes(ip.MANAGED_END), false)
    assert.equal(patchText.includes(ip.PRESET_ROW_ID), false)
    assert.deepEqual(ip.listEntryIds(patchText), USER_IDS, '原有其它条目必须仍在且顺序不变')
    assert.ok(fs.existsSync(path.join(fixture.packageDir, 'package.json')), '--uninstall 不动包文件')
    assert.match(log.lines.join('\n'), /已删除受管段/)
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('E2E:连续两次真装都返回 0,组合层不膨胀(受管段仍只一份)', async () => {
  const fixture = makeTempProfile()
  try {
    assert.equal((await runInProfile(fixture, ['--profile', 'web'])).code, 0)
    const first = fs.readFileSync(fixture.patchFile, 'utf8')
    assert.equal((await runInProfile(fixture, ['--profile', 'web'])).code, 0)
    const second = fs.readFileSync(fixture.patchFile, 'utf8')

    assert.equal(second, first, '重装后的组合层应与首次逐字一致(不膨胀)')
    assert.equal(second.split(ip.MANAGED_BEGIN).length - 1, 1)
    assert.equal(second.split(ip.MANAGED_END).length - 1, 1)
    for (const id of USER_IDS) {
      assert.equal(second.split(`- id: ${id}`).length - 1, 1, `原有条目 ${id} 不许重复`)
    }
    assert.deepEqual(ip.listEntryIds(second), USER_IDS)
    assert.deepEqual(fs.readdirSync(fixture.nodeModules), ['dsh-dev-workflow'], '成功写入组合层后旧包留档应被清掉')
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})
