/**
 * dsh-dev-workflow — **门禁层**:项目根解析 / 激活门 / 需求确认门 / 状态文件定位。
 *
 * 三件事,各自对应手册里的三节:
 *   · **项目根**(§6.3 末条):`root=` 参数 → 角色绑定的项目根 → agent cwd → shell cwd → 进程 cwd。
 *     后两档是**推断**出来的,必须如实标 `inferred` —— 实测"忘带 root"会把一个无关目录
 *     记成已开工项目,之后 load/status 全按它走,还会拦住 `.active=off` 的清除。
 *   · **激活门**(§6.1):优先级 `off > 文件 > 记忆 > 状态文档 > 未激活`。
 *     `.active` 一票否决(`off`/`inactive`/`false`/`0`/`disabled`/`none`),并且它还能携带
 *     `stateName=` / `profile=` / `approval=skip`。**读失败 ≠ 不存在**:读不出来的 `.active`
 *     既不能当"没有文件"继续自动激活,也不能当"off"静默关停 —— 单列 `unreadable`。
 *     **D1**:无法识别的行(拼错 `offf`、未知键、未知 `approval=` 值)进 `warn`/`gateWarnings`,
 *     判定行为不变(文件仍算激活),但回执/渲染必须能看到告警。
 *   · **需求确认门**(§6.2):判据是需求文档的 **SHA256 指纹**;文档一改,上次那句
 *     "用户已确认"自动作废。指纹前统一做 BOM/CRLF 归一(编码变化不该造成假漂移)。
 *     插件侧记录丢了还能从状态文档里的机读标记恢复,恢复后照样走正常判定(漂移仍然判漂移)。
 *
 * 本层只读工作区(插件没有工作区**写**权限,手册 §6.5),落盘一律交回会话。
 */

import {
  ACTIVE_REL,
  DEFAULT_STATE_REL,
  DEFAULT_REQUIREMENT_REL,
} from './constants.js'
import {
  gateDecision,
  requirementDecision,
  requirementGatedRole,
  reqApprovalFromSection,
  sectionClaimsRegistered,
  withStateName,
  sanitizeStateName,
  canonicalRoot,
  sha256Hex,
  sha256HexBytes,
  makeTS,
  normalizeDocText,
  isExplicitActivationReason,
} from './utils.js'

/** `.active` 里的 `off` 一族(大小写不敏感,整行匹配)。与 utils.gateDecision 保持同一份词表。 */
const OFF_WORDS = ['off', 'inactive', 'false', '0', 'disabled', 'disable', 'none']
/** `.active` 里的 `approval=skip` 一族。 */
const SKIP_WORDS = ['skip', 'off', 'none', 'bypass']
/**
 * `.active` 里合法的**独立开关词**(off 一族之外)。
 * 其余独立非空行一律进 `warn` —— 判定行为不变(gateDecision 仍把文件当激活),
 * 但拼错的 `off`(如 `offf`)再也不能静默:它不会关项目,用户必须看到告警。
 */
const ON_WORDS = ['active', 'on', 'true', 'enabled', 'enable', '1']
/** 拼写建议只从这些词里猜(差距 > 2 就闭嘴,绝不乱猜)。 */
const SPELL_CANDIDATES = ['active'].concat(OFF_WORDS)

/** 编辑距离(短串,极小实现;只为"是否想写 off?"这类建议服务)。 */
function editDistance(a, b) {
  const s = String(a)
  const t = String(b)
  const dp = new Array(t.length + 1)
  for (let j = 0; j <= t.length; j += 1) dp[j] = j
  for (let i = 1; i <= s.length; i += 1) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= t.length; j += 1) {
      const tmp = dp[j]
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (s[i - 1] === t[j - 1] ? 0 : 1))
      prev = tmp
    }
  }
  return dp[t.length]
}

/** 给无法识别的独立行猜一个最近的目标词;猜不着返回空串。 */
function spellingSuggestion(word) {
  const w = String(word || '').toLowerCase()
  if (w === '') return ''
  let best = ''
  let bestD = Infinity
  for (const c of SPELL_CANDIDATES) {
    const d = editDistance(w, c)
    if (d < bestD) { bestD = d; best = c }
  }
  return bestD <= 2 ? best : ''
}

