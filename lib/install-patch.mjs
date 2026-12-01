/**
 * `install.mjs` 的**纯逻辑**部分:组合层文本(profile 的 `cordis.patch.yml`)的读写判定。
 *
 * 为什么单独成一个模块:`install.mjs` 一被 `import` 就会跑主流程(解析 argv、写文件、
 * 必要时 `process.exit`),所以它的任何一个函数都**没法被测**。抽出成模块之后,真实实现
 * 可以被直接 import 断言,而不是抄一份逻辑去测(抄一份等于没测)。
 *
 * 本模块**没有任何副作用**:不读 argv、不 process.exit、不写文件。
 * 只有 `readText` / `readJson` 会读文件。
 *
 * ── 与 v0.0.2(目录式 preset 时代)的差别 ─────────────────────────────────────
 * 那时这里是「把 profile 私有名册根并进基座 `agent-presets` 行的 config.roots」。
 * DSH 0.1.7-alpha.1 起 preset 改为**声明式**(名册行是 `agent-preset-registry`,
 * config 不再有 `roots`;registry 既不扫目录也不接受 preset 路径),于是这里改成:
 *   · `renderPresetSection` —— 把**本包 `cordis.patch.yml` 的正文**(那一行
 *     `@deepseek-ai/dsh-agent-preset` 声明)物化进 profile 的用户补丁层;
 *   · `stripManagedSection` —— **外科式**摘掉我们自己写的那几行;
 *   · `stripDeadRosterEntry` —— 摘掉旧版本留下的 `- id: agent-presets` 死行。
 *
 * ── 为什么必须"外科式"(这条是实测出来的,不是洁癖) ──────────────────────────
 * ⚠️ **DSH 会往 profile 补丁层里写东西,而且它会写进我们的哨兵之间。**
 * 实测:profile 的 `cordis.patch.yml` 被 Web 侧保存过一条 `ui-chat` 覆盖之后,
 * 它落在了「我们的 `- insert:` 之后、`end` 哨兵之前」——
 * 因为 `end` 哨兵是文档尾部的注释,任何"往数组尾部追加一条"的保存都会插在它前面。
 * 于是「整段 begin..end 删掉」会**吃掉使用者的配置**。所以:
 *   · 只删哨兵行、我们自己那几行注释、以及我们那一个 `- insert:` 块;
 *   · 夹在中间的任何顶层条目**一个字节都不动**。
 * v0.0.2 的老版本就是整段删,使用者那 8 条覆盖因此被夹进哨兵之间 —— 别再犯第二次。
 */

import { readFileSync, realpathSync } from 'node:fs'

/** 本插件的包名,也是 profile `node_modules` 下的目录名与预设子行 `name` 的值。 */
export const PACKAGE_NAME = 'dsh-dev-workflow'

/**
 * 两个已存在的路径是否指向同一个目录(按 realpath 判定,link/junction 会解到目标)。
 *
 * 物化安装用它挡「目标目录就是本包自身」:那种形态下 `copyDir(源, 源)` 会无限递归。
 * @param {string} left - 路径一(不存在返回 false)。
 * @param {string} right - 路径二(不存在返回 false)。
 * @returns {boolean} 真实路径相同返回 true。
 */
export function sameDirectory(left, right) {
  let a = ''
  let b = ''
  try { a = realpathSync(String(left)) } catch { return false }
  try { b = realpathSync(String(right)) } catch { return false }
  return a !== '' && a === b
}

/** 本插件自带预设的 id。**必须与 lib/utils.js 的 autoActivate 默认清单一致**。 */
export const PRESET_ID = 'dsh-dev-workflow'

/** 声明该预设的 Loader 行 id(约定:`preset-<id>`)。 */
export const PRESET_ROW_ID = `preset-${PRESET_ID}`

/** profile 用户补丁层的文件名。 */
export const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/** 旧版本铺 preset 本体的目录名(相对 profile 目录)。**现在没有任何代码读它**。 */
export const PRESET_DIR_NAME = 'agent-presets'

/** 受管段的哨兵。 */
export const MANAGED_BEGIN = '# ── dsh-dev-workflow:managed:begin ──────────────────────────────'
export const MANAGED_END = '# ── dsh-dev-workflow:managed:end ────────────────────────────────'

