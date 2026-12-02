#!/usr/bin/env node
/**
 * dsh-dev-workflow — 宿主契约检查(只读,无 git、无网络;YAML 解析用插件自带的 `yaml`)。
 *
 * 用途(task-9 / findings-04):插件 `cordis.patch.yml` 的预设行列表是**宿主 standard 预设的
 * 快照**,DSH 升级会改 standard 预设。本脚本从**运行中的桌面端 app.asar** 里读 rc.x 的
 * `@deepseek-ai/dsh-web-app/presets/standard.patch.yml`,与插件快照逐行对比,并检查:
 *   · 快照里引用的包**及其导出子路径**在 asar 里是否存在(0.2.2-rc.5 删掉
 *     `@deepseek-ai/dsh-tool-subagent-control/list-agents` 子路径后,整条预设判 broken);
 *   · `dsh-subagent` / `dsh-agent-team` 的静态 API 形状(行级对齐不够的教训)。
 *
 *   node scripts/check-host-contract.mjs                    # 默认优先用**当前运行中的宿主**
 *   node scripts/check-host-contract.mjs --app <asar>       # 显式指定 app.asar(空格形式)
 *   node scripts/check-host-contract.mjs --app=<asar>       # 显式指定 app.asar(= 形式)
 *   node scripts/check-host-contract.mjs --require          # CI/门禁:无法检查就 exit 2
 *
 * 参数纪律(B-11 / P-01):
 *   · `--app` 只认**紧随其后的路径**或 `--app=<path>`;`--app` 后没有值、或后面跟的是另一个
 *     旗标(如 `--app --require`)时**报错并 exit 2**。缺值/路径不存在时**不回落到默认安装路径**
 *     —— 曾因只认 `--app=<path>` 而静默去查 0.2.2 安装版,给出过“假 OK”。
 *
 * `--require` 语义:
 *   · 找不到 asar / 宿主预设 / 形状检查源时 exit 2(无法检查),不再 `[SKIP]` + exit 0;
 *   · 契约不匹配仍 exit 1;
 *   · 不带 `--require` 且找不到宿主时保留 `[SKIP]` + exit 0,但明确打印“未检查 ≠ 通过”。
 *
 * 默认候选顺序:DSH_APP_ASAR → 由 DSH_INSTALL_DIR 推出的运行中宿主 → 安装目录的
 * app.asar(%LOCALAPPDATA%/Programs/DeepSeek Harness)→ F:/AI/dsh/dsh-desktop 的开发构建。
 * ⚠️ 顺序有讲究:开发构建可能比安装版旧,拿它对比会给出假 OK(曾因此漏掉 0.2.2-rc.5 的
 * `list-agents` 子路径删除,那时 snapshot 对旧构建仍然“一致”)。
 *
 * 允许的差异(设计上就应该不同):
 *   · persona 行的 `config.suffix`(本预设自己的后缀);
 *   · 末行 `dsh-dev-workflow`(插件自己);
 *   · 行顺序(不比较)。
 *
 * 0.0.4 起额外做**服务 API 形状**检查(行级对齐不够的教训):
 *   · `dsh-subagent` 的 `SubagentStartRequest` 是否仍把 `parent`/`prompt` 放顶层;
 *   · `dsh-agent-team` 是否仍是任务板(不是旧 mailbox 的 spawnTeammate/tryMembership)。
 *   0.2.2-rc.5 上这两项都通过;任何一项漂移都意味着 relay_spawn/任务板会坏,
 *   即使预设行逐行一致、预设卡片也不报“加载失败”。**宿主源读不到时不算通过**:
 *   `--require` 下 exit 2,否则显式 `[WARN] 未检查 ≠ 通过`。
 *
 * 退出码:0 = 匹配(或未带 --require 时因缺宿主而跳过)/ 1 = 不匹配 / 2 = 无法检查
 *   (含:参数错误、--app 路径不存在、--require 缺 asar/预设/形状源、yaml 依赖缺失)。
 * 只读:本脚本不写入任何文件、不调用 git、不访问网络。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { closeAsar, openAsar, readAsarFile, runningHostAsar } from './asar-read.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = path.resolve(HERE, '..')
export const PLUGIN_PATCH = path.join(PLUGIN_ROOT, 'cordis.patch.yml')
export const PLUGIN_PKG = path.join(PLUGIN_ROOT, 'package.json')

/** 退出码语义(与文件头一致)。 */
export const EXIT = Object.freeze({ OK: 0, MISMATCH: 1, CANNOT_CHECK: 2 })

/** 开发构建的兜底 asar;排在运行中宿主/安装版之后,避免旧构建给假 OK。 */
const DEV_BUILD_ASAR = 'F:/AI/dsh/dsh-desktop/resources/app.asar'

/** 形状检查依赖的宿主源(缺了就无法校验 API 形状)。 */
const SUBAGENT_TYPES = 'dsh/node_modules/@deepseek-ai/dsh-subagent/src/types.ts'
const AGENT_TEAM_SOURCE = 'dsh/node_modules/@deepseek-ai/dsh-agent-team/src/index.ts'

