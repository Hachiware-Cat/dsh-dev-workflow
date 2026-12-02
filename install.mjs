/**
 * 把本包接进一个 DSH profile(默认 `$DSH_HOME/profiles/web`)。
 *
 * ── 声明式 preset 时代(此前是目录式 preset) ───────────────────────────────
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
 * `install_bundle` 才是官方路线,但它要跑 `pnpm add`。若本机 profile 的
 * `node_modules` 由旧版 pnpm 建、与 dsh 自带的 pnpm 不一致,会直接报
 *   ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF
 * (在 profile 目录跑一次 `pnpm install` 重建 modules 目录即可修好;版本号以实际为准)。
 * 修好之后可以改走 bundle:`plugin_manager install_bundle` 指向本包目录,
 * 再 `node install.mjs --uninstall` 撤掉这里的受管段 —— 两条路只需留一条。
 *
 * 生效时机:profile 的补丁层由 HMR 监听(桌面/Web 启动默认启用),改完就地生效,
 * 名册里出现 `dsh-dev-workflow` 预设;插件**源码** `lib/` 不在默认监听范围,改它要重启。
 *
 * 用法:
 *   node install.mjs                       # 接进 $DSH_HOME/profiles/web
 *   node install.mjs --profile web         # 裸名 = $DSH_HOME/profiles/web(与 README 一致)
 *   node install.mjs --profile <目录>       # 绝对/相对路径写法也可(与使用说明一致)
 *   node install.mjs --dry-run             # 只打印将要写什么,不动任何文件
 *   node install.mjs --uninstall           # 撤掉受管段(包文件与旧目录留档都不动)
 *   node install.mjs --keep-legacy-dir     # 不动 <profile>/agent-presets/ 旧痕迹
 *   node install.mjs --skip-copy           # 只写组合层,不重铺包文件
 */

import fs from 'node:fs'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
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
  sameDirectory,
  stripDeadRosterEntry,
  stripManagedSection,
  upsertManagedSection,
} from './lib/install-patch.mjs'

/** 本文件所在目录 = 包根。 */
const SOURCE_DIR = dirname(fileURLToPath(import.meta.url))

/** 递归复制的目录(相对包根)。`scripts/` 让副本里的 install.mjs 仍能做宿主版本自检
 *  (F-14 读 `scripts/host-version.mjs`);缺失时自检降级为 warn,不阻断安装。 */
const DIRS = ['lib', 'skills', 'examples', 'scripts']

/** 逐个复制的包根文件。只列运行时用得上的:`package.json` 是包元数据(0.0.4 起声明版本号;宿主版本门禁仍不声明),`cordis.patch.yml`
 *  是唯一组合行来源,几份 md 是随包文档,`install.mjs` 自己也要在副本里能跑。 */
