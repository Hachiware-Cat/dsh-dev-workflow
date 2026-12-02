#!/usr/bin/env node
/**
 * dsh-dev-workflow — **自检/排障入口**(WP-23 / E-08,U-12)。
 *
 * 只读:检查 profile/包/组合层/私有状态/档案配置/待处理项,输出 PASS/WARN/FAIL 与"下一步"。
 * 不修改任何文件;需要真实运行态的判断(宿主契约、真实冒烟)交给
 * `scripts/check-host-contract.mjs` 与 DSH 会话内的 relay/status。
 *
 * 用法:
 *   node scripts/doctor.mjs                 # 默认 profile = $DSH_PROFILE || desktop
 *   node scripts/doctor.mjs --profile web
 *   node scripts/doctor.mjs --json          # 机器可读输出
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sanitizeUserProfiles } from '../lib/feature.js'
import { canonicalRoot } from '../lib/text.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const argv = process.argv.slice(2)
const jsonOut = argv.includes('--json')
const pIdx = argv.indexOf('--profile')
const profileArg = pIdx !== -1 ? argv[pIdx + 1] : (argv.find((a) => a.startsWith('--profile=')) || '').replace('--profile=', '')

const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const profileName = String(profileArg || process.env.DSH_PROFILE || 'desktop').trim() || 'desktop'
const profileDir = path.isAbsolute(profileName) ? profileName : path.join(home, 'profiles', profileName)
const packageDir = path.join(profileDir, 'node_modules', 'dsh-dev-workflow')
const stateDir = path.join(home, 'dsh-dev-workflow')
const stateFile = path.join(stateDir, 'state.json')
const userProfilesFile = path.join(stateDir, 'profiles.json')

const results = []
function add(level, name, detail, next) {
  results.push({ level, name, detail: String(detail || ''), next: String(next || '') })
}
function readJson(file) {
  try { return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) } } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}
function statOf(p) { try { return fs.statSync(p) } catch { return null } }

// 1) profile / 包
const profileStat = statOf(profileDir)
if (!profileStat) {
  add('FAIL', 'profile 目录', profileDir, '检查 --profile / $DSH_HOME;桌面版通常是 desktop,Web 是 web')
} else {
  add('PASS', 'profile 目录', profileDir)
  const pkg = statOf(packageDir)
  if (!pkg) {
    add('FAIL', '插件包', `未找到 ${packageDir}`, 'install_bundle 安装,或 node install.mjs --profile <name>')
  } else {
    add('PASS', '插件包', packageDir)
    const pkgJson = readJson(path.join(packageDir, 'package.json'))
    if (!pkgJson.ok) add('FAIL', '包 package.json', pkgJson.error, '重装包')
    else add('PASS', '包版本', `${pkgJson.value.name}@${pkgJson.value.version}`)
    for (const rel of ['lib/feature.js', 'skills', 'cordis.patch.yml']) {
      if (!statOf(path.join(packageDir, rel))) add('WARN', `包内容缺 ${rel}`, packageDir, '安装时漏拷;重装或 bundle 安装')
    }
  }
  // 组合层:两条安装路线都认 —— ① profile package.json 的 dsh.profile.bundles(bundle 路线);
  // ② profile cordis.patch.yml 的受管段/预设行(install.mjs 物化路线)。
  const patchFile = path.join(profileDir, 'cordis.patch.yml')
  const profilePkg = readJson(path.join(profileDir, 'package.json'))
  const bundles = profilePkg.ok && profilePkg.value && profilePkg.value.dsh && profilePkg.value.dsh.profile
    && Array.isArray(profilePkg.value.dsh.profile.bundles) ? profilePkg.value.dsh.profile.bundles.map(String) : []
  const inBundles = bundles.indexOf('dsh-dev-workflow') !== -1
  const text = (() => { try { return fs.readFileSync(patchFile, 'utf8') } catch { return '' } })()
  const managed = /- id:\s*preset-dsh-dev-workflow/.test(text) || /- id:\s*dsh-dev-workflow/.test(text)
  if (!inBundles && !managed) {
    add('FAIL', '组合层声明', 'bundle 清单与 profile 补丁层都没有 dsh-dev-workflow', 'install_bundle(或 dsh plugin add);再跑 check-host-contract')
  } else {
    add('PASS', '组合层声明', `${inBundles ? 'bundle 路线(profile package.json bundles)' : ''}${inBundles && managed ? ' + ' : ''}${managed ? '物化路线(profile cordis.patch.yml 受管段)' : ''}`)
    if (inBundles && managed) add('WARN', '两份安装声明', 'bundle 与物化同时存在', '两条路只走一条;否则后应用的补丁层会静默覆盖 bundle 层')
  }
}

// 2) 私有状态
if (!statOf(stateFile)) {
  add('WARN', '私有状态', `尚无 ${stateFile}`, '首次开工后由插件创建;这里不是错误')
} else {
  const st = readJson(stateFile)
  if (!st.ok) {
    add('FAIL', 'state.json 解析', st.error, '先备份 state.json,再删/修;插件在解析失败时不会静默覆盖,但状态面会报错')
  } else {
    const s = st.value || {}
    add('PASS', 'state.json', `${fs.statSync(stateFile).size} 字节`)
    if (s.schemaVersion !== undefined) add('PASS', '根键 schema', `v${s.schemaVersion}(migrations=${Array.isArray(s.migrations) ? s.migrations.length : 0})`)
    const projects = Object.keys(s.projects || {})
    add(projects.length > 0 ? 'PASS' : 'WARN', '项目槽', projects.length > 0 ? projects.map((r) => canonicalRoot(r)).join(', ') : '(无)')
    const locked = fs.readdirSync(stateDir).filter((f) => f.includes('.lock') && !f.includes('.stale') && !f.includes('.release'))
    if (locked.length > 0) add('WARN', '锁文件', locked.join(', '), '若 DSH 未运行,可删除陈旧锁;运行中不要删')
    const pendingArb = projects.reduce((n, r) => n + ((s.projects[r] && Array.isArray(s.projects[r].arbitration)) ? s.projects[r].arbitration.length : 0), 0)
    if (pendingArb > 0) add('WARN', '仲裁队列', `${pendingArb} 条`, "在工作流会话里 relay action=arbitrate(默认 peek)确认后 drain=true 取回")
    const archived = projects.filter((r) => s.projects[r] && s.projects[r].archivedAt)
    if (archived.length > 0) add('WARN', '已归档项目', archived.join(', '), '要重新开工走 relay action=kickoff')
  }
}

// 3) 用户级档案(工作区外,沙箱拒写)
if (statOf(userProfilesFile)) {
  const raw = readJson(userProfilesFile)
  if (!raw.ok) {
    add('FAIL', 'profiles.json 解析', raw.error, `手动修 ${userProfilesFile}(插件会保留上次成功表并告警,但配置不生效)`)
  } else {
    const { invalid } = sanitizeUserProfiles(raw.value)
    add(invalid.length === 0 ? 'PASS' : 'WARN', 'profiles.json', invalid.length === 0 ? '字段合法' : `${invalid.length} 个无效字段`,
      invalid.length > 0 ? invalid.slice(0, 5).map((x) => `${x.id}.${x.field}=${x.value}(${x.reason})`).join(';') : '')
  }
} else {
  add('PASS', 'profiles.json', '(未配置,使用内置档案;该文件在工作区外,沙箱内写入会被拒,需用户自己在终端建/改)')
}

// 4) 源码一致性提示
const localPkg = readJson(path.join(ROOT, 'package.json'))
const installedPkg = readJson(path.join(packageDir, 'package.json'))
if (localPkg.ok && installedPkg.ok && localPkg.value.version !== installedPkg.value.version) {
  add('WARN', '源码/安装版本不一致', `源码 ${localPkg.value.version} / 安装 ${installedPkg.value.version}`, '重装 profile 里的包(或确认 junction 指向)')
}

// 输出
const fails = results.filter((r) => r.level === 'FAIL').length
const warns = results.filter((r) => r.level === 'WARN').length
if (jsonOut) {
  console.log(JSON.stringify({ profileDir, stateFile, results, fails, warns }, null, 2))
} else {
  console.log(`dsh-dev-workflow doctor  profile=${profileName}`)
  console.log(`  profile: ${profileDir}`)
  console.log(`  状态   : ${stateFile}`)
  console.log('')
  for (const r of results) {
    const icon = r.level === 'PASS' ? '✓' : r.level === 'WARN' ? '⚠️' : '✗'
    console.log(`${icon} ${r.name}:${r.detail}`)
    if (r.next) console.log(`   下一步:${r.next}`)
  }
  console.log('')
  console.log(fails === 0
    ? `✅ 自检通过${warns > 0 ? `(${warns} 条告警)` : ''}`
    : `✗ 自检失败:${fails} 项 FAIL / ${warns} 项 WARN`)
  console.log('提示:宿主契约用 `node scripts/check-host-contract.mjs --require`;真实冒烟只能在 DSH 会话里做。')
}
process.exit(fails > 0 ? 1 : 0)