/** 读失败里哪些只是"文件不存在"(其余一律按"不可读"处理,绝不静默吞掉)。 */
function isMissingReadError(error) {
  if (error === undefined || error === null || error === '') return false
  const text = typeof error === 'string'
    ? error
    : String((error && error.code) || (error && error.message) || error)
  return /ENOENT|ENOTDIR/.test(text)
}

/**
 * 判断一次 `readMaybe` 结果是不是"文件存在但读不出来"。
 * 兼容两种 readMaybe 形状:feature.js 的新形状(`{exists,error,missing,unreadable}`)
 * 与旧形状(只有 `{exists,text,size,path}`,失败一律 exists:false)。
 */
function readUnreadable(f) {
  if (!f || f.exists === true) return false
  if (f.unreadable === true) return true
  if (f.missing === true) return false
  return f.error !== undefined && f.error !== null && f.error !== '' && isMissingReadError(f.error) === false
}

/** 读失败的可展示原因。 */
function readErrorText(f) {
  if (!f || f.exists === true) return ''
  const err = f.error
  if (err === undefined || err === null || err === '') return f.unreadable === true ? '读取失败' : ''
  return String((err && (err.message || err.code)) || err)
}

/**
 * 需求文档指纹前的**字节级归一**:剥开头 UTF-8 BOM(EF BB BF)、CRLF(0D 0A)→ LF(0A),
 * 其余字节原样保留。
 *
 * 与 `utils.normalizeDocText` 的文本口径一一对应(不 trim、不动孤立 CR、不做全角/半角
 * 转换),只是作用在**原始字节**上:这样 GBK 等非 UTF-8 文档也能按"字节有没有变"判漂移。
 * 先解码成文本再哈希会把非法序列全塌成 U+FFFD —— 两份不同的 GBK 字节可能算出同一个
 * 指纹,门就会在文档已改时仍判"已确认"(方向危险的假阴性)。
 *
 * @param {Buffer|Uint8Array|string} input - 原始字节。
 * @returns {Buffer} 归一后的字节(不修改入参)。
 */
function normalizeDocBytes(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input === undefined || input === null ? '' : input)
  let start = 0
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) start = 3
  if (buf.indexOf(0x0D, start) === -1) return buf.subarray(start)
  const out = Buffer.allocUnsafe(buf.length - start)
  let o = 0
  for (let i = start; i < buf.length; i += 1) {
    const b = buf[i]
    if (b === 0x0D && i + 1 < buf.length && buf[i + 1] === 0x0A) { out[o] = 0x0A; o += 1; i += 1 }
    else { out[o] = b; o += 1 }
  }
  return out.subarray(0, o)
}

/**
 * 解析 `docs/workflow/.active` 的正文。
 *
 * 只认"独立成行"的键值,不做 YAML —— 这个文件的全部用途就是三行开关,
 * 用 YAML 的代价(多一个解析面、多一类失败)换不来任何东西。
 *
 * **D1**:无法识别的非空行不再静默 —— 全部收进 `warn`(文案含"无法识别",
 * 疑似拼错 `off`/`active` 时附一句"是否想写 …?")。判定行为**不变**:
 * `warn` 只影响回执/渲染,不影响 `off`/`stateName`/`profile`/`approvalSkip`。
 *
 * @param {string} text - 文件正文(不存在时传空串)。
 * @returns {{off:boolean, stateName:string, profile:string, approvalSkip:boolean, engine:string, writeIsolation:string, warn:string[]}}
 *   `engine` 只可能是 `'on'` / `'off'` / `''`(未写/写错);引擎默认关,写错不会启用。
 *   `writeIsolation` 只可能是 `'warn'` / `'enforce'` / `''`(未写/写错);空串表示
 *   **不覆盖**档案级设置,未知值也绝不悄悄切成 enforce。
 */
