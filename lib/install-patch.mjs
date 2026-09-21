/**
 * `install.mjs` 的**纯逻辑**部分:组合层文本(profile 的 `cordis.patch.yml`)的读写判定。
 *
 * 为什么单独成一个模块:`install.mjs` 一被 `import` 就会跑主流程(解析 argv、写文件、
 * 必要时 `process.exit`),所以它的任何一个函数都**没法被测**。而实测证明,这个包里
 * 唯一会让宿主直接起不来的缺陷正好全在这几个函数里 —— 全新 profile 安装写出非法 YAML、
 * `--uninstall` 把文件留成"只有注释"。抽出成模块之后,真实实现可以被直接 import 断言,
 * 而不是抄一份逻辑去测(抄一份等于没测)。
 *
 * 本模块**没有任何副作用**:不读 argv、不 process.exit、不写文件。
 * 只有 `readText` / `readJson` / `readBaseAgentPresetsConfig` 会读文件。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const PACKAGE_NAME = 'dsh-dev-workflow'

/**
 * `install.mjs` 铺包时逐个复制的包根文件。
 *
 * ⚠️ 这里**只列运行时用得上的**:`main` 只指 `lib/feature.js`,`package.json` 供读版本号,
 * `cordis.patch.yml` 是 bundle 挂点,几份 md 是随包的文档。测试、脚本、构建产物一概不进来 ——
 * 每多一个文件,每个装了插件的 profile 就白占一份。
 * `install.mjs` 自己**必须**在清单里:README 与 使用说明 §8.1 都写着
 * "从 npm 装的副本里同样能跑 `node install.mjs`"。
 */
export const FILES = [
  'package.json', 'cordis.patch.yml', 'README.md', '使用说明.md', 'install.mjs',
]

/** 递归复制的目录。 */
export const DIRS = ['lib', 'skills']

/** 本插件自带预设的 id。 */
export const PRESET_ID = 'dsh-dev-workflow'
/** profile 私有预设根:相对 profile 目录。 */
export const PRESET_DIR_NAME = 'agent-presets'
/** 预设本体应有的文件。 */
export const PRESET_FILES = ['agent.cordis.yml', 'preset.yml']
/** 旧版本的总开关藏预设用的子目录(点号开头 → discovery 跳过)。 */
export const DISABLED_DIR = '.disabled'
/** 名册那一行在基座里的 id。 */
export const BASE_ROSTER_ROW_ID = 'agent-presets'
/** 受管段的哨兵。 */
export const MANAGED_BEGIN = '# ── dsh-dev-workflow:managed:begin ──────────────────────────────'
export const MANAGED_END = '# ── dsh-dev-workflow:managed:end ────────────────────────────────'
/** 基座(bundle)里提供 agent-presets 行 config 的那个包。 */
export const BASE_BUNDLE = '@deepseek-ai/dsh-web-app'
/** 组合层空壳的写法:空文件不是合法的顶层数组,会直接让宿主起不来。 */
export const EMPTY_PATCH = '[]\n'

/**
 * 读一个文本文件并去掉开头的 UTF-8 BOM。
 *
 * BOM 会从两个方向咬人:`JSON.parse` 直接抛 SyntaxError;更要命的是它会让
 * 「这个文件是不是空的 / 是不是 `[]`」的判断失手 —— 于是 `[]` 后面又被追加了
 * 条目,写出一份**非法的顶层数组**,宿主启动即失败。PowerShell 的
 * `Set-Content -Encoding UTF8` 与不少 Windows 编辑器都会写 BOM,所以统一在这里清掉。
 * @param {string} file - 文件路径。
 * @returns {string} 文件内容(可能仍含 CRLF,由调用方决定是否归一)。
 */
export function readText(file) {
  return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
}

/**
 * 读一个 JSON 文件。容忍 UTF-8 BOM —— `JSON.parse` 见到开头的 `\uFEFF` 会直接抛
 * SyntaxError,而 profile 的 `package.json` 是编辑器写的还是工具写的都有可能带。
 * @param {string} file - 文件路径。
 * @returns {any} 解析结果。
 */
export function readJson(file) {
  return JSON.parse(readText(file))
}

/** 路径统一成 YAML 里好写的正斜杠形式。 */
export function yamlPath(value) {
  return resolve(value).replace(/\\/g, '/')
}

