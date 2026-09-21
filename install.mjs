/**
 * 把本包铺进一个 DSH profile(默认 `$DSH_HOME/profiles/web`),并把
 * dsh-dev-workflow 预设按 profile 接好线。
 *
 * 做三件事:
 *   ① 复制包文件到 `<profile>/node_modules/dsh-dev-workflow/`;
 *   ② dsh-dev-workflow 预设本体铺到 `<profile>/agent-presets/dsh-dev-workflow/`(已存在则不动;
 *      旧版本的总开关把它改名搬进过同根 `.disabled/`,这里顺手搬回来);
 *   ③ 在 profile 的 `cordis.patch.yml` 里写一段**受管段**,只声明「名册的 profile 私有根」。
 *
 * **不插插件行** —— 这是与旧版本最大的差别。本插件的七个工具与 25 份随包技能(api-architect
 * + 22 份角色联动技能 + 2 份全员引导技能)由**预设
 * 自己那一行**加载(`preset/dsh-dev-workflow/agent.cordis.yml` → `dsh-dev-workflow`,
 * main 指向 `lib/feature.js`):挂载发生在该预设的 standing scope 上,注册进那个预设的层,
 * 于是只有选中 dsh-dev-workflow 的会话才装得上。宿主平面再插一行(旧做法:常驻入口按开关
 * 挂载 / 卸下)等于把七个工具的 schema 塞给每一个会话。旧版本插过的那一行由下面的
 * `hasLegacyRow` / `--take-over` 负责摘掉。
 *
 * 为什么 ③ 不能省:名册的默认根 `$DSH_HOME/.agent-presets` 是**所有 profile 共用**
 * 的,而本插件是**按 profile 安装**的。两个方向都会漏:
 *   · 不挂名册根 → 装了插件的 profile 也看不到 dsh-dev-workflow;
 *   · 把预设铺进共用根 → 没装插件的 profile 也会列出它。
 * 「装了才有」这一条,必须由安装足迹自己兜住,而不是靠手写组合。
 *
 * ③ 怎么写:直接给基座那一行 `agent-presets` 覆盖 `config`,在它的 `roots` 里加上
 * 本 profile 的私有预设根。这是 `@deepseek-ai/dsh-web-app` 自己注释里写的用法:
 *   "This row only names the default and any deployment-added `roots`;
 *    no launcher patching is involved."
 * 一行搞定,没有第二个 `agentPresets` 服务提供者。
 *
 * ⚠️ **必须**逐字继承基座的 `config`:`default` 是 schema 里的 `z.string().required()`,
 * 按 id 覆盖 config 又是**整体替换**(app-boot 的 applyEntryPatches:逐键赋值,不深合并),
 * 只写自己想加的 `roots` 会把 `default` 抹掉,后果是整棵插件树加载失败:
 *   invalid config: $.default missing required value (at default)
 *
 * 受管段用 `dsh-dev-workflow:managed:begin/end` 哨兵括起,`--uninstall` 整段删除,
 * 文件里其余内容一个字节不动 —— 不会吃掉你手写的其它 patch 条目。
 *
 * ⚠️ 生效时机取决于 profile 的 `dsh.profile.patchReload`:web profile 是 `live`,
 * 改完 `cordis.patch.yml` 由 HMR 就地应用;`startup` 的 profile 才需要重启。
 *
 * 用法:
 *   node install.mjs                       # 铺进 $DSH_HOME/profiles/web
 *   node install.mjs --profile <dir>       # 铺进指定 profile
 *   node install.mjs --dry-run             # 只打印将要做什么
 *   node install.mjs --uninstall           # 撤掉受管段(包文件与预设本体不动)
 *   node install.mjs --take-over           # 接管旧的、手写的 dsh-dev-workflow insert 块
 *   node install.mjs --default-preset <id> # 覆盖受管段里继承来的 default 值
 *   node install.mjs --preset-source <dir> # 预设本体来源目录(默认 ./preset)
 */
