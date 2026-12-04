/**
 * dsh-dev-workflow — **私有状态层**(插件私有地盘,不是工作区)。
 *
 * 落点:`${DSH_HOME:-~/.dsh}/dsh-dev-workflow/state.json`。手册 §2.2 / §6.6 / §6.5 的口径:
 *
 *   · **读不出来 ≠ 空状态**。读失败(权限/IO)时本进程**锁存不落盘**,绝不覆盖 ——
 *     一次瞬时故障把整份状态写空,比"这次没读到"贵得多。健康度如实进 status。
 *   · **内容损坏**才另当别论:先隔离成 `state.json.bad-<时间戳>` 再以空状态继续,
 *     原始字节留在盘上供事后取证。**隔离本身失败时同样锁存不落盘**(保护原文件)。
 *   · **原子写**:临时文件 + rename;写失败清掉半截临时文件。
 *   · **进程锁**:`state.json.lock` 带 pid / 时间 / 随机 token;陈旧锁(mtime 超时)可接管,
 *     但**拿不到锁就不写盘**(返回 false + health.error),绝不在无锁状态覆盖别人的状态。
 *   · **跨实例合并**:写盘前在锁内**重读磁盘并做确定性合并**再 rename —— 单实例语义不变,
 *     两个宿主进程/preset 重挂载产生的两个实例不会互相整份覆盖(见 `mergeState`)。
 *   · **未知顶层键原样保留**:旧版本进程读到新版本写的文件,不能把不认识的键抹掉。
 *   · **清扫**:空槽 7 天、死槽(目录已删)30 天、崩溃残留的 `.tmp`、deactivate 抑制记录、
 *     开工记忆(activeProjects/activeProfiles);被回收的槽**先写归档**(`archive/dead-slots.jsonl`)
 *     再删,避免运行记录静默丢失。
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
  STATE_ROOT_SCHEMA,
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
import { canonicalRoot, makeTS, sliceByBytes, hashText } from './utils.js'
// WP-24:引擎状态的**唯一形状**在 engine.js(纯逻辑);store 只负责缺省/归一/合并保真。
// 依赖方向:engine.js → text.js/state/doc.js,不回引 store.js,因此不成环。
import { defaultAutoFlow, defaultEngine, normalizeAutoFlow, normalizeEngine } from './engine.js'
// 需求轮次(0.3.2):形状/归一/合并在 requirement-cycle.js;store 只透传 + 三向合并保真。
// 依赖方向:requirement-cycle.js → text.js,不回引 store.js,因此不成环。
import {
  defaultRequirementCycle,
  normalizeRequirementCycle,
  mergeRequirementCycle,
} from './requirement-cycle.js'

/** 锁的总等待预算(毫秒)。超过就放弃本次写 —— 绝不用 3 秒忙等卡住宿主事件循环。 */
const LOCK_WAIT_MS = 160
/** 每轮重试的休眠片(Atomics.wait,不烧 CPU)。 */
const LOCK_RETRY_MS = 20
/** 超过这个年龄的锁视为陈旧,可接管。 */
const LOCK_STALE_MS = 30000
/** 台账「备注」列入库上限(按 code point;正文一律不进 state.json)。 */
const LEDGER_NOTE_MAX = 160
/**
 * **D-10 显式 ack**:单个项目槽最多保留的待确认记录数。
 * 超出按 `sentAt` 最旧淘汰,淘汰数累计进 `pendingAcksDropped`(与台账/仲裁的
 * 「上限 + 痕迹」同一口径,不静默丢)。`relay` 写入口用同一个数字。
 */
const PENDING_ACKS_MAX = 200
/** 显式 ack 记录的合法状态(与 relay `action=ack` 的状态机一致)。 */
const ACK_STATES = ['sent', 'acked', 'done', 'delivery_failed']
/** 状态归档目录名(插件私有,不落工作区)。 */
const ARCHIVE_DIR = 'archive'
const ARCHIVE_FILE = 'dead-slots.jsonl'
/**
 * state.json 的**根 key 归一 schema 版本**(WP-09)。
 *
 * 注意:它与 `STATE_VERSION`(状态文件形状版本)是两条轴 —— `STATE_VERSION` 管
 * 顶层/槽字段形状,本常量只管"键的口径"。真正的值在 `constants.js`(`STATE_ROOT_SCHEMA`)。
 */
export const ROOT_STATE_SCHEMA = STATE_ROOT_SCHEMA
/** `state.migrations` 保留条数上限(最新在前)。 */
const MIGRATION_KEEP = 200

/** 同步休眠:Atomics.wait 不烧 CPU;拿不到 SharedArrayBuffer 时退化为极短自旋。 */
const sleepCell = (() => {
  try { return new Int32Array(new SharedArrayBuffer(4)) } catch { return null }
})()
function sleepSync(ms) {
  if (ms <= 0) return
  if (sleepCell) { try { Atomics.wait(sleepCell, 0, 0, ms); return } catch { /* 退化自旋 */ } }
  const until = Date.now() + ms
  while (Date.now() < until) { /* 极短自旋(仅兜底) */ }
}

/**
 * B-27:Windows 上 `renameSync` 会被杀软/索引器/云盘同步短暂占用,返回 `EPERM`/`EBUSY`。
 * 旧实现一次失败就整个写盘失败(状态没落盘、锁也可能放不掉)。这里抽成**可注入**的
 * 纯重试器:默认重试 3 次,指数退避 10/20/40ms;其它错误(ENOENT/EACCES…)立即返回失败,
 * 保持原有语义。返回对象而不是抛错,调用方按 `ok` 决定"重试后仍失败"的行为。
 *
 * @param {{renameSync:Function}} fsImpl - `node:fs` 或测试替身。
 * @param {string} from - 源路径。
 * @param {string} to - 目标路径。
 * @param {{retries?:number, baseDelayMs?:number, sleep?:Function}} [options] - 测试可注入参数。
 * @returns {{ok:true, attempts:number, value:any}|{ok:false, attempts:number, error:Error, code:string}}
 */
export function renameWithRetrySync(fsImpl, from, to, options) {
  const opts = options || {}
  const retries = Number.isInteger(opts.retries) && opts.retries >= 0 ? opts.retries : 3
  const rawDelay = Number(opts.baseDelayMs)
  const baseDelayMs = Number.isFinite(rawDelay) ? Math.max(0, rawDelay) : 10
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : sleepSync
  let attempts = 0
  for (;;) {
    attempts += 1
    try {
      return { ok: true, attempts, value: fsImpl.renameSync(from, to) }
    } catch (e) {
      const code = String((e && e.code) || '')
      if (!isRetryableRenameError(e) || attempts > retries) return { ok: false, attempts, error: e, code }
      sleep(baseDelayMs * Math.pow(2, attempts - 1))
    }
  }
}