export function parseActive(text) {
  const out = { off: false, stateName: '', profile: '', approvalSkip: false, engine: '', writeIsolation: '', warn: [] }
  const pushWarn = (msg) => { if (out.warn.indexOf(msg) === -1) out.warn.push(msg) }
  for (const raw of String(text === undefined || text === null ? '' : text).split(/\r\n|\r|\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const eq = /^([A-Za-z][\w-]*)\s*=\s*(.*)$/.exec(line)
    if (eq) {
      const key = eq[1].toLowerCase()
      const val = eq[2].trim()
      if (key === 'statename') out.stateName = val
      else if (key === 'profile') out.profile = val
      else if (key === 'engine') {
        /**
         * WP-24 / D-22:自动流程引擎的**项目级 opt-in**。值大小写不敏感,只认 on/off;
         * 未知值不启用(引擎默认关,写错绝不能变成"悄悄开")并进 warn。
         */
        const v = val.toLowerCase()
        if (v === 'on' || v === 'off') out.engine = v
        else {
          pushWarn(`无法识别的 ${ACTIVE_REL} 行:"${line}"(engine 只接受 on/off;未知值不会启用自动流程引擎)`)
        }
      } else if (key === 'writeisolation') {
        /**
         * 0.3.1 / D-26:写隔离的**项目级覆盖**。值大小写不敏感,只认 warn/enforce;
         * 未知值留空(不覆盖档案)并进 warn —— 写错绝不能变成"悄悄 enforce"。
         */
        const v = val.toLowerCase()
        if (v === 'warn' || v === 'enforce') out.writeIsolation = v
        else {
          pushWarn(`无法识别的 ${ACTIVE_REL} 行:"${line}"(writeIsolation 只接受 warn/enforce;未知值不会覆盖档案设置)`)
        }
      } else if (key === 'approval') {
        const skip = SKIP_WORDS.indexOf(val.toLowerCase()) !== -1
        out.approvalSkip = skip
        // 未知 approval 值不能静默:用户以为放行了,门却照锁 —— 比"没写"更危险
        if (!skip) pushWarn(`无法识别的 ${ACTIVE_REL} 行:"${line}"(approval 只接受 ${SKIP_WORDS.join('/')};未知值不会放行需求门)`)
      } else {
        pushWarn(`无法识别的 ${ACTIVE_REL} 行:"${line}"(未知键 ${key}=;只认 stateName= / profile= / approval= / engine= / writeIsolation=)`)
      }
      continue
    }
    const low = line.toLowerCase()
    if (OFF_WORDS.indexOf(low) !== -1) { out.off = true; continue }
    if (ON_WORDS.indexOf(low) !== -1) continue
    const hint = spellingSuggestion(low)
    pushWarn(`无法识别的 ${ACTIVE_REL} 行:"${line}"${hint !== '' ? `(是否想写 ${hint}?)` : '(只认 active / off 一族 / 键值行)'}`)
  }
  return out
}

/**
 * 状态文档的落点(§4.3,四个 `workflow_state_*` 工具同一条规则):
 * ① 显式 `stateName=` → `流程状态-<需求名>.md`;② 否则 `.active` 里的 `stateName=`;
 * ③ 都没有 → 档案里那份主文件名。
 *
 * 消毒在**本层**做,与 `state-tools` / `utils` 共用 `utils.sanitizeStateName` 的唯一实现
 * (WP-09 / B-20):`.active` 的 `stateName=` 与工具参数走同一函数。
 * 路径拼接本身仍交给 utils.withStateName。
 *
 * @param {object} profile - 已归一化的档案。
 * @param {string} explicitName - 本次调用显式传的 stateName。
 * @param {object} active - `parseActive()` 的结果。
 * @returns {string} 相对项目根的状态文件路径。
 */
export function stateFilePath(profile, explicitName, active) {
  const base = (profile && profile.state && profile.state.file) || DEFAULT_STATE_REL
  const name = sanitizeStateName(explicitName || (active && active.stateName) || '').name
  return name === '' ? base : withStateName(base, name)
}

/** 台账落点(档案 `state.ledger`)。 */
export function ledgerFilePath(profile) {
  return (profile && profile.state && profile.state.ledger) || 'docs/workflow/协作台账.md'
}

/** 需求文档落点(档案 `requirementFile`,缺省 `docs/workflow/项目经理.md`)。 */
export function requirementFilePath(profile) {
  return (profile && profile.requirementFile) || DEFAULT_REQUIREMENT_REL
}

/**
 * 建门禁。需要调用方提供"怎么读工作区文件"与"怎么反查角色绑定",
 * 因为这两件事各自依赖 ctx 与 store —— 本模块不去猜。
 *
 * @param {object} deps
 * @param {(rel:string, root:string) => {exists:boolean,text:string|null,size:number,path:string,error?:any}} deps.readMaybe
 * @param {(rel:string, root:string) => {exists:boolean,buffer:Buffer|null,error?:any}} [deps.readBytes]
 *   可选:能直接给原始字节时,需求文档指纹按**归一后的字节**算(GBK 等非 UTF-8 文档
 *   改了字节一定变指纹);缺失/失败时回落到 `readMaybe` 的 utf8 文本指纹。
 * @param {(agent:any) => string} deps.cwdOf
 * @param {(agent:any) => string} deps.rootOfRoleAgent
 * @param {(agent:any) => string} deps.workspaceRoot
 */
export function createGate(deps) {
  const readMaybe = deps.readMaybe
  const readBytes = typeof deps.readBytes === 'function' ? deps.readBytes : null
  const cwdOf = deps.cwdOf
  const rootOfRoleAgent = deps.rootOfRoleAgent
  const workspaceRoot = deps.workspaceRoot

  /**
   * 项目根从哪来。**显式算出来并标注来路**,不做静默回退 ——
   * `inferred: true` 的回执必须让调用者知道"这可能是按 cwd 猜的,不是你要的项目"。
   *
   * WP-09 / B-19:`root` 一律过 `canonicalRoot`(path.resolve + 盘符小写 + `/` 归一 +
   * 去尾斜杠),所以 `F:\p` / `f:\p` / `F:\p\` 会落到同一个项目槽。
   * `rootInferred` / `rootSource` 语义**不变**;`rootRaw` 保留归一前的可读写法
   * (仅用于回执/排障,不参与任何 key 计算)。
   */
  function resolveRootInfo(a, exec) {
    const argRoot = a && a.root !== undefined && a.root !== null ? String(a.root) : ''
    if (argRoot.trim() !== '') return { root: canonicalRoot(argRoot), rootRaw: argRoot, inferred: false, source: 'arg' }
    const agent = exec && exec.agent
    const roleRoot = agent ? rootOfRoleAgent(agent) : ''
    if (roleRoot !== '') return { root: canonicalRoot(roleRoot), rootRaw: String(roleRoot), inferred: false, source: 'role-binding' }
    const cwd = agent ? cwdOf(agent) : ''
    if (cwd) return { root: canonicalRoot(cwd), rootRaw: String(cwd), inferred: true, source: 'agent-cwd' }
    const ws = workspaceRoot()
    return { root: canonicalRoot(ws), rootRaw: String(ws === undefined || ws === null ? '' : ws), inferred: true, source: 'workspace-cwd' }
  }

  function resolveRoot(a, exec) {
    return resolveRootInfo(a, exec).root
  }

  /** 读 `.active`。文件不存在返回一个全空的解析结果;读失败单列 `unreadable`。 */
  function readActive(root) {
    const f = readMaybe(ACTIVE_REL, root)
    const unreadable = readUnreadable(f)
    const parsed = parseActive(f.exists ? f.text || '' : '')
    return Object.assign(parsed, {
      exists: f.exists === true,
      unreadable,
      error: unreadable ? readErrorText(f) : '',
      // D1:兼容 relay/spawn 的兜底读取(它们会找 `readActive().gateWarn`)
      gateWarn: parsed.warn.slice(),
    })
  }

  /**
   * D1:`.active` 的解析告警(结构化,供回执/渲染)。**只读** ——
   * 读不到/不存在都回空数组,绝不编造告警;判定行为仍走 `gateStateOf`。
   */
  function gateWarnings(root) {
    try {
      const act = readActive(String(root || ''))
      const raw = Array.isArray(act.gateWarn) ? act.gateWarn : (Array.isArray(act.warn) ? act.warn : [])
      return raw.map((w) => String(w === undefined || w === null ? '' : w)).filter((w) => w !== '')
    } catch { return [] }
  }

  /**
   * 当前这个根"是怎么激活的"(状态面显示与排障用)。
   * 优先级由 `gateDecision` 一处说了算,这里只负责把四个事实备齐。
   *
   * `profile` 可省:省略时状态文档按缺省主文件(`docs/workflow/流程状态.md`)探测 ——
   * 激活门的第三档本来就是"项目里已有 `流程状态.md`"这个**跨机器自愈**的兜底。
   *
   * @param {object} [detail] - 可选输出对象;调用方传了就填"读不到"的真实原因(给状态面用)。
   * @returns {'off'|'file'|'remembered'|'state-doc'|'unreadable'|'none'}
   */
  function gateStateOf(root, store, profile, detail) {
    // WP-09:store 里的键/`.active` 的目录一律用 canonicalRoot,避免同一项目三份 key
    const key = canonicalRoot(root)
    const out = detail && typeof detail === 'object' ? detail : null
    if (key === '') return 'none'
    const activeFile = readMaybe(ACTIVE_REL, key)
    const fileText = activeFile.exists ? String(activeFile.text || '') : ''
    const active = parseActive(fileText)
    const activeUnreadable = readUnreadable(activeFile)
    if (out) {
      out.activeFileExists = activeFile.exists === true
      out.activeFileError = activeUnreadable ? readErrorText(activeFile) : ''
    }
    // `.active` 读失败:既不能当"不存在"(会继续自动激活),也不能当 off(会静默关停)。
    if (activeUnreadable) return 'unreadable'
    // off 词表在 gate.js 一处判定(与 utils.gateDecision 对齐;`.active=none` 也认)。
    const remembered = !!(store && store.state.activeProjects[key])
    if (activeFile.exists === true && active.off) return 'off'
    const stateDoc = readMaybe(stateFilePath(profile, '', active), key)
    if (out) {
      out.stateDocExists = stateDoc.exists === true
      out.stateDocError = String((stateDoc.error && (stateDoc.error.message || stateDoc.error.code)) || stateDoc.error || '')
    }
    const gate = gateDecision({
      fileExists: activeFile.exists === true,
      fileText,
      remembered,
      stateDocExists: stateDoc.exists === true,
    })
    return gate
  }

  /** 激活门的判定(不落盘、不写记忆;`unreadable` = 读不出,按未激活处理)。 */
  function decide(root, store, profile) {
    return gateStateOf(root, store, profile)
  }

  function isActiveGateValue(gate) {
    return gate === 'file' || gate === 'remembered' || gate === 'state-doc'
  }

  function isActive(root, store, profile) {
    return isActiveGateValue(gateStateOf(root, store, profile))
  }

  /**
   * 记一笔"这个项目开工了"。**只有显式动作能解除 deactivate 抑制** ——
   * 预设自动激活那一路不许解除自己(它压根不该在被抑制的根上激活)。
   */
  function markActive(store, root, reason) {
    const key = canonicalRoot(root)
    if (key === '') return false
    const explicit = isExplicitActivationReason(reason)
    if (explicit && store.state.presetSuppressed[key]) delete store.state.presetSuppressed[key]
    const prev = store.state.activeProjects[key]
    store.state.activeProjects[key] = {
      at: makeTS(),
      reason: String(reason || ''),
      // 首次开工时间留着 —— "这个项目什么时候开的"只有这里答得上来
      since: prev && prev.since ? prev.since : makeTS(),
    }
    return true
  }

  /** 撤销开工记忆,并写下"别再自动开"的抑制(跨重启保留)。 */
  function deactivate(store, root) {
    const key = canonicalRoot(root)
    if (key === '') return false
    delete store.state.activeProjects[key]
    store.state.presetSuppressed[key] = { at: makeTS() }
    return true
  }

  function isSuppressed(store, root) {
    return !!store.state.presetSuppressed[canonicalRoot(root)]
  }

  // ── 需求确认门 ────────────────────────────────────────────────────────────

  /**
   * 需求文档的当前指纹。读不到就报 `exists:false` —— 门据此判 `doc_missing`/`doc_unreadable`,
   * **绝不**在"读不到"时当作"已确认"。
   *
   * 指纹在 **BOM/CRLF 归一后**计算:编辑器换行变化不该让"用户已确认"误作废;
   * 内容真的改了,指纹照样变。
   *
   * 修复:能拿到 `deps.readBytes` 时按**原始字节**归一后哈希(GBK 等非 UTF-8 文档改字节
   * 一定变指纹);拿不到时回落到原来的 utf8 文本指纹 —— 两条路径对 UTF-8 文档结果相同。
   */
  function requirementDoc(profile, root) {
    const rel = requirementFilePath(profile)
    if (readBytes) {
      let b = null
      try { b = readBytes(rel, root) } catch { b = null }
      if (b && b.exists === true && b.buffer !== undefined && b.buffer !== null) {
        const buf = Buffer.isBuffer(b.buffer) ? b.buffer : Buffer.from(b.buffer)
        // 展示用的文本优先取 readBytes 自带的 text,没有就按 UTF-8 解码(只影响字数展示,
        // 不参与指纹 —— GBK 解码成 U+FFFD 也不影响 digest 的字节口径)。
        const raw = typeof b.text === 'string' ? b.text : buf.toString('utf8')
        const normalized = normalizeDocText(raw)
        return {
          exists: true,
          rel,
          digest: sha256HexBytes(normalizeDocBytes(buf)),
          text: raw,
          normalizedChars: [...normalized].length,
          chars: [...raw].length,
          nonSpaceChars: normalized.replace(/\s+/g, '').length,
          unreadable: false,
          error: '',
          digestFrom: 'bytes',
        }
      }
    }
    const f = readMaybe(rel, root)
    if (!f.exists) {
      const unreadable = readUnreadable(f)
      return {
        exists: false, rel, digest: '', text: '', chars: 0, nonSpaceChars: 0,
        unreadable,
        error: unreadable ? readErrorText(f) : '',
      }
    }
    const raw = String(f.text || '')
    const normalized = normalizeDocText(raw)
    return {
      exists: true,
      rel,
      digest: sha256Hex(normalized),
      text: raw,
      normalizedChars: [...normalized].length,
      chars: [...raw].length,
      nonSpaceChars: normalized.replace(/\s+/g, '').length,
      unreadable: false,
      error: '',
      digestFrom: 'text',
    }
  }

  /**
   * 取本次批准记录:插件侧槽优先;槽里没有时回退读状态文档的**机读标记**(§6.2 自愈)。
   * 恢复出来的记录 `evidence` 为空 —— 它自然落到"这条是自证的"那一档,语义没有失真。
   */
  function approvalOf(store, profile, root, active) {
    const slot = store.state.projects[canonicalRoot(root)]
    if (slot && slot.requirement && slot.requirement.digest) {
      const rec = Object.assign({}, slot.requirement)
      // docPath:登记时写;老记录没有就按当前档案落点补上(status 用它点名"锁的是哪份文档")。
      if (!rec.docPath) rec.docPath = requirementFilePath(profile)
      return { approval: rec, restored: false }
    }
    const rel = stateFilePath(profile, '', active)
    const f = readMaybe(rel, root)
    if (!f.exists) return { approval: null, restored: false }
    const section = readSectionSafe(f.text || '', '需求确认')
    const recovered = reqApprovalFromSection(section)
    if (recovered) return { approval: Object.assign({}, recovered, { docPath: requirementFilePath(profile) }), restored: true }
    return { approval: null, restored: false, claimed: sectionClaimsRegistered(section) }
  }

  /**
   * 门的判定。返回 `requirementDecision` 的结果,外加"记录是恢复来的"与
   * "文档里自称登记过"这两个事实 —— 文案要分开说"从没登记过"与"登记记录已丢失"。
   *
   * 文档**存在但读不出**时单列 `doc_unreadable`(与 `doc_missing` 区分:前者是权限/IO 问题,
   * 后者是文件真没有);两者在 enforce 档下都锁门。
   */
  function evaluateRequirement(store, profile, root, active, mode) {
    const doc = requirementDoc(profile, root)
    const got = approvalOf(store, profile, root, active)
    const decision = requirementDecision({
      mode: mode.mode,
      approval: got.approval,
      docExists: doc.exists,
      docDigest: doc.digest,
      escape: !!(active && active.approvalSkip),
      docClaim: got.claimed === true,
    })
    // 读不出文档 ≠ 文档不存在:覆盖 state,但 skipped/disabled 是更明确的用户意图,保持原判。
    if (doc.unreadable && decision.state !== 'skipped' && decision.state !== 'disabled') {
      decision.state = 'doc_unreadable'
      decision.locked = mode.mode === 'enforce'
    }
    return Object.assign(decision, {
      doc,
      restored: got.restored === true,
      docClaim: got.claimed === true,
      docUnreadable: doc.unreadable === true,
      docError: doc.error || '',
      docPath: doc.rel,
      docNonSpaceChars: doc.nonSpaceChars,
    })
  }

  /**
   * 登记"用户已确认需求最终稿"。调用方负责先确认"只有主会话能调"。
   * 空文档/纯空白文档一律拒:门宣称"用户批准的是这一版",那一版必须真的有内容。
   */
  function registerApproval(store, profile, root, opts) {
    const o = opts || {}
    const doc = requirementDoc(profile, root)
    if (!doc.exists) return { ok: false, reason: doc.unreadable ? 'doc_unreadable' : 'doc_missing', doc }
    if (doc.unreadable) return { ok: false, reason: 'doc_unreadable', doc }
    if (!doc.nonSpaceChars || doc.nonSpaceChars < 1) return { ok: false, reason: 'doc_empty', doc }
    const slot = store.slotOf(root, profile.id)
    const rec = {
      digest: doc.digest,
      chars: doc.chars,
      nonSpaceChars: doc.nonSpaceChars,
      docPath: doc.rel,
      at: makeTS(),
      by: String(o.by || 'user'),
      note: String(o.note || ''),
      evidence: String(o.evidence || ''),
      evidenceMatch: String(o.evidenceMatch || ''),
    }
    slot.requirement = rec
    if (!Array.isArray(slot.requirementHistory)) slot.requirementHistory = []
    slot.requirementHistory.unshift({ digest: rec.digest, at: rec.at, by: rec.by, docPath: rec.docPath })
    if (slot.requirementHistory.length > 20) slot.requirementHistory = slot.requirementHistory.slice(0, 20)
    return { ok: true, record: rec, doc }
  }

  /** 这个角色此刻是否受门约束(受约束 + 门锁着 = 拦下)。 */
  function gatedRoles(profile) {
    const out = []
    for (const r of (profile && profile.roles) || []) {
      if (requirementGatedRole(r, profile.coordinator)) out.push(r.id)
    }
    return out
  }

  return {
    resolveRoot,
    resolveRootInfo,
    readActive,
    gateWarnings,
    gateStateOf,
    decide,
    isActive,
    markActive,
    deactivate,
    isSuppressed,
    requirementDoc,
    evaluateRequirement,
    registerApproval,
    gatedRoles,
    requirementGatedRole,
    stateFilePath,
    ledgerFilePath,
    requirementFilePath,
    // 供测试/排障:introspection 用
    offWords: OFF_WORDS.slice(),
  }
}

/** 读一个小节 —— 复用 utils 的规则,但容忍文件读不到。 */
function readSectionSafe(text, name) {
  const lines = String(text).split('\n')
  const isMarker = (l) => /^##\s/.test(l)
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
  if (hit === -1) return ''
  let end = lines.length
  inFence = false
  for (let i = hit + 1; i < lines.length; i += 1) {
    const l = lines[i]
    if (/^\s*```/.test(l)) { inFence = !inFence; continue }
    if (inFence) continue
    if (isMarker(l) && !/^###/.test(l.trim())) { end = i; break }
  }
  return lines.slice(hit + 1, end).join('\n').trim()
}
