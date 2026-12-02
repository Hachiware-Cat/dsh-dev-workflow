/**
 * dsh-dev-workflow — **兼容层 / 档案与预设纯函数**
 *
 * 0.1.1 (WP-20) 架构拆分后,本文件不再承载实现:
 *   · 基础纯函数(时间/哈希/裁剪/根归一/stateName)→ `lib/text.js`
 *   · 互呼协调器(等待图/熔断/仲裁提示)→ `lib/relay/coordinator.js`
 *   · 状态文档 / 需求门 / 激活门 → `lib/state/doc.js`
 *   · API 契约 lint / 发现 / 覆盖文案 → `lib/api/lint.js`
 *
 * 这里只保留:档案归一(profile model)、会话预设、技能 frontmatter 解析,
 * 以及**对旧路径的兼容转发**。所有 `import { … } from './utils.js'` 的既有调用方
 * (feature/gate/roles/store/relay-tool/state-tools/spawn-tool/api-tool/skills)
 * 一行都不用改,导入面与拆分前完全一致。
 *
 * 依赖方向(单向,无环):
 *   `constants.js` → `text.js` → { `relay/coordinator.js`, `state/doc.js`, `api/lint.js` } → 本文件
 * 本文件**不被任何子模块 import**,因此不会出现循环导入。
 */

import { parse as parseYaml } from 'yaml'

import {
  BUILTIN_PROFILES,
  DEFAULT_LEDGER_REL,
  DEFAULT_REQUIREMENT_REL,
  DEFAULT_STATE_REL,
  PERSONAS,
  PRESET_AUTO_OUTCOMES,
  PRESET_AUTO_UNJUDGED,
  PRESET_AUTO_VIAS,
  PRESET_IDS,
  RELAY_LIMIT,
  RELAY_WINDOW_MS,
  ROLE_LABELS,
  WAIT_TIMEOUT_MS,
} from './constants.js'
import { numOr } from './text.js'

/**
 * **0.3.1 写隔离(L0 + L1 + 单写者租约)**的配置归一。
 *
 * ⚠️ 导出面刻意**不新增**:`test/utils-split.test.mjs` 钉死了 utils.js 的 113+5 个
 * 具名导出;生效档位判定(`effectiveWriteIsolation`)与租约 TTL 常量放在
 * `lib/write-guard.js`,这里只把档案级 `writeIsolation` 归一进 profile。
 */
const WRITE_ISOLATION_MODES = ['warn', 'enforce']
/** 单写者租约默认 TTL:15 分钟(与 write-guard.js 的 DEFAULT_WRITE_LEASE_TTL_MS 同口径)。 */
const DEFAULT_WRITE_LEASE_TTL_MS = 15 * 60 * 1000

/** 原始配置值的可读形式(非法值保留 raw 供 status/告警点名)。 */
function rawConfigText(v) {
  if (typeof v === 'string') return v.trim()
  try {
    const json = JSON.stringify(v)
    return json === undefined ? String(v) : json
  } catch { return String(v) }
}

/** `warn` / `enforce`(大小写不敏感);其它值一律返回空串表示"非法"。 */
function writeIsolationValue(v) {
  const s = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
  return WRITE_ISOLATION_MODES.indexOf(s) !== -1 ? s : ''
}

/**
 * 档案级写隔离归一:
 *   · src 合法 → 用它;
 *   · src 非法但 base 合法 → 继承 base,并把 src 的原始值留在 `raw` 里**供告警**;
 *   · src 缺省 → base 合法用 base、base 非法回落 warn 并保留 base.raw;
 *   · src/base 都非法或缺省 → warn。
 * 输出 `{mode, raw}`:`raw` 只在**非法**时非空(合法值恒为 '')。
 */
function normalizeWriteIsolation(srcVal, baseVal) {
  const sVal = writeIsolationValue(srcVal)
  const bVal = writeIsolationValue(baseVal)
  const sRaw = sVal === '' && srcVal !== undefined && srcVal !== null ? rawConfigText(srcVal) : ''
  const bRaw = bVal === '' && baseVal !== undefined && baseVal !== null ? rawConfigText(baseVal) : ''
  if (sVal !== '') return { mode: sVal, raw: '' }
  if (sRaw !== '') return { mode: bVal || 'warn', raw: sRaw }
  if (bVal !== '') return { mode: bVal, raw: '' }
  if (bRaw !== '') return { mode: 'warn', raw: bRaw }
  return { mode: 'warn', raw: '' }
}

