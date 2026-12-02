#!/usr/bin/env node
/**
 * dsh-dev-workflow — **路线覆盖核对**(修复路线 §7 建议;WP-21 / Q-05)
 *
 * 修复路线 §7 的口径:“发布前跑一次 scripts/check-roadmap.mjs:从分析报告提取
 * F/B/A/T/U/E/Q/M/P 编号,与本路线映射表比对;缺一个就 fail。这样‘全量’不是靠人眼。”
 *
 * 检查项:
 *   ① 分析报告里出现的每个编号都必须在路线文档中出现(缺失 → exit 1);
 *   ② 路线 §1「全量问题 → 工作包映射」表的 WP 覆盖数(N 列)合计必须 = 98
 *      (WP-00 没有问题 ID,按 0 计;N 列解析不了的行回退数覆盖列里的编号并告警);
 *   ③ §1 **逐行**核对:该行“覆盖 ID”列解析出的编号数必须 === 该行 N 列
 *      (容错:范围写法如 `B-01..B-06` 展开计数;`—`/空 = 0;不一致 → exit 1);
 *   ④ §1 全表编号**唯一**:同一 ID 不得出现在两个 WP 行(重复 → exit 1);
 *   ⑤ 打印两份文档的**每类编号计数**、§1 每行 `WP / N / 实际` 摘要与缺失清单。
 *
 * 说明:分析报告正文只给 B/F 编号,A/T/U/E/Q/M/P 是路线为分析第 2.3/3–7 节补的编号
 * (见路线 §1 的注)。所以 ① 只覆盖分析报告实际出现的编号,类目齐全性由 ② 的 98 合计兜底。
 *
 * 用法:
 *   node scripts/check-roadmap.mjs
 *   node scripts/check-roadmap.mjs --analysis <分析报告> --roadmap <修复路线>
 *   node scripts/check-roadmap.mjs --strict        # 文档缺失 = exit 2(CI/发布)
 *
 * 默认路径(ROOT = 插件包根):
 *   <ROOT>/../docs/workflow/插件深度分析-20261202.md
 *   <ROOT>/../docs/workflow/修复路线-20261202.md
 * 两份文档是**工作区流程产出**、不在包内:装到别处时找不到 → 打印 SKIPPED 并 exit 0
 * (跳过 ≠ 通过;--strict 下按失败处理)。无宿主依赖、只读;可被 preflight 直接调用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const DEFAULT_ANALYSIS = path.join(ROOT, '..', 'docs', 'workflow', '插件深度分析-20261202.md')
const DEFAULT_ROADMAP = path.join(ROOT, '..', 'docs', 'workflow', '修复路线-20261202.md')
const ID_RE = /\b(?:F|B|A|T|U|E|Q|M|P)-\d{2}\b/g
/** 覆盖列里的范围写法:`B-01..B-06`(端点前缀可省略;也认 `…`/`~`/`～`/`至`)。 */
const RANGE_RE = /\b([A-Z])-(\d{2})\s*(?:\.\.+|…|~|～|至)\s*(?:([A-Z])-)?(\d{2})\b/g
const EXPECTED_TOTAL = 98
/** 报告/路线的类目顺序(B 30 + A 8 + T 10 + U 12 + E 8 + Q 10 + M 10 + P 5 + F 5)。 */
const PREFIX_ORDER = ['B', 'A', 'T', 'U', 'E', 'Q', 'M', 'P', 'F']
const USAGE = '用法:node scripts/check-roadmap.mjs [--analysis <分析报告>] [--roadmap <修复路线>] [--strict]'

function parseArgs(argv) {
  const opts = { analysis: DEFAULT_ANALYSIS, roadmap: DEFAULT_ROADMAP, strict: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--strict') { opts.strict = true; continue }
    if (arg === '--help' || arg === '-h') { opts.help = true; continue }
    if (arg === '--analysis' || arg.startsWith('--analysis=')) {
      const value = arg === '--analysis' ? argv[i + 1] : arg.slice('--analysis='.length)
      if (!value || value.startsWith('--')) throw new Error('--analysis 需要一个文件路径')
      opts.analysis = path.resolve(value)
      if (arg === '--analysis') i += 1
      continue
    }
    if (arg === '--roadmap' || arg.startsWith('--roadmap=')) {
      const value = arg === '--roadmap' ? argv[i + 1] : arg.slice('--roadmap='.length)
      if (!value || value.startsWith('--')) throw new Error('--roadmap 需要一个文件路径')
      opts.roadmap = path.resolve(value)
      if (arg === '--roadmap') i += 1
      continue
    }
    throw new Error(`未知参数:${arg}`)
  }
  return opts
}

