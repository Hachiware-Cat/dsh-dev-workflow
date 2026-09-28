/**
 * 把本包接进一个 DSH profile(默认 `$DSH_HOME/profiles/web`)。
 *
 * ── v0.0.3 起:目录式 preset → 声明式 preset ─────────────────────────────────
 *
 * v0.0.2 及以前,本插件靠「**目录式 preset**」工作:install.mjs 把 preset 本体
 * (`preset.yml` + `agent.cordis.yml`)铺进 `<profile>/agent-presets/dsh-dev-workflow/`,
 * 再按 id 覆盖名册行 `agent-presets` 的 `config.roots`,把 profile 私有名册根挂上。
 *
 * DSH 0.1.7-alpha.1 把这一整套**整体替换**成「**声明式 preset**」:
 *   · 名册行改名 `agent-preset-registry`,config 只收 `default` / `selectedDefault` /
 *     `modeSelectionEnabled` —— **没有 `roots`**;registry 既不扫目录、也不接受 preset 路径;
 *   · 一个 preset = 一行 `@deepseek-ai/dsh-agent-preset`,`config.plugins` 就是它的行列表。
 * 旧痕迹因此**全部作废**(没有兼容层、也没有自动迁移):目录没人读、roots 覆盖指向一个
 * 不存在的行。本版本把行列表搬进包根 `cordis.patch.yml`,并做两件事:
 *
 *   ① **铺包**:把 `lib/`、`skills/` 与包根文件复制到 `<profile>/node_modules/dsh-dev-workflow/`
 *      —— 预设里那行 `name: dsh-dev-workflow` 要靠它解析到,`yaml` 由宿主自带的解析层提供;
 *   ② **物化声明**:把包根 `cordis.patch.yml` 的正文夹在哨兵之间,写进 profile 的用户补丁层
 *      `<profile>/cordis.patch.yml`。逐字照抄,所以 profile 里那份永远不会与包内那份漂移;
 *      改 preset 只改包内那一份,再重跑本脚本。
 *
 * 同时**清理旧痕迹**:摘掉旧受管段(它夹着使用者自己的覆盖,所以按行择除、不整段删),
 * 并把没人读的 `<profile>/agent-presets/dsh-dev-workflow/` 改名留档。
 *
 * ── 为什么是「物化」而不是 `plugin_manager install_bundle` ────────────────────
 * `install_bundle` 才是官方路线,但它要跑 `pnpm add`。本机 profile 的 `node_modules`
 * 是 pnpm@9.15.9 建的,而 dsh 0.1.7-alpha.1 自带 pnpm@11.7.0,直接报
 *   ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF
 * (在 profile 目录跑一次 `pnpm install` 重建 modules 目录即可修好)。
 * 修好之后可以改走 bundle:`plugin_manager install_bundle` 指向本包目录,
 * 再 `node install.mjs --uninstall` 撤掉这里的受管段 —— 两条路只需留一条。
 *
 * 生效时机:web profile 的 `dsh.profile.patchReload` 是 `live`,改完由 HMR 就地应用,
 * 名册里立刻出现 `dsh-dev-workflow` 预设;`startup` 的 profile 才需要重启 DSH。
 *
 * 用法:
 *   node install.mjs                       # 接进 $DSH_HOME/profiles/web
 *   node install.mjs --profile <dir>       # 接进指定 profile 目录
 *   node install.mjs --dry-run             # 只打印将要写什么,不动任何文件
 *   node install.mjs --uninstall           # 撤掉受管段(包文件与旧目录留档都不动)
 *   node install.mjs --keep-legacy-dir     # 不动 <profile>/agent-presets/ 旧痕迹
 *   node install.mjs --skip-copy           # 只写组合层,不重铺包文件
 */

import fs from 'node:fs'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  DEAD_ROSTER_ROW_ID,
  EMPTY_PATCH,
  PACKAGE_NAME,
  PRESET_DIR_NAME,
  PRESET_ID,
  PRESET_ROW_ID,
  PROFILE_PATCH_FILENAME,
  hasDeadRosterRow,
  hasLegacyRow,
  hasNoEntry,
  listEntryIds,
  readJson,
  readText,
  renderPresetSection,
  stripDeadRosterEntry,
  stripManagedSection,
  upsertManagedSection,
} from './lib/install-patch.mjs'

/** 本文件所在目录 = 包根。 */
const SOURCE_DIR = dirname(fileURLToPath(import.meta.url))

/** 递归复制的目录(相对包根)。 */
const DIRS = ['lib', 'skills']