/** Windows 瞬时占用类错误:可重试。 */
export function isRetryableRenameError(err) {
  const code = String((err && err.code) || '')
  return code === 'EPERM' || code === 'EBUSY'
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

/** `makeTS()` 的格式可字典序比较;解析成毫秒用于"谁更新"的判定。 */
function parseTs(v) {
  const s = String(v === undefined || v === null ? '' : v)
  const n = Date.parse(s.replace(' ', 'T'))
  return Number.isFinite(n) ? n : 0
}

function maxNum(a, b) { return Math.max(Number(a) || 0, Number(b) || 0) }
function maxStr(a, b) { const x = String(a || ''); const y = String(b || ''); return x >= y ? x : y }
function minStr(a, b) {
  const x = String(a || ''); const y = String(b || '')
  if (x === '') return y
  if (y === '') return x
  return x <= y ? x : y
}
function cloneJson(v) {
  try { return JSON.parse(JSON.stringify(v)) } catch { return v }
}

// ── 三向合并的基础件(F-01) ─────────────────────────────────────────────────
// 三向合并的 key 口径:`base` = 上次 load/save 之后**磁盘上的快照**。
// 删除也是一种差分(键在 base 里有、local 里没有 = 本地删除),所以它能表达
// deactivate / release / arbitrate drain / dedupeClear / 解绑 / 死槽回收。

/** 键不存在的哨兵(必须与"值是 null/undefined"区分:删除 ≠ 置空)。 */
const MISSING = Symbol('missing')

function isMissing(v) { return v === MISSING }

/** 值相等(JSON 语义;MISSING 只与 MISSING 相等)。 */
function valEq(a, b) {
  if (a === MISSING || b === MISSING) return a === b
  return JSON.stringify(a) === JSON.stringify(b)
}

function getKey(obj, key) {
  return isPlainObject(obj) && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : MISSING
}

function putMaybe(obj, key, value) {
  if (value === MISSING) delete obj[key]
  else obj[key] = value
}

function cloneMaybe(value) { return value === MISSING ? MISSING : cloneJson(value) }

/**
 * 一个 key 的三向判定。
 * - 本地没动 → 跟随磁盘(磁盘删了也跟随);
 * - 磁盘没动 → 用本地(本地删了也跟随);
 * - 两侧都改且值相同 → 收敛;
 * - 两侧都改且值不同 → `onBothChanged` 能判定就用它,否则保留本地并记冲突。
 *
 * @returns {{value:any, source:string, conflict:boolean}}
 */
function resolve3(base, local, disk, key, onBothChanged) {
  const bv = getKey(base, key)
  const lv = getKey(local, key)
  const dv = getKey(disk, key)
  if (valEq(lv, bv)) return { value: dv, source: 'disk', conflict: false }
  if (valEq(dv, bv)) return { value: lv, source: 'local', conflict: false }
  if (valEq(lv, dv)) return { value: lv, source: 'both', conflict: false }
  if (typeof onBothChanged === 'function') {
    const r = onBothChanged({ key, base: bv, local: lv, disk: dv })
    if (r !== undefined) return { value: r.value, source: 'resolved', conflict: r.conflict === true }
  }
  return { value: lv, source: 'local', conflict: true }
}

/** 按 key 三向合并一个 map(就地替换 target 的内容,保留 map 对象本身)。 */
function mergeKeyedMapInPlace(target, baseMap, diskMap, label, conflicts, onBothChanged) {
  if (!isPlainObject(target)) return target
  const base = isPlainObject(baseMap) ? baseMap : {}
  const disk = isPlainObject(diskMap) ? diskMap : {}
  const out = {}
  const keys = new Set([...Object.keys(target), ...Object.keys(base), ...Object.keys(disk)])
  for (const key of keys) {
    const r = resolve3(base, target, disk, key, onBothChanged ? ((info) => onBothChanged(key, info)) : undefined)
    if (r.conflict) conflicts.push(`${label} ${key} 两侧相对上次基线都改了且值不同(保留本地)`)
    if (r.value !== MISSING) out[key] = cloneMaybe(r.value)
  }
  for (const key of Object.keys(target)) delete target[key]
  for (const key of Object.keys(out)) target[key] = out[key]
  return target
}

/** 槽内单个字段三向合并(就地写回;MISSING = 删除该字段)。 */
function mergeSlotField(slot, baseSlot, diskSlot, key, conflicts, label, onBothChanged) {
  const r = resolve3(baseSlot, slot, diskSlot, key, onBothChanged)
  if (r.conflict) conflicts.push(`${label}.${key} 两侧相对上次基线都改了且值不同(保留本地)`)
  putMaybe(slot, key, cloneMaybe(r.value))
}

/** 追加型行集合的三向合并:本地删掉、对端也没再加回来的行保持删除。 */
function threeWayRows(baseRows, localRows, diskRows, keyOf) {
  const b = (Array.isArray(baseRows) ? baseRows : []).filter(isPlainObject)
  const l = (Array.isArray(localRows) ? localRows : []).filter(isPlainObject)
  const d = (Array.isArray(diskRows) ? diskRows : []).filter(isPlainObject)
  const keysOf = (rows) => new Set(rows.map(keyOf))
  const sameSet = (x, y) => x.size === y.size && [...x].every((k) => y.has(k))
  const bKeys = keysOf(b)
  const lKeys = keysOf(l)
  const dKeys = keysOf(d)
  if (sameSet(lKeys, bKeys)) return d.map((row) => cloneJson(row))
  if (sameSet(dKeys, bKeys) || sameSet(lKeys, dKeys)) return l.map((row) => cloneJson(row))
  const out = []
  const seen = new Set()
  const push = (row) => { const key = keyOf(row); if (seen.has(key)) return; seen.add(key); out.push(cloneJson(row)) }
  for (const row of l) push(row)
  for (const row of d) { const key = keyOf(row); if (!bKeys.has(key)) push(row) }
  return out
}

/** 时间戳队列并集(排序去重)。 */
function unionTs(a, b) {
  const out = []
  for (const v of [].concat(a, b)) {
    const n = Number(v)
    if (Number.isFinite(n) && out.indexOf(n) === -1) out.push(n)
  }
  return out.sort((x, y) => x - y)
}

/** 仲裁队列行的身份(与旧 mergeSlot 的去重口径一致)。 */
const arbKeyOf = (row) => `${row.ts}|${row.from}|${row.to}|${row.reason}|${row.bytes}|${String(row.msg || '').slice(0, 64)}`

/** 空槽判定:一个项目槽没有任何"内容"时才够格被 TTL 回收。 */
export function isEmptySlot(slot) {
  if (!isPlainObject(slot)) return true
  const roles = isPlainObject(slot.roleAgents) ? Object.keys(slot.roleAgents) : []
  const names = isPlainObject(slot.subagentNames) ? Object.keys(slot.subagentNames)
    : (isPlainObject(slot.teamNames) ? Object.keys(slot.teamNames) : [])
  const entered = isPlainObject(slot.enteredRoles) ? Object.keys(slot.enteredRoles) : []
  const ledger = Array.isArray(slot.ledger) ? slot.ledger : []
  const arb = Array.isArray(slot.arbitration) ? slot.arbitration : []
  if (roles.length > 0 || names.length > 0 || entered.length > 0) return false
  if (ledger.length > 0 || arb.length > 0) return false
  if ((Number(slot.ledgerDropped) || 0) > 0) return false
  // 需求批准记录也算"这个槽不空" —— 只剩一条批准记录的项目槽不该被 TTL 回收,
  // 那正是"登记记录丢失"的观测形态(手册 §6.2 P-16)。
  if (isPlainObject(slot.requirement) && Object.keys(slot.requirement).length > 0) return false
  if (Array.isArray(slot.requirementHistory) && slot.requirementHistory.length > 0) return false
  if (slot.requirementConflict) return false
  if (isPlainObject(slot.contractLint) && Object.keys(slot.contractLint).length > 0) return false
  if (isPlainObject(slot.apiLint) && Object.keys(slot.apiLint).length > 0) return false
  // 引擎跑过/被显式开过也算内容 —— 否则空槽 TTL 会把 opt-in / 暂停原因静默回收。
  if (engineHasContent(slot.engine)) return false
  // 0.4.0:自动续跑记录同样算内容(开启/急停/起跑过都不能被空槽 TTL 静默回收)。
  if (autoFlowHasContent(slot.autoFlow)) return false
  if (coordHasContent(slot.coord)) return false
  if (statsHasContent(slot.stats)) return false
  // 注意:profile / stateName / project / 时间戳**不算内容** —— 只读工具也会调 slotOf(),
  // 旧口径把它们算内容,导致"空槽 7 天回收"永远不触发(live state 里 38 天前的空槽仍在)。
  return true
}

function coordHasContent(coord) {
  if (!isPlainObject(coord)) return false
  const waiting = isPlainObject(coord.waiting) ? Object.keys(coord.waiting) : []
  if (waiting.length > 0) return true
  const relayTs = isPlainObject(coord.relayTs) ? coord.relayTs : {}
  for (const k of Object.keys(relayTs)) if (Array.isArray(relayTs[k]) && relayTs[k].length > 0) return true
  return false
}

function statsHasContent(stats) {
  if (!isPlainObject(stats)) return false
  for (const k of Object.keys(stats)) {
    if (k === 'lastError') { if (String(stats[k] || '') !== '') return true; continue }
    if ((Number(stats[k]) || 0) > 0) return true
  }
  return false
}

/** 引擎状态里是否有"值得保留"的内容(显式开过 / 跑过 / 暂停过)。 */
function engineHasContent(engine) {
  if (!isPlainObject(engine)) return false
  if (String(engine.state || 'off') !== 'off') return true
  for (const k of ['enabledAt', 'lastStepAt', 'lastAction', 'lastError', 'pausedReason']) {
    if (String(engine[k] || '') !== '') return true
  }
  for (const k of ['rounds', 'actions', 'spawns', 'failures']) {
    if ((Number(engine[k]) || 0) > 0) return true
  }
  return false
}

/** 0.4.0:自动续跑记录里是否有"值得保留"的内容(开启 / 急停 / 起跑过)。 */
function autoFlowHasContent(autoFlow) {
  if (!isPlainObject(autoFlow)) return false
  if (autoFlow.enabled === true || autoFlow.halted === true) return true
  for (const k of ['goal', 'goalDigest', 'startedAt', 'lastTickAt', 'lastError']) {
    if (String(autoFlow[k] || '') !== '') return true
  }
  return false
}

/** 新建一个空槽。 */
export function newSlot() {
  return {
    project: '',
    profile: '',
    stateName: '',
    roleAgents: {},
    /**
     * **本项目角色 → 子会话模型侧名字**的映射。
     * 名字在宿主里唯一;投递以绑定里的 agentId 为准,名字只用于原生 send_message/展示。
     * 0.2.2 起不再有 Team 成员名;旧 state 的 `teamNames` 在 normalizeSlot 里迁移到这里。
     */
    subagentNames: {},
    /** 入场时间(与 roleAgents 分开记:换绑不清入场史)。 */
    enteredRoles: {},
    /** 等待图/熔断窗口快照(RelayCoordinator.snapshot(),跨重启水合)。 */
    coord: null,
    ledger: [],
    ledgerSeq: 0,
    /** 台账滚动窗口累计淘汰行数(超过 LEDGER_MAX 时只留一条痕迹行)。 */
    ledgerDropped: 0,
    arbitration: [],
    arbitrationDropped: 0,
    /**
     * **D-10 显式 ack 台账**:`msgId → {from,to,expectsAck,state,sentAt,ackedAt,doneAt,delivery,summary}`。
     * 与台账同口径只存**摘要**(全文不进 state.json);上限 `PENDING_ACKS_MAX`,
     * 超出按 `sentAt` 最旧淘汰并累计 `pendingAcksDropped`。store 只负责形状归一/保真,
     * 权限与状态机在 `relay-tool.actionAck`。
     */
    pendingAcks: {},
    pendingAcksDropped: 0,
    requirement: null,
    /**
     * **需求轮次(0.3.2)**:`relay action=kickoff` 的 goal 指纹一变就开新轮,
     * 旧轮批准失效。形状/归一/合并在 `requirement-cycle.js`:
     * `{id, goalDigest, goalText, startedAt, approvedDigest, approvedAt, approvedBy}`。
     * 旧槽没有该字段 = 第 1 轮(静默兼容)。
     */
    requirementCycle: defaultRequirementCycle(),
    /** 合并时发现两条无法判定新旧的批准记录 → 双方都保留在这里(不静默丢)。 */
    requirementConflict: null,
    requirementHistory: [],
    contractLint: null,
    /** 最近一次 api_contract lint 的判定/指纹/覆盖面。 */
    apiLint: null,
    /**
     * **自动流程引擎状态**(WP-24 / D-20d):默认 `off`(项目级 opt-in 才启用)。
     * 形状/归一/状态机在 `engine.js`;store 只负责缺省、归一与跨实例合并保真
     * (按 `updatedAt` 新者胜出,单调计数取 max —— 避免两个实例把状态改回旧值)。
     */
    engine: defaultEngine(),
    /**
     * **0.4.0 / 阶段2 自动续跑状态**:`relay action=kickoff auto=true` 至少一个角色成功后
     * 置 `enabled=true` 并让引擎 running(不需要 `.active engine=on`)。
     * 形状/归一/生命周期在 `engine.js`;store 只负责缺省、归一与跨实例合并保真
     * (起跑时间新者胜出/同起跑 enabled 优先,见 `mergeSlotThreeWay`)。
     */
    autoFlow: defaultAutoFlow(),
    stats: {
      relayCalls: 0, spawns: 0, deliveries: 0, deliveryFailures: 0, duplicates: 0,
      busyMerged: 0, limitTrips: 0, deadlocks: 0, lastError: '',
      // relay-tool 会 bump 的扩展计数:此前漏登记 → normalizeSlot 重载时被丢弃(观测面缺陷)。
      deliveryFallbacks: 0, apiLints: 0, stateSaves: 0,
    },
    createdAt: '',
    lastSeenAt: '',
    /**
     * **空槽 TTL 的计时起点**(修复:此前用 `lastSeenAt`,而 `slotOf()` 每次读都刷新它,
     * 于是"空槽 7 天回收"永远不到点,38 天前的空槽一直留着)。
     * 口径:槽**创建**或**刚变空**时写入,槽里有内容时清空;`slotOf()` 不刷新它
     * (只读工具也会调 slotOf,刷新就等于永远不回收)。详见 `sweepEmptySlots`。
     */
    emptySince: '',
    lastRootOkAt: '',
    /**
     * **archive 收口**(F-16a):`relay action=archive` 写下的归档时间(空串 = 未归档)。
     * store 只负责透传/合并保真(两侧都归档取较晚),不解释语义。
     */
    archivedAt: '',
    /**
     * **0.3.1 单写者写租约**(D-26 / L1):最近一次被允许的 `write`/`edit` 写入者。
     * 形状 `{role, agentId, at, expiresAt}`(时间戳均为 `makeTS()` 字符串)或 `null`。
     * store 只负责形状归一/合并取 `expiresAt` 较晚者;过期判定在 `write-guard.js`
     * (自然过期 = 无租约),释放点在 workflow_state save / archive / deactivate / 切档。
     */
    writeLease: null,
    /**
     * **M1 落盘对账**:最近一次 `workflow_state_save` 回传的期望哈希。
     * `{relPath, sha256, bytes, at}`;status 用它对比磁盘文件,不一致时点名。
     * store 只负责透传/合并/跨重载保真(取 at 新者),不解释语义。
     */
    lastSaveDigest: null,
  }
}

/** 归档时保留的槽字段(压缩大字段,但保留可审计的关键事实)。 */
function compactSlotForArchive(slot) {
  const s = isPlainObject(slot) ? slot : {}
  return {
    profile: String(s.profile || ''),
    stateName: String(s.stateName || ''),
    roleAgents: s.roleAgents || {},
    subagentNames: s.subagentNames || s.teamNames || {},
    ledgerRows: Array.isArray(s.ledger) ? s.ledger.length : 0,
    ledgerDropped: Number(s.ledgerDropped) || 0,
    arbitration: Array.isArray(s.arbitration) ? s.arbitration.length : 0,
    requirement: s.requirement || null,
    requirementCycle: s.requirementCycle || null,
    requirementHistory: Array.isArray(s.requirementHistory) ? s.requirementHistory.slice(0, 20) : [],
    contractLint: s.contractLint || null,
    apiLint: s.apiLint || null,
    engine: s.engine || null,
    autoFlow: s.autoFlow || null,
    stats: s.stats || {},
    createdAt: String(s.createdAt || ''),
    lastSeenAt: String(s.lastSeenAt || ''),
    emptySince: String(s.emptySince || ''),
    lastRootOkAt: String(s.lastRootOkAt || ''),
    archivedAt: String(s.archivedAt || ''),
    lastSaveDigest: s.lastSaveDigest || null,
  }
}

function emptyState() {
  return {
    version: STATE_VERSION,
    boot: '',
    updatedAt: '',
    /** 最后写盘者:{pid, bootId, updatedAt}。用于检测"另一个活跃实例"。 */
    owner: null,
    projects: {},
    /** load 时形状非法的槽原样收在这里(不静默丢,也不让访问路径崩)。 */
    projectQuarantine: {},
    activeProfiles: {},
    /** 开工记忆:首用自动激活落在这里。 */
    activeProjects: {},
    /** deactivate 写下的"别再自动开"抑制(跨重启保留)。 */
    presetSuppressed: {},
    dedupe: {},
    /**
     * 跨重启累计计数(feature.js 的 accumulateCounters 只累加、不做"重启对账";
     * 合并时按键取 max,避免两个实例把对方的累计吃掉)。
     */
    lifetime: { stateSaves: 0, relayCalls: 0, spawns: 0, toolCalls: 0, deliveries: 0, deliveryFailures: 0 },
    /** 最近一次跨实例合并摘要(冲突数/来源)。 */
    lastMerge: null,
    deadSweep: [],
    /**
     * **根 key 归一的 schema 版本 + 迁移台账**(WP-09):
     *   · `schemaVersion` = `ROOT_STATE_SCHEMA`(键口径;与 `version` 的状态形状版本是两条轴);
     *   · `migratedAt` = 最近一次成功写盘/迁移的时间;
     *   · `migrations[]` = 每条旧键迁移记录 `{at, field, from, to, reason, keptBytes?, droppedBytes?}`,
     *     最新在前,最多 `MIGRATION_KEEP` 条。已经是 canonical 的键**不产生**记录。
     */
    schemaVersion: ROOT_STATE_SCHEMA,
    migratedAt: '',
    migrations: [],
    /** 本进程不认识的顶层键,读盘收下、落盘写回。 */
    extras: {},
  }
}

const KNOWN_TOP_KEYS = Object.keys(emptyState())
const KNOWN_SLOT_KEYS = Object.keys(newSlot())
/** lifetime 的已知计数键(feature.js 的 accumulateCounters 会累加这些)。 */
const LIFETIME_KEYS = ['stateSaves', 'relayCalls', 'spawns', 'toolCalls', 'deliveries', 'deliveryFailures']

/**
 * **D-10 单条 pendingAcks 记录归一**:缺字段补空/默认值,未知 `state` 回落 `sent`,
 * `delivery` 只保留 `{ok,via}`。形状永远可预测,不因手改/旧版本半截记录崩。
 */
function normalizePendingAckEntry(raw) {
  const o = isPlainObject(raw) ? raw : {}
  const state = ACK_STATES.indexOf(String(o.state || '')) !== -1 ? String(o.state) : 'sent'
  return {
    from: String(o.from || ''),
    to: String(o.to || ''),
    expectsAck: o.expectsAck !== false,
    state,
    sentAt: String(o.sentAt || ''),
    ackedAt: String(o.ackedAt || ''),
    doneAt: String(o.doneAt || ''),
    delivery: isPlainObject(o.delivery)
      ? { ok: o.delivery.ok === true, via: String(o.delivery.via || '') }
      : { ok: false, via: '' },
    summary: String(o.summary || ''),
  }
}

/**
 * **D-10 `pendingAcks` 归一**(旧槽兼容):
 *   · 缺省 → `{}`(旧文件没有这个字段是正常,不报形状异常);
 *   · 非法条目丢弃、字段补默认、`state` 收敛到四态;
 *   · 超过 `PENDING_ACKS_MAX` → 按 `sentAt` 最旧淘汰,累计 `pendingAcksDropped`。
 * 纯内存变换且**幂等**:第二次归一不会再淘汰/加计数。
 */
function normalizePendingAcks(slot, fixups) {
  if (!isPlainObject(slot.pendingAcks)) {
    if (slot.pendingAcks !== undefined && slot.pendingAcks !== null) fixups.push('pendingAcks')
    slot.pendingAcks = {}
  }
  const src = slot.pendingAcks
  const rows = []
  for (const id of Object.keys(src)) {
    if (!isPlainObject(src[id])) { fixups.push(`pendingAcks.${id}`); continue }
    rows.push({ id: String(id), entry: normalizePendingAckEntry(src[id]) })
  }
  rows.sort((a, b) => {
    const ta = parseTs(a.entry.sentAt)
    const tb = parseTs(b.entry.sentAt)
    if (ta !== tb) return ta - tb
    return a.id.localeCompare(b.id)
  })
  if (rows.length > PENDING_ACKS_MAX) {
    const dropped = rows.length - PENDING_ACKS_MAX
    rows.splice(0, dropped)
    slot.pendingAcksDropped = (Number(slot.pendingAcksDropped) || 0) + dropped
    fixups.push(`pendingAcks(dropped:${dropped})`)
  }
  const out = {}
  for (const row of rows) out[row.id] = row.entry
  slot.pendingAcks = out
}

/**
 * **0.3.1 单写者租约归一**:合法 → `{role,agentId,at,expiresAt}`(字符串时间戳);
 * `null`/缺省 → `null`(旧槽兼容,不报形状异常);坏形状 → `null` + fixup 点名。
 * `expiresAt` 兼容数字毫秒与时间戳字符串,统一存成 `makeTS()` 可读串。
 */
function normalizeWriteLease(raw, fixups) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) {
    if (Array.isArray(fixups)) fixups.push('writeLease')
    return null
  }
  const role = String(raw.role || '').trim()
  const expRaw = raw.expiresAt
  let expMs = 0
  if (typeof expRaw === 'number' && Number.isFinite(expRaw)) expMs = expRaw
  else expMs = parseTs(expRaw)
  if (role === '' || !(expMs > 0)) {
    if (Array.isArray(fixups)) fixups.push('writeLease')
    return null
  }
  const atRaw = raw.at
  const at = typeof atRaw === 'string' && atRaw.trim() !== ''
    ? atRaw.trim()
    : (Number.isFinite(Number(atRaw)) && Number(atRaw) > 0 ? makeTS(Number(atRaw)) : '')
  return {
    role,
    agentId: String(raw.agentId || ''),
    at,
    expiresAt: typeof expRaw === 'number' ? makeTS(expMs) : String(expRaw).trim(),
  }
}

