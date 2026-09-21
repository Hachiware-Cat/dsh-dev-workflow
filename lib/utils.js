/**
 * dsh-dev-workflow — **模块级纯函数与类**
 *
 * 本文件包含所有不在 `apply()` 内部的顶层函数、类与模块级状态。
 * 它们原来定义在 `lib/feature.js` 里，现在拆分出来以减少主文件长度。
 *
 * 设计约束:
 *   · 不访问 `ctx`、不注册工具、不监听事件；
 *   · 允许访问 Node.js 内置模块(`fs`, `path`, `os`, `crypto`)；
 *   · `feature.js` 通过 `import` 引入本模块的函数与常量。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

import {
  NAME,
  VERSION,
  RELAY_LIMIT,
  RELAY_WINDOW_MS,
  WAIT_TIMEOUT_MS,
  MARK_RE,
  STATE_VERSION,
  CONTRACT_PLAN_MARKERS,
  LEDGER_MAX,
  ARBITRATION_MAX,
  SWEEP_EMPTY_TTL_MS,
  ARBITRATION_MSG_MAX,
  DEDUPE_MS,
  DEAD_SLOT_TTL_MS,
  DEAD_SWEEP_KEEP,
  STORE_WARN_BYTES,
  ROLE_IDS,
  PREFIXES,
  RELAY_ACTIONS,
  MAIN_SESSION_ROLE,
  LEDGER_SUMMARY_MAX,
  LEDGER_FULL_MAX,
  LEDGER_FULL_DIR,
  ACTIVE_REL,
  DEFAULT_STATE_REL,
  DEFAULT_LEDGER_REL,
  ROLE_LABELS,
  PRESET_IDS,
  PERSONAS,
  ENV_NOTES,
  TEAM_NOTES,
  READONLY_ALLOW,
  READONLY_DENY,
  READONLY_WRITE_GRANTS,
  READONLY_GUARD_DENY,
  BUILTIN_PROFILES,
  ROLE_SKILLS,
  BOOTSTRAP_SKILLS,
  ROLE_SKILL_RANK,
  DOC_BEGIN,
  DOC_END,
  LEDGER_BEGIN,
  LEDGER_END,
  SKILLS_ROOT,
  API_SKILL_NAME,
  API_SKILL_DIR,
  API_SPEC_DIR,
  API_TEMPLATES,
  API_SCAN_DIRS,
  API_SCAN_SKIP,
  API_SCAN_EXT,
  API_SCAN_MAX_FILES,
  API_SCAN_MAX_BYTES,
  API_SCAN_MAX_DEPTH,
  API_PROBE_ENTRIES,
  API_PROBE_MAX_DEPTH,
  API_PROBE_HEAD_BYTES,
  API_SKIP_DETAIL_MAX,
  API_FINDINGS_INLINE_MAX,
  DEFAULT_REQUIREMENT_REL,
  REQUIREMENT_FREE_ROLES,
  APPROVAL_EVIDENCE_MS,
  PRESET_AUTO_VIAS,
  PRESET_AUTO_OUTCOMES,
  PRESET_AUTO_UNJUDGED,
} from './constants.js'

// ── 基础工具函数 ────────────────────────────────────────────────────────────

export function boolTrue(v) {
  return v === true || v === 'true' || v === '1' || v === 1
}

export function makeTS(ms) {
  const d = ms === undefined ? new Date() : new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function hashText(text) {
  const s = String(text)
  let h = 5381
  for (let i = 0; i < s.length; i += 1) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h.toString(16)
}

export function sliceByBytes(text, maxBytes) {
  const s = String(text)
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  let out = ''
  let used = 0
  for (const ch of s) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > maxBytes) break
    out += ch
    used += size
  }
  return out
}

/**
 * 深度剪掉 `undefined` 值的键/项(`relay-tool` 出口统一过这一道)。
 *
 * **为什么必须剪**:宿主对工具返回值跑的是 `snapshotJsonValue`
 * (`packages/util/values`:逐键走查,`typeof current !== 'object'` 即 `return undefined`),
 * 结果是 `undefined` 值**当场判整个工具调用失败** ——
 * `tool "relay" returned invalid output: value is not lossless JSON`。
 * 注意它**不是** `JSON.stringify` 那种"多余键被静默忽略":一次
 * `timedOut: undefined` 就能把整份 status 面板打成错误。
 *
 * `JSON.stringify` 本身就会丢掉这些键,所以剪掉它们对**模型看到的内容是零改动**
 * —— 剪的只是那份让宿主判定失败的空壳。
 *
 * 不碰:纯对象与数组以外的对象(保持原样)、`null`、`NaN`/`Infinity`
 * (后者本就该在别处修,这里只剪 `undefined`)、符号键。
 *
 * @param {any} value - 要被剪的值(工具返回值)。
 * @returns {any} 剪过的新值(纯函数,不改原对象)。
 */
export function pruneUndefined(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => pruneUndefined(v))
  const proto = Object.getPrototypeOf(value)
  if (proto !== null && proto !== Object.prototype) return value
  const out = {}
  for (const k of Object.keys(value)) {
    if (value[k] === undefined) continue
    out[k] = pruneUndefined(value[k])
  }
  return out
}

export function extractRelayMarks(text) {
  const all = extractRelayMarksAll(text)
  if (!all) return null
  const last = all[all.length - 1]
  return { to: last.to, msg: last.msg }
}

export function extractRelayMarksAll(text) {
  if (!text || typeof text !== 'string') return null
  const lines = text.split(/\r?\n/).filter((ln) => ln.trim() !== '')
  if (lines.length === 0) return null
  const one = MARK_RE.exec(lines[lines.length - 1])
  if (!one) return null
  const marks = []
  const parts = String(one[2]).split(/\s+(?=\S*@relay:)/).filter((s) => s.trim() !== '')
  if (/^[a-z][a-z0-9_-]*$/.test(one[1])) marks.push({ to: one[1], msg: String(parts[0] || '').trim() })
  for (const p of parts.slice(1)) {
    const loose = /@relay:([a-zA-Z]+)\s+(.+?)\s*$/.exec(p.trim())
    if (loose && /^[a-z][a-z0-9_-]*$/.test(loose[1])) marks.push({ to: loose[1], msg: loose[2].trim() })
  }
  return marks.length === 0 ? null : marks
}

export function finish(parts, status, note, extra) {
  const out = { status, note, attempts: parts.slice() }
  if (extra) for (const k of Object.keys(extra)) out[k] = extra[k]
  return out
}

export function arbitrateHint(who, coordinatorRole) {
  const coordRole = String(coordinatorRole || '')
  if (who === MAIN_SESSION_ROLE || (coordRole !== '' && who === coordRole)) {
    return '用 relay action=arbitrate 可取回原文'
  }
  return `原文在仲裁队列里,但取回动作**只放行协调者 @${coordRole || '(未配置)'} 或调度者** —— 请让 @${coordRole || '调度者'} 调 relay action=arbitrate 取回`
}

export function withStateName(base, nm) {
  const s = String(base || '')
  if (s.includes('流程状态')) return s.replace(/流程状态/, `流程状态-${nm}`)
  const ext = path.extname(s)
  return ext ? `${s.slice(0, -ext.length)}-${nm}${ext}` : `${s}-${nm}`
}

export function classifyRootError(code) {
  const c = String(code || '')
  return (c === 'ENOENT' || c === 'ENOTDIR') ? 'gone' : 'io'
}

// ── profile 归一化 ──────────────────────────────────────────────────────────

export function normalizeProfile(id, raw, base) {
  const src = raw || {}
  const b = base || {}
  const baseRoles = Array.isArray(b.roles) ? b.roles : []
  const baseById = {}
  const baseIds = []
  for (const r of baseRoles) {
    if (typeof r === 'string' && r) { baseById[r] = {}; baseIds.push(r) }
    else if (r && typeof r === 'object' && r.id) { baseById[String(r.id)] = r; baseIds.push(String(r.id)) }
  }
  const srcRoles = Array.isArray(src.roles) && src.roles.length > 0 ? src.roles : null
  const roleIds = srcRoles
    ? srcRoles.map((r) => (typeof r === 'string' ? r : String((r && r.id) || ''))).filter((r) => r !== '')
    : (baseIds.length > 0 ? baseIds.slice() : ['pm'])
  const roleOverrides = {}
  if (srcRoles) {
    for (const r of srcRoles) if (r && typeof r === 'object' && r.id) roleOverrides[String(r.id)] = r
  }
  const readonly = Object.assign({}, b.readonly || {}, src.readonly || {})
  const roles = roleIds.map((rid) => {
    const o = roleOverrides[rid] || {}
    const pr = baseById[rid] || {}
    return {
      id: rid,
      label: String(o.label || pr.label || ROLE_LABELS[rid] || rid),
      preset: String(o.preset || pr.preset || PRESET_IDS[rid] || `wf-${rid}`),
      persona: String(o.persona || pr.persona || PERSONAS[rid] || `你是 dsh-dev-workflow 的 ${rid} 角色。`),
      readonly: o.readonly === undefined ? (readonly[rid] === true || pr.readonly === true) : o.readonly === true,
      provider: o.provider ? String(o.provider) : (pr.provider || ''),
      model: o.model ? String(o.model) : (pr.model || ''),
      reasoningEffort: o.reasoningEffort ? String(o.reasoningEffort) : (pr.reasoningEffort || ''),
    }
  })
  return {
    id,
    label: String(src.label || b.label || id),
    desc: String(src.desc || b.desc || ''),
    coordinator: String(src.coordinator || b.coordinator || roles[0].id),
    roles,
    relay: {
      limit: Number((src.relay && src.relay.limit) || (b.relay && b.relay.limit) || RELAY_LIMIT),
      windowMs: Number((src.relay && src.relay.windowMs) || (b.relay && b.relay.windowMs) || RELAY_WINDOW_MS),
      autoDeliver: !((src.relay && src.relay.autoDeliver === false) || (b.relay && b.relay.autoDeliver === false)),
      waitTimeoutMs: Number((src.relay && src.relay.waitTimeoutMs) || (b.relay && b.relay.waitTimeoutMs) || WAIT_TIMEOUT_MS),
      replyClosesWait: !((src.relay && src.relay.replyClosesWait === false) || (b.relay && b.relay.replyClosesWait === false)),
    },
    state: {
      file: String((src.state && src.state.file) || (b.state && b.state.file) || DEFAULT_STATE_REL),
      ledger: String((src.state && src.state.ledger) || (b.state && b.state.ledger) || DEFAULT_LEDGER_REL),
    },
    /**
     * 需求确认门判定的对象文档(手册 §4.3):默认 `docs/workflow/项目经理.md`,
     * 档案里写 `requirementFile` 可覆盖 —— 产出文档换了中文名(自定义档案常这么干)时,
     * 门必须跟着走,否则它永远读不到文档、把每一次登记都判成 `doc_missing`。
     */
    requirementFile: String(src.requirementFile || b.requirementFile || DEFAULT_REQUIREMENT_REL),
  }
}

export function buildProfileTable(userProfiles, configProfiles) {
  const table = {}
  for (const id of Object.keys(BUILTIN_PROFILES)) {
    const b = BUILTIN_PROFILES[id]
    table[id] = normalizeProfile(id, { label: b.label, desc: b.desc, coordinator: b.coordinator, roles: b.roles, readonly: b.readonly, relay: b.relay }, b)
  }
  for (const src of [userProfiles, configProfiles]) {
    if (!src || typeof src !== 'object') continue
    for (const id of Object.keys(src)) {
      const base = Object.assign({}, table[id] || BUILTIN_PROFILES.standard, { label: undefined, desc: undefined })
      table[id] = normalizeProfile(id, src[id], base)
    }
  }
  return table
}