const FILES = ['package.json', 'cordis.patch.yml', 'README.md', '使用说明.md', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md', 'LICENSE', 'install.mjs']

/** 写受管段时,附在注释头里的「为什么走物化这条路」。 */
const MATERIALIZE_REASON = [
  '',
  '为什么物化而不是 install_bundle:本 profile 的 node_modules 若由旧版 pnpm 建,',
  '新版 dsh 自带的 pnpm 可能以 ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF 失败。',
  '在 profile 目录跑一次 `pnpm install` 重建 modules 目录修好之后,可以改用',
  'plugin_manager install_bundle,再 `node install.mjs --uninstall` 撤掉本段。',
  '(版本号不再硬编码:以 `dsh --version` 与本机 profile 的 node_modules 实际为准。)',
]

/** runInstall 内部的「中止」信号:只携带退出码,由 runInstall 捕获后 `return code`。 */
class InstallAbort extends Error {
  constructor(code) {
    super(`install abort ${code}`)
    this.name = 'InstallAbort'
    this.code = code
  }
}

/**
 * 在 runInstall 内部中止安装 —— 等价于旧实现里的 `process.exit(code)`,但不结束进程。
 * @param {number} code - 要返回的退出码。
 * @throws {InstallAbort} 总是抛出,由 runInstall 转为返回值。
 */
function abortInstall(code) {
  throw new InstallAbort(code)
}

/**
 * 归一化日志口,让 runInstall 的进程内测试能逐行捕获输出:
 *   · 不传 → `console.log` / `console.error`;
 *   · 传函数 → 该函数同时接收 stdout 与 stderr(测试最省事);
 *   · 传 `{log, error, write}` 对象 → 缺省项回落 console。
 * `write` 只用于逐字输出受管段预览(默认借用 `log`,去掉末尾换行以保持 console.log 的语义)。
 * @param {Function|{log?: Function, error?: Function, write?: Function}} [log] - 注入的日志口。
 * @returns {{log: Function, error: Function, write: Function}} 三个输出函数。
 */
function normalizeLog(log) {
  if (typeof log === 'function') {
    return {
      log: (...args) => log(...args),
      error: (...args) => log(...args),
      write: (text) => log(String(text).replace(/\n$/, '')),
    }
  }
  const source = log !== null && typeof log === 'object' ? log : {}
  const logFn = typeof source.log === 'function' ? source.log : console.log
  const errorFn = typeof source.error === 'function' ? source.error : console.error
  return {
    log: (...args) => logFn(...args),
    error: (...args) => errorFn(...args),
    write: typeof source.write === 'function'
      ? (text) => source.write(String(text))
      : (text) => logFn(String(text).replace(/\n$/, '')),
  }
}

/**
 * 解析命令行。
 * @param {string[]} argv - 命令行参数(生产为 process.argv.slice(2))。
 * @param {{error: Function}} log - 归一化日志口(参数错误走 error)。
 * @returns {{profile?: string, dryRun: boolean, uninstall: boolean, keepLegacyDir: boolean, skipCopy: boolean}} 选项。
 * @throws {InstallAbort} 参数错误时抛出,退出码 2。
 */
function parseArgs(argv, log) {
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
      log.error(`✗ ${arg} 在声明式 preset 下已无意义:${removed[arg]}`)
      abortInstall(2)
    } else {
      log.error(`未知参数:${arg}`)
      abortInstall(2)
    }
  }
  return options
}

/** 现在的时间戳,给旧目录留档与临时名用。 */
function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/** 唯一的随机/时间后缀,避免同一秒内两次运行撞名。 */
function uniqueSuffix() {
  return `${stamp()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`
}

/**
 * 解析 `--profile` 的两种写法(README 与使用说明此前各写一种,这里是统一入口):
 *   · 不含路径分隔符的裸名(`web`)→ `$DSH_HOME/profiles/web`(profile 名);
 *   · 其余(绝对路径 / 相对路径 / 含分隔符)→ 按路径 resolve。
 * 裸名但 `$DSH_HOME/profiles/<name>` 不存在时,保留名字语义以便报错信息点出期望路径。
 * 导出供测试:命令行语义是安装器最容易漂移的一处。
 * @param {string} value - 命令行给的值。
 * @param {string} home - `$DSH_HOME`。
 * @returns {string} profile 目录绝对路径。
 */
export function resolveProfileOption(value, home) {
  const raw = String(value)
  const looksLikePath = isAbsolute(raw) || raw === '.' || raw === '..'
    || raw.includes('/') || raw.includes('\\')
  if (looksLikePath) return resolve(raw)
  return join(home, 'profiles', raw)
}

/**
 * 默认 profile(P-02):`$DSH_PROFILE` 优先,其次 `web`。
 * 支持裸名与路径两种写法(与 `--profile` 同口径);空值视为未设置。
 * 导出供测试:`DSH_PROFILE` 的语义不能在两条入口上漂移。
 */
export function resolveDefaultProfile(env, home) {
  const e = env || {}
  const raw = String(e.DSH_PROFILE === undefined || e.DSH_PROFILE === null ? '' : e.DSH_PROFILE).trim()
  return resolveProfileOption(raw === '' ? 'web' : raw, home)
}

/**
 * 同源守卫:目标目录若就是本包自身(link/junction 安装),复制会变成
 * `copyDir(源, 源)` 的无限递归 —— 直接拒绝并给出照做得到的出路。
 * @param {string} sourceDir - 包根目录(生产默认本文件所在目录)。
 * @param {string} targetDir - `<profile>/node_modules/dsh-dev-workflow`。
 * @param {{error: Function}} log - 归一化日志口。
 * @throws {InstallAbort} 同源时抛出,退出码 2。
 */
