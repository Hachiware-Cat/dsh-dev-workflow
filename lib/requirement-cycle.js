/**
 * dsh-dev-workflow — **需求轮次(Requirement Cycle)纯函数**。
 *
 * 问题:需求确认门原来只钉"文档指纹"。同一份需求会话里,用户可能先确认一版、
 * 让角色干完一活,再提出**新需求**(goal 变了)却复用同一份需求文档 —— 此时指纹
 * 没变,旧批准会被误当成新需求的批准,旧角色也继续按旧绑定接活。
 *
 * 口径(0.3.2 决策):
 *   · **轮次**由 `relay action=kickoff` 的 `goal` 指纹推进:goal 非空且指纹与当前轮
 *     不同 → 新一轮;同一个 goal(重试/补派)不新开;goal 为空不新开。
 *   · **批准**属于且只属于**登记那一刻的轮次**(`slot.requirement.cycleId`)。
 *     新轮开始时清空 `slot.requirement` 与 `cycle.approved*`;旧轮批准自动失效。
 *   · **绑定**记录自己属于哪一轮(`slot.roleAgents[role].cycleId`);旧轮绑定在
 *     `relay_spawn` 时自动 interrupt + 重绑,不需要 `force`。
 *   · 旧槽(本字段出现之前)一律按 **第 1 轮** 兼容;`slot.requirement` 存在时把它
 *     的 digest 视为第 1 轮已批准 —— 升级不能把已落地项目的批准作废。
 *
 * 本模块是**纯函数**:不读盘、不写盘、不依赖 Cordis/store;只有 `text.js` 的
 * 哈希/时间工具。store 负责归一/合并保真,spawn/relay/state-tools 负责门判定。
 */

import { makeTS, sha256Hex } from './text.js'

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

/** 缺省轮次 = 1(与"旧槽没有 requirementCycle"同一口径)。 */
const DEFAULT_CYCLE_ID = 1

/** 轮次 id 归一:正整数;非法/缺省 → 1。 */
function cycleIdOf(v) {
  if (v === undefined || v === null || v === '') return DEFAULT_CYCLE_ID
  const n = Number(v)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_CYCLE_ID
}

/** `now` 可以是 `makeTS()` 字符串、毫秒、Date;其它一律取当前时间。 */
function tsOf(now) {
  if (typeof now === 'string' && now.trim() !== '') return now.trim()
  if (now instanceof Date && Number.isFinite(now.getTime())) return makeTS(now.getTime())
  if (typeof now === 'number' && Number.isFinite(now)) return makeTS(now)
  return makeTS()
}

/** 时间戳宽松解析(只用于同轮次合并时判断谁更新)。 */
function parseTs(v) {
  const s = String(v === undefined || v === null ? '' : v)
  const n = Date.parse(s.replace(' ', 'T'))
  return Number.isFinite(n) ? n : 0
}

/**
 * goal 文本归一:**去首尾空白 + 折叠所有空白为一个空格**。
 * 只做这两件事 —— 不做大小写/全半角转换,免得把"不同 goal"折叠成同一个轮次。
 */