/**
 * 从基座(bundle)patch 里读出 `- id: agent-presets` 那条的 `config:` 子行(**已去掉公共缩进**)。
 *
 * 用继承而不是重写:按 id 覆盖 `config` 是**整体替换**(app-boot 的 applyEntryPatches
 * 逐键赋值,不深合并),所以必须把基座的必填项原样带过去 —— 只写自己想加的 `roots`
 * 会把 `default` 抹掉,而它是 schema 里的 `z.string().required()`,后果是整棵插件树
 * 加载失败:
 *   invalid config: $.default missing required value (at default)
 * 逐字继承基座的块,将来基座新增必填项也不会被我们漏掉。
 * @param {string} profileDir - profile 目录。
 * @returns {{lines: string[], source: string}} 去掉公共缩进后的 config 子行,与来源文件。
 */
export function readBaseAgentPresetsConfig(profileDir) {
  const profilesRoot = dirname(profileDir)
  const candidates = [
    join(profilesRoot, 'node_modules', ...BASE_BUNDLE.split('/'), 'cordis.patch.yml'),
    join(profileDir, 'node_modules', ...BASE_BUNDLE.split('/'), 'cordis.patch.yml'),
    join(profilesRoot, '.dsh-module-fallback', 'node_modules', ...BASE_BUNDLE.split('/'), 'cordis.patch.yml'),
  ]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    const lines = readText(file).replace(/\r\n/g, '\n').split('\n')
    const idAt = lines.findIndex(line => /^\s*-\s*id:\s*agent-presets\s*$/.test(line))
    if (idAt === -1) continue
    const configAt = lines.findIndex((line, index) => index > idAt && /^\s*config:\s*$/.test(line))
    if (configAt === -1) continue
    const indent = /^(\s*)/.exec(lines[configAt])[1]
    const block = []
    for (let index = configAt + 1; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.trim() === '') continue
      if (!line.startsWith(`${indent} `)) break
      block.push(line)
    }
    if (block.length === 0) continue
    // 去掉块内的公共缩进。按**实际最小缩进**算,而不是按 config 的缩进宽度加常数 ——
    // 基座换个嵌套宽度(4 空格 / 2 空格)就不会把继承来的行写歪。
    const childIndent = Math.min(...block.map(line => /^(\s*)/.exec(line)[1].length))
    return { lines: block.map(line => line.slice(childIndent)), source: file }
  }
  return { lines: [], source: '' }
}

/**
 * 把本 profile 的私有预设根并进基座**已有的** `roots:` 列表。
 *
 * 为什么要这一步:旧实现发现基座里已经有 `roots:` 时,直接**不加自己的根** ——
 * 而 `roots` 恰恰是「装了本插件才显示这个预设」的唯一依据。后果是**静默失败**:
 * 安装器报成功,预设却永远不出现在名册里。不能另起一个 `roots:` 键(同名键重复
 * 在 YAML 映射里是歧义,谁生效看实现),只能并进同一个列表。
 * @param {string[]} lines - 已加好基础缩进的 config 行。
 * @param {number} rootsAt - `roots:` 所在行的下标。
 * @param {string} presetRoot - 要加入的预设根(已转正斜杠)。
 * @returns {string[] | null} 合并后的行;形状不认识时返回 null(调用方据此告警)。
 */
function mergeRootIntoList(lines, rootsAt, presetRoot) {
  const indentOf = value => /^(\s*)/.exec(value)[1].length
  const rootsIndent = indentOf(lines[rootsAt])
  // `roots: []` / `roots: [...]` 这种行内写法:改回块写法再加自己的项。
  if (lines[rootsAt].replace(/^\s*roots:\s*/, '').trim() !== '') {
    if (lines[rootsAt].replace(/^\s*roots:\s*/, '').trim() !== '[]') return null
    const out = lines.slice()
    out[rootsAt] = `${' '.repeat(rootsIndent)}roots:`
    out.splice(rootsAt + 1, 0, `${' '.repeat(rootsIndent + 2)}- path: ${presetRoot}`, `${' '.repeat(rootsIndent + 4)}trust: user`)
    return out
  }
  let end = rootsAt + 1
  let itemIndent = null
  while (end < lines.length) {
    const line = lines[end]
    if (line.trim() === '') { end += 1; continue }
    const indent = indentOf(line)
    if (indent <= rootsIndent) break
    if (itemIndent === null) itemIndent = indent
    end += 1
  }
  // 列表项必须是 `- ` 开头的映射项,否则说明这不是我们能安全插入的形状。
  if (itemIndent !== null && !/^\s*-\s/.test(lines[rootsAt + 1])) return null
  const pad = ' '.repeat(itemIndent === null ? rootsIndent + 2 : itemIndent)
  const out = lines.slice()
  out.splice(end, 0, `${pad}- path: ${presetRoot}`, `${pad}  trust: user`)
  return out
}