function guardSelfCopy(sourceDir, targetDir, log) {
  if (!sameDirectory(sourceDir, targetDir)) return
  log.error('\n✗ 拒绝复制:目标目录就是本包自身(该 profile 已通过 bundle / link 安装)')
  log.error(`   包目录:${sourceDir}`)
  log.error(`   目标  :${targetDir}(realpath 与包目录相同)`)
  log.error('   现在再跑物化安装会变成"包复制到自己",必须停手。可选做法:')
  log.error('     · 已是 bundle 路线:什么都不用做;要刷新组合层用 --skip-copy --dry-run 先看,再 --skip-copy 落组合层;')
  log.error('     · 想换成物化路线:先在 profile 里 dsh plugin remove dsh-dev-workflow(或删掉该 link),再重跑本脚本;')
  log.error('     · 只想撤受管段:node install.mjs --uninstall')
  abortInstall(2)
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

/** 一份目录树里的文件数(只用于复制后的完整性自证)。 */
function countFiles(dir) {
  let count = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFiles(join(dir, entry.name))
    else count += 1
  }
  return count
}

/**
 * 本包将复制的文件总数(DIRS + FILES)。导出供 `test/install.test.mjs` 的复制完整性校验。
 * @param {string} [rootDir] - 包根目录(默认 SOURCE_DIR;测试注入临时根时显式传)。
 * @returns {number} 文件总数。
 */
export function expectedCopyCount(rootDir) {
  const root = rootDir === undefined || rootDir === null ? SOURCE_DIR : resolve(String(rootDir))
  let count = 0
  for (const dir of DIRS) {
    const full = join(root, dir)
    if (existsSync(full)) count += countFiles(full)
  }
  for (const file of FILES) if (existsSync(join(root, file))) count += 1
  return count
}

/**
 * 原子式铺包:先复制到同级临时目录,再整体换入,失败不留半成品。
 * 目标已存在时先改名留档、成功后才删;失败则回滚。
 * 导出供测试的沙箱后备路径(禁子进程的环境里直接调用纯逻辑)。
 * @param {string} targetDir - `<profile>/node_modules/dsh-dev-workflow`。
 * @param {object} [options] - 选项。
 * @param {boolean} [options.keepPrevious] - 保留旧包留档(调用方写组合层失败时回滚用)。
 * @param {string} [options.root] - 包根目录(默认 SOURCE_DIR;只给测试注入用)。
 * @returns {number|{copied: number, previous: string}} 文件数;keepPrevious 时为带留档路径的对象。
 */
export function copyPackage(targetDir, options) {
  const opts = options || {}
  const root = opts.root === undefined || opts.root === null ? SOURCE_DIR : resolve(String(opts.root))
  const parent = dirname(targetDir)
  mkdirSync(parent, { recursive: true })
  const temporary = `${targetDir}.install-tmp-${uniqueSuffix()}`
  let copied = 0
  let previousKept = ''
  try {
    for (const dir of DIRS) {
      const from = join(root, dir)
      if (existsSync(from)) copied += copyDir(from, join(temporary, dir))
    }
    for (const file of FILES) {
      const from = join(root, file)
      if (existsSync(from)) {
        writeFileSync(join(temporary, file), readFileSync(from))
        copied += 1
      }
    }
    const expected = expectedCopyCount(root)
    if (copied !== expected || copied === 0) {
      throw new Error(`复制文件数不符:实际 ${copied},应为 ${expected}`)
    }
    let previous = ''
    if (existsSync(targetDir)) {
      previous = `${targetDir}.install-old-${uniqueSuffix()}`
      renameSync(targetDir, previous)
    }
    try {
      renameSync(temporary, targetDir)
    } catch (error) {
      if (previous !== '') renameSync(previous, targetDir)
      throw error
    }
    if (previous !== '') {
      // P-02:调用方要"组合层写失败就回滚整包"时保留旧目录;否则照旧立即删。
      if (opts.keepPrevious === true) previousKept = previous
      else fs.rmSync(previous, { recursive: true, force: true })
    }
  } catch (error) {
    try { fs.rmSync(temporary, { recursive: true, force: true }) } catch { /* ignore */ }
    throw error
  }
  return opts.keepPrevious === true ? { copied, previous: previousKept } : copied
}

/**
 * 写文件:先写临时文件再改名,并覆盖保存**最近一次写入前**的内容作为备份。
 * (旧实现只保留第一次的备份,反复失败后无法回滚到上一次的状态。)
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
    writeFileSync(candidate, readFileSync(file))
    backup = candidate
  }
  const temporary = `${file}.install-${process.pid}.tmp`
  writeFileSync(temporary, text, 'utf8')
  try {
    renameSync(temporary, file)
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }) } catch { /* ignore */ }
    throw error
  }
  return backup
}

