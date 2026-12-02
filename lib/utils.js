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
  TEAM_NOTES,
  READONLY_ALLOW,
  READONLY_DENY,
  READONLY_WRITE_GRANTS,
  READONLY_GUARD_DENY,
  BUILTIN_PROFILES,
  ROLE_SKILLS,
  BOOTSTRAP_SKILLS,
  ROLE_SKILL_RANK,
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

/**
 * 稳定哈希(**SHA-256** 的完整 hex)。
 *
 * 事故教训:这里原来是 32 位 djb2(`h*33 ^ charCode`)。它被当成"去重键 / 文件名
 * 前缀"用,但 32 位空间**碰撞敏感** —— 不同正文一旦撞值,`store.dedupeHit` 会在
 * 60 s 窗口内把两条不同消息判成"重复"而**不投递**;`store` 的台账边车文件名取
 * 前 8 个 hex,多项目碰撞会把全文合并进一个文件。换成 sha256 后调用点一处不用改
 * (`relay-tool` 的 dedupe key、`store` 的边车文件名仍原样使用)。
 *
 * @param {any} text - 待哈希内容(按 `String()` 归一)。
 * @returns {string} 64 位小写 hex。
 */
export function hashText(text) {
  return sha256Hex(text)
}

/**
 * 需求文档指纹前的**文本归一**:剥开头 BOM、CRLF → LF,其余字符一律不动。
 *
 * 事故教训:需求门比较的是需求文档的 SHA256;Windows 编辑器改一次换行风格
 * (CRLF ↔ LF)或保存时加/去 BOM,指纹就变 → 门误判 `drifted`、白让用户再确认
 * 一次(方向安全,但纯属噪声)。归一放在**指纹计算前**,不改变文档本身。
 *
 * "其余字符不动"是刻意的:不 trim、不合并空行、不做全角/半角转换 —— 归一规则
 * 越少,越不会掩盖真实的文档改动。只剥**开头一个** BOM(与 `store.js` 读
 * state.json 的口径一致),正文中间的 U+FEFF 是真实字符,保留。
 *
 * @param {any} text - 文档原文。
 * @returns {string} 归一后的文本(gate.js 用它算需求指纹)。
 */
