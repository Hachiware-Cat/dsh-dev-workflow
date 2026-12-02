/**
 * dsh-dev-workflow — **状态文档 / 需求确认门 / 激活门(纯函数区,便于单测)**
 *
 * 从 `lib/utils.js` 拆出:Markdown 小节读写、状态文档构建与摘要、协作台账渲染、
 * 机器可读 phase、需求确认门的判定与回执文案、`.active` 激活判定。
 *
 * 全部是纯函数(除了各自接收的文本,不碰 `ctx`、不读写磁盘)。
 *
 * 依赖方向:`constants.js` → `text.js` → 本模块 → `utils.js`(兼容转发)。
 * 本模块不 import utils.js,因此不会成环。
 */

import {
  ACTIVE_REL,
  CONTRACT_PLAN_MARKERS,
  DEFAULT_REQUIREMENT_REL,
  DEFAULT_STATE_REL,
  RELAY_LIMIT,
  RELAY_WINDOW_MS,
  REQUIREMENT_FREE_ROLES,
  ROLE_LABELS,
} from '../constants.js'
import { fmtBytes, makeTS, numOr } from '../text.js'

// ── 状态文档(纯函数区,便于单测) ─────────────────────────────────────────────

export function sectionRange(lines, name) {
  const isMarker = (l) => l.indexOf('## ') === 0 || /^##\s/.test(l)
  const titleOf = (l) => (isMarker(l) && !/^###/.test(l.trim()) ? l.trim().replace(/^##\s+/, '') : null)
  let inFence = false
  let hit = -1
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]
    if (/^\s*```/.test(l)) { inFence = !inFence; continue }
    if (inFence) continue
    const t = titleOf(l)
    // 重复同名标题取**首现**:旧实现是 last-wins,首个小节会变成孤儿内容,
    // 而 replaceSection 改写的是最后那个 —— 模型读到的结构与文件对不上(P2-15)。
    if (t !== null && t === name) { hit = i; break }
  }
  if (hit === -1) return null
  let end = lines.length
  inFence = false
  for (let i = hit + 1; i < lines.length; i += 1) {
    const l = lines[i]
    if (/^\s*```/.test(l)) { inFence = !inFence; continue }
    if (inFence) continue
    if (isMarker(l) && !/^###/.test(l.trim())) { end = i; break }
  }
  return { start: hit, end }
}

export function replaceSection(text, name, body) {
  const lines = String(text).split('\n')
  const marker = `## ${name}`
  const block = [''].concat([marker]).concat(String(body).split('\n'))
  const range = sectionRange(lines, name)
  if (range === null) return lines.concat(block).join('\n')
  const start = range.start
  const end = range.end
  let cut = start
  while (cut > 0 && lines[cut - 1].trim() === '') cut -= 1
  let tail = end
  while (tail < lines.length && lines[tail].trim() === '') tail += 1
  return lines.slice(0, cut).concat(block).concat(['']).concat(lines.slice(tail)).join('\n')
}

export function readSection(text, name) {
  const lines = String(text).split('\n')
  const range = sectionRange(lines, name)
  if (range === null) return ''
  return lines.slice(range.start + 1, range.end).join('\n').trim()
}

export function countOpenTodos(section) {
  let n = 0
  for (const l of String(section).split('\n')) {
    if (/^\s*(?:[-*+]|\d+[.)])\s+\[\s*\]\s*/.test(l)) n += 1
  }
  return n
}

export function bulletList(items, empty) {
  if (!items || items.length === 0) return `- ${empty || '(无)'}`
  return items.map((s) => `- ${s}`).join('\n')
}