/**
 * F-14 宿主版本自检:**安装前**读宿主版本;包声明了 `engines.dsh` 才比较(本包已不声明,等于跳过)。
 *
 * 口径(report findings-09 修正版):安装器**只做安装前预检**。真正的门禁在宿主侧:
 *   · bundle 路线:宿主加载 profile 时按 `engines.dsh` 拒绝不兼容 bundle;
 *   · 物化路线:预设挂载时由 preset registry 过兼容性判定,不兼容行被 disabled(不会静默运行)。
 * 所以这里不替代宿主门禁,只是让"版本不符"在**装之前**就能看见。
 *
 * 读不到宿主版本时 **warn 不阻断**(换机/CI/未装桌面版都是合法场景);
 * 读得到且不满足 → 调用方 exit 2。
 *
 * @param {string} enginesRange - `package.json.engines.dsh`(空串 = 不检查)。
 * @param {object} [env] - 环境变量(默认 `process.env`;测试注入 `DSH_APP_ASAR`)。
 * @returns {Promise<{status:'ok'|'mismatch'|'unknown', host:string, range:string, reason:string, source:string, path:string}>} 判定。
 */
export async function hostVersionSelfCheck(enginesRange, env) {
  const range = String(enginesRange || '').trim()
  let helper = null
  try {
    helper = await import('./scripts/host-version.mjs')
  } catch (error) {
    return {
      status: 'unknown', host: '', range, source: '',
      reason: `随包脚本 scripts/host-version.mjs 不可用(${(error && error.message) || error})`,
      path: '',
    }
  }
  const info = helper.detectHostVersion(env || process.env)
  if (!info || info.version === '') {
    return {
      status: 'unknown', host: '', range,
      reason: (info && info.reason) || '读不到宿主版本',
      source: (info && info.source) || '',
      path: (info && info.path) || '',
    }
  }
  if (range === '') {
    return { status: 'ok', host: info.version, range, reason: '', source: info.source, path: info.path }
  }
  if (!helper.satisfiesRange(info.version, range)) {
    return {
      status: 'mismatch', host: info.version, range, reason: '',
      source: info.source, path: info.path,
    }
  }
  return { status: 'ok', host: info.version, range, reason: '', source: info.source, path: info.path }
}

/**
 * 安装器主流程(**进程内可测**)。**不调用 `process.exit`**:
 * 所有旧 `process.exit(N)` 都改成 `return N`;`main` 只把它写进 `process.exitCode`。
 *
 * 退出码语义(与旧 CLI 逐条一致):
 *   0 = 成功(--uninstall 成功、--dry-run 预览成功同样为 0);
 *   1 = profile/包文件缺失、包根补丁层不合法、写入前自证失败、铺包失败、组合层写入失败,
 *       以及未预期异常(旧实现 catch 后 exit 1);
 *   2 = 参数错误、同源复制被拒、宿主版本不满足 engines.dsh。
 *
 * @param {object} [options] - 注入点;生产不传任何参数即可。
 * @param {string[]} [options.argv] - 命令行参数(默认 `process.argv.slice(2)`)。
 * @param {object} [options.env] - 环境变量(默认 `process.env`)。
 * @param {Function|{log?: Function, error?: Function, write?: Function}} [options.log] -
 *   日志口(默认 console;传函数时该函数同时接收 stdout / stderr)。
 * @param {string} [options.cwd] - 包根目录(默认本文件所在目录 SOURCE_DIR;给测试注入用)。
 * @returns {Promise<number>} 退出码;不抛异常、不结束进程。
 */
export async function runInstall(options = {}) {
  const opts = options || {}
  const log = normalizeLog(opts.log)
  const env = opts.env === undefined || opts.env === null ? process.env : opts.env
  const argv = Array.isArray(opts.argv) ? opts.argv : process.argv.slice(2)
  const root = opts.cwd === undefined || opts.cwd === null ? SOURCE_DIR : resolve(String(opts.cwd))
  try {
    return await installMain({ argv, env, root, log })
  } catch (error) {
    if (error instanceof InstallAbort) return error.code
    log.error(`\n✗ 安装器异常退出:${(error && error.stack) || error}`)
    return 1
  }
}