export function roleOf(profile, id) {
  if (!profile) return undefined
  for (const r of profile.roles) if (r.id === id) return r
  return undefined
}

// ── RelayCoordinator ────────────────────────────────────────────────────────

export class RelayCoordinator {
  constructor(limit, windowMs) {
    this.waiting = {}
    this.waitMeta = {}
    this.relayTs = {}
    this.limit = Number(limit) || RELAY_LIMIT
    this.windowMs = Number(windowMs) || RELAY_WINDOW_MS
  }

  checkDeadlock(from, to) {
    let cur = to
    const seen = new Set()
    while (Object.prototype.hasOwnProperty.call(this.waiting, cur)) {
      if (seen.has(cur)) return false
      seen.add(cur)
      cur = this.waiting[cur]
      if (cur === from) return true
    }
    return false
  }

  breakWaitChain(from, to) {
    let cur = to
    const cleared = []
    while (Object.prototype.hasOwnProperty.call(this.waiting, cur) && cleared.indexOf(cur) === -1) {
      cleared.push(cur)
      const nxt = this.waiting[cur]
      delete this.waiting[cur]
      delete this.waitMeta[cur]
      if (nxt === from) break
      cur = nxt
    }
    return cleared
  }

  windowCheck(from, to, project) {
    const key = `${from}\u0000${to}\u0000${project}`
    const now = Date.now()
    let dq = this.relayTs[key]
    if (!dq) { dq = []; this.relayTs[key] = dq }
    while (dq.length > 0 && now - dq[0] > this.windowMs) dq.shift()
    return { ok: dq.length < this.limit, used: dq.length, key }
  }

  undoWindowStamp(token) {
    if (!token || typeof token !== 'object') return false
    const arr = this.relayTs[token.key]
    if (!Array.isArray(arr)) return false
    const at = arr.lastIndexOf(token.stamp)
    if (at === -1) return false
    arr.splice(at, 1)
    return true
  }

  release(from) {
    delete this.waiting[from]
    delete this.waitMeta[from]
    return true
  }

  markWait(from, to, msg) {
    this.waiting[from] = to
    this.waitMeta[from] = { to, ts: makeTS(), since: Date.now(), msg: String(msg || '').slice(0, 120) }
  }

  tryRelay(from, to, msg, project, writeBack, opts) {
    const ts = makeTS()
    const pkey = project || 'no-project'
    const parts = []
    const deliver = typeof writeBack === 'function' ? writeBack : () => true
    const o = opts || {}
    const bucket = String(o.bucket || pkey)
    const escalateTo = (notice) => {
      const coordRole = String(o.coordinator || '')
      if (coordRole === '') return { ok: false, target: '', reason: 'profile 未配协调者(coordinator 为空)' }
      const direct = coordRole !== from && coordRole !== to
      const candidates = direct ? [coordRole] : [MAIN_SESSION_ROLE]
      if (!direct) {
        const others = (Array.isArray(o.roles) ? o.roles : []).filter((r) => r !== from && r !== to && r !== coordRole)
        if (others.length > 0) candidates.push(others[0])
      }
      const tries = []
      for (const target of candidates) {
        const okc = deliver(target, notice) !== false
        tries.push({ target, delivered: okc })
        if (okc) break
      }
      const hit = tries.filter((t) => t.delivered)[0] || null
      parts.push({
        actor: 'escalate',
        target: hit ? hit.target : tries.map((t) => t.target).join(','),
        delivered: !!hit,
      })
      if (hit) return { ok: true, target: hit.target, reason: '' }
      return {
        ok: false, target: '',
        reason: direct
          ? `协调者 @${coordRole} 投不出去(没有可用投递身份)`
          : `协调者 @${coordRole} 就是本次互呼的一方,且没有可投递的主会话或第三方角色`,
      }
    }

    if (Object.prototype.hasOwnProperty.call(this.waiting, from)) {
      const prev = this.waiting[from]
      const winB = this.windowCheck(from, to, bucket)
      if (!winB.ok) {
        const lim = `${PREFIXES.circuit}本窗口互呼已达上限(${winB.used}/${this.limit}次)。本次互呼已熔断,正文**未投给 @${to}**、已扣进仲裁队列 —— ${arbitrateHint(from, o.coordinator)}。`
        const sentL = deliver(from, lim) !== false
        parts.push({ actor: 'limit-breaker', target: from, delivered: sentL, used: winB.used })
        const escL = escalateTo(`${PREFIXES.circuit}@${from}→@${to} 互呼超限(${winB.used}/${this.limit}),正文已扣进仲裁队列(用 relay action=arbitrate 取回),需要你裁决。`)
        return finish(parts, 'limit', `@${from} 互呼超限(${winB.used}/${this.limit}),已熔断;${escL.ok ? `升级已投给 @${escL.target}` : `升级**未投出**(${escL.reason})`}`, {
          arbitration: { ts, from, to, msg, reason: 'limit', project: pkey },
          ledger: { ts, from, to, summary: msg, status: '🔴 熔断-超限', note: `窗口内已 ${winB.used} 次(上限 ${this.limit});正文在仲裁队列(relay action=arbitrate 取回);升级${escL.ok ? `已投 @${escL.target}` : `未投出(${escL.reason})`}` },
          escalatedTo: escL.ok ? escL.target : '',
        })
      }
      this.relayTs[winB.key] = this.relayTs[winB.key] || []
      const stampB = Date.now()
      this.relayTs[winB.key].push(stampB)
      const forwardB = `${PREFIXES.forward}@${from} 直接向你提问(请直接回答,无需转述):\n${msg}`
      const sentB = deliver(to, forwardB) !== false
      if (!sentB) {
        const arrB = this.relayTs[winB.key] || []
        const iB = arrB.lastIndexOf(stampB)
        if (iB !== -1) arrB.splice(iB, 1)
      }
      parts.push({ actor: 'forward-busy', target: to, delivered: sentB })
      const noticeB = sentB
        ? `${PREFIXES.busy}你已有互呼在等 @${prev} 回答(等待关系保持不改写)。本次发给 @${to} 的正文已并线送达,无需重发。`
        : `${PREFIXES.busy}你已有互呼在等 @${prev} 回答(等待关系保持不改写)。⚠️ **本次发给 @${to} 的正文未送达**,请重发。`
      const sentI = deliver(from, noticeB) !== false
      parts.push({ actor: 'busy-notice', target: from, delivered: sentI })
      return finish(parts, 'busy', sentB
        ? `@${from} 已在等待 @${prev};本次正文已并线送达 @${to}(等待关系未改写)`
        : `@${from} 已在等待 @${prev};⚠️ 本次正文**未送达** @${to},请重发(等待关系未改写)`, {
        ledger: {
          ts, from, to, summary: msg,
          status: sentB ? '🔀 并线送达' : '⚠️ 并线失败',
          note: sentB ? `已在等 @${prev},等待图未改写` : `已在等 @${prev};**投递失败、正文未送达**,等待图未改写`,
        },
        busyOn: prev, delivered: sentB,
        merged: sentB,
      })
    }

    if (this.checkDeadlock(from, to)) {
      const before = Object.assign({}, this.waiting)
      const cleared = this.breakWaitChain(from, to)
      const notice = `${PREFIXES.circuit}检测到互呼死锁环(你与 @${to} 互相等待)。本次互呼已熔断,正文**未投给 @${to}**、已扣进仲裁队列 —— ${arbitrateHint(from, o.coordinator)}。请暂停等待,回到主任务。`
      const sentD = deliver(from, notice) !== false
      parts.push({ actor: 'deadlock-breaker', target: from, delivered: sentD, cleared })
      const notified = []
      for (const n of cleared) {
        if (n === from) continue
        const wasWaitingFor = String(before[n] || '')
        const nNotice = `${PREFIXES.circuit}检测到互呼环并已拆环:你等 @${wasWaitingFor || '(未知)'} 的等待关系**已被释放**,不必再等那条回覆。请回到主任务,或重新发起互呼。`
        const okn = deliver(n, nNotice) !== false
        notified.push({ role: n, wasWaitingFor, delivered: okn })
      }
      if (notified.length > 0) parts.push({ actor: 'deadlock-notify', targets: notified.map((x) => x.role).join(','), delivered: notified.every((x) => x.delivered) })
      const escD = escalateTo(`${PREFIXES.circuit}@${from}→@${to} 形成死锁环(已拆环:${cleared.join('→') || '无'};已通知 ${notified.length} 个中间节点),正文在仲裁队列(用 relay action=arbitrate 取回),需要你裁决。`)
      return finish(parts, 'deadlock', `@${from}→@${to} 形成死锁环,已拆环并熔断;${escD.ok ? `升级已投给 @${escD.target}` : `升级**未投出**(${escD.reason})`}`, {
        arbitration: { ts, from, to, msg, reason: 'deadlock', project: pkey },
        ledger: {
          ts, from, to, summary: msg, status: '🔴 熔断-死锁',
          note: `${escD.ok ? `升级已投 @${escD.target}` : `升级未投出(${escD.reason})`};拆环:${cleared.join('→') || '无'};已通知 ${notified.length} 个中间节点${notified.filter((x) => !x.delivered).length > 0 ? `(其中 ${notified.filter((x) => !x.delivered).length} 个通知**未送达**)` : ''}`,
        },
        deadlockCleared: cleared,
        deadlockNotified: notified,
        escalatedTo: escD.ok ? escD.target : '',
      })
    }

    const win = this.windowCheck(from, to, bucket)
    if (!win.ok) {
      const notice = `${PREFIXES.circuit}本窗口互呼已达上限(${win.used}/${this.limit}次)。本次互呼已熔断,正文**未投给 @${to}**、已扣进仲裁队列 —— ${arbitrateHint(from, o.coordinator)}。`
      const sentL = deliver(from, notice) !== false
      parts.push({ actor: 'limit-breaker', target: from, delivered: sentL, used: win.used })
      const esc = escalateTo(`${PREFIXES.circuit}@${from}→@${to} 互呼超限(${win.used}/${this.limit}),正文已扣进仲裁队列(用 relay action=arbitrate 取回),需要你裁决。`)
      return finish(parts, 'limit', `@${from} 互呼超限(${win.used}/${this.limit}),已熔断;${esc.ok ? `升级已投给 @${esc.target}` : `升级**未投出**(${esc.reason})`}`, {
        arbitration: { ts, from, to, msg, reason: 'limit', project: pkey },
        ledger: { ts, from, to, summary: msg, status: '🔴 熔断-超限', note: `窗口内已 ${win.used} 次(上限 ${this.limit});正文在仲裁队列(relay action=arbitrate 取回);升级${esc.ok ? `已投 @${esc.target}` : `未投出(${esc.reason})`}` },
        escalatedTo: esc.ok ? esc.target : '',
      })
    }

    this.markWait(from, to, msg)
    this.relayTs[win.key] = this.relayTs[win.key] || []
    const stamp = Date.now()
    this.relayTs[win.key].push(stamp)
    const forward = `${PREFIXES.forward}@${from} 直接向你提问(请直接回答,无需转述):\n${msg}`
    const sent = deliver(to, forward) !== false
    parts.push({ actor: 'forward', target: to, delivered: sent })
    if (!sent) {
      const arr = this.relayTs[win.key] || []
      const i = arr.lastIndexOf(stamp)
      if (i !== -1) arr.splice(i, 1)
      this.release(from)
      return finish(parts, 'no_reply', `@${to} 无已知 agent 会话,转发失败`)
    }
    return finish(parts, 'done', '已转发,等待目标回答', {
      limitToken: { key: win.key, stamp },
    })
  }

  snapshot() {
    return {
      waiting: Object.assign({}, this.waiting),
      waitMeta: Object.assign({}, this.waitMeta),
      relayTs: JSON.parse(JSON.stringify(this.relayTs)),
    }
  }