/** 逐个复制的包根文件。只列运行时用得上的:`package.json` 供版本自证,`cordis.patch.yml`
 *  是唯一组合行来源,几份 md 是随包文档,`install.mjs` 自己也要在副本里能跑。 */
const FILES = ['package.json', 'cordis.patch.yml', 'README.md', '使用说明.md', 'install.mjs']

/** 写受管段时,附在注释头里的「为什么走物化这条路」。 */
const MATERIALIZE_REASON = [
  '',
  '为什么物化而不是 install_bundle:本 profile 的 node_modules 由 pnpm@9.15.9 建,',
  '当前 dsh 自带 pnpm@11.7.0,`pnpm add` 报 ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF。',
  '在 profile 目录跑一次 `pnpm install` 修好之后,可以改用 plugin_manager install_bundle,',
  '再 `node install.mjs --uninstall` 撤掉本段。',
]

/**
 * 解析命令行。
 * @param {string[]} argv - process.argv.slice(2)。
 * @returns {{profile?: string, dryRun: boolean, uninstall: boolean, keepLegacyDir: boolean, skipCopy: boolean}} 选项。
 */
function parseArgs(argv) {
  const options = {
    profile: undefined,
    dryRun: false,
    uninstall: false,
    keepLegacyDir: false,
    skipCopy: false,
  }
  const removed = {
    '--take-over': '旧写法(宿主平面的 dsh-dev-workflow 行)已经不存在,不需要接管',
    '--default-preset': '名册默认值改由 agent-preset-registry 的 config.default 决定,本工具不再改它',
    '--preset-source': '预设本体不再是目录,行列表就在包根 cordis.patch.yml 里',
    '--refresh-preset': '物化时逐字照抄包根 cordis.patch.yml,每次运行都是最新的',
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--uninstall') options.uninstall = true
    else if (arg === '--keep-legacy-dir') options.keepLegacyDir = true
    else if (arg === '--skip-copy') options.skipCopy = true
    else if (arg === '--profile') { options.profile = argv[index + 1]; index += 1 }
    else if (arg.startsWith('--profile=')) options.profile = arg.slice('--profile='.length)
    else if (Object.hasOwn(removed, arg)) {
      console.error(`✗ ${arg} 在 v0.0.3 起已无意义:${removed[arg]}`)
      process.exit(2)
    } else {
      console.error(`未知参数:${arg}`)
      process.exit(2)
    }
  }
  return options
}

/**
 * 递归复制目录(逐文件读写:cpSync 在 Windows 上会走 `\\?\` 扩展路径,某些目录会 EIO)。
 * @param from - 源目录。
 * @param to - 目标目录。
 * @returns 复制的文件数。
 */
function copyDir(from, to) {
  mkdirSync(to, { recursive: true })
  let count = 0
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) count += copyDir(source, target)
    else { writeFileSync(target, readFileSync(source)); count += 1 }
  }
  return count
}

/** 现在的时间戳,给旧目录留档用。 */
function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * 写文件:先写临时文件再改名,并留一份**只留第一次**的备份。
 * @param file - 目标文件。
 * @param text - 新内容。
 * @param backupSuffix - 备份后缀。
 * @param dryRun - 真时为试运行,不落盘。
 * @returns 备份文件的相对名(没备份则为空串)。
 */
function writeAtomic(file, text, backupSuffix, dryRun) {
  if (dryRun) return ''
  let backup = ''
  if (existsSync(file)) {
    const candidate = `${file}${backupSuffix}`
    if (!existsSync(candidate)) {
      writeFileSync(candidate, readFileSync(file))
      backup = candidate
    }
  }
  const temporary = `${file}.install.tmp`
  writeFileSync(temporary, text, 'utf8')
  renameSync(temporary, file)
  return backup
}

/**
 * 主流程。**只在被直接执行时调用**。
 *
 * 这个守卫是刻意加的:在此之前本文件一被 `import` 就会解析 argv、复制文件、必要时
 * `process.exit` —— 于是里面的函数一个都测不了。纯逻辑已搬去 `lib/install-patch.mjs`,
 * 这里只负责 argv、文件系统动作与输出。
 * @returns {void}
 */
