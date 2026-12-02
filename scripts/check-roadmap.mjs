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
 *   ③ 打印两份文档的**每类编号计数**与缺失清单。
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

function sortIds(ids) {
  return [...ids].sort((a, b) => {
    const pa = PREFIX_ORDER.indexOf(a[0])
    const pb = PREFIX_ORDER.indexOf(b[0])
    if (pa !== pb) return pa - pb
    return Number(a.slice(2)) - Number(b.slice(2))
  })
}

/**
 * 解析路线 §1 的映射表。
 *
 * 行形如 `| WP-01 | 状态落盘安全 | B-01, B-12, … | 6 |`;只认首列 `WP-\d{2}` 的行,
 * 用**倒数第二列**数编号、**最后一列**取 N。容错:
 *   · N 列是 `—`/空 → 该行按 0 计(WP-00 就是这种);
 *   · N 列其它非数字 → 回退数覆盖列里的编号,并记一条告警(不静默);
 *   · N 与覆盖列编号数不一致 → 记一条告警(仍按 N 求和,因为 §7 的核对口径是 N 列)。
 *
 * @returns {{found:boolean, rows:Array<{wp:string,n:number}>, sum:number, warnings:string[]}}
 */
function parseMappingTable(text) {
  const lines = String(text).split(/\r?\n/)
  const start = lines.findIndex((line) => /^##\s*1[.、\s]/.test(line))
  if (start === -1) return { found: false, rows: [], sum: 0, warnings: ['未找到 §1 标题,无法定位映射表'] }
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
    const idCount = (idCell.match(ID_RE) || []).length
    const nClean = nCell.replace(/[`*\s]/g, '')
    let n = 0
    if (/^\d+$/.test(nClean)) {
      n = Number(nClean)
    } else if (/^[—–-]+$/.test(nCell.replace(/\s/g, '')) || nClean === '') {
      n = 0
    } else {
      n = idCount
      warnings.push(`${wp} 的 N 列「${nCell}」无法解析,按覆盖列里的 ${n} 个编号计`)
    }
    if (n !== idCount) warnings.push(`${wp} 的 N 列=${n},但覆盖列里数到 ${idCount} 个编号`)
    rows.push({ wp, n })
  }
  const sum = rows.reduce((acc, row) => acc + row.n, 0)
  return { found: true, rows, sum, warnings }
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
  for (const warning of table.found ? table.warnings : []) console.log(`⚠️ ${warning}`)
  console.log(missingIds.length === 0
    ? '③ 缺失清单:无'
    : `③ 缺失清单(${missingIds.length}):${missingIds.join(', ')}`)

  console.log('──────────────── 核对结果 ────────────────')
  if (missingIds.length === 0 && totalOk) {
    console.log(`✅ 路线覆盖核对通过(${analysisIds.size} 个分析编号全在路线里;§1 覆盖合计 ${EXPECTED_TOTAL})`)
    return 0
  }
  const reasons = []
  if (missingIds.length > 0) reasons.push(`缺失 ${missingIds.length} 个编号`)
  if (!totalOk) reasons.push(`§1 覆盖合计 ${table.found ? table.sum : '无法解析'} ≠ ${EXPECTED_TOTAL}`)
  console.log(`✗ 路线覆盖核对失败:${reasons.join(';')}`)
  return 1
}

process.exitCode = main()
