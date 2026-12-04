#!/usr/bin/env node
/**
 * dsh-dev-workflow — Token 预算基线/阈值检查(WP-17,T-01/T-02/T-03/T-05/T-08/T-09)。
 *
 * **不依赖宿主**:用一份假 ctx 走 `apply()` 拿注册给模型的工具定义(不执行任何工具),
 * 直接读随包技能 frontmatter,按平台取 ENV_NOTES。可在 CI/无 DSH 的机器上跑。
 *
 * 口径:
 *   · 工具定义 = `JSON.stringify({name,description,parameters})` 的 UTF-8 字节。
 *     - `active`(阈值对象):合并后的新工具面 relay / relay_spawn / workflow_state / api_contract
 *       —— 旧名 thin wrapper 是 0.2.0 要删的兼容层,不计入产品阈值,单列 `legacy`。
 *   · 技能目录 = 24 份 SKILL.md frontmatter description 的 UTF-8 字节总和。
 *   · 每子会话固定脚手架 = active 工具定义字符数 + 技能目录字符数 + 最重角色
 *     (persona + ENV_NOTES + TEAM_NOTES)字符数,按 **chars / 3.5** 估 token。
 *   · 回执样本 = 用真实 render 函数渲染一份典型回执(status/load/ledger 回落)的字节。
 *
 * 阈值(任一不满足 exit 1):
 *   · 工具定义(active) ≤ 8.5 KB(0.3.x:新增 engine/需求轮次/一句话开工;总量仍因删旧名而下降)
 *   · 技能目录 ≤ 5.6 KB
 *   · 每子会话固定脚手架 ≤ 3.8k token(chars/3.5)
 *
 * 用法:`node scripts/measure-tokens.mjs`(可选 `--json` 输出机器可读结果)。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../lib/feature.js'
import { createStateTools } from '../lib/state-tools.js'
import { renderLedger } from '../lib/utils.js'
import { readSkill } from '../lib/skills.js'
import {
  PERSONAS,
  ENV_NOTES_BY_PLATFORM,
  TEAM_NOTES,
  VERSION,
} from '../lib/constants.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const LEGACY_ALIAS_RE = /^workflow_state_(status|load|save|use|approve)$/
const LIMITS = {
  toolsActiveBytes: 8.5 * 1024,
  skillsCatalogBytes: 5.6 * 1024,
  scaffoldTokens: 3800,
  charsPerToken: 3.5,
}

const bytesOf = (s) => Buffer.byteLength(String(s === undefined || s === null ? '' : s), 'utf8')
const charsOf = (s) => [...String(s === undefined || s === null ? '' : s)].length
const pct = (n, d) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : '—')

/** 假宿主:只为拿到注册定义;不执行工具、不写工作区。 */
function captureRegisteredTools() {
  const registered = []
  const services = {
    tools: { register: (def) => { registered.push(def); return () => {} }, schemas: () => [] },
    skills: { registerProvider: () => () => {} },
    agentPresets: { list: async () => [] },
    agents: { get: () => null, roots: () => [], currentInitiator: () => null },
    subagents: {
      list: () => ['spawn'],
      getProvider: () => undefined,
      sendMessage: async () => 'measure-only',
      startActivation: async () => ({ childId: 'measure-only' }),
    },
    sessionProjections: { stateOf: () => 'dsh-dev-workflow' },
    agentTeams: undefined,
  }
  const ctx = {
    get: (n) => services[n],
    on: () => () => {},
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
    tools: services.tools,
  }
  apply(ctx, { stateStore: 'memory' })
  return registered
}

function toolRows() {
  const rows = captureRegisteredTools().map((t) => {
    const json = JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters })
    return {
      name: t.name,
      legacy: LEGACY_ALIAS_RE.test(String(t.name)),
      bytes: bytesOf(json),
      chars: charsOf(json),
      descChars: charsOf(t.description),
    }
  })
  const pick = (legacy) => rows.filter((r) => r.legacy === legacy)
  return {
    rows,
    active: pick(false),
    legacy: pick(true),
    activeBytes: pick(false).reduce((n, r) => n + r.bytes, 0),
    activeChars: pick(false).reduce((n, r) => n + r.chars, 0),
    legacyBytes: pick(true).reduce((n, r) => n + r.bytes, 0),
  }
}