/**
 * 槽级 normalize:形状异常不崩溃;未知字段原样保留。
 * @returns {{slot: object|null, fixups: string[]}} `slot === null` 表示整个槽形状非法。
 */
export function normalizeSlot(raw) {
  if (!isPlainObject(raw)) return { slot: null, fixups: [] }
  const base = newSlot()
  const slot = Object.assign({}, base, raw)
  const fixups = []
  const wantString = (k, dflt) => { if (typeof slot[k] !== 'string') { slot[k] = dflt; fixups.push(k) } }
  wantString('project', '')
  wantString('profile', '')
  wantString('stateName', '')
  wantString('createdAt', '')
  wantString('lastSeenAt', '')
  wantString('emptySince', '')
  wantString('lastRootOkAt', '')
  wantString('archivedAt', '')
  // 0.2.2 迁移:旧槽的 teamNames 是“Team 成员名”,现在语义是“子会话模型侧名字”。
  if (isPlainObject(slot.teamNames)) {
    if (!isPlainObject(slot.subagentNames) || Object.keys(slot.subagentNames).length === 0) {
      slot.subagentNames = slot.teamNames
      fixups.push('subagentNames(migrated)')
    }
    delete slot.teamNames
  }
  for (const k of ['roleAgents', 'subagentNames', 'enteredRoles']) {
    if (!isPlainObject(slot[k])) { slot[k] = {}; fixups.push(k) }
  }
  for (const k of ['requirement', 'contractLint', 'apiLint', 'lastSaveDigest']) {
    if (slot[k] !== undefined && slot[k] !== null && !isPlainObject(slot[k])) { slot[k] = null; fixups.push(k) }
    if (slot[k] === undefined) slot[k] = null
  }
  if (slot.coord !== null && slot.coord !== undefined && !isPlainObject(slot.coord)) { slot.coord = null; fixups.push('coord') }
  if (slot.coord === undefined) slot.coord = null
  if (slot.requirementConflict !== undefined && slot.requirementConflict !== null && !isPlainObject(slot.requirementConflict)) {
    slot.requirementConflict = null; fixups.push('requirementConflict')
  }
  // 0.3.2:需求轮次(旧槽缺省 = 第 1 轮;旧 requirement 的 digest/at 填进 approved*)
  {
    const rawCycle = slot.requirementCycle
    slot.requirementCycle = normalizeRequirementCycle(rawCycle, isPlainObject(slot.requirement) ? slot.requirement : null)
    if (rawCycle !== undefined && rawCycle !== null && !isPlainObject(rawCycle)) fixups.push('requirementCycle')
  }
  // WP-24:自动流程引擎状态(旧槽缺省 = off,静默兼容;坏形状复位并点名)
  {
    const rawEngine = slot.engine
    slot.engine = normalizeEngine(rawEngine)
    if (rawEngine !== undefined && rawEngine !== null && !isPlainObject(rawEngine)) fixups.push('engine')
  }
  // 0.4.0:自动续跑状态(旧槽缺省 = 关,静默兼容;坏形状复位并点名)
  {
    const rawAutoFlow = slot.autoFlow
    slot.autoFlow = normalizeAutoFlow(rawAutoFlow)
    if (rawAutoFlow !== undefined && rawAutoFlow !== null && !isPlainObject(rawAutoFlow)) fixups.push('autoFlow')
  }
  // 0.3.1:单写者租约(旧槽缺省 null,静默兼容;坏形状复位 null 并点名)
  slot.writeLease = normalizeWriteLease(slot.writeLease, fixups)
  if (!Array.isArray(slot.ledger)) { slot.ledger = []; fixups.push('ledger') }
  slot.ledger = slot.ledger.filter((r) => isPlainObject(r))
  if (!Array.isArray(slot.arbitration)) { slot.arbitration = []; fixups.push('arbitration') }
  slot.arbitration = slot.arbitration.filter((r) => isPlainObject(r))
  if (!Array.isArray(slot.requirementHistory)) { slot.requirementHistory = []; fixups.push('requirementHistory') }
  slot.requirementHistory = slot.requirementHistory.filter((r) => isPlainObject(r))
  for (const k of ['ledgerSeq', 'ledgerDropped', 'arbitrationDropped', 'pendingAcksDropped']) {
    if (!Number.isFinite(Number(slot[k])) || Number(slot[k]) < 0) { slot[k] = 0; fixups.push(k) }
    else slot[k] = Number(slot[k])
  }
  // D-10:显式 ack 台账(旧槽缺省 {};条目补默认;超上限按 sentAt 最旧淘汰并计数)
  normalizePendingAcks(slot, fixups)
  if (!isPlainObject(slot.stats)) { slot.stats = newSlot().stats; fixups.push('stats') }
  else {
    const stats = Object.assign({}, base.stats)
    for (const k of Object.keys(base.stats)) {
      if (k === 'lastError') stats[k] = typeof slot.stats[k] === 'string' ? slot.stats[k] : ''
      else stats[k] = Number(slot.stats[k]) || 0
    }
    // 未知 stats 键(未来新增计数 / 旧版本写的观测字段)原样保留:数值保留数值、字符串保留字符串,
    // 不认识的形状丢弃 —— 否则"盘上有、重载消失"的观测面缺陷会反复出现。
    for (const k of Object.keys(slot.stats)) {
      if (Object.prototype.hasOwnProperty.call(stats, k)) continue
      const v = slot.stats[k]
      if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) stats[k] = v
    }
    slot.stats = stats
  }
  return { slot, fixups }
}

/** 顶层形状 normalize(load 与写盘前重读共用,保证不因半截/手改文件崩溃)。 */
function normalizeStateShape(input, warn) {
  const out = isPlainObject(input) ? input : emptyState()
  const defaults = emptyState()
  for (const k of ['boot', 'updatedAt']) if (typeof out[k] !== 'string') out[k] = defaults[k]
  if (out.owner !== null && out.owner !== undefined && !isPlainObject(out.owner)) out.owner = null
  if (out.owner === undefined) out.owner = null
  for (const k of ['projects', 'projectQuarantine', 'activeProfiles', 'activeProjects', 'presetSuppressed', 'dedupe']) {
    if (!isPlainObject(out[k])) out[k] = {}
  }
  if (!isPlainObject(out.lifetime)) out.lifetime = Object.assign({}, defaults.lifetime)
  else {
    const life = Object.assign({}, defaults.lifetime)
    for (const k of Object.keys(out.lifetime)) {
      const n = Number(out.lifetime[k])
      if (Number.isFinite(n) && n >= 0) life[k] = n
    }
    out.lifetime = life
  }
  if (out.lastMerge !== null && out.lastMerge !== undefined && !isPlainObject(out.lastMerge)) out.lastMerge = null
  if (!Array.isArray(out.deadSweep)) out.deadSweep = []
  // WP-09:根 key 迁移台账 / schema 版本(旧文件没有这两个字段时补默认,不改写历史)
  if (!Number.isFinite(Number(out.schemaVersion)) || Number(out.schemaVersion) < 0) out.schemaVersion = ROOT_STATE_SCHEMA
  else out.schemaVersion = Number(out.schemaVersion)
  if (typeof out.migratedAt !== 'string') out.migratedAt = ''
  if (!Array.isArray(out.migrations)) out.migrations = []
  out.migrations = out.migrations.filter((r) => isPlainObject(r))
  // 槽级 normalize:坏槽隔离进 projectQuarantine,绝不因为一个槽形状异常让所有工具调用崩。
  for (const root of Object.keys(out.projects)) {
    const r = normalizeSlot(out.projects[root])
    if (r.slot === null) {
      out.projectQuarantine[root] = out.projects[root]
      delete out.projects[root]
      if (typeof warn === 'function') warn(new Error(`状态里的项目槽形状非法,已隔离(不参与合并):${root}`))
      continue
    }
    if (r.fixups.length > 0 && typeof warn === 'function') {
      warn(new Error(`状态槽 ${root} 有 ${r.fixups.length} 个字段形状异常已复位:${r.fixups.join(',')}`))
    }
    out.projects[root] = r.slot
  }
  for (const k of Object.keys(out.activeProjects)) {
    if (!isPlainObject(out.activeProjects[k])) out.activeProjects[k] = { at: String(out.activeProjects[k] || '') }
  }
  for (const k of Object.keys(out.activeProfiles)) {
    if (typeof out.activeProfiles[k] !== 'string') {
      out.activeProfiles[k] = String(out.activeProfiles[k] === undefined || out.activeProfiles[k] === null ? '' : out.activeProfiles[k])
    }
  }
  for (const k of Object.keys(out.presetSuppressed)) {
    if (!isPlainObject(out.presetSuppressed[k])) out.presetSuppressed[k] = { at: String(out.presetSuppressed[k] || '') }
  }
  for (const k of Object.keys(out.dedupe)) {
    if (!Number.isFinite(Number(out.dedupe[k]))) delete out.dedupe[k]
  }
  return out
}

/**
 * **把 state 里所有"会当 key 的根"归一到 `canonicalRoot()`**(B-19 / WP-09)。
 *
 * 纯内存变换(不读盘、不写盘),供 `readDiskState()` 在读盘后调用;真正的备份 + 落盘
 * 由 `persistRootMigration()` 完成。同一个 canonical key 出现多份时:
 *   · 槽(`projects` / `projectQuarantine`):保留**最新 at**(createdAt/lastSeenAt/lastRootOkAt/
 *     requirement.at/lastSaveDigest.at 取最大)的;**at 相同则保留内容更多的那份**;再平手保留
 *     已经在 canonical key 上的那份(确定性:同一份样本重跑结果一致)。
 *   · 开工记忆 / 抑制记录:保留 at/since 较新者。
 *   · 档案记忆(字符串):非空优先,再相同保留已有 canonical 那份。
 *
 * 只有**旧键**(`key !== canonicalRoot(key)`)才产生 `state.migrations` 记录;
 * 已经是 canonical 的键(字符串相等)不记 —— 保证"第二次 load 不再新增迁移记录"。
 *
 * @param {object} input - 解析后的 state(会被就地归一;调用方持有所有权)。
 * @returns {{state:object, changed:boolean, records:object[], merged:object}}
 */
export function canonicalizeStateRoots(input) {
  const state = isPlainObject(input) ? input : emptyState()
  const at = makeTS()
  const records = []
  const merged = { projects: 0, projectQuarantine: 0, activeProjects: 0, activeProfiles: 0, presetSuppressed: 0 }
  let changed = false
  for (const mapName of ['projects', 'projectQuarantine', 'activeProjects', 'activeProfiles', 'presetSuppressed']) {
    const src = isPlainObject(state[mapName]) ? state[mapName] : {}
    const keys = Object.keys(src)
    const legacy = []
    for (const key of keys) {
      const to = canonicalRoot(key)
      // 空根无法归一;已经是 canonical 的键不参与迁移(也不产生记录)
      if (to === '' || to === key) continue
      legacy.push({ from: key, to, value: src[key] })
    }
    if (legacy.length === 0) continue
    changed = true
    // 先放 canonical 键(字符串相等的那批),再逐个迁移旧键 —— 顺序不影响"谁保留"的判定规则
    const outMap = {}
    for (const key of keys) {
      if (canonicalRoot(key) === key) outMap[key] = src[key]
    }
    for (const item of legacy) {
      const moved = fixupMovedEntry(mapName, item.value, item.from, item.to)
      if (!Object.prototype.hasOwnProperty.call(outMap, item.to)) {
        outMap[item.to] = moved
        records.push({
          at, field: mapName, from: item.from, to: item.to, reason: 'root-canonical',
          keptBytes: jsonBytes(moved),
        })
        continue
      }
      const prev = outMap[item.to]
      const pick = pickRootEntry(prev, moved)
      const winner = pick.keep === 'prev' ? prev : moved
      const dropped = pick.keep === 'prev' ? moved : prev
      outMap[item.to] = winner
      merged[mapName] += 1
      records.push({
        at, field: mapName, from: item.from, to: item.to,
        reason: pick.equal ? 'root-duplicate' : 'root-conflict',
        keptBytes: jsonBytes(winner),
        droppedBytes: jsonBytes(dropped),
      })
    }
    state[mapName] = outMap
  }
  if (!changed) return { state, changed: false, records: [], merged }
  state.schemaVersion = ROOT_STATE_SCHEMA
  state.migratedAt = at
  const prior = Array.isArray(state.migrations) ? state.migrations.filter((r) => isPlainObject(r)) : []
  state.migrations = records.concat(prior).slice(0, MIGRATION_KEEP)
  return { state, changed: true, records, merged }
}

/** 迁移到 canonical key 的条目:槽顺手把 `project` 里的旧写法改成 canonical(只改等于旧键或空的情况)。 */
function fixupMovedEntry(mapName, value, from, to) {
  const v = cloneJson(value)
  if ((mapName === 'projects' || mapName === 'projectQuarantine') && isPlainObject(v)) {
    if (v.project === undefined || v.project === null || String(v.project) === '' || String(v.project) === String(from)) {
      v.project = to
    }
  }
  return v
}

/** JSON 字节数(合并时判"内容更多"),失败按 0。 */
function jsonBytes(v) {
  try { return Buffer.byteLength(JSON.stringify(v === undefined ? null : v) || '', 'utf8') } catch { return 0 }
}

/** 条目"最新时间"的宽松口径:取所有可能带时间戳的字段的最大值。 */
function entryRecency(rec) {
  if (!isPlainObject(rec)) return 0
  return Math.max(
    parseTs(rec.at),
    parseTs(rec.since),
    parseTs(rec.updatedAt),
    parseTs(rec.createdAt),
    parseTs(rec.lastSeenAt),
    parseTs(rec.lastRootOkAt),
    parseTs(rec.lastSaveDigest && rec.lastSaveDigest.at),
    parseTs(rec.requirement && rec.requirement.at),
  )
}