/**
 * 把本包铺进一个 DSH profile(默认 `$DSH_HOME/profiles/web`),并把
 * dsh-dev-workflow 预设按 profile 接好线。
 *
 * 做三件事:
 *   ① 复制包文件到 `<profile>/node_modules/dsh-dev-workflow/`;
 *   ② dsh-dev-workflow 预设本体铺到 `<profile>/agent-presets/dsh-dev-workflow/`(已存在则不动;
 *      旧版本的总开关把它改名搬进过同根 `.disabled/`,这里顺手搬回来);
 *   ③ 在 profile 的 `cordis.patch.yml` 里写一段**受管段**,只声明「名册的 profile 私有根」。
 *
 * **不插插件行** —— 这是与旧版本最大的差别。本插件的七个工具与 25 份随包技能(api-architect
 * + 22 份角色联动技能 + 2 份全员引导技能)由**预设
 * 自己那一行**加载(`preset/dsh-dev-workflow/agent.cordis.yml` → `dsh-dev-workflow`,
 * main 指向 `lib/feature.js`):挂载发生在该预设的 standing scope 上,注册进那个预设的层,
 * 于是只有选中 dsh-dev-workflow 的会话才装得上。宿主平面再插一行(旧做法:常驻入口按开关
 * 挂载 / 卸下)等于把七个工具的 schema 塞给每一个会话。旧版本插过的那一行由下面的
 * `hasLegacyRow` / `--take-over` 负责摘掉。
 *
 * 为什么 ③ 不能省:名册的默认根 `$DSH_HOME/.agent-presets` 是**所有 profile 共用**
 * 的,而本插件是**按 profile 安装**的。两个方向都会漏:
 *   · 不挂名册根 → 装了插件的 profile 也看不到 dsh-dev-workflow;
 *   · 把预设铺进共用根 → 没装插件的 profile 也会列出它。
 * 「装了才有」这一条,必须由安装足迹自己兜住,而不是靠手写组合。
 *
 * ③ 怎么写:直接给基座那一行 `agent-presets` 覆盖 `config`,在它的 `roots` 里加上
 * 本 profile 的私有预设根。这是 `@deepseek-ai/dsh-web-app` 自己注释里写的用法:
 *   "This row only names the default and any deployment-added `roots`;
 *    no launcher patching is involved."
 * 一行搞定,没有第二个 `agentPresets` 服务提供者。
 *
 * ⚠️ **必须**逐字继承基座的 `config`:`default` 是 schema 里的 `z.string().required()`,
 * 按 id 覆盖 config 又是**整体替换**(app-boot 的 applyEntryPatches:逐键赋值,不深合并),
 * 只写自己想加的 `roots` 会把 `default` 抹掉,后果是整棵插件树加载失败:
 *   invalid config: $.default missing required value (at default)
 *
 * 受管段用 `dsh-dev-workflow:managed:begin/end` 哨兵括起,`--uninstall` 整段删除,
 * 文件里其余内容一个字节不动 —— 不会吃掉你手写的其它 patch 条目。
 *
 * ⚠️ 生效时机取决于 profile 的 `dsh.profile.patchReload`:web profile 是 `live`,
 * 改完 `cordis.patch.yml` 由 HMR 就地应用;`startup` 的 profile 才需要重启。
 *
 * ⚠️ **本文件只是 CLI。** 组合层文本的全部判定逻辑在 `lib/install-patch.mjs` ——
 * 那是**纯函数**、无副作用,所以能被直接 import 断言。
 * 在此之前逻辑长在本文件里,而本文件一被 import 就跑主流程 ⇒ 一条测试都写不了;
 * 实测证明,这个包里唯一会让宿主**起不来**的缺陷正好全在那些函数里。
 * 改逻辑请改 `lib/install-patch.mjs`,这里只留 argv、文件系统动作与输出。
 *
 * 用法:
 *   node install.mjs                       # 铺进 $DSH_HOME/profiles/web
 *   node install.mjs --profile <dir>       # 铺进指定 profile
 *   node install.mjs --dry-run             # 只打印将要做什么
 *   node install.mjs --uninstall           # 撤掉受管段(包文件与预设本体不动)
 *   node install.mjs --take-over           # 接管旧的、手写的 dsh-dev-workflow insert 块
 *   node install.mjs --default-preset <id> # 覆盖受管段里继承来的 default 值
 *   node install.mjs --preset-source <dir> # 预设本体来源目录(默认 ./preset)
 */
import fs from 'node:fs'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  BASE_BUNDLE,
  DIRS,
  DISABLED_DIR,
  FILES,
  PACKAGE_NAME,
  PRESET_DIR_NAME,
  PRESET_FILES,
  PRESET_ID,
  hasForeignAgentPresetsOverride,
  hasLegacyRow,
  readBaseAgentPresetsConfig,
  readJson,
  readText,
  renderManagedSection,
  stripLegacyRow,
  stripManagedSection,
  upsertManagedSection,
  yamlPath,
} from './lib/install-patch.mjs'

const SOURCE_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * 解析命令行。
 * @param {string[]} argv - process.argv.slice(2)。
 * @returns {{profile?: string, presetSource?: string, defaultPreset?: string, dryRun: boolean, uninstall: boolean, takeOver: boolean}} 选项。
 */
