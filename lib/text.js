/**
 * dsh-dev-workflow — **基础纯函数层**
 *
 * 从 `lib/utils.js` 拆出的最小依赖层:时间/哈希/文本归一/按字节与按码点裁剪/
 * 版本告警行/JSON 安全化/项目根归一/stateName 消毒/通用小工具。
 *
 * 设计约束:
 *   · 只依赖 Node.js 内置模块(`path`、`crypto`),**不依赖本项目任何模块**;
 *   · 因此 `relay/coordinator.js`、`state/doc.js`、`api/lint.js`、`utils.js`
 *     都可以安全地 import 本层,不会产生循环依赖;
 *   · 函数行为与拆分前逐字一致(仅把内部辅助 `numOr` 提升为具名导出,
 *     供上层模块复用同一实现)。
 */

import path from 'node:path'
import { createHash } from 'node:crypto'

// ── 基础工具函数 ────────────────────────────────────────────────────────────

/**
 * 工具 schema 的公共 `root` 参数(WP-21 / Q-03 去重:此前 4 份各写一遍)。
 * 四个工具语义一致:显式 → 角色绑定 → agent cwd → 进程 cwd,回执标 rootSource/rootInferred。
 */
export const ROOT_PROP = {
  root: { type: 'string', description: '项目根;不传时按角色绑定→agent cwd→进程 cwd 推断' },
}

export function boolTrue(v) {
  return v === true || v === 'true' || v === '1' || v === 1
}

export function makeTS(ms) {
  const d = ms === undefined ? new Date() : new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * 数值配置取第一个**有效数**,都没有才回落默认值。
 *
 * 修复:旧实现用 `||` 串联 —— `limit: 0`(显式关掉熔断/窗口)会被当成空值回落成默认
 * 的 5/600000,"写 0 不生效"且没有任何提示。这里用 `Number.isFinite` 判定并**保留 0**;
 * `null`/`undefined`/空串/非数值仍然回落(配置脏值不该改变默认行为)。
 *
 * 拆分说明:原为 `utils.js` 模块私有函数,现提升为 `text.js` 的具名导出 ——
 * `normalizeProfile`、`renderLedger`、`RelayCoordinator` 共用这一份实现。
 *
 * @param {number} dflt - 默认值。
 * @param {...any} vals - 由近及远的候选值(显式配置在前,档案 base 在后)。
 * @returns {number} 第一个有效数,或默认值。
 */
export function numOr(dflt, ...vals) {
  for (const v of vals) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return dflt
}

// ── 哈希 ────────────────────────────────────────────────────────────────────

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

// ── 文本归一 / 按字节裁剪 ───────────────────────────────────────────────────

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
 * 按 **code point** 截断文本,默认**绝不劈开 emoji 的代理对**(WP-21 / Q-03 去重)。
 *
 * 与 `sliceByBytes` 的分工:那个按 UTF-8 字节裁(字节预算是硬约束);
 * 这个按"字"(code point)裁(展示预算是硬约束)。旧实现散落在 relay/team/state/store
 * 各写一遍 `[...String(text)].slice(0, n).join('')`,emoji 与 `max` 边界一旦不一致
 * 就会切出孤立 surrogate。这里只保留一份。
 *
 * 语义刻意与旧调用点一致:**未超限时原样返回**(不附加 `suffix`/`totalText`);
 * 超限才截到 `max` 个 code point,再依次追加 `suffix`、`totalText` 标注。
 * 标注只影响展示,不计入 `max` —— 需要"总长度含后缀"的旧调用点(如 team.js 的
 * `max-1` 口径)语义不同,保留原实现。
 *
 * @param {any} text - 待截断文本(按 `String()` 归一;null/undefined 视为空串)。
 * @param {number} max - 最多保留的 code point 数(负数/NaN 按 0)。
 * @param {{suffix?: string, totalText?: string|((total:number)=>string)}} [options]
 *   `suffix`:截断后追加的标记(如 `'…'`);`totalText`:总量标注,字符串里的
 *   `{total}` 会替换成原始 code point 总数,函数形态接收总数。二者都只在截断时追加。
 * @returns {string} 截断后的文本。
 */
export function clipCodePoints(text, max, options) {
  const s = String(text === undefined || text === null ? '' : text)
  const chars = [...s]
  const n = Number(max)
  const limit = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  if (chars.length <= limit) return s
  const opts = options || {}
  const suffix = opts.suffix === undefined ? '' : String(opts.suffix)
  let totalText = ''
  if (typeof opts.totalText === 'function') {
    try { totalText = String(opts.totalText(chars.length)) } catch { totalText = '' }
  } else if (typeof opts.totalText === 'string') {
    totalText = opts.totalText.replace(/\{total\}/g, String(chars.length))
  }
  return chars.slice(0, limit).join('') + suffix + totalText
}

/**
 * **版本自证告警行的唯一实现**(WP-21 / Q-03:此前 6 处各写一遍,措辞还漂了)。
 *
 * 输入是 `versionState()` 的形状(见 feature.js):
 * `{loaded, disk, error, mismatch, unverifiable, build:{changed}}`;
 * 返回**字符串数组**,调用方自行 `push` 进回执 / 用 `' | '` 拼日志。
 * 三种语义(顺序固定):版本不一致 → lib 源码变了但版本号没变 → 版本自证失效。
 *
 * 历史文案有两处差异,用 options 逐字保留,不做"统一":
 *   · `api_contract` / `workflow_state` 写「磁盘 v…」,其余写「磁盘 package.json v…」;
 *     `diskSource` 默认 `'package.json'`,传 `''` 得旧文案。
 *   · `relay_spawn` 的 build 文案是「—— 重启 DSH」且不单独报自证失效;
 *     传 `build:'short'` / `unverifiable:false`。
 *
 * @param {object|null} versions - `versionState()` 形状;缺字段按"不告警"处理。
 * @param {{diskSource?: string, build?: 'full'|'short'|false, unverifiable?: boolean}} [options]
 * @returns {string[]} 告警行(没有告警时为空数组)。
 */
export function versionWarnLines(versions, options) {
  const v = versions && typeof versions === 'object' ? versions : {}
  const opts = options && typeof options === 'object' ? options : {}
  const diskSource = opts.diskSource === undefined ? 'package.json' : String(opts.diskSource)
  const diskLabel = diskSource === '' ? '磁盘' : `磁盘 ${diskSource}`
  const loaded = v.loaded === undefined || v.loaded === null ? '' : String(v.loaded)
  const disk = v.disk === undefined || v.disk === null ? '' : String(v.disk)
  const lines = []
  if (v.mismatch === true) {
    lines.push(`⚠️ 版本不一致:进程内 v${loaded} ≠ ${diskLabel} v${disk} —— 部署后没重启`)
  }
  const buildMode = opts.build === undefined ? 'full' : opts.build
  if (v.build && v.build.changed === true && buildMode !== false) {
    lines.push(buildMode === 'short'
      ? '⚠️ lib/ 源码已变但版本号未变:进程内仍是旧代码 —— 重启 DSH'
      : '⚠️ lib/ 源码已变但版本号没变:进程内仍是旧代码,重启 DSH 后生效')
  }
  if (v.unverifiable === true && opts.unverifiable !== false) {
    lines.push(`⚠️ 版本自证失效:${v.error === undefined || v.error === null ? '' : String(v.error)}`)
  }
  return lines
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

// ── 通用小工具 ──────────────────────────────────────────────────────────────

export function fmtBytes(n) {
  const v = Number(n)
  if (!isFinite(v) || v <= 0) return '0 B'
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB`
  return `${(v / 1024 / 1024).toFixed(1)} MB`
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