export function verifyConfirmers(confirmedBy, info) {
  const raw = String(confirmedBy === undefined || confirmedBy === null ? '' : confirmedBy)
  const out = { planned: false, empty: false, mentioned: [], verified: [], unverified: [] }
  if (raw.trim() === '') { out.empty = true; return out }
  if (CONTRACT_PLAN_MARKERS.some((m) => raw.indexOf(m) !== -1)) { out.planned = true; return out }
  const src = info || {}
  const roles = (Array.isArray(src.roles) ? src.roles : []).map((r) => String(r).toLowerCase())
  const seen = {}
  const mentioned = []
  const at = /@([A-Za-z][A-Za-z0-9_-]*)/g
  let m
  while ((m = at.exec(raw)) !== null) {
    const t = String(m[1]).toLowerCase()
    if (!seen[t]) { seen[t] = true; mentioned.push(t) }
  }
  if (mentioned.length === 0) {
    // 角色 id 来自**自定义档案**,可能是 `c++` / `qa+1` 这类含正则元字符的写法;
    // 不转义会让 `workflow_state_save` 在 `new RegExp()` 处直接抛 SyntaxError(P2-9)。
    const reEscape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    for (const r of roles) {
      if (!seen[r] && r !== '' && new RegExp(`(^|[^A-Za-z0-9_])${reEscape(r)}([^A-Za-z0-9_]|$)`, 'i').test(raw)) { seen[r] = true; mentioned.push(r) }
    }
  }
  const ledger = Array.isArray(src.ledger) ? src.ledger : []
  const roleAgents = src.roleAgents || {}
  const waiting = src.waiting || {}
  const evidenceOf = (role) => {
    if (roleAgents[role]) return '已派会话'
    for (const r of ledger) if (String(r && r.from) === role || String(r && r.to) === role) return '有互呼/投递记录'
    if (waiting[role]) return '在等待图里'
    return ''
  }
  for (const role of mentioned) {
    const why = evidenceOf(role)
    if (why !== '') out.verified.push({ role, why })
    else out.unverified.push({ role, why: roles.indexOf(role) === -1 ? '本项目既没有这个角色的绑定,也没有它的互呼记录' : '本项目台账里没有与它的互呼/投递记录,也没有绑定会话' })
  }
  out.mentioned = mentioned
  return out
}