/**
 * runInstall 的流程本体:只负责 argv、文件系统动作与输出。
 * @param {object} context - runInstall 归一化后的上下文。
 * @param {string[]} context.argv - 命令行参数。
 * @param {object} context.env - 环境变量。
 * @param {string} context.root - 包根目录(生产 = SOURCE_DIR)。
 * @param {{log: Function, error: Function, write: Function}} context.log - 日志口。
 * @returns {Promise<number>} 退出码(0/1/2)。
 */
async function installMain({ argv, env, root, log }) {
  const options = parseArgs(argv, log)
  const home = env.DSH_HOME ?? join(homedir(), '.dsh')
  const profileDir = options.profile !== undefined
    ? resolveProfileOption(options.profile, home)
    : resolveDefaultProfile(env, home)
  const packageDir = join(profileDir, 'node_modules', PACKAGE_NAME)
  const patchFile = join(profileDir, PROFILE_PATCH_FILENAME)
  const presetRoot = join(profileDir, PRESET_DIR_NAME)
  const legacyPresetDir = join(presetRoot, PRESET_ID)
  const packagePatchFile = join(root, 'cordis.patch.yml')

  log.log(`profile      ${profileDir}`)
  log.log(`package dir  ${packageDir}`)
  log.log(`patch file   ${patchFile}`)
  log.log(`mode         ${options.uninstall ? 'uninstall' : options.dryRun ? 'dry-run' : 'install'}`)

  if (!existsSync(profileDir)) {
    log.error(`\n✗ profile 目录不存在:${profileDir}`)
    return 1
  }
  if (!existsSync(packagePatchFile)) {
    log.error(`\n✗ 找不到包根 cordis.patch.yml:${packagePatchFile}`)
    return 1
  }
  const packagePatchText = readText(packagePatchFile).replace(/\r\n/g, '\n')
  if (listEntryIds(packagePatchText).length !== 0) {
    log.error('\n✗ 包根 cordis.patch.yml 应该是**补丁层**(顶层 `- insert:`),不是条目列表')
    return 1
  }
  const declaresPreset = new RegExp(`^\\s*-\\s*id:\\s*${PRESET_ROW_ID}\\s*$`, 'm').test(packagePatchText)
  if (!declaresPreset) {
    log.error(`\n✗ 包根 cordis.patch.yml 里没有 ${PRESET_ROW_ID} 那一行 —— 物化它等于什么都没装`)
    return 1
  }

  const packageJson = readJson(join(root, 'package.json'))

  // ── F-14 宿主版本自检(安装前预检;--dry-run 同样出结论) ────────────────────
  // 口径:安装器**只做安装前预检**。真正的门禁在宿主:bundle 路线加载时按 engines.dsh
  // 拒绝不兼容包;物化路线的预设行在挂载时由 preset registry 过兼容性判定(不兼容被
  // disabled,不会静默运行)。读不到宿主版本 → warn 不阻断(换机/CI 合法)。
  const enginesDsh = packageJson.engines && packageJson.engines.dsh ? String(packageJson.engines.dsh) : ''
  const hostCheck = await hostVersionSelfCheck(enginesDsh, env)
  if (hostCheck.status === 'mismatch') {
    log.error(`\n✗ 宿主版本不满足 engines.dsh:宿主 ${hostCheck.host} / 要求 ${hostCheck.range}`)
    log.error(`  宿主路径:${hostCheck.path || '(未知)'}(${hostCheck.source || '未知来源'})`)
    log.error('  这条插件版本无法在这个宿主上正常加载。出路:')
    log.error('    · 升级 DeepSeek Harness(桌面版/CLI)到满足 engines.dsh 的版本后重跑;')
    log.error(`    · 或改装与宿主 ${hostCheck.host} 匹配的 dsh-dev-workflow 版本;`)
    log.error('    · 只想看将写什么可用 --dry-run(同一个自检也会跑,且不写任何文件)。')
    return 2
  }
  if (hostCheck.status === 'ok') {
    const hostNote = hostCheck.path ? `(${hostCheck.source})` : ''
    log.log(hostCheck.range === ''
      ? `• 宿主版本自检 ✓ 宿主 ${hostCheck.host}${hostNote}(本包未声明 engines.dsh,只报告宿主版本)`
      : `• 宿主版本自检 ✓ 宿主 ${hostCheck.host} 满足 engines.dsh=${hostCheck.range}${hostNote}`)
  } else {
    log.log(`• 宿主版本自检 ⚠️ 跳过:${hostCheck.reason}(不阻断安装)`)
  }

  const patchText = existsSync(patchFile) ? readText(patchFile) : ''

  // ── --uninstall:只撤受管段 ────────────────────────────────────────────────
  if (options.uninstall) {
    const result = stripManagedSection(patchText)
    if (!result.removed) {
      log.log('• 组合里没有受管段,无需撤销')
    } else {
      const backup = writeAtomic(patchFile, result.text, '.uninstall-dsh-dev-workflow.bak', options.dryRun)
      log.log(options.dryRun
        ? '• 将删除受管段'
        : `✓ 已删除受管段${backup === '' ? '' : `(原文件备份为 ${backup.replace(`${profileDir}\\`, '')})`}`)
    }
    if (hasDeadRosterRow(result.text)) {
      log.log('⚠️ 组合里还留着一处 `- id: agent-presets` 覆盖 —— 那一行在新版本里不存在,')
      log.log('   建议删掉(重跑本脚本的 install 模式会自动摘掉它)。')
    }
    log.log('\n⚠️ 撤掉受管段之后,名册里就不再出现 dsh-dev-workflow 预设了。')
    log.log('   要用 bundle 路线就接着执行:plugin_manager install_bundle(target = 本包目录)。')
    return 0
  }

  const beforeIds = listEntryIds(patchText)

  // ── ① 先算组合层:清理旧痕迹 + 物化 preset + 落盘前自证 ─────────────────────
  // P-02:渲染与自证都只读,放在**铺包之前** —— 自证失败时 profile 一个字节都没改,
  // 文案"profile 未改动"才与事实一致。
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
    log.log('• 摘掉本插件旧的受管段(哨兵 + 说明头 + 那一条 - insert:)')
    log.log(`  段内保留的其它条目 ${own.keptIds.length} 条:${own.keptIds.join(', ') || '(无)'}`)
  } else {
    log.log('• 组合里没有本插件的受管段')
  }
  if (dead.removed) {
    log.log(`• 摘掉旧版本的死行:${DEAD_ROSTER_ROW_ID}(新版本的名册行已改名 agent-preset-registry)`)
  }

  const section = renderPresetSection(packagePatchText, { reason: MATERIALIZE_REASON.join('\n') })
  const next = upsertManagedSection(working, section.text)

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
  // 幂等自证:对将要写出的文件立刻做一次 strip→render,结果必须逐字不变。
  // 这是旧实现的盲区 —— 受管段里包根正文的顶格注释会被 strip 落下,重跑
  // 每次追加一份,自证却全部通过(见 findings-03 P2-12)。
  const roundTrip = upsertManagedSection(stripManagedSection(next.text).text, section.text)
  if (roundTrip.text !== next.text) problems.push('受管段重跑不稳定:strip→render 后文件内容发生变化(幂等失败)')
  if (problems.length > 0) {
    log.error('\n✗ 写入前的自证未通过,已**放弃写入**(profile 未改动):')
    for (const problem of problems) log.error(`   · ${problem}`)
    return 1
  }

  // ── ② 铺包(事务化:P-02) ────────────────────────────────────────────────────
  // 新包先落到临时目录再整体换入;旧包留档到组合层写成功之后才删。
  let packageRollback = ''
  let copiedPackage = false
  if (options.skipCopy) {
    log.log('• 跳过铺包(--skip-copy)')
  } else if (options.dryRun) {
    if (sameDirectory(root, packageDir)) {
      log.log('⚠️ 目标目录就是本包自身(link/junction 安装):真跑 install 会被拒(同源复制);dry-run 仅预览组合层')
    }
    log.log(`• 将复制 ${DIRS.join('/')} 与包根文件到 ${packageDir}`)
  } else {
    guardSelfCopy(root, packageDir, log)
    try {
      const result = copyPackage(packageDir, { keepPrevious: true, root })
      copiedPackage = true
      packageRollback = String((result && result.previous) || '')
      const versionNote = packageJson.version ? `(版本 ${packageJson.version})` : ''
      log.log(`✓ 已原子式复制 ${(result && result.copied) || 0} 个文件${versionNote}→ ${packageDir}`)
    } catch (error) {
      log.error(`\n✗ 铺包失败(组合层未改动):${(error && error.message) || error}`)
      return 1
    }
  }

  log.log(`• 受管段:${next.mode === 'replaced' ? '替换已有段' : '追加'}(声明 ${PRESET_ROW_ID},正文取自包根 cordis.patch.yml)`)
  if (options.dryRun) {
    log.log('\n--- 将写入的受管段 ---------------------------------------------')
    log.write(section.text)
    log.log('----------------------------------------------------------------')
    log.log(`\n(preview)组合层将含 ${afterIds.length} 条顶层条目:${afterIds.join(', ')}`)
  } else {
    try {
      const backup = writeAtomic(patchFile, next.text, '.install-dsh-dev-workflow.bak', false)
      log.log(`✓ 已写入组合层${backup === '' ? '(原文件此前已备份过)' : `(原文件备份为 ${backup.replace(`${profileDir}\\`, '')})`}`)
      // 组合层成功 → 才把旧包留档删掉;失败则回滚整包(见 catch)。
      if (packageRollback !== '') {
        try { fs.rmSync(packageRollback, { recursive: true, force: true }) } catch { /* 留档删不掉不影响安装 */ }
        packageRollback = ''
      }
    } catch (error) {
      let rolled = '未改动'
      if (copiedPackage) {
        try {
          fs.rmSync(packageDir, { recursive: true, force: true })
          if (packageRollback !== '') {
            renameSync(packageRollback, packageDir)
            packageRollback = ''
            rolled = '已回滚到旧包版本'
          } else {
            rolled = '已删除本次铺的包(此前无旧包)'
          }
        } catch { rolled = '回滚失败(需要人工处理)' }
      }
      log.error(`\n✗ 组合层写入失败:${(error && error.message) || error}`)
      log.error(`   profile 包目录:${rolled};组合层文件保持安装前内容(写入走临时文件+改名)`)
      return 1
    }
  }

  // ── ⑤ 旧 preset 目录留档(现在没有任何代码读它) ─────────────────────────────
  if (existsSync(legacyPresetDir)) {
    const archived = `${legacyPresetDir}.legacy-${stamp()}`
    if (options.keepLegacyDir) {
      log.log(`• 保留旧 preset 目录(--keep-legacy-dir):${legacyPresetDir}`)
    } else if (options.dryRun) {
      log.log(`• 将把没人读的旧 preset 目录改名留档:${legacyPresetDir} → ${archived}`)
    } else {
      renameSync(legacyPresetDir, archived)
      log.log(`✓ 旧 preset 目录已改名留档(可自行删除):${archived}`)
    }
  } else {
    log.log('• 没有旧 preset 目录需要留档')
  }

  log.log('\n组合层写入后由 HMR 监听生效(桌面/Web 的 profile 补丁层会热重载;源码 lib/ 不在默认监听范围)之后:')
  log.log(`  1. 新建会话时名册里会出现「工作流模式」(id = ${PRESET_ID});`)
  log.log('  2. 选中它的会话才装得上本插件的工具与 24 份随包技能,别的预设一个字节都不装;')
  log.log(`  3. 验证**预设可用**:新建会话的预设名册/设置里那张卡片不应有「加载失败」红字;再跑一次 \`node scripts/check-host-contract.mjs\`,退出码 0 = 行列表与宿主 standard 一致。`)
  log.log(`     注意:plugin_manager list_plugins 里 include:preset-${PRESET_ID} 的 fiberPhase=active 只说明**声明行**挂上了,预设内部挂载失败不会改变它,别当验证。\n`)
  log.log('  4. 在「工作流模式」会话的第一条消息里贴这句(整段可复制):')
  log.log('     relay action=kickoff goal="用一句话写清要做什么"')
  log.log('     之后照回执走;改 lib/ 源码后必须重启 DSH(只有 profile 补丁层走 HMR)。')
  log.log('\n修好 profile 的 pnpm(在 profile 目录跑一次 `pnpm install`)之后,可以改走官方路线:')
  log.log(`  plugin_manager install_bundle(target = ${root})  →  node install.mjs --uninstall`)
  if (!options.dryRun && patchText === '') log.log(`\n(原组合层为空,已写成:${EMPTY_PATCH.trim()})`)
  return 0
}

/** CLI 入口:只把 runInstall 的返回值写进 `process.exitCode`(不 process.exit)。 */
async function main() {
  const code = await runInstall()
  process.exitCode = code
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) {
  // runInstall 内部已兜住所有异常并返回退出码,这里只是最后一道保险。
  main().catch((error) => {
    console.error(`\n✗ 安装器异常退出:${(error && error.stack) || error}`)
    process.exitCode = 1
  })
}