/**
 * 生成受管段。
 * @param {object} input - 生成输入。
 * @param {string} input.profileDir - profile 目录。
 * @param {string[]} input.baseConfig - 从基座继承来的 config 子行(无缩进)。
 * @param {string | undefined} input.defaultPreset - 覆盖 default 的值。
 * @returns {{text: string, addedRoot: boolean}} 受管段全文(含哨兵)与是否真的写进了私有根。
 */
export function renderManagedSection({ profileDir, baseConfig, defaultPreset }) {
  const presetRoot = yamlPath(join(profileDir, PRESET_DIR_NAME))
  const configLines = baseConfig.map(line => {
    const overridden = defaultPreset !== undefined ? line.replace(/^(default:\s*).*$/, `$1${defaultPreset}`) : line
    return `    ${overridden}`
  })
  const rootsAt = configLines.findIndex(line => /^\s*roots:/.test(line))
  let addedRoot = false
  let merged = configLines
  if (rootsAt === -1) {
    merged = configLines.concat(['    roots:', `      - path: ${presetRoot}`, '        trust: user'])
    addedRoot = true
  } else {
    const withRoot = mergeRootIntoList(configLines, rootsAt, presetRoot)
    if (withRoot !== null) { merged = withRoot; addedRoot = true }
  }

  const parts = [
    MANAGED_BEGIN,
    '# 本段由 dsh-dev-workflow/install.mjs 生成与维护,请勿手改。',
    '# 撤销:node install.mjs --uninstall(整段删除,文件里其余内容不动)。',
    '#',
    '# 直接给基座那一行 `agent-presets` 覆盖 config,在它的 roots 里加上本 profile 的',
    '# 私有预设根。这是 dsh-web-app 自己注释里写的用法:',
    '#   "This row only names the default and any deployment-added `roots`;',
    '#    no launcher patching is involved."',
    '# 没有第二行,也就没有第二个 agentPresets 服务提供者。',
    '#',
    '# ⚠️ 按 id 覆盖 config 是**整体替换**(app-boot 的 applyEntryPatches 逐键赋值,不深合并),',
    '#    所以下面把基座的 config 逐字继承过来。漏掉 schema 里必填的 default 会让整棵',
    '#    插件树加载失败:invalid config: $.default missing required value',
    `- id: ${BASE_ROSTER_ROW_ID}`,
    '  config:',
    ...merged,
  ]

  parts.push(
    '',
    '# ② 本插件**没有宿主平面的行**:七个工具与随包技能由预设自己那一行加载',
    '#    (preset/dsh-dev-workflow/agent.cordis.yml → dsh-dev-workflow/lib/feature.js),',
    '#    只有选中 dsh-dev-workflow 的会话才装得上。上面那半段(名册根)才是',
    '#    「装了本插件才显示这个预设」的依据。',
  )
  parts.push(MANAGED_END)
  return { text: `${parts.join('\n')}\n`, addedRoot }
}

/**
 * 去掉受管段后,文本里是否还留着 dsh-dev-workflow 的行(旧版本往宿主平面插的那一行)。
 * 有就不动文件:本版本**不再插宿主行**,留着这一行会把七个工具与随包技能挂到每一个会话上。
 * @param {string} text - 组合层原文。
 * @returns {boolean} 是否存在段外的行。
 */
export function hasLegacyRow(text) {
  const stripped = stripManagedSection(text).text
  return new RegExp(`^\\s*-\\s*id:\\s*${PRESET_ID}\\s*$`, 'm').test(stripped)
}

