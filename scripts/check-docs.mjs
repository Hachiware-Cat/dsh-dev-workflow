#!/usr/bin/env node
/**
 * dsh-dev-workflow — **文档/计数漂移检查**(WP-21 / Q-05 / P-05)。
 *
 * 目标:让"代码改了、文档没改"变成会失败的检查,而不是靠人眼。
 * 检查项(只做能稳定判定的,避免误报):
 *   1. 技能份数:代码(ROLE_SKILLS + BOOTSTRAP_SKILLS + api-architect) vs README/使用说明的「N 份」;
 *   2. relay action 数:源码 `const ACTIONS = [...]` vs 文档「12 个 action」;
 *   3. 工具面叙事:必须出现 `workflow_state(action=` 且不得再写「七工具/七个工具」;
 *   4. 检查器写法:README 必须同时出现 `--app <path>` 与 `--require`;
 *   5. 熔断默认:不得残留「5 次/10 分钟」,必须出现「8 次」(review 12);
 *   6. kickoff 默认:必须出现 `roles=["all"]`;
 *   7. 不出现已删除的旧说法:「25 bundled skills」「spawn 无 cwd」「全程只读」(文档面)。
 *
 * 用法:
 *   node scripts/check-docs.mjs          # 检查,失败 exit 1
 *   node scripts/check-docs.mjs --verbose
 *
 * 无宿主依赖;可进 preflight/CI。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ROLE_SKILLS, BOOTSTRAP_SKILLS } from '../lib/constants.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const verbose = process.argv.includes('--verbose')

function read(rel) {
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8') } catch { return '' }
}

function warn(label, detail) {
  console.log(`   · ${label}:${detail}`)
}

const problems = []
function check(cond, label, detail) {
  if (cond) {
    if (verbose) console.log(`✓ ${label}`)
    return
  }
  problems.push({ label, detail })
  warn(label, detail)
}

const constants = read('lib/constants.js')
const relaySrc = read('lib/relay-tool.js')
const readme = read('README.md')
const guide = read('使用说明.md')
const DOC_FILES = [
  'README.md', '使用说明.md',
  'docs/guide/getting-started.md', 'docs/guide/reference.md', 'docs/guide/troubleshooting.md',
]
const docs = DOC_FILES.map((f) => read(f)).join('\n')

// 1) 技能份数
const skillCount = (Array.isArray(ROLE_SKILLS) ? ROLE_SKILLS.length : 0)
  + (Array.isArray(BOOTSTRAP_SKILLS) ? BOOTSTRAP_SKILLS.length : 0) + 1
for (const file of DOC_FILES) {
  const text = read(file)
  check(text.includes(`${skillCount} 份`), `${file} 技能份数`, `应出现「${skillCount} 份」`)
  check(!/25\s*(份|bundled)/.test(text), `${file} 旧的 25 份技能说法`, '已删除,请改 24')
}

// 2) relay action 数
const actionsMatch = /const ACTIONS = \[([\s\S]*?)\]/.exec(relaySrc)
const actionCount = actionsMatch ? (actionsMatch[1].match(/'[^']+'/g) || []).length : 0
for (const file of DOC_FILES) {
  const text = read(file)
  check(text.includes(`${actionCount} 个 action`), `${file} relay action 数`, `应出现「${actionCount} 个 action」`)
}

// 3) 工具面叙事
for (const file of DOC_FILES) {
  const text = read(file)
  check(text.includes('workflow_state(action='), `${file} 统一入口`, '应出现 workflow_state(action=…)')
  check(!/七工具|七个工具|7 个工具/.test(text), `${file} 旧工具数说法`, '已合并为 4 工具面,旧名已删')
}

// 4) 检查器写法
check(readme.includes('--app <path>'), 'README --app 写法', '应出现 `--app <path>`(空格形式)')
check(readme.includes('--require'), 'README --require', '应出现 `--require` 门禁模式')

// 5) 熔断默认
check(!/5\s*次\s*\/\s*10\s*分钟|10\s*分钟内\s*5\s*次/.test(docs), '熔断旧默认', '不得残留「5 次/10 分钟」')
check(/8\s*次/.test(docs), '熔断新默认', '应出现「8 次」(review 12)')

// 6) kickoff 默认
check(docs.includes('roles=["all"]') || docs.includes('roles=["all"]'.replace(/"/g, '\\"')), 'kickoff 全派写法', '应出现 roles=["all"]')

// 7) 已删除旧说法
for (const [label, re] of [
  ['spawn 无 cwd 旧说法', /spawn\s*契约里没有\s*cwd|spawn 无 cwd/],
  ['api 全程只读旧说法', /api_contract.*全程只读|全程只读.*api_contract/],
]) {
  check(!re.test(docs), label, '文档里仍有已删除的旧口径')
}

// 8) 随包技能文档(P-05/Q-05 收尾):不得残留已合并工具数量的旧说法
const skillsDir = path.join(ROOT, 'skills')
if (fs.existsSync(skillsDir)) {
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = path.join(skillsDir, entry.name, 'SKILL.md')
    if (!fs.existsSync(file)) continue
    const text = fs.readFileSync(file, 'utf8')
    check(!/七工具|七个工具|7 个工具|25 份/.test(text), `skills/${entry.name}/SKILL.md 旧工具数说法`, '已合并为 4 工具面 + 5 旧名别名')
  }
}

// 9) 相对链接存在性(只查仓库内 .md;外部 URL/锚点跳过)
for (const file of DOC_FILES.concat(['docs/preset-notes.md', 'docs/worktree-spike.md'])) {
  const text = read(file)
  if (text === '') continue
  const dir = path.dirname(path.join(ROOT, file))
  const links = text.match(/\]\(([^)\s]+)\)/g) || []
  for (const raw of links) {
    const target = raw.slice(2, -1)
    if (/^(?:https?:|mailto:|#)/i.test(target)) continue
    const rel = target.split('#')[0]
    if (rel === '') continue
    const full = path.resolve(dir, rel)
    check(fs.existsSync(full), `${file} 链接`, `目标不存在:${target}`)
  }
}

console.log('──────────────── 文档一致性 ────────────────')
if (problems.length === 0) {
  console.log(`✅ 文档一致性检查通过(技能 ${skillCount} 份 / relay ${actionCount} 个 action)`)
  process.exit(0)
}
console.log(`✗ 文档一致性检查失败:${problems.length} 项`)
process.exit(1)