function parseArgs(argv) {
  const options = { profile: undefined, presetSource: undefined, defaultPreset: undefined, dryRun: false, uninstall: false, takeOver: false, refreshPreset: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--uninstall') options.uninstall = true
    else if (arg === '--take-over') options.takeOver = true
    else if (arg === '--refresh-preset') options.refreshPreset = true
    else if (arg === '--profile') { options.profile = argv[index + 1]; index += 1 }
    else if (arg.startsWith('--profile=')) options.profile = arg.slice('--profile='.length)
    else if (arg === '--preset-source') { options.presetSource = argv[index + 1]; index += 1 }
    else if (arg.startsWith('--preset-source=')) options.presetSource = arg.slice('--preset-source='.length)
    else if (arg === '--default-preset') { options.defaultPreset = argv[index + 1]; index += 1 }
    else if (arg.startsWith('--default-preset=')) options.defaultPreset = arg.slice('--default-preset='.length)
    else { console.error(`未知参数:${arg}`); process.exit(2) }
  }
  return options
}

/**
 * 递归复制目录(逐文件读写:cpSync 在 Windows 上会走 `\\?\` 扩展路径,某些目录会 EIO)。
 * @param {string} from - 源目录。
 * @param {string} to - 目标目录。
 * @returns {number} 复制的文件数。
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

// ── 主流程 ──────────────────────────────────────────────────────────────────

/**
 * 主流程。**只在被直接执行时调用**。
 *
 * 这个守卫是刻意加的:在此之前本文件一被 `import` 就会解析 argv、复制文件、必要时
 * `process.exit` —— 于是里面的函数一个都测不了,而"新 profile 装上即起不来"这类
 * 缺陷恰好长在那些函数里。现在逻辑搬去 `lib/install-patch.mjs`,这里只负责动作。
 * @returns {void}
 */