export function normalizeGoalText(goal) {
  return String(goal === undefined || goal === null ? '' : goal)
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * goal 指纹:归一后文本的 SHA-256(hex);空 goal → 空串(**不**参与新轮判定)。
 */
export function goalDigest(goal) {
  const text = normalizeGoalText(goal)
  return text === '' ? '' : sha256Hex(text)
}

/** 一个空轮次记录(每次返回新对象,避免调用方互串)。 */
export function defaultRequirementCycle() {
  return {
    id: DEFAULT_CYCLE_ID,
    goalDigest: '',
    goalText: '',
    startedAt: '',
    approvedDigest: '',
    approvedAt: '',
    approvedBy: '',
  }
}

/**
 * 批准记录(legacy `slot.requirement`)是否属于第 `id` 轮。
 * 批准没有 `cycleId`(本字段出现之前的旧记录)→ 按第 1 轮。
 */
function legacyApprovalForCycle(requirement, id) {
  if (!isPlainObject(requirement)) return null
  const digest = String(requirement.digest || '')
  if (digest === '') return null
  const apId = requirement.cycleId === undefined || requirement.cycleId === null || requirement.cycleId === ''
    ? DEFAULT_CYCLE_ID
    : Number(requirement.cycleId)
  if (!Number.isFinite(apId) || Math.floor(apId) !== id) return null
  return requirement
}

/**
 * 归一一条轮次记录。
 *
 * @param {object|null|undefined} raw - 槽里的 `requirementCycle`(可能缺失/坏形状)。
 * @param {object|null|undefined} [legacyRequirement] - 槽里的 `requirement`(旧槽兼容)。
 * @returns {{id:number,goalDigest:string,goalText:string,startedAt:string,approvedDigest:string,approvedAt:string,approvedBy:string}}
 */
export function normalizeRequirementCycle(raw, legacyRequirement) {
  const out = defaultRequirementCycle()
  if (isPlainObject(raw)) {
    out.id = cycleIdOf(raw.id)
    out.goalDigest = String(raw.goalDigest || '')
    out.goalText = normalizeGoalText(raw.goalText)
    out.startedAt = String(raw.startedAt || '')
    out.approvedDigest = String(raw.approvedDigest || '')
    out.approvedAt = String(raw.approvedAt || '')
    out.approvedBy = String(raw.approvedBy || '')
  }
  // legacy 兼容:旧槽的批准记录没有轮次字段 → 归到第 1 轮。
  const legacy = legacyApprovalForCycle(legacyRequirement, out.id)
  if (legacy && out.approvedDigest === '') {
    out.approvedDigest = String(legacy.digest || '')
    out.approvedAt = String(legacy.at || '')
    out.approvedBy = String(legacy.by || '')
  }
  return out
}

/** 当前轮次(归一后);没有 requirementCycle 的旧槽 → 第 1 轮。 */
export function cycleOf(slot) {
  const s = isPlainObject(slot) ? slot : {}
  return normalizeRequirementCycle(s.requirementCycle, s.requirement)
}

/**
 * 按 goal 推进/初始化轮次(**就地**改 `slot`)。
 *
 *   · 无 `requirementCycle` → 建第 1 轮(goal 可为空);旧 `slot.requirement` 的
 *     digest/at 填进 `approved*`(升级不失效)。
 *   · `goal` 为空 → 不动轮次,`changed:false`。
 *   · goal 指纹与当前轮相同 → `changed:false`(重试/补派不打断旧角色)。
 *   · 不同 → `id + 1`,写入新 goal/startedAt,**清空批准**
 *     (`slot.requirement = null`、`approved* = ''`);`requirementHistory` 保留。
 *
 * @param {object} slot - 项目槽(会被就地修改)。
 * @param {string} goal - 本次 kickoff 的一句话需求。
 * @param {string|number|Date} [now] - 注入时钟(测试用)。
 * @returns {{changed:boolean, id:number, goalDigest:string, cycle:object}}
 */
export function ensureRequirementCycle(slot, goal, now) {
  if (!isPlainObject(slot)) {
    return { changed: false, id: DEFAULT_CYCLE_ID, goalDigest: '', cycle: defaultRequirementCycle() }
  }
  const ts = tsOf(now)
  const g = goalDigest(goal)
  const text = normalizeGoalText(goal)

  if (!isPlainObject(slot.requirementCycle)) {
    const legacy = isPlainObject(slot.requirement) ? slot.requirement : null
    const cycle = normalizeRequirementCycle(null, legacy)
    cycle.goalDigest = g
    cycle.goalText = text
    cycle.startedAt = ts
    slot.requirementCycle = cycle
    return { changed: true, id: cycle.id, goalDigest: g, cycle: cycleOf(slot) }
  }

  const current = cycleOf(slot)
  if (g === '') {
    return { changed: false, id: current.id, goalDigest: current.goalDigest, cycle: current }
  }
  if (g === current.goalDigest) {
    return { changed: false, id: current.id, goalDigest: current.goalDigest, cycle: current }
  }
  // 新需求:开新轮,旧批准作废(requirementHistory 保留作审计)
  const next = defaultRequirementCycle()
  next.id = current.id + 1
  next.goalDigest = g
  next.goalText = text
  next.startedAt = ts
  slot.requirementCycle = next
  slot.requirement = null
  return { changed: true, id: next.id, goalDigest: g, cycle: cycleOf(slot) }
}

/**
 * 插件侧批准记录是否登记在 `cycleId` 这一轮(调用方还要自行比对 digest)。
 * 注意:没有 `slot.requirement`(批准来自状态文档机读标记的恢复)时返回 false ——
 * 由 `approvalCoversCycle()` 统一处理"恢复标记"的特例。
 */
export function approvalMatchesCycle(slot, cycleId) {
  const s = isPlainObject(slot) ? slot : {}
  const ap = s.requirement
  if (!isPlainObject(ap)) return false
  const want = cycleIdOf(cycleId)
  const apId = ap.cycleId === undefined || ap.cycleId === null || ap.cycleId === ''
    ? DEFAULT_CYCLE_ID
    : Number(ap.cycleId)
  if (!Number.isFinite(apId)) return false
  return Math.floor(apId) === want
}

/**
 * 门判定的统一口径:当前批准是否**覆盖**当前轮次。
 *
 *   · 插件侧有批准记录 → 只认 `requirement.cycleId === 当前轮`;
 *   · 没有插件侧记录、但门从状态文档机读标记恢复了批准(`decision.restored`)→
 *     **只有第 1 轮**接受(升级/丢槽自愈);第 2 轮起不能再凭旧标记复活旧批准。
 *
 * @param {object} slot - 项目槽。
 * @param {number} cycleId - 当前轮次。
 * @param {{restored?:boolean}} [opts] - `evaluateRequirement()` 的恢复标记。
 */
export function approvalCoversCycle(slot, cycleId, opts) {
  const s = isPlainObject(slot) ? slot : {}
  if (isPlainObject(s.requirement)) return approvalMatchesCycle(s, cycleId)
  const o = opts || {}
  return cycleIdOf(cycleId) === DEFAULT_CYCLE_ID && o.restored === true
}

/** 角色绑定属于哪一轮(缺省 → 第 1 轮,旧绑定兼容)。 */
export function bindingCycleId(rec) {
  if (!isPlainObject(rec)) return DEFAULT_CYCLE_ID
  return cycleIdOf(rec.cycleId)
}

/**
 * 回执/文案用的轮次标签(如 `第2轮`)。
 * 接受槽、轮次记录、id 三种形状 —— 调用方不必先 `cycleOf`。
 */
export function cycleLabel(v) {
  let id = DEFAULT_CYCLE_ID
  if (typeof v === 'number') id = cycleIdOf(v)
  else if (typeof v === 'string' && Number.isFinite(Number(v))) id = cycleIdOf(v)
  else if (isPlainObject(v)) {
    id = (isPlainObject(v.requirementCycle) || 'requirement' in v || 'roleAgents' in v)
      ? cycleOf(v).id
      : cycleIdOf(v.id)
  }
  return `第${id}轮`
}

/**
 * 批准不属于当前轮时的统一文案(spawn / relay / state-tools 共用,避免三处漂移)。
 *
 * @param {{cycleId?:number,digestWas?:string,digestNow?:string}} info
 */
export function cycleChangedText(info) {
  const i = info || {}
  const id = cycleIdOf(i.cycleId)
  const shot = (h) => String(h || '').slice(0, 12)
  return `需求确认:**批准属于上一轮**(当前为第 ${id} 轮;旧批准指纹 ${shot(i.digestWas) || '(无)'}…,`
    + `当前文档 ${shot(i.digestNow) || '(无)'}…) —— 新需求必须重新确认(workflow_state action=approve),`
    + '旧轮批准不再对当前轮生效'
}

/**
 * 槽内 `requirementCycle` 的合并策略(store 三向合并用):
 *   · `id` 大者胜出(新轮一定覆盖旧轮);
 *   · 同 id 取 `updatedAt`/`approvedAt`/`startedAt` 较新者;同时间取"批准/目标信息更全"者;
 *   · 同 id 两侧批准指纹不同 → 保留判定胜者并标 `conflict`(不静默丢)。
 * 空字段从败者补齐(同轮内信息互补;轮次未被清空时不会"复活"已作废的批准)。
 *
 * @returns {{record:object|null, conflict:boolean}}
 */
export function mergeRequirementCycle(local, disk) {
  const l = isPlainObject(local) ? normalizeRequirementCycle(local, null) : null
  const d = isPlainObject(disk) ? normalizeRequirementCycle(disk, null) : null
  if (!l) return { record: d, conflict: false }
  if (!d) return { record: l, conflict: false }
  if (d.id > l.id) return { record: d, conflict: false }
  if (l.id > d.id) return { record: l, conflict: false }

  const atOf = (raw, rec) => Math.max(
    parseTs(isPlainObject(raw) ? raw.updatedAt : ''),
    parseTs(rec.approvedAt),
    parseTs(rec.startedAt),
  )
  const fullness = (rec) => (rec.approvedDigest !== '' ? 2 : 0)
    + (rec.goalDigest !== '' ? 1 : 0)
    + (rec.goalText !== '' ? 1 : 0)
  const lAt = atOf(local, l)
  const dAt = atOf(disk, d)
  let winner = l
  let loser = d
  if (dAt !== lAt) {
    if (dAt > lAt) { winner = d; loser = l }
  } else if (fullness(d) > fullness(l)) {
    winner = d; loser = l
  }
  const merged = Object.assign({}, winner)
  if (merged.approvedDigest === '' && loser.approvedDigest !== '') {
    merged.approvedDigest = loser.approvedDigest
    merged.approvedAt = merged.approvedAt || loser.approvedAt
    merged.approvedBy = merged.approvedBy || loser.approvedBy
  }
  if (merged.goalDigest === '' && loser.goalDigest !== '') {
    merged.goalDigest = loser.goalDigest
    merged.goalText = merged.goalText || loser.goalText
    merged.startedAt = merged.startedAt || loser.startedAt
  }
  const conflict = !!(l.approvedDigest !== '' && d.approvedDigest !== '' && l.approvedDigest !== d.approvedDigest)
  return { record: merged, conflict }
}