/** 两份同 canonical key 的条目谁留下:最新 at 优先,平手内容多者优先,再平手保留已有 canonical 那份。 */
function pickRootEntry(prev, next) {
  const pAt = entryRecency(prev)
  const nAt = entryRecency(next)
  const pBytes = jsonBytes(prev)
  const nBytes = jsonBytes(next)
  let keepPrev
  if (nAt !== pAt) keepPrev = pAt > nAt
  else if (nBytes !== pBytes) keepPrev = pBytes >= nBytes
  else keepPrev = true
  let equal = false
  try { equal = JSON.stringify(prev) === JSON.stringify(next) } catch { equal = false }
  return { keep: keepPrev ? 'prev' : 'next', equal }
}

/**
 * 版本迁移钩子骨架。以后 STATE_VERSION 提升时,在这里按 `from` 逐代升级;
 * 当前只有 v1,钩子保持无副作用。
 */
export function migrateState(input) {
  const state = isPlainObject(input) ? input : emptyState()
  const from = Number(state.version) || 0
  switch (from) {
    case STATE_VERSION:
      break
    case 0:
      // v0 = 没有 version 字段的早期文件,形状与 v1 相同:直接认领。
      break
    default:
      // 来自**更新**版本的状态:未知顶层键会被 extras 保真写回,这里只把版本钉到本进程认识的版本。
      break
  }
  state.version = STATE_VERSION
  return { state, from, migrated: from !== STATE_VERSION }
}

// ── 合并(写盘前在锁内执行的关键路径) ───────────────────────────────────────

/** 两个"带 at/时间"的记录谁更新。 */
function pickNewer(a, b) {
  if (!isPlainObject(b)) return a
  if (!isPlainObject(a)) return cloneJson(b)
  return parseTs(b.at) > parseTs(a.at) ? b : a
}

