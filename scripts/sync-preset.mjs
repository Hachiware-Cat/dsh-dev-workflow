#!/usr/bin/env node
/**
 * dsh-dev-workflow — **预设行快照同步/比对**(WP-21 / P-03)。
 *
 * `cordis.patch.yml` 里 `config.plugins` 的**行列表是宿主 standard 预设的快照**,
 * 升级 DSH 时要对齐;以前靠人眼 + 手工维护。这里把"当前行列表"固化成一份快照,
 * 让**意外改行**(漏行/多行/改名)在 preflight 里直接失败。
 *
 * 与 `scripts/check-host-contract.mjs` 的分工:
 *   · 本脚本比对的是"仓库内的快照 vs 当前 patch 文件"——不需要宿主,纯本地门禁;
 *   · check-host-contract 比对的是"当前 patch vs **本机安装的宿主** standard 预设"。
 *
 * 用法:
 *   node scripts/sync-preset.mjs --write   # 从 cordis.patch.yml 生成 docs/preset-rows.snapshot.txt
 *   node scripts/sync-preset.mjs --check   # 默认:比对,漂移 exit 1
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PATCH = path.join(ROOT, 'cordis.patch.yml')
const SNAPSHOT = path.join(ROOT, 'docs', 'preset-rows.snapshot.txt')
const writeMode = process.argv.includes('--write')

/** 从 cordis.patch.yml 的 `config.plugins` 段抽出 [{id,name}]。 */
export function extractPluginRows(text) {
  const lines = String(text || '').split(/\r?\n/)
  const out = []
  let pluginsIndent = -1
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (pluginsIndent < 0) {
      if (/^plugins:\s*$/.test(trimmed)) pluginsIndent = line.length - line.trimStart().length
      continue
    }
    if (trimmed === '') continue
    if (trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent <= pluginsIndent) break
    const m = /^-\s+id:\s*(\S+)\s*$/.exec(trimmed)
    if (!m) continue
    let name = ''
    // 名字通常紧跟 id 的下一行(允许注释行夹在中间)
    for (let j = i + 1; j < lines.length; j += 1) {
      const t = lines[j].trim()
      if (t === '' || t.startsWith('#')) continue
      const nm = /^name:\s*(.+)\s*$/.exec(t)
      if (nm) name = nm[1].replace(/^['"]|['"]$/g, '').trim()
      break
    }
    out.push({ id: m[1], name })
  }
  return out
}

function renderSnapshot(rows) {
  return [
    '# 自动生成:node scripts/sync-preset.mjs --write',
    '# 用途:锁定 cordis.patch.yml 的 config.plugins 行列表;升级 DSH 后按宿主 standard 预设更新。',
    '# 格式:<id>\\t<name>(name 可空)。漂移时 preflight/CI 会失败,提醒同步宿主快照。',
    ...rows.map((r) => `${r.id}\t${r.name}`),
    '',
  ].join('\n')
}

function parseSnapshot(text) {
  return String(text || '').split(/\r?\n/)
    .filter((l) => l.trim() !== '' && !l.trim().startsWith('#'))
    .map((l) => {
      const [id, name = ''] = l.split('\t')
      return { id: String(id || '').trim(), name: String(name || '').trim() }
    })
    .filter((r) => r.id !== '')
}

const patchText = fs.readFileSync(PATCH, 'utf8')
const rows = extractPluginRows(patchText)
if (rows.length === 0) {
  console.error('✗ 没从 cordis.patch.yml 里抽到任何 config.plugins 行(结构变了?)')
  process.exit(1)
}

if (writeMode) {
  fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true })
  fs.writeFileSync(SNAPSHOT, renderSnapshot(rows), 'utf8')
  console.log(`✓ 已写入快照 ${path.relative(ROOT, SNAPSHOT)}(${rows.length} 行)`)
  process.exit(0)
}

const exists = fs.existsSync(SNAPSHOT)
const expected = exists ? parseSnapshot(fs.readFileSync(SNAPSHOT, 'utf8')) : []
if (!exists) {
  console.log(`⚠️ 快照不存在:${path.relative(ROOT, SNAPSHOT)}(跳过比对)。首次用 \`--write\` 生成。`)
  process.exit(0)
}
const problems = []
if (expected.length !== rows.length) problems.push(`行数不一致:快照 ${expected.length} / 当前 ${rows.length}`)
const size = Math.max(expected.length, rows.length)
for (let i = 0; i < size; i += 1) {
  const a = expected[i] || {}
  const b = rows[i] || {}
  if (String(a.id || '') !== String(b.id || '')) {
    problems.push(`第 ${i + 1} 行 id 不一致:快照 ${a.id || '(无)'} / 当前 ${b.id || '(无)'}`)
  } else if (String(a.name || '') !== String(b.name || '')) {
    problems.push(`第 ${i + 1} 行 name 不一致:${a.id} 快照 ${a.name || '(空)'} / 当前 ${b.name || '(空)'}`)
  }
}
if (problems.length > 0) {
  console.log('✗ 预设行快照漂移:')
  for (const p of problems) console.log(`   · ${p}`)
  console.log('处置:确认是有意变更后跑 `node scripts/sync-preset.mjs --write`,并在提交里说明对齐了哪个宿主版本。')
  process.exit(1)
}
console.log(`✅ 预设行快照一致(${rows.length} 行)`)