/** 租约 TTL:只认正有限数;缺省/脏值回落 15 分钟。 */
function writeLeaseTtlValue(...vals) {
  for (const v of vals) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return n
  }
  return DEFAULT_WRITE_LEASE_TTL_MS
}

// ── 兼容转发:旧 `../lib/utils.js` 的具名导入全部继续可用 ────────────────────

export * from './text.js'
export * from './relay/coordinator.js'
export * from './state/doc.js'
export * from './api/lint.js'

// ── profile 归一化 ──────────────────────────────────────────────────────────

/**
 * §5.2:kickoff 默认派发范围(`profile.kickoffRoles`)的唯一归一实现。
 *
 * 接受三种**原始配置值**:`'coordinator'` | `'all'` | 角色 id 数组;
 * 也接受已经归一过的对象(`{mode, roles, raw}`),好让自定义档案继承内置/上级档案。
 * 归一输出固定为 `{mode:'coordinator'|'all'|'list', roles:string[], raw:string}`:
 *   · `coordinator` → `roles=[协调者]`;
 *   · `all` → `roles=当前档案全部角色`(派发时仍会把协调者排到最前);
 *   · `list` → 只保留当前档案里真实存在的角色、去重保序;过滤后为空按非法处理。
 * 非法值(未知字符串 / 没有合法角色的数组 / 其它类型)→ 回落 `coordinator`,
 * 并把原始值放进 `raw`(空串表示合法)供调用方告警 —— 绝不静默。
 *
 * 注意:`raw` 只在**非法**时非空;合法值时恒为 `''`,调用方据此判定要不要告警。
 *
 * @param {any} value - 原始或已归一的 kickoffRoles。
 * @param {string[]} roleIds - 当前档案角色 id(按档案顺序)。
 * @param {string} coordinator - 当前档案协调者 id(缺省取 `roleIds[0]`)。
 * @returns {{mode:'coordinator'|'all'|'list', roles:string[], raw:string}}
 */