/** 抽一份文档里所有 `X-\d{2}` 编号(去重;只认 9 类前缀,`\b` 防止把 `XF-01` 当 F-01)。 */
function extractIds(text) {
  const ids = new Set()
  for (const hit of String(text).match(ID_RE) || []) ids.add(hit)
  return ids
}

function countByPrefix(ids) {
  const counts = {}
  for (const prefix of PREFIX_ORDER) counts[prefix] = 0
  for (const id of ids) {
    const prefix = id[0]
    if (Object.prototype.hasOwnProperty.call(counts, prefix)) counts[prefix] += 1
  }
  return counts
}

/** `B 30 / A 8 / …` —— 每类都打印(0 也打印,便于看出编号分布差异)。 */
function formatCounts(counts) {
  return PREFIX_ORDER.map((prefix) => `${prefix} ${counts[prefix]}`).join(' / ')
}

/** 编号排序:先按类目(PREFIX_ORDER),再按数字。 */
function compareIds(a, b) {
  const pa = PREFIX_ORDER.indexOf(a[0])
  const pb = PREFIX_ORDER.indexOf(b[0])
  if (pa !== pb) return pa - pb
  return Number(a.slice(2)) - Number(b.slice(2))
}

function sortIds(ids) {
  return [...ids].sort(compareIds)
}

/**
 * 展开“覆盖 ID”列里的编号。
 *
 * 范围写法 `B-01..B-06`(也认 `…`/`~`/`～`/`至`;端点前缀可省略)按**闭区间**展开
 * 计数 —— 旧实现只数 `ID_RE` 命中次数,`B-01..B-06` 会被数成 2、与 N=6 误报不一致。
 * `—`/空/纯说明文字 → 0 个 ID。同一编号在列里重复出现只计 1 个,并回一条 `dup` 告警。
 *
 * @returns {{ids:string[], dup:string[], ranges:Array<{raw:string,count:number}>, warnings:string[]}}
 */
function parseIdCell(cell) {
  const text = String(cell === undefined || cell === null ? '' : cell)
  const ids = []
  const seen = new Set()
  const dup = []
  const ranges = []
  const warnings = []
  const add = (id) => {
    if (seen.has(id)) {
      if (!dup.includes(id)) dup.push(id)
      return
    }
    seen.add(id)
    ids.push(id)
  }
  let rest = text
  for (const match of text.matchAll(RANGE_RE)) {
    const [raw, prefix, from, endPrefixRaw, to] = match
    const start = Number(from)
    const end = Number(to)
    const endPrefix = endPrefixRaw || prefix
    if (endPrefix !== prefix) {
      warnings.push(`范围「${raw}」两端前缀不同,按两个端点计`)
      add(`${prefix}-${from}`)
      add(`${endPrefix}-${to}`)
    } else if (end < start) {
      warnings.push(`范围「${raw}」倒序,按两个端点计`)
      add(`${prefix}-${from}`)
      add(`${endPrefix}-${to}`)
    } else {
      for (let i = start; i <= end; i += 1) add(`${prefix}-${String(i).padStart(2, '0')}`)
      ranges.push({ raw, count: end - start + 1 })
      if (end > 99) warnings.push(`范围「${raw}」超过两位数编号,仍按 ${end - start + 1} 个展开计数`)
    }
    rest = rest.split(raw).join(' ')
  }
  for (const hit of rest.match(ID_RE) || []) add(hit)
  return { ids, dup, ranges, warnings }
}

/**
 * 解析路线 §1 的映射表。
 *
 * 行形如 `| WP-01 | 状态落盘安全 | B-01, B-12, … | 6 |`;只认首列 `WP-\d{2}` 的行,
 * 用**倒数第二列**数编号、**最后一列**取 N。容错:
 *   · N 列是 `—`/空 → 该行按 0 计(WP-00 就是这种);
 *   · N 列其它非数字 → 回退数覆盖列里的编号,并记一条告警(不静默);
 *   · 覆盖列范围写法 `B-01..B-06` → 展开按 6 个计;
 *   · N 与覆盖列编号数不一致 → 该行 `countOk=false`(调用方按失败处理);
 *   · 同一 ID 出现在两个不同 WP 行 → 收进 `duplicates`(调用方按失败处理)。
 *
 * @returns {{found:boolean, rows:Array<{wp:string,n:number,nDisplay:string,ids:string[],idCount:number,countOk:boolean,idCell:string}>, sum:number, warnings:string[], duplicates:Array<{id:string,wps:string[]}>}}
 */