function skillCatalog() {
  const dirs = fs.readdirSync(path.join(ROOT, 'skills'))
    .filter((n) => {
      try { return fs.statSync(path.join(ROOT, 'skills', n)).isDirectory() } catch { return false }
    })
  const rows = []
  let missing = 0
  for (const dir of dirs) {
    const r = readSkill(path.join(ROOT, 'skills', dir))
    if (!r || !r.skill) { missing += 1; continue }
    rows.push({
      name: r.skill.name,
      bytes: bytesOf(r.skill.description),
      chars: charsOf(r.skill.description),
    })
  }
  return {
    rows,
    missing,
    bytes: rows.reduce((n, r) => n + r.bytes, 0),
    chars: rows.reduce((n, r) => n + r.chars, 0),
  }
}

function fixedPrompt() {
  const env = ENV_NOTES_BY_PLATFORM[process.platform] || ENV_NOTES_BY_PLATFORM.dev
  const rows = Object.keys(PERSONAS).map((role) => {
    const personaChars = charsOf(PERSONAS[role])
    const envChars = charsOf(env)
    const teamChars = charsOf(TEAM_NOTES)
    const total = personaChars + envChars + teamChars
    return { role, personaChars, envChars, teamChars, chars: total, bytes: bytesOf(PERSONAS[role]) + bytesOf(env) + bytesOf(TEAM_NOTES) }
  })
  const max = rows.reduce((a, b) => (b.chars > a.chars ? b : a), rows[0])
  return { rows, max, envChars: charsOf(env), teamChars: charsOf(TEAM_NOTES) }
}

/**
 * 回执样本用真实 renderer 渲染**典型值**。这些不是执行结果,所以不碰工作区;
 * 目的只是把"模型每次调用要看多少字"固定在可比较的基线上。
 */