export function normalizeKickoffRoles(value, roleIds, coordinator) {
  const ids = Array.isArray(roleIds) ? roleIds.map(String) : []
  const coord = String(coordinator || ids[0] || '')
  const fallback = () => ({ mode: 'coordinator', roles: coord === '' ? [] : [coord], raw: '' })
  const rawOf = (v) => {
    if (typeof v === 'string') return v
    const json = JSON.stringify(v)
    return json === undefined ? String(v) : json
  }
  const pickList = (list) => {
    const out = []
    for (const item of list) {
      const id = typeof item === 'string' ? item.trim() : ''
      if (id !== '' && ids.indexOf(id) !== -1 && out.indexOf(id) === -1) out.push(id)
    }
    return out
  }
  if (value === undefined || value === null) return fallback()
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    if (s === 'coordinator') return fallback()
    if (s === 'all') return { mode: 'all', roles: ids.slice(), raw: '' }
    const out = fallback()
    out.raw = rawOf(value)
    return out
  }
  if (Array.isArray(value)) {
    const picked = pickList(value)
    if (picked.length > 0) return { mode: 'list', roles: picked, raw: '' }
    const out = fallback()
    out.raw = rawOf(value)
    return out
  }
  if (typeof value === 'object') {
    const mode = String(value.mode || '')
    if (mode === 'all') return { mode: 'all', roles: ids.slice(), raw: '' }
    if (mode === 'list') {
      const picked = pickList(Array.isArray(value.roles) ? value.roles : [])
      if (picked.length > 0) return { mode: 'list', roles: picked, raw: '' }
      const out = fallback()
      out.raw = rawOf(value.raw === undefined ? value : value.raw)
      return out
    }
    if (mode === 'coordinator') {
      const out = fallback()
      // 已是归一对象时把上一轮保留的非法 raw 带下去 —— 否则 profileTable 每轮
      // 重新归一都会把告警吞掉(normalizeProfile → relay kickoff 是两跳)。
      if (typeof value.raw === 'string' && value.raw !== '') out.raw = value.raw
      return out
    }
    const out = fallback()
    out.raw = rawOf(value.raw === undefined ? value : value.raw)
    return out
  }
  const out = fallback()
  out.raw = rawOf(value)
  return out
}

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
    /**
     * 需求确认门的逐角色豁免(A1 / findings-08 A1)。
     *
     * 手册把「档案里给角色写 `awaitRequirement: false`」列为需求门的四条逃生阀之一,
     * 但旧实现的白名单不复制这个键 —— 归一化后角色对象上没有它,`requirementGatedRole()`
     * 里那条 `typeof role.awaitRequirement === 'boolean'` 永远读不到,门照拦。
     * 语义:只认布尔;缺省(或写了个非布尔)时**继承 base**,都没有就是 `undefined`
     * (保持"按角色 id/只读/协调者"的旧判定,不改变任何默认行为)。
     */
    const awaitRaw = o.awaitRequirement === undefined ? pr.awaitRequirement : o.awaitRequirement
    const awaitRequirement = awaitRaw === true || awaitRaw === false ? awaitRaw : undefined
    return {
      id: rid,
      label: String(o.label || pr.label || ROLE_LABELS[rid] || rid),
      preset: String(o.preset || pr.preset || PRESET_IDS[rid] || `wf-${rid}`),
      persona: String(o.persona || pr.persona || PERSONAS[rid] || `你是 dsh-dev-workflow 的 ${rid} 角色。`),
      readonly: o.readonly === undefined ? (readonly[rid] === true || pr.readonly === true) : o.readonly === true,
      provider: o.provider ? String(o.provider) : (pr.provider || ''),
      model: o.model ? String(o.model) : (pr.model || ''),
      reasoningEffort: o.reasoningEffort ? String(o.reasoningEffort) : (pr.reasoningEffort || ''),
      awaitRequirement,
    }
  })
  const coordinator = String(src.coordinator || b.coordinator || roles[0].id)
  /**
   * §5.2 兼容开关:kickoff **未显式传 roles** 时的默认派发范围。
   * 内置档案不写这个键 = coordinator(只派协调者,保持 D-6 口径);
   * 自定义档可写 `'all'` / 角色数组恢复旧行为,写错回落 coordinator 并保留 raw 告警。
   */
  const kickoffRaw = src.kickoffRoles === undefined ? b.kickoffRoles : src.kickoffRoles
  /**
   * **写隔离档位**(0.3.1 / D-26):档案顶层 `writeIsolation='warn'|'enforce'`,默认 `warn`。
   * 非法值回落 warn(或继承 base),原始值放进 `writeIsolationRaw` 供 status/告警点名 ——
   * 绝不静默。项目级 `.active` 的 `writeIsolation=` 在 `effectiveWriteIsolation` 里覆盖本值。
   * `writeLeaseTtlMs` 同属档案顶层(默认 15 分钟)。
   */
  const writeIsolation = normalizeWriteIsolation(src.writeIsolation, b.writeIsolation)
  return {
    id,
    label: String(src.label || b.label || id),
    desc: String(src.desc || b.desc || ''),
    coordinator,
    roles,
    kickoffRoles: normalizeKickoffRoles(kickoffRaw, roleIds, coordinator),
    writeIsolation: writeIsolation.mode,
    writeIsolationRaw: writeIsolation.raw,
    writeLeaseTtlMs: writeLeaseTtlValue(src.writeLeaseTtlMs, b.writeLeaseTtlMs),
    relay: {
      // 注意:这里必须用 numOr(Number.isFinite + 显式 null 判定),不能用 `||` ——
      // `limit: 0` / `windowMs: 0` 是**显式配置**,不能被吞成默认值(修复)。
      limit: numOr(RELAY_LIMIT, src.relay && src.relay.limit, b.relay && b.relay.limit),
      windowMs: numOr(RELAY_WINDOW_MS, src.relay && src.relay.windowMs, b.relay && b.relay.windowMs),
      autoDeliver: !((src.relay && src.relay.autoDeliver === false) || (b.relay && b.relay.autoDeliver === false)),
      waitTimeoutMs: numOr(WAIT_TIMEOUT_MS, src.relay && src.relay.waitTimeoutMs, b.relay && b.relay.waitTimeoutMs),
      // D-15:ack 未确认提醒阈值(缺省由 relay 层回落 30 分钟;这里只保原始数值)
      ackTtlMs: numOr(undefined, src.relay && src.relay.ackTtlMs, b.relay && b.relay.ackTtlMs),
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
    /**
     * **自动流程引擎的档案级开关**(WP-24 / D-22):默认 `true`(不否决);
     * 只有显式 `engine: false`(本档或 base 档)才关。项目级开关是 `.active` 的
     * `engine=on`;两者同时满足才 opt-in,缺一不可。这里的值**不写任何文件**。
     */
    engine: !((src.engine === false) || (b.engine === false)),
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

// ── 技能 frontmatter 解析(供 skills.js 用) ─────────────────────────────────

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

// ── 会话预设(自动激活统计) ─────────────────────────────────────────────────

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