export function buildDocument(currentText, a) {
  const args = a || {}
  let text = currentText && String(currentText).trim() !== ''
    ? String(currentText)
    : defaultHeader(args.header)
  if (args.role || (args.nextStep && String(args.nextStep).trim() !== '')) {
    if (args.role) {
      const label = ROLE_LABELS[args.role] || args.role
      const rows = [`- 已完成:${label} ✅(${makeTS()})`]
      if (args.nextStep) rows.push(`- 下一步:${args.nextStep}`)
      text = replaceSection(text, '当前进度', rows.join('\n'))
    } else {
      const rows = readSection(text, '当前进度').split('\n').filter((l) => l.trim() !== '')
      const line = `- 下一步:${args.nextStep}`
      const idx = rows.findIndex((l) => l.indexOf('- 下一步:') === 0)
      if (idx >= 0) rows[idx] = line
      else rows.push(line)
      text = replaceSection(text, '当前进度', rows.join('\n'))
    }
  }
  // 口径:传了数组就**整段覆盖**,空数组 = 清空(回落 `- (无)` 占位)。
  // 旧实现只在 length > 0 时覆盖,于是"传 [] 想清空产出/待办/风险"永远无效,
  // 与工具描述"传了就以你给的为准"相反(P2-15)。
  // 修复:数组项可能是 null/undefined(模型少写字段/写错),必须容忍 —— 跳过空项,
  // 绝不让整份状态文档渲染抛 `Cannot read properties of null`。
  const renderOutput = (o) => {
    if (o === undefined || o === null) return ''
    if (typeof o !== 'object') return String(o)
    const name = String(o.name === undefined || o.name === null ? '' : o.name)
    const p = String(o.path === undefined || o.path === null ? '' : o.path)
    if (name === '' && p === '') return ''
    if (name === '') return p
    return p === '' ? name : `${name}:${p}`
  }
  const renderApiSpec = (s) => {
    if (s === undefined || s === null) return ''
    if (typeof s !== 'object') return String(s)
    const parts = [String(s.path || s.name || '(未命名 spec)')]
    if (s.kind) parts.push(`类型=${s.kind}`)
    if (s.versioning) parts.push(`版本=${s.versioning}`)
    if (s.lint) parts.push(`lint=${s.lint}`)
    return parts.join(' | ')
  }
  if (Array.isArray(args.outputs)) {
    text = replaceSection(text, '产出文件', bulletList(args.outputs.map(renderOutput).filter((s) => s !== '')))
  }
  if (Array.isArray(args.apiSpecs)) {
    text = replaceSection(text, 'API 契约', bulletList(args.apiSpecs.map(renderApiSpec).filter((s) => s !== '')))
  }
  if (Array.isArray(args.todos)) {
    const renderTodo = (t) => {
      if (typeof t !== 'string') {
        const o = t && typeof t === 'object' ? t : {}
        const body = o.text === undefined || o.text === null ? '' : String(o.text)
        return `- [${o.done ? 'x' : ' '}] ${body}`
      }
      const m = /^(?:-\s*)?\[([ xX])\]\s*([\s\S]*)$/.exec(t.trim())
      if (m) return `- [${m[1].toLowerCase() === 'x' ? 'x' : ' '}] ${m[2]}`
      return `- [ ] ${t.trim()}`
    }
    const rows = args.todos.map(renderTodo)
    // 待办项本身就带 `- [ ]` 前缀,不能再过 `bulletList`(会变成 `- - [ ]`);空数组回落到占位。
    text = replaceSection(text, '待办', rows.length > 0 ? rows.join('\n') : '- (无)')
  }
  if (args.requirement && typeof args.requirement === 'object') {
    text = replaceSection(text, '需求确认', requirementSectionRows(args.requirement))
  }
  if (args.contractRevision) {
    const prev = readSection(text, '契约修订台账')
    const cr = args.contractRevision
    const ver = cr.verification && typeof cr.verification === 'object' ? cr.verification : null
    let confirm = String(cr.confirmedBy || '(待确认)')
    if (ver && Array.isArray(ver.unverified) && ver.unverified.length > 0) {
      confirm += ` ⚠️ 未验证:${ver.unverified.map((u) => `@${u.role}`).join(' ')}(${ver.unverified[0].why}${ver.unverified.length > 1 ? ' 等' : ''})`
    }
    const row = `- ${makeTS()} | ${String(cr.content || '')} | 受影响:${String(cr.affected || '(未标注)')} | 确认:${confirm}`
    text = replaceSection(text, '契约修订台账', (prev && prev !== '- (无)' ? `${prev}\n` : '') + row)
  }
  if (Array.isArray(args.risks)) text = replaceSection(text, '遗留风险', bulletList(args.risks))

  const raw = text.split('\n')
  const kept = []
  let inHeader = true
  for (let i = 0; i < raw.length; i += 1) {
    const l = raw[i]
    const isH2 = /^##\s/.test(l) && !/^###/.test(l.trim())
    // `更新:` 是**文档头部的元信息行**,只在第一个 `## ` 小节之前清理;
    // 正文小节里以 `更新:` 开头的业务行必须原样保留(旧实现无差别静默删,P2-15)。
    if (inHeader && l.indexOf('更新:') === 0) continue
    if (isH2) inHeader = false
    if (kept.length === 0 && l.trim() === '') continue
    kept.push(l)
  }
  if (kept.length === 0 || kept[0].trim() === '') kept.unshift('# 流程状态')
  if (kept[0]) kept[0] = String(kept[0]).replace(/^\uFEFF/, '')
  if (args.projectName && kept[0].indexOf('# 流程状态') === 0) kept[0] = `# 流程状态:${args.projectName}`
  // WP-12:机器可读阶段(D-7 同批)。只在显式传**合法** phase 时改写;非法值/不传都保留旧 marker。
  let out = kept
  if (args.phase !== undefined && args.phase !== null && String(args.phase) !== '') {
    const info = normalizePhase(args.phase)
    if (info.ok) {
      out = kept.filter((l) => !/^<!--\s*dsh-dev-workflow:phase\s/.test(String(l).trim()))
      out.splice(1, 0, phaseMarker(info.phase))
    }
  }
  out.splice(1, 0, `更新:${makeTS()}`)
  return out.join('\n').replace(/\n{3,}/g, '\n\n')
}