function receiptSamples() {
  // 延迟 import,避免脚本顶部把状态工具与 DOM/宿主相机耦合。
  const stateSample = {
    op: 'status', status: 'active', version: VERSION,
    versions: { loaded: VERSION, disk: VERSION, mismatch: false, build: { changed: false } },
    root: 'F:/work/project', gate: 'file', gateSource: 'file',
    targetPath: 'docs/workflow/流程状态.md', hasState: true,
    phase: 'be', phaseNext: 'fe/qa', phaseAt: '2026-12-02 10:00:00',
    todoOpen: 6, progress: '已完成:② 架构师\n下一步:③ 后端开发按契约实现登录接口', progressTotal: 60,
    profileId: 'standard', ledgerPending: 18, ledgerFileExists: true,
    roleSkills: '角色技能:23/23 个已注册(本 root 已激活;引导技能 2 份不按角色收窄)',
    roleSkillsHint: 'ℹ️ 技能按会话 cwd 匹配;11 份栈专属技能无法按项目栈过滤,按需加载即可(与本项目无关的忽略)',
    apiSkill: 'skill api-architect=已注册(api-contract 工具可用)',
    gateWarn: [], profiles: { error: '', invalid: [] },
    health: {
      store: { ok: true, blocked: false, error: '', bytes: 24576, warn: false },
      profiles: { ok: true, error: '', invalid: 0 },
      team: { ok: true, enabled: false, error: '' },
      skills: { ok: true, registered: true, error: '' },
    },
    persistCheck: { match: true, relPath: 'docs/workflow/流程状态.md', expected: 'a'.repeat(64), at: '2026-12-02 10:00:00' },
    requirementView: '需求确认:✅ 已登记(by=user)',
    note: '正常',
  }
  const loadSample = {
    op: 'load', status: 'loaded', version: VERSION,
    versions: { loaded: VERSION, disk: VERSION, mismatch: false },
    root: 'F:/work/project', gate: 'file', gateSource: 'file',
    targetPath: 'docs/workflow/流程状态.md', profileId: 'standard',
    title: '流程状态',
    progress: '已完成:② 架构师\n下一步:③ 后端开发按契约实现登录接口',
    requirementView: '需求确认:✅ 已登记(by=user)',
    requirement: '【需求确认小节】\n- ✅ 已登记:by=user',
    outputs: '- docs/workflow/架构师.md',
    apiSpecs: '- docs/api/openapi.yaml | lint=ERROR 0(verdict=pass)',
    todos: '- [ ] 实现登录接口\n- [ ] 补测试', todoOpen: 2, todoShown: 2,
    todoRows: ['- [ ] 实现登录接口', '- [ ] 补测试'],
    contractLog: '- 2026-12-02 v1.2 增加登录接口',
    risks: '- 无',
    note: '状态文档 1860 字;要全文摘要传 full=true',
  }
  // 台账回落(插件直写失败):全文 200 行不直接回,默认只回摘要+写盘指令。
  const rows = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 1,
    ts: '2026-12-02 10:00:00',
    from: i % 2 === 0 ? 'pm' : 'be',
    to: i % 2 === 0 ? 'be' : 'pm',
    status: '✅ 已转发',
    note: 'relay action=send',
    summary: `第 ${i + 1} 行互呼摘要:契约/实现/测试的往返结论`,
  }))
  const ledgerDoc = renderLedger(rows, {
    project: 'F:/work/project',
    profile: 'standard',
    stateFile: 'docs/workflow/流程状态.md',
    limit: 8,
    windowMs: 600000,
  })
  const ledgerFallback = [
    'relay ok',
    '项目根:F:/work/project —— 本回执只对**这个根**有效(同名角色在别的项目里是另一个人)',
    '投递:— **仅判定,正文未投递**',
    `插件落盘失败(EPERM:denied);台账 ${charsOf(ledgerDoc)} 字超过回落阈值 8000,默认不贴全文 —— 重跑 relay action=ledger full=true 取 documentText,或让主会话直写 docs/workflow/协作台账.md`,
    '→ 重跑 relay action=ledger full=true 取全文(只多一次调用)',
    '→ 或让主会话/协调者直写 docs/workflow/协作台账.md',
    '台账预览(全文已省略,最近 5 行摘要):',
    ...rows.slice(-5).reverse().map((r) => `  #${r.seq} ${r.ts} @${r.from}→@${r.to} [${r.status}] ${r.summary}`),
    `全文已省略:${charsOf(ledgerDoc)} 字(阈值 8000);重跑 action=ledger full=true 取 documentText`,
  ].join('\n')

  return {
    rows: [
      { name: 'status', bytes: bytesOf(renderStateText('status', stateSample)), chars: charsOf(renderStateText('status', stateSample)) },
      { name: 'load', bytes: bytesOf(renderStateText('load', loadSample)), chars: charsOf(renderStateText('load', loadSample)) },
      { name: 'ledger-full-200', bytes: bytesOf(ledgerDoc), chars: charsOf(ledgerDoc) },
      { name: 'ledger-fallback', bytes: bytesOf(ledgerFallback), chars: charsOf(ledgerFallback) },
    ],
  }
}

/** 用真实 renderState 渲染样本(不执行工具)。 */
function renderStateText(_op, sample) {
  const { renderState } = createStateTools({ rt: { name: 'dsh-dev-workflow', version: VERSION } })
  return renderState(sample)[0].text
}

function printTable(title, rows, columns) {
  console.log(`\n## ${title}`)
  const widths = columns.map((c) => Math.max(c.label.length, ...rows.map((r) => String(c.get(r)).length)))
  console.log(columns.map((c, i) => c.label.padEnd(widths[i])).join('  '))
  console.log(widths.map((w) => '-'.repeat(w)).join('  '))
  for (const r of rows) console.log(columns.map((c, i) => String(c.get(r)).padEnd(widths[i])).join('  '))
}