export function normalizeDocText(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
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
 * 深度剪掉 `undefined` 值的键/项,并把返回值收拾成**宿主能接受的 lossless JSON**
 * (注册口 `feature.js` 对所有工具返回值统一过这一道)。
 *
 * **为什么必须剪**:宿主对工具返回值跑的是 `snapshotJsonValue`
 * (`packages/util/values`:逐键走查,`typeof current !== 'object'` 即 `return undefined`),
 * 结果是 `undefined` 值**当场判整个工具调用失败** ——
 * `tool "relay" returned invalid output: value is not lossless JSON`。
 * 注意它**不是** `JSON.stringify` 那种"多余键被静默忽略":一次
 * `timedOut: undefined` 就能把整份 status 面板打成错误。
 *
 * `JSON.stringify` 对**对象键**上的 undefined 也是丢键,所以剪掉它们对模型看到的
 * 内容零改动;但**数组项**不能照搬这个类比 —— 直接 `map()` 会把 `[1, undefined]`
 * 变成"含 undefined 洞的数组",宿主照样拒收。这里按数组语义**过滤**掉 undefined
 * 项(用 null 顶替会凭空多一个元素、改变长度语义,同样不是无损)。
 *
 * 兜底范围(与宿主 `snapshotJsonValue` 的判据对齐):
 *   · `NaN`/`Infinity` → `null`、`-0` → `0`(与 `JSON.stringify` 的输出完全一致,
 *     模型看到的内容零变化;原样放行则宿主判 not-lossless、整次调用失败);
 *   · 循环引用 → 该处换成 `null`(祖先 Set 检测)。不处理会无限递归**栈溢出**,
 *     把"到底哪个值有环"的真因埋成 RangeError;
 *   · 非纯对象(Date/Map/Set/类实例)→ **显式抛错**。宿主本来也会判失败,这里至少
 *     把"哪个值不是纯对象"说清楚,而不是让模型对着 not-lossless JSON 猜;
 *   · `BigInt`/`symbol`/`function` → 显式抛错(JSON 无法无损表示,静默改值更危险)。
 *
 * 不碰:`null`、字符串/布尔、纯对象与数组的**形状**(返回新对象,不修改原对象)。
 *
 * @param {any} value - 要被剪的值(工具返回值)。
 * @param {Set<any>} [ancestors] - 内部递归用的祖先集合(调用方不要传)。
 * @returns {any} 剪过的新值(纯函数,不改原对象)。
 */
export function pruneUndefined(value, ancestors) {
  const stack = ancestors instanceof Set ? ancestors : new Set()
  if (value === null) return value
  const t = typeof value
  if (t === 'undefined') return undefined
  if (t === 'boolean' || t === 'string') return value
  if (t === 'number') {
    // JSON.stringify(NaN/Infinity) === 'null'、JSON.stringify(-0) === '0' —— 对齐它,
    // 模型看到的内容零改动,同时不再让宿主判 not-lossless。
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (t === 'bigint') throw new TypeError('pruneUndefined: 工具返回值里有 BigInt(JSON 无法无损表示,请在工具里转成 string/number)')
  if (t === 'symbol' || t === 'function') throw new TypeError(`pruneUndefined: 工具返回值里有 ${t}(JSON 无法无损表示)`)
  if (Array.isArray(value)) {
    if (stack.has(value)) return null
    stack.add(value)
    const out = []
    for (const v of value) {
      const p = pruneUndefined(v, stack)
      if (p === undefined) continue
      out.push(p)
    }
    stack.delete(value)
    return out
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== null && proto !== Object.prototype) {
    const ctor = proto && proto.constructor
    const name = String((ctor && ctor.name) || '未知类型')
    throw new TypeError(`pruneUndefined: 工具返回值里有非纯对象 ${name}(Date/Map/Set/类实例等,宿主 snapshotJsonValue 会拒绝整次调用;请先在工具里转成纯对象/数组)`)
  }
  if (stack.has(value)) return null
  stack.add(value)
  const out = {}
  for (const k of Object.keys(value)) {
    if (value[k] === undefined) continue
    const p = pruneUndefined(value[k], stack)
    if (p === undefined) continue
    out[k] = p
  }
  stack.delete(value)
  return out
}

export function extractRelayMarks(text) {
  const all = extractRelayMarksAll(text)
  if (!all) return null
  const last = all[all.length - 1]
  return { to: last.to, msg: last.msg }
}

/**
 * 解析回答末尾的 `@relay:` 标记(数组形状;实际最多一条)。
 *
 * 修复口径:只认**最后一个非空行**,且只认这一行里的**第一个** `@relay:` 标记。
 *   · 正文里出现的 `@relay:`(引用、示例、历史回答)一律不算 —— 旧实现会把末行
 *     按空白拆成多条,一段引用就能凭空多投几次,甚至投给正文里点名的角色;
 *   · 末行之后的空行不影响(取最后一个**非空**行);
 *   · CR-only 文件也要能分行(与 parseActive 的换行口径一致)。
 *
 * @param {string} text - 回答正文。
 * @returns {Array<{to:string, msg:string}>|null} 解析出的标记(0 或 1 条),没有则 null。
 */
export function extractRelayMarksAll(text) {
  if (!text || typeof text !== 'string') return null
  const lines = text.split(/\r\n|\r|\n/).filter((ln) => ln.trim() !== '')
  if (lines.length === 0) return null
  const one = MARK_RE.exec(lines[lines.length - 1])
  if (!one) return null
  if (!/^[a-z][a-z0-9_-]*$/.test(one[1])) return null
  // 同一个末行里若还写了别的 @relay:,那是**正文文本**,不解析成第二条互呼。
  return [{ to: one[1], msg: String(one[2] === undefined || one[2] === null ? '' : one[2]).trim() }]
}

export function finish(parts, status, note, extra) {
  const out = { status, note, attempts: parts.slice() }
  if (extra) for (const k of Object.keys(extra)) out[k] = extra[k]
  return out
}

export function arbitrateHint(who, coordinatorRole) {
  const coordRole = String(coordinatorRole || '')
  // M-10:熔断是**节流**不是惩罚。阈值来自档案 `relay.limit`(默认 8,review 12),
  // 文案必须给出"取回后继续"的出路,不能让人以为踩了红线要等惩罚结束。
  const throttle = '这是**节流**,不是惩罚 —— 协调者 drain 后直接继续'
  if (who === MAIN_SESSION_ROLE || (coordRole !== '' && who === coordRole)) {
    return `用 relay action=arbitrate 可取回原文;${throttle}`
  }
  return `原文在仲裁队列里,但取回动作**只放行协调者 @${coordRole || '(未配置)'} 或调度者** —— 请让 @${coordRole || '调度者'} 调 relay action=arbitrate 取回;${throttle}`
}

// ── 项目根归一 / stateName 消毒(WP-09)──────────────────────────────────────

/**
 * **项目根的唯一归一函数**(B-19)。
 *
 * 同一个目录的不同写法(`F:\p` / `f:\p` / `F:\p\` / `F:/p`)必须得到**同一个 key**,
 * 否则项目槽 / 等待图 / 台账 / 熔断桶会各记一份,而磁盘上的文件其实是同一份。
 *
 * 口径:
 *   1. `path.resolve` —— 相对路径按当前进程 cwd 补全,`.`/`..` 被解析;
 *   2. 反斜杠统一成正斜杠(与 state.json 既有键口径一致);
 *   3. Windows 盘符小写(只动盘符,**不整体小写** —— 大小写敏感文件系统上其余段有意义);
 *   4. 去尾斜杠;但文件系统根保留一个(`c:/`、`/`)。
 *
 * 空值(含纯空白)返回空串 —— 调用方据此回"没有项目根",绝不含糊成一个目录。
 *
 * @param {any} root - 原始项目根(可带尾斜杠/反斜杠/大写盘符/相对路径)。
 * @returns {string} 归一后的项目根;空值返回 `''`。
 */
export function canonicalRoot(root) {
  const raw = String(root === undefined || root === null ? '' : root).trim()
  if (raw === '') return ''
  let p
  try { p = path.resolve(raw) } catch { p = raw }
  p = p.replace(/\\/g, '/')
  // 盘符小写:只在 `X:` / `X:/` 形态上动手,不误伤 `c:` 出现在中间的普通名字。
  p = p.replace(/^([A-Za-z]):/, (m, c) => `${c.toLowerCase()}:`)
  const trimmed = p.replace(/\/+$/, '')
  // 文件系统根:POSIX `/`;Windows 盘符根 `c:/`。
  if (trimmed === '') return '/'
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}/`
  return trimmed
}

/** stateName 的长度上限(按 code point 计,与旧 state-tools 口径一致)。 */
export const STATE_NAME_MAX = 60
/** 占位写法:与"没传"等价,不能当成文件名片段。 */
const STATE_NAME_PLACEHOLDERS = ['-', '--', '(空)', '无']
/** Windows 非法文件名字符 + 控制字符/行分隔符(一律替换成 `-`,不进入文件名)。 */
const STATE_NAME_INVALID_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029:*?"<>|]+/g

/**
 * 占位写法(`-` / `(空)` / `无` / `none`)与"没传"等价 —— 回执里也不能把它当需求名。
 * `state-tools` 原先各自实现一份,现在统一走这里(WP-09)。
 */
export function isBlankStateNameToken(v) {
  const s = String(v === undefined || v === null ? '' : v).trim()
  if (s === '') return true
  return STATE_NAME_PLACEHOLDERS.indexOf(s) !== -1 || s.toLowerCase() === 'none'
}

/**
 * **stateName 的唯一消毒实现**(B-20 / WP-09)。`state-tools` / `gate` / `utils` 三套旧实现
 * 口径不一(`a..b` 被 gate 折叠成 `a.b`,与 `a.b` 撞同一个文件;回执里的名字也不是实际文件名),
 * 现在只剩这一份。
 *
 * 分两档处理:
 *   · **路径语义**(硬拒绝,`name:''`):含 `/`、`\`;以盘符 `X:` 开头;以 `.` 开头/结尾
 *     或整个都是点。这些一旦放进文件名就可能穿越目录或被 Windows 静默改写 → 回落默认文件名。
 *   · **非法字符**(替换):控制字符、Windows 保留字符 `: * ? " < > |` 换成 `-`;
 *     连续空白折叠成一个空格;按 code point 截到 60。
 *   · **点不折叠**:`a..b` 与 `a.b` 保持为两个不同文件名 —— 这是 B-20 的碰撞点。
 *
 * `changed:false` 且 `ok:true` = 原样可用;`changed:true` = 名字被替换/截断;
 * `ok:false` = 名字被改过或非法(回执必须点名,不能再静默回落)。
 *
 * @param {any} name - 需求名 / `.active` 的 `stateName=` / 工具参数。
 * @returns {{name:string, changed:boolean, ok:boolean, raw:string, reason:string}}
 *   `reason`: `''` | `blank` | `placeholder` | `path` | `dots` | `chars` | `length`
 */
export function sanitizeStateName(name) {
  const raw = String(name === undefined || name === null ? '' : name)
  const trimmed = raw.trim()
  const out = { name: '', changed: false, ok: true, raw, reason: '' }
  if (trimmed === '') { out.reason = 'blank'; return out }
  if (isBlankStateNameToken(trimmed)) {
    out.changed = true
    out.ok = false
    out.reason = 'placeholder'
    return out
  }
  // 路径语义:硬拒绝(绝不带着分隔符/盘符/点边界去拼路径 —— P2-8 的边界)
  if (/[\\/]/.test(trimmed)) {
    out.changed = true
    out.ok = false
    out.reason = 'path'
    return out
  }
  if (/^[A-Za-z]:/.test(trimmed)) {
    out.changed = true
    out.ok = false
    out.reason = 'path'
    return out
  }
  if (/^\./.test(trimmed) || /\.$/.test(trimmed)) {
    out.changed = true
    out.ok = false
    out.reason = 'dots'
    return out
  }
  // 非法字符替换 + 空白折叠
  let s = trimmed.replace(STATE_NAME_INVALID_CHARS, '-')
  s = s.replace(/\s+/g, ' ').trim()
  if (s === '' || /^[-]+$/.test(s)) {
    // 全是非法字符替换出来的占位:按"没给名字"处理
    out.changed = true
    out.ok = false
    out.reason = 'placeholder'
    return out
  }
  // 长度上限按 code point(不劈 emoji)
  const chars = [...s]
  if (chars.length > STATE_NAME_MAX) s = chars.slice(0, STATE_NAME_MAX).join('')
  out.name = s
  out.changed = s !== trimmed
  out.ok = !out.changed
  if (out.changed) out.reason = chars.length > STATE_NAME_MAX ? 'length' : 'chars'
  return out
}

/**
 * 需求名 → **安全的文件名片段**(状态文档 `流程状态-<需求名>.md` 用)。
 * 旧调用点(以及 `withStateName` / 验收测试)按**字符串**使用 —— 保留这个包装,
 * 判定全部走 `sanitizeStateName` 的唯一实现。
 *
 * @param {any} name - 需求名 / stateName。
 * @returns {string} 安全片段;非法或为空时返回 `''`(调用方回落默认文件名)。
 */
export function safeStateName(name) {
  return sanitizeStateName(name).name
}

/**
 * 把 `stateName` 拼进状态文件基名;**`safeStateName` 判非法时回落基名本身**
 * (绝不带着 `..`/路径分隔符去拼路径 —— 这是 P2-8 的读侧与写指引侧边界)。
 */
export function withStateName(base, nm) {
  const s = String(base || '')
  const name = safeStateName(nm)
  if (name === '') return s
  if (s.includes('流程状态')) return s.replace(/流程状态/, `流程状态-${name}`)
  const ext = path.extname(s)
  return ext ? `${s.slice(0, -ext.length)}-${name}${ext}` : `${s}-${name}`
}

// ── profile 归一化 ──────────────────────────────────────────────────────────

/**
 * 数值配置取第一个**有效数**,都没有才回落默认值。
 *
 * 修复:旧实现用 `||` 串联 —— `limit: 0`(显式关掉熔断/窗口)会被当成空值回落成默认
 * 的 5/600000,"写 0 不生效"且没有任何提示。这里用 `Number.isFinite` 判定并**保留 0**;
 * `null`/`undefined`/空串/非数值仍然回落(配置脏值不该改变默认行为)。
 *
 * @param {number} dflt - 默认值。
 * @param {...any} vals - 由近及远的候选值(显式配置在前,档案 base 在后)。
 * @returns {number} 第一个有效数,或默认值。
 */
function numOr(dflt, ...vals) {
  for (const v of vals) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return dflt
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
  return {
    id,
    label: String(src.label || b.label || id),
    desc: String(src.desc || b.desc || ''),
    coordinator: String(src.coordinator || b.coordinator || roles[0].id),
    roles,
    relay: {
      // 注意:这里必须用 numOr(Number.isFinite + 显式 null 判定),不能用 `||` ——
      // `limit: 0` / `windowMs: 0` 是**显式配置**,不能被吞成默认值(修复)。
      limit: numOr(RELAY_LIMIT, src.relay && src.relay.limit, b.relay && b.relay.limit),
      windowMs: numOr(RELAY_WINDOW_MS, src.relay && src.relay.windowMs, b.relay && b.relay.windowMs),
      autoDeliver: !((src.relay && src.relay.autoDeliver === false) || (b.relay && b.relay.autoDeliver === false)),
      waitTimeoutMs: numOr(WAIT_TIMEOUT_MS, src.relay && src.relay.waitTimeoutMs, b.relay && b.relay.waitTimeoutMs),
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

/**
 * **只读**扫描等待图里的环(A-01 / M-07)。
 *
 * 背景:`checkDeadlock` 是"边触发"的 —— 只有空闲方新建边时才判一次;三向合并
 * 可能把两个进程各自新增的边合成 `A→B, B→A`,而环两端都在 busy 时**永远**不会
 * 再触发检测,环会无症状活到超时。`relay action=status` 用本函数做一次全图扫描,
 * 只报告、不释放、不写盘(释放仍走 `release` / `cleanup`)。
 *
 * 口径与 `RelayCoordinator.checkDeadlock` 一致:
 *   · 每个节点最多一条出边(单等待位);
 *   · 指向主会话的边是"等调度者拍板"的终点,不是环;
 *   · 自环(`a→a`)也算环(正常 send 已拦 `self_send`,但合并可能造出来)。
 *
 * @param {object} waiting - `{ [role]: targetRole }` 的等待图。
 * @returns {string[][]} 每个环按遍历顺序给出角色 id(已轮转成字典序最小者开头);
 *   没有环时返回 `[]`。不修改入参。
 */
export function findWaitCycles(waiting) {
  const graph = waiting && typeof waiting === 'object' ? waiting : {}
  const done = new Set()
  const cycles = []
  for (const start of Object.keys(graph)) {
    if (start === MAIN_SESSION_ROLE || done.has(start)) continue
    const path = []
    const at = new Map()
    let cur = start
    while (cur !== '' && cur !== MAIN_SESSION_ROLE && Object.prototype.hasOwnProperty.call(graph, cur)) {
      if (done.has(cur)) break
      if (at.has(cur)) {
        const cyc = path.slice(at.get(cur))
        if (cyc.length > 0) cycles.push(canonicalCycle(cyc))
        break
      }
      at.set(cur, path.length)
      path.push(cur)
      const nxt = graph[cur]
      cur = nxt === undefined || nxt === null ? '' : String(nxt)
    }
    for (const node of path) done.add(node)
  }
  // 稳定输出:按环成员的字典序排序,便于断言/渲染对比
  cycles.sort((a, b) => a.join('\u0000').localeCompare(b.join('\u0000')))
  return cycles
}

/** 把环轮转成"字典序最小的角色开头",让同一环只有一种写法。 */
function canonicalCycle(roles) {
  if (roles.length <= 1) return roles.slice()
  let best = 0
  for (let i = 1; i < roles.length; i += 1) {
    if (String(roles[i]) < String(roles[best])) best = i
  }
  return roles.slice(best).concat(roles.slice(0, best))
}

export class RelayCoordinator {
  constructor(limit, windowMs) {
    this.waiting = {}
    this.waitMeta = {}
    this.relayTs = {}
    /**
     * 刚因**超时**释放的等待边(只在进程内,不落盘):
     * `{ [role]: { to, at } }`。目标在超时后才回覆时,按"回覆"处理 ——
     * 投递不建立新等待边,也不把提问方变成新的等待者(B-04 的第二半)。
     * 不持久化:重启后丢这条线索最多让一次回覆退化成普通转发,不会伪造等待。
     */
    this.timedOut = {}
    // 显式 0 必须生效(修复):旧实现 `Number(x) || 默认值` 会把 limit=0 / windowMs=0 吞掉。
    this.limit = numOr(RELAY_LIMIT, limit)
    this.windowMs = numOr(RELAY_WINDOW_MS, windowMs)
    /**
     * 能力探测位(F-06 dry-run 接口约定)。
     *
     * relay 层要在**不产生任何副作用**的前提下判"这次互呼会不会 busy/limit/deadlock",
     * 用来实现 `noDeliver` / `档案 autoDeliver:false` 的干跑。老版本 Coordinator 没有
     * 这个能力,relay 侧会先探测 `supportsDryRun === true` 再用 `tryRelay(...,{dryRun:true})`
     * 或 `preview()`;探测不到时它会用本地等价实现兜底 —— 所以这两个标志是稳定接口的一部分。
     */
    this.supportsDryRun = true
    this.supportsPreview = true
  }

  checkDeadlock(from, to) {
    let cur = to
    const seen = new Set()
    while (Object.prototype.hasOwnProperty.call(this.waiting, cur)) {
      if (seen.has(cur)) return false
      seen.add(cur)
      cur = this.waiting[cur]
      // 主会话不持有等待边,链尾到主会话是"等调度者拍板",不是环。
      if (cur === MAIN_SESSION_ROLE) return false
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

  /** 记下"这条边是超时释放的",供超时后的回覆按 reply 处理(进程内)。 */
  markTimedOut(role, to) {
    const r = String(role || '')
    if (r === '') return false
    this.timedOut[r] = { to: String(to || ''), at: Date.now() }
    return true
  }

  /** `role` 刚超时释放的边是不是在等 `from`?(是 → 本次回覆按 reply 处理) */
  timedOutFor(role, from) {
    const e = this.timedOut[String(role || '')]
    if (!e) return false
    return String(e.to || '') === String(from || '')
  }

  clearTimedOut(role) {
    delete this.timedOut[String(role || '')]
  }

  markWait(from, to, msg) {
    this.waiting[from] = to
    // 按 **code point** 截 120,不切出孤立代理项(修复:旧实现 slice 按 UTF-16 code unit,
    // 第 120 个位置正好落在 emoji 中间时会留下半个字符)。
    const chars = [...String(msg === undefined || msg === null ? '' : msg)]
    const clipped = chars.length > 120 ? chars.slice(0, 120).join('') : chars.join('')
    this.waitMeta[from] = { to, ts: makeTS(), since: Date.now(), msg: clipped }
  }

  /**
   * **只读**窗口计数:与 `windowCheck` 同一口径,但**不修剪、不创建** `relayTs` 条目。
   * dry-run 判定必须零副作用,不能为了数一个数就把空数组写进状态快照。
   * @returns {{ok:boolean, used:number, key:string}} 是否还可发、已用次数、分桶键。
   */
  windowUsed(from, to, project) {
    const key = `${from}\u0000${to}\u0000${project}`
    const dq = this.relayTs[key]
    if (!Array.isArray(dq)) return { ok: this.limit > 0, used: 0, key }
    const now = Date.now()
    const used = dq.filter((stamp) => now - stamp <= this.windowMs).length
    return { ok: used < this.limit, used, key }
  }

  /**
   * **只读**地算出"若此刻拆环,`breakWaitChain(from,to)` 会清掉哪些节点"。
   * 与 `breakWaitChain` 的遍历顺序一致(从 `to` 开始沿 waiting 链走到 `from`)。
   * @returns {string[]} 会被释放的等待节点(按遍历顺序)。
   */
  wouldBreakWaitChain(from, to) {
    const cleared = []
    let cur = to
    while (Object.prototype.hasOwnProperty.call(this.waiting, cur) && cleared.indexOf(cur) === -1) {
      cleared.push(cur)
      const nxt = this.waiting[cur]
      if (nxt === from) break
      cur = nxt
    }
    return cleared
  }

  /**
   * **零副作用判定**(F-06 dry-run 接口):若现在发这条互呼会得到什么结果。
   *
   * 不做任何写动作 —— 不 `markWait`、不 `relayTs.push`、不 `breakWaitChain`、
   * 不产生 arbitration/ledger/通知(也不调用调用方给的 writeBack)。返回形状与
   * `tryRelay` 对齐(`status` / `note` / `attempts`),另带 `dryRun:true` 与判定明细:
   *   · `done`     —— 无阻塞,可发;`limit` 给当前窗口用量;
   *   · `busy`     —— 发起方已有等待边(`busyOn` 是它在等的角色),正文将并线送达;
   *   · `limit`    —— 窗口超限(`limit:{used,limit}`,`arbitration` 是**将会**入队的记录);
   *   · `deadlock` —— 将形成等待环(`wouldDeadlock:true`,`deadlockWouldClear` 是**将会**拆掉的链)。
   *
   * relay 层用 `coord.supportsDryRun === true` 探测本能力,探测失败时可用本地等价实现。
   * @param {string} from - 发起角色 id。
   * @param {string} to - 目标角色 id。
   * @param {string} msg - 互呼正文(只用于判定与返回明细,不投递)。
   * @param {string} [project] - 项目分桶键(与 tryRelay 的 project 同义)。
   * @param {object} [opts] - `{bucket, coordinator, roles}`(与 tryRelay 同形)。
   * @returns {{status:string, note:string, attempts:Array, dryRun:true, [key:string]:any}} 判定结果。
   */
  preview(from, to, msg, project, opts) {
    const pkey = project || 'no-project'
    const o = opts || {}
    const bucket = String(o.bucket || pkey)
    const done = (status, note, extra) => finish([], status, note, Object.assign({ dryRun: true }, extra || {}))
    // B-04:回覆预览 —— 不判 busy/死锁(回覆不新建等待边),只判窗口与投递可行性。
    if (o.reply === true) {
      const winR = this.windowUsed(from, to, bucket)
      if (!winR.ok) {
        return done('limit', `@${from} 回覆超限(${winR.used}/${this.limit}),dryRun 判定:正文将扣进仲裁队列`, {
          limit: { used: winR.used, limit: this.limit },
          arbitration: { ts: makeTS(), from, to, msg, reason: 'limit', project: pkey },
          escalatedTo: '',
        })
      }
      return done('done', `dryRun 判定:本次按**回覆**处理,投递成功即闭合 @${to} 的等待(不新建等待边)`, {
        reply: true, wouldWait: null, wouldClose: String(to),
        limit: { used: winR.used, limit: this.limit },
      })
    }
    if (Object.prototype.hasOwnProperty.call(this.waiting, from)) {
      const prev = this.waiting[from]
      const winB = this.windowUsed(from, to, bucket)
      if (!winB.ok) {
        return done('limit', `@${from} 互呼超限(${winB.used}/${this.limit}),已熔断;dryRun 判定:正文将扣进仲裁队列`, {
          limit: { used: winB.used, limit: this.limit },
          arbitration: { ts: makeTS(), from, to, msg, reason: 'limit', project: pkey },
          escalatedTo: '',
        })
      }
      return done('busy', `@${from} 已在等待 @${prev};dryRun 判定:本次正文将并线送达 @${to}(等待关系不改写)`, {
        busyOn: prev, merged: true, delivered: false,
        limit: { used: winB.used, limit: this.limit },
      })
    }
    if (this.checkDeadlock(from, to)) {
      return done('deadlock', `@${from}→@${to} dryRun 判定:将形成死锁环(真发会拆环并熔断)`, {
        wouldDeadlock: true,
        deadlockWouldClear: this.wouldBreakWaitChain(from, to),
        arbitration: { ts: makeTS(), from, to, msg, reason: 'deadlock', project: pkey },
        escalatedTo: '',
      })
    }
    const win = this.windowUsed(from, to, bucket)
    if (!win.ok) {
      return done('limit', `@${from} 互呼超限(${win.used}/${this.limit}),已熔断;dryRun 判定:正文将扣进仲裁队列`, {
        limit: { used: win.used, limit: this.limit },
        arbitration: { ts: makeTS(), from, to, msg, reason: 'limit', project: pkey },
        escalatedTo: '',
      })
    }
    return done('done', `dryRun 判定:可转发给 @${to},等待目标回答`, {
      wouldWait: String(from) === MAIN_SESSION_ROLE ? null : { from, to },
      limit: { used: win.used, limit: this.limit },
    })
  }

  tryRelay(from, to, msg, project, writeBack, opts) {
    const ts = makeTS()
    const pkey = project || 'no-project'
    const parts = []
    const deliver = typeof writeBack === 'function' ? writeBack : () => true
    const o = opts || {}
    const bucket = String(o.bucket || pkey)
    /**
     * B-04:回覆语义。`o.reply === true` 时:
     *   · 不判 busy —— 回覆者自己可能在等别人,但这不影响它回答别人的问题;
     *   · 不判死锁 —— 回覆**不新建等待边**,不可能成环;
     *   · 不 `markWait` —— 回覆者的原等待边(若有)保持不动;
     *   · 投递失败也不 `release(from)` —— 它本来就不是本次建立的边。
     */
    const isReply = o.reply === true
    // F-06 干跑:只判"会不会 busy/limit/deadlock",不做任何写动作(见 preview 注释)。
    // 默认行为完全不变 —— 只有显式传 `dryRun: true` 才走这一支。
    if (o.dryRun === true) return this.preview(from, to, msg, project, o)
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
        // B-18:升级通知是 `escalate`,**不是**正文投递 —— 调用方不能把它当 delivery.ok
        const okc = deliver(target, notice, 'escalate') !== false
        tries.push({ target, delivered: okc })
        if (okc) break
      }
      const hit = tries.filter((t) => t.delivered)[0] || null
      parts.push({
        actor: 'escalate',
        target: hit ? hit.target : tries.map((t) => t.target).join(','),
        delivered: !!hit,
        kind: 'escalate',
      })
      if (hit) return { ok: true, target: hit.target, reason: '' }
      return {
        ok: false, target: '',
        reason: direct
          ? `协调者 @${coordRole} 投不出去(没有可用投递身份)`
          : `协调者 @${coordRole} 就是本次互呼的一方,且没有可投递的主会话或第三方角色`,
      }
    }

    if (!isReply && Object.prototype.hasOwnProperty.call(this.waiting, from)) {
      const prev = this.waiting[from]
      const winB = this.windowCheck(from, to, bucket)
      if (!winB.ok) {
        const lim = `${PREFIXES.circuit}本窗口互呼已达上限(${winB.used}/${this.limit}次)。本次互呼已熔断,正文**未投给 @${to}**、已扣进仲裁队列 —— ${arbitrateHint(from, o.coordinator)}。`
        const sentL = deliver(from, lim, 'notice') !== false
        parts.push({ actor: 'limit-breaker', target: from, delivered: sentL, used: winB.used, kind: 'notice' })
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
      const sentB = deliver(to, forwardB, 'forward') !== false
      if (!sentB) {
        const arrB = this.relayTs[winB.key] || []
        const iB = arrB.lastIndexOf(stampB)
        if (iB !== -1) arrB.splice(iB, 1)
      }
      parts.push({ actor: 'forward-busy', target: to, delivered: sentB, kind: 'forward' })
      const noticeB = sentB
        ? `${PREFIXES.busy}你已有互呼在等 @${prev} 回答(等待关系保持不改写)。本次发给 @${to} 的正文已并线送达,无需重发。`
        : `${PREFIXES.busy}你已有互呼在等 @${prev} 回答(等待关系保持不改写)。⚠️ **本次发给 @${to} 的正文未送达**,请重发。`
      const sentI = deliver(from, noticeB, 'notice') !== false
      parts.push({ actor: 'busy-notice', target: from, delivered: sentI, kind: 'notice' })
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

    if (!isReply && this.checkDeadlock(from, to)) {
      const before = Object.assign({}, this.waiting)
      const cleared = this.breakWaitChain(from, to)
      const notice = `${PREFIXES.circuit}检测到互呼死锁环(你与 @${to} 互相等待)。本次互呼已熔断,正文**未投给 @${to}**、已扣进仲裁队列 —— ${arbitrateHint(from, o.coordinator)}。请暂停等待,回到主任务。`
      const sentD = deliver(from, notice, 'notice') !== false
      parts.push({ actor: 'deadlock-breaker', target: from, delivered: sentD, cleared, kind: 'notice' })
      const notified = []
      for (const n of cleared) {
        if (n === from) continue
        const wasWaitingFor = String(before[n] || '')
        const nNotice = `${PREFIXES.circuit}检测到互呼环并已拆环:你等 @${wasWaitingFor || '(未知)'} 的等待关系**已被释放**,不必再等那条回覆。请回到主任务,或重新发起互呼。`
        const okn = deliver(n, nNotice, 'notice') !== false
        notified.push({ role: n, wasWaitingFor, delivered: okn })
      }
      if (notified.length > 0) parts.push({ actor: 'deadlock-notify', targets: notified.map((x) => x.role).join(','), delivered: notified.every((x) => x.delivered), kind: 'notice' })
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
      const sentL = deliver(from, notice, 'notice') !== false
      parts.push({ actor: 'limit-breaker', target: from, delivered: sentL, used: win.used, kind: 'notice' })
      const esc = escalateTo(`${PREFIXES.circuit}@${from}→@${to} 互呼超限(${win.used}/${this.limit}),正文已扣进仲裁队列(用 relay action=arbitrate 取回),需要你裁决。`)
      return finish(parts, 'limit', `@${from} 互呼超限(${win.used}/${this.limit}),已熔断;${esc.ok ? `升级已投给 @${esc.target}` : `升级**未投出**(${esc.reason})`}`, {
        arbitration: { ts, from, to, msg, reason: 'limit', project: pkey },
        ledger: { ts, from, to, summary: msg, status: '🔴 熔断-超限', note: `窗口内已 ${win.used} 次(上限 ${this.limit});正文在仲裁队列(relay action=arbitrate 取回);升级${esc.ok ? `已投 @${esc.target}` : `未投出(${esc.reason})`}` },
        escalatedTo: esc.ok ? esc.target : '',
      })
    }

    // 主会话是调度者,不参与等待图:它发出的互呼不建立自己的等待边。
    // `noWaitEdge`(主会话显式代某个角色记账)同理 —— 被代记的角色并没有真的在等。
    if (!isReply && o.noWaitEdge !== true && String(from) !== MAIN_SESSION_ROLE) this.markWait(from, to, msg)
    this.relayTs[win.key] = this.relayTs[win.key] || []
    const stamp = Date.now()
    this.relayTs[win.key].push(stamp)
    const forward = isReply
      ? `${PREFIXES.forward}@${from} 回覆你(直接送达,无需转述):\n${msg}`
      : `${PREFIXES.forward}@${from} 直接向你提问(请直接回答,无需转述):\n${msg}`
    const sent = deliver(to, forward, 'forward') !== false
    parts.push({ actor: 'forward', target: to, delivered: sent, kind: 'forward' })
    if (!sent) {
      const arr = this.relayTs[win.key] || []
      const i = arr.lastIndexOf(stamp)
      if (i !== -1) arr.splice(i, 1)
      // 回覆 / 代记本来就没有建立本次的边,失败不能去删别人的等待边。
      if (!isReply && o.noWaitEdge !== true) this.release(from)
      return finish(parts, 'no_reply', `@${to} 无已知 agent 会话,转发失败`)
    }
    return finish(parts, 'done', isReply ? '已投递回覆' : '已转发,等待目标回答', {
      ...(isReply ? { reply: true } : {}),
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
    /**
     * B-17:旧快照/旧版本写的等待边可能**没有 `since`**(或写了 `0`/脏值)。
     * 旧实现把 `since<=0` 当成"永不过期",这种边会一直挂到人工 cleanup。
     * 水合时补 `since=Date.now()` 并标 `legacy:true`,让超时逻辑重新有起点;
     * `releaseTimedOut` 另外对 `since<=0` 直接按超时处理(fail-safe,见 relay-tool)。
     */
    const now = Date.now()
    this.waitMeta = {}
    const metaSrc = snap.waitMeta && typeof snap.waitMeta === 'object' ? snap.waitMeta : {}
    for (const role of Object.keys(metaSrc)) {
      const raw = metaSrc[role]
      const meta = raw && typeof raw === 'object' ? Object.assign({}, raw) : { to: '' }
      if (!(Number(meta.since) > 0)) {
        meta.since = now
        meta.legacy = true
      }
      this.waitMeta[role] = meta
    }
    // 有等待边、却没有对应 waitMeta 的旧快照同样补上(否则永远算不出年龄)
    for (const role of Object.keys(this.waiting)) {
      if (this.waitMeta[role]) continue
      this.waitMeta[role] = { to: String(this.waiting[role] || ''), since: now, legacy: true }
    }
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

export function parsePackageVersion(text) {
  try {
    const j = JSON.parse(String(text === undefined || text === null ? '' : text))
    const v = j && typeof j === 'object' ? String(j.version || '') : ''
    // 本包**不声明版本号**(package.json 没有 version 字段):缺字段不是异常,
    // 只表示没有磁盘自证;只有 JSON 本身解析不了才算错误。
    if (v === '') return { version: '', error: '' }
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
  // AsyncAPI 与 OpenAPI 一样是**根键可识别**的契约。旧实现只在
  // `looksLikeContract`/深度探测里认 `asyncapi:`,classifySpec 却把它落进 generic
  // → 只有 AsyncAPI 契约的项目 files.length===0 → verdict=no_specs,回执还说
  // "一个契约文件都没扫到"(P2-12)。两处判定现在一致。
  if (/^\s*asyncapi\s*:/m.test(t) || /"asyncapi"\s*:/.test(t)) return 'asyncapi'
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

/**
 * 取 OpenAPI/AsyncAPI 的 `info` 小节区域(查 title/version 这类**必填子字段**用)。
 * 支持三种真实写法:
 *   · YAML 缩进块:`info:` 换行后的缩进块;
 *   · YAML/JSON flow:`info: { … }`、`"info": { … }`。
 * 找不到返回 `''`。
 */
export function infoRegion(text) {
  const t = String(text === undefined || text === null ? '' : text)
  const flow = /"?info"?[ \t]*:[ \t]*\{/.exec(t)
  if (flow) {
    const start = t.indexOf('{', flow.index)
    let depth = 0
    for (let k = start; k < t.length; k += 1) {
      const c = t[k]
      if (c === '"') {
        k += 1
        while (k < t.length) {
          if (t[k] === '\\') { k += 2; continue }
          if (t[k] === '"') break
          k += 1
        }
        continue
      }
      if (c === "'") {
        k += 1
        while (k < t.length) {
          if (t[k] === "'") { if (t[k + 1] === "'") { k += 2; continue } break }
          k += 1
        }
        continue
      }
      if (c === '{') depth += 1
      else if (c === '}') {
        depth -= 1
        if (depth === 0) return t.slice(start, k + 1)
      }
    }
    return t.slice(start)
  }
  const lines = t.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)info\s*:\s*(?:#.*)?$/.exec(lines[i])
    if (!m) continue
    const baseIndent = m[1].length
    const body = []
    for (let j = i + 1; j < lines.length; j += 1) {
      const l = lines[j]
      if (l.trim() === '') { body.push(l); continue }
      const ind = l.length - l.replace(/^[ \t]+/, '').length
      if (ind <= baseIndent) break
      body.push(l)
    }
    return body.join('\n')
  }
  return ''
}

/** info 区域里有没有 `field` 键(YAML/JSON 两种写法都认)。 */
export function hasInfoField(text, field) {
  const region = infoRegion(text)
  if (region === '') return false
  const key = String(field === undefined || field === null ? '' : field).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (key === '') return false
  return new RegExp(`(^|[\\s{,])"?${key}"?\\s*:`, 'm').test(region)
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
  } else {
    // 文案一直写"title/version 是必需的",实现却只查了 `info:` 键 ——
    // `info: {title}` 的最小 spec 照样 pass(实测 errors=0, P2-13)。补上必填子字段检查。
    if (!hasInfoField(t, 'title')) {
      out.push(finding(rel, 'error', 'openapi-info-title', 'info 里缺少 title —— OpenAPI 要求 info.title 必填', '补 info.title(项目/服务名),不要留空'))
    }
    if (!hasInfoField(t, 'version')) {
      out.push(finding(rel, 'error', 'openapi-info-version', 'info 里缺少 version —— OpenAPI 要求 info.version 必填(它也是版本策略的一部分)', '补 info.version,如 1.0.0;版本策略写进 spec'))
    }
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

/**
 * AsyncAPI(消息/事件契约)的最小结构闸。
 *
 * 为什么必须有一条:旧实现 `classifySpec` 把 AsyncAPI 归 generic,只有 AsyncAPI
 * 契约的项目 `files.length===0` → `no_specs`,回执却说"一个契约文件都没扫到" ——
 * 结论与事实相反(P2-12)。这里只做与 OpenAPI **同级**的检查(版本号、
 * info.title/version、channels 存在),不假装校验消息 payload 的语义。
 */
export function lintAsyncApi(rel, text) {
  const t = String(text || '')
  const out = []
  const ver = /^\s*asyncapi\s*:\s*["']?([0-9][0-9.]*)/m.exec(t) || /"asyncapi"\s*:\s*["']?([0-9][0-9.]*)/.exec(t)
  if (!ver) {
    out.push(finding(rel, 'warn', 'asyncapi-version', '缺少 AsyncAPI 版本号(或版本号格式不对)', '首行写 asyncapi: 3.0.0'))
  }
  if (!hasKeyYamlOrJson(t, 'info')) {
    out.push(finding(rel, 'error', 'asyncapi-info', '缺少 info 小节(title/version 是必需的)', '补 info: { title, version, description }'))
  } else {
    if (!hasInfoField(t, 'title')) {
      out.push(finding(rel, 'error', 'asyncapi-info-title', 'info 里缺少 title —— AsyncAPI 要求 info.title 必填', '补 info.title(服务/事件域名称)'))
    }
    if (!hasInfoField(t, 'version')) {
      out.push(finding(rel, 'error', 'asyncapi-info-version', 'info 里缺少 version —— AsyncAPI 要求 info.version 必填', '补 info.version,如 1.0.0'))
    }
  }
  if (!hasKeyYamlOrJson(t, 'channels')) {
    out.push(finding(rel, 'warn', 'asyncapi-channels', '缺少 channels 小节(消息通道没声明)', '补 channels: 声明发布/订阅的话题与消息'))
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
  if (kind === 'asyncapi') return lintAsyncApi(rel, text)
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
    // generic(非契约 yaml/json)在 `discoverApiSpecs` 阶段就不会进候选;这里再挡一道:
    // 它们不许进 files / findings / verdict —— 否则一份带 localhost 的 k8s yaml
    // 就能把整个项目的 lint 染成 pass_with_warnings,而指纹却不受影响(P2-10/P2-7)。
    if (kind === 'unknown' || kind === 'generic') continue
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
  // `no_specs` 只能覆盖**真的空集**(没有契约文件、也没有任何 finding)。旧实现只要
  // files.length===0 就盖 verdict,会把 generic 候选里的 ERROR 吞成"一个契约文件都
  // 没扫到"(P2-10)。有 finding 却没有契约文件时也绝不能给 `pass`。
  if (files.length === 0 && findings.length === 0) summary.verdict = 'no_specs'
  else if (files.length === 0) summary.verdict = summary.errors > 0 ? 'fail' : 'pass_with_warnings'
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

/**
 * **原始字节**的 SHA-256(hex)—— 需求门在能拿到文件原始字节时用它算指纹。
 *
 * 为什么不能先 `String(buffer)` 再 `sha256Hex`:那等于按 UTF-8 解码,GBK 等非 UTF-8
 * 文档里的非法序列会全部塌成 U+FFFD,两份**字节不同**的 GBK 需求文档可能算出同一个
 * 指纹 → 改了文档门却仍判"已确认"(方向危险的假阴性)。这里对归一后的字节直接哈希。
 *
 * @param {Buffer|Uint8Array|string} buf - 原始字节(字符串按 UTF-8 取字节)。
 * @returns {string} 64 位小写 hex,与 `sha256Hex(normalizeDocText(text))` 同一口径。
 */
export function sha256HexBytes(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf === undefined || buf === null ? '' : buf)
  return createHash('sha256').update(bytes).digest('hex')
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
      // 口径一(逐行)已判出:直接返回 —— 同一参考件不再跑口径二,消除
      // `vendor-template` / `vendor-template-format` 对同一根因的双报(P2-13)。
      return out
    }
  }
  // 口径二(结构+语义):只在口径一没判出时跑;同样**最多报一条**。
  const specParsed = parseSpecDoc(text)
  if (specParsed !== SPEC_PARSE_FAIL) {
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
      // 模板特征串只算一次:旧实现把同一份计算又抄给 `semDistinctive`(重复且易分叉)。
      const distinctive = distinctiveOf(theirsLeaves).filter((s) => mineStrings.has(s))
      if (distinctive.length < 3) continue
      const semRatio = mineLeaves.length > 0 ? leafHit / mineLeaves.length : 0
      const semGuard = distinctive.length >= 4 && semRatio >= 0.35
      if (leafHit >= 25 || pathHit >= 40 || semGuard) {
        const semPart = semGuard
          ? `;相对口径:本 spec ${Math.round(semRatio * 100)}% 的叶子值来自这份参考件(重合 ${leafHit} 条,特征串 ${distinctive.length} 条)`
          : ''
        out.push(finding(
          rel, 'error', 'vendor-template-format',
          `这份 spec 与插件包内参考模板 ${t.file} **结构上大面积相同**(叶子值重合 ${leafHit} 条:本 spec ${Math.round(ratioLeafMine * 100)}%、模板 ${Math.round(ratioLeafTheirs * 100)}%;键路径重合 ${pathHit} 条,本 spec ${Math.round(ratioPathMine * 100)}%、模板 ${Math.round(ratioPathTheirs * 100)}%;模板特征串原样出现 ${distinctive.length} 条,如 ${JSON.stringify(distinctive.slice(0, 3))})${semPart}—— 它是模板原文换了序列化格式(JSON/紧凑写法)/只改了部分值的搬运稿,不是本项目的契约`,
          `按 api_contract action=guide 改写:换掉 info.title/servers、把 paths 换成项目真实端点、把 components 换成项目真实模型(改的是**值**,不是把 YAML 改成 JSON);改完再跑 lint`,
          lineOf(String(text), /"?\s*(openapi|swagger|info|title)"?\s*:/),
        ))
        return out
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

/**
 * 头部**契约形状**判定(发现阶段用来把非契约 yaml/json 挡在候选之外)。
 *
 * 与 `classifySpec` 的判定必须一致:YAML 形态认行首 `openapi:`/`swagger:`/`asyncapi:`;
 * JSON 形态认任意位置的 `"openapi":` —— 压缩成一行的 spec(没有换行可锚)也要认,
 * 否则发现阶段会把它当 generic 丢掉,而 classifySpec 却认为它是契约。
 */
export function looksLikeContract(abs, name) {
  const ext = path.extname(String(name)).toLowerCase()
  if (ext === '.graphql' || ext === '.gql' || ext === '.graphqls' || ext === '.proto') return true
  const head = readHead(abs, API_PROBE_HEAD_BYTES)
  if (head === null) return true
  return /^\s*["']?(openapi|swagger|asyncapi)["']?\s*:/m.test(head)
    || /"(openapi|swagger|asyncapi)"\s*:/.test(head)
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

/**
 * 发现项目里的 API 契约候选并读取正文。
 *
 * 判定/覆盖口径(修复 P2-10/P2-11/P2-12/P2-7):
 *   · **非契约 yaml/json 不占 80 上限、不进结论**:先只读文件头(`looksLikeContract`)
 *     判断它像不像契约;没有 `openapi:`/`swagger:`/`asyncapi:` 根键的 yaml/json
 *     记为 `genericDropped`(仅计数,供回执说明"有多少非契约文件被忽略"),
 *     不占扫描窗口、也不影响 verdict。
 *   · **候选按路径排序后再截断**:readdir 顺序随文件系统变化,不排序会让同一仓库
 *     两次 lint 扫到不同 80 份 → `specDigest` 抖动、`specDrift` 误报。显式 `paths`
 *     的候选排最前(用户点名要纳入的,不能被默认候选挤出窗口)。
 *   · **达到上限必须可见**:被上限挤掉的候选数记进 `capDropped`/`scanTruncated`,
 *     由调用方(api-tool)并入 coverage 并降级;恰好扫满 80 个但没被挤掉时**不算**
 *     截断(旧实现用 `found.length >= MAX` 当判据,满 80 就误报"只覆盖一部分")。
 *   · 跳过明细也排序后再截断,留痕的"前 N 条"因此确定。
 *
 * @param {string} root - 项目根。
 * @param {string[]} [extraPaths] - 追加扫描路径(文件或目录,相对项目根)。
 * @returns {Array} 契约文件列表;数组上挂 `skipped/skippedTotal/benignRegions/
 *   droppedByCoverage/scanTruncated/capDropped/candidateTotal/genericDropped/genericSample`。
 */
export function discoverApiSpecs(root, extraPaths) {
  const rootStr = String(root || '')
  const skipped = []
  const benignRegions = []
  const genericDropped = []
  const probeBudget = { left: API_PROBE_ENTRIES }
  const normRel = (s) => String(s === undefined || s === null ? '' : s).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  const cands = new Map()
  const addCand = (rel, abs, explicit) => {
    const key = path.resolve(abs)
    const prev = cands.get(key)
    if (prev) { if (explicit) prev.explicit = true; return }
    const r = normRel(rel) || normRel(path.relative(rootStr, abs)) || String(abs)
    cands.set(key, { rel: r, abs, explicit: explicit === true })
  }
  const collect = (dir, base, depth, explicit) => {
    if (depth > API_SCAN_MAX_DEPTH) {
      const probe = probeContractsUnder(dir, probeBudget)
      if (probe.found || probe.truncated) {
        skipped.push({
          rel: base || '.', reason: 'depth', limit: API_SCAN_MAX_DEPTH,
          probed: probe.scanned, probeFound: probe.found === true, probeSample: probe.sample || '',
          probeSampleRel: probe.sampleAbs ? path.relative(rootStr, probe.sampleAbs).replace(/\\/g, '/') : '',
        })
      } else {
        benignRegions.push({ rel: base || '.', scanned: probe.scanned })
      }
      return
    }
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const nm = String(ent.name)
      if (API_SCAN_SKIP.indexOf(nm) !== -1) continue
      const abs = path.join(dir, nm)
      const rel = base ? `${base}/${nm}` : nm
      if (ent.isDirectory()) { collect(abs, rel, depth + 1, explicit); continue }
      if (!ent.isFile()) continue
      if (API_SCAN_EXT.indexOf(path.extname(nm).toLowerCase()) === -1) continue
      addCand(rel, abs, explicit)
    }
  }
  for (const rel of API_SCAN_DIRS) {
    const abs = path.join(rootStr, rel)
    try { if (fs.statSync(abs).isDirectory()) collect(abs, rel === '.' ? '' : rel, 0, false) } catch { /* 目录不存在 */ }
  }
  for (const p of (Array.isArray(extraPaths) ? extraPaths : [])) {
    const abs = path.isAbsolute(String(p)) ? String(p) : path.join(rootStr, String(p))
    try {
      const st = fs.statSync(abs)
      if (st.isDirectory()) collect(abs, path.relative(rootStr, abs).replace(/\\/g, '/'), 0, true)
      else addCand(path.relative(rootStr, abs).replace(/\\/g, '/'), abs, true)
    } catch { /* 路径不存在 */ }
  }

  const byRel = (a, b) => (a.rel < b.rel ? -1 : (a.rel > b.rel ? 1 : 0))
  const explicitList = Array.from(cands.values()).filter((c) => c.explicit).sort(byRel)
  const defaultList = Array.from(cands.values()).filter((c) => !c.explicit).sort(byRel)
  const ordered = explicitList.concat(defaultList)

  const found = []
  let scanned = 0
  let capDropped = 0
  for (const c of ordered) {
    if (!looksLikeContract(c.abs, path.basename(c.abs))) { genericDropped.push(c.rel); continue }
    if (scanned >= API_SCAN_MAX_FILES) { capDropped += 1; continue }
    scanned += 1
    try {
      const st = fs.statSync(c.abs)
      if (!st.isFile()) { scanned -= 1; skipped.push({ rel: c.rel, reason: 'other', detail: 'not-a-file' }); continue }
      if (st.size > API_SCAN_MAX_BYTES) { skipped.push({ rel: c.rel, reason: 'oversize', size: st.size, limit: API_SCAN_MAX_BYTES }); continue }
      const text = fs.readFileSync(c.abs, 'utf8')
      const kind = classifySpec(c.rel, text)
      if (kind === 'unknown' || kind === 'generic') { scanned -= 1; genericDropped.push(c.rel); continue }
      found.push({ rel: c.rel, path: c.abs, text, kind, size: st.size })
    } catch (e) { skipped.push({ rel: c.rel, reason: 'unreadable', error: String((e && e.code) || (e && e.message) || e) }) }
  }

  const sortSkip = (a, b) => {
    const ra = normRel(a && a.rel)
    const rb = normRel(b && b.rel)
    if (ra !== rb) return ra < rb ? -1 : 1
    const sa = String((a && a.reason) || '')
    const sb = String((b && b.reason) || '')
    return sa < sb ? -1 : (sa > sb ? 1 : 0)
  }
  skipped.sort(sortSkip)
  benignRegions.sort((a, b) => (normRel(a.rel) < normRel(b.rel) ? -1 : (normRel(a.rel) > normRel(b.rel) ? 1 : 0)))
  const skippedTotal = skipped.length
  const detail = skipped.slice(0, API_SKIP_DETAIL_MAX)
  const coveredRels = found.map((f) => normRel(f.rel))
  const keptSkips = detail.filter((s) => {
    if (String((s && s.reason) || '') !== 'depth') return true
    const base = normRel(s && s.rel)
    if (base === '') return true
    return !coveredRels.some((r) => r.indexOf(`${base}/`) === 0)
  })
  const droppedByCoverage = detail.length - keptSkips.length
  const keptSkippedTotal = Math.max(keptSkips.length, skippedTotal - droppedByCoverage)
  found.skipped = keptSkips
  found.skippedTotal = keptSkippedTotal
  keptSkips.skippedTotal = keptSkippedTotal
  found.benignRegions = benignRegions
  found.droppedByCoverage = droppedByCoverage
  found.scanTruncated = capDropped > 0
  found.capDropped = capDropped
  found.candidateTotal = scanned + capDropped
  found.genericDropped = genericDropped.length
  found.genericSample = genericDropped.slice(0, 5)
  return found
}

/**
 * 把"跳过"明细折算成覆盖面口径。
 *
 * @param {Array} skipped - 跳过明细(depth/oversize/unreadable/other)。
 * @param {number} covered - 已扫描到的候选数。
 * @param {number} [skippedTotal] - 跳过记录总数(明细被截断时大于 `skipped.length`)。
 * @param {{capDropped?:number, scanTruncated?:boolean}} [opts] - 80 文件上限挤掉的候选数;
 *   由 `discoverApiSpecs().capDropped` 传入,参与 `total` 与渲染(不占明细条目)。
 */
export function apiSkipCoverage(skipped, covered, skippedTotal, opts) {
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
  const o = opts && typeof opts === 'object' ? opts : {}
  const capDropped = Math.max(0, Math.floor(Number(o.capDropped) || 0))
  const scanLimited = o.scanTruncated === true || capDropped > 0
  const coveredN = Math.max(0, Number(covered) || 0)
  return {
    covered: coveredN,
    skipped: kept.length,
    total: coveredN + kept.length + capDropped,
    files: kept.length - regions,
    regions,
    capDropped,
    scanLimited,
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
  // 「跳过 N 处」里要算上被 80 文件上限挤掉的候选:它们同样是"没进结论"的候选。
  const n = Math.max(0, Number(c.skipped) || 0) + Math.max(0, Number(c.capDropped) || 0)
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
  const capDropped = Math.max(0, Number(c.capDropped) || 0)
  const parts = []
  if (files > 0) parts.push(`${files} 个文件`)
  if (regions > 0) parts.push(`${regions} 棵未展开的子树`)
  if (capDropped > 0) parts.push(`${capDropped} 份候选超出扫描上限`)
  return parts.join(' + ')
}

export function apiCoverageText(cov, short) {
  const c = cov && typeof cov === 'object' ? cov : apiSkipCoverage([], 0)
  const covered = Math.max(0, Number(c.covered) || 0)
  const skipped = Math.max(0, Number(c.skipped) || 0)
  const capDropped = Math.max(0, Number(c.capDropped) || 0)
  const skipCount = skipped + capDropped
  if (c.exactTotal === undefined) return `${covered}/${Math.max(0, Number(c.total) || 0)}`
  if (skipCount === 0) return short ? `${covered}` : `${covered} 个候选(全部已扫描)`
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
    ? `${covered} 个候选,跳过 ${skipCount} 处`
    : `${covered} 个已扫到的候选(另有 ${skipCount} 处未扫到,子树内容未知)`
}

export function apiSkipNote(cov, perGroupMax) {
  const c = cov && typeof cov === 'object' ? cov : apiSkipCoverage([], 0)
  const capDropped = Math.max(0, Number(c.capDropped) || 0)
  if (!c.skipped && capDropped === 0) return ''
  const cap = Number(perGroupMax) > 0 ? Number(perGroupMax) : 6
  const lines = []
  if (capDropped > 0) {
    // 80 文件上限是"没扫到",不是"没有":必须单独说清,否则会被读成"候选都扫过了"。
    lines.push(`⚠️ **扫描上限触发**:候选文件共 ${c.total} 个(每次最多扫 ${API_SCAN_MAX_FILES} 个),另有 ${capDropped} 份候选**没扫到** —— 本次结论**不算完整通过**。用 paths 明确指定契约目录/文件,或清空默认候选目录里的干扰文件。`)
  }
  if (c.skipped) {
    lines.push(c.exactTotal
      ? `⚠️ 有 ${c.skipped} 个候选被**跳过**:本次结论只覆盖 ${apiCoverageText(c)} —— **不算完整通过**`
      : (c.truncated
        ? `⚠️ 跳过 ${apiSkipCountText(c)} 处(${apiSkipBreakdown(c)} —— 只按**已留明细**算):本次结论只覆盖 ${apiCoverageText(c)} —— **不算完整通过**`
        : `⚠️ 跳过 ${c.skipped} 处(${apiSkipBreakdown(c)}):本次结论只覆盖 ${apiCoverageText(c)} —— **不算完整通过**`))
  }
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
    '   消息/事件契约用 **AsyncAPI**(`asyncapi:` 根键;`api_contract action=lint` 会做结构闸,不再落进 "no_specs")。',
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
    '- [ ] ③ **示例值对库实跑**:契约里每一个 example / 聚合数字,都要有一条**可复算命令 + 采集时刻**;lint **完全不校验**示例与真实数据的一致性,别把"看起来合理"当已核对',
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
    '- [ ] **每条关键断言都能回答"它在什么条件下会失败"**(答不出来的就是**空真断言":看着很硬,实际恒真,对目标 bug 零鉴别力)',
    '- [ ] **断言锚在口径上,不锚在某个具体数值上**(同值不同因;值对不等于口径对)',
    '- [ ] **涉及"第 N 期 / 第 K 个月"的用例,期号必须由业务基准字段推算**,**禁止**从"历史里有几行 / 排第几 / 实现里怎么算"反推;旧用例与旧实现**朝同一个错误方向写**时,加强断言只会把错误固化得更牢',
    '- [ ] **凡修掉一条被判定为"恒真/弱"的断言,必须同时交一份故障注入自检**(`mock.patch` 注入已知 bug + 断言"坏世界里这条断言确实 FAIL"),否则可能只是把恒真式换了个写法',
  ].join('\n')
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
        + ` —— 与"文档不存在"不同,但门必须按未确认处理:${gated} 会被拦下。修好权限/编码后重跑 workflow_state_status。`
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