/**
 * 机器可读阶段(WP-12 / F-04):`pm|arch|be|fe|qa|done`。
 * marker 放文档头部(注释行),人类可读的小节仍由各角色自己写;插件只负责"可追踪"。
 */
export const PHASE_VALUES = ['pm', 'arch', 'be', 'fe', 'qa', 'done']

export function normalizePhase(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  if (raw === '') return { ok: false, phase: '', raw, reason: 'phase 为空' }
  if (PHASE_VALUES.indexOf(raw) === -1) {
    return { ok: false, phase: '', raw, reason: `phase 只能是 ${PHASE_VALUES.join('|')}(收到 "${raw}")` }
  }
  return { ok: true, phase: raw, raw, reason: '' }
}

export function phaseMarker(phase) {
  return `<!-- dsh-dev-workflow:phase ${JSON.stringify({ phase: String(phase || ''), at: makeTS() })} -->`
}

/** 从状态文档读机器可读阶段;没有/格式坏返回 null(调用方按"无阶段"处理,不猜)。 */
export function phaseOf(text) {
  const m = /<!--\s*dsh-dev-workflow:phase\s+(\{[\s\S]*?\})\s*-->/.exec(String(text || ''))
  if (!m) return null
  try {
    const obj = JSON.parse(m[1])
    const info = normalizePhase(obj && obj.phase)
    if (!info.ok) return null
    return { phase: info.phase, at: String((obj && obj.at) || '') }
  } catch { return null }
}

/** 阶段 → 建议的下一位(D-6/流程追踪;只是建议,不自动推进)。 */
export function phaseNextSuggestion(phase) {
  const map = { pm: 'arch', arch: 'be/fe', be: 'qa', fe: 'qa', qa: 'done', done: '' }
  return map[String(phase || '')] || ''
}

export function summarize(text) {
  return {
    title: String(text).split('\n')[0],
    progress: readSection(text, '当前进度'),
    requirement: readSection(text, '需求确认'),
    outputs: readSection(text, '产出文件'),
    apiSpecs: readSection(text, 'API 契约'),
    todos: readSection(text, '待办'),
    todoOpen: countOpenTodos(readSection(text, '待办')),
    contractLog: readSection(text, '契约修订台账'),
    risks: readSection(text, '遗留风险'),
  }
}

/**
 * 渲染协作台账文档(交给会话 `write` 落盘)。
 *
 * 截断口径(P2-14):
 *   · 表格里的摘要按 **80 个码点**截(不是 UTF-16 code unit —— 旧口径会把 emoji 劈成
 *     半个伪字符),超出时补 `…(共 N 字)`,让读者能区分"本来就短"和"被截了";
 *   · 入库摘要被 `store.pushLedger` 截到 120 字时会带 `summaryTruncated`/`summaryFullBytes`
 *     标记(全文在 `ledger/*.jsonl` 边车)—— 这里把标记**渲染出来**;旧实现只写
 *     摘要正文,手册承诺的"行内标 summaryTruncated"在文档面上不可见(P2-20)。
 *   · 台账行**丢弃**留痕(超过 200 行)由 `store` 负责;本函数只改渲染口径。
 */