/** 旧版本(v0.0.2)写下的那个死行 id:名册行在新版本里已改名 `agent-preset-registry`。 */
export const DEAD_ROSTER_ROW_ID = 'agent-presets'

/** 组合层空壳的写法:空文件不是合法的顶层数组,会直接让宿主起不来。 */
export const EMPTY_PATCH = '[]\n'

/**
 * 读一个文本文件并去掉开头的 UTF-8 BOM。
 *
 * BOM 会从两个方向咬人:`JSON.parse` 直接抛 SyntaxError;更要命的是它会让
 * 「这个文件是不是空的 / 是不是 `[]`」的判断失手 —— 于是 `[]` 后面又被追加了
 * 条目,写出一份**非法的顶层数组**,宿主启动即失败。PowerShell 的
 * `Set-Content -Encoding UTF8` 与不少 Windows 编辑器都会写 BOM,所以统一在这里清掉。
 * @param file - 文件路径。
 * @returns 文件内容(可能仍含 CRLF,由调用方决定是否归一)。
 */
export function readText(file) {
  return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
}

/**
 * 读一个 JSON 文件。容忍 UTF-8 BOM —— `JSON.parse` 见到开头的 `\uFEFF` 会直接抛
 * SyntaxError,而 profile 的 `package.json` 是编辑器写的还是工具写的都有可能带。
 * @param file - 文件路径。
 * @returns 解析结果。
 */
export function readJson(file) {
  return JSON.parse(readText(file))
}

/** 判断一行是不是注释(可含前导空白)。 */
function isComment(line) {
  return /^\s*#/.test(line)
}

/** 判断一行是不是空白。 */
function isBlank(line) {
  return line.trim() === ''
}

/** 一行里**顶层** `- id: <x>` 的 id(必须顶格),不是则返回 null。
 *
 *  ⚠️ 判据刻意**要求顶格**:预设声明那一行(以及它的行列表)是**缩进**在
 *  `- insert:` / `config.plugins` 里的,把它们算成"组合层的条目"会让
 *  「原有条目有没有被吃掉」的自证彻底失真。
 */