  hydrate(snap) {
    if (!snap || typeof snap !== 'object') return this
    this.waiting = Object.assign({}, snap.waiting || {})
    this.waitMeta = Object.assign({}, snap.waitMeta || {})
    this.relayTs = {}
    const src = snap.relayTs || {}
    for (const k of Object.keys(src)) this.relayTs[k] = Array.isArray(src[k]) ? src[k].slice() : []
    return this
  }
}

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
    if (t !== null && t === name) hit = i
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
    for (const r of roles) {
      if (!seen[r] && new RegExp(`(^|[^A-Za-z0-9_])${r}([^A-Za-z0-9_]|$)`, 'i').test(raw)) { seen[r] = true; mentioned.push(r) }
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

export function parsePackageVersion(text) {
  try {
    const j = JSON.parse(String(text === undefined || text === null ? '' : text))
    const v = j && typeof j === 'object' ? String(j.version || '') : ''
    if (v === '') return { version: '', error: 'package.json 里没有 version 字段' }
    return { version: v, error: '' }
  } catch (e) {
    return { version: '', error: `package.json 解析失败(${String((e && e.message) || e)})` }
  }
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
  if (args.outputs && args.outputs.length > 0) {
    text = replaceSection(text, '产出文件', bulletList(args.outputs.map((o) => (typeof o === 'string' ? o : `${o.name}:${o.path}`))))
  }
  if (args.apiSpecs && args.apiSpecs.length > 0) {
    text = replaceSection(text, 'API 契约', bulletList(args.apiSpecs.map((s) => {
      if (typeof s === 'string') return s
      const parts = [String(s.path || s.name || '(未命名 spec)')]
      if (s.kind) parts.push(`类型=${s.kind}`)
      if (s.versioning) parts.push(`版本=${s.versioning}`)
      if (s.lint) parts.push(`lint=${s.lint}`)
      return parts.join(' | ')
    })))
  }
  if (args.todos && args.todos.length > 0) {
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
    text = replaceSection(text, '待办', args.todos.map(renderTodo).join('\n'))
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
  if (args.risks && args.risks.length > 0) text = replaceSection(text, '遗留风险', bulletList(args.risks))

  const raw = text.split('\n')
  const kept = []
  for (let i = 0; i < raw.length; i += 1) {
    const l = raw[i]
    if (i > 0 && l.indexOf('更新:') === 0) continue
    if (kept.length === 0 && l.trim() === '') continue
    kept.push(l)
  }
  if (kept.length === 0 || kept[0].trim() === '') kept.unshift('# 流程状态')
  if (kept[0]) kept[0] = String(kept[0]).replace(/^\uFEFF/, '')
  if (args.projectName && kept[0].indexOf('# 流程状态') === 0) kept[0] = `# 流程状态:${args.projectName}`
  kept.splice(1, 0, `更新:${makeTS()}`)
  return kept.join('\n').replace(/\n{3,}/g, '\n\n')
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

export function renderLedger(rows, meta) {
  const m = meta || {}
  const head = [
    `# 协作台账${m.project ? `:${m.project}` : ''}`,
    `更新:${makeTS()}`,
    `档案:profile=${m.profile || '(未知)'} | 状态文件=${m.stateFile || DEFAULT_STATE_REL} | 熔断上限=${m.limit || RELAY_LIMIT}次/${Math.round((m.windowMs || RELAY_WINDOW_MS) / 60000)}分钟`,
    '',
    '## 互呼记录(新→旧)',
    '',
    '| 时间 | 发起 | 目标 | 摘要 | 状态 | 备注 |',
    '|---|---|---|---|---|---|',
  ]
  const list = Array.isArray(rows) ? rows.slice().reverse() : []
  if (list.length === 0) head.push('| — | — | — | (暂无) | — | — |')
  for (const r of list) {
    const cell = (s) => String(s === undefined || s === null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
    head.push(`| ${cell(r.ts)} | @${cell(r.from)} | @${cell(r.to)} | ${cell(String(r.summary || '').slice(0, 80))} | ${cell(r.status)} | ${cell(r.note)} |`)
  }
  head.push('')
  return head.join('\n')
}

// ── API 契约层(纯函数区,便于单测) ─────────────────────────────────────────

/**
 * 解析 SKILL.md 的 YAML frontmatter。**真 YAML**,不是逐行近似 —— 键名加引号、
 * 值里带 `#` 注释、`|` 字面块保换行、flow mapping、缩进嵌套,行为都与
 * `dsh-skill-filesystem`(DSH 自带的本地 provider)一致。
 *
 * 与旧实现的两处**契约保持**:
 *   · 允许 BOM —— 用 \uFEFF 显式剥掉,免得 BOM 让整个 frontmatter 变成正文;
 *   · 解析失败不抛,返回 { attrs: {}, body: src } —— 调用方(要求非空的
 *     description)自然把它挡在目录外,而不是让整层技能目录读取失败。
 *
 * 唯一的依赖是 `yaml` 包:DSH 的 `dsh-skill-filesystem` 就用它,
 * 任何装了技能子系统的部署(也就是任何能加载本插件的部署)必然有。
 */
/**
 * 技能名必须是 kebab-case(与 DSH 注册表的校验**同一条正则**)。
 * 提供者若不先校验,注册表的 validateCandidate 会**直接抛**,整层目录读取失败。
 */
export function isSkillName(name) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(name === undefined || name === null ? '' : name))
}

export function parseSkillFrontmatter(text) {
  const src = String(text || '')
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src)
  if (!m) return { attrs: {}, body: src }
  let attrs = {}
  try {
    const parsed = parseYaml(m[1])
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) attrs = parsed
  } catch {
    // 坏 YAML 等同"没有可用 frontmatter":读不出 description 的技能进不了目录。
    attrs = {}
  }
  return { attrs, body: src.slice(m[0].length) }
}

export function finding(rel, level, rule, message, fix, line) {
  const out = { file: String(rel), level, rule, message: String(message) }
  if (fix) out.fix = String(fix)
  if (line) out.line = Number(line)
  return out
}

export function lineOf(text, re) {
  const lines = String(text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i])) return i + 1
  return 0
}

export function classifySpec(rel, text) {
  const p = String(rel || '').toLowerCase()
  const t = String(text || '')
  if (p.endsWith('.proto') || /^\s*syntax\s*=\s*["']proto[23]["']/m.test(t)) return 'proto'
  if (/\.(graphql|gql|graphqls)$/.test(p)) {
    return looksLikeGraphqlOperations(t) ? 'graphql-op' : 'graphql'
  }
  if (/^\s*(openapi|swagger)\s*:/m.test(t) || /"(openapi|swagger)"\s*:/.test(t)) return 'openapi'
  if (/^\s*type\s+Query\b/m.test(t) || /^\s*schema\s*\{/m.test(t)) return 'graphql'
  if (/\.(ya?ml|json)$/.test(p)) return 'generic'
  return 'unknown'
}

export function looksLikeGraphqlOperations(t) {
  const hasTypeDef = /^\s*(type|interface|union|enum|input|scalar|schema|directive)\s+/m.test(t)
  if (hasTypeDef) return false
  return /^\s*(query|mutation|subscription)\s+[A-Za-z_]/m.test(t)
    || /^\s*fragment\s+[A-Za-z_]/m.test(t)
    || /^\s*extend\s+(type|interface|union|enum|input|scalar|schema)\b/m.test(t)
    || /^\s*\{\s*$/m.test(t)
}

export function pathsRegion(t) {
  const s = String(t || '')
  const j = /"paths"\s*:\s*\{/.exec(s)
  if (j) {
    const start = s.indexOf('{', j.index)
    let depth = 0
    for (let k = start; k < s.length; k += 1) {
      if (s[k] === '{') depth += 1
      else if (s[k] === '}') {
        depth -= 1
        if (depth === 0) return s.slice(start, k + 1)
      }
    }
    return s.slice(start)
  }
  const m = /^paths\s*:/m.exec(s)
  if (!m) return ''
  const rest = s.slice(m.index + m[0].length).split(/\r?\n/)
  const body = [rest[0] || '']
  for (let i = 1; i < rest.length; i += 1) {
    const ln = rest[i]
    if (ln.trim() !== '' && !/^\s/.test(ln) && !ln.trim().startsWith('#')) break
    body.push(ln)
  }
  return body.join('\n')
}

export function pathKeys(t) {
  const region = pathsRegion(t)
  const out = []
  const lines = region.split(/\r?\n/)
  const indentOf = (ln) => ln.length - ln.replace(/^[ \t]+/, '').length
  let keyIndent = -1
  for (let i = 1; i < lines.length; i += 1) {
    const body = lines[i].trim()
    if (body === '' || body.startsWith('#') || body.startsWith('-') || /^[}\],]/.test(body)) continue
    const ind = indentOf(lines[i])
    if (keyIndent === -1 || ind < keyIndent) keyIndent = ind
  }
  const atKeyLevel = (i) => i === 0 || keyIndent < 0 || indentOf(lines[i]) === keyIndent
  for (let i = 0; i < lines.length; i += 1) {
    if (!atKeyLevel(i)) continue
    const y = /^\s*"?'?(\/[^"'\s:]*)"?'?\s*:/.exec(lines[i])
    if (y) out.push(y[1])
    const jre = /"(\/[^"]*)"\s*:/g
    let jm = jre.exec(lines[i])
    while (jm !== null) { out.push(jm[1]); jm = jre.exec(lines[i]) }
  }
  return Array.from(new Set(out))
}

export function hasKeyYamlOrJson(t, key) {
  return new RegExp(`"?${key}"?\\s*:`).test(String(t || ''))
}

// ── 结构语法自检(lint 的第一道闸) ───────────────────────────────────────────

export function validateSpecSyntax(kind, rel, text) {
  const t = String(text === undefined || text === null ? '' : text)
  const isJson = /\.json$/i.test(String(rel || '')) || /^\s*[{[]/.test(t)
  if (kind === 'proto') return validateBraceBalance(rel, t, 'proto')
  if (kind === 'graphql' || kind === 'graphql-op') return validateBraceBalance(rel, t, 'graphql')
  if (isJson) return validateJsonSyntax(rel, t)
  return validateYamlStructure(rel, t)
}

export function stripYamlComment(s) {
  let quote = ''
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]
    if (quote) {
      if (c === '\\' && quote === '"') i += 1
      else if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") { quote = c; continue }
    if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).replace(/\s+$/, '')
  }
  return s
}

export function hasUnclosedQuote(s) {
  let quote = ''
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]
    if (quote) {
      if (c === '\\' && quote === '"') i += 1
      else if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") quote = c
  }
  return quote !== ''
}

export function topLevelKeySplit(line) {
  let quote = ''
  let flow = 0
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]
    if (quote) {
      if (c === '\\' && quote === '"') i += 1
      else if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") { quote = c; continue }
    if (c === '{' || c === '[') { flow += 1; continue }
    if (c === '}' || c === ']') { flow -= 1; continue }
    if (c === ':' && flow === 0 && (i === line.length - 1 || /\s/.test(line[i + 1]))) {
      return { key: line.slice(0, i).trim(), value: line.slice(i + 1).trim(), at: i }
    }
  }
  return null
}

export function plainScalarHasColon(s) {
  return /:\s/.test(s) || /:$/.test(s)
}