/**
 * 受管段之外是否还有 `- id: agent-presets` 覆盖。
 * 只提醒、不擅自删:那可能是使用者有意加的另一个名册根,删掉会改变他的名册。
 * @param {string} text - 组合层原文。
 * @returns {boolean} 是否存在段外的同名覆盖。
 */
export function hasForeignAgentPresetsOverride(text) {
  return /^\s*-\s*id:\s*agent-presets\s*$/m.test(stripManagedSection(text).text)
}

/**
 * 删掉已经**没有任何条目**的 `- insert:` 空壳块(连同其上紧邻的注释)。
 * `stripLegacyRow` 只摘走 dsh-dev-workflow 那一条,块里若原本只有它,块本身就空了 ——
 * 留着一个空的 `- insert:` 会让组合多一条无意义的 patch 条目。
 * @param {string} text - 组合层文本。
 * @returns {string} 去掉空壳块之后的文本。
 */
export function dropEmptyInsertBlocks(text) {
  const lines = text.split('\n')
  const kept = []
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^- insert:\s*$/.test(lines[index])) { kept.push(lines[index]); continue }
    let end = index + 1
    const body = []
    while (end < lines.length && (lines[end].trim() === '' || /^\s/.test(lines[end]))) { body.push(lines[end]); end += 1 }
    if (body.some(line => /^\s*-\s/.test(line))) kept.push(...lines.slice(index, end))
    else while (kept.length > 0 && /^\s*#/.test(kept[kept.length - 1])) kept.pop()
    index = end - 1
  }
  return kept.join('\n')
}

/**
 * 摘掉旧的、手写的 dsh-dev-workflow 行(`--take-over`)。
 *
 * ⚠️ **行级摘除,不按块删。** 旧实现取整个顶层 `- insert:` 块的区间整块 `splice`,
 * 于是使用者写在**同一个块里的其它行会被一并删掉**,而且没有确认、没有备份。
 * 现在只删 dsh-dev-workflow 那一条:条目行 + 它的子行(更深缩进)+ 紧邻其上的注释;
 * 若该块因此变空,再由 `dropEmptyInsertBlocks` 收掉空壳。
 * @param {string} text - 组合层原文。
 * @returns {{text: string, removed: boolean}} 处理后的文本与是否真的删掉了。
 */