/** 历史事故点:子路径被宿主删除会让引用它的预设整条 broken。只报告,不硬判失败。 */
const HISTORICAL_SUBPATHS = [
  '@deepseek-ai/dsh-tool-subagent-control/list-agents',
]

/** 参数错误(应 exit 2,不打印裸栈)。 */
export class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

/** YAML 依赖缺失(应 exit 2 并给出安装提示,不打印裸栈)。 */
export class YamlUnavailableError extends Error {
  constructor(message) {
    super(message)
    this.name = 'YamlUnavailableError'
  }
}

export function usageText() {
  return [
    '用法: node scripts/check-host-contract.mjs [--app <app.asar>] [--require]',
    '  --app <path>   显式指定宿主 app.asar(也支持 --app=<path>;缺值/路径不存在时 exit 2)',
    '  --require      CI/门禁:找不到宿主/宿主预设/形状源时 exit 2(无法检查)',
    '  -h, --help     显示本帮助',
  ].join('\n')
}

/**
 * 解析命令行参数。
 * @param {string[]} argv - 不含 node/脚本名的参数。
 * @returns {{appPath:string, requireHost:boolean, help:boolean}}
 * @throws {UsageError} 缺少 `--app` 值、空值、未知参数时。
 */
export function parseArgs(argv) {
  const out = { appPath: '', requireHost: false, help: false }
  const args = Array.isArray(argv) ? argv : []
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index])
    if (arg === '--app') {
      const next = args[index + 1]
      // 不把下一个旗标/空串当路径吞掉,也不静默回落到默认安装路径。
      if (next === undefined || String(next).trim() === '' || String(next).startsWith('-')) {
        throw new UsageError('--app 缺少路径值(用法: --app <path> 或 --app=<path>;下一个参数不能被当作路径)')
      }
      out.appPath = String(next)
      index += 1
      continue
    }
    if (arg.startsWith('--app=')) {
      const value = arg.slice('--app='.length)
      if (value === '') throw new UsageError('--app= 后缺少路径值(用法: --app <path> 或 --app=<path>)')
      out.appPath = value
      continue
    }
    if (arg === '--require') {
      out.requireHost = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      out.help = true
      continue
    }
    throw new UsageError(`未知参数: ${arg}(见 --help)`)
  }
  return out
}

/**
 * 默认宿主候选(顺序即优先级;运行中宿主优先,开发构建最后)。
 * @param {object} [env] - 环境变量对象(默认 process.env,便于测试注入)。
 * @returns {string[]} 非空候选路径。
 */
export function hostAsarCandidates(env = process.env) {
  const environment = env || {}
  const candidates = [
    String(environment.DSH_APP_ASAR || ''),
    runningHostAsar(environment),
    environment.LOCALAPPDATA
      ? path.join(environment.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar')
      : '',
    DEV_BUILD_ASAR,
  ]
  return candidates.filter((candidate) => candidate !== '')
}

/**
 * 决定要检查哪个 asar。
 * @param {{appPath?:string, candidates?:string[]}} [input]
 * @returns {{asar:string, source:'--app'|'default', reason:string}}
 *   显式 `--app` 路径不存在时只返回原因,**不回落**到 candidates。
 */
export function resolveHostAsar({ appPath = '', candidates = [] } = {}) {
  const explicit = String(appPath || '')
  if (explicit !== '') {
    let stat = null
    try { stat = fs.statSync(explicit) } catch { stat = null }
    if (!stat) return { asar: '', source: '--app', reason: `--app 指定的路径不存在: ${explicit}` }
    if (!stat.isFile()) return { asar: '', source: '--app', reason: `--app 指定的路径不是文件: ${explicit}` }
    return { asar: explicit, source: '--app', reason: '' }
  }
  for (const candidate of candidates || []) {
    if (!candidate) continue
    if (fs.existsSync(candidate)) return { asar: candidate, source: 'default', reason: '' }
  }
  return { asar: '', source: 'default', reason: '未找到宿主 app.asar' }
}

/* ── 包名 / 导出子路径 ─────────────────────────────────────────────────────── */

/**
 * 拆出包根名与导出子路径。
 * `@scope/pkg/sub` → `{root:'@scope/pkg', subpath:'sub'}`;`cordis:group` → null。
 * @param {string} name - 预设行里的 `name`。
 * @returns {{root:string, subpath:string}|null}
 */
export function packageSpecOf(name) {
  const raw = String(name || '').trim()
  if (raw === '' || raw.startsWith('cordis:')) return null
  const parts = raw.split('/')
  if (raw.startsWith('@')) {
    if (parts.length < 2 || parts[0] === '' || parts[1] === '') return null
    return { root: `${parts[0]}/${parts[1]}`, subpath: parts.slice(2).join('/') }
  }
  if (parts[0] === '') return null
  return { root: parts[0], subpath: parts.slice(1).join('/') }
}

/** 递归收集预设行(含 group 的 config 子行)引用的包;跳过本插件自己。 */
export function collectPackageSpecs(rows) {
  const specs = new Map()
  const walk = (list) => {
    if (!Array.isArray(list)) return
    for (const row of list) {
      if (!row || typeof row !== 'object') continue
      const spec = packageSpecOf(row.name)
      if (spec && spec.root !== 'dsh-dev-workflow') {
        const full = spec.subpath === '' ? spec.root : `${spec.root}/${spec.subpath}`
        specs.set(full, spec)
      }
      // 预设行里的 group 可把子行放在 config 数组里;历史事故点 list-agents 就在这种子行。
      if (Array.isArray(row.config)) walk(row.config)
    }
  }
  walk(rows)
  return { names: [...specs.keys()], specs: [...specs.values()] }
}

function normalizeRel(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\/+/, '')
}