export function validateYamlStructure(rel, text) {
  const out = []
  const lines = text.split(/\r?\n/)
  const seenByIndent = new Map()
  let prevIndent = -1
  let flowBalance = 0
  let blockIndent = -1
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const noComment = stripYamlComment(raw)
    if (noComment.trim() === '' ) continue
    const rawIndent = raw.length - raw.replace(/^[ \t]+/, '').length
    if (blockIndent >= 0) {
      if (rawIndent > blockIndent) continue
      blockIndent = -1
    }
    if (/^\s*#/.test(noComment)) continue
    if (/^\s*---\s*$/.test(noComment) || /^\s*\.\.\.\s*$/.test(noComment)) continue

    if (/^\t|^ *\t/.test(raw)) {
      out.push(finding(rel, 'error', 'spec-parse',
        `第 ${i + 1} 行用 Tab 做缩进 —— YAML 禁止 Tab 缩进,任何解析器都会拒绝`,
        '把该行的缩进换成空格(每层 2 或 4 个,全文统一)', i + 1))
      continue
    }
    if (hasUnclosedQuote(noComment)) {
      out.push(finding(rel, 'error', 'spec-parse',
        `第 ${i + 1} 行有未闭合的引号`,
        '补齐引号;或用块标量(description: |)写多行文本', i + 1))
      continue
    }
    for (const c of noComment.replace(/"[^"]*"|'[^']*'/g, '')) {
      if (c === '{' || c === '[') flowBalance += 1
      else if (c === '}' || c === ']') {
        flowBalance -= 1
        if (flowBalance < 0) {
          out.push(finding(rel, 'error', 'spec-parse',
            `第 ${i + 1} 行的 flow 括号( { } / [ ] )多了一个右括号`,
            '检查这一行的括号配对', i + 1))
          flowBalance = 0
          break
        }
      }
    }

    const indent = raw.length - raw.replace(/^[ \t]+/, '').length
    if (indent < prevIndent) for (const k of Array.from(seenByIndent.keys())) if (k > indent) seenByIndent.delete(k)
    prevIndent = indent

    const body = noComment.trim()
    const seqItem = /^-\s+/.test(body) || body === '-'
    const content = seqItem ? body.replace(/^-\s*/, '') : body
    if (content === '' || content.startsWith('#')) continue
    const seqLevel = indent + 2
    if (seqItem) {
      for (const k of Array.from(seenByIndent.keys())) if (k >= seqLevel) seenByIndent.delete(k)
    }
    const split = topLevelKeySplit(seqItem ? ' '.repeat(seqLevel) + content : noComment.replace(/\s+$/, ''))
    if (!split) continue
    if (/^[|>][+-]?\d*\s*$/.test(split.value)) { blockIndent = indent; continue }

    const keyName = split.key.replace(/^["']|["']$/g, '')
    const level = seqItem ? seqLevel : indent
    if (split.key !== '' && !split.key.startsWith('-')) {
      if (!seenByIndent.has(level)) seenByIndent.set(level, new Map())
      const seen = seenByIndent.get(level)
      if (seen.has(keyName)) {
        out.push(finding(rel, 'error', 'spec-parse',
          `第 ${i + 1} 行与前文(第 ${seen.get(keyName)} 行)是**重复的映射键** \`${keyName}\` —— YAML 会静默取后者,前一个字段被吃掉`,
          '删掉其中一个,或把两个字段合并;重复键在严格解析器下会直接报错', i + 1))
      } else {
        seen.set(keyName, i + 1)
      }
    }

    const value = split.value
    if (value !== '' && !/^["'|>[{&*!]/.test(value) && plainScalarHasColon(value)) {
      out.push(finding(rel, 'error', 'spec-parse',
        `第 ${i + 1} 行的值里出现第二个 \`: \`(冒号+空格)而**没有加引号** —— 任何 YAML 解析器都会报 mapping values are not allowed here`,
        `给整个值加引号,如 ${split.key}: "${value.replace(/"/g, '\\"')}"`, i + 1))
    }
  }
  if (flowBalance > 0) {
    out.push(finding(rel, 'error', 'spec-parse',
      `flow 括号( { } / [ ] )有 ${flowBalance} 个未闭合`,
      '补齐括号', lines.length))
  }
  return out
}

export function validateJsonSyntax(rel, text) {
  const out = []
  let lineHint = 0
  try {
    JSON.parse(text)
  } catch (e) {
    const msg = String((e && e.message) || e)
    const m = /position\s+(\d+)/i.exec(msg)
    if (m) lineHint = text.slice(0, Number(m[1])).split(/\r?\n/).length
    out.push(finding(rel, 'error', 'spec-parse',
      `不是合法 JSON:${msg}${lineHint ? `(约第 ${lineHint} 行)` : ''}`,
      '先修成 JSON.parse 能读的文件;契约读不了就无法用于 Swagger UI / codegen / 客户端 SDK', lineHint || 1))
    return out
  }
  for (const dup of jsonDuplicateKeys(text)) {
    out.push(finding(rel, 'error', 'spec-parse',
      `JSON 里出现重复键 \`${dup.key}\`(第 ${dup.line} 行) —— 后一个会静默覆盖前一个`,
      '删掉其中一个,或把两个字段合并', dup.line))
  }
  return out
}

export function jsonDuplicateKeys(text) {
  const out = []
  const stack = []
  let line = 1
  let i = 0
  let pendingKey = null
  while (i < text.length) {
    const c = text[i]
    if (c === '\n') { line += 1; i += 1; continue }
    if (c === '{') { stack.push({ keys: new Set(), expectKey: true }); i += 1; continue }
    if (c === '}') { stack.pop(); i += 1; continue }
    if (c === ',') { if (stack.length) stack[stack.length - 1].expectKey = true; i += 1; continue }
    if (c === '"') {
      let j = i + 1
      let s = ''
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\') { s += text[j + 1]; j += 2; continue }
        if (text[j] === '\n') line += 1
        s += text[j]
        j += 1
      }
      let k = j + 1
      while (k < text.length && /\s/.test(text[k])) { if (text[k] === '\n') line += 1; k += 1 }
      const frame = stack[stack.length - 1]
      if (frame && frame.expectKey && text[k] === ':') {
        if (frame.keys.has(s)) out.push({ key: s, line })
        else frame.keys.add(s)
        frame.expectKey = false
      }
      i = k
      continue
    }
    i += 1
    pendingKey = null
  }
  return out
}

export function validateBraceBalance(rel, text, kind) {
  const out = []
  const stripped = text
    .replace(/"""[\s\S]*?"""/g, '')
    .replace(/'''[\s\S]*?'''/g, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/#[^\n]*/g, '')
    .replace(/\/\/[^\n]*/g, '')
  const counts = { '{': 0, '}': 0, '(': 0, ')': 0 }
  for (const c of stripped) if (c in counts) counts[c] += 1
  const bad = []
  if (counts['{'] !== counts['}']) bad.push(`花括号 { ${counts['{']} / } ${counts['}']}`)
  if (counts['('] !== counts[')']) bad.push(`圆括号 ( ${counts['(']} / ) ${counts[')']}`)
  if (bad.length > 0) {
    out.push(finding(rel, 'error', 'spec-parse',
      `${kind === 'proto' ? 'proto' : 'GraphQL SDL'} 的括号不配对:${bad.join('、')} —— 文件无法被解析`,
      '补齐括号(常见成因:注释掉了一半、或复制时漏了收尾的 } )', 1))
  }
  return out
}

export function lintOpenApi(rel, text) {
  const t = String(text || '')
  const out = []
  if (/^\s*swagger\s*:/m.test(t) || /"swagger"\s*:/.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-version', '用的是 Swagger 2.0,建议升到 OpenAPI 3.1', '3.x 的 components/schemas 与 webhooks 更完整,迁移面很小', lineOf(t, /swagger/)))
  } else if (!/^\s*openapi\s*:\s*["']?3\.\d+\.\d+/m.test(t) && !/"openapi"\s*:\s*["']?3\.\d+\.\d+/.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-version', '缺少 3.x 的 openapi 版本号(或版本号格式不对)', '首行写 openapi: 3.1.0', 1))
  }
  if (!/^\s*info\s*:/m.test(t) && !/"info"\s*:/.test(t)) {
    out.push(finding(rel, 'error', 'openapi-info', '缺少 info 小节(title/version 是必需的)', '补 info: { title, version, description }'))
  }
  if (!/^\s*servers\s*:/m.test(t) && !/"servers"\s*:/.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-servers', '缺少 servers 小节', '写明 base URL,用变量占位而不是写死域名'))
  }
  if (!hasKeyYamlOrJson(t, 'securitySchemes')) {
    out.push(finding(rel, 'warn', 'openapi-security', '缺少 securitySchemes(鉴权方式没声明)', '补 components.securitySchemes: bearerAuth / apiKey / oauth2'))
  }
  const hasOps = /^\s{2,}(get|post|put|patch|delete)\s*:/m.test(t) || /"(get|post|put|patch|delete)"\s*:/.test(t)
  if (hasOps && !hasKeyYamlOrJson(t, 'operationId')) {
    out.push(finding(rel, 'warn', 'openapi-operationid', '有操作但缺 operationId(SDK 生成会退化成随机名)', '每个操作补唯一的 operationId'))
  }
  const badPath = pathKeys(t).find((p) => /\/(get|create|update|delete|remove|fetch)[A-Z][A-Za-z]*/.test(p))
  if (badPath) {
    out.push(finding(
      rel, 'error', 'openapi-verb-url', `路径里出现动词式命名(${badPath})`,
      '用名词路径 + HTTP 方法表达动作:/users + POST',
      lineOf(t, new RegExp(badPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))),
    ))
  }
  if (hasKeyYamlOrJson(t, 'responses') && !/['"]?4\d\d['"]?\s*:/.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-4xx', '缺少 4xx 错误响应(错误路径没定义)', '至少补 400/401/404/409 的统一错误体'))
  }
  if ((/^\s{2,}post\s*:/m.test(t) || /"post"\s*:/.test(t)) && !/Idempotency-Key/i.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-idempotency', '有 POST 但没提 Idempotency-Key(重试会建重复资源)', '变更类接口收 Idempotency-Key 头,回放首次响应'))
  }
  const verHit = /^\s*openapi\s*:\s*["']?(3\.\d+)/m.exec(t) || /"openapi"\s*:\s*["']?(3\.\d+)/.exec(t)
  const ver = verHit ? String(verHit[1]) : ''
  if (ver === '3.1' || ver === '3.2' || ver === '3.3') {
    const nullableYaml = (t.match(/^\s*nullable\s*:/gm) || []).length
    const nullableJson = (t.match(/"nullable"\s*:/g) || []).length
    const nullableAll = nullableYaml + nullableJson
    if (nullableAll > 0) {
      out.push(finding(
        rel, 'error', 'openapi-31-nullable',
        `声明的是 OpenAPI ${ver},却用了 ${nullableAll} 处 \`nullable:\` —— 该关键字在 3.1 已被删除,注解器/codegen 会**静默忽略**它,字段会被当成"不可为 null"`,
        '改成 3.1 的写法:`type: [string, "null"]`(若工具链只支持 3.0,就把版本号降到 3.0.3,别让两者打架)',
        lineOf(t, /^\s*nullable\s*:/m) || lineOf(t, /"nullable"\s*:/),
      ))
    }
  }
  return out
}

export function lintGraphql(rel, text) {
  const t = String(text || '')
  const out = []
  if (!hasGraphqlQueryRoot(t)) {
    out.push(finding(rel, 'error', 'graphql-query', '缺少 type Query(schema 没有入口)', '补 type Query,或用 schema { query: RootQuery }'))
  }
  if (/type\s+\w*Connection\b/.test(t) && !/^\s*type\s+PageInfo\b/m.test(t)) {
    out.push(finding(rel, 'warn', 'graphql-pageinfo', '有 Connection 类型但缺 PageInfo(Relay 分页不完整)', '补 type PageInfo { hasNextPage hasPreviousPage startCursor endCursor }'))
  }
  if (/^\s*type\s+Mutation\b/m.test(t) && !/errors\s*:\s*\[/.test(t)) {
    out.push(finding(rel, 'warn', 'graphql-mutation-errors', 'Mutation payload 没有 errors 数组(业务错误没地方放)', 'payload 里加 errors: [UserError!]!'))
  }
  for (const scalar of ['DateTime', 'Date', 'JSON', 'UUID', 'Decimal', 'URL']) {
    const used = new RegExp(`\\b${scalar}\\b`).test(t)
    const declared = new RegExp(`^\\s*scalar\\s+${scalar}\\b`, 'm').test(t)
    if (used && !declared) {
      out.push(finding(rel, 'warn', 'graphql-scalar', `用到 ${scalar} 但没有 scalar 声明`, `补 scalar ${scalar} 并在 resolver 里实现序列化`))
    }
  }
  return out
}

export function lintProto(rel, text) {
  const t = String(text || '')
  const out = []
  if (!/^\s*syntax\s*=\s*["']proto3["']/m.test(t)) {
    out.push(finding(rel, 'warn', 'proto-syntax', '不是 proto3 语法', '首行写 syntax = "proto3";'))
  }
  if (!/^\s*package\s+[\w.]+\s*;/m.test(t)) {
    out.push(finding(rel, 'error', 'proto-package', '缺少 package 定义(类型会撞名)', '补 package com.example.api;'))
  }
  if (!/option\s+go_package/.test(t)) {
    out.push(finding(rel, 'warn', 'proto-go-package', '缺少 option go_package(Go 侧生成路径不定)', '补 option go_package = "example.com/api;api";'))
  }
  const stack = []
  const lines = t.split(/\r?\n/)
  let pending = ''
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\/\/.*$/, '')
    const kw = /(\benum|\bmessage|\bservice|\boneof|\bextend)\s+[\w.]*/.exec(line.trim())
    const isEnumDecl = !!kw && kw[1] === 'enum'
    if (/=\s*0\s*;/.test(line) && stack.indexOf('enum') === -1 && !isEnumDecl && pending !== 'enum') {
      out.push(finding(rel, 'error', 'proto-field-zero', '消息里出现字段号 0(消息字段号必须为正;只有 enum 的第一个值可以是 0)', '把该字段改成 1 起,或确认真的是 enum', i + 1))
    }
    const opens = (line.match(/\{/g) || []).length
    const closes = (line.match(/\}/g) || []).length
    if (opens > 0) {
      for (let k = 0; k < opens; k += 1) stack.push(kw ? kw[1] : (pending || 'other'))
      pending = ''
    } else if (kw) pending = kw[1]
    for (let k = 0; k < closes; k += 1) stack.pop()
  }
  return out
}

export function adjustProtoPackageLevel(findings, protoTexts) {
  const texts = (Array.isArray(protoTexts) ? protoTexts : [])
    .map((x) => String(x === undefined || x === null ? '' : x))
  const seen = new Set()
  let collide = false
  for (const t of texts) {
    if (/^\s*package\s+[\w.]+\s*;/m.test(t)) continue
    const re = /^\s*message\s+([A-Za-z_]\w*)/gm
    let m = re.exec(t)
    while (m !== null) {
      if (seen.has(m[1])) collide = true
      else seen.add(m[1])
      m = re.exec(t)
    }
  }
  const level = collide ? 'error' : 'warn'
  for (const f of (Array.isArray(findings) ? findings : [])) {
    if (f && f.rule === 'proto-package') f.level = level
  }
  return collide
}

export function lintGeneric(rel, text) {
  const out = []
  const base = String(rel || '').split(/[\\/]/).pop()
  if (/(^|[._-])(dev|local|test|example|sample|mock)([._-]|$)/i.test(base)) return out
  const t = String(text || '')
  const m = /(localhost|127\.0\.0\.1|0\.0\.0\.0)/.exec(t)
  if (m) {
    out.push(finding(rel, 'warn', 'hardcoded-host', `出现硬编码主机 ${m[1]}`, '换成环境变量/模板变量,别把本机地址带进契约', lineOf(t, /localhost|127\.0\.0\.1|0\.0\.0\.0/)))
  }
  return out
}

export function lintApiFile(rel, text) {
  const kind = classifySpec(rel, text)
  const syntax = validateSpecSyntax(kind, rel, text)
  if (syntax.length > 0) return syntax
  if (kind === 'openapi') return lintOpenApi(rel, text)
  if (kind === 'graphql') return lintGraphql(rel, text)
  if (kind === 'graphql-op') return []
  if (kind === 'proto') {
    const out = lintProto(rel, text)
    adjustProtoPackageLevel(out, [String(text === undefined || text === null ? '' : text)])
    return out
  }
  if (kind === 'generic') return lintGeneric(rel, text)
  return []
}

export function summarizeLint(findings) {
  let errors = 0
  let warnings = 0
  let infos = 0
  for (const f of (Array.isArray(findings) ? findings : [])) {
    if (f.level === 'error') errors += 1
    else if (f.level === 'warn') warnings += 1
    else infos += 1
  }
  return { errors, warnings, infos, verdict: errors > 0 ? 'fail' : (warnings > 5 ? 'pass_with_warnings' : 'pass') }
}

export function lintApiFiles(entries) {
  const list = Array.isArray(entries) ? entries : []
  const findings = []
  const files = []
  const kinds = {}
  const gqlTexts = []
  const protoTexts = []
  const parseFailed = []
  for (const e of list) {
    const kind = classifySpec(e.rel, e.text)
    if (kind === 'unknown') continue
    kinds[kind] = (kinds[kind] || 0) + 1
    const text = String(e.text === undefined || e.text === null ? '' : e.text)
    if (kind === 'graphql' || kind === 'graphql-op') gqlTexts.push(text)
    if (kind === 'proto') protoTexts.push(text)
    if (kind !== 'generic') {
      files.push({ rel: String(e.rel), kind, bytes: Buffer.byteLength(text, 'utf8'), sha256: sha256Hex(text) })
    }
    for (const f of templateDumpFindings(e.rel, text)) findings.push(f)
    for (const f of lintApiFile(e.rel, text)) findings.push(f)
    if (validateSpecSyntax(kind, e.rel, text).length > 0) parseFailed.push(String(e.rel))
  }
  if (gqlTexts.some((t) => hasGraphqlAnyRoot(t))) {
    for (let i = findings.length - 1; i >= 0; i -= 1) {
      if (findings[i].rule === 'graphql-query') findings.splice(i, 1)
    }
  }
  adjustProtoPackageLevel(findings, protoTexts)
  const versioned = list.some((e) => /\/v[0-9]+([/"'\s]|$)/m.test(String(e.text)) || /version(ing)?\s*:\s*(header|query|url)/i.test(String(e.text)))
  if (files.length > 0 && !versioned) {
    findings.push(finding(files[0].rel, 'info', 'versioning', '没有检测到版本化策略(/v1/ 或 version: header/query)', '三选一写进 spec:URL / Header / Query'))
  }
  const summary = summarizeLint(findings)
  if (files.length === 0) summary.verdict = 'no_specs'
  return Object.assign({ files, kinds, findings, digest: specDigest(files), parseFailed }, summary)
}

// ── 结构比对 / 模板归属 ─────────────────────────────────────────────────────

export function specDigest(files) {
  const list = (Array.isArray(files) ? files : [])
    .filter((f) => f && f.rel)
    .map((f) => `${String(f.rel)}:${String(f.sha256 || sha256Hex(''))}`)
    .sort()
  if (list.length === 0) return ''
  return sha256Hex(list.join('\n'))
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text === undefined || text === null ? '' : text), 'utf8').digest('hex')
}

export function templateDumpFindings(rel, text) {
  const out = []
  const refs = referenceTemplates()
  if (refs.length === 0) {
    out.push(finding(
      rel, 'warn', 'vendor-template-uncheckable',
      '插件包内的参考模板读不到,**"照抄模板"这条归属校验没有执行**(不代表这份 spec 没问题)',
      '确认安装时 skills/api-architect/references/ 与 lib/ 一起拷了过去;或手工核对这份 spec 是不是模板原文',
    ))
    return out
  }
  const mine = specLines(text)
  if (mine.length === 0) return out
  const mineSet = new Set(mine)
  for (const t of refs) {
    const theirs = specLines(t.text)
    if (theirs.length === 0) continue
    const theirsSet = new Set(theirs)
    let hit = 0
    for (const l of mineSet) if (theirsSet.has(l)) hit += 1
    const ratioMine = hit / mineSet.size
    const ratioTheirs = hit / theirsSet.size
    if (hit >= 25 && (ratioMine >= 0.85 || ratioTheirs >= 0.85)) {
      out.push(finding(
        rel, 'error', 'vendor-template',
        `这份 spec 与插件包内参考模板 ${t.file} 大面积逐字相同(本 spec ${Math.round(ratioMine * 100)}% 的行来自模板,模板 ${Math.round(ratioTheirs * 100)}% 的行被搬了过来,共 ${hit} 个不同行)—— 它是模板原文/搬运稿,不是本项目的契约`,
        `按 api_contract action=guide 改写:换掉 info.title/servers、把 paths 换成项目真实端点、把 components 换成项目真实模型;改到与参考件不再大面积重合再跑 lint`,
        lineOf(String(text), /^(openapi|swagger|info|title):/),
      ))
      break
    }
  }
  const specParsed = parseSpecDoc(text)
  if (specParsed !== SPEC_PARSE_FAIL) {
    const kind = classifySpec(rel, String(text === undefined || text === null ? '' : text))
    for (const t of refs) {
      const refParsed = parseSpecDoc(t.text)
      if (refParsed === SPEC_PARSE_FAIL) continue
      const mineLeaves = uniq(specLeaves(specParsed))
      const theirsLeaves = uniq(specLeaves(refParsed))
      if (mineLeaves.length === 0 || theirsLeaves.length === 0) continue
      const leafHit = countOverlap(mineLeaves, theirsLeaves)
      const mineKeys = uniq(specKeyPaths(specParsed))
      const theirsKeys = uniq(specKeyPaths(refParsed))
      const pathHit = countOverlap(mineKeys, theirsKeys)
      const ratioLeafMine = leafHit / mineLeaves.length
      const ratioLeafTheirs = leafHit / theirsLeaves.length
      const ratioPathMine = mineKeys.length > 0 ? pathHit / mineKeys.length : 0
      const ratioPathTheirs = theirsKeys.length > 0 ? pathHit / theirsKeys.length : 0
      if (!((ratioLeafMine >= 0.85 || ratioLeafTheirs >= 0.85 || ratioPathMine >= 0.85 || ratioPathTheirs >= 0.85))) continue
      const mineStrings = new Set(mineLeaves.filter((l) => typeof l === 'string' && l !== ''))
      const distinctiveOf = (leaves) => Array.from(new Set(leaves.filter(
        (l) => typeof l === 'string' && l.length >= 12 && /[A-Z]/.test(l),
      )))
      const distinctive = distinctiveOf(theirsLeaves).filter((s) => mineStrings.has(s))
      const semHit = countOverlap(mineLeaves, theirsLeaves)
      const semDistinctive = distinctiveOf(theirsLeaves).filter((s) => mineStrings.has(s))
      const semRatio = mineLeaves.length > 0 ? semHit / mineLeaves.length : 0
      const semGuard = semDistinctive.length >= 4 && semRatio >= 0.35
      if (distinctive.length < 3) continue
      if (!((ratioLeafMine >= 0.85 || ratioLeafTheirs >= 0.85 || ratioPathMine >= 0.85 || ratioPathTheirs >= 0.85))) continue
      if (leafHit >= 25 || pathHit >= 40 || semGuard) {
        const semPart = semGuard
          ? `;相对口径:本 spec ${Math.round(semRatio * 100)}% 的叶子值来自这份参考件(重合 ${semHit} 条,特征串 ${semDistinctive.length} 条)`
          : ''
        out.push(finding(
          rel, 'error', 'vendor-template-format',
          `这份 spec 与插件包内参考模板 ${t.file} **结构上大面积相同**(叶子值重合 ${leafHit} 条:本 spec ${Math.round(ratioLeafMine * 100)}%、模板 ${Math.round(ratioLeafTheirs * 100)}%;键路径重合 ${pathHit} 条,本 spec ${Math.round(ratioPathMine * 100)}%、模板 ${Math.round(ratioPathTheirs * 100)}%;模板特征串原样出现 ${distinctive.length} 条,如 ${JSON.stringify(distinctive.slice(0, 3))})${semPart}—— 它是模板原文换了序列化格式(JSON/紧凑写法)/只改了部分值的搬运稿,不是本项目的契约`,
          `按 api_contract action=guide 改写:换掉 info.title/servers、把 paths 换成项目真实端点、把 components 换成项目真实模型(改的是**值**,不是把 YAML 改成 JSON);改完再跑 lint`,
          lineOf(String(text), /"?\s*(openapi|swagger|info|title)"?\s*:/),
        ))
        break
      }
    }
  }
  return out
}

const SPEC_PARSE_FAIL = Symbol('spec-parse-fail')

export function parseJsonMaybe(text) {
  try { return JSON.parse(String(text === undefined || text === null ? '' : text)) } catch { return SPEC_PARSE_FAIL }
}

export function parseSpecDoc(text) {
  const s = String(text === undefined || text === null ? '' : text)
  const j = parseJsonMaybe(s)
  if (j !== SPEC_PARSE_FAIL) return j
  return parseSimpleYaml(s)
}

export function parseSimpleYaml(text) {
  const src = String(text === undefined || text === null ? '' : text)
  if (/^\s*[|>][+-]?\s*$/m.test(src)) return SPEC_PARSE_FAIL
  if (/(^|\s)[&*][A-Za-z0-9_-]+/.test(src)) return SPEC_PARSE_FAIL
  const rows = []
  for (const raw of src.split(/\r?\n/)) {
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue
    if (/^\s*\t/.test(raw)) return SPEC_PARSE_FAIL
    const indent = raw.match(/^ */)[0].length
    rows.push({ indent, text: stripYamlComment(raw.slice(indent).replace(/\s+$/, '')) })
  }
  if (rows.length === 0) return SPEC_PARSE_FAIL
  const pos = { i: 0 }
  try {
    const v = yamlBlock(rows, pos, rows[0].indent)
    return v === undefined ? SPEC_PARSE_FAIL : v
  } catch { return SPEC_PARSE_FAIL }
}

export function yamlBlock(rows, pos, indent) {
  if (pos.i >= rows.length) return null
  return rows[pos.i].text.startsWith('- ') || rows[pos.i].text === '-'
    ? yamlSeq(rows, pos, indent)
    : yamlMap(rows, pos, indent)
}

export function yamlSeq(rows, pos, indent) {
  const out = []
  while (pos.i < rows.length) {
    const r = rows[pos.i]
    if (r.indent !== indent || !r.text.startsWith('-')) break
    const rest = r.text.slice(1).trim()
    pos.i += 1
    if (rest === '') {
      const item = pos.i < rows.length && rows[pos.i].indent > indent
        ? yamlBlock(rows, pos, rows[pos.i].indent)
        : null
      out.push(item)
      continue
    }
    const kv = yamlKeyValue(rest)
    if (!kv) { out.push(yamlScalar(rest)); continue }
    const item = {}
    item[kv.k] = kv.v === '' ? (pos.i < rows.length && rows[pos.i].indent > indent ? yamlBlock(rows, pos, rows[pos.i].indent) : null) : yamlScalar(kv.v)
    while (pos.i < rows.length && rows[pos.i].indent > indent) {
      const inner = rows[pos.i]
      if (inner.text.startsWith('- ')) break
      const kv2 = yamlKeyValue(inner.text)
      if (!kv2) break
      pos.i += 1
      item[kv2.k] = kv2.v !== ''
        ? yamlScalar(kv2.v)
        : (pos.i < rows.length && rows[pos.i].indent > inner.indent ? yamlBlock(rows, pos, rows[pos.i].indent) : null)
    }
    out.push(item)
  }
  return out
}

export function yamlMap(rows, pos, indent) {
  const out = {}
  while (pos.i < rows.length) {
    const r = rows[pos.i]
    if (r.indent !== indent || r.text.startsWith('-')) break
    const kv = yamlKeyValue(r.text)
    if (!kv) return out
    pos.i += 1
    if (kv.v !== '') { out[kv.k] = yamlScalar(kv.v); continue }
    out[kv.k] = pos.i < rows.length && rows[pos.i].indent > indent
      ? yamlBlock(rows, pos, rows[pos.i].indent)
      : null
  }
  return out
}

export function yamlKeyValue(s) {
  const m = /^("([^"]*)"|'([^']*)'|([^:]+?))\s*:(?:\s+(.*))?$/.exec(s)
  if (!m) return null
  const k = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : String(m[4] || '').trim())
  if (k === '') return null
  return { k, v: m[5] === undefined ? '' : String(m[5]).trim() }
}

export function yamlScalar(s) {
  const t = String(s).trim()
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1)
  }
  if (t.startsWith('[') && t.endsWith(']')) {
    return t.slice(1, -1).split(',').map((x) => yamlScalar(x)).filter((x) => x !== '')
  }
  if (t === 'true') return true
  if (t === 'false') return false
  if (t === 'null' || t === '~') return null
  if (/^-?\d+$/.test(t)) return Number(t)
  return t
}