function parseMappingTable(text) {
  const lines = String(text).split(/\r?\n/)
  const start = lines.findIndex((line) => /^##\s*1[.、\s]/.test(line))
  if (start === -1) return { found: false, rows: [], sum: 0, warnings: ['未找到 §1 标题,无法定位映射表'], duplicates: [] }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+\d/.test(lines[i])) { end = i; break }
  }

  const rows = []
  const warnings = []
  const seen = new Set()
  for (let i = start; i < end; i += 1) {
    const line = lines[i].trim()
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    if (cells.length < 4) continue
    const wp = cells[0].replace(/[`*]/g, '').trim()
    if (!/^WP-\d{2}$/.test(wp)) continue
    if (seen.has(wp)) warnings.push(`${wp} 在 §1 表里出现不止一次`)
    seen.add(wp)

    const idCell = cells[cells.length - 2]
    const nCell = cells[cells.length - 1]
    const parsed = parseIdCell(idCell)
    for (const warning of parsed.warnings) warnings.push(`${wp}:${warning}`)
    if (parsed.dup.length > 0) warnings.push(`${wp} 覆盖列里重复写了 ${parsed.dup.join(', ')}`)
    const idCount = parsed.ids.length
    const nClean = nCell.replace(/[`*\s]/g, '')
    const nDash = /^[—–-]+$/.test(nCell.replace(/\s/g, '')) || nClean === ''
    let n = 0
    let countOk = true
    if (/^\d+$/.test(nClean)) {
      n = Number(nClean)
      countOk = n === idCount
    } else if (nDash) {
      n = 0
    } else {
      n = idCount
      warnings.push(`${wp} 的 N 列「${nCell}」无法解析,按覆盖列里的 ${n} 个编号计`)
    }
    rows.push({ wp, n, nDisplay: nDash ? '—' : nCell, ids: parsed.ids, idCount, countOk, idCell })
  }
  const sum = rows.reduce((acc, row) => acc + row.n, 0)

  // 全表编号唯一:同一 ID 出现在两个不同 WP 行 = 覆盖分类自相矛盾
  const byId = new Map()
  for (const row of rows) {
    for (const id of row.ids) {
      if (!byId.has(id)) byId.set(id, [])
      const wps = byId.get(id)
      if (!wps.includes(row.wp)) wps.push(row.wp)
    }
  }
  const duplicates = [...byId.entries()]
    .filter(([, wps]) => wps.length > 1)
    .map(([id, wps]) => ({ id, wps }))
    .sort((a, b) => compareIds(a.id, b.id))
  return { found: true, rows, sum, warnings, duplicates }
}