function mergeRequirementHistory(localRows, peerRows) {
  const seen = new Set()
  const out = []
  for (const row of [].concat(Array.isArray(peerRows) ? peerRows : [], Array.isArray(localRows) ? localRows : [])) {
    if (!isPlainObject(row)) continue
    const key = `${String(row.digest || '')}|${String(row.at || '')}|${String(row.by || '')}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  out.sort((a, b) => parseTs(b.at) - parseTs(a.at))
  return out.slice(0, 20)
}

/** 台账合并:按 seq 去重并集;同 seq 不同内容就保留两条并重编后者 seq(不静默丢)。 */
function mergeLedger(localRows, peerRows, slot, conflicts) {
  const rows = []
  const seenJson = new Set()
  for (const row of [].concat(Array.isArray(peerRows) ? peerRows : [], Array.isArray(localRows) ? localRows : [])) {
    if (!isPlainObject(row)) continue
    const json = JSON.stringify(row)
    if (seenJson.has(json)) continue
    seenJson.add(json)
    rows.push(Object.assign({}, row))
  }
  // 痕迹行(seq=-1)单独留一条
  let marker = null
  const normal = []
  for (const row of rows) {
    if (Number(row.seq) === -1) { marker = row; continue }
    normal.push(row)
  }
  let maxSeq = Math.max(Number(slot.ledgerSeq) || 0, ...normal.map((r) => (Number.isFinite(Number(r.seq)) ? Number(r.seq) : 0)))
  normal.sort((a, b) => {
    const sa = Number(a.seq); const sb = Number(b.seq)
    const fa = Number.isFinite(sa) && sa >= 0; const fb = Number.isFinite(sb) && sb >= 0
    if (fa && fb) return sa - sb
    if (fa) return -1
    if (fb) return 1
    return String(a.ts || '').localeCompare(String(b.ts || ''))
  })
  const used = new Set()
  for (const row of normal) {
    let seq = Number(row.seq)
    if (!Number.isFinite(seq) || seq < 0 || used.has(seq)) {
      seq = ++maxSeq
      conflicts.push(`台账同 seq 冲突已重编(seq=${row.seq} → ${seq})`)
      row.seq = seq
    }
    used.add(seq)
  }
  slot.ledgerSeq = Math.max(maxSeq, Number(slot.ledgerSeq) || 0)
  slot.ledger = normal
  if (marker) slot.ledger = [marker].concat(slot.ledger)
  capLedger(slot)
}

/** 台账滚动窗口:保留最近 LEDGER_MAX 行,并在头部压一条可审计的"溢出-已淘汰"痕迹。 */
function capLedger(slot) {
  const rows = Array.isArray(slot.ledger) ? slot.ledger.filter((r) => isPlainObject(r)) : []
  let marker = null
  const normal = []
  for (const row of rows) {
    if (Number(row.seq) === -1) marker = row
    else normal.push(row)
  }
  // 痕迹行自身也占一行:只要普通行超过 MAX-1,就需要一条痕迹行。
  let dropped = 0
  if (normal.length > LEDGER_MAX - 1) {
    const cap = LEDGER_MAX - 1
    dropped = normal.length - cap
    normal.splice(0, dropped)
  }
  if (dropped > 0) {
    slot.ledgerDropped = (Number(slot.ledgerDropped) || 0) + dropped
    marker = {
      ts: makeTS(), from: '(台账)', to: '(系统)', status: '⚠️ 台账溢出-已淘汰',
      note: `滚动窗口最多 ${LEDGER_MAX} 行;本次淘汰最早 ${dropped} 行,累计淘汰 ${slot.ledgerDropped} 行`,
      summary: '', seq: -1,
    }
  }
  slot.ledger = (marker ? [marker] : []).concat(normal)
}

/**
 * 等待图三向合并:waiting/waitMeta 按 key 三向(释放/回复闭合的删除生效),
 * relayTs(滑动窗口时间戳)按 key 做数组并集。
 */
function mergeCoordThreeWay(local, disk, base, label, conflicts) {
  const lc = isPlainObject(local) ? local : null
  const dc = isPlainObject(disk) ? disk : null
  const bc = isPlainObject(base) ? base : null
  const out = valEq(lc, bc) ? cloneJson(dc)
    : (valEq(dc, bc) || valEq(lc, dc)) ? cloneJson(lc)
      : mergeCoordComponents(lc, dc, bc, label, conflicts)
  // relayTs 是"滑动窗口时间戳",只进不出(过期由协调器 windowCheck 自己裁剪):
  // 与旧合并口径一致地做并集,避免合并把某侧窗口计数清空。
  const ts = {}
  for (const src of [lc, dc]) {
    if (!isPlainObject(src) || !isPlainObject(src.relayTs)) continue
    for (const key of Object.keys(src.relayTs)) ts[key] = unionTs(ts[key], src.relayTs[key])
  }
  if (isPlainObject(out)) out.relayTs = ts
  return out
}

/** 两侧都改过 coord 时逐组件三向合并。 */
function mergeCoordComponents(lc, dc, bc, label, conflicts) {
  const out = isPlainObject(lc) ? cloneJson(lc) : {}
  const b = bc || {}
  const d = dc || {}
  const skip = new Set(['waiting', 'waitMeta', 'relayTs'])
  const keys = new Set([...Object.keys(out), ...Object.keys(b), ...Object.keys(d)])
  for (const key of keys) {
    if (skip.has(key)) continue
    const r = resolve3(b, out, d, key)
    if (r.conflict) conflicts.push(`${label}.${key} 两侧相对上次基线都改了且值不同(保留本地)`)
    putMaybe(out, key, cloneMaybe(r.value))
  }
  // since 判定要拿**合并前**的两侧 meta,否则本地已经被改写了
  const localMeta0 = isPlainObject(out.waitMeta) ? cloneJson(out.waitMeta) : {}
  const diskMeta0 = isPlainObject(d.waitMeta) ? d.waitMeta : {}
  const sinceOf = (map, key) => {
    const v = getKey(map, key)
    return isPlainObject(v) ? Number(v.since) || 0 : 0
  }
  out.waiting = isPlainObject(out.waiting) ? out.waiting : {}
  out.waitMeta = isPlainObject(out.waitMeta) ? out.waitMeta : {}
  // waitMeta:since 新者胜出(与旧合并口径一致);一侧删除则保留本地并记冲突
  mergeKeyedMapInPlace(out.waitMeta, b.waitMeta, d.waitMeta, `${label}.waitMeta`, conflicts, (key, info) => {
    if (isMissing(info.local) || isMissing(info.disk)) return undefined
    return sinceOf(diskMeta0, key) > sinceOf(localMeta0, key)
      ? { value: info.disk, conflict: false }
      : { value: info.local, conflict: true }
  })
  // waiting:目标用与 waitMeta 同一套 since 判定,两条记录不会互相矛盾
  mergeKeyedMapInPlace(out.waiting, b.waiting, d.waiting, `${label}.waiting`, conflicts, (key, info) => {
    if (isMissing(info.local) || isMissing(info.disk)) return undefined
    return sinceOf(diskMeta0, key) > sinceOf(localMeta0, key)
      ? { value: info.disk, conflict: false }
      : { value: info.local, conflict: true }
  })
  return out
}

/** 字符串字段"两边都改"时的保守策略:空的一侧让位给非空的一侧。 */
function preferNonEmpty() {
  return ({ local, disk }) => {
    if (isMissing(local) || isMissing(disk)) return undefined
    const ls = String(local === null ? '' : local)
    const ds = String(disk === null ? '' : disk)
    if (ls === ds) return { value: local, conflict: false }
    if (ls === '') return { value: disk, conflict: false }
    if (ds === '') return { value: local, conflict: false }
    return undefined
  }
}

function mergeProjectEntry(local, peer) {
  const a = isPlainObject(local) ? local : { at: String(local || '') }
  const b = isPlainObject(peer) ? peer : { at: String(peer || '') }
  const out = parseTs(b.at) > parseTs(a.at) ? Object.assign({}, b) : Object.assign({}, a)
  const since = minStr(a.since, b.since)
  if (since !== '') out.since = since
  if (out.at === undefined || out.at === '') out.at = String(a.at || b.at || '')
  return out
}

/**
 * 需求批准的三向合并:一侧删除生效;两侧都改则按 `at` 取新者;
 * 同 at 不同指纹无法安全判定 → 两条都留在 `requirementConflict` 里(不静默丢)。
 */
function mergeRequirementField(local, baseSlot, diskSlot, root, conflicts) {
  const r = resolve3(baseSlot, local, diskSlot, 'requirement', ({ local: lv, disk: dv }) => {
    const lr = isPlainObject(lv) ? lv : null
    const dr = isPlainObject(dv) ? dv : null
    if (!lr || !dr) return undefined // 一边删、一边改/加:保留本地并如实计冲突
    const la = parseTs(lr.at)
    const da = parseTs(dr.at)
    if (da > la) return { value: dr, conflict: false }
    if (la > da) return { value: lr, conflict: false }
    if (String(lr.digest || '') !== String(dr.digest || '')) {
      local.requirementConflict = { at: makeTS(), root, local: cloneJson(lr), peer: cloneJson(dr) }
      conflicts.push(`槽 ${root} 需求批准同 at 不同指纹(两条都保留在 requirementConflict)`)
    }
    return { value: lr, conflict: false }
  })
  if (r.conflict) conflicts.push(`槽 ${root}.requirement 两侧相对上次基线都改了且值不同(保留本地)`)
  putMaybe(local, 'requirement', cloneMaybe(r.value))
}

/** 槽级三向合并(就地改 local,保持 relay 等调用方持有的槽引用仍然有效)。 */
function mergeSlotThreeWay(local, disk, base, root, conflicts) {
  const b = isPlainObject(base) ? base : {}
  const d = isPlainObject(disk) ? disk : {}
  const label = `槽 ${root}`
  const keepFilled = preferNonEmpty()
  for (const key of ['project', 'profile', 'stateName']) mergeSlotField(local, b, d, key, conflicts, label, keepFilled)
  // archive 收口(F-16a):两侧都归档取较晚的;合并保真,不解释语义
  mergeSlotField(local, b, d, 'archivedAt', conflicts, label, ({ local: lv, disk: dv }) => {
    if (isMissing(lv) || isMissing(dv)) return undefined
    return { value: maxStr(lv, dv), conflict: false }
  })
  mergeSlotField(local, b, d, 'createdAt', conflicts, label, ({ local: lv, disk: dv }) => {
    if (isMissing(lv) || isMissing(dv)) return undefined
    return { value: minStr(lv, dv), conflict: false }
  })
  // 这两个时间每次 slotOf 都会刷新 → 直接取较新,不参与"并发冲突"判定
  local.lastSeenAt = maxStr(local.lastSeenAt, d.lastSeenAt)
  local.lastRootOkAt = maxStr(local.lastRootOkAt, d.lastRootOkAt)
  // M1 落盘对账:取最近一次(save 时带 at)
  mergeSlotField(local, b, d, 'lastSaveDigest', conflicts, label, ({ local: lv, disk: dv }) => {
    if (isPlainObject(lv) && isPlainObject(dv)) return { value: parseTs(dv.at) > parseTs(lv.at) ? dv : lv, conflict: false }
    return undefined
  })
  // 角色绑定 / 子会话名 / 入场史:按 key 三向(解绑的删除生效)
  for (const key of ['roleAgents', 'subagentNames', 'enteredRoles']) {
    if (!isPlainObject(local[key])) local[key] = {}
    const policy = key === 'roleAgents'
      ? (role, info) => {
        if (!isPlainObject(info.local) || !isPlainObject(info.disk)) return undefined
        return parseTs(info.disk.at) > parseTs(info.local.at)
          ? { value: info.disk, conflict: false }
          : { value: info.local, conflict: true }
      }
      : undefined
    mergeKeyedMapInPlace(local[key], b[key], d[key], `${label} ${key}`, conflicts, policy)
  }
  // 台账:按 seq 并集 + 滚动窗口上限(删除只通过 cap/ledgerDropped,不做三向)
  mergeLedger(local.ledger, d.ledger, local, conflicts)
  local.ledgerSeq = Math.max(Number(local.ledgerSeq) || 0, Number(d.ledgerSeq) || 0)
  local.ledgerDropped = Math.max(Number(local.ledgerDropped) || 0, Number(d.ledgerDropped) || 0)
  capLedger(local)
  // 仲裁队列:三向集合(drain 的删除生效;两侧都新增时保留双方)
  {
    const rows = threeWayRows(b.arbitration, local.arbitration, d.arbitration, arbKeyOf)
    rows.sort((x, y) => String(x.ts || '').localeCompare(String(y.ts || '')))
    let dropped = 0
    while (rows.length > ARBITRATION_MAX) { rows.shift(); dropped += 1 }
    local.arbitration = rows
    local.arbitrationDropped = Math.max(Number(local.arbitrationDropped) || 0, Number(d.arbitrationDropped) || 0) + dropped
  }
  // D-10 ack:按 msgId 并集(ack 是审计历史,不做"删除";状态取更后的一档、时间取较晚)
  {
    const rank = { sent: 0, delivery_failed: 0, acked: 1, done: 2 }
    const locals = isPlainObject(local.pendingAcks) ? local.pendingAcks : {}
    const peers = isPlainObject(d.pendingAcks) ? d.pendingAcks : {}
    const ids = new Set([...Object.keys(locals), ...Object.keys(peers)])
    const out = {}
    for (const id of ids) {
      const lv = isPlainObject(locals[id]) ? locals[id] : null
      const dv = isPlainObject(peers[id]) ? peers[id] : null
      if (!lv) { out[id] = dv; continue }
      if (!dv) { out[id] = lv; continue }
      const state = (rank[String(lv.state)] || 0) >= (rank[String(dv.state)] || 0) ? lv.state : dv.state
      out[id] = Object.assign({}, lv, {
        state,
        sentAt: isMissing(lv.sentAt) ? dv.sentAt : (isMissing(dv.sentAt) ? lv.sentAt : minStr(lv.sentAt, dv.sentAt)),
        ackedAt: maxStr(lv.ackedAt || '', dv.ackedAt || '') || lv.ackedAt || dv.ackedAt || '',
        doneAt: maxStr(lv.doneAt || '', dv.doneAt || '') || lv.doneAt || dv.doneAt || '',
        delivery: isPlainObject(lv.delivery) && lv.delivery.ok === true
          ? lv.delivery
          : (isPlainObject(dv.delivery) && dv.delivery.ok === true ? dv.delivery : (lv.delivery || dv.delivery)),
        summary: lv.summary || dv.summary || '',
      })
    }
    let dropped = 0
    const keep = Object.keys(out)
    if (keep.length > PENDING_ACKS_MAX) {
      keep.sort((a, b2) => String(out[a] && out[a].sentAt || '').localeCompare(String(out[b2] && out[b2].sentAt || '')))
      while (keep.length > PENDING_ACKS_MAX) { delete out[keep.shift()]; dropped += 1 }
    }
    local.pendingAcks = out
    local.pendingAcksDropped = Math.max(Number(local.pendingAcksDropped) || 0, Number(d.pendingAcksDropped) || 0) + dropped
  }
  // 需求批准 + 历史
  mergeRequirementField(local, b, d, root, conflicts)
  local.requirementHistory = mergeRequirementHistory(local.requirementHistory, d.requirementHistory)
  mergeSlotField(local, b, d, 'requirementConflict', conflicts, label)
  /**
   * 0.3.2 需求轮次:`id` 大者胜出(新轮覆盖旧轮),同 id 取 updatedAt/approved 信息较全者。
   * 具体判定在 requirement-cycle.js(纯函数),这里只做三向接线。
   */
  mergeSlotField(local, b, d, 'requirementCycle', conflicts, label, ({ local: lv, disk: dv }) => {
    if (isMissing(lv) || isMissing(dv)) return undefined
    const merged = mergeRequirementCycle(lv, dv)
    return { value: merged.record, conflict: merged.conflict }
  })
  // lint 结果:取 at 新者
  for (const key of ['contractLint', 'apiLint']) {
    mergeSlotField(local, b, d, key, conflicts, label, ({ local: lv, disk: dv }) => {
      if (isPlainObject(lv) && isPlainObject(dv)) return { value: pickNewer(lv, dv), conflict: false }
      return undefined
    })
  }
  /**
   * WP-24 引擎状态:按 `updatedAt` 较新者**整体保真**,单调计数(rounds/actions/
   * spawns/failures)取两侧 max —— 跨实例合并不能把 running/halted 改回旧值,也不能
   * 把任一实例已经跑过的轮次/派活数吃掉。两侧都缺省时保持 `off`。
   */
  mergeSlotField(local, b, d, 'engine', conflicts, label, ({ local: lv, disk: dv }) => {
    if (!isPlainObject(lv) || !isPlainObject(dv)) return undefined
    const le = normalizeEngine(lv)
    const de = normalizeEngine(dv)
    const newer = parseTs(de.updatedAt) > parseTs(le.updatedAt) ? de : le
    return {
      value: Object.assign({}, newer, {
        rounds: maxNum(le.rounds, de.rounds),
        actions: maxNum(le.actions, de.actions),
        spawns: maxNum(le.spawns, de.spawns),
        failures: maxNum(le.failures, de.failures),
      }),
      conflict: false,
    }
  })
  /**
   * 0.4.0 自动续跑状态合并(明确口径,测试覆盖):
   *   ① `startedAt` **较新者**胜出(新 kickoff auto 起跑的新一轮覆盖旧轮);
   *   ② 同一 `startedAt`:`enabled=true` **优先**(并发合并不能把"显式开启"的自动流静默关掉);
   *   ③ 仍并列:取 `lastTickAt` 较新者,再并列保留本地;
   *   ④ **同轮安全粘性**:同一 `startedAt` 下任一侧 `halted=true` → 合并后仍 `halted=true`
   *      (并发 tick 不能把急停复活);新起跑(`startedAt` 更新)以胜者为准,`halted` 随之重置。
   */
  mergeSlotField(local, b, d, 'autoFlow', conflicts, label, ({ local: lv, disk: dv }) => {
    if (!isPlainObject(lv) || !isPlainObject(dv)) return undefined
    const la = normalizeAutoFlow(lv)
    const da = normalizeAutoFlow(dv)
    const lt = parseTs(la.startedAt)
    const dt = parseTs(da.startedAt)
    const atEqual = lt === dt
    let winner = la
    if (dt > lt) winner = da
    else if (dt === lt) {
      if (da.enabled !== la.enabled) winner = da.enabled ? da : la
      else {
        const lTick = parseTs(la.lastTickAt)
        const dTick = parseTs(da.lastTickAt)
        if (dTick > lTick) winner = da
      }
    }
    const merged = Object.assign({}, winner)
    if (atEqual && (la.halted === true || da.halted === true)) {
      merged.halted = true
      merged.lastError = merged.lastError || la.lastError || da.lastError
    }
    return { value: merged, conflict: false }
  })
  /**
   * 0.3.1 单写者租约:两侧都是对象 → 取 `expiresAt` **较晚者**(并发进程里"更晚的租约"
   * 代表更近的写入者);一侧已释放(null)而另一侧还在改 → **释放优先**,避免合并把
   * 刚释放的租约复活。形状异常按 null 处理(与 normalizeSlot 同口径)。
   */
  mergeSlotField(local, b, d, 'writeLease', conflicts, label, ({ local: lv, disk: dv }) => {
    const l = normalizeWriteLease(lv)
    const dd = normalizeWriteLease(dv)
    if (!l && !dd) return { value: null, conflict: false }
    if (!l) return { value: null, conflict: false }
    if (!dd) return { value: null, conflict: false }
    return { value: parseTs(dd.expiresAt) > parseTs(l.expiresAt) ? dd : l, conflict: false }
  })
  // 等待图
  local.coord = mergeCoordThreeWay(local.coord, d.coord, b.coord, `${label}.coord`, conflicts)
  // 统计:取较大值(单调计数;取 max 不会因为合并把对方的计数吃掉)
  {
    const stats = Object.assign({}, isPlainObject(local.stats) ? local.stats : {})
    const peerStats = isPlainObject(d.stats) ? d.stats : {}
    for (const key of Object.keys(peerStats)) {
      if (key === 'lastError') { if (!stats[key]) stats[key] = String(peerStats[key] || '') }
      else stats[key] = maxNum(stats[key], peerStats[key])
    }
    local.stats = stats
  }
  // 未知/新增槽字段(旧版本不认识的键、W2 的 archivedAt 等):按 key 三向保真
  const known = new Set(KNOWN_SLOT_KEYS)
  const keys = new Set([...Object.keys(local), ...Object.keys(b), ...Object.keys(d)])
  for (const key of keys) {
    if (known.has(key)) continue
    mergeSlotField(local, b, d, key, conflicts, label)
  }
  return local
}

/**
 * 顶层三向合并:把「local 相对 base 的差分(**含删除**)」应用到磁盘当前状态上,
 * 就地改 local(项目槽/等待图等对象引用保持不变)。
 *
 * 与旧"并集合并"的关键差别:删除也是差分 —— 所以 deactivate / release /
 * arbitrate drain / dedupeClear / 解绑 / 死槽回收不会被上一次磁盘快照复活;
 * 而本地没碰过的 key 仍然跟随磁盘(两个实例不会互相整份覆盖)。
 *
 * @returns {{merged:boolean, conflicts:string[]}}
 */
function mergeStateThreeWay(diskState, currentState, baseState, hooks) {
  const h = hooks || {}
  const conflicts = []
  const local = currentState
  const disk = diskState
  const base = isPlainObject(baseState) ? baseState : emptyState()
  if (!isPlainObject(disk)) return { merged: false, conflicts }
  // 版本:不降级(迁移已在读盘时做)
  local.version = Math.max(Number(local.version) || 0, Number(disk.version) || 0, Number(base.version) || 0, STATE_VERSION)
  // WP-09:根 key 归一 schema 版本只升不降;迁移时间取较新者
  local.schemaVersion = Math.max(
    Number(local.schemaVersion) || 0,
    Number(disk.schemaVersion) || 0,
    Number(base.schemaVersion) || 0,
    ROOT_STATE_SCHEMA,
  )
  local.migratedAt = maxStr(local.migratedAt, disk.migratedAt)
  // 另一实例检测(保留旧行为:回执/告警要用)
  const peerOwner = isPlainObject(disk.owner) ? disk.owner : null
  if (peerOwner && String(peerOwner.bootId || '') !== '' && String(peerOwner.bootId) !== String(local.boot || '')) {
    const pid = Number(peerOwner.pid) || 0
    let alive = false
    if (pid > 0) { try { process.kill(pid, 0); alive = true } catch (e) { alive = !!(e && e.code === 'EPERM') } }
    if (alive) { if (typeof h.onPeer === 'function') h.onPeer(peerOwner) }
  }
  // projects:逐槽三向 —— 本地删槽/对端删槽都生效;两侧都改则槽内三向
  if (!isPlainObject(local.projects)) local.projects = {}
  {
    const baseProjects = isPlainObject(base.projects) ? base.projects : {}
    const diskProjects = isPlainObject(disk.projects) ? disk.projects : {}
    const roots = new Set([...Object.keys(local.projects), ...Object.keys(baseProjects), ...Object.keys(diskProjects)])
    for (const root of roots) {
      const bv = getKey(baseProjects, root)
      const lv = getKey(local.projects, root)
      const dv = getKey(diskProjects, root)
      if (isMissing(lv)) {
        if (isMissing(bv)) {
          if (!isMissing(dv)) local.projects[root] = cloneJson(dv) // 对端新建的槽:收下
        } else if (!isMissing(dv) && !valEq(bv, dv)) {
          local.projects[root] = cloneJson(dv) // 本地删了、对端又改过:收下对端,避免丢数据
          conflicts.push(`槽 ${root} 本地已删除但对端有改动(收下对端)`)
        }
        continue
      }
      if (isMissing(dv)) {
        if (!isMissing(bv) && valEq(bv, lv)) delete local.projects[root] // 对端删槽 + 本地没动 → 跟随删除
        else if (!isMissing(bv)) conflicts.push(`槽 ${root} 对端已删除但本地有改动(保留本地)`)
        continue
      }
      if (!isPlainObject(lv)) { local.projects[root] = cloneJson(dv); continue }
      mergeSlotThreeWay(lv, dv, isMissing(bv) ? {} : bv, root, conflicts)
    }
  }
  mergeKeyedMapInPlace(local.projectQuarantine, base.projectQuarantine, disk.projectQuarantine, 'projectQuarantine', conflicts)
  // 开工记忆 / 抑制记录:按 key 三向(deactivate 删除、markActive 解除抑制都生效)
  const mergeEntry = (key, info) => (isPlainObject(info.local) && isPlainObject(info.disk)
    ? { value: mergeProjectEntry(info.local, info.disk), conflict: false }
    : undefined)
  mergeKeyedMapInPlace(local.activeProjects, base.activeProjects, disk.activeProjects, 'activeProjects', conflicts, mergeEntry)
  mergeKeyedMapInPlace(local.activeProfiles, base.activeProfiles, disk.activeProfiles, 'activeProfiles', conflicts)
  mergeKeyedMapInPlace(local.presetSuppressed, base.presetSuppressed, disk.presetSuppressed, 'presetSuppressed', conflicts, mergeEntry)
  // 去重表:按 key 三向(投递失败 dedupeClear 的删除生效;两侧都记同一 key 取较新)
  mergeKeyedMapInPlace(local.dedupe, base.dedupe, disk.dedupe, 'dedupe', conflicts, (key, info) => {
    if (!isMissing(info.local) && !isMissing(info.disk)) {
      const a = Number(info.local) || 0
      const b = Number(info.disk) || 0
      if (b > a) return { value: b, conflict: false }
    }
    return undefined
  })
  // 生命周期计数:按键取较大值(单调累计,取 max 不会因为合并把对方的计数吃掉)
  if (!isPlainObject(local.lifetime)) local.lifetime = {}
  const diskLifetime = isPlainObject(disk.lifetime) ? disk.lifetime : {}
  for (const key of Object.keys(diskLifetime)) local.lifetime[key] = maxNum(local.lifetime[key], diskLifetime[key])
  for (const key of LIFETIME_KEYS) {
    if (!Number.isFinite(Number(local.lifetime[key]))) local.lifetime[key] = 0
  }
  // 已回收死槽记录:并集(按 root+at 去重),保持新→旧
  {
    const seen = new Set()
    const rows = []
    for (const row of [].concat(Array.isArray(disk.deadSweep) ? disk.deadSweep : [], Array.isArray(local.deadSweep) ? local.deadSweep : [])) {
      if (!isPlainObject(row)) continue
      const key = `${row.root}|${row.at}`
      if (seen.has(key)) continue
      seen.add(key)
      rows.push(Object.assign({}, row))
    }
    rows.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    local.deadSweep = rows.slice(0, DEAD_SWEEP_KEEP)
  }
  // 未知顶层键:读盘时已收进 extras;这里按 key 三向保真
  if (!isPlainObject(local.extras)) local.extras = {}
  mergeKeyedMapInPlace(local.extras, base.extras, disk.extras, 'extras', conflicts)
  // WP-09 迁移台账:并集保真(同一批记录按整条 JSON 去重),最新在前
  {
    const seen = new Set()
    const rows = []
    for (const row of [].concat(
      Array.isArray(disk.migrations) ? disk.migrations : [],
      Array.isArray(local.migrations) ? local.migrations : [],
    )) {
      if (!isPlainObject(row)) continue
      const key = JSON.stringify([row.at, row.field, row.from, row.to, row.reason, row.keptBytes, row.droppedBytes])
      if (seen.has(key)) continue
      seen.add(key)
      rows.push(row)
    }
    rows.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    local.migrations = rows.slice(0, MIGRATION_KEEP)
  }
  // 旧版本写在顶层、没进 extras 的未知键:并集保真(不静默丢掉不认识的键)
  for (const key of Object.keys(disk)) {
    if (KNOWN_TOP_KEYS.indexOf(key) !== -1 || key === 'extras') continue
    if (!(key in local.extras)) local.extras[key] = cloneJson(disk[key])
    if (!(key in local)) local[key] = cloneJson(disk[key])
  }
  local.lastMerge = {
    at: makeTS(),
    conflicts: conflicts.length,
    peer: peerOwner ? { pid: Number(peerOwner.pid) || 0, bootId: String(peerOwner.bootId || '') } : null,
  }
  if (peerOwner && parseTs(peerOwner.updatedAt) > parseTs(local.owner && local.owner.updatedAt)) local.owner = cloneJson(peerOwner)
  return { merged: true, conflicts }
}

// ── store 实例 ─────────────────────────────────────────────────────────────

/**
 * 建一个状态存储实例。
 *
 * @param {object} opts
 * @param {string} opts.dir - 插件私有目录(绝对路径)。空串 = 纯内存模式。
 * @param {string} [opts.bootId] - 本次进程启动标识;写进 `state.owner.bootId`(跨实例写盘检测用)。
 * @param {(e: Error) => void} [opts.onWarn] - 非致命警告出口。
 */
export function createStore(opts) {
  const o = opts || {}
  const dir = String(o.dir || '')
  const onWarn = typeof o.onWarn === 'function' ? o.onWarn : () => {}
  const enabled = dir !== ''
  const bootId = String(o.bootId || '')

  const statePath = () => path.join(dir, 'state.json')
  const lockPath = () => path.join(dir, 'state.json.lock')
  const ledgerDir = () => path.join(dir, LEDGER_FULL_DIR)
  const archiveDir = () => path.join(dir, ARCHIVE_DIR)

  let state = emptyState()
  /**
   * **三向合并的基线**(F-01):上次 load/save 成功后**磁盘上的快照**。
   * 必须是深拷贝 —— `state` 是可变对象,直接存引用会让"差分"永远为空。
   */
  let base = null
  /**
   * 外部**显式脏标记**(`markDirty`/`hasDirty`/`save({skipIfClean:true})` 的逃生入口)。
   * 真实差分由 `base` 比较得出,不依赖这个布尔;经 store 内建写 API 的变更会自动置脏。
   */
  let dirty = false
  const warned = {}
  const health = {
    ok: enabled ? null : false,
    blocked: false,
    error: enabled ? '' : 'stateStore=memory(纯内存,不落盘)',
    readError: '',
    quarantined: '',
    quarantineFailed: '',
    lastWriteAt: '',
    lastWriteBytes: 0,
    lastWriteMtimeMs: 0,
    lockFailures: 0,
    mergedSaves: 0,
    mergeConflicts: 0,
    skippedSaves: 0,
    lastSkipAt: '',
    peerActive: false,
    peerOwner: null,
    slotFixups: 0,
    slotQuarantined: 0,
    archived: 0,
    archiveError: '',
    versionFrom: STATE_VERSION,
    /** WP-09:根 key 迁移状态(空 = 本进程还没遇到迁移) */
    migration: '',
    migrationError: '',
    migrationBackup: '',
    migrationCount: 0,
    migrationSchema: ROOT_STATE_SCHEMA,
    rootMigrationPending: false,
    sweptEmpty: 0,
    sweptDead: 0,
    sweptTmp: 0,
    sweptLockTemps: 0,
    sweptSuppressed: 0,
    sweptMemory: 0,
  }

  /** 同一类警告只打一次(锁/合并冲突这类会反复发生的,不刷宿主日志)。 */
  function warnOnce(key, err) {
    if (warned[key]) return
    warned[key] = true
    onWarn(err instanceof Error ? err : new Error(String(err)))
  }

  /**
   * 解除"不落盘"锁存(修复 store sticky blocked)。
   *
   * 旧行为:`health.blocked=true` 一旦置位就再也不会复位 —— 一次**瞬时**读盘故障
   * (杀软扫描占句柄、网络盘抖动)会让本进程**永久**拒绝写盘,直到重启。
   * 锁存只对"这一轮"有效:只要读盘成功,就解除并清掉当时的错误;读失败时再置位。
   */
  function clearBlocked() {
    if (!health.blocked) return
    health.blocked = false
    health.ok = true
    health.readError = ''
    health.error = ''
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
        const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
        const token = `${process.pid} ${makeTS()} ${nonce}`
        try { fs.writeSync(fd, `${token}\n`) } catch { /* 内容只用于归属校验/排障 */ }
        return { fd, nonce, token }
      } catch (e) {
        if (!e || e.code !== 'EEXIST') { warnOnce('lock-error', e); return null }
        let mtimeMs = 0
        try { mtimeMs = fs.statSync(lockPath()).mtimeMs } catch (e2) {
          if (e2 && e2.code === 'ENOENT') continue
          warnOnce('lock-stat', e2)
          return null
        }
        if (Date.now() - mtimeMs > LOCK_STALE_MS) {
          /**
           * 陈旧锁接管(修复 TOCTOU):旧实现直接 `unlink(lock)` —— stat 与 unlink 之间
           * 真正的持有者可能刚好释放/别人刚建了新锁,于是**删掉别人的锁**。
           * 改成先原子 rename 走(谁 rename 成功谁才真正接管),再删被 rename 的那一份。
           */
          const stale = `${lockPath()}.stale-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
          const moved = renameWithRetrySync(fs, lockPath(), stale)
          if (!moved.ok) {
            // ENOENT = 别人先一步接管/释放:重来一轮即可,不算错误
            if (moved.code === 'ENOENT') continue
            warnOnce('lock-stale', moved.error)
            return null
          }
          try { fs.unlinkSync(stale) } catch { /* 清不掉也不影响锁的归属 */ }
          continue
        }
        if (Date.now() > deadline) return null
        sleepSync(Math.min(LOCK_RETRY_MS, Math.max(1, deadline - Date.now())))
      }
    }
  }

  /**
   * 释放锁:只删**自己**的锁(按随机 nonce 校验),不误删陈旧抢占后别人的锁。
   *
   * B-27(缩小 TOCTOU 窗口):顺序改成 **① 先读内容校验 nonce → ② 原子 rename 走
   * → ③ rename 后再校验一次 nonce → ④ 通过才 unlink**。
   *   · ① 对不上就**不碰**锁文件(旧实现会先把别人的锁 rename 走再放回,窗口里锁会短暂消失);
   *   · ③ 兜住"校验后、rename 前锁被接管"的残余窗口:rename 回来的若不是我们的锁,
   *     只在锁名空着时放回,绝不 unlink 别人的锁。
   */
  function releaseLock(lock) {
    if (!lock || !enabled) return
    try { fs.closeSync(lock.fd) } catch { /* ignore */ }
    const nonce = String(lock.nonce || '')
    if (nonce === '') return
    // ① 先校验:此刻锁是不是我们的?不是就完全不动它。
    let before = ''
    try { before = fs.readFileSync(lockPath(), 'utf8') } catch { return }
    if (before.indexOf(nonce) === -1) {
      warnOnce('lock-release-foreign', new Error('释放状态锁时发现锁已被别的实例接管(未删除对方的锁)'))
      return
    }
    const claimed = `${lockPath()}.release-${process.pid}-${nonce}-${Date.now().toString(36)}`
    // ② 原子 rename 走:rename 成功 = 这一份文件此刻归我们处置
    if (!renameWithRetrySync(fs, lockPath(), claimed).ok) return
    // ③ rename 后再校验一次(防"读完之后、rename 之前被接管"的极小窗口)
    let mine = false
    try {
      const text = fs.readFileSync(claimed, 'utf8')
      mine = text.indexOf(nonce) !== -1
    } catch { mine = false }
    if (mine) {
      try { fs.unlinkSync(claimed) } catch { /* ignore */ }
      return
    }
    // ④ 拿到的不是自己的锁:能放回就放回(锁名空了才放,避免覆盖新锁),否则保留改名后的文件。
    try {
      fs.statSync(lockPath())
    } catch {
      renameWithRetrySync(fs, claimed, lockPath())
      return
    }
    warnOnce('lock-release-foreign', new Error('释放状态锁时发现锁已被别的实例接管(未删除对方的锁)'))
  }

  // ── 隔离 ──────────────────────────────────────────────────────────────────
  /**
   * 内容损坏 → 隔离成 `.bad-<时间戳>` 留证。
   * **隔离失败必须锁存**:不能"隔离失败但继续以空状态写盘",那会把原始损坏文件覆盖掉。
   */
  function quarantineCorrupt(reason) {
    let quarantine = ''
    try {
      quarantine = `${statePath()}.bad-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const moved = renameWithRetrySync(fs, statePath(), quarantine)
      if (!moved.ok) throw moved.error
    } catch (e) {
      health.quarantineFailed = String((e && e.message) || e)
      health.blocked = true
      health.ok = false
      health.error = `state.json ${reason},但隔离失败(${health.quarantineFailed})—— 本进程**不落盘**以保护原文件`
      warnOnce('quarantine-failed', new Error(health.error))
      return { ok: false, quarantine: '' }
    }
    // 隔离成功 = 这一轮可以继续(按空状态);上一次"锁存"的结论随之作废
    clearBlocked()
    health.quarantined = quarantine
    health.error = `state.json ${reason}已隔离${quarantine ? `(→ ${path.basename(quarantine)})` : ''},本次以空状态继续`
    return { ok: true, quarantine }
  }

  // ── 根 key 迁移(WP-09)─────────────────────────────────────────────────────
  /**
   * 备份落点:`state.json.bak-<YYYYMMDDHHmmss>`(同一秒重名时加序号)。只算路径,不写。
   */
  function backupPathFor() {
    const stamp = makeTS().replace(/[-: ]/g, '')
    let backup = `${statePath()}.bak-${stamp}`
    for (let i = 1; ; i += 1) {
      try { fs.accessSync(backup) } catch { break }
      backup = `${statePath()}.bak-${stamp}-${i}`
      if (i > 50) break
    }
    return backup
  }

  /**
   * 迁移前备份(字节级 copy,保留原文件里的一切)。**只备份一次**:迁移成功落盘后
   * 旧键就没了,下一次 load 不会再备份。失败由调用方转成 `migration_failed`(不写盘),
   * 回执里给出**尝试写入的备份路径**。
   */
  function backupStateFile(backup) {
    fs.copyFileSync(statePath(), backup)
    return backup
  }

  /** 落盘 payload:与 save() 同一口径(已知键全写,extras 里的未知键保真写回)。 */
  function statePayload(source) {
    const payload = {}
    for (const key of Object.keys(source)) if (key !== 'extras') payload[key] = source[key]
    if (source.extras) {
      for (const key of Object.keys(source.extras)) if (!(key in payload)) payload[key] = source.extras[key]
    }
    return payload
  }

  /**
   * 原子写:`tmp → fsync → rename`(与 save() 共用;失败清掉半截临时文件并抛错)。
   * @returns {number} 写入的 utf8 字节数。
   */
  function writeStateAtomic(payload, nonce) {
    const serialized = JSON.stringify(payload, null, 1)
    const tmp = `${statePath()}.${process.pid}-${nonce}.tmp`
    try {
      const fd = fs.openSync(tmp, 'w')
      try {
        fs.writeFileSync(fd, serialized, 'utf8')
        fs.fsyncSync(fd)
      } finally {
        try { fs.closeSync(fd) } catch { /* ignore */ }
      }
      const moved = renameWithRetrySync(fs, tmp, statePath())
      if (!moved.ok) throw moved.error
      // 目录 fsync 让 rename 本身持久化;Windows 上对目录 fsync 不可用,交给 catch 吞掉(尽力而为)。
      try {
        const dirFd = fs.openSync(dir, 'r')
        try { fs.fsyncSync(dirFd) } catch { /* Windows/文件系统不支持:忽略 */ }
        finally { try { fs.closeSync(dirFd) } catch { /* ignore */ } }
      } catch { /* 目录打不开就算了 */ }
      return Buffer.byteLength(serialized, 'utf8')
    } catch (e) {
      try { fs.unlinkSync(tmp) } catch { /* 清不掉就算了,不影响主流程 */ }
      throw e
    }
  }

  /**
   * 在**已持有锁**的前提下把磁盘上的旧根 key 归一后写回。
   *
   * 顺序(失败绝不写盘):
   *   ① 备份原文件(`.bak-<ts>`);备份失败 → `migration_failed`,state.json 原样保留;
   *   ② 锁内**重读**最新磁盘内容(别的实例可能刚写过),再归一;
   *   ③ 若重读后发现已经没有旧键(别的实例已迁完)→ 不再写,直接采用磁盘那份;
   *   ④ 原子写回,平手字段:version/owner/updatedAt/schemaVersion/migratedAt。
   *
   * @param {{state:object, migrationRecords?:object[]}} disk - `readDiskState()` 的结果。
   * @param {{nonce:string}} lock - 已持有的锁(写临时文件名要用 nonce)。
   * @returns {{ok:boolean, state?:object, backupPath:string, records?:object[], error?:string, code?:string}}
   */
  function persistRootMigration(disk, lock) {
    let backupPath = ''
    try {
      if (!ensureDir()) throw new Error(`插件私有目录建不出来:${dir}`)
      backupPath = backupPathFor()
      backupStateFile(backupPath)
    } catch (e) {
      const error = `根 key 迁移前备份失败,本次**未写盘**(原文件原样保留):${String((e && e.message) || e)}`
      health.migration = 'failed'
      health.migrationError = error
      health.migrationBackup = backupPath
      warnOnce('migration-backup', new Error(error))
      return { ok: false, code: 'backup', backupPath, error }
    }
    try {
      // ② 锁内重读:以最新磁盘内容为准(别的实例可能刚写过/已迁完)
      const latest = readDiskState()
      if (latest.kind !== 'ok') {
        const error = `根 key 迁移时重读状态失败(${latest.kind}),本次**未写盘**`
        health.migration = 'failed'
        health.migrationError = error
        health.migrationBackup = backupPath
        return { ok: false, code: 'read', backupPath, error }
      }
      // ③ 已无旧键(可能是别的实例刚迁完):不重复写,也不新增迁移记录
      if (latest.migrationPending !== true) {
        health.migration = 'ok'
        health.migrationError = ''
        health.migrationBackup = backupPath
        health.migrationCount = 0
        return { ok: true, state: latest.state, backupPath, records: [], bytes: 0 }
      }
      const st = latest.state
      const at = makeTS()
      st.version = STATE_VERSION
      st.schemaVersion = ROOT_STATE_SCHEMA
      st.migratedAt = at
      st.owner = { pid: process.pid, bootId: String(st.boot || bootId || ''), updatedAt: at }
      st.updatedAt = at
      const bytes = writeStateAtomic(statePayload(st), lock.nonce)
      health.migration = 'ok'
      health.migrationError = ''
      health.migrationBackup = backupPath
      health.migrationCount = Array.isArray(latest.migrationRecords) ? latest.migrationRecords.length : 0
      return { ok: true, state: st, backupPath, records: latest.migrationRecords || [], bytes }
    } catch (e) {
      const error = `根 key 迁移写盘失败,本次**未写盘**(备份在 ${backupPath || '未生成'}):${String((e && e.message) || e)}`
      health.migration = 'failed'
      health.migrationError = error
      health.migrationBackup = backupPath
      warnOnce('migration-write', new Error(error))
      return { ok: false, code: 'write', backupPath, error }
    }
  }

  /** load() 用:自己取锁 → 迁移 → 放锁。 */
  function commitRootMigration(disk) {
    const lock = acquireLock()
    if (!lock) {
      const error = '根 key 迁移需要写锁,但获取状态锁失败 —— 本次**未写盘**,旧键仍在;稍后重试 load 即可'
      health.migration = 'failed'
      health.migrationError = error
      health.migrationBackup = ''
      warnOnce('migration-lock', new Error(error))
      return { ok: false, code: 'lock', backupPath: '', error }
    }
    try { return persistRootMigration(disk, lock) } finally { releaseLock(lock) }
  }

  // ── 读 ────────────────────────────────────────────────────────────────────
  /**
   * 读盘(load 与"写盘前重读"共用)。
   * @returns {{kind:'missing'|'ok'|'blocked'|'quarantined', state?:object}}
   *   - `blocked`:读不出来或隔离失败 → 调用方**不得落盘**;
   *   - `quarantined`:损坏已隔离,调用方按空状态继续;
   *   - `missing`:首次使用。
   */
  function readDiskState() {
    if (!enabled) return { kind: 'missing' }
    let text
    try {
      text = fs.readFileSync(statePath(), 'utf8').replace(/^\uFEFF/, '')
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) { clearBlocked(); return { kind: 'missing' } }
      health.ok = false
      health.blocked = true
      health.readError = `${(e && e.code) || 'ERR'}:${(e && e.message) || e}`
      health.error = `读取状态失败,本进程**不落盘**以保护原文件(${health.readError})`
      warnOnce('state-read-blocked', new Error(health.error))
      return { kind: 'blocked' }
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      const q = quarantineCorrupt('内容损坏')
      return q.ok ? { kind: 'quarantined' } : { kind: 'blocked' }
    }
    if (!isPlainObject(parsed)) {
      const q = quarantineCorrupt('顶层不是对象')
      return q.ok ? { kind: 'quarantined' } : { kind: 'blocked' }
    }
    const migrated = migrateState(parsed)
    health.versionFrom = migrated.from
    const extras = {}
    for (const k of Object.keys(migrated.state)) {
      if (KNOWN_TOP_KEYS.indexOf(k) !== -1 || k === 'extras') continue
      extras[k] = migrated.state[k]
      delete migrated.state[k]
    }
    const normalized = normalizeStateShape(migrated.state, (err) => {
      if (/隔离/.test(String(err && err.message))) { health.slotQuarantined += 1 } else { health.slotFixups += 1 }
      onWarn(err)
    })
    normalized.extras = Object.assign({}, extras, isPlainObject(normalized.extras) ? normalized.extras : {})
    /**
     * WP-09:读盘后立刻把旧根 key 归一到 canonicalRoot(内存态)。是否**写回磁盘**
     * 由 load()/save() 决定(先备份、失败不写盘),这样只读调用也能看到同一份槽。
     */
    const rootCanon = canonicalizeStateRoots(normalized)
    health.rootMigrationPending = rootCanon.changed
    clearBlocked()
    return {
      kind: 'ok',
      state: rootCanon.state,
      migrationPending: rootCanon.changed,
      migrationRecords: rootCanon.records,
      migrationMerged: rootCanon.merged,
    }
  }

  /** 读盘。**读失败 → 锁存**;内容损坏 → 隔离后空状态继续(隔离失败则锁存)。 */
  function load() {
    if (!enabled) return { ok: false, blocked: false, why: 'memory' }
    if (!ensureDir()) {
      health.ok = false
      health.error = `插件私有目录建不出来:${dir}`
      return { ok: false, blocked: false, why: 'mkdir' }
    }
    const disk = readDiskState()
    if (disk.kind === 'blocked') return { ok: false, blocked: true, why: 'read' }
    // 读盘成功 = 成功 load:上一次"不落盘"的锁存必须复位(store sticky blocked)
    clearBlocked()
    if (disk.kind === 'missing') {
      state = emptyState()
      base = cloneJson(state)
      dirty = false
      health.ok = true
      return { ok: true, why: 'fresh' }
    }
    if (disk.kind === 'quarantined') {
      state = emptyState()
      base = cloneJson(state)
      dirty = false
      health.ok = true
      return { ok: true, why: 'quarantined' }
    }
    /**
     * WP-09:旧根 key 迁移。**加载即迁移**(先备份,后锁内重读 + 归一 + 写回),
     * 这样 status/load/save 立刻落在同一份 canonical 槽上;迁移失败则只用内存态,
     * 回 `migration:'failed'` + 备份路径,**不写盘**。
     */
    if (disk.migrationPending === true) {
      const mig = commitRootMigration(disk)
      if (mig.ok === true) {
        state = mig.state
        base = cloneJson(state)
        dirty = false
        health.ok = true
        health.lastWriteAt = state.updatedAt || ''
        health.lastWriteBytes = Number(mig.bytes) || 0
        return {
          ok: true, why: 'migrated', migration: 'ok',
          migrationRecords: Array.isArray(mig.records) ? mig.records.length : 0,
          migrationBackup: mig.backupPath || '',
        }
      }
      state = disk.state
      base = cloneJson(state)
      dirty = false
      health.ok = true
      return {
        ok: true, why: 'migration-failed', migration: 'failed',
        migrationError: mig.error || health.migrationError,
        migrationBackup: mig.backupPath || '',
        migrationCode: mig.code || '',
      }
    }
    state = disk.state
    base = cloneJson(state)
    dirty = false
    health.ok = true
    return { ok: true, why: 'read' }
  }

  // ── 脏标记(F-16b 跨文件接口 / 外部显式逃生入口) ──────────────────────────
  /**
   * 显式标脏。**真实差分由 `base` 比较得出**;这里的布尔只是外部调用方
   * 直接改 `store.state` 后,要求下次 `save({skipIfClean:true})` 一定落盘的
   * **逃生入口**。经 store 内建写 API(pushLedger/pushArbitration/dedupeHit…)的
   * 变更会自动置脏,不需要手工调。
   */
  function markDirty() { dirty = true; return true }

  /** 每次调用都会变的"噪声字段"(读类 action 只看它们变化不算变更)。 */
  function volatileViewOf(src) {
    const copy = cloneJson(isPlainObject(src) ? src : emptyState())
    delete copy.boot
    delete copy.updatedAt
    delete copy.owner
    delete copy.lastMerge
    if (isPlainObject(copy.lifetime)) copy.lifetime = {}
    const projects = isPlainObject(copy.projects) ? copy.projects : {}
    for (const root of Object.keys(projects)) {
      const slot = projects[root]
      if (!isPlainObject(slot)) continue
      delete slot.lastSeenAt
      delete slot.lastRootOkAt
      // emptySince 是"空槽 TTL"的派生噪声:由 slotOf/save 对齐,不参与脏判定
      delete slot.emptySince
      if (isPlainObject(slot.stats)) slot.stats = {}
      // 只有元数据、没有任何内容的空槽不算"变更"(读类工具顺手 slotOf() 会建它)
      if (isEmptySlot(slot)) delete projects[root]
    }
    return copy
  }

  /** 相对基线有没有需要落盘的变更(显式脏标记或真实差分)。 */
  function hasDirty() {
    if (dirty) return true
    if (base === null) return true
    return !valEq(volatileViewOf(state), volatileViewOf(base))
  }

  /** `hasDirty()` 的别名,便于调用方沿用不同命名。 */
  function isDirty() { return hasDirty() }

  // ── 写 ────────────────────────────────────────────────────────────────────
  /**
   * 原子落盘。锁存 / 拿不到锁 / 合并读失败 → 返回 false 且**不写盘**。
   *
   * @param {{skipIfClean?: boolean}} [opts]
   *   `skipIfClean:true` 是**外部显式少写入口**:相对上次基线没有真实变更、且没有
   *   `markDirty()` 标记时跳过写盘(返回 `'skipped'`,不取锁、不做合并);
   *   有变更时与默认 save() 完全一致。默认行为不变(总是写)。
   * @returns {true|'skipped'|false}
   */
  function save(opts) {
    const options = opts || {}
    if (!enabled) return false
    if (health.blocked) {
      /**
       * 修复 store sticky blocked:锁存不是永久判决。save 先**重试读盘**,
       * 读得出来就解除锁存继续写;读不出来才如实返回 false。
       * (下面取锁后还会在锁内再读一次 —— 那一次才是合并的权威输入。)
       */
      const probe = readDiskState()
      if (probe.kind === 'blocked') {
        health.ok = false
        if (!health.error) health.error = `写盘前重读失败(${health.readError || 'unknown'}),本次**未写盘**以保护原文件`
        return false
      }
    }
    if (options.skipIfClean === true && !hasDirty()) {
      health.skippedSaves += 1
      health.lastSkipAt = makeTS()
      return 'skipped'
    }
    const lock = acquireLock()
    if (!lock) {
      health.ok = false
      health.lockFailures += 1
      health.error = '获取状态锁失败(另一实例正在写或锁不可回收),本次**未写盘**,以免覆盖磁盘上的状态'
      warnOnce('save-lock', new Error(health.error))
      return false
    }
    let tmp = ''
    try {
      if (!ensureDir()) return false
      let disk = readDiskState()
      if (disk.kind === 'blocked') {
        health.ok = false
        health.error = `写盘前重读失败(${health.readError || 'unknown'}),本次**未写盘**以保护原文件`
        return false
      }
      /**
       * WP-09:写盘前若磁盘上还有旧根 key(例如上次 load 迁移失败/另一个旧实例刚写回),
       * 先在**当前锁内**做迁移(备份 → 归一 → 写回);迁移失败则本次 save 也不写,
       * 避免把 canonical 键写进磁盘却没有备份可回滚。
       */
      if (disk.kind === 'ok' && disk.migrationPending === true) {
        const mig = persistRootMigration(disk, lock)
        if (mig.ok !== true) {
          health.ok = false
          health.error = mig.error || health.migrationError || '根 key 迁移失败,本次**未写盘**'
          return false
        }
        disk = readDiskState()
        if (disk.kind !== 'ok') {
          health.ok = false
          health.error = `根 key 迁移后重读失败(${disk.kind}),本次**未写盘**`
          return false
        }
      }
      if (disk.kind === 'ok') {
        const merged = mergeStateThreeWay(disk.state, state, base, {
          onPeer: (owner) => {
            health.peerActive = true
            health.peerOwner = owner
            warnOnce('peer-active', new Error(`检测到另一个活跃插件实例(pid=${owner.pid}, boot=${owner.bootId});本次按合并策略写回,不整份覆盖`))
          },
        })
        if (merged.merged) health.mergedSaves += 1
        if (merged.conflicts.length > 0) {
          health.mergeConflicts += merged.conflicts.length
          warnOnce('merge-conflicts', new Error(`状态合并发现 ${merged.conflicts.length} 处冲突(已保留双方数据):${merged.conflicts.slice(0, 3).join(' / ')}`))
        }
      }
      syncEmptySince()
      state.version = STATE_VERSION
      state.owner = { pid: process.pid, bootId: String(state.boot || bootId || ''), updatedAt: makeTS() }
      state.updatedAt = state.owner.updatedAt
      const payload = statePayload(state)
      tmp = `${statePath()}.${process.pid}-${lock.nonce}.tmp`
      /**
       * 原子写(修复):写临时文件 → `fsync` → close → rename。
       * 旧实现只有 `writeFileSync + rename`:操作系统可能在数据真正落盘前就完成 rename,
       * 崩溃/断电后 `state.json` 会变成 0 字节或半截 JSON(下次 load 只能隔离)。
       */
      const serializedBytes = writeStateAtomic(payload, lock.nonce)
      tmp = ''
      state.lifetime.stateSaves = (Number(state.lifetime.stateSaves) || 0) + 1
      // 基线 = 刚写进磁盘的那份(深拷贝,防止后续内存改动污染差分)
      base = cloneJson(state)
      base.lifetime.stateSaves = Number(payload.lifetime && payload.lifetime.stateSaves) || 0
      dirty = false
      health.ok = true
      health.lastWriteBytes = serializedBytes
      try { health.lastWriteMtimeMs = fs.statSync(statePath()).mtimeMs } catch { health.lastWriteMtimeMs = 0 }
      health.lastWriteAt = state.updatedAt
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

  /**
   * 落盘前把 `emptySince` 与"槽此刻空不空"对齐:非空槽清空,空槽缺就补上。
   * 槽内容可能由 relay/state-tools 绕过 `slotOf()` 直接改,所以不能只靠 slotOf 维护。
   */
  function syncEmptySince() {
    const baseProjects = isPlainObject(base) && isPlainObject(base.projects) ? base.projects : {}
    for (const key of Object.keys(state.projects)) {
      const slot = state.projects[key]
      if (!isPlainObject(slot)) continue
      const prev = baseProjects[key]
      const prevEmpty = !isPlainObject(prev) || isEmptySlot(prev)
      if (isEmptySlot(slot)) {
        // 刚由"有内容"变空 → 计时起点 = 现在;本来就空的槽保持原值(没有就用 createdAt 兜底),
        // 绝不在这里把计时器重置成 now —— 那等于"老空槽永远等不到 7 天"。
        if (!prevEmpty) slot.emptySince = makeTS()
        else if (typeof slot.emptySince !== 'string') slot.emptySince = ''
      } else if (slot.emptySince !== '' && slot.emptySince !== undefined) {
        slot.emptySince = ''
      }
    }
  }

  // ── 槽 ────────────────────────────────────────────────────────────────────
  function slotOf(root, profile) {
    // WP-09:槽的键一律 canonicalRoot —— `F:\p` / `f:\p` / `F:\p\` 落到同一个槽
    const key = canonicalRoot(root)
    if (key === '') return null
    if (!isPlainObject(state.projects[key])) {
      if (state.projects[key] !== undefined) state.projectQuarantine[key] = state.projects[key]
      state.projects[key] = newSlot()
      state.projects[key].createdAt = makeTS()
      state.projects[key].emptySince = makeTS()
      state.projects[key].project = key
    }
    const slot = state.projects[key]
    if (profile) slot.profile = String(profile)
    slot.lastSeenAt = makeTS()
    /**
     * 空槽 TTL 的计时起点(修复):只跟"空/不空"这个状态走 ——
     * 槽刚创建或刚变空时记下时间,有内容时清空。**绝不在这里无条件刷新它**:
     * 只读工具每次调用都会 slotOf(),刷新就等于"空槽 7 天回收永远不触发"。
     */
    if (isEmptySlot(slot)) {
      if (typeof slot.emptySince !== 'string' || slot.emptySince === '') slot.emptySince = makeTS()
    } else if (slot.emptySince !== '' && slot.emptySince !== undefined) {
      slot.emptySince = ''
    }
    return slot
  }

  // ── 归档 ──────────────────────────────────────────────────────────────────
  /** 被清扫/回收的记录**先归档再删**(插件私有目录,不落工作区)。 */
  function appendArchive(kind, payload) {
    if (!enabled) return false
    try {
      if (!ensureDir()) return false
      fs.mkdirSync(archiveDir(), { recursive: true })
      const line = JSON.stringify(Object.assign({
        kind, at: makeTS(), pid: process.pid, boot: String(state.boot || bootId || ''),
      }, payload || {}))
      fs.appendFileSync(path.join(archiveDir(), ARCHIVE_FILE), `${line}\n`, 'utf8')
      health.archived += 1
      return true
    } catch (e) {
      health.archiveError = String((e && e.message) || e)
      warnOnce('archive', e)
      return false
    }
  }

  // ── 清扫 ──────────────────────────────────────────────────────────────────
  /** 死槽回收:项目目录确实已删、且超 TTL → 归档后删除。 */
  function sweepDeadSlots(isDirGone) {
    const done = []
    let dropped = 0
    const now = Date.now()
    for (const key of Object.keys(state.projects)) {
      const slot = state.projects[key]
      let gone = false
      try { gone = isDirGone(key) === true } catch { gone = false }
      if (!gone) { slot.lastRootOkAt = makeTS(); continue }
      const stamp = parseTs(slot.lastSeenAt || slot.createdAt)
      if (stamp > 0 && now - stamp < DEAD_SLOT_TTL_MS) continue
      appendArchive('dead-slot', { root: key, reason: 'dir-gone', slot: compactSlotForArchive(slot) })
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
    health.sweptDead = dropped
    // 开工记忆 / 档案记忆:目录确实已删才回收,先归档
    const memory = sweepStaleMemory(isDirGone)
    health.sweptMemory = memory.activeProjects.length + memory.activeProfiles.length
    return { done, dropped, memory }
  }

  /**
   * 开工记忆(activeProjects)与档案记忆(activeProfiles)的回收:
   * 目录确实已删才回收(activeProjects 再叠加 DEAD_SLOT_TTL_MS);
   * activeProfiles 没有时间戳(写点在 feature.js),只按"目录已删且无项目槽/开工记忆"回收并如实归档。
   */
  function sweepStaleMemory(isDirGone) {
    const activeProjects = []
    const activeProfiles = []
    const now = Date.now()
    for (const key of Object.keys(state.activeProjects)) {
      let gone = false
      try { gone = isDirGone(key) === true } catch { gone = false }
      if (!gone) continue
      const rec = state.activeProjects[key] || {}
      const stamp = parseTs(rec.at || rec.since)
      if (stamp > 0 && now - stamp < DEAD_SLOT_TTL_MS) continue
      appendArchive('active-project', { root: key, reason: 'dir-gone', record: rec })
      delete state.activeProjects[key]
      activeProjects.push(key)
    }
    for (const key of Object.keys(state.activeProfiles)) {
      let gone = false
      try { gone = isDirGone(key) === true } catch { gone = false }
      if (!gone) continue
      // 只有"没有项目槽、也没有开工记忆"时才回收,避免把还在用的档案记忆清掉
      if (state.projects[key] || state.activeProjects[key]) continue
      appendArchive('active-profile', { root: key, reason: 'dir-gone', profileId: String(state.activeProfiles[key] || '') })
      delete state.activeProfiles[key]
      activeProfiles.push(key)
    }
    return { activeProjects, activeProfiles }
  }

  /** 空槽 TTL 回收(只有完全空的槽够格)。归档后删除。 */
  function sweepEmptySlots() {
    const reclaimed = []
    const now = Date.now()
    for (const key of Object.keys(state.projects)) {
      const slot = state.projects[key]
      if (!isEmptySlot(slot)) continue
      // 计时起点用 emptySince(变空/创建时刻),而不是每次 slotOf 都会刷新的 lastSeenAt;
      // 老数据没有 emptySince 时回落 createdAt(与"空槽 7 天回收"的原始意图一致)。
      const stamp = parseTs(slot.emptySince || slot.createdAt)
      if (stamp > 0 && now - stamp < SWEEP_EMPTY_TTL_MS) continue
      appendArchive('empty-slot', { root: key, reason: 'empty-ttl', slot: compactSlotForArchive(slot) })
      delete state.projects[key]
      reclaimed.push(key)
    }
    health.sweptEmpty = reclaimed.length
    return reclaimed
  }

  /**
   * 崩溃残留清扫:
   *   · `state.json.<pid>-<nonce>.tmp`(原子写的半截临时文件);
   *   · B-27:锁的临时文件 `state.json.lock.stale-*`(陈旧锁接管 rename 后没删成)、
   *     `state.json.lock.release-*`(锁释放校验失败/进程崩溃留下的)。锁文件本身绝不清。
   * 只认形状,且跳过新文件(可能正被别的进程使用;10 分钟远大于任何一次写盘窗口)。
   */
  function sweepStaleTmpFiles() {
    if (!enabled) return []
    const base = path.basename(statePath())
    const lockBase = `${base}.lock`
    const out = []
    const lockTemps = []
    let entries = []
    try { entries = fs.readdirSync(dir) } catch { return out }
    for (const name of entries) {
      const isTmp = name.startsWith(`${base}.`) && name.endsWith('.tmp')
      const isLockTemp = name.startsWith(`${lockBase}.`)
        && (name.startsWith(`${lockBase}.stale-`) || name.startsWith(`${lockBase}.release-`))
      if (!isTmp && !isLockTemp) continue
      const full = path.join(dir, name)
      try {
        const st = fs.statSync(full)
        if (Date.now() - st.mtimeMs < 10 * 60 * 1000) continue
        fs.unlinkSync(full)
        out.push(name)
        if (isLockTemp) lockTemps.push(name)
      } catch { /* 删不掉就算了 */ }
    }
    health.sweptTmp = out.length
    health.sweptLockTemps = lockTemps.length
    return out
  }

  /** deactivate 抑制记录的回收(与死槽同 TTL,目录已删)。 */
  function prunePresetSuppressed(isDirGone) {
    const out = []
    const now = Date.now()
    for (const key of Object.keys(state.presetSuppressed)) {
      const rec = state.presetSuppressed[key] || {}
      let gone = false
      try { gone = isDirGone(key) === true } catch { gone = false }
      if (!gone) continue
      const stamp = parseTs(rec.at)
      if (stamp > 0 && now - stamp < DEAD_SLOT_TTL_MS) continue
      appendArchive('preset-suppressed', { root: key, reason: 'dir-gone', record: rec })
      delete state.presetSuppressed[key]
      out.push(key)
    }
    health.sweptSuppressed = out.length
    return out
  }

  // ── 台账 ──────────────────────────────────────────────────────────────────
  /** 按 code point 截断摘要,绝不切出孤立 surrogate。 */
  function sliceCodePoints(text, max) {
    const chars = [...String(text)]
    if (chars.length <= max) return { text: String(text), truncated: false, total: chars.length }
    return { text: chars.slice(0, max).join(''), truncated: true, total: chars.length }
  }

  /**
   * 台账入库:摘要截到 `LEDGER_SUMMARY_MAX`(按 code point),**全文**转存边车。
   * 手册 §6.6:实测活宿主 23 行台账占 state.json 的 83.9%,所以正文一律不进 state.json。
   */
  function pushLedger(slot, row) {
    if (!slot) return null
    const full = String(row.summary === undefined || row.summary === null ? '' : row.summary)
    const clipped = sliceCodePoints(full, LEDGER_SUMMARY_MAX)
    // 备注也是正文(可能很长):按 code point 截到 LEDGER_NOTE_MAX,绝不切出孤立代理项。
    const note = sliceCodePoints(String(row.note === undefined || row.note === null ? '' : row.note), LEDGER_NOTE_MAX)
    const entry = {
      ts: String(row.ts || makeTS()),
      from: String(row.from || ''),
      to: String(row.to || ''),
      status: String(row.status || ''),
      note: note.text,
      summary: clipped.text,
      seq: (Number(slot.ledgerSeq) || 0) + 1,
    }
    slot.ledgerSeq = entry.seq
    if (clipped.truncated) {
      entry.summaryTruncated = true
      entry.summaryFullBytes = Buffer.byteLength(full, 'utf8')
      entry.summaryTotalChars = clipped.total
      appendLedgerFull(slot, entry, full)
    }
    if (!Array.isArray(slot.ledger)) slot.ledger = []
    slot.ledger.push(entry)
    capLedger(slot)
    dirty = true
    return entry
  }

  /** 台账全文边车。写不进去也不能影响主流程 —— 记录本身已经在 state.json 里了。 */
  function appendLedgerFull(slot, entry, full) {
    if (!enabled) return false
    try {
      if (!ensureDir()) return false
      try { fs.mkdirSync(ledgerDir(), { recursive: true }) } catch { /* ignore */ }
      // 边车文件名用 16 位 hex(修复):旧实现只取 8 位,多项目/多正文撞前 8 位时
      // 会把不同项目的台账全文合并进同一个文件。
      const name = `${hashText(String(slot.project || 'project')).slice(0, 16)}.jsonl`
      const file = path.join(ledgerDir(), name)
      let size = 0
      try { size = fs.statSync(file).size } catch { size = 0 }
      if (size > LEDGER_FULL_MAX) {
        renameWithRetrySync(fs, file, `${file}.1`)
      }
      fs.appendFileSync(file, `${JSON.stringify({ seq: entry.seq, ts: entry.ts, from: entry.from, to: entry.to, text: full })}\n`, 'utf8')
      return true
    } catch (e) { onWarn(e); return false }
  }

  // ── 仲裁队列 ──────────────────────────────────────────────────────────────
  /**
   * 入队。正文按**字节**截(不劈多字节),队列满则淘汰最早的并留痕。
   *
   * B-16:截断不能静默 —— 记录 `originalBytes` 与 `truncated:true`,让
   * `relay action=arbitrate` 的 peek/drain 明确"原文已截断,共 N 字节",
   * 而不是拿截断后的长度冒充全文(仲裁队列是正文唯一副本)。
   */
  function pushArbitration(slot, event) {
    if (!slot) return null
    const full = String(event.msg === undefined || event.msg === null ? '' : event.msg)
    const msg = sliceByBytes(full, ARBITRATION_MSG_MAX)
    const originalBytes = Buffer.byteLength(full, 'utf8')
    const storedBytes = Buffer.byteLength(msg, 'utf8')
    const truncated = originalBytes > storedBytes
    const rec = {
      ts: String(event.ts || makeTS()),
      from: String(event.from || ''),
      to: String(event.to || ''),
      reason: String(event.reason || ''),
      project: String(event.project || ''),
      msg,
      bytes: storedBytes,
      truncated,
      dropped: false,
    }
    if (truncated) rec.originalBytes = originalBytes
    slot.arbitration.push(rec)
    dirty = true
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
    if (out.length > 0) dirty = true
    return out
  }

  // ── 去重 ──────────────────────────────────────────────────────────────────
  function dedupeHit(key, nowMs, windowMs) {
    const at = state.dedupe[key]
    if (typeof at === 'number' && nowMs - at < windowMs) return true
    state.dedupe[key] = nowMs
    dirty = true
    // 顺手清掉过期的,免得这张表长成内存/文件泄漏
    for (const k of Object.keys(state.dedupe)) {
      if (nowMs - Number(state.dedupe[k] || 0) > windowMs * 4) delete state.dedupe[k]
    }
    return false
  }

  /** 投递失败后回滚去重记录(relay-tool 用):否则 60 s 内重试会被自己判成 duplicate。 */
  function dedupeClear(key) {
    const had = Object.prototype.hasOwnProperty.call(state.dedupe, key)
    delete state.dedupe[key]
    if (had) dirty = true
    return had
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
    /** 外部显式标脏的逃生入口(真实差分由 base 比较;经内建写 API 的变更会自动置脏)。 */
    markDirty,
    /** 相对上次基线有没有需要落盘的变更(不含每次调用都会变的噪声字段)。 */
    hasDirty,
    /** `hasDirty` 的别名。 */
    isDirty,
    ensureDir,
    slotOf,
    sweepDeadSlots,
    sweepEmptySlots,
    sweepStaleTmpFiles,
    sweepStaleMemory,
    prunePresetSuppressed,
    pushLedger,
    appendLedgerFull,
    pushArbitration,
    drainArbitration,
    dedupeHit,
    dedupeClear,
    isEmptySlot,
    newSlot,
    appendArchive,
    /** @deprecated 兼容入口:等价于把 diskState 三向合并进当前内存状态。 */
    mergeState: (diskState) => mergeStateThreeWay(diskState, state, base, {}),
    warnBytes: STORE_WARN_BYTES,
  }
}

/** 插件私有目录:`${DSH_HOME:-~/.dsh}/dsh-dev-workflow`。 */
export function storeDirFor(env, home) {
  const fromEnv = env && env.DSH_HOME ? String(env.DSH_HOME).trim() : ''
  if (fromEnv !== '') return path.join(fromEnv, 'dsh-dev-workflow')
  return path.join(String(home || os.homedir()), '.dsh', 'dsh-dev-workflow')
}