export function renderLedger(rows, meta) {
  const m = meta || {}
  const head = [
    `# 协作台账${m.project ? `:${m.project}` : ''}`,
    `更新:${makeTS()}`,
    `档案:profile=${m.profile || '(未知)'} | 状态文件=${m.stateFile || DEFAULT_STATE_REL} | 熔断上限=${numOr(RELAY_LIMIT, m.limit)}次/${Math.round(numOr(RELAY_WINDOW_MS, m.windowMs) / 60000)}分钟`,
    '',
    '## 互呼记录(新→旧)',
    '',
    '| 时间 | 发起 | 目标 | 摘要 | 状态 | 备注 |',
    '|---|---|---|---|---|---|',
  ]
  const list = Array.isArray(rows) ? rows.slice().reverse() : []
  const cell = (s) => String(s === undefined || s === null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
  const clipCell = (s, max) => {
    const chars = [...String(s === undefined || s === null ? '' : s)]
    if (chars.length <= max) return { text: chars.join(''), clipped: false, total: chars.length }
    return { text: chars.slice(0, max).join(''), clipped: true, total: chars.length }
  }
  if (list.length === 0) head.push('| — | — | — | (暂无) | — | — |')
  for (const r of list) {
    const sum = clipCell(r.summary, 80)
    const sumText = sum.clipped ? `${sum.text}…(共 ${sum.total} 字)` : sum.text
    const sidecar = r && r.summaryTruncated === true
      ? `(摘要入库已截断${typeof r.summaryFullBytes === 'number' ? `,全文 ${fmtBytes(r.summaryFullBytes)}` : ''} —— 见 ledger 边车)`
      : ''
    head.push(`| ${cell(r.ts)} | @${cell(r.from)} | @${cell(r.to)} | ${cell(sumText)} | ${cell(r.status)} | ${cell(r.note)}${sidecar ? ` ${sidecar}` : ''} |`)
  }
  head.push('')
  return head.join('\n')
}

// ── 激活门 / 需求确认门 ─────────────────────────────────────────────────────

export function isExplicitActivationReason(reason) {
  return !/^(预设|preset=)/.test(String(reason || ''))
}

export function resolveRequirementMode(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  if (raw === '') return { mode: 'enforce', raw, known: true }
  if (['enforce', 'on', 'true', '1', 'block'].indexOf(raw) !== -1) return { mode: 'enforce', raw, known: true }
  if (['track', 'record', 'audit', 'warn'].indexOf(raw) !== -1) return { mode: 'track', raw, known: true }
  if (['off', 'false', '0', 'disabled', 'none'].indexOf(raw) !== -1) return { mode: 'off', raw, known: true }
  return { mode: 'enforce', raw, known: false }
}

export function requirementGatedRole(role, coordinator) {
  if (!role || typeof role !== 'object') return false
  if (typeof role.awaitRequirement === 'boolean') return role.awaitRequirement
  const id = String(role.id || '')
  if (id === '') return false
  if (id === String(coordinator || '')) return false
  if (role.readonly === true) return false
  if (REQUIREMENT_FREE_ROLES.indexOf(id) !== -1) return false
  return true
}

export function requirementDecision(input) {
  const i = input || {}
  const mode = String(i.mode || 'enforce')
  const approval = i.approval && typeof i.approval === 'object' ? i.approval : null
  const out = {
    mode, state: 'unregistered', locked: false, drift: false,
    digestWas: '', digestNow: String(i.docDigest || ''), approval,
  }
  if (mode === 'off') { out.state = 'disabled'; return out }
  if (i.escape === true) { out.state = 'skipped'; return out }
  if (!approval) out.state = i.docClaim === true ? 'lost' : 'unregistered'
  else if (i.docExists !== true || !i.docDigest) { out.state = 'doc_missing'; out.digestWas = String(approval.digest || '') }
  else if (String(approval.digest || '') !== String(i.docDigest)) {
    out.state = 'drifted'
    out.drift = true
    out.digestWas = String(approval.digest || '')
    out.digestNow = String(i.docDigest)
  } else out.state = 'approved'
  out.locked = mode === 'enforce' && (out.state === 'unregistered' || out.state === 'lost' || out.state === 'drifted' || out.state === 'doc_missing')
  return out
}

export function requirementStateText(info) {
  const v = info || {}
  const docPath = String(v.docPath || DEFAULT_REQUIREMENT_REL)
  const gatedRoles = Array.isArray(v.gatedRoles) ? v.gatedRoles : []
  const gated = gatedRoles.length > 0 ? gatedRoles.map((r) => `@${r}`).join('/') : '(无)'
  const shot = (h) => String(h || '').slice(0, 12)
  const ap = v.approval || null
  const modeNote = `门=${v.mode || 'enforce'}${v.rawKnown === false ? `(配置值 "${v.raw}" 未识别,按 enforce)` : ''}`
  switch (v.state) {
    case 'disabled':
      return `需求确认:记账已关(配置 requirementApproval=${v.raw || 'off'})—— 不拦也不登记`
    case 'skipped':
      return `需求确认:已放行(${ACTIVE_REL} 写了 approval=skip —— 用户侧逃生阀;门不拦,也**不冒充**"用户已确认")`
    case 'approved':
      return `需求确认:已登记(by=${ap ? (ap.by || 'user') : 'user'}${ap && ap.at ? ` @${ap.at}` : ''}${ap && ap.digest ? ` 指纹 ${shot(ap.digest)}…` : ''}`
        + ` | 文档 ${docPath}${v.docChars ? `(${v.docChars} 字)` : ''}`
        + ` | 证据=${ap && ap.evidence ? `${ap.evidence}${ap.evidenceMatch === 'cwd' ? '(会话 cwd 匹配)' : ''}` : '⚠️ 未观测到向用户提问,这条是自证的'})`
    case 'drifted':
      return `需求确认:**已漂移**(需求文档在登记后被改过:登记 ${shot(v.digestWas)}… → 现在 ${shot(v.digestNow)}…)`
        + ` —— 上次那句"用户已确认"已作废,${gated} 会被门拦下,请重新确认`
    case 'doc_missing':
      return `需求确认:**已登记但文档读不到**(${docPath} 不存在或读不出)—— 无从核对批准的是哪一版,按未确认处理`
    case 'doc_unreadable':
      // 与 state-tools 的补偿文案同一口径(修复:utils 此前只有七态,门判出 doc_unreadable 时
      // 会落到 default 分支显示成"未登记",同一份回执里两种结论互相矛盾)。
      return `需求确认:**需求文档读不出**(${docPath} 存在但读取失败:${v.docError || 'IO/权限'})`
        + ` —— 与"文档不存在"不同,但门必须按未确认处理:${gated} 会被拦下。修好权限/编码后重跑 workflow_state action=status。`
    case 'lost':
      return `需求确认:**登记记录已丢失**(${modeNote})—— 状态文档的「需求确认」小节记着**曾经的登记**,`
        + `但插件侧没有对应记录,且文档里**没有可恢复的指纹标记**(该标记自本次修复起随登记写入);`
        + `${gated} 首次入场${v.mode === 'track' ? '**不会被拦**(档位 track:只记账不拦)' : '会被拦下'};`
        + `出路:① 主会话**重新登记**(workflow_state action=save requirementApproval={by:"user"})—— 登记会写入可恢复标记,之后再丢可**自愈**`
        + ` / ② 用户在 ${ACTIVE_REL} 写一行 approval=skip(可接受 skip|off|none|bypass)`
        + ` / ③ 配置 requirementApproval=track|off`
        + ` / ④ 档案里给该角色写 awaitRequirement:false`
    default:
      return `需求确认:**未登记**(${modeNote})—— ${gated} 首次入场${v.mode === 'track' ? '**不会被拦**(档位 track:只记账不拦)' : '会被拦下'};`
        + `出路:四条任选 —— ① 主会话登记(workflow_state action=save requirementApproval={by:"user"})`
        + ` / ② 用户在 ${ACTIVE_REL} 写一行 approval=skip(可接受 skip|off|none|bypass)`
        + ` / ③ 配置 requirementApproval=track|off`
        + ` / ④ 档案里给该角色写 awaitRequirement:false`
  }
}

export function reqApprovalMarker(ap) {
  const a = ap || {}
  const clean = (x) => String(x === undefined || x === null ? '' : x)
    .replace(/-{2,}/g, '-')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  return JSON.stringify({ digest: clean(a.digest), by: clean(a.by || 'user'), at: clean(a.at) })
}

export function reqApprovalFromSection(sectionText) {
  const m = /<!--\s*dsh-dev-workflow:req-approval\s+(\{[\s\S]*?\})\s*-->/.exec(String(sectionText || ''))
  if (!m) return null
  let obj = null
  try { obj = JSON.parse(m[1]) } catch { return null }
  if (!obj || typeof obj !== 'object') return null
  const digest = String(obj.digest || '').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(digest)) return null
  return {
    by: String(obj.by || 'user'),
    at: String(obj.at || ''),
    digest,
    note: '(由流程状态文档的恢复标记还原)',
    evidence: '',
    restoredFromMarker: true,
  }
}