export function specLeaves(node, out, depth) {
  const acc = out || []
  if ((depth || 0) > 40) return acc
  if (Array.isArray(node)) {
    for (const c of node) specLeaves(c, acc, (depth || 0) + 1)
    return acc
  }
  if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) specLeaves(node[k], acc, (depth || 0) + 1)
    return acc
  }
  if (typeof node === 'string' || typeof node === 'number') acc.push(String(node))
  return acc
}

export function specKeyPaths(node, prefix, out, depth) {
  const acc = out || []
  const pre = prefix || ''
  if ((depth || 0) > 40) return acc
  if (Array.isArray(node)) {
    for (const c of node) specKeyPaths(c, `${pre}[]`, acc, (depth || 0) + 1)
    return acc
  }
  if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) specKeyPaths(node[k], `${pre}.${k}`, acc, (depth || 0) + 1)
    return acc
  }
  acc.push(pre)
  return acc
}

export function countOverlap(a, b) {
  const sa = new Set(a)
  const sb = new Set(b)
  let hit = 0
  for (const x of sa) if (sb.has(x)) hit += 1
  return hit
}

export function uniq(xs) {
  return Array.from(new Set(xs))
}

export function specLines(text) {
  return String(text === undefined || text === null ? '' : text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#') && !l.startsWith('//'))
}

export function referenceTemplates() {
  const stamp = referenceStamp()
  if (REFERENCE_CACHE && REFERENCE_CACHE.stamp === stamp) return REFERENCE_CACHE.list
  const out = []
  for (const kind of Object.keys(API_TEMPLATES)) {
    const file = API_TEMPLATES[kind][0]
    try { out.push({ kind, file, text: fs.readFileSync(path.join(API_SKILL_DIR, 'references', file), 'utf8') }) } catch { /* 包内没有就跳过 */ }
  }
  if (out.length === 0) return out
  REFERENCE_CACHE = { stamp, list: out }
  return out
}

export function referenceStamp() {
  const dir = path.join(API_SKILL_DIR, 'references')
  try {
    return fs.readdirSync(dir).sort().map((f) => {
      try {
        const st = fs.statSync(path.join(dir, f))
        return `${f}:${st.mtimeMs}:${st.size}`
      } catch { return `${f}:?` }
    }).join('|')
  } catch { return '' }
}

let REFERENCE_CACHE = null

export function readHead(abs, limit) {
  const cap = Number(limit) > 0 ? Number(limit) : API_PROBE_HEAD_BYTES
  let fd = null
  try {
    fd = fs.openSync(abs, 'r')
    const buf = Buffer.alloc(cap)
    const n = fs.readSync(fd, buf, 0, cap, 0)
    return buf.slice(0, n).toString('utf8')
  } catch { return null } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
}

export function looksLikeContract(abs, name) {
  const ext = path.extname(String(name)).toLowerCase()
  if (ext === '.graphql' || ext === '.gql' || ext === '.graphqls' || ext === '.proto') return true
  const head = readHead(abs, API_PROBE_HEAD_BYTES)
  if (head === null) return true
  return /^\s*["']?(openapi|swagger|asyncapi)["']?\s*:/m.test(head)
}

export function probeContractsUnder(abs, budget) {
  const b = budget && typeof budget === 'object' ? budget : { left: API_PROBE_ENTRIES }
  const stack = [{ dir: abs, depth: 0 }]
  let scanned = 0
  let deepCut = false
  while (stack.length > 0) {
    if (b.left <= 0) return { found: false, scanned, truncated: true }
    const cur = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (b.left <= 0) return { found: false, scanned, truncated: true }
      b.left -= 1
      scanned += 1
      const nm = String(ent.name)
      if (API_SCAN_SKIP.indexOf(nm) !== -1) continue
      const childAbs = path.join(cur.dir, nm)
      if (ent.isDirectory()) {
        if (cur.depth + 1 <= API_PROBE_MAX_DEPTH) stack.push({ dir: childAbs, depth: cur.depth + 1 })
        else deepCut = true
        continue
      }
      if (!ent.isFile()) continue
      if (API_SCAN_EXT.indexOf(path.extname(nm).toLowerCase()) === -1) continue
      if (looksLikeContract(childAbs, nm)) return { found: true, scanned, truncated: false, sample: nm, sampleAbs: childAbs }
    }
  }
  return { found: false, scanned, truncated: deepCut }
}

export function discoverApiSpecs(root, extraPaths) {
  const found = []
  const seen = new Set()
  const skipped = []
  let skippedTotal = 0
  const noteSkip = (o) => { skippedTotal += 1; if (skipped.length < API_SKIP_DETAIL_MAX) skipped.push(o) }
  const push = (rel, abs) => {
    if (found.length >= API_SCAN_MAX_FILES || seen.has(abs)) return
    seen.add(abs)
    try {
      const st = fs.statSync(abs)
      if (!st.isFile()) return
      if (st.size > API_SCAN_MAX_BYTES) { noteSkip({ rel, reason: 'oversize', size: st.size, limit: API_SCAN_MAX_BYTES }); return }
      const text = fs.readFileSync(abs, 'utf8')
      const kind = classifySpec(rel, text)
      if (kind === 'unknown') return
      if (kind === 'generic' && /\.json$/i.test(rel) && !/"(openapi|swagger|asyncapi)"\s*:/.test(text)) return
      found.push({ rel, path: abs, text, kind, size: st.size })
    } catch (e) { noteSkip({ rel, reason: 'unreadable', error: String((e && e.code) || (e && e.message) || e) }) }
  }
  const probeBudget = { left: API_PROBE_ENTRIES }
  const benignRegions = []
  const walk = (dir, base, depth) => {
    if (depth > API_SCAN_MAX_DEPTH) {
      const probe = probeContractsUnder(dir, probeBudget)
      if (probe.found || probe.truncated) {
        noteSkip({
          rel: base || '.', reason: 'depth', limit: API_SCAN_MAX_DEPTH,
          probed: probe.scanned, probeFound: probe.found === true, probeSample: probe.sample || '',
          probeSampleRel: probe.sampleAbs ? path.relative(rootStr, probe.sampleAbs).replace(/\\/g, '/') : '',
        })
      } else {
        benignRegions.push({ rel: base || '.', scanned: probe.scanned })
      }
      return
    }
    if (found.length >= API_SCAN_MAX_FILES) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (found.length >= API_SCAN_MAX_FILES) return
      const nm = String(ent.name)
      if (API_SCAN_SKIP.indexOf(nm) !== -1) continue
      const abs = path.join(dir, nm)
      const rel = base ? `${base}/${nm}` : nm
      if (ent.isDirectory()) { walk(abs, rel, depth + 1); continue }
      if (!ent.isFile()) continue
      if (API_SCAN_EXT.indexOf(path.extname(nm).toLowerCase()) === -1) continue
      push(rel, abs)
    }
  }
  const rootStr = String(root || '')
  for (const rel of API_SCAN_DIRS) {
    const abs = path.join(rootStr, rel)
    try { if (fs.statSync(abs).isDirectory()) walk(abs, rel === '.' ? '' : rel, 0) } catch { /* 目录不存在 */ }
  }
  for (const p of (Array.isArray(extraPaths) ? extraPaths : [])) {
    const abs = path.isAbsolute(String(p)) ? String(p) : path.join(rootStr, String(p))
    try {
      const st = fs.statSync(abs)
      if (st.isDirectory()) walk(abs, path.relative(rootStr, abs).replace(/\\/g, '/'), 0)
      else push(path.relative(rootStr, abs).replace(/\\/g, '/'), abs)
    } catch { /* 路径不存在 */ }
  }
  const normRelOf = (s) => String(s === undefined || s === null ? '' : s).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  const coveredRels = found.map((f) => normRelOf(f.rel))
  const keptSkips = skipped.filter((s) => {
    if (String((s && s.reason) || '') !== 'depth') return true
    const base = normRelOf(s && s.rel)
    if (base === '') return true
    return !coveredRels.some((r) => r.indexOf(`${base}/`) === 0)
  })
  const droppedByCoverage = skipped.length - keptSkips.length
  if (droppedByCoverage > 0) skippedTotal = Math.max(keptSkips.length, skippedTotal - droppedByCoverage)
  found.skipped = keptSkips
  found.skippedTotal = skippedTotal
  keptSkips.skippedTotal = skippedTotal
  found.benignRegions = benignRegions
  found.droppedByCoverage = droppedByCoverage
  return found
}