function main() {
  const options = parseArgs(process.argv.slice(2))
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profileDir = options.profile !== undefined ? resolve(options.profile) : join(home, 'profiles', 'web')
  const packageDir = join(profileDir, 'node_modules', PACKAGE_NAME)
  const patchFile = join(profileDir, 'cordis.patch.yml')
  const presetRoot = join(profileDir, PRESET_DIR_NAME)
  const presetDir = join(presetRoot, PRESET_ID)
  const presetSource = options.presetSource !== undefined ? resolve(options.presetSource) : join(SOURCE_DIR, 'preset')

  console.log(`profile      ${profileDir}`)
  console.log(`package dir  ${packageDir}`)
  console.log(`preset dir   ${presetDir}`)
  console.log(`patch file   ${patchFile}`)
  console.log(`mode         ${options.uninstall ? 'uninstall' : options.dryRun ? 'dry-run' : 'install'}`)

  if (!existsSync(profileDir)) {
    console.error(`\n✗ profile 目录不存在:${profileDir}`)
    process.exit(1)
  }

  const patchText = existsSync(patchFile) ? readText(patchFile) : ''

  // ── --uninstall:只撤受管段,包文件与预设本体都不动 ──────────────────────────
  if (options.uninstall) {
    const result = stripManagedSection(patchText)
    if (!result.removed) {
      console.log('• 组合里没有受管段,无需撤销')
    } else if (options.dryRun) {
      console.log('• 将删除受管段')
    } else {
      writeFileSync(`${patchFile}.uninstall-dsh-dev-workflow.bak`, patchText, 'utf8')
      const temporary = `${patchFile}.install.tmp`
      writeFileSync(temporary, result.text, 'utf8')
      renameSync(temporary, patchFile)
      console.log('✓ 已删除受管段(原文件备份为 .uninstall-dsh-dev-workflow.bak)')
    }
    if (hasLegacyRow(result.text)) {
      console.log('⚠️ 组合里还留着**手写**的 dsh-dev-workflow 行,请自行删除(本工具不猜形状)')
    }
    console.log('\nlive 重载的 profile(如 web)会就地生效;startup 的 profile 需重启 DSH。')
    process.exit(0)
  }

  // ── ① 铺包 ──────────────────────────────────────────────────────────────────
  if (options.dryRun) {
    console.log('• 将复制 lib/ 与 skills/ 及包内文档')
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

  // ── ② 铺预设本体(已存在则一字不动;旧开关藏在 `.disabled/` 的搬回来) ──────
  // 旧版本的总开关会把预设目录改名搬进同根 `.disabled/`。开关已经拆掉,所以这里顺手搬回来 ——
  // 否则从旧版本升级上来的 profile 会永远看不到 dsh-dev-workflow。只搬家,文件一个字节不动。
  const presetDisabledDir = join(presetRoot, DISABLED_DIR, PRESET_ID)
  if (!existsSync(presetDir) && existsSync(presetDisabledDir)) {
    if (options.dryRun) {
      console.log(`• 将把旧开关藏起来的预设搬回:${presetDisabledDir} → ${presetDir}`)
    } else {
      mkdirSync(presetRoot, { recursive: true })
      renameSync(presetDisabledDir, presetDir)
      console.log(`✓ 已把旧开关藏起来的预设搬回:${presetDir}`)
    }
  }
  /**
   * 预设本体:默认**已存在就一字不动**(那份文件是可以被人改的 —— 例如把 persona 换成
   * 自己的说法),但"不动"有个必须补上的副作用:包升级之后,**插件包换了、预设本体没换**,
   * 于是"随包发布的 persona / 那一行 config"永远到不了部署位置,而且没有任何地方能看出来。
   * 所以这里做三件事:
   *   · 内容与随包那份**不一致**时如实告警(告诉人差在哪、怎么刷新);
   *   · `--refresh-preset` 时才真覆盖(默认不覆盖用户的改动);
   *   · **两条路都先备份**。⚠️ 覆盖那条曾经只在日志里写"已备份"、代码里却没写 ——
   *     一句没兑现的承诺比不承诺更糟:人看到"原文件备份为 .bak"就不会再自己留一份。
   */
  const presetDiffers = () => {
    if (!existsSync(presetDir)) return []
    const changed = []
    for (const name of PRESET_FILES) {
      const from = join(presetSource, PRESET_ID, name)
      const to = join(presetDir, name)
      if (!existsSync(from)) continue
      const a = existsSync(to) ? readFileSync(to, 'utf8') : null
      if (a !== readFileSync(from, 'utf8')) changed.push(name)
    }
    return changed
  }
  /** 覆盖或告警**之前**先把当前这份留一份(只留第一次,别用第二次的运行结果盖掉原件)。 */
  const backupPresetBody = (names) => {
    if (options.dryRun) return []
    const made = []
    for (const name of names) {
      const backup = join(presetDir, `${name}.install-dsh-dev-workflow.bak`)
      if (existsSync(backup)) continue
      try {
        writeFileSync(backup, readFileSync(join(presetDir, name), 'utf8'))
        made.push(`${name}.install-dsh-dev-workflow.bak`)
      } catch { /* 备份失败不阻断覆盖,但下面会如实说 */ }
    }
    return made
  }

  if (existsSync(presetDir)) {
    const changed = presetDiffers()
    if (changed.length > 0 && options.refreshPreset) {
      if (options.dryRun) {
        console.log(`• 将用随包那份覆盖预设本体(--refresh-preset):${changed.join(', ')}`)
      } else {
        const made = backupPresetBody(changed)
        for (const name of changed) writeFileSync(join(presetDir, name), readFileSync(join(presetSource, PRESET_ID, name)))
        console.log(`✓ --refresh-preset:已用随包那份覆盖 ${changed.join(', ')}`
          + (made.length > 0 ? `(原文件备份为 ${made.join(', ')})` : '(原文件此前已备份过,未再覆盖备份)'))
      }
    } else if (changed.length > 0) {
      const made = backupPresetBody(changed)
      console.log(`⚠️ 预设本体与随包那份**不一致**:${changed.join(', ')}(已存在故未覆盖)`)
      console.log('   这意味着"随包发布的 persona / 那一行 config"没有生效。确认可以覆盖就重跑并加 --refresh-preset;')
      console.log(`   想保留你的改动,就把随包那份的差异手工并过去${made.length > 0 ? `(原文件已备份为 ${made.join(', ')})` : '(备份此前已存在,未再覆盖)'}。`)
    } else {
      console.log(`• 预设本体已存在且与随包一致:${presetDir}`)
    }
  } else if (!existsSync(join(presetSource, PRESET_ID))) {
    console.log(`⚠️ 没找到预设来源 ${join(presetSource, PRESET_ID)},跳过 —— 装了插件也看不到预设`)
  } else if (options.dryRun) {
    console.log(`• 将把预设本体铺到 ${presetDir}`)
  } else {
    mkdirSync(presetDir, { recursive: true })
    for (const name of PRESET_FILES) {
      const from = join(presetSource, PRESET_ID, name)
      if (existsSync(from)) writeFileSync(join(presetDir, name), readFileSync(from))
    }
    console.log(`✓ 已铺预设本体 → ${presetDir}`)
  }

  // ── ③ 组合层 ────────────────────────────────────────────────────────────────
  const manifestPath = join(profileDir, 'package.json')
  const bundles = existsSync(manifestPath)
    ? (readJson(manifestPath).dsh?.profile?.bundles ?? [])
    : []
  const inBundles = Array.isArray(bundles) && bundles.includes(PACKAGE_NAME)

  let working = patchText
  if (hasLegacyRow(working)) {
    if (!options.takeOver) {
      console.error('\n✗ 组合里还有一处**旧写法**的 dsh-dev-workflow 行(受管段之外)。')
      console.error('  本版本不再插宿主行:留着它会把七个工具与随包技能挂到**每一个**会话上,')
      console.error('  而不是只给 dsh-dev-workflow 预设的会话 —— 所以本工具不覆盖它。')
      console.error('  确认那处可以删除后,加 --take-over 让本工具接管;或自行删除后重跑。')
      process.exit(1)
    }
    const stripped = stripLegacyRow(working)
    if (!stripped.removed) {
      console.error('\n✗ 那个手写块的形状本工具不认识,请自行删除后重跑。')
      process.exit(1)
    }
    working = stripped.text
    console.log('• --take-over:已摘掉旧的手写 dsh-dev-workflow insert 块')
  }

  const base = readBaseAgentPresetsConfig(profileDir)
  const inherited = base.lines.length > 0
  if (!inherited && options.defaultPreset === undefined) {
    console.error(`\n✗ 没找到基座(${BASE_BUNDLE})里 agent-presets 行的 config,无法继承 default。`)
    console.error('  按 id 覆盖 config 是整体替换,漏掉必填的 default 会让整棵插件树加载失败。')
    console.error('  请用 --default-preset <预设id> 显式给出,或确认该 profile 确实加载了 web bundle。')
    process.exit(1)
  }
  const rendered = renderManagedSection({
    profileDir,
    baseConfig: inherited ? base.lines : [`default: ${options.defaultPreset}`],
    defaultPreset: options.defaultPreset,
  })
  const section = rendered.text
  const next = upsertManagedSection(working, section)

  console.log(`• 基座 config 来源:${inherited ? base.source : '(兜底:--default-preset)'}`)
  console.log(`• 受管段:${next.mode === 'replaced' ? '替换已有段' : '追加'}(只声明名册根,不插插件行)`)
  if (!rendered.addedRoot) {
    console.error('⚠️ 基座那一行的 config 里已经有 roots:,但它的形状本工具认不出来,')
    console.error('   所以**没有**把本 profile 的私有预设根写进去 —— 预设不会出现在名册里。')
    console.error('   请手工把这一条加进那行 config 的 roots 列表:')
    console.error(`     - path: ${yamlPath(join(profileDir, PRESET_DIR_NAME))}`)
    console.error('        trust: user')
  }
  if (inBundles) {
    console.log('• profile 的 bundles 里仍列着本包:包内 cordis.patch.yml 现在是空 patch,不会再插宿主行。')
  }
  if (hasForeignAgentPresetsOverride(working)) {
    console.log('⚠️ 受管段之外还有一处**你自己的** `- id: agent-presets` 覆盖。')
    console.log('   两处都按 id 覆盖同一行 config,谁在后谁生效 —— 建议删掉那处,只留本段。')
  }
  if (options.dryRun) {
    console.log('\n--- 将写入的受管段 ---------------------------------------------')
    process.stdout.write(section)
    console.log('----------------------------------------------------------------')
  } else {
    const backup = `${patchFile}.install-dsh-dev-workflow.bak`
    if (patchText !== '' && !existsSync(backup)) writeFileSync(backup, patchText, 'utf8')
    const temporary = `${patchFile}.install.tmp`
    writeFileSync(temporary, next.text, 'utf8')
    renameSync(temporary, patchFile)
    console.log(`✓ 已写入组合层${patchText === '' ? '' : '(原文件备份为 .install-dsh-dev-workflow.bak)'}`)
  }

  console.log('\nlive 重载的 profile(如 web)会就地生效;startup 的 profile 需重启 DSH。之后名册里')
  console.log('会出现 dsh-dev-workflow —— 且只在已经装了本插件的 profile 里。选中它的会话才装那七个')
  console.log('工具与随包技能(api-architect + 22 份角色技能 + 2 份全员引导技能):别的预设的会话不背这份 schema,设置里也没有总开关(已拆掉)。')
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) main()