export function sectionClaimsRegistered(sectionText) {
  const t = String(sectionText || '')
  if (t.indexOf('登记记录已丢失') !== -1) return false
  return /已登记|已漂移/.test(t)
}

export function requirementSectionRows(info) {
  const v = info || {}
  const ap = v.approval || null
  const rows = []
  switch (v.state) {
    case 'approved':
      rows.push(`- ✅ 已登记:by=${ap ? (ap.by || 'user') : 'user'}${ap && ap.at ? ` @${ap.at}` : ''} | 登记人自述:${(ap && ap.note) ? ap.note : '(未写)'}`)
      rows.push(`- 对象:${String(v.docPath || DEFAULT_REQUIREMENT_REL)}(${v.docChars || 0} 字)指纹 ${String(ap && ap.digest || '').slice(0, 12)}… —— 该文档一改,这条自动作废(指纹漂移)`)
      rows.push(`- 证据:${(ap && ap.evidence) ? `${ap.evidence}${ap.evidenceMatch === 'cwd' ? '(按**会话 cwd** 匹配:项目根与会话 cwd 不同,P-9 场景 —— 弱于"项目根也对得上")' : ''}` : '⚠️ 未观测到登记前 30 分钟内主会话调用 ask_user_question —— 这条登记是**自证**的,请人工核对'}`)
      rows.push(`<!-- dsh-dev-workflow:req-approval ${reqApprovalMarker(ap)} -->`)
      break
    case 'drifted':
      rows.push(`- ⚠️ 已漂移:登记 ${String(v.digestWas || '').slice(0, 12)}… → 现在 ${String(v.digestNow || '').slice(0, 12)}… —— 需求文档改动过,请重新确认`)
      break
    case 'skipped':
      rows.push(`- 🔓 已放行:${ACTIVE_REL} 写了 approval=skip(用户侧逃生阀;不代表用户确认过需求)`)
      break
    case 'disabled':
      rows.push(`- (门已关:配置 requirementApproval=${v.raw || 'off'})`)
      break
    case 'doc_missing':
      // B-13:文档被挪走/读不出**不等于登记被撤销**。保留机读 marker —— 否则一次
      // 临时 EACCES/云盘占位就会把可自愈的凭据抹掉,换机后只能重新找用户确认。
      rows.push(`- ⚠️ 登记仍在(${String(v.docPath || DEFAULT_REQUIREMENT_REL)} 读不到:文档被挪走/删除或读取失败)—— **登记未变**,不是撤销;恢复文档后再核对版本`)
      if (ap && ap.digest) rows.push(`<!-- dsh-dev-workflow:req-approval ${reqApprovalMarker(ap)} -->`)
      break
    case 'doc_unreadable':
      rows.push(`- ⚠️ 登记仍在(${String(v.docPath || DEFAULT_REQUIREMENT_REL)} 存在但读取失败:${v.docError || 'IO/权限'})—— **登记未变**,不是撤销;修好权限/编码后再核对版本`)
      if (ap && ap.digest) rows.push(`<!-- dsh-dev-workflow:req-approval ${reqApprovalMarker(ap)} -->`)
      break
    case 'lost':
      rows.push('- 🔴 **登记记录已丢失**:本小节此前记着一次"用户已确认",但**插件侧没有对应记录**(私有 `state.json` 该项目槽的 `requirement` 为空),且**本小节里没有可恢复的指纹标记**(该标记自本次修复起随登记写入)。')
      rows.push('- 这**不等于"从没登记过"** —— 但门必须按未确认处理(拦人效果与未登记相同),否则一句无法核对的"已确认"会变成永久有效的橡皮图章。')
      rows.push(`- 处置:① 主会话**重新登记** \`requirementApproval\`(登记后本段会被替换成正常文本 + 可恢复标记,之后再丢可**自愈**);② 用户在 \`${ACTIVE_REL}\` 写一行 \`approval=skip\`;③ 配置 \`requirementApproval=track|off\`;④ 档案里给该角色写 \`awaitRequirement:false\`。`)
      rows.push('- ⚠️ 被本段取代的原始登记文字(by / 时间 / 指纹)已不在本文件里 —— 需要追溯请查版本历史或安装备份。')
      break
    default:
      rows.push(`- ${v.mode === 'track' ? '📝 未登记(档位 track:只记账不拦)' : '⏳ 未登记:用户确认需求最终稿之前,生产角色不派活(kickoff 会跳过它们)'}`)
  }
  return rows.join('\n')
}