export function apiSkipCoverage(skipped, covered, skippedTotal) {
  const normRel = (s) => String(s === undefined || s === null ? '' : s).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  const seen = new Set()
  const list = []
  for (const s of (Array.isArray(skipped) ? skipped : [])) {
    if (!s || typeof s !== 'object') continue
    const key = `${normRel(s.rel)}|${String(s.reason || '')}`
    if (seen.has(key)) continue
    seen.add(key)
    list.push(s)
  }
  const isDepth = (s) => String(s.reason || '') === 'depth'
  const relOf = (s) => normRel(s.rel)
  const depthDirs = list.filter(isDepth).map((s) => relOf(s))
  const kept = list.filter((s) => !isDepth(s) || !depthDirs.some((o) => o !== relOf(s) && o.indexOf(`${relOf(s)}/`) === 0))
  const cnt = (r) => kept.filter((s) => String(s.reason || '') === r).length
  const known = cnt('oversize') + cnt('depth') + cnt('unreadable')
  const regions = cnt('depth')
  const detailCount = Array.isArray(skipped) ? skipped.length : 0
  const totalArg = (skippedTotal === undefined || skippedTotal === null)
    ? (Array.isArray(skipped) ? skipped.skippedTotal : undefined)
    : skippedTotal
  const rawTotal = (totalArg === undefined || totalArg === null || !isFinite(Number(totalArg)))
    ? detailCount
    : Math.max(detailCount, Math.floor(Number(totalArg)))
  const missingDetail = Math.max(0, rawTotal - detailCount)
  const truncated = missingDetail > 0
  return {
    covered: Math.max(0, Number(covered) || 0),
    skipped: kept.length,
    total: Math.max(0, Number(covered) || 0) + kept.length,
    files: kept.length - regions,
    regions,
    exactTotal: regions === 0 && !truncated,
    reasons: { oversize: cnt('oversize'), depth: regions, unreadable: cnt('unreadable'), other: kept.length - known },
    entries: kept.map((s) => ({
      rel: String(s.rel === undefined || s.rel === null ? '' : s.rel),
      reason: String(s.reason || 'other'),
      size: typeof s.size === 'number' ? s.size : null,
      limit: typeof s.limit === 'number' ? s.limit : null,
      error: s.error ? String(s.error) : null,
      probed: typeof s.probed === 'number' ? s.probed : null,
      probeFound: s.probeFound === true,
      probeSample: s.probeSample ? String(s.probeSample) : null,
      probeSampleRel: s.probeSampleRel ? String(s.probeSampleRel) : null,
    })),
    detailMax: API_SKIP_DETAIL_MAX,
    detailCount,
    skippedTotal: rawTotal,
    missingDetail,
    truncated,
  }
}