function packageFileRel(root, target) {
  let value = String(target || '').trim()
  if (value === '' || value.startsWith('/') || value.startsWith('..')) return null
  value = value.replace(/^\.\//, '')
  if (value === '' || value.split('/').includes('..')) return null
  return `dsh/node_modules/${root}/${value}`
}

function readerHas(reader, rel) {
  try { return reader.has(rel) === true } catch { return false }
}

/** 从 exports 条件对象/数组里挑一个可检查的目标(优先 default/import/require/node)。 */
function pickExportTarget(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const item of value) {
      const target = pickExportTarget(item)
      if (target !== '') return target
    }
    return ''
  }
  if (value && typeof value === 'object') {
    for (const key of ['default', 'import', 'require', 'node']) {
      if (value[key] !== undefined) {
        const target = pickExportTarget(value[key])
        if (target !== '') return target
      }
    }
    for (const item of Object.values(value)) {
      const target = pickExportTarget(item)
      if (target !== '') return target
    }
  }
  return ''
}

/**
 * 解析 package.json 的 `exports`,判断某个导出子路径(以及它指向的文件)是否真的存在。
 * 只认 `exports`:asar 里有 `src/list-agents.ts` 不代表 `pkg/list-agents` 能 import
 * (0.2.2-rc.5 的坑正是“源文件还在、exports 删了”)。
 * @param {object} pkgJson - 宿主包 package.json 对象。
 * @param {string} subpath - 导出子路径(空串表示包根 `.`)。
 * @returns {{target:string, key:string}|{missing:true}|{legacy:true}}
 *   `legacy` = 该包没有 exports,需要按旧文件路径规则单独检查。
 */
export function resolveExportTarget(pkgJson, subpath) {
  const pkg = pkgJson && typeof pkgJson === 'object' ? pkgJson : {}
  const sub = String(subpath || '')
  const exportsField = pkg.exports
  if (exportsField === undefined || exportsField === null) return { legacy: true }
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    if (sub !== '') return { missing: true }
    const target = pickExportTarget(exportsField)
    return target === '' ? { missing: true } : { target, key: '.' }
  }
  if (typeof exportsField !== 'object') return { missing: true }
  const keys = Object.keys(exportsField)
  const hasSubpathKeys = keys.some((key) => key.startsWith('.'))
  if (!hasSubpathKeys) {
    // `exports` 直接写条件(等价于 "."),不允许子路径。
    if (sub !== '') return { missing: true }
    const target = pickExportTarget(exportsField)
    return target === '' ? { missing: true } : { target, key: '.' }
  }
  const wanted = sub === '' ? '.' : `./${sub}`
  if (Object.prototype.hasOwnProperty.call(exportsField, wanted)) {
    const target = pickExportTarget(exportsField[wanted])
    return target === '' ? { missing: true } : { target, key: wanted }
  }
  // 通配键(如 "./src/*"):取最具体的匹配,再把 * 替换回实际段。
  let bestKey = ''
  let bestScore = -1
  for (const key of keys) {
    if (!key.includes('*')) continue
    const starIndex = key.indexOf('*')
    const prefix = key.slice(0, starIndex)
    const suffix = key.slice(starIndex + 1)
    if (!wanted.startsWith(prefix) || !wanted.endsWith(suffix)) continue
    if (wanted.length < prefix.length + suffix.length) continue
    const score = prefix.length * 10000 + key.length
    if (score > bestScore) {
      bestScore = score
      bestKey = key
    }
  }
  if (bestKey === '') return { missing: true }
  const starIndex = bestKey.indexOf('*')
  const prefix = bestKey.slice(0, starIndex)
  const suffix = bestKey.slice(starIndex + 1)
  const matched = wanted.slice(prefix.length, wanted.length - suffix.length)
  let target = pickExportTarget(exportsField[bestKey])
  if (target === '') return { missing: true }
  target = target.split('*').join(matched)
  return { target, key: bestKey }
}

/** 解析包根入口(exports ".";没有 exports 时退回 main/index.js)。 */
export function resolveRootTarget(pkgJson) {
  const pkg = pkgJson && typeof pkgJson === 'object' ? pkgJson : {}
  if (pkg.exports === undefined || pkg.exports === null) {
    if (typeof pkg.main === 'string' && pkg.main !== '') return pkg.main
    return 'index.js'
  }
  const resolved = resolveExportTarget(pkg, '')
  return resolved.target || ''
}