/**
 * 激活门的判定表(从"文件独裁"改成三选一,且可显式关闭)。
 * 优先级:`.active` 写 off(显式关闭)> `.active` 存在(显式开启)> 插件记忆(首用自动激活)
 * > 项目里已有流程状态文档(跨机器/跨克隆自愈)。纯函数,便于单测。
 */
export function gateDecision(input) {
  const i = input || {}
  if (i.fileExists) {
    // 独立的 off/inactive/false/0/disabled/disable/none 行 = 显式关闭;其余内容(如 "active")一律视为开启。
    // ⚠️ 词表必须与 `gate.js` 的 `OFF_WORDS` 对齐 —— 修复前这里漏了 `none`,
    // `parseActive('none').off===true` 但 `gateDecision` 判 'file',用户按注释写的
    // "off 一族"反而把项目激活了(P2-1)。改动任一侧都要同步另一侧。
    // ⚠️ 换行口径必须与 gate.parseActive 一致:`/\r\n|\r|\n/`(CR-only 的 .active 也要
    // 能按行判 off)。旧实现靠 `/im` 的 `$`,在 CR-only 正文里与 parseActive 各说各话;
    // 这里显式分行,两侧不可能再有"一边 off 一边 file"的盲区。
    for (const line of String(i.fileText || '').split(/\r\n|\r|\n/)) {
      if (/^\s*(off|inactive|false|0|disabled?|none)\s*$/i.test(line)) return 'off'
    }
    return 'file'
  }
  if (i.remembered) return 'remembered'
  if (i.stateDocExists) return 'state-doc'
  return 'none'
}

// ── 默认模板(引用 defaultHeader,需在它之后) ─────────────────────────────────

export function defaultHeader(opts) {
  const o = opts || {}
  const coord = String(o.coordinator || 'pm')
  const coordLabel = ROLE_LABELS[coord] || coord
  return [
    '# 流程状态', '', '## 当前进度', '- 已完成:(无)', '- 当前角色:(无)', `- 下一步:${coordLabel}`,
    '', '## 需求确认', '- ⏳ 未登记(用户确认需求最终稿前,生产角色不派活)',
    '', '## 产出文件', '- (无)',
    '', '## API 契约', '- (无接口;有接口时 ② 架构师产出 spec 到 docs/api/ 并跑到 api_contract lint ERROR 0)',
    '', '## 待办', `- [ ] ${coordLabel} 理需求`,
    '', '## 契约修订台账', '- (无)',
    '', '## 遗留风险', '- (无)', '',
  ].join('\n')
}