export function apiSkipCountText(cov) {
  const c = cov && typeof cov === 'object' ? cov : {}
  const n = Math.max(0, Number(c.skipped) || 0)
  return c.truncated ? `≥${n}` : `${n}`
}

export function fmtBytes(n) {
  const v = Number(n)
  if (!isFinite(v) || v <= 0) return '0 B'
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB`
  return `${(v / 1024 / 1024).toFixed(1)} MB`
}

export function skipEntryText(s) {
  if (s.reason === 'oversize') return `${s.rel}(${fmtBytes(s.size)} > ${fmtBytes(s.limit)})`
  if (s.reason === 'depth') {
    const base = `${s.rel}(深度 > ${s.limit === null || s.limit === undefined ? API_SCAN_MAX_DEPTH : s.limit}`
    const by = s.probeFound === true
      ? `;已探到 ${String(s.probeSample || '契约形状的文件')}${s.probeSampleRel ? ` —— 直接照做: paths=["${s.probeSampleRel}"]` : ''}`
      : (s.probed ? ';未探完' : '')
    return `${base}${by})`
  }
  if (s.reason === 'unreadable') return `${s.rel}(读失败${s.error ? `:${s.error}` : ''})`
  return `${s.rel}(${s.reason})`
}

export function apiSkipBreakdown(cov) {
  const c = cov && typeof cov === 'object' ? cov : apiSkipCoverage([], 0)
  const files = Math.max(0, Number(c.files) || 0)
  const regions = Math.max(0, Number(c.regions) || 0)
  const parts = []
  if (files > 0) parts.push(`${files} 个文件`)
  if (regions > 0) parts.push(`${regions} 棵未展开的子树`)
  return parts.join(' + ')
}

export function apiCoverageText(cov, short) {
  const c = cov && typeof cov === 'object' ? cov : apiSkipCoverage([], 0)
  const covered = Math.max(0, Number(c.covered) || 0)
  const skipped = Math.max(0, Number(c.skipped) || 0)
  if (c.exactTotal === undefined) return `${covered}/${Math.max(0, Number(c.total) || 0)}`
  if (skipped === 0) return short ? `${covered}` : `${covered} 个候选(全部已扫描)`
  if (c.exactTotal) {
    const total = Math.max(1, Number(c.total) || 0)
    return short ? `${covered}/${c.total}` : `${covered}/${c.total} 个候选(${Math.round((covered / total) * 100)}%)`
  }
  if (c.truncated) {
    return short
      ? `${covered} 个候选,跳过 ${apiSkipCountText(c)} 处(明细截断)`
      : `${covered} 个已扫到的候选(另有 ${apiSkipCountText(c)} 处未扫到,子树内容未知;跳过记录共 ${c.skippedTotal} 条,其中 ${c.missingDetail} 条没有明细)`
  }
  return short
    ? `${covered} 个候选,跳过 ${skipped} 处`
    : `${covered} 个已扫到的候选(另有 ${skipped} 处未扫到,子树内容未知)`
}

export function apiSkipNote(cov, perGroupMax) {
  const c = cov && typeof cov === 'object' ? cov : apiSkipCoverage([], 0)
  if (!c.skipped) return ''
  const cap = Number(perGroupMax) > 0 ? Number(perGroupMax) : 6
  const lines = [c.exactTotal
    ? `⚠️ 有 ${c.skipped} 个候选被**跳过**:本次结论只覆盖 ${apiCoverageText(c)} —— **不算完整通过**`
    : (c.truncated
      ? `⚠️ 跳过 ${apiSkipCountText(c)} 处(${apiSkipBreakdown(c)} —— 只按**已留明细**算):本次结论只覆盖 ${apiCoverageText(c)} —— **不算完整通过**`
      : `⚠️ 跳过 ${c.skipped} 处(${apiSkipBreakdown(c)}):本次结论只覆盖 ${apiCoverageText(c)} —— **不算完整通过**`)]
  if (c.truncated) {
    lines.push(`  · ⚠️ **明细已截断**:本次共记下 ${c.skippedTotal} 条跳过记录(同一片区域被不同基址的扫描各记一次时会各算一条,所以**记录条数 ≥ 处数**),留痕只保留前 ${c.detailMax} 条明细;另有 ${c.missingDetail} 条**连明细都没有**(数据面 \`scanSkipped\` 是**明细**、同样没有它们 —— 它们只在计数里,别去找"全量")`)
  }
  const group = (reason, head, advice, unit) => {
    const list = c.entries.filter((s) => s.reason === reason)
    if (list.length === 0) return
    lines.push(`  · ${head} ${list.length} ${unit || '个'} —— ${advice}`)
    for (const s of list.slice(0, cap)) lines.push(`      - ${skipEntryText(s)}`)
    if (list.length > cap) lines.push(c.truncated
      ? `      - …另有 ${list.length - cap} 个同类条目(数据面字段 scanSkipped 里有这一批;**它不是全量** —— 见上面的「明细已截断」)`
      : `      - …另有 ${list.length - cap} 个同类条目(数据面字段 scanSkipped 里有全量)`)
  }
  group('oversize', `超过 ${fmtBytes(API_SCAN_MAX_BYTES)} 上限(oversize):`, '**paths 精确指路对它无效**(size 守卫对 paths 同样生效)—— 把文件拆到上限以下,或确认它不属于本项目契约并在「API 契约」小节**显式登记为未校验**')
  group('depth', `超过 ${API_SCAN_MAX_DEPTH} 层目录深度(depth):`, '**用 paths 精确指到"文件"可以把它补进结论** —— 这一条现在真的兑现了(已被 paths 覆盖的子树不再算未知:跳过记录当场消掉、verdict 跟着回升);指到它**附近(不超过 2 层)的目录**同样有效,指到更高的祖先目录仍会因深度被跳过 —— paths 是**追加**到默认候选,不是收窄。组内条目若标着"未探完",说明有界探测没走到底,只能保守留痕', '棵')
  group('unreadable', '读取失败(unreadable):', '确认编码/权限后重试;仍读不到就登记为未校验')
  group('other', '其它原因(other):', '按括号里的原因处理')
  return lines.join('\n')
}