function readText(file, label) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    console.error(`✗ 读不到${label}:${file}(${error && error.message ? error.message : error})`)
    return null
  }
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`✗ ${error.message}`)
    console.error(USAGE)
    return 2
  }
  if (opts.help) {
    console.log(USAGE)
    return 0
  }

  const missingFiles = []
  if (!fs.existsSync(opts.analysis)) missingFiles.push({ label: '分析报告', file: opts.analysis })
  if (!fs.existsSync(opts.roadmap)) missingFiles.push({ label: '修复路线', file: opts.roadmap })
  if (missingFiles.length > 0) {
    for (const item of missingFiles) console.log(`⚠️ 找不到${item.label}:${item.file}`)
    console.log('⚠️ SKIPPED(找不到分析报告/路线,跳过)')
    if (opts.strict) {
      console.log('✗ --strict:文档缺失按失败处理(exit 2)')
      return 2
    }
    return 0
  }

  const analysisText = readText(opts.analysis, '分析报告')
  const roadmapText = readText(opts.roadmap, '修复路线')
  if (analysisText === null || roadmapText === null) return 1

  const analysisIds = extractIds(analysisText)
  const roadmapIds = extractIds(roadmapText)
  const analysisCounts = countByPrefix(analysisIds)
  const roadmapCounts = countByPrefix(roadmapIds)
  const missingIds = sortIds([...analysisIds].filter((id) => !roadmapIds.has(id)))
  const table = parseMappingTable(roadmapText)
  const totalOk = table.found && table.rows.length > 0 && table.sum === EXPECTED_TOTAL
  const roadmapOnlyCategories = PREFIX_ORDER.filter(
    (prefix) => roadmapCounts[prefix] > 0 && analysisCounts[prefix] === 0,
  )

  console.log('──────────────── 路线覆盖核对 ────────────────')
  console.log(`分析报告:${opts.analysis}`)
  console.log(`  编号分布:${formatCounts(analysisCounts)}(共 ${analysisIds.size} 个唯一编号)`)
  console.log(`修复路线:${opts.roadmap}`)
  console.log(`  编号分布:${formatCounts(roadmapCounts)}(共 ${roadmapIds.size} 个唯一编号)`)
  if (roadmapOnlyCategories.length > 0) {
    console.log(`  · ${roadmapOnlyCategories.join('/')} 是路线补编号(分析报告正文未用这些编号,见路线 §1);`)
    console.log(`    ① 只能核对分析报告实际出现的 ${analysisIds.size} 个编号,全类目由 ② 的 ${EXPECTED_TOTAL} 合计兜底。`)
  }

  if (missingIds.length === 0) {
    console.log(`① 分析报告编号 → 路线:全部存在(${analysisIds.size}/${analysisIds.size})`)
  } else {
    console.log(`✗ ① 分析报告编号 → 路线:缺失 ${missingIds.length}/${analysisIds.size}`)
  }

  if (!table.found) {
    console.log('✗ ② 路线 §1 映射表:未找到(无法核对覆盖合计)')
  } else if (table.rows.length === 0) {
    console.log('✗ ② 路线 §1 映射表:没有解析到任何 WP 行')
  } else if (table.sum !== EXPECTED_TOTAL) {
    console.log(`✗ ② 路线 §1 映射表:${table.rows.length} 个 WP 行,覆盖数合计 ${table.sum}(期望 ${EXPECTED_TOTAL},差 ${EXPECTED_TOTAL - table.sum})`)
  } else {
    console.log(`② 路线 §1 映射表:${table.rows.length} 个 WP 行,覆盖数合计 ${table.sum}(期望 ${EXPECTED_TOTAL})`)
  }
  // ③ / ④ 基于 §1 逐行解析结果
  const rowMismatches = table.found ? table.rows.filter((row) => !row.countOk) : []
  const rowsOk = table.found && table.rows.length > 0 && rowMismatches.length === 0
  const dupOk = table.found && table.rows.length > 0 && table.duplicates.length === 0
  if (!table.found || table.rows.length === 0) {
    console.log('✗ ③ §1 逐行核对:无法解析映射表(N 列 vs 覆盖列编号数)')
    console.log('✗ ④ §1 编号唯一性:无法解析映射表')
  } else {
    console.log('③ §1 逐行核对(WP / N / 实际;范围写法已展开):')
    for (const row of table.rows) {
      console.log(`   ${row.countOk ? '✓' : '✗'} ${row.wp} / ${row.nDisplay} / ${row.idCount}`)
    }
    if (rowMismatches.length === 0) {
      console.log(`③ §1 逐行核对:${table.rows.length} 行全部一致`)
    } else {
      console.log(`✗ ③ §1 逐行核对:${rowMismatches.length} 行不一致`)
      for (const row of rowMismatches) {
        const diff = row.idCount - row.n
        console.log(`   · ${row.wp}:N=${row.nDisplay},覆盖列解析出 ${row.idCount} 个编号(${diff > 0 ? '+' : ''}${diff};「${row.idCell}」)`)
      }
    }
    if (table.duplicates.length === 0) {
      console.log('④ §1 编号唯一性:无跨 WP 重复')
    } else {
      console.log(`✗ ④ §1 编号唯一性:${table.duplicates.length} 个编号跨 WP 重复`)
      for (const dupe of table.duplicates) console.log(`   · ${dupe.id} 同时出现在 ${dupe.wps.join(', ')}`)
    }
  }
  for (const warning of table.found ? table.warnings : []) console.log(`⚠️ ${warning}`)
  console.log(missingIds.length === 0
    ? '⑤ 缺失清单:无'
    : `⑤ 缺失清单(${missingIds.length}):${missingIds.join(', ')}`)

  console.log('──────────────── 核对结果 ────────────────')
  if (missingIds.length === 0 && totalOk && rowsOk && dupOk) {
    console.log(`✅ 路线覆盖核对通过(${analysisIds.size} 个分析编号全在路线里;§1 覆盖合计 ${EXPECTED_TOTAL};${table.rows.length} 行 N=实际;编号无跨 WP 重复)`)
    return 0
  }
  const reasons = []
  if (missingIds.length > 0) reasons.push(`缺失 ${missingIds.length} 个编号`)
  if (!totalOk) reasons.push(`§1 覆盖合计 ${table.found ? table.sum : '无法解析'} ≠ ${EXPECTED_TOTAL}`)
  if (!rowsOk) {
    reasons.push(table.found && table.rows.length > 0
      ? `§1 ${rowMismatches.length} 行 N≠实际`
      : '§1 逐行核对无法解析')
  }
  if (!dupOk) {
    reasons.push(table.found && table.rows.length > 0
      ? `§1 ${table.duplicates.length} 个编号跨 WP 重复`
      : '§1 编号唯一性无法核对')
  }
  console.log(`✗ 路线覆盖核对失败:${reasons.join(';')}`)
  return 1
}

process.exitCode = main()
