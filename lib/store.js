/**
 * dsh-dev-workflow — **私有状态层**(插件私有地盘,不是工作区)。
 *
 * 落点:`${DSH_HOME:-~/.dsh}/dsh-dev-workflow/state.json`。手册 §2.2 / §6.6 / §6.5 的口径:
 *
 *   · **读不出来 ≠ 空状态**。读失败(权限/锁/IO)时本进程**锁存不落盘**,绝不覆盖 ——
 *     一次瞬时故障把整份状态写空,比"这次没读到"贵得多。健康度如实进 status。
 *   · **内容损坏**才另当别论:先隔离成 `state.json.bad-<时间戳>` 再以空状态继续,
 *     原始字节留在盘上供事后取证。
 *   · **原子写**:临时文件 + rename;写失败清掉半截临时文件。
 *   · **进程锁**:`state.json.lock` 带 pid 与时间;陈旧锁(mtime 超时)自动接管。
 *   · **未知顶层键原样保留**:旧版本进程读到新版本写的文件,不能把不认识的键抹掉。
 *   · **清扫**:空槽 7 天、死槽(目录已删)30 天、崩溃残留的 `.tmp`、
 *     以及 deactivate 抑制记录(与死槽同 TTL)。
 *   · **台账全文边车**:`ledger/*.jsonl`,单文件 2 MB 转一代 `.1`(只留两代)。
 *
 * 这里只有状态,**没有任何 Cordis 依赖** —— 它不知道 ctx 是什么。所有服务交互
 * (读工作区文件、看 agent cwd)由调用方备好再传进来。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import {
  STATE_VERSION,
  SWEEP_EMPTY_TTL_MS,
  DEAD_SLOT_TTL_MS,
  DEAD_SWEEP_KEEP,
  STORE_WARN_BYTES,
  ARBITRATION_MAX,
  ARBITRATION_MSG_MAX,
  LEDGER_MAX,
  LEDGER_SUMMARY_MAX,
  LEDGER_FULL_MAX,
  LEDGER_FULL_DIR,
} from './constants.js'
import { makeTS, sliceByBytes, hashText, classifyRootError } from './utils.js'

const LOCK_WAIT_MS = 3000
const LOCK_STALE_MS = 30000

/** 空槽判定:一个项目槽没有任何"内容"时才够格被 TTL 回收。 */
export function isEmptySlot(slot) {
  if (!slot || typeof slot !== 'object') return true
  const roles = slot.roleAgents && typeof slot.roleAgents === 'object' ? Object.keys(slot.roleAgents) : []
  const ledger = Array.isArray(slot.ledger) ? slot.ledger : []
  const arb = Array.isArray(slot.arbitration) ? slot.arbitration : []
  if (roles.length > 0 || ledger.length > 0 || arb.length > 0) return false
  // 需求批准记录也算"这个槽不空" —— 只剩一条批准记录的项目槽不该被 TTL 回收,
  // 那正是"登记记录丢失"的观测形态(手册 §6.2 P-16)。
  if (slot.requirement && typeof slot.requirement === 'object' && Object.keys(slot.requirement).length > 0) return false
  if (Array.isArray(slot.requirementHistory) && slot.requirementHistory.length > 0) return false
  if (slot.contractLint && typeof slot.contractLint === 'object' && Object.keys(slot.contractLint).length > 0) return false
  const profile = slot.profile === undefined || slot.profile === null ? '' : String(slot.profile)
  if (profile !== '') return false
  return true
}

/** 新建一个空槽。 */
export function newSlot() {
  return {
    project: '',
    profile: '',
    stateName: '',
    roleAgents: {},
    /**
     * **本项目角色 → Team 成员名**的映射(手册 §6.3「地址表」)。
     * Team 成员名在一个会话内全局唯一,所以同一个会话里第二个及以后的项目会拿不到裸角色名
     * (`pm-3f2a1bce`)。投递**只认这份映射** —— 插件宁可报"本项目还没派 @X",
     * 也不回落到裸名把正文送进**另一个项目**的同名角色。
     */
    teamNames: {},
    ledger: [],
    ledgerSeq: 0,
    arbitration: [],
    arbitrationDropped: 0,
    requirement: null,
    requirementHistory: [],
    contractLint: null,
    stats: {
      relayCalls: 0, spawns: 0, deliveries: 0, deliveryFailures: 0, duplicates: 0,
      busyMerged: 0, staleRebinds: 0, limitTrips: 0, deadlocks: 0, lastError: '',
    },
    createdAt: '',
    lastSeenAt: '',
    lastRootOkAt: '',
  }
}