export function stripLegacyRow(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const entryRe = new RegExp(`^(\\s*)-\\s*id:\\s*${PRESET_ID}\\s*$`)
  const at = lines.findIndex(line => entryRe.test(line))
  if (at === -1) return { text, removed: false }
  const indent = entryRe.exec(lines[at])[1]
  let from = at
  while (from > 0 && /^\s*#/.test(lines[from - 1])) from -= 1
  let to = at + 1
  while (to < lines.length) {
    const line = lines[to]
    if (line.trim() === '') { to += 1; continue }
    if (/^(\s*)/.exec(line)[1].length > indent.length) { to += 1; continue }
    break
  }
  lines.splice(from, to - from)
  const cleaned = dropEmptyInsertBlocks(lines.join('\n')).replace(/\n{3,}/g, '\n\n').replace(/^\s+/, '')
  const body = dropBareArray(cleaned).replace(/\s*$/, '')
  // 摘完之后**必须仍是一份合法的顶层数组**。文件里原本可能只有这一条(或只剩一个注释头),
  // 摘掉它文件就空了 —— 空文件不是数组,宿主加载该 profile 会直接报
  // `must be a top-level YAML array of loader patch entries`。所以这里与
  // `stripManagedSection` 用同一条口径兜底。
  if (hasNoEntry(body)) return { text: body === '' ? EMPTY_PATCH : `${body}\n${EMPTY_PATCH}`, removed: true }
  return { text: `${body}\n`, removed: true }
}

/**
 * 去掉只含 `[]` 的行。
 *
 * `[]` 在 YAML 里是一个**完整的文档**。它只要留在文件里,后面就不能再跟任何条目 ——
 * 否则解析器读到第二个文档边界会直接报
 * `end of the stream or a document separator is expected`,宿主加载该 profile 失败。
 * 所以凡是要往文件里追加条目的路径,都必须先把这种行摘掉。
 * @param {string} text - 组合层文本。
 * @returns {string} 摘掉 `[]` 行、并去掉尾部空白的文本。
 */
export function dropBareArray(text) {
  return text.split('\n')
    .filter(line => !/^\s*\[\s*\]\s*$/.test(line))
    .join('\n')
    .replace(/\s*$/, '')
}

/**
 * 判断一份组合层文本**有没有数组条目** —— 即去掉注释、空行与 `[]` 之后还剩下什么没有。
 *
 * ⚠️ 这里刻意**不**用"整份 `trim()` 是不是等于 `[]`"来判空壳。profile 的
 * `cordis.patch.yml` 模板是「3 行注释 + `[]`」(`app-boot` 的 `PROFILE_PATCH_TEMPLATE`),
 * 注释会让那个判断失手 → 受管段被追加到 `[]` 后面 → 写出非法 YAML → **该 profile 起不来**。
 * 实测过的那条真实故障就是这么来的,所以判据必须是"语义上有没有条目",不是字符串相等。
 * @param {string} text - 组合层文本。
 * @returns {boolean} 没有任何条目时为 true。
 */
export function hasNoEntry(text) {
  return dropBareArray(text).split('\n')
    .map(line => line.replace(/#.*$/, '').trim())
    .filter(line => line !== '')
    .length === 0
}

/**
 * 删除受管段。删完必须仍是**一份合法的顶层数组** ——
 * 组合层不是数组时,宿主加载该 profile 会报
 * `must be a top-level YAML array of loader patch entries` 并失败。
 *
 * 难点仍是「注释 + `[]`」这个模板形状:只删受管段会留下"只有注释"的文件,那不是数组。
 * 所以这里按 `hasNoEntry` 判断**前后各自还剩不剩条目**,一条都不剩时补回 `[]`。
 * @param {string} text - 组合层原文。
 * @returns {{text: string, removed: boolean}} 结果与是否真的删掉了。
 */
export function stripManagedSection(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const begin = normalized.indexOf(MANAGED_BEGIN)
  const end = normalized.indexOf(MANAGED_END)
  if (begin === -1 || end === -1 || end < begin) return { text, removed: false }
  const before = dropBareArray(normalized.slice(0, begin).replace(/\s*$/, ''))
  const after = dropBareArray(normalized.slice(end + MANAGED_END.length).replace(/^\s*/, ''))
  const body = [before, after].filter(part => part !== '').join('\n\n')
  if (hasNoEntry(body)) return { text: body === '' ? EMPTY_PATCH : `${body}\n${EMPTY_PATCH}`, removed: true }
  return { text: `${body}\n`, removed: true }
}

/**
 * 写入或替换受管段。**空壳**(去掉注释后没有条目)视为可整段接管 ——
 * 受管段必须独占数组,不能与 `[]` 并存。
 * @param {string} text - 组合层原文。
 * @param {string} section - 受管段全文。
 * @returns {{text: string, mode: 'appended' | 'replaced'}} 结果与动作。
 */
export function upsertManagedSection(text, section) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const begin = normalized.indexOf(MANAGED_BEGIN)
  const end = normalized.indexOf(MANAGED_END)
  if (begin !== -1 && end !== -1 && end > begin) {
    // before/after 也要过一遍 `dropBareArray`:**旧版本写坏过的文件**(注释 + `[]` + 受管段)
    // 就是靠这一步自愈的 —— 只替换段、把那个 `[]` 留着,文件依然是两个文档、依然起不来。
    const before = dropBareArray(normalized.slice(0, begin).replace(/\s*$/, ''))
    const after = dropBareArray(normalized.slice(end + MANAGED_END.length).replace(/^\s*/, ''))
    const head = before === '' ? '' : `${before}\n\n`
    const tail = after === '' ? '' : `\n${after}`
    return { text: `${head}${section}${tail}`.replace(/\s*$/, '\n'), mode: 'replaced' }
  }
  const body = normalized.replace(/^\uFEFF/, '')
  if (hasNoEntry(body)) {
    // 空壳:注释**保留**(那是 profile 模板自带的说明头,删掉会在使用者文件里凭空少一段),
    // 只把 `[]` 摘掉,再把受管段接上。
    const head = dropBareArray(body)
    return { text: head === '' ? section : `${head}\n\n${section}`, mode: 'appended' }
  }
  return { text: `${body.replace(/\s*$/, '')}\n\n${section}`, mode: 'appended' }
}