function legacySubpathCandidates(root, subpath) {
  const base = `dsh/node_modules/${root}/${subpath}`
  return [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.json`,
    `${base}/index.js`,
    `${base}/index.mjs`,
    `${base}/index.cjs`,
  ]
}

/**
 * 检查预设引用的包与导出子路径是否在宿主 asar 里可解析(纯函数,reader 可注入)。
 * @param {{has:(rel:string)=>boolean, read:(rel:string)=>string|undefined}} reader
 * @param {Iterable<string>} names - 预设行里的完整包名(可含子路径)。
 * @returns {{failures:string[], packages:number, subpaths:number}}
 */
export function checkPackagePresence(reader, names) {
  const failures = []
  const specs = []
  const seen = new Set()
  for (const name of names || []) {
    const spec = packageSpecOf(name)
    if (!spec || spec.root === 'dsh-dev-workflow') continue
    const key = spec.subpath === '' ? spec.root : `${spec.root}/${spec.subpath}`
    if (seen.has(key)) continue
    seen.add(key)
    specs.push(spec)
  }
  const roots = [...new Set(specs.map((spec) => spec.root))].sort()
  const packages = new Map()
  for (const root of roots) {
    const rel = `dsh/node_modules/${root}/package.json`
    let text
    try {
      text = reader.read(rel)
    } catch (error) {
      failures.push(`快照引用的包在宿主 asar 里无法读取: ${root}(${rel} 读取异常: ${(error && error.message) || error};行列表会 broken)`)
      packages.set(root, null)
      continue
    }
    if (text === undefined || text === null) {
      failures.push(`快照引用的包在宿主 asar 里不存在: ${root}(缺 ${rel};行列表会 broken)`)
      packages.set(root, null)
      continue
    }
    let pkg
    try {
      pkg = JSON.parse(text)
    } catch (error) {
      failures.push(`快照引用的 package.json 不是合法 JSON: ${root}(${(error && error.message) || error};行列表会 broken)`)
      packages.set(root, null)
      continue
    }
    packages.set(root, pkg)
  }

  // 只对“按包根名引用”的行检查根入口;只引用子路径的包不要求有 "." 导出。
  for (const spec of specs) {
    if (spec.subpath !== '') continue
    const pkg = packages.get(spec.root)
    if (!pkg) continue
    const target = resolveRootTarget(pkg)
    if (target === '') {
      failures.push(`快照引用的包没有可解析的根入口: ${spec.root}(package.json 的 exports "."/main 无匹配;行列表会 broken)`)
      continue
    }
    const rel = packageFileRel(spec.root, target)
    if (rel === null) {
      failures.push(`快照引用的包根入口不是包内相对路径: ${spec.root} -> ${target};行列表会 broken`)
      continue
    }
    if (!readerHas(reader, rel)) {
      failures.push(`快照引用的包入口不在宿主 asar 里: ${spec.root} -> ${target}(行列表会 broken)`)
    }
  }

  for (const spec of specs) {
    if (spec.subpath === '') continue
    const full = `${spec.root}/${spec.subpath}`
    const pkg = packages.get(spec.root)
    if (!pkg) continue
    const resolved = resolveExportTarget(pkg, spec.subpath)
    if (resolved.legacy) {
      if (!legacySubpathCandidates(spec.root, spec.subpath).some((rel) => readerHas(reader, rel))) {
        failures.push(`快照引用的包子路径在宿主 asar 里不存在: ${full}(package.json 无 exports,按旧文件路径也没找到;行列表会 broken)`)
      }
      continue
    }
    if (resolved.missing) {
      failures.push(`快照引用的包子路径未被宿主导出: ${full}(package.json exports 无匹配键;行列表会 broken)`)
      continue
    }
    const rel = packageFileRel(spec.root, resolved.target)
    if (rel === null) {
      failures.push(`快照引用的包子路径导出目标不是包内相对路径: ${full} -> ${resolved.target};行列表会 broken`)
      continue
    }
    if (!readerHas(reader, rel)) {
      failures.push(`快照引用的包子路径导出目标不在宿主 asar 里: ${full} -> ${resolved.target}(行列表会 broken)`)
    }
  }
  return { failures, packages: roots.length, subpaths: specs.filter((spec) => spec.subpath !== '').length }
}

/**
 * 只报告历史事故点(如 list-agents)在宿主里的现状;当前快照若仍引用它,
 * 已由 `checkPackagePresence` 判失败,这里不重复报错、也不编造“存在”。
 * @param {{has:(rel:string)=>boolean, read:(rel:string)=>string|undefined}} reader
 * @returns {Array<{name:string, status:'available'|'removed'|'package-missing'|'unreadable', message:string}>}
 */
export function inspectHistoricalSubpaths(reader) {
  const out = []
  for (const name of HISTORICAL_SUBPATHS) {
    const spec = packageSpecOf(name)
    if (!spec) continue
    let text
    try {
      text = reader.read(`dsh/node_modules/${spec.root}/package.json`)
    } catch {
      text = undefined
    }
    if (text === undefined || text === null) {
      out.push({ name, status: 'package-missing', message: `历史事故点 ${name}:宿主里没有 ${spec.root} 包,无法判定(当前快照未引用)` })
      continue
    }
    let pkg
    try {
      pkg = JSON.parse(text)
    } catch {
      out.push({ name, status: 'unreadable', message: `历史事故点 ${name}:宿主 ${spec.root}/package.json 无法解析,无法判定` })
      continue
    }
    const resolved = resolveExportTarget(pkg, spec.subpath)
    const targetRel = resolved.target ? packageFileRel(spec.root, resolved.target) : null
    if (targetRel !== null && readerHas(reader, targetRel)) {
      out.push({ name, status: 'available', message: `历史事故点 ${name}:宿主仍导出该子路径(当前快照未引用,不影响)` })
      continue
    }
    const sourceRel = `dsh/node_modules/${spec.root}/src/${spec.subpath}.ts`
    const sourceHint = readerHas(reader, sourceRel)
      ? `;源文件 src/${spec.subpath}.ts 仍在,但 package.json exports 不再导出它(不能拿文件存在当可用)`
      : ''
    out.push({
      name,
      status: 'removed',
      message: `历史事故点 ${name}:宿主 package.json exports 已不再导出该子路径${sourceHint};当前快照未引用它(历史上引用时整条预设 broken)`,
    })
  }
  return out
}

/** 把 asar 句柄包装成 checkPackagePresence/inspectHistoricalSubpaths 需要的 reader。 */
export function asarReader(asar) {
  return {
    has: (rel) => {
      const key = normalizeRel(rel)
      if (key === '') return false
      if (asar.files.has(key)) return true
      const lower = key.toLowerCase()
      for (const candidate of asar.files.keys()) {
        if (candidate.toLowerCase() === lower) return true
      }
      return false
    },
    read: (rel) => readAsarFile(asar, normalizeRel(rel)),
  }
}

/* ── YAML 解析:loader 的 `!!js` 是私有 tag,先替换成字符串占位再交给 yaml ── */

/**
 * `import('yaml')` 失败时的可操作提示(不打印裸栈)。
 * @param {unknown} error - import 抛出的错误。
 * @param {string} [pluginRoot] - 插件根目录(用于提示 npm install 的位置)。
 * @returns {string} 单行、含依赖名/路径/修复动作的说明。
 */
export function explainYamlImportError(error, pluginRoot = PLUGIN_ROOT) {
  const code = error && error.code ? `(${error.code})` : ''
  const detail = (error && error.message) || String(error)
  return [
    `无法加载 YAML 解析依赖 'yaml'${code}: ${detail}`,
    `本脚本从 ${pluginRoot} 解析依赖,应存在 ${path.join(pluginRoot, 'node_modules', 'yaml')}`,
    `修复:cd "${pluginRoot}" && npm install(运行时依赖只有 yaml);或确认 node_modules 未被清理`,
  ].join(' | ')
}

async function parseYamlWithJsTags(text) {
  let mod
  try {
    mod = await import('yaml')
  } catch (error) {
    throw new YamlUnavailableError(explainYamlImportError(error))
  }
  const YAML = mod.default || mod
  const safe = text.replace(/!!js\s+([^\n]+)/g, (_m, expr) => JSON.stringify(`<js:${String(expr).trim()}>`))
  return YAML.parse(safe)
}

/* ── 预设行扁平化(与 analysis/_compare-presets.mjs 同口径) ───────────────── */

function pluginsOf(doc) {
  const list = Array.isArray(doc) ? doc : [doc]
  const inserts = []
  for (const entry of list) {
    if (entry && Array.isArray(entry.insert)) inserts.push(...entry.insert)
    else if (entry && entry.config) inserts.push(entry)
  }
  const preset = inserts.find((e) => e && e.config && Array.isArray(e.config.plugins))
  return preset ? preset.config.plugins : null
}

function flattenRows(rows) {
  const out = new Map()
  const walk = (list, prefix) => {
    if (!Array.isArray(list)) return
    for (const row of list) {
      if (!row || typeof row !== 'object') continue
      const key = prefix === '' ? String(row.id) : `${prefix}/${row.id}`
      out.set(key, JSON.parse(JSON.stringify(row)))
      if (Array.isArray(row.config)) walk(row.config, key)
    }
  }
  walk(rows, '')
  return out
}

const metaKeys = ['name', 'disabled', 'group', 'isolate', 'order']

function metaOf(row) {
  const out = {}
  for (const k of metaKeys) if (row[k] !== undefined) out[k] = row[k]
  return out
}

function jsonEq(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b)
}

function compareRows(stdRows, pluginRows) {
  const std = flattenRows(stdRows)
  const plugin = flattenRows(pluginRows)
  const diffs = []
  for (const [key, stdRow] of std) {
    const pluginRow = plugin.get(key)
    if (!pluginRow) { diffs.push(`缺少行 ${key}(宿主 standard 有,插件快照没有)`); continue }
    if (!jsonEq(metaOf(stdRow), metaOf(pluginRow))) {
      diffs.push(`行 ${key} 的 id/name/disabled/group/isolate 不一致: 插件=${JSON.stringify(metaOf(pluginRow))} 宿主=${JSON.stringify(metaOf(stdRow))}`)
      continue
    }
    if (Array.isArray(stdRow.config)) continue // group:子行单独比较
    if (key === 'persona') {
      const sp = (stdRow.config && stdRow.config.prefix) || ''
      const pp = (pluginRow.config && pluginRow.config.prefix) || ''
      if (sp !== pp) diffs.push(`persona.config.prefix 不一致(前缀必须与宿主一致)`)
      const stdSuffix = (stdRow.config && stdRow.config.suffix) || ''
      const pluginSuffix = (pluginRow.config && pluginRow.config.suffix) || ''
      if (stdSuffix !== '' && stdSuffix !== pluginSuffix) {
        diffs.push('persona.config.suffix 宿主非空且与插件不同 —— 可能宿主已改用人格后缀,需要人工核对')
      }
      continue
    }
    if (!jsonEq(stdRow.config, pluginRow.config)) {
      diffs.push(`行 ${key} 的 config 不一致: 插件=${JSON.stringify(pluginRow.config)} 宿主=${JSON.stringify(stdRow.config)}`)
    }
  }
  for (const key of plugin.keys()) {
    if (std.has(key)) continue
    // 设计上允许:插件自己的末行(id 就是 dsh-dev-workflow),以及它下面不存在的子行。
    if (key === 'dsh-dev-workflow' || key.startsWith('dsh-dev-workflow/')) continue
    diffs.push(`多出宿主 standard 没有的行 ${key}`)
  }
  return diffs
}

/** 极简 semver 比较(支持 a.b.c 与 -rc.N 后缀;不认识时返回 0=视为相等并给出 warning)。 */
function compareVersions(a, b) {
  const parse = (v) => {
    const m = String(v).trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?/)
    if (!m) return null
    return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' }
  }
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return 0
  for (let i = 0; i < 3; i += 1) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1
  if (x.pre === y.pre) return 0
  if (x.pre === '') return 1 // 正式版 > 预发布
  if (y.pre === '') return -1
  const preCmp = (p) => {
    const m = p.match(/^([a-zA-Z]+)\.?(\d+)?$/)
    return m ? { tag: m[1], n: Number(m[2] || 0) } : { tag: p, n: 0 }
  }
  const px = preCmp(x.pre)
  const py = preCmp(y.pre)
  if (px.tag !== py.tag) return px.tag < py.tag ? -1 : 1
  if (px.n !== py.n) return px.n < py.n ? -1 : 1
  return 0
}

/* ── 运行时 ────────────────────────────────────────────────────────────────── */

function readMaybe(reader, rel) {
  try {
    return { text: reader.read(rel) }
  } catch (error) {
    return { error: (error && error.message) || String(error) }
  }
}

/**
 * 跑一次检查(可注入 reader/路径/输出,供单测;命令行入口只是薄壳)。
 * @param {string[]} [argv] - 命令行参数。
 * @param {{env?:object, candidates?:string[], pluginPatchPath?:string, pluginPkgPath?:string,
 *   log?:(line:string)=>void, logError?:(line:string)=>void}} [options]
 * @returns {Promise<0|1|2>}
 */
export async function runCli(argv = process.argv.slice(2), options = {}) {
  const env = options.env || process.env
  const log = options.log || ((line) => console.log(line))
  const logError = options.logError || ((line) => console.error(line))
  const pluginPatchPath = options.pluginPatchPath || PLUGIN_PATCH
  const pluginPkgPath = options.pluginPkgPath || PLUGIN_PKG

  let parsed
  try {
    parsed = parseArgs(argv)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    logError(`[FAIL] 参数错误: ${error.message}`)
    logError(usageText())
    return EXIT.CANNOT_CHECK
  }
  if (parsed.help) {
    log(usageText())
    return EXIT.OK
  }

  if (!fs.existsSync(pluginPatchPath)) {
    logError(`[FAIL] 找不到插件组合文件: ${pluginPatchPath}`)
    return EXIT.MISMATCH
  }
  let pluginPkg
  try {
    pluginPkg = JSON.parse(fs.readFileSync(pluginPkgPath, 'utf8'))
  } catch (error) {
    logError(`[FAIL] 读取插件 package.json 失败: ${pluginPkgPath}(${(error && error.message) || error})`)
    return EXIT.MISMATCH
  }
  log(`插件: ${pluginPkg.name}${pluginPkg.version ? `@${pluginPkg.version}` : '(未声明版本号)'}`)
  log(`组合: ${pluginPatchPath}`)

  const candidates = Array.isArray(options.candidates) ? options.candidates : hostAsarCandidates(env)
  const resolved = resolveHostAsar({ appPath: parsed.appPath, candidates })
  if (resolved.asar === '') {
    if (resolved.source === '--app') {
      logError(`[FAIL] ${resolved.reason}(不会回落到默认安装路径;请检查 --app 路径)`)
      return EXIT.CANNOT_CHECK
    }
    const hint = '可用 --app <path> 或 DSH_APP_ASAR 指定宿主 app.asar;CI/门禁请加 --require'
    if (parsed.requireHost) {
      logError(`[FAIL] --require:${resolved.reason}(${hint})`)
      return EXIT.CANNOT_CHECK
    }
    log(`[SKIP] ${resolved.reason}(${hint})`)
    log('[SKIP] 未检查 ≠ 通过:本次没有比对宿主契约,退出码 0 只表示“跳过”,不是“通过”')
    return EXIT.OK
  }
  log(`宿主: ${resolved.asar}`)

  let asar
  try {
    asar = openAsar(resolved.asar)
  } catch (error) {
    logError(`[FAIL] 读取 app.asar 失败: ${(error && error.message) || error}`)
    return EXIT.CANNOT_CHECK
  }

  const reader = asarReader(asar)
  const failures = []
  const warnings = []
  const notes = []
  const blocked = []
  const fail = (msg) => failures.push(msg)
  const warn = (msg) => warnings.push(msg)
  const block = (msg) => blocked.push(msg)
  // “无法检查”在 --require 下是 exit 2;否则显式告警,绝不冒充通过。
  const cannotVerify = (msg) => {
    if (parsed.requireHost) block(msg)
    else warn(`${msg} —— 未检查 ≠ 通过;--require 会把此情形判失败(exit 2)`)
  }

  try {
    /* 1) 宿主版本 */
    let hostVersion = ''
    for (const rel of [
      'dsh/node_modules/@deepseek-ai/dsh-desktop-runtime/package.json',
      'dsh/node_modules/@deepseek-ai/dsh/package.json',
      'dsh/package.json',
    ]) {
      const result = readMaybe(reader, rel)
      const text = result.text
      if (!text) continue
      try {
        const pkg = JSON.parse(text)
        hostVersion = String(pkg.version || '')
        notes.push(`宿主包 ${pkg.name || rel}@${hostVersion}`)
        break
      } catch { /* try next */ }
    }
    if (hostVersion === '') warn('无法从 app.asar 读出宿主版本')
    else log(`宿主版本: ${hostVersion}`)

    /* 2) 读宿主 standard 预设(rc.x 权威) */
    const stdKey = [...asar.files.keys()]
      .filter((k) => /presets\/standard\.patch\.yml$/i.test(k) && /dsh-web-app/i.test(k))
      .sort((a, b) => a.length - b.length)[0]
    let stdText
    let stdMissing = false
    if (!stdKey) {
      stdMissing = true
      const msg = 'app.asar 中找不到 @deepseek-ai/dsh-web-app/presets/standard.patch.yml —— 无法做预设行对比'
      if (parsed.requireHost) block(msg)
      else fail(msg)
    } else {
      const stdSource = readMaybe(reader, stdKey)
      if (stdSource.error) {
        stdMissing = true
        const msg = `读不到宿主预设 ${stdKey}(${stdSource.error}) —— 无法做预设行对比`
        if (parsed.requireHost) block(msg)
        else fail(msg)
      } else if (!stdSource.text) {
        stdMissing = true
        const msg = `宿主预设 ${stdKey} 内容为空 —— 无法做预设行对比`
        if (parsed.requireHost) block(msg)
        else fail(msg)
      } else {
        stdText = stdSource.text
      }
    }

    /* 3) 解析两边 */
    const pluginDoc = await parseYamlWithJsTags(fs.readFileSync(pluginPatchPath, 'utf8'))
    const stdDoc = stdMissing ? null : await parseYamlWithJsTags(stdText)
    const pluginRows = pluginsOf(pluginDoc)
    if (!pluginRows) {
      fail('插件 cordis.patch.yml 里找不到带 config.plugins 的 preset 行')
    } else {
      const stdRows = stdDoc ? pluginsOf(stdDoc) : null
      if (stdDoc && !stdRows) fail('宿主 standard.patch.yml 解析不出 config.plugins')
      if (stdRows) {
        log(`预设行: 插件 ${flattenRows(pluginRows).size} 行 / 宿主 standard ${flattenRows(stdRows).size} 行`)
        const diffs = compareRows(stdRows, pluginRows)
        if (diffs.length === 0) log('[OK] 预设行与宿主 standard 一致(允许 persona.suffix 与末行 dsh-dev-workflow 的差异)')
        for (const d of diffs) fail(`预设行漂移: ${d}`)
      }
    }

    /* 4) 快照引用的包 + 导出子路径是否真的可解析(递归进 group 子行) */
    const specs = collectPackageSpecs(pluginRows || [])
    const packageResult = checkPackagePresence(reader, specs.names)
    for (const msg of packageResult.failures) fail(msg)
    const packageClean = packageResult.failures.length === 0
    log(
      `${packageClean ? '[OK]' : '[INFO]'} 快照引用包与子路径检查:${packageResult.packages} 个包 / ${packageResult.subpaths} 个子路径`
      + `${packageClean ? '(dsh-dev-workflow 由 profile 提供,跳过)' : `(${packageResult.failures.length} 项失败,见下)`}`,
    )
    for (const probe of inspectHistoricalSubpaths(reader)) notes.push(probe.message)

    /**
     * 4.5) **服务 API 形状**(行级对齐不够的教训):
     *     0.2.2 把 startActivation 从 `{request:{…}}` 改成扁平 spec,且 agentTeams
     *     从 mailbox 变成任务板。行列表全对、API 全错时,预设卡片仍会显示正常,
     *     但 relay_spawn 会在真机上炸。这里做两项静态形状检查;源读不到就不算通过。
     */
    const subagentSource = readMaybe(reader, SUBAGENT_TYPES)
    const subTypes = subagentSource.text
    if (subagentSource.error) {
      cannotVerify(`读不到 dsh-subagent/src/types.ts(${subagentSource.error}),无法校验 startActivation 形状`)
    } else if (!subTypes) {
      cannotVerify('宿主 asar 里没有 dsh-subagent/src/types.ts,无法校验 startActivation 形状')
    } else {
      const start = subTypes.slice(
        subTypes.indexOf('export interface SubagentStartRequest'),
        subTypes.indexOf('export interface ResolvedSubagentStartRequest'),
      )
      const okShape = start.includes('readonly parent: Agent') && start.includes('readonly prompt: ContentBlock[]')
      if (okShape) log('[OK] subagent 契约:startActivation 是扁平 spec(parent/prompt 顶层)')
      else fail('宿主 subagent 契约已变:SubagentStartRequest 不再把 parent/prompt 放顶层;relay_spawn 会 TypeError')
      const activation = subTypes.slice(
        subTypes.indexOf('export interface SubagentActivationSpec'),
        subTypes.indexOf('export interface SubagentActivation '),
      )
      if (/\breadonly request\b/.test(activation)) {
        warn('宿主 SubagentActivationSpec 仍有 request 包装?请复核 relay_spawn 的 spec 形状')
      }
    }

    const teamSource = readMaybe(reader, AGENT_TEAM_SOURCE)
    const teamSrc = teamSource.text
    if (teamSource.error) {
      cannotVerify(`读不到 dsh-agent-team/src/index.ts(${teamSource.error}),无法校验 task-board 形态`)
    } else if (!teamSrc) {
      cannotVerify('宿主 asar 里没有 dsh-agent-team/src/index.ts,无法校验 task-board 形态')
    } else if (teamSrc.includes('spawnTeammate(') || teamSrc.includes('tryMembership(')) {
      warn('宿主 agentTeams 仍是旧 mailbox 形态;本插件的任务板接入会跳过(relay 仍可走 subagent 直投)')
    } else {
      log('[OK] agentTeams 契约:任务板形态(createTask/updateTask/listTasks)')
    }

    /* 5) engines.dsh 门禁(若插件声明;本包已不声明,跳过) */
    const engines = pluginPkg.engines && pluginPkg.engines.dsh
    if (engines && hostVersion) {
      const min = String(engines).match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/)
      if (min) {
        const cmp = compareVersions(hostVersion, min[0])
        if (cmp < 0) fail(`宿主版本 ${hostVersion} 低于 engines.dsh 要求 ${engines}`)
        else log(`[OK] engines.dsh=${engines} 与宿主 ${hostVersion} 相容`)
      } else warn(`engines.dsh="${engines}" 无法解析出最低版本,跳过版本比较`)
    } else if (engines && !hostVersion) {
      warn(`engines.dsh=${engines} 存在,但宿主版本未知,跳过`)
    } else {
      log('[INFO] package.json 未声明 engines.dsh(不设宿主版本门禁,以预设行比对为准)')
    }
  } catch (error) {
    if (error instanceof YamlUnavailableError) {
      logError(`[FAIL] ${error.message}`)
      return EXIT.CANNOT_CHECK
    }
    fail(`检查过程异常: ${(error && error.message) || error}`)
  } finally {
    closeAsar(asar)
  }

  for (const n of notes) log(`[INFO] ${n}`)
  for (const w of warnings) log(`[WARN] ${w}`)
  for (const b of blocked) log(`[FAIL] ${b}`)
  for (const f of failures) log(`[FAIL] ${f}`)
  if (parsed.requireHost && blocked.length > 0) {
    log(`\n结果: 无法检查(${blocked.length} 项缺宿主预设/源,exit 2)`)
    return EXIT.CANNOT_CHECK
  }
  if (failures.length > 0) {
    log(`\n结果: ${failures.length} 项失败 / ${warnings.length} 项告警`)
    return EXIT.MISMATCH
  }
  log(`\n结果: OK(${warnings.length} 项告警)`)
  return EXIT.OK
}

function invokedDirectly() {
  const entry = process.argv[1]
  if (!entry) return false
  const self = fileURLToPath(import.meta.url)
  try {
    return path.resolve(fs.realpathSync(entry)) === path.resolve(fs.realpathSync(self))
  } catch {
    return path.resolve(entry) === path.resolve(self)
  }
}

if (invokedDirectly()) {
  process.exit(await runCli(process.argv.slice(2)))
}