function emptyState() {
  return {
    version: STATE_VERSION,
    boot: '',
    updatedAt: '',
    projects: {},
    activeProfiles: {},
    /** 开工记忆:首用自动激活落在这里。 */
    activeProjects: {},
    /** deactivate 写下的"别再自动开"抑制(跨重启保留)。 */
    presetSuppressed: {},
    dedupe: {},
    lifetime: { stateSaves: 0, relayCalls: 0, spawns: 0, toolCalls: 0, deliveries: 0, deliveryFailures: 0 },
    deadSweep: [],
    /** 本进程不认识的顶层键,读盘收下、落盘写回。 */
    extras: {},
  }
}

const KNOWN_TOP_KEYS = Object.keys(emptyState())

/**
 * 建一个状态存储实例。
 *
 * @param {object} opts
 * @param {string} opts.dir - 插件私有目录(绝对路径)。空串 = 纯内存模式。
 * @param {string} [opts.bootId] - 本次进程启动标识,写进 `store.boot`(重启对账靠它)。
 * @param {(e: Error) => void} [opts.onWarn] - 非致命警告出口。
 */
export function createStore(opts) {
  const o = opts || {}
  const dir = String(o.dir || '')
  const onWarn = typeof o.onWarn === 'function' ? o.onWarn : () => {}
  const enabled = dir !== ''

  const statePath = () => path.join(dir, 'state.json')
  const lockPath = () => path.join(dir, 'state.json.lock')
  const ledgerDir = () => path.join(dir, LEDGER_FULL_DIR)

  let state = emptyState()
  const health = {
    ok: enabled ? null : false,
    blocked: false,
    error: enabled ? '' : 'stateStore=memory(纯内存,不落盘)',
    readError: '',
    quarantined: '',
    lastWriteAt: '',
    lastWriteBytes: 0,
    lastWriteMtimeMs: 0,
    sweptEmpty: 0,
    sweptDead: 0,
    sweptTmp: 0,
    sweptSuppressed: 0,
  }

  function ensureDir() {
    if (!enabled) return false
    try { fs.mkdirSync(dir, { recursive: true }); return true } catch (e) { onWarn(e); return false }
  }

  // ── 锁 ────────────────────────────────────────────────────────────────────
  function acquireLock() {
    if (!enabled) return null
    const deadline = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        const fd = fs.openSync(lockPath(), 'wx')
        try { fs.writeSync(fd, `${process.pid} ${makeTS()}\n`) } catch { /* 内容只是给人看的 */ }
        return { fd }
      } catch (e) {
        if (!e || e.code !== 'EEXIST') { onWarn(e); return null }
        try {
          const st = fs.statSync(lockPath())
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lockPath()); continue }
        } catch { continue }
        if (Date.now() > deadline) return null
        const until = Date.now() + 8
        while (Date.now() < until) { /* 短忙等(窗口是毫秒级) */ }
      }
    }
  }

  function releaseLock(lock) {
    if (!lock || !enabled) return
    try { fs.closeSync(lock.fd) } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath()) } catch { /* ignore */ }
  }

  // ── 读 ────────────────────────────────────────────────────────────────────
  /** 读盘。**读失败 → 锁存**;内容损坏 → 隔离后空状态继续。 */
  function load() {
    if (!enabled) return { ok: false, blocked: false, why: 'memory' }
    if (!ensureDir()) {
      health.ok = false
      health.error = `插件私有目录建不出来:${dir}`
      return { ok: false, blocked: false, why: 'mkdir' }
    }
    let text
    try {
      text = fs.readFileSync(statePath(), 'utf8').replace(/^\uFEFF/, '')
    } catch (e) {
      if (e && e.code === 'ENOENT') { health.ok = true; return { ok: true, why: 'fresh' } }
      // 读不出来**绝不当作空状态**:本进程锁存,一次都不落盘。
      health.ok = false
      health.blocked = true
      health.readError = `${(e && e.code) || 'ERR'}:${(e && e.message) || e}`
      health.error = `读取状态失败,本进程**不落盘**以保护原文件(${health.readError})`
      return { ok: false, blocked: true, why: 'read' }
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      // 内容坏了:隔离留证,再以空状态继续(与"读不出来"是两回事)。
      let quarantine = ''
      try {
        quarantine = `${statePath()}.bad-${Date.now()}`
        fs.renameSync(statePath(), quarantine)
      } catch (e2) { onWarn(e2) }
      health.quarantined = quarantine
      health.error = `state.json 内容损坏已隔离${quarantine ? `(→ ${path.basename(quarantine)})` : ''},本次以空状态继续`
      state = emptyState()
      health.ok = true
      return { ok: true, why: 'quarantined' }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      health.error = 'state.json 顶层不是对象,已按空状态继续'
      state = emptyState()
      health.ok = true
      return { ok: true, why: 'shape' }
    }
    const fresh = emptyState()
    const extras = {}
    for (const k of Object.keys(parsed)) {
      if (KNOWN_TOP_KEYS.indexOf(k) === -1) extras[k] = parsed[k]
    }
    state = Object.assign(fresh, parsed, { extras })
    state.projects = state.projects && typeof state.projects === 'object' ? state.projects : {}
    state.activeProfiles = state.activeProfiles && typeof state.activeProfiles === 'object' ? state.activeProfiles : {}
    state.activeProjects = state.activeProjects && typeof state.activeProjects === 'object' ? state.activeProjects : {}
    state.presetSuppressed = state.presetSuppressed && typeof state.presetSuppressed === 'object' ? state.presetSuppressed : {}
    state.dedupe = state.dedupe && typeof state.dedupe === 'object' ? state.dedupe : {}
    state.lifetime = Object.assign(fresh.lifetime, state.lifetime || {})
    state.deadSweep = Array.isArray(state.deadSweep) ? state.deadSweep : []
    health.ok = true
    return { ok: true, why: 'read' }
  }

  // ── 写 ────────────────────────────────────────────────────────────────────
  /** 原子落盘。锁存状态下一律返回 false。 */
  function save() {
    if (!enabled) return false
    if (health.blocked) return false
    const lock = acquireLock()
    let tmp = ''
    try {
      if (!ensureDir()) return false
      state.updatedAt = makeTS()
      const payload = {}
      for (const key of Object.keys(state)) if (key !== 'extras') payload[key] = state[key]
      if (state.extras) for (const key of Object.keys(state.extras)) {
        if (!(key in payload)) payload[key] = state.extras[key]
      }
      const serialized = JSON.stringify(payload, null, 1)
      tmp = `${statePath()}.${process.pid}.tmp`
      fs.writeFileSync(tmp, serialized, 'utf8')
      fs.renameSync(tmp, statePath())
      state.lifetime.stateSaves = (state.lifetime.stateSaves || 0) + 1
      health.lastWriteBytes = Buffer.byteLength(serialized, 'utf8')
      try { health.lastWriteMtimeMs = fs.statSync(statePath()).mtimeMs } catch { health.lastWriteMtimeMs = 0 }
      health.lastWriteAt = state.updatedAt
      if (health.ok === null) health.ok = true
      return true
    } catch (e) {
      health.ok = false
      health.error = `写入状态失败:${String((e && e.message) || e)}`
      if (tmp) { try { fs.unlinkSync(tmp) } catch { /* 清不掉就算了,不影响主流程 */ } }
      return false
    } finally {
      releaseLock(lock)
    }
  }

  // ── 槽 ────────────────────────────────────────────────────────────────────
  function slotOf(root, profile) {
    const key = String(root || '')
    if (key === '') return null
    if (!state.projects[key]) {
      state.projects[key] = newSlot()
      state.projects[key].createdAt = makeTS()
      state.projects[key].project = key
    }
    const slot = state.projects[key]
    if (profile) slot.profile = String(profile)
    slot.lastSeenAt = makeTS()
    return slot
  }

  /** 目录没了 ≠ 读不到:只有 ENOENT/ENOTDIR 算"确实已删"(见 classifyRootError)。 */
  function markRootProbe(root, code) {
    const slot = state.projects[String(root || '')]
    if (!slot) return 'unknown'
    const verdict = classifyRootError(code)
    if (verdict === 'gone') return 'gone'
    return 'io'
  }

  // ── 清扫 ──────────────────────────────────────────────────────────────────
  /** 死槽回收:项目目录确实已删、且超 TTL。返回 { done, dropped }。 */
  function sweepDeadSlots(isDirGone) {
    const done = []
    let dropped = 0
    const now = Date.now()
    for (const key of Object.keys(state.projects)) {
      const slot = state.projects[key]
      let gone = false
      try { gone = isDirGone(key) === true } catch { gone = false }
      if (!gone) { slot.lastRootOkAt = makeTS(); continue }
      const stamp = Date.parse(String(slot.lastSeenAt || slot.createdAt || '').replace(' ', 'T')) || 0
      if (stamp > 0 && now - stamp < DEAD_SLOT_TTL_MS) continue
      state.deadSweep.unshift({
        root: key,
        at: makeTS(),
        ledgerRows: Array.isArray(slot.ledger) ? slot.ledger.length : 0,
        arbitration: Array.isArray(slot.arbitration) ? slot.arbitration.length : 0,
        roles: Object.keys(slot.roleAgents || {}).length,
      })
      delete state.projects[key]
      dropped += 1
      done.push(key)
    }
    if (state.deadSweep.length > DEAD_SWEEP_KEEP) state.deadSweep = state.deadSweep.slice(0, DEAD_SWEEP_KEEP)
    return { done, dropped }
  }

  /** 空槽 TTL 回收(只有完全空的槽够格)。 */
  function sweepEmptySlots() {
    const reclaimed = []
    const now = Date.now()
    for (const key of Object.keys(state.projects)) {
      const slot = state.projects[key]
      if (!isEmptySlot(slot)) continue
      const stamp = Date.parse(String(slot.lastSeenAt || slot.createdAt || '').replace(' ', 'T')) || 0
      if (stamp > 0 && now - stamp < SWEEP_EMPTY_TTL_MS) continue
      delete state.projects[key]
      reclaimed.push(key)
    }
    return reclaimed
  }

  /** 崩溃残留:`state.json.<pid>.tmp`。只认形状,且跳过新文件(可能正被别的进程写)。 */
  function sweepStaleTmpFiles() {
    if (!enabled) return []
    const base = path.basename(statePath())
    const out = []
    let entries = []
    try { entries = fs.readdirSync(dir) } catch { return out }
    for (const name of entries) {
      if (!name.startsWith(`${base}.`) || !name.endsWith('.tmp')) continue
      const full = path.join(dir, name)
      try {
        const st = fs.statSync(full)
        if (Date.now() - st.mtimeMs < 10 * 60 * 1000) continue
        fs.unlinkSync(full)
        out.push(name)
      } catch { /* 删不掉就算了 */ }
    }
    return out
  }

  /** deactivate 抑制记录的回收(与死槽同 TTL)。 */
  function prunePresetSuppressed(isDirGone) {
    const out = []
    const now = Date.now()
    for (const key of Object.keys(state.presetSuppressed)) {
      const rec = state.presetSuppressed[key] || {}
      let gone = false
      try { gone = isDirGone(key) === true } catch { gone = false }
      if (!gone) continue
      const stamp = Date.parse(String(rec.at || '').replace(' ', 'T')) || 0
      if (stamp > 0 && now - stamp < DEAD_SLOT_TTL_MS) continue
      delete state.presetSuppressed[key]
      out.push(key)
    }
    return out
  }

  // ── 台账 ──────────────────────────────────────────────────────────────────
  /**
   * 台账入库:摘要截到 `LEDGER_SUMMARY_MAX`,**全文**转存边车。
   * 手册 §6.6:实测活宿主 23 行台账占 state.json 的 83.9%,所以正文一律不进 state.json。
   */
  function pushLedger(slot, row) {
    if (!slot) return null
    const full = String(row.summary === undefined || row.summary === null ? '' : row.summary)
    const entry = {
      ts: String(row.ts || makeTS()),
      from: String(row.from || ''),
      to: String(row.to || ''),
      status: String(row.status || ''),
      note: String(row.note || ''),
      summary: full.length > LEDGER_SUMMARY_MAX ? full.slice(0, LEDGER_SUMMARY_MAX) : full,
      seq: (slot.ledgerSeq || 0) + 1,
    }
    slot.ledgerSeq = entry.seq
    if (full.length > LEDGER_SUMMARY_MAX) {
      entry.summaryTruncated = true
      entry.summaryFullBytes = Buffer.byteLength(full, 'utf8')
      appendLedgerFull(slot, entry, full)
    }
    slot.ledger.push(entry)
    if (slot.ledger.length > LEDGER_MAX) slot.ledger = slot.ledger.slice(-LEDGER_MAX)
    return entry
  }

  /** 台账全文边车。写不进去也不能影响主流程 —— 记录本身已经在 state.json 里了。 */
  function appendLedgerFull(slot, entry, full) {
    if (!enabled) return false
    try {
      if (!ensureDir()) return false
      try { fs.mkdirSync(ledgerDir(), { recursive: true }) } catch { /* ignore */ }
      const name = `${hashText(String(slot.project || 'project')).slice(0, 8)}.jsonl`
      const file = path.join(ledgerDir(), name)
      let size = 0
      try { size = fs.statSync(file).size } catch { size = 0 }
      if (size > LEDGER_FULL_MAX) {
        try { fs.renameSync(file, `${file}.1`) } catch { /* ignore */ }
      }
      fs.appendFileSync(file, `${JSON.stringify({ seq: entry.seq, ts: entry.ts, from: entry.from, to: entry.to, text: full })}\n`, 'utf8')
      return true
    } catch (e) { onWarn(e); return false }
  }

  // ── 仲裁队列 ──────────────────────────────────────────────────────────────
  /** 入队。正文按**字节**截(不劈多字节),队列满则淘汰最早的并留痕。 */
  function pushArbitration(slot, event) {
    if (!slot) return null
    const msg = sliceByBytes(String(event.msg === undefined || event.msg === null ? '' : event.msg), ARBITRATION_MSG_MAX)
    const rec = {
      ts: String(event.ts || makeTS()),
      from: String(event.from || ''),
      to: String(event.to || ''),
      reason: String(event.reason || ''),
      project: String(event.project || ''),
      msg,
      bytes: Buffer.byteLength(msg, 'utf8'),
      dropped: false,
    }
    slot.arbitration.push(rec)
    while (slot.arbitration.length > ARBITRATION_MAX) {
      const gone = slot.arbitration.shift()
      slot.arbitrationDropped = (slot.arbitrationDropped || 0) + 1
      pushLedger(slot, {
        ts: makeTS(), from: gone.from, to: gone.to, status: '⚠️ 仲裁溢出-已淘汰',
        note: `队列上限 ${ARBITRATION_MAX},淘汰最早一条(${gone.reason})`, summary: gone.msg,
      })
    }
    return rec
  }

  function drainArbitration(slot) {
    if (!slot) return []
    const out = slot.arbitration.slice()
    slot.arbitration = []
    return out
  }

  // ── 去重 ──────────────────────────────────────────────────────────────────
  function dedupeHit(key, nowMs, windowMs) {
    const at = state.dedupe[key]
    if (typeof at === 'number' && nowMs - at < windowMs) return true
    state.dedupe[key] = nowMs
    // 顺手清掉过期的,免得这张表长成内存/文件泄漏
    for (const k of Object.keys(state.dedupe)) {
      if (nowMs - Number(state.dedupe[k] || 0) > windowMs * 4) delete state.dedupe[k]
    }
    return false
  }

  return {
    get state() { return state },
    get health() { return health },
    enabled,
    dir,
    statePath,
    ledgerDir,
    load,
    save,
    ensureDir,
    slotOf,
    markRootProbe,
    sweepDeadSlots,
    sweepEmptySlots,
    sweepStaleTmpFiles,
    prunePresetSuppressed,
    pushLedger,
    appendLedgerFull,
    pushArbitration,
    drainArbitration,
    dedupeHit,
    isEmptySlot,
    newSlot,
    warnBytes: STORE_WARN_BYTES,
  }
}

/** 插件私有目录:`${DSH_HOME:-~/.dsh}/dsh-dev-workflow`。 */
export function storeDirFor(env, home) {
  const fromEnv = env && env.DSH_HOME ? String(env.DSH_HOME).trim() : ''
  if (fromEnv !== '') return path.join(fromEnv, 'dsh-dev-workflow')
  return path.join(String(home || os.homedir()), '.dsh', 'dsh-dev-workflow')
}