function entryIdOf(line) {
  const match = /^-\s*id:\s*([^\s#]+)\s*$/.exec(line)
  return match === null ? null : match[1]
}

/**
 * 组合层**顶层条目**的 id 清单 —— 用来断言「清理没有顺手吃掉使用者的覆盖」。
 * 只认顶格的 `- id: x`;缩进的(预设的子行、`config.plugins` 里的行)一概不算。
 * @param text - 组合层文本。
 * @returns id 数组(按出现顺序)。
 */
export function listEntryIds(text) {
  const ids = []
  for (const line of text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')) {
    const id = entryIdOf(line)
    if (id !== null) ids.push(id)
  }
  return ids
}

/**
 * 去掉只含 `[]` 的行。
 *
 * `[]` 在 YAML 里是一个**完整的文档**。它只要留在文件里,后面就不能再跟任何条目 ——
 * 否则解析器读到第二个文档边界会直接报
 * `end of the stream or a document separator is expected`,宿主加载该 profile 失败。
 * 所以凡是要往文件里追加条目的路径,都必须先把这种行摘掉。
 * @param text - 组合层文本。
 * @returns 摘掉 `[]` 行、并去掉尾部空白的文本。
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
 * `cordis.patch.yml` 模板是「几行注释 + `[]`」,注释会让那个判断失手 → 受管段被追加到
 * `[]` 后面 → 写出非法 YAML → **该 profile 起不来**。判据必须是"语义上有没有条目"。
 * @param text - 组合层文本。
 * @returns 没有任何条目时为 true。
 */
export function hasNoEntry(text) {
  return dropBareArray(text).split('\n')
    .map(line => line.replace(/#.*$/, '').trim())
    .filter(line => line !== '')
    .length === 0
}

/**
 * 删掉受管段里**我们自己写的**内容,段内使用者/DSH 插入的顶层条目一个都不动。
 *
 * 受管段 = 哨兵之间的一切：说明头注释 + 包根 `cordis.patch.yml` 正文。而包根正文
 * **本身以顶格注释开头**(那 39 行文件头),所以不能只删「begin 后紧跟的注释 + insert 块」——
 * 旧实现正是如此,导致这些正文注释被留在段外、每次重跑再追加一份(幂等失败,
 * 见 findings-03 P2-12)。现在的判据是**按行分类**,段内只有两种行保留:
 *   1. 顶格的条目行(`- ` 开头)及其缩进子行 —— DSH 保存设置时插进来的覆盖;
 *   2. 与保留条目相邻的空行。
 * 其余(注释、孤立缩进行、`- insert:` 块、哨兵)全部清掉。
 *
 * 删完若一个条目都不剩,补回 `[]`:空文件不是合法的顶层数组,宿主加载该 profile 会
 * 报 `must be a top-level YAML array of loader patch entries`。
 * @param text - 组合层原文。
 * @returns {{text: string, removed: boolean, removedIds: string[], keptIds: string[]}} 结果与双方 id 清单。
 */
export function stripManagedSection(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const beginAt = lines.indexOf(MANAGED_BEGIN)
  const endAt = lines.lastIndexOf(MANAGED_END)
  if (beginAt === -1 || endAt === -1 || endAt < beginAt) {
    return { text, removed: false, removedIds: [], keptIds: listEntryIds(text) }
  }

  const doomed = new Set([beginAt, endAt])
  // 1. 段内的顶格 `- insert:` 块(我们那一条声明,连同全部缩进子行)
  let insertAt = beginAt + 1
  while (insertAt < endAt && (isComment(lines[insertAt]) || isBlank(lines[insertAt]))) insertAt += 1
  if (insertAt < endAt && /^- insert:\s*$/.test(lines[insertAt])) {
    let last = insertAt
    for (let index = insertAt + 1; index < endAt; index += 1) {
      const line = lines[index]
      if (isBlank(line)) continue
      if (/^\s/.test(line)) { last = index; continue }
      break // 顶格 → 那是别人的条目,到此为止
    }
    for (let index = insertAt; index <= last; index += 1) doomed.add(index)
  }
  // 2. 段内其余行:只保留顶格条目及其缩进子行
  let preserving = false
  for (let index = beginAt + 1; index < endAt; index += 1) {
    if (doomed.has(index)) continue
    const line = lines[index]
    if (/^-\s/.test(line)) { preserving = true; continue } // 顶格条目：保留
    if (line.trim() === '') { if (!preserving) doomed.add(index); continue }
    if (/^\s/.test(line)) { if (!preserving) doomed.add(index); continue }
    // 顶格非条目:注释、说明头、包根正文的文件头注释 —— 都属于本工具，清掉
    doomed.add(index)
    preserving = false
  }

  const removedIds = []
  const keptIds = []
  const kept = []
  for (let index = 0; index < lines.length; index += 1) {
    const id = entryIdOf(lines[index])
    if (doomed.has(index)) {
      if (id !== null) removedIds.push(id)
      continue
    }
    if (id !== null) keptIds.push(id)
    kept.push(lines[index])
  }

  const body = kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '')
  if (hasNoEntry(body)) {
    return { text: body === '' ? EMPTY_PATCH : `${body}\n${EMPTY_PATCH}`, removed: true, removedIds, keptIds }
  }
  return { text: `${body}\n`, removed: true, removedIds, keptIds }
}

/**
 * 摘掉旧版本(v0.0.2)留下的 `- id: agent-presets` 死行。
 *
 * 那一行在新版本里**不存在**(名册行改名 `agent-preset-registry`,且 schema 不收 `roots`),
 * 留着只会让 Loader 每次启动都吐一条「目标行不存在」的告警。它上方的说明注释块只在
 * **含有本插件字样**时才一并删掉 —— 免得误删使用者自己写在那里的注释。
 * @param text - 组合层原文。
 * @returns {{text: string, removed: boolean}} 结果与是否真的删掉了。
 */
export function stripDeadRosterEntry(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const at = lines.findIndex(line => entryIdOf(line) === DEAD_ROSTER_ROW_ID)
  if (at === -1) return { text, removed: false }

  const doomed = new Set([at])
  for (let index = at + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (isBlank(line)) continue
    if (/^\s/.test(line)) { doomed.add(index); continue }
    break
  }
  // 上方紧贴的注释块:只有它确实是我们当年生成的说明(含插件字样)才删
  const commentAt = []
  for (let index = at - 1; index >= 0 && isComment(lines[index]); index -= 1) commentAt.push(index)
  if (commentAt.some(index => lines[index].includes(PACKAGE_NAME))) {
    for (const index of commentAt) doomed.add(index)
  }

  const kept = lines.filter((_, index) => !doomed.has(index))
  const body = kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '')
  if (hasNoEntry(body)) return { text: body === '' ? EMPTY_PATCH : `${body}\n${EMPTY_PATCH}`, removed: true }
  return { text: `${body}\n`, removed: true }
}

/**
 * 生成**声明式 preset** 的受管段:把本包 `cordis.patch.yml` 的正文夹在哨兵之间。
 *
 * 为什么不在这里重新拼那一行:`cordis.patch.yml` 是本包**唯一的**组合行来源
 * (`dsh.bundle.patch` 也指向它)。物化时逐字照抄,profile 里那份就不会与包内那份漂移;
 * 想改 preset 只改包内那一份,再重跑 `install.mjs` 即可。
 * @param packagePatchText - 本包 `cordis.patch.yml` 的全文。
 * @param options - 生成选项。
 * @param options.reason - 写进注释头的「为什么走物化这条路」说明(多行字符串)。
 * @returns {{text: string, declares: boolean}} 受管段全文与正文是否确实声明了本预设。
 */
export function renderPresetSection(packagePatchText, options = {}) {
  const body = packagePatchText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\s*$/, '')
  const reason = options.reason === undefined ? [] : String(options.reason).split('\n')
  const parts = [
    MANAGED_BEGIN,
    '# 本段由 dsh-dev-workflow/install.mjs 生成与维护,请勿手改。',
    '# 撤销:node install.mjs --uninstall(逐行择除本段,段内不属于本工具的行不动)。',
    '#',
    '# 它把本包 cordis.patch.yml 里那一行**声明式 preset** 物化进 profile 的用户补丁层',
    '# (DSH 0.1.7-alpha.1 起 preset = 一行 @deepseek-ai/dsh-agent-preset,config.plugins',
    '#  就是行列表;旧的 agent-presets/<id>/ 目录与 roots 名册根已整体作废)。',
    '#',
    '# 正文与 <包>/cordis.patch.yml **逐字一致**:包内那份是唯一来源,改它再重跑 install.mjs。',
    '# ⚠️ 本段之外的行(包括被 DSH 保存时插进本段中间的那些)**不属于本工具**,不会被删。',
    ...reason.map(line => `# ${line}`),
    '',
    body,
    MANAGED_END,
  ]
  return {
    text: `${parts.join('\n')}\n`,
    declares: new RegExp(`^-\\s*insert:\\s*$`, 'm').test(body) && body.includes(PRESET_ROW_ID),
  }
}

/**
 * 写入或替换受管段。调用前应先用 `stripManagedSection` 摘掉旧段,于是这里几乎总是"追加";
 * 保留"替换"分支是为了容忍 `[]` 空壳与手写的旧形状。
 * @param text - 组合层原文。
 * @param section - 受管段全文。
 * @returns {{text: string, mode: 'appended' | 'replaced'}} 结果与动作。
 */
export function upsertManagedSection(text, section) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const begin = normalized.indexOf(MANAGED_BEGIN)
  const end = normalized.indexOf(MANAGED_END)
  if (begin !== -1 && end !== -1 && end > begin) {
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

/**
 * 组合层里是否有**宿主平面**的 `- id: dsh-dev-workflow` 行。
 *
 * 本插件的行**只**应该待在预设的 `config.plugins` 里(见包根 `cordis.patch.yml`),
 * 挂在宿主平面等于把七个工具与 24 份技能塞给**每一个**会话。发现就告警。
 * @param text - 组合层文本。
 * @returns 是否存在这样的行。
 */
export function hasLegacyRow(text) {
  return new RegExp(`^-\\s*id:\\s*${PRESET_ID}\\s*$`, 'm').test(text)
}

/**
 * 组合层里是否还有 `- id: agent-presets` 覆盖(顶格)。
 * @param text - 组合层文本。
 * @returns 是否存在这样的行。
 */
export function hasDeadRosterRow(text) {
  return new RegExp(`^-\\s*id:\\s*${DEAD_ROSTER_ROW_ID}\\s*$`, 'm').test(text)
}