function check(label, value, limit, unit) {
  const ok = value <= limit
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${value}${unit} / ${limit}${unit} (${pct(value, limit)})`)
  return ok
}

function main() {
  console.log(`# dsh-dev-workflow v${VERSION} · token 预算基线`)
  console.log(`# 平台=${process.platform};口径=bytes(UTF-8),脚手架 token 估算=chars/${LIMITS.charsPerToken}`)

  const tools = toolRows()
  printTable('工具定义(bytes)', tools.rows, [
    { label: 'tool', get: (r) => r.name },
    { label: 'kind', get: (r) => (r.legacy ? 'legacy' : 'active') },
    { label: 'bytes', get: (r) => r.bytes },
    { label: 'chars', get: (r) => r.chars },
    { label: 'descChars', get: (r) => r.descChars },
  ])
  console.log(`\nactive(阈值对象)= ${tools.activeBytes} bytes / ${tools.activeChars} chars`)
  console.log(`legacy(旧名 wrapper,0.2.0 删除)= ${tools.legacyBytes} bytes`)
  console.log(`all registered = ${tools.activeBytes + tools.legacyBytes} bytes`)

  const skills = skillCatalog()
  printTable('技能目录描述(bytes)', skills.rows, [
    { label: 'skill', get: (r) => r.name },
    { label: 'bytes', get: (r) => r.bytes },
    { label: 'chars', get: (r) => r.chars },
  ])
  console.log(`\n技能目录合计= ${skills.bytes} bytes / ${skills.chars} chars(${skills.rows.length} 份${skills.missing > 0 ? `;${skills.missing} 份读不出` : ''})`)

  const fixed = fixedPrompt()
  printTable('每角色固定文本(persona+ENV+TEAM)', fixed.rows, [
    { label: 'role', get: (r) => r.role },
    { label: 'persona', get: (r) => r.personaChars },
    { label: 'env', get: (r) => r.envChars },
    { label: 'team', get: (r) => r.teamChars },
    { label: 'chars', get: (r) => r.chars },
    { label: 'bytes', get: (r) => r.bytes },
  ])
  const scaffoldChars = tools.activeChars + skills.chars + fixed.max.chars
  const scaffoldTokens = scaffoldChars / LIMITS.charsPerToken
  console.log(`\n最重角色= ${fixed.max.role}(${fixed.max.chars} chars);`
    + `脚手架=active ${tools.activeChars} + 技能 ${skills.chars} + 角色 ${fixed.max.chars} = ${scaffoldChars} chars`
    + ` → ${scaffoldTokens.toFixed(1)} token(chars/${LIMITS.charsPerToken})`)

  const receipts = receiptSamples()
  printTable('回执样本(bytes)', receipts.rows, [
    { label: 'sample', get: (r) => r.name },
    { label: 'bytes', get: (r) => r.bytes },
    { label: 'chars', get: (r) => r.chars },
  ])

  console.log('\n## 阈值检查')
  const checks = [
    check('工具定义(active)', tools.activeBytes, LIMITS.toolsActiveBytes, 'B'),
    check('技能目录', skills.bytes, LIMITS.skillsCatalogBytes, 'B'),
    check('每子会话固定脚手架', Number(scaffoldTokens.toFixed(1)), LIMITS.scaffoldTokens, ' token'),
  ]
  const ok = checks.every(Boolean)
  console.log(`\n结果:${ok ? 'OK' : 'FAIL'}(页面 token 口径:工具/技能按 bytes,脚手架按 chars/${LIMITS.charsPerToken})`)
  return ok
}

try {
  const ok = main()
  // 用 exitCode 而不是 process.exit():避免管道/重定向时 stdout 还没刷完就被截断。
  process.exitCode = ok ? 0 : 1
} catch (e) {
  console.error(`measure-tokens 失败:${(e && e.stack) || e}`)
  process.exitCode = 1
}