export function apiGuide() {
  return [
    '# API 契约:定契约先定这四件事',
    '',
    '1. **范式** —— 一次只选一个主范式:对外增删改查走 REST + OpenAPI;前端要按页面自由取数走 GraphQL;',
    '   内部服务间调用走 gRPC(强类型 + 流式);WebSocket / SSE 只做服务端推送,别拿它承载请求-响应。',
    '2. **信封** —— 全站固定一种成功形态与一种失败形态:成功把资源放 `data`、分页与旁路信息放 `meta`;',
    '   失败用 `application/problem+json` 的字段族(`type` / `title` / `status` / `code` / `detail` / `details`)。',
    '   其中 `code` 是**业务码**:稳定、可枚举、不随文案改动 —— 它是唯一能被 SDK 与告警引用的东西。',
    '3. **版本策略** —— 发第一个版本之前定死并写进文档,三选一不要混用:URL 前缀(`/v1/...`,最直白、最适合对外);',
    '   媒体类型协商(`Accept` 里带版本,最"正确"但最难排查);查询参数(`?version=1`,最省事也最容易被漏掉)。',
    '4. **错误码表** —— HTTP 状态码表达"这一类请求出了什么问题",业务码表达"具体违反哪条规则",两套并存。',
    '   每个业务码都要能回答:调用方看到它该改参数、换凭据、退避重试,还是根本别重试。',
    '',
    '## 接下来',
    '- 取模板:`api_contract action=template kind=openapi|graphql|proto|ratelimit|security`(回全文,由你用 write 落到 ' + API_SPEC_DIR + ')',
    '- 自检:`api_contract action=lint`(ERROR 必须为 0 **且 verdict 必须是 `pass`** 才准写进「API 契约」小节 —— `no_specs` / `pass_with_skips` 都不算通过)',
    '- 核对:`api_contract action=checklist`(④ 质检按它逐条核)',
    '- 规范全文:`skill name=' + API_SKILL_NAME + '`(选型、建模、演进、幂等与并发,以及五份参考件)',
  ].join('\n')
}

export function apiChecklist() {
  return [
    '# API 契约质量清单(逐条给结论,别写"已检查")',
    '',
    '## 判据(四条 —— 缺一条就不算核对过,别用其中一条代替另外三条)',
    '- [ ] ① **结构性自检**:`api_contract action=lint` = ERROR 0 **且** verdict=`pass`(解析 + 严格重复键 + 版本一致性都在这一条里;`pass_with_skips` / `no_specs` 都不算通过)',
    '- [ ] ② **独立解析器复核**(插件之外的第二个解析器跑一遍):如 PyYAML `safe_load` + 自定义 Loader 让**重复映射键抛错** —— 插件自己的解析器与它同源,**不能自己证自己**',
    '- [ ] ③ **示例值对库实跑**:契约里每一个 example / 聚合数字,都要有一条**可复算命令 + 采集时刻**(实测:@arch 编造过报表聚合值 `17220.29`(真值 `48816.65`)、`cat_code` 写成 5 位(真值 `C`+4 位);lint **完全不校验**示例与真实数据的一致性)',
    '- [ ] ④ **人工审查(语义)**:lint 抓不住的三类 —— 版本号与关键字是否自洽(**3.1 不许用 `nullable:`**)、审批/终态是否写死、写端点是否都有幂等键',
    '',
    '## 契约本身',
    '- [ ] 路径用名词复数,动作交给 HTTP 方法(没有 /getXxx、/createXxx 这类)',
    '- [ ] 状态流转建模成子资源,而不是一个"什么都能改"的通用 PATCH',
    '- [ ] 标识符对外后不复用;命名风格(大小写)在一个契约里统一',
    '- [ ] 成功与失败各一种固定形态(失败用 application/problem+json 字段族)',
    '- [ ] 业务码稳定、可枚举、可进 SDK,且每个都能回答"调用方看到它该做什么"',
    '- [ ] 字段级错误进 details,而不是把原因塞进一句 message',
    '- [ ] 每个列表端点都有分页(默认上限 + 不透明游标 + hasMore / nextPageToken)',
    '- [ ] 鉴权与授权分开写明(谁能调 + 谁能碰哪一条,含对象级校验、越权回 404)',
    '- [ ] 限流档位、取键策略与 X-RateLimit-* / Retry-After 响应头已定义',
    '- [ ] 版本策略三选一写死(URL / 媒体类型 / 查询参数),弃用带 Deprecation 与下线日期',
    '- [ ] CORS 白名单制;带凭据时不允许通配来源',
    '- [ ] 所有非幂等方法都有 Idempotency-Key,且同键异体回 409',
    '- [ ] 并发编辑有乐观锁(版本号回传,不匹配回 409 而不是静默覆盖)',
    '- [ ] 每种请求/响应都有示例(**且示例对库跑过 —— 见判据 ③**)',
    '',
    '## 落地核对(④ 质检)',
    '- [ ] `api_contract action=lint` 结果为 ERROR 0 **且 verdict=`pass`**(覆盖面 `M/M`;`pass_with_skips` = 有候选被跳过,要按留痕逐类处理或显式登记为未校验)',
    '- [ ] 实现与 spec 逐条对齐:路径 / 方法 / 字段名与类型 / 状态码 / 错误码',
    '- [ ] 分页参数与响应结构实现一致(别只在 spec 里好看)',
    '- [ ] 鉴权与限流真的生效(不是只写在文档里)',
    '- [ ] 破坏性变更走版本化 + 弃用头 + 下线期,并登记 contractRevision',
    '- [ ] **每条关键断言都能回答"它在什么条件下会失败"**(答不出来的就是**空真断言**:实测有两条看着很硬的断言 —— `net_value = 0` 与 `accum_dep = orig_value` —— 在基线库上是 0 行,**因为它们恒真**,对"折旧算得对不对"零鉴别力)',
    '- [ ] **断言锚在口径上,不锚在某个具体数值上**(实测:把"`dep_amount = 3200.04` 的行数为 0"当缺陷判据,被一台**合法末期补足**的资产打红 —— 同值不同因;正确判据是"该资产本期已过窗口却仍有本期行")',
    '- [ ] **涉及"第 N 期 / 第 K 个月"的用例,期号必须由业务基准字段推算**(本项目是 `purchase_date`),**禁止**从"历史里有几行 / 排第几 / 实现里怎么算"反推 —— 实测一条用例拿 `202608` 当"第 36 期",而它其实是第 52 期:旧用例与旧实现**朝同一个错误方向写**,加强断言只会把错误固化得更牢',
    '- [ ] **凡修掉一条被判定为"恒真/弱"的断言,必须同时交一份故障注入自检**(`mock.patch` 注入已知 bug + 断言"坏世界里这条断言确实 FAIL"),否则可能只是把恒真式换了个写法',
  ].join('\n')
}

// ── 激活门 / 需求确认门 ─────────────────────────────────────────────────────

export const GATE_LABELS = {
  file: '文件 docs/workflow/.active',
  remembered: '插件记忆(首用自动激活)',
  'state-doc': '项目里已有流程状态文档',
  off: '显式关闭(.active 写了 off)',
  none: '未激活',
}

export function isActiveGate(gate) {
  return gate !== 'none' && gate !== 'off'
}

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
    case 'lost':
      return `需求确认:**登记记录已丢失**(${modeNote})—— 状态文档的「需求确认」小节记着**曾经的登记**,`
        + `但插件侧没有对应记录,且文档里**没有可恢复的指纹标记**(该标记自本次修复起随登记写入);`
        + `${gated} 首次入场${v.mode === 'track' ? '**不会被拦**(档位 track:只记账不拦)' : '会被拦下'};`
        + `出路:① 主会话**重新登记**(workflow_state_save requirementApproval={by:"user"})—— 登记会写入可恢复标记,之后再丢可**自愈**`
        + ` / ② 用户在 ${ACTIVE_REL} 写一行 approval=skip(可接受 skip|off|none|bypass)`
        + ` / ③ 配置 requirementApproval=track|off`
        + ` / ④ 档案里给该角色写 awaitRequirement:false`
    default:
      return `需求确认:**未登记**(${modeNote})—— ${gated} 首次入场${v.mode === 'track' ? '**不会被拦**(档位 track:只记账不拦)' : '会被拦下'};`
        + `出路:四条任选 —— ① 主会话登记(workflow_state_save requirementApproval={by:"user"})`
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
      rows.push(`- ⚠️ 已登记但 ${String(v.docPath || DEFAULT_REQUIREMENT_REL)} 读不到:无从核对版本,按未确认处理`)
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

export function resolveAutoActivatePresets(value) {
  if (value === undefined || value === null) return ['dsh-dev-workflow']
  if (value === false || value === '') return []
  const list = Array.isArray(value) ? value : [value]
  const out = []
  for (const item of list) {
    const id = String(item).trim()
    if (id !== '') out.push(id)
  }
  return out
}

export function resolveSessionPreset(projectionValue, headerValue) {
  const live = typeof projectionValue === 'string' ? projectionValue.trim() : ''
  if (live !== '') return live
  return typeof headerValue === 'string' ? headerValue.trim() : ''
}

export function formatPresetAutoStats(stats) {
  const s = stats && typeof stats === 'object' ? stats : {}
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
  const pair = (m, keys) => keys.map((k) => `${k}=${num(m && m[k])}`).join(' ')
  const nonZero = (m, keys) => keys.filter((k) => num(m && m[k]) > 0).map((k) => `${k}=${num(m && m[k])}`).join(' ')
  const buckets = (defs, extra) => defs
    .map(([key, label]) => {
      const n = num(s[key])
      const tail = key === 'activated' && n > 0 && extra !== '' ? `(${extra})` : ''
      return `${label} ${n}${tail}`
    })
    .join(' / ')
  const activatedVia = nonZero(s.activatedVia, PRESET_AUTO_VIAS)
  const last = typeof s.last === 'string' && s.last.trim() !== '' ? s.last.trim() : '(还没判过)'
  return `预设自动激活(本进程):到达 ${pair(s.reached, PRESET_AUTO_VIAS)}`
    + ` | 判定 ${num(s.judged)} 次(${nonZero(s.judgedVia, PRESET_AUTO_VIAS) || '(无)'})`
    + ` | 结局:${buckets(PRESET_AUTO_OUTCOMES, activatedVia)}`
    + ` | 没判成:${buckets(PRESET_AUTO_UNJUDGED, '')}`
    + ` | 最近:${last}`
}

// ── 默认模板(引用 defaultHeader,需在它之后) ─────────────────────────────────

/**
 * 激活门的判定表(从"文件独裁"改成三选一,且可显式关闭)。
 * 优先级:`.active` 写 off(显式关闭)> `.active` 存在(显式开启)> 插件记忆(首用自动激活)
 * > 项目里已有流程状态文档(跨机器/跨克隆自愈)。纯函数,便于单测。
 */
export function gateDecision(input) {
  const i = input || {}
  if (i.fileExists) {
    // 独立的 off/inactive/false/0 行 = 显式关闭;其余内容(如 "active")一律视为开启
    if (/^\s*(off|inactive|false|0|disabled?)\s*$/im.test(String(i.fileText || ''))) return 'off'
    return 'file'
  }
  if (i.remembered) return 'remembered'
  if (i.stateDocExists) return 'state-doc'
  return 'none'
}

/**
 * 这份 GraphQL 文本里有没有 Query 入口?
 *
 * 两种合法写法都要认(`lintGraphql` 的 fix 文案同时给出这两条出路):
 *   · `type Query { … }`
 *   · `schema { query: RootQuery }`
 *
 * ⚠️ 与 `hasGraphqlAnyRoot` 的分工:本函数判**单个文件**;`hasGraphqlAnyRoot` 判
 * **整批 GQL 文件**,用于多文件 schema 场景 —— 拆成 `schema.graphql` + `user.graphql`
 * 时,单个文件里没有 `type Query` 是**正常**的,只有整批都没有才该报 `graphql-query`。
 */
export function hasGraphqlQueryRoot(t) {
  const s = String(t === undefined || t === null ? '' : t)
  if (/^\s*type\s+Query\b/m.test(s)) return true
  if (/^\s*schema\s*\{[\s\S]*?\bquery\s*:/m.test(s)) return true
  return false
}

/**
 * 这一批 GQL 文本里,有没有**任何一处**提供 Query 入口?
 * 判据比单文件宽一档:`extend type Query` 也算(多文件 schema 里入口常被 extend 补齐)。
 */
export function hasGraphqlAnyRoot(t) {
  const s = String(t === undefined || t === null ? '' : t)
  if (hasGraphqlQueryRoot(s)) return true
  if (/^\s*extend\s+type\s+Query\b/m.test(s)) return true
  return false
}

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