function main() {
  const options = parseArgs(process.argv.slice(2))
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profileDir = options.profile !== undefined ? resolve(options.profile) : join(home, 'profiles', 'web')
  const packageDir = join(profileDir, 'node_modules', PACKAGE_NAME)
  const patchFile = join(profileDir, PROFILE_PATCH_FILENAME)
  const presetRoot = join(profileDir, PRESET_DIR_NAME)
  const legacyPresetDir = join(presetRoot, PRESET_ID)
  const packagePatchFile = join(SOURCE_DIR, 'cordis.patch.yml')

  console.log(`profile      ${profileDir}`)
  console.log(`package dir  ${packageDir}`)
  console.log(`patch file   ${patchFile}`)
  console.log(`mode         ${options.uninstall ? 'uninstall' : options.dryRun ? 'dry-run' : 'install'}`)

  if (!existsSync(profileDir)) {
    console.error(`\n✗ profile 目录不存在:${profileDir}`)
    process.exit(1)
  }
  if (!existsSync(packagePatchFile)) {
    console.error(`\n✗ 找不到包根 cordis.patch.yml:${packagePatchFile}`)
    process.exit(1)
  }
  const packagePatchText = readText(packagePatchFile).replace(/\r\n/g, '\n')
  if (listEntryIds(packagePatchText).length !== 0) {
    console.error('\n✗ 包根 cordis.patch.yml 应该是**补丁层**(顶层 `- insert:`),不是条目列表')
    process.exit(1)
  }
  const declaresPreset = new RegExp(`^\\s*-\\s*id:\\s*${PRESET_ROW_ID}\\s*$`, 'm').test(packagePatchText)
  if (!declaresPreset) {
    console.error(`\n✗ 包根 cordis.patch.yml 里没有 ${PRESET_ROW_ID} 那一行 —— 物化它等于什么都没装`)
    process.exit(1)
  }

  const patchText = existsSync(patchFile) ? readText(patchFile) : ''

  // ── --uninstall:只撤受管段 ────────────────────────────────────────────────
  if (options.uninstall) {
    const result = stripManagedSection(patchText)
    if (!result.removed) {
      console.log('• 组合里没有受管段,无需撤销')
    } else {
      const backup = writeAtomic(patchFile, result.text, '.uninstall-dsh-dev-workflow.bak', options.dryRun)
      console.log(options.dryRun
        ? '• 将删除受管段'
        : `✓ 已删除受管段${backup === '' ? '' : `(原文件备份为 ${backup.replace(`${profileDir}\\`, '')})`}`)
    }
    if (hasDeadRosterRow(result.text)) {
      console.log('⚠️ 组合里还留着一处 `- id: agent-presets` 覆盖 —— 那一行在新版本里不存在,')
      console.log('   建议删掉(重跑本脚本的 install 模式会自动摘掉它)。')
    }
    console.log('\n⚠️ 撤掉受管段之后,名册里就不再出现 dsh-dev-workflow 预设了。')
    console.log('   要用 bundle 路线就接着执行:plugin_manager install_bundle(target = 本包目录)。')
    process.exit(0)
  }

  const beforeIds = listEntryIds(patchText)

  // ── ① 铺包 ──────────────────────────────────────────────────────────────────
  if (options.skipCopy) {
    console.log('• 跳过铺包(--skip-copy)')
  } else if (options.dryRun) {
    console.log(`• 将复制 ${DIRS.join('/')} 与包根文件到 ${packageDir}`)
  } else {
    let copied = 0
    for (const dir of DIRS) copied += copyDir(join(SOURCE_DIR, dir), join(packageDir, dir))
    for (const file of FILES) {
      const from = join(SOURCE_DIR, file)
      if (existsSync(from)) { writeFileSync(join(packageDir, file), readFileSync(from)); copied += 1 }
    }
    const version = readJson(join(SOURCE_DIR, 'package.json')).version
    console.log(`✓ 已复制 ${copied} 个文件(版本 ${version})→ ${packageDir}`)
  }

  // ── ② 清理旧痕迹(逐行择除:使用者/DSH 写进来的条目一个都不动) ───────────────
  //
  // 两步,顺序固定:
  //   ① 先摘**我们自己**的声明块(哨兵 + 说明头 + 那一个 `- insert:`);
  //   ② 再摘旧版本留下的 `- id: agent-presets` 死行。
  // ⚠️ 不能整段 `begin..end` 删:DSH 保存设置时会**往本段中间插顶层条目** —— 实测一条
  // `ui-chat` 覆盖落在 `- insert:` 之后、`end` 哨兵之前,整段删就会吃掉使用者的配置。
  const own = stripManagedSection(patchText)
  const dead = stripDeadRosterEntry(own.text)
  const working = dead.text
  if (own.removed) {
    console.log('• 摘掉本插件旧的受管段(哨兵 + 说明头 + 那一条 - insert:)')
    console.log(`  段内保留的其它条目 ${own.keptIds.length} 条:${own.keptIds.join(', ') || '(无)'}`)
  } else {
    console.log('• 组合里没有本插件的受管段')
  }
  if (dead.removed) {
    console.log(`• 摘掉旧版本的死行:${DEAD_ROSTER_ROW_ID}(新版本的名册行已改名 agent-preset-registry)`)
  }

  // ── ③ 物化声明式 preset ─────────────────────────────────────────────────────
  const section = renderPresetSection(packagePatchText, { reason: MATERIALIZE_REASON.join('\n') })
  const next = upsertManagedSection(working, section.text)

  // ── ④ 落盘前的自证 ──────────────────────────────────────────────────────────
  const afterIds = listEntryIds(next.text)
  const problems = []
  const occurrences = next.text.split('\n')
    .filter(line => new RegExp(`^\\s*-\\s*id:\\s*${PRESET_ROW_ID}\\s*$`).test(line)).length
  if (occurrences !== 1) problems.push(`声明行 ${PRESET_ROW_ID} 出现 ${occurrences} 次(应为 1 次)`)
  if (hasLegacyRow(next.text)) problems.push(`组合里出现了宿主平面的 - id: ${PRESET_ID} 行(本插件不该有)`)
  if (hasNoEntry(next.text)) problems.push('写入后组合层没有任何条目 —— 宿主会解析失败')
  if (!next.text.includes(packagePatchText.replace(/\s*$/, ''))) problems.push('受管段正文与包根 cordis.patch.yml 不一致')
  for (const id of beforeIds) {
    if (id === 'agent-presets') continue
    if (!afterIds.includes(id)) problems.push(`原有条目 ${id} 在写入后消失了`)
  }
  if (problems.length > 0) {
    console.error('\n✗ 写入前的自证未通过,已**放弃写入**(profile 未改动):')
    for (const problem of problems) console.error(`   · ${problem}`)
    process.exit(1)
  }

  console.log(`• 受管段:${next.mode === 'replaced' ? '替换已有段' : '追加'}(声明 ${PRESET_ROW_ID},正文取自包根 cordis.patch.yml)`)
  if (options.dryRun) {
    console.log('\n--- 将写入的受管段 ---------------------------------------------')
    process.stdout.write(section.text)
    console.log('----------------------------------------------------------------')
    console.log(`\n(preview)组合层将含 ${afterIds.length} 条顶层条目:${afterIds.join(', ')}`)
  } else {
    const backup = writeAtomic(patchFile, next.text, '.install-dsh-dev-workflow.bak', false)
    console.log(`✓ 已写入组合层${backup === '' ? '(原文件此前已备份过)' : `(原文件备份为 ${backup.replace(`${profileDir}\\`, '')})`}`)
  }

  // ── ⑤ 旧 preset 目录留档(现在没有任何代码读它) ─────────────────────────────
  if (existsSync(legacyPresetDir)) {
    const archived = `${legacyPresetDir}.legacy-${stamp()}`
    if (options.keepLegacyDir) {
      console.log(`• 保留旧 preset 目录(--keep-legacy-dir):${legacyPresetDir}`)
    } else if (options.dryRun) {
      console.log(`• 将把没人读的旧 preset 目录改名留档:${legacyPresetDir} → ${archived}`)
    } else {
      renameSync(legacyPresetDir, archived)
      console.log(`✓ 旧 preset 目录已改名留档(可自行删除):${archived}`)
    }
  } else {
    console.log('• 没有旧 preset 目录需要留档')
  }

  console.log('\n组合层写入后由 HMR 就地应用(live 的 profile 无需重启);之后:')
  console.log(`  1. 新建会话时名册里会出现「工作流模式」(id = ${PRESET_ID});`)
  console.log('  2. 选中它的会话才装得上那七个工具与 25 份随包技能,别的预设一个字节都不装;')
  console.log('  3. 验证:plugin_manager list_plugins 里能看到 preset-' + PRESET_ID + ',fiberPhase = active。')
  console.log('\n修好 profile 的 pnpm(在 profile 目录跑一次 `pnpm install`)之后,可以改走官方路线:')
  console.log(`  plugin_manager install_bundle(target = ${SOURCE_DIR})  →  node install.mjs --uninstall`)
  if (!options.dryRun && patchText === '') console.log(`\n(原组合层为空,已写成:${EMPTY_PATCH.trim()})`)
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) main()
