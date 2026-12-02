// dsh-dev-workflow 安装层测试:受管段幂等/清理、同源守卫判据、--profile 语义、渲染稳定。
// 运行:node --test test/install.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as ip from '../lib/install-patch.mjs'
import { resolveProfileOption, resolveDefaultProfile, copyPackage } from '../install.mjs'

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
