/**
 * dsh-dev-workflow — **状态文档工具**:`workflow_state(action=status|load|save|use|approve)` 唯一入口。
 *
 * 0.1.x 的五个旧名分工具(status/load/save/use/approve 各占一个工具名)已在 **0.2.0 删除**:
 * 这里只剩统一入口 + 五个内部 action 实现,不再注册/返回任何旧工具名。
 *
 * 落盘(0.0.4,手册 §6.5):插件按 `sandboxPolicy.resolve({session})` + `fs.writeText`
 * **直接写**项目根之内的状态文档;失败(无 fs/无 actor/只读/沙箱拒绝)才回落
 * 「回传正文 `documentText` + 会话 `write`」。文件正文**不带 BEGIN/END 标记**;
 * `.active` 走同一条路,只写正文。
 *
 * 状态文件落点(§4.3):① 显式 `stateName=` → `流程状态-<需求名>.md`;
 * ② 否则读 `.active` 里的 `stateName=`;③ 都没有 → 主 `流程状态.md`。
 *
 * 回执口径:① `gate` 保留真实来源(`file`/`remembered`/`state-doc`/`unreadable`),
 * 不再一律写 `active`;② 四个工具都带 `version`/`versions`;③ 私有状态写盘失败要明说;
 * ④ 重写 `.active` 时保留既有其它行;⑤ **M1 落盘对账**:save 回执带
 * `documentSha256`/`bytes`,status 回执带 `persistCheck`;⑥ `.active` 结构化告警。
 */

import {
  ACTIVE_REL,
  APPROVAL_EVIDENCE_MS,
  FALLBACK_FULL_CHARS,
  MAIN_SESSION_ROLE,
} from './constants.js'
import {
  makeTS,
  summarize,
  buildDocument,
  verifyConfirmers,
  requirementStateText,
  requirementSectionRows,
  sha256Hex,
  sanitizeStateName,
  isBlankStateNameToken,
  normalizePhase,
  phaseOf,
  phaseNextSuggestion,
  versionWarnLines,
  canonicalRoot,
  ROOT_PROP,
} from './utils.js'
import {
  approvalCoversCycle,
  cycleChangedText,
  cycleLabel,
  cycleOf,
  ensureRequirementCycle,
} from './requirement-cycle.js'
// 0.4.0 / 阶段2:自动续跑摘要(status 与 relay action=status 同源;纯只读)
import { autoFlowSnapshot } from './engine.js'

/** §6.6 的截断口径 —— 都是硬数字,不是建议值。 */
export const LIMITS = {
  sectionChars: 1200,
  todoRows: 20,
  todoChars: 300,
  docSplitAt: 2048,
  docHalf: 1024,
  stateFileWarnBytes: 15360,
  /** WP-17:回落全文阈值(与 ledger 共用)。超过它默认只回摘要 + 写盘指令。 */
  fallbackFullChars: FALLBACK_FULL_CHARS,
}

/** `.active` 里的 off 一族(生成保留建议时要把它们清掉)。 */
const ACTIVE_OFF_WORDS = ['off', 'inactive', 'false', '0', 'disabled', 'disable', 'none']

/**
 * 占位写法(`-` / `(空)` / `无` / `none`)与不传等价 —— 实现已统一到 `utils.isBlankStateNameToken`
 * (WP-09);这里按原名转出,旧调用方无感。
 */
export { isBlankStateNameToken }

/**
 * 需求名要能安全地变成文件名片段。**唯一实现已上收到 `utils.sanitizeStateName`**
 * (WP-09 / B-20);此处保留字符串包装供旧调用方/测试使用。
 */
export function safeStateName(v) {
  return sanitizeStateName(v).name
}

/**
 * 这次读取是不是"存在但读不出"(B-01):`readMaybeFile` 用 `unreadable` 明确标记;
 * 注入的假 fs 可能只给 `exists:false + error`(没有 missing/unreadable),同样按读不出处理。
 * **只有明确"文件不存在"(`missing:true` 或没有 error)才允许当新文档建默认模板。**
 */
export function readIsUnreadable(f) {
  const v = f || {}
  if (v.unreadable === true) return true
  return v.exists !== true && v.missing !== true && !!v.error
}

export function readUnreadableText(f) {
  const v = f || {}
  return String(v.error || v.reason || 'IO/权限问题')
}

/** 按字符截断并标注总量(§6.6)。 */
export function clip(text, max) {
  const s = String(text === undefined || text === null ? '' : text)
  const chars = [...s]
  if (chars.length <= max) return { text: s, clipped: false, total: chars.length }
  return { text: chars.slice(0, max).join(''), clipped: true, total: chars.length }
}

/** 待办只列**未完成**的前 N 条,每条再截。 */
export function clipTodos(section, limit) {
  const L = limit || LIMITS
  const out = []
  let open = 0
  for (const raw of String(section).split('\n')) {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+\[(\s*)\]\s*([\s\S]*)$/.exec(raw)
    if (!m) continue
    open += 1
    if (out.length >= L.todoRows) continue
    const c = clip(m[2], L.todoChars)
    out.push(`- [ ] ${c.text}${c.clipped ? ` …(共 ${c.total} 字)` : ''}`)
  }
  return { rows: out, open, shown: out.length }
}

/** 全文 > 2048 字时只给前后各 1024 字(中间省略)。 */
export function clipFull(text, limit) {
  const L = limit || LIMITS
  const chars = [...String(text)]
  if (chars.length <= L.docSplitAt) return { text: String(text), elided: false, total: chars.length }
  return {
    text: `${chars.slice(0, L.docHalf).join('')}\n\n…(中间省略 ${chars.length - L.docHalf * 2} 字,全文共 ${chars.length} 字)…\n\n${chars.slice(-L.docHalf).join('')}`,
    elided: true,
    total: chars.length,
  }
}

/**
 * 状态文档 `.active` 的建议内容:以现有文件为底,**保留未知键/注释**,
 * 只清掉旧 `stateName=` 行,再写 `stateName=`。
 * 之前直接回一段 `active / stateName=…` 让会话整篇重写,会把 `approval=skip`、`profile=` 清掉。
 *
 * **off 一票否决(B-02)**:当前文件里有 off 行时,默认建议仍是 off(绝不静默改成 active,
 * 否则任意角色一行 `use` 就能解除用户停工)。只有显式 `{clearOff:true}`
 * (仅主会话/协调者的 `workflow_state action=use force=true` 会传)才换成 active。
 */
export function activeSuggestion(currentText, nm, options) {
  const opts = options || {}
  const src = String(currentText === undefined || currentText === null ? '' : currentText)
  const keep = []
  const offWords = []
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const kv = /^([A-Za-z][\w-]*)\s*=\s*(.*)$/.exec(line)
    if (kv) {
      const key = kv[1].toLowerCase()
      if (key === 'statename') continue
      // 未知键与 profile/approval 一律原样保留(注释行也保留)
      keep.push(line)
      continue
    }
    if (line.startsWith('#')) { keep.push(line); continue }
    if (ACTIVE_OFF_WORDS.indexOf(line.toLowerCase()) !== -1) { offWords.push(line); continue }
    keep.push(line)
  }
  const out = []
  if (offWords.length > 0 && opts.clearOff !== true) out.push(offWords[0])
  else out.push('active')
  for (const line of keep) {
    if (opts.clearOff === true && ACTIVE_OFF_WORDS.indexOf(line.toLowerCase()) !== -1) continue
    if (line.toLowerCase() !== 'active') out.push(line)
  }
  if (String(nm || '') !== '') out.push(`stateName=${nm}`)
  return out.join('\n')
}

/**
 * 建状态工具(唯一入口 `workflow_state` + 五个内部 action 实现)。
 * @param {object} deps - `{ ctx, cfg, rt }`。
 */
export function createStateTools(deps) {
  const rt = deps.rt
  const NAME = rt.name
  /** 版本自证字段(四个工具都带;renderState 已有渲染分支)。 */
  function versionFields() {
    const versions = typeof rt.versionState === 'function'
      ? rt.versionState()
      : { loaded: rt.version || '', disk: '', error: '', mismatch: false, unverifiable: false }
    return { version: rt.version, versions }
  }

  /**
   * WP-19/Q-06:失败要有日志,不能只回一个空数组/undefined。
   * rt 由 feature 注入 `logger`;单测/嵌入没有 logger 时保持静默(但仍不吞掉控制流)。
   */
  function warn(msg, e) {
    try {
      rt.logger?.warn?.(`[${NAME}] ${msg}${e ? `:${(e && e.message) || e}` : ''}`)
    } catch { /* 日志失败不影响主流程 */ }
  }

  /**
   * WP-19/E-05:`health` 段与 `relay action=status` **同源字段**
   * (store / profiles / team / skills)。任何一段失败都要在 status 里看得见,
   * 而不是"0 条/正常"。
   */
  function healthOf(root, profile, exec) {
    const teamBoard = rt.teamBoard
    const rootAgent = (rt.rootAgentOf && exec && exec.agent) ? (rt.rootAgentOf(exec.agent) || null) : null
    return {
      store: {
        ok: rt.store.health.ok === true && !rt.store.health.blocked,
        blocked: !!rt.store.health.blocked,
        error: String(rt.store.health.error || ''),
        bytes: Number(rt.store.health.lastWriteBytes || 0),
        warn: Number(rt.store.warnBytes || 0) > 0 && Number(rt.store.health.lastWriteBytes || 0) >= Number(rt.store.warnBytes || 0),
      },
      profiles: (() => {
        try {
          const d = typeof rt.profileDiagnostics === 'function' ? rt.profileDiagnostics() : null
          return d
            ? { ok: d.ok !== false, error: String(d.error || ''), invalid: Array.isArray(d.invalid) ? d.invalid.length : 0 }
            : { ok: true, error: '', invalid: 0 }
        } catch (e) {
          warn('读取 profiles 健康状态失败', e)
          return { ok: false, error: String((e && e.message) || e), invalid: 0 }
        }
      })(),
      team: (() => {
        try {
          if (!teamBoard || typeof teamBoard.health !== 'function') return { ok: true, enabled: false, error: '' }
          const h = teamBoard.health(rootAgent) || {}
          return { ok: !h.lastError, enabled: h.enabled === true, error: String(h.lastError || ''), listFailures: Number(h.listFailures || 0) }
        } catch (e) {
          warn('读取任务板健康状态失败', e)
          return { ok: false, enabled: false, error: String((e && e.message) || e) }
        }
      })(),
      skills: (() => {
        try {
          const registered = typeof rt.skillsRegistered === 'function' ? rt.skillsRegistered() === true : true
          return {
            ok: registered,
            registered,
            error: registered ? '' : '随包技能未注册:宿主 skills.registerProvider 缺失或注册抛错(查启动日志)',
          }
        } catch (e) {
          warn('读取技能注册健康状态失败', e)
          return { ok: false, registered: false, error: String((e && e.message) || e) }
        }
      })(),
    }
  }

  /**
   * WP-18:技能目录按**会话 cwd** 匹配,24 份里有 11 份栈专属技能无法按项目栈过滤
   * (宿主 `SkillProvider.list` 只收 cwd)。只在技能确实可见时提示一句,不做栈探测。
   */
  function roleSkillsHintOf(view) {
    const v = view || {}
    if (Number(v.count || 0) <= 0) return ''
    return 'ℹ️ 技能按会话 cwd 匹配;11 份栈专属技能无法按项目栈过滤,按需加载即可(与本项目无关的忽略)'
  }

  /**
   * WP-17:回落全文的截断口径。
   * @returns {{full:boolean, documentText?:string, omitted?:object}}
   */
  function fallbackBody(bodyText, full, what) {
    const chars = [...String(bodyText || '')].length
    if (full === true || chars <= LIMITS.fallbackFullChars) return { full: true, documentText: String(bodyText || '') }
    return {
      full: false,
      omitted: {
        documentTextOmitted: true,
        documentChars: chars,
        documentBytes: Buffer.byteLength(String(bodyText || ''), 'utf8'),
        documentSha256: sha256Hex(String(bodyText || '')),
        threshold: LIMITS.fallbackFullChars,
        note: `${what || '正文'} ${chars} 字超过回落阈值 ${LIMITS.fallbackFullChars} —— 默认只回摘要 + 写盘指令;要全文请传 full=true 重跑`,
      },
    }
  }

  /** 兼容旧 rt(单测/嵌入):没有 rt.markActive 时回落到 gate.markActive。 */
  function markActiveCompat(root, reason) {
    if (typeof rt.markActive === 'function') return rt.markActive(root, reason)
    return rt.gate.markActive(rt.store, root, reason)
  }

  /** 只读角色可以读状态,但不能借 save/use 让插件代写工作区。 */
  function callerIsReadonly(exec) {
    try { return rt.roles.callerReadonly(rt.store, exec && exec.agent).readonly === true } catch { return false }
  }

  /**
   * WP-03 的 fail-closed 版本:判定抛错时按只读处理。
   * 只用于**新合并入口**的写类 action —— `workflow_state` 在只读白名单里,
   * 白名单放行后执行期的这道判定就是唯一闸门,不能 fail-open。
   */
  function callerIsReadonlyStrict(exec) {
    try { return rt.roles.callerReadonly(rt.store, exec && exec.agent).readonly === true } catch { return true }
  }

  /** 需求门文案:补上 `doc_unreadable` 这一档(utils 的 requirementStateText 只有七态)。 */
  function requirementStateTextOf(info) {
    const v = info || {}
    if (v.state === 'doc_unreadable') {
      const docPath = String(v.docPath || '(需求文档)')
      const gated = Array.isArray(v.gatedRoles) && v.gatedRoles.length > 0 ? v.gatedRoles.map((r) => `@${r}`).join('/') : '(无)'
      return `需求确认:**需求文档读不出**(${docPath} 存在但读取失败:${v.docError || 'IO/权限'})`
        + ` —— 与"文档不存在"不同,但门必须按未确认处理:${gated} 会被拦下。修好权限/编码后重跑 workflow_state action=status。`
    }
    return requirementStateText(v)
  }

  /** D1:`.active` 解析告警。新 gate 提供 `gateWarnings(root)`;没有就回空数组(不阻断)。 */
  function gateWarnOf(root) {
    try {
      if (!rt.gate || typeof rt.gate.gateWarnings !== 'function') return []
      const list = rt.gate.gateWarnings(root)
      if (!Array.isArray(list)) return []
      return list.map((w) => String(w === undefined || w === null ? '' : w)).filter((w) => w !== '')
    } catch { return [] }
  }

  /** B-24/A-06:档案健康快照(解析失败/非法字段),没有就省略字段(旧 rt 兼容)。 */
  function profilesOf() {
    try { return typeof rt.profileDiagnostics === 'function' ? rt.profileDiagnostics() : undefined } catch (e) {
      warn('读取 profiles 诊断失败', e)
      return undefined
    }
  }

  /**
   * M1 落盘对账:把插件槽里记录的"最近一次 save 回传全文指纹"与磁盘现在的文件比。
   *
   * **只读**(F-16b):只 `readMaybe` + sha256,不写槽、不触发 `save()` ——
   * status 对账绝不能变成"顺手把整份状态又写一遍"。
   *
   * @returns {{match:boolean|null, expected:string, actual:string, relPath:string, at:string, reason?:string}}
   *   `match=null` = 没有落盘记录,无从对账(不冒充一致,也不冒充不一致)。
   */
  function persistCheckOf(root, slot, fallbackRel) {
    const rec = slot && slot.lastSaveDigest && typeof slot.lastSaveDigest === 'object' ? slot.lastSaveDigest : null
    const recRel = rec ? String(rec.relPath || rec.path || '') : ''
    const relPath = recRel !== '' ? recRel : String(fallbackRel || '')
    const expected = rec ? String(rec.sha256 || '') : ''
    const f = relPath === '' ? { exists: false, text: '' } : rt.readMaybe(relPath, root)
    const exists = f.exists === true
    const actual = exists ? sha256Hex(f.text || '') : ''
    if (!rec || expected === '') {
      return {
        match: null, expected: '', actual, relPath, at: '',
        reason: exists
          ? '插件没有这份状态文档的落盘记录(未通过 workflow_state action=save 渲染过)→ 无法对账'
          : '状态文档不存在,且插件没有落盘记录',
      }
    }
    const at = String(rec.at || '')
    if (!exists) {
      return {
        match: false, expected, actual: '', relPath, at,
        reason: f && f.unreadable === true
          ? `状态文档 ${relPath} 存在但读不出(权限/IO/编码),无法对账`
          : `状态文档 ${relPath} 不存在(保存后未落盘或被删除)`,
      }
    }
    if (actual !== expected) {
      return {
        match: false, expected, actual, relPath, at,
        reason: '磁盘内容与 workflow_state action=save 回传的全文不一致(文件被改动或追加)',
      }
    }
    return { match: true, expected, actual, relPath, at }
  }

  /** 消毒结果的不合格原因 → 回执里给人看的说明。 */
  function stateNameReasonText(reason) {
    switch (String(reason || '')) {
      case 'path': return '含路径分隔符/盘符前缀(拒绝,避免路径穿越)'
      case 'dots': return '以点开头/结尾或整串是点(拒绝)'
      case 'placeholder': return '是占位写法(忽略)'
      case 'chars': return '含非法文件名字符(已替换为 -)'
      case 'length': return '超过 60 字(已截断)'
      default: return '被归一'
    }
  }

  /**
   * WP-09 / E-03:`stateName` 的来源与应用结果(显式参数 vs `.active` vs 默认),
   * 供回执点名"你传的名字到底有没有被用、实际落到哪个文件"。
   *
   * @param {string} explicitName - 工具参数里的 stateName(原样)。
   * @param {{active?:object}} [opts] - `active` 显式给出时用它(use 工具不读 .active 的 stateName)。
   * @returns {{stateNameRaw:string, stateNameApplied:string, stateNameSource:string,
   *   stateNameChanged:boolean, stateNameOk:boolean, stateNameIgnored:string, stateNameNote:string}}
   */
  function stateNameView(explicitName, opts) {
    const o = opts || {}
    const explicitProvided = explicitName !== undefined && explicitName !== null && String(explicitName).trim() !== ''
    const argBlank = explicitProvided && isBlankStateNameToken(explicitName)
    const argRaw = explicitProvided ? String(explicitName) : ''
    const argInfo = explicitProvided && !argBlank ? sanitizeStateName(explicitName) : null
    const active = o.active !== undefined ? o.active : null
    const activeRaw = String((active && active.stateName) || '')
    const activeInfo = activeRaw === '' ? { name: '', changed: false, ok: true, raw: '', reason: 'blank' } : sanitizeStateName(activeRaw)
    const argUsable = !!(argInfo && argInfo.name !== '')
    const activeUsable = activeInfo.name !== ''
    let source = 'default'
    let raw = ''
    let info = { name: '', changed: false, ok: true, raw: '', reason: 'blank' }
    if (argUsable) { source = 'arg'; raw = argRaw; info = argInfo }
    else if (activeUsable) { source = '.active'; raw = activeRaw; info = activeInfo }
    else if (activeRaw !== '' && activeInfo.changed === true) {
      // .active 里的 stateName 非法/被占位:按默认文件执行,但必须点名(不能静默)
      raw = activeRaw
      info = activeInfo
    }
    const ignored = explicitProvided && !argBlank && !argUsable ? argRaw : ''
    if (ignored !== '' && raw === '') raw = ignored
    const changed = info.changed === true || (explicitProvided && !argUsable && !argBlank)
    let note = ''
    if (ignored !== '') {
      const reason = argInfo ? argInfo.reason : 'placeholder'
      note = `⚠️ stateName "${ignored}" ${stateNameReasonText(reason)} → **已忽略**;`
        + (source === '.active'
          ? `本次沿用 ${ACTIVE_REL} 的 stateName "${raw}"(实际文件见 targetPath)`
          : '本次按主状态文档执行(实际文件见 targetPath)')
    } else if (source === 'arg' && info.changed === true) {
      note = `⚠️ stateName "${raw}" ${stateNameReasonText(info.reason)} → **已替换为 "${info.name}"**(实际文件见 targetPath)`
    } else if (source === '.active' && info.changed === true) {
      note = `⚠️ ${ACTIVE_REL} 的 stateName "${raw}" ${stateNameReasonText(info.reason)} → **已替换为 "${info.name}"**`
    } else if (source === 'default' && info.changed === true) {
      note = `⚠️ ${ACTIVE_REL} 的 stateName "${raw}" ${stateNameReasonText(info.reason)} → **已忽略**,本次用主状态文档`
    }
    return {
      stateNameRaw: raw,
      stateNameApplied: info.name,
      stateNameSource: source,
      stateNameChanged: changed,
      stateNameOk: info.name !== '' ? info.ok === true : ignored === '',
      stateNameIgnored: ignored,
      stateNameNote: note,
    }
  }

  /** 把 `stateNameView()` 的结果摊进回执(非法/被替换时带说明)。 */
  function stateNameFields(view, rel) {
    const out = {
      stateNameRaw: view.stateNameRaw,
      stateNameApplied: view.stateNameApplied,
      stateNameSource: view.stateNameSource,
      stateNameChanged: view.stateNameChanged === true,
      stateNameOk: view.stateNameOk === true,
      targetPath: rel,
    }
    if (view.stateNameIgnored) out.stateNameIgnored = view.stateNameIgnored
    if (view.stateNameNote) out.stateNameNote = view.stateNameNote
    return out
  }

  /** 读 `.active`(带 no-stateName 兜底),再算 stateName 应用结果。 */
  function stateNameViewFor(profile, root, explicitName) {
    return stateNameView(explicitName, { active: rt.gate.readActive(root) })
  }

  function stateRelFor(profile, root, explicitName) {
    const active = rt.gate.readActive(root)
    // 占位写法按"没传"处理;其余原样交给 gate.stateFilePath 走**同一个** sanitizeStateName
    const arg = isBlankStateNameToken(explicitName) ? '' : explicitName
    return rt.gate.stateFilePath(profile, arg, active)
  }

  function requirementViewOf(profile, root) {
    const mode = rt.reqMode()
    const active = rt.gate.readActive(root)
    const d = rt.gate.evaluateRequirement(rt.store, profile, root, active, mode)
    // 0.3.2:轮次信息随门判定一起回(文案/status 用同一份,不各自再读一次槽)
    const slot = (rt.store && rt.store.state && rt.store.state.projects)
      ? (rt.store.state.projects[canonicalRoot(root)] || null)
      : null
    const cycle = cycleOf(slot)
    const covered = d.state === 'approved'
      && approvalCoversCycle(slot, cycle.id, { restored: d.restored === true })
    return {
      decision: d,
      slot,
      cycle,
      info: {
        state: d.state, mode: mode.mode, raw: mode.raw, rawKnown: mode.known,
        docPath: d.docPath || rt.gate.requirementFilePath(profile),
        docChars: d.doc ? d.doc.chars : 0,
        docNonSpaceChars: d.docNonSpaceChars || 0,
        docUnreadable: d.docUnreadable === true,
        docError: d.docError || '',
        approval: d.approval, digestWas: d.digestWas, digestNow: d.digestNow,
        restored: d.restored === true,
        cycleId: cycle.id, cycle: cycleLabel(cycle), cycleApproved: covered,
        cycleChanged: d.state === 'approved' && !covered,
        gatedRoles: rt.gate.gatedRoles(profile),
      },
    }
  }

  /**
   * 0.3.2:需求确认文案带**第 N 轮**。门判 approved 但批准属于旧轮/旧标记 →
   * 按 `cycleChangedText` 说清"旧轮批准已失效",不能显示成已登记。
   */
  function requirementViewTextOf(info) {
    const v = info || {}
    const cycleText = String(v.cycle || cycleLabel(v.cycleId))
    if (v.cycleChanged === true) {
      return `${cycleText} | ${cycleChangedText({
        cycleId: v.cycleId,
        digestWas: String((v.approval && v.approval.digest) || ''),
        digestNow: String(v.digestNow || ''),
      })}`
    }
    return `${cycleText} | ${requirementStateTextOf(v)}`
  }

  /**
   * 需求确认**小节**的渲染口径:批准属于旧轮时按 `cycle_changed` 落小节(默认分支
   * 视为当前轮未登记),避免同一份回执里"门说旧批准失效、小节却写已登记"。
   */
  function requirementSectionInfoOf(info) {
    const v = info || {}
    return v.cycleChanged === true ? Object.assign({}, v, { state: 'cycle_changed' }) : v
  }

  /**
   * 0.3.2:把刚登记的批准钉到**当前需求轮次**。
   *
   *   · 批准记录写 `cycleId` —— 门用它判"这条批准属于哪一轮";
   *   · 同步 `slot.requirementCycle.approved*`(审计/status 用);
   *   · 旧轮批准不会因为这次登记复活(只动当前轮)。
   *
   * @returns {number} 本次登记的轮次 id。
   */
  function bindApprovalToCycle(slot, record) {
    if (!slot || !record || typeof record !== 'object') return 0
    ensureRequirementCycle(slot, '', makeTS())
    const cyc = cycleOf(slot)
    record.cycleId = cyc.id
    if (slot.requirement && typeof slot.requirement === 'object') slot.requirement.cycleId = cyc.id
    slot.requirementCycle = Object.assign({}, cyc, {
      approvedDigest: String(record.digest || ''),
      approvedAt: String(record.at || ''),
      approvedBy: String(record.by || 'user'),
    })
    return cyc.id
  }

  /**
   * 门判定与小节文字**对账**(§6.2)。同一次回执里不许出现两种互斥结论 ——
   * 修之前的实测形态是第一行「未登记」、隔 6 行的小节却写「✅ 已登记」。
   * **以门判定为准**,并在小节前面加一段裁定说明为什么、该怎么办。
   */
  function reconcileRequirementSection(sectionText, info) {
    const declared = String(sectionText || '')
    const unreadable = info && info.state === 'doc_unreadable'
    // utils 的 requirementSectionRows 没有 doc_unreadable 分支:按 doc_missing 生成正文,
    // 由本层在最前面补一段"读取失败 ≠ 不存在"的裁定说明。
    const rowsInfo = unreadable ? Object.assign({}, info, { state: 'doc_missing' }) : info
    const authoritativeBase = requirementSectionRows(rowsInfo)
    const authoritative = unreadable
      ? `> ⚠️ 需求文档**读取失败**(存在但读不出:${info.docError || 'IO/权限'}) —— 无法核对批准的是哪一版,**按未确认处理**;`
        + '修好权限/编码后重跑 workflow_state action=status。\n\n' + authoritativeBase
      : authoritativeBase
    const sectionSaysRegistered = /已登记|已漂移/.test(declared)
    const gateSaysOpen = info.state === 'approved' || info.state === 'skipped' || info.state === 'disabled'
    if (declared === '') return authoritative
    if (sectionSaysRegistered && !gateSaysOpen) {
      return `> ⚠️ **本小节与门判定不一致**:小节文字记着一次登记,而门判定是「${info.state}」。`
        + '**以门判定为准**(它读的是磁盘上的需求文档指纹,小节文字是历史文本,可能被改写或截断)。\n'
        + `> 处置:按上面的出路重新登记;或者删掉本小节里那句已失效的"已登记"。\n\n${authoritative}`
    }
    return authoritative
  }

  /** 生成"只切 stateName、保留其它行"的 `.active` 建议(读现有文件 + 覆盖 stateName 行)。 */
  function suggestionFor(root, nm, options) {
    const cur = rt.readMaybe(ACTIVE_REL, root)
    return activeSuggestion(cur.exists ? cur.text : '', nm, options)
  }

  // ── status ────────────────────────────────────────────────────────────────

  /** status 的内部实现:只被统一入口 `workflow_state` 调用,不再自带工具名/描述/schema。 */
  const statusTool = {
    async execute(args, exec) {
      const a = args || {}
      const root = rt.gate.resolveRoot(a, exec)
      const resolved = rt.resolveProfile(root, a.profile)
      const profile = resolved.profile
      const slot = rt.store.slotOf(root, profile.id)
      const gateDetail = {}
      const gate = rt.gate.gateStateOf(root, rt.store, profile, gateDetail)
      const rootActive = rt.gate.isActive(root, rt.store, profile)
      const suppressed = rt.gate.isSuppressed(rt.store, root)
      const req = requirementViewOf(profile, root)
      /**
       * 0.4.0 / 阶段2:自动续跑摘要(只读)。`autoFlowSnapshot` 只读槽 + `.active`,
       * 不写槽、不落盘;enabled/halted/goal/budget 与 relay action=status 同源。
       */
      const autoFlow = (() => {
        try {
          const act = rt.gate && typeof rt.gate.readActive === 'function' ? rt.gate.readActive(root) : {}
          return autoFlowSnapshot(slot, act, profile)
        } catch {
          return autoFlowSnapshot(slot, {}, profile)
        }
      })()
      // 0.3.2:需求轮次摘要(渲染"需求轮次:第 N 轮(已批准/未批准)")
      const requirementCycle = {
        id: req.info && req.info.cycleId ? req.info.cycleId : 1,
        approved: !!(req.info && req.info.state === 'approved' && req.info.cycleApproved === true),
        approvedDigest: req.info && req.info.cycleApproved === true
          ? String((req.info.approval && req.info.approval.digest) || (req.cycle && req.cycle.approvedDigest) || '')
          : '',
      }
      const ledgerRel = rt.gate.ledgerFilePath(profile)
      const ver = versionFields()
      // D1:`.active` 无法识别的行(拼错 off/未知键/未知 approval 值)必须出现在回执里
      const gateWarn = gateWarnOf(root)
      const profiles = profilesOf()
      // WP-19:health 与 relay status 同源;任何一段失败都能在本工具看到原因。
      const health = healthOf(root, profile, exec)
      // WP-18:技能可见时才提示"栈专属技能无法按项目过滤"。
      const roleView = rt.skills.roleSkillsView(root)

      // `.active` 存在但读不出:无法判定 off/stateName,按未激活处理并如实标注
      if (gate === 'unreadable') {
        return {
          op: 'status', status: 'inactive', root, gate, gateSource: gate,
          autoStart: false, presetSuppressed: suppressed, presetAuto: rt.presetAutoPayload(),
          gateWarn, profiles, health,
          requirementView: requirementViewTextOf(req.info),
          requirementCycle,
          autoFlow,
          note: `${ACTIVE_REL} **存在但读取失败**(${gateDetail.activeFileError || 'IO/权限问题'})—— 无法判定 off/stateName,`
            + '按**未激活**处理(不会自动激活,也不会假装 off);修好权限/编码后重跑本工具。',
          ...ver,
        }
      }

      if (gate !== 'file' && gate !== 'remembered' && gate !== 'state-doc') {
        return {
          op: 'status', status: 'inactive', root, gate, gateSource: gate,
          autoStart: gate === 'none' && !suppressed,
          presetSuppressed: suppressed,
          presetAuto: rt.presetAutoPayload(),
          gateWarn, profiles, health,
          // 门的答案与激活态无关:未激活的项目里,生产角色同样要等确认
          requirementView: requirementViewTextOf(req.info),
          requirementCycle,
          autoFlow,
          note: gate === 'off'
            ? `${ACTIVE_REL} 写了 off:本项目被**显式关闭**,不会自动激活;要去掉这行才恢复`
            : '未激活 —— 但**不需要建任何文件**:直接 relay action=kickoff goal="<一句话需求>" 一次派齐角色,'
              + '或 relay_spawn role=<角色> 逐个派(首用即自动开工,记在插件状态里)。'
              + `只有要固定 stateName=/profile= 才需要建 ${ACTIVE_REL}(内容 active);要显式关掉就写 off。`
              + (suppressed
                ? ' ⚠️ 另外:本项目**被用户显式关闭过**(relay action=deactivate,该记录已落盘、跨重启保留),'
                  + '所以**进入 dsh-dev-workflow 预设不会再自动激活它**;显式 kickoff / relay_spawn 仍可开工,并且会当场解除这条抑制。'
                : ''),
          ...ver,
        }
      }

      const rel = stateRelFor(profile, root, '')
      const nameView = stateNameViewFor(profile, root, '')
      const cur = rt.readMaybe(rel, root)
      // M1 落盘对账(只读;不写槽、不落盘 —— F-16b)
      const persistCheck = persistCheckOf(root, slot, rel)
      if (!cur.exists) {
        return {
          op: 'status', status: 'active', root, gate, gateSource: gate, targetPath: rel, hasState: false,
          ...stateNameFields(nameView, rel),
          todoOpen: 0, progress: '', profileId: profile.id,
          ...(resolved.unknown ? { unknownProfile: resolved.unknown } : {}),
          ledgerPending: (slot.ledger || []).length,
          ledgerFileExists: rt.readMaybe(ledgerRel, root).exists,
          ledgerTarget: ledgerRel,
          roleSkills: roleView.text,
          roleSkillsHint: roleSkillsHintOf(roleView) || undefined,
          apiSkill: rt.skills.apiSkillView(rootActive).text,
          apiLint: slot.apiLint || null,
          presetAuto: rt.presetAutoPayload(),
          presetSuppressed: suppressed,
          gateWarn, profiles, health,
          persistCheck,
          requirementView: requirementViewTextOf(req.info),
          requirementCycle,
          autoFlow,
          note: `已激活但尚无状态文档(profile=${profile.id}${resolved.unknown ? `,未知 profile ${resolved.unknown} 已回退 standard` : ''})`,
          ...ver,
        }
      }
      const s = summarize(cur.text)
      const p = clip(s.progress, LIMITS.sectionChars)
      const phase = phaseOf(cur.text)
      return {
        op: 'status', status: 'active', root, gate, gateSource: gate, targetPath: rel, hasState: true,
        ...stateNameFields(nameView, rel),
        // WP-12/F-04:机器可读阶段;没有 marker 时如实报 null,不猜。
        phase: phase ? phase.phase : null,
        phaseAt: phase ? phase.at : undefined,
        phaseNext: phase ? phaseNextSuggestion(phase.phase) : undefined,
        todoOpen: s.todoOpen,
        progress: p.text, progressClipped: p.clipped, progressTotal: p.total,
        profileId: profile.id,
        ...(resolved.unknown ? { unknownProfile: resolved.unknown } : {}),
        ledgerPending: (slot.ledger || []).length,
        presetSuppressed: suppressed,
        ledgerFileExists: rt.readMaybe(ledgerRel, root).exists,
        ledgerTarget: ledgerRel,
        roleSkills: roleView.text,
        roleSkillsHint: roleSkillsHintOf(roleView) || undefined,
        apiSkill: rt.skills.apiSkillView(rootActive).text,
        apiLint: slot.apiLint || null,
        presetAuto: rt.presetAutoPayload(),
        gateWarn, profiles, health,
        persistCheck,
        requirementView: requirementViewTextOf(req.info),
        requirementCycle,
        autoFlow,
        requirement: reconcileRequirementSection(s.requirement, requirementSectionInfoOf(req.info)),
        note: cur.size > LIMITS.stateFileWarnBytes ? '状态文件超 15KB,建议折叠早期记录' : '正常',
        ...ver,
      }
    },
  }

  // ── load ──────────────────────────────────────────────────────────────────

  const loadTool = {
    async execute(args, exec) {
      const a = args || {}
      const root = rt.gate.resolveRoot(a, exec)
      const resolved = rt.resolveProfile(root, a.profile)
      const profile = resolved.profile
      const gateDetail = {}
      const gate = rt.gate.gateStateOf(root, rt.store, profile, gateDetail)
      const ver = versionFields()
      if (gate === 'unreadable') {
        return {
          op: 'load', status: 'inactive', root, gate, gateSource: gate, profileId: profile.id,
          note: `${ACTIVE_REL} 存在但**读取失败**(${gateDetail.activeFileError || 'IO/权限问题'})—— 按未激活处理,不注入任何状态;修好后重试`,
          ...ver,
        }
      }
      if (gate !== 'file' && gate !== 'remembered' && gate !== 'state-doc') {
        return {
          op: 'load', status: 'inactive', root, gate, gateSource: gate, profileId: profile.id,
          note: '未激活:不注入任何状态。要开工先 relay action=kickoff 或 relay_spawn(会自动激活)',
          ...ver,
        }
      }
      const rel = stateRelFor(profile, root, a.stateName)
      const nameView = stateNameViewFor(profile, root, a.stateName)
      const cur = rt.readMaybe(rel, root)
      // B-14:读失败 ≠ 文件不存在。按 absent 返回会让调用方用默认模板重建整篇文档。
      if (readIsUnreadable(cur)) {
        return {
          op: 'load', status: 'unreadable', root, gate, gateSource: gate, targetPath: rel, profileId: profile.id,
          ...stateNameFields(nameView, rel),
          ...(resolved.unknown ? { unknownProfile: resolved.unknown } : {}),
          note: `状态文档 ${rel} **存在但读不出**(${readUnreadableText(cur)}) —— 按"读不到"处理,不注入任何状态;`
            + '先备份并修好权限/编码/占用,再重试。**读不到 ≠ 文件不存在**,不要用默认模板重建。',
          ...ver,
        }
      }
      if (!cur.exists) {
        return {
          op: 'load', status: 'absent', root, gate, gateSource: gate, targetPath: rel, profileId: profile.id,
          ...stateNameFields(nameView, rel),
          ...(resolved.unknown ? { unknownProfile: resolved.unknown } : {}),
          note: '无状态文档。按新流程走:先让 ① 项目经理开工',
          ...ver,
        }
      }
      const s = summarize(cur.text)
      const req = requirementViewOf(profile, root)
      const p = clip(s.progress, LIMITS.sectionChars)
      const o = clip(s.outputs, LIMITS.sectionChars)
      const ap = clip(s.apiSpecs, LIMITS.sectionChars)
      const t = clip(s.todos, LIMITS.sectionChars)
      const cl = clip(s.contractLog, LIMITS.sectionChars)
      const rk = clip(s.risks, LIMITS.sectionChars)
      const todos = clipTodos(s.todos)
      // WP-17/T-05:默认只回小节;全文摘要只有 full=true 才算/才回 ——
      // "算了不渲染"是纯浪费,回执里也不再有 summary。
      const full = a.full === true ? clipFull(cur.text) : null
      return {
        op: 'load', status: 'loaded', root, gate, gateSource: gate, targetPath: rel, profileId: profile.id,
        ...stateNameFields(nameView, rel),
        ...(resolved.unknown ? { unknownProfile: resolved.unknown } : {}),
        title: s.title,
        progress: p.text, progressClipped: p.clipped, progressTotal: p.total,
        requirementView: requirementViewTextOf(req.info),
        requirement: reconcileRequirementSection(s.requirement, requirementSectionInfoOf(req.info)),
        outputs: o.text, outputsClipped: o.clipped,
        apiSpecs: ap.text, apiSpecsClipped: ap.clipped,
        todos: t.text, todoOpen: todos.open, todoShown: todos.shown, todoRows: todos.rows,
        contractLog: cl.text, contractLogClipped: cl.clipped,
        risks: rk.text, risksClipped: rk.clipped,
        ...(full ? { summary: full.text, summaryElided: full.elided, summaryTotal: full.total } : {}),
        note: todos.open > todos.shown
          ? `待办共 ${todos.open} 条未完成,只列了前 ${todos.shown} 条(§6.6 上限)`
          : (full
            ? `状态文档 ${full.total} 字(全文摘要已包含)`
            : `状态文档 ${[...String(cur.text)].length} 字;要全文摘要传 full=true`),
        ...ver,
      }
    },
  }

  // ── save ──────────────────────────────────────────────────────────────────

  const saveTool = {
    async execute(args, exec) {
      const a = args || {}
      const root = rt.gate.resolveRoot(a, exec)
      const resolved = rt.resolveProfile(root, a.profile)
      const profile = resolved.profile
      const gateDetail = {}
      const gate = rt.gate.gateStateOf(root, rt.store, profile, gateDetail)
      const ver = versionFields()

      // `.active` 存在但读不出:不能沿用旧逻辑"读不到当没激活"去顺手自动激活
      if (gate === 'unreadable') {
        return {
          op: 'save', status: 'inactive', root, gate, gateSource: gate, profileId: profile.id,
          note: `${ACTIVE_REL} 存在但**读取失败**(${gateDetail.activeFileError || 'IO/权限问题'}) —— 无法判定 off/stateName,`
            + '本次**不生成任何文档**(避免猜错流程/覆盖别人的状态文档);修好权限/编码后重试',
          ...ver,
        }
      }

      // 先把状态文档的现状读出来 —— "读不出"必须在**任何写/激活之前**判定(B-01)。
      const active = rt.gate.readActive(root)
      const nameView = stateNameView(a.stateName, { active })
      const nm = nameView.stateNameSource === 'arg' ? nameView.stateNameApplied : ''
      const rel = rt.gate.stateFilePath(profile, nameView.stateNameSource === 'arg' ? String(a.stateName) : '', active)
      const gateNm = sanitizeStateName(active.stateName).name
      const cur = rt.readMaybe(rel, root)

      // B-01:状态文档**存在但读不出** → 不 buildDocument(默认模板会整篇覆盖)、不写盘、不记摘要。
      if (readIsUnreadable(cur)) {
        return {
          op: 'save', status: 'unreadable', ok: false, root, gate: gate || 'active', gateSource: gate, targetPath: rel,
          ...stateNameFields(nameView, rel),
          written: false, writeTo: rel, profileId: profile.id, stateName: nameView.stateNameApplied || gateNm,
          mergedFrom: 'unreadable',
          ...(a.requirementApproval !== undefined && a.requirementApproval !== null && a.requirementApproval !== false
            ? {
              requirementApproval: {
                ok: false, op: 'rejected', reason: 'state_unreadable',
                note: '状态文档读不出 —— 本次**没有登记需求**(避免在无法渲染/落盘时留下半截凭据);修好后重试。',
              },
            }
            : {}),
          ...ver,
          note: `状态文档 ${rel} **存在但读不出**(${readUnreadableText(cur)}) —— 本次**不生成、不写盘、不覆盖**:`
            + '默认模板会把进度/产出/风险清空。先备份并修好权限/编码/占用,再重试;**读不到 ≠ 文件不存在**。',
        }
      }

      // 保存状态**本身**就是开工行为 —— 不再因为没 .active 就拒绝,而是顺手把项目记进插件状态
      let autoActivated = false
      if (gate !== 'file' && gate !== 'remembered' && gate !== 'state-doc') {
        if (gate === 'off') {
          return {
            op: 'save', status: 'inactive', ok: false, root, gate, gateSource: gate, profileId: profile.id,
            ...stateNameFields(nameView, rel),
            note: `${ACTIVE_REL} 写了 off:本项目被显式关闭,不生成任何文档。要去掉这行才恢复`,
            ...ver,
          }
        }
        autoActivated = markActiveCompat(root, 'workflow_state:save')
      }

      const slot = rt.store.slotOf(root, profile.id)
      // WP-12:显式 phase 先校验;非法值不写 marker,只回执点名(不改旧阶段)。
      const phaseInfo = (a.phase === undefined || a.phase === null || String(a.phase).trim() === '')
        ? null
        : normalizePhase(a.phase)
      const caller = exec && exec.agent
      const callerRole = rt.roles.roleSlotOfAgent(rt.store, caller)
      // 子会话判定不能只看 header.parentSession —— 角色子会话还有一条更强的信号:
      // 它的 agent id 就在本项目的角色绑定表里。两条任一成立即按子会话走。
      const isChildCaller = rt.parentOf(caller) !== null || callerRole !== null

      const ledgerRel = rt.gate.ledgerFilePath(profile)

      /**
       * `currentText` **只在插件读不到磁盘时兜底**。
       * 磁盘读得到却用模型手上那份,会让"子会话先 load 拿到全文、主会话随后推进了进度、
       * 子会话再 save 一次"变成**进度静默回退**(实测风险最高的现场)。
       */
      const diskText = cur.exists ? cur.text : null
      const suppliedText = typeof a.currentText === 'string' && a.currentText !== '' ? a.currentText : ''
      const currentTextIgnored = suppliedText !== '' && diskText !== null
      const baseText = diskText !== null ? diskText : (suppliedText !== '' ? suppliedText : null)
      const mergedFrom = diskText !== null ? 'plugin-fs' : (suppliedText !== '' ? 'session-currentText' : 'default-template')

      // ── 需求确认登记(与状态落盘**同一个入口**) ──
      let registration = null
      if (a.requirementApproval !== undefined && a.requirementApproval !== null && a.requirementApproval !== false) {
        const req = typeof a.requirementApproval === 'object' && !Array.isArray(a.requirementApproval) ? a.requirementApproval : null
        if (!req || Object.keys(req).length === 0) {
          registration = {
            ok: false, op: 'rejected', reason: 'invalid_param',
            note: 'requirementApproval 需要至少 {by:"user",note:"<用户原话摘要>"}(或等价字段)—— 传 {} 视为**无效参数**,'
              + '本次没有登记(避免一次误调用把"用户已确认"钉在空对象上)。',
          }
        } else if (isChildCaller) {
          registration = {
            ok: false, op: 'rejected', reason: 'delegated_caller',
            note: '只有主会话能登记「用户已确认需求最终稿」—— 角色子会话**问不到用户**(ask_user_question 对'
              + '归属另一个活动 agent 的子会话直接抛 DELEGATED_CALLER)。把要问的问题发给调度者,由它代问并登记。',
          }
        } else {
          const doc = rt.gate.requirementDoc(profile, root)
          if (!doc.exists) {
            registration = {
              ok: false, op: 'rejected', reason: doc.unreadable ? 'doc_unreadable' : 'doc_missing',
              note: doc.unreadable
                ? `需求文档 ${doc.rel} **存在但读取失败**(${doc.error || 'IO/权限'}) —— 读不到内容就无从钉住版本;`
                  + '修好权限/编码后重试(不要把它当成"文档不存在"去新建一份)。'
                : `读不到需求文档 ${doc.rel} —— 无从钉住"用户批准的是哪一版"。先让 ① 项目经理产出它;路径不同则在档案里加 requirementFile。`,
            }
          } else if (doc.nonSpaceChars === 0) {
            registration = {
              ok: false, op: 'rejected', reason: 'doc_empty',
              note: `需求文档 ${doc.rel} 是空文件/纯空白 —— 门宣称"用户批准的是这一版",这一版必须真的有内容;`
                + '先写出需求再登记。',
            }
          } else {
            const evidence = rt.askUserEvidence ? rt.askUserEvidence(caller, root) : { seen: false, match: '' }
            const r = rt.gate.registerApproval(rt.store, profile, root, {
              by: req.by, note: req.note,
              evidence: evidence.seen ? `已观测到登记前 ${Math.round(APPROVAL_EVIDENCE_MS / 60000)} 分钟内本会话调用过 ask_user_question` : '',
              evidenceMatch: evidence.match || '',
            })
            if (!r.ok) {
              registration = { ok: false, op: 'rejected', reason: r.reason, note: '需求文档不满足登记条件:需要非空(至少一个非空白字符)且可读。' }
            } else {
              // 0.3.2:登记只对**当前轮**有效(写 cycleId + 同步 requirementCycle.approved*)
              const cycleId = bindApprovalToCycle(slot, r.record)
              registration = {
                ok: true, op: 'registered',
                digest: r.record.digest, chars: r.record.chars, at: r.record.at, by: r.record.by,
                docPath: r.record.docPath || r.doc.rel,
                evidence: r.record.evidence, docNonSpaceChars: r.record.nonSpaceChars,
                cycle: cycleId, cycleLabel: cycleLabel(cycleId),
                note: r.record.evidence === ''
                  ? '已登记,但**未观测到向用户提问** —— 这条登记是自证的,请人工核对'
                  : '已登记(已观测到本轮向用户提问)',
              }
              rt.store.pushLedger(slot, {
                ts: makeTS(), from: MAIN_SESSION_ROLE, to: '(需求)', status: '✅ 需求已确认',
                note: `${cycleLabel(cycleId)};登记人=${r.record.by};指纹=${String(r.record.digest).slice(0, 12)}…;对象=${r.record.docPath || r.doc.rel}`,
                summary: String(req.note || ''),
              })
            }
          }
        }
      }

      // 门状态在**登记之后**再算一次 —— 同一份回执里"刚登记完"就该显示已登记
      const reqInfo = requirementViewOf(profile, root).info

      const verification = (a.contractRevision && typeof a.contractRevision === 'object')
        ? verifyConfirmers(a.contractRevision.confirmedBy, {
          roles: profile.roles.map((r) => r.id),
          ledger: slot.ledger || [],
          roleAgents: slot.roleAgents || {},
          waiting: (rt.relayCoordinator ? rt.relayCoordinator(root, profile).waiting : {}),
        })
        : null

      const documentText = buildDocument(baseText, Object.assign({}, a, {
        header: { coordinator: profile.coordinator },
        requirement: requirementSectionInfoOf(reqInfo),
        contractRevision: verification ? Object.assign({}, a.contractRevision, { verification }) : a.contractRevision,
        ...(phaseInfo && phaseInfo.ok ? { phase: phaseInfo.phase } : {}),
      }))
      const savedPhase = phaseOf(documentText)
      const s = summarize(documentText)
      // 落盘正文 = 状态文档本身(**不带 BEGIN/END 标记**);标记只是回执里的阅读边界。
      // 之前把带标记的整串当文件内容:第二次 save 会把旧标记再包一层,且 M1 指纹
      // 与“写标记之间的正文”永远对不上。现在文件正文与指纹是同一串。
      const bodyText = documentText
      const documentSha256 = sha256Hex(bodyText)
      const documentBytes = Buffer.byteLength(bodyText, 'utf8')
      // B-26:回执里的 progress 也按 §6.6 截断(与 status 同一口径),不再随文档越长越大。
      const p = clip(s.progress, LIMITS.sectionChars)

      if (a.role) {
        rt.store.pushLedger(slot, {
          ts: makeTS(), from: String(a.role), to: '(状态)', status: '✅ 已完成',
          note: 'workflow_state action=save', summary: a.nextStep ? `下一步:${a.nextStep}` : '状态保存',
        })
      }
      rt.bumpStat(slot, 'stateSaves')
      rt.activity.stateSaves = (rt.activity.stateSaves || 0) + 1

      const gateHintNeeded = nm !== '' && nm !== gateNm
      let activeWritten = false
      let activeWriteError = ''
      if (gateHintNeeded) {
        const activeText = suggestionFor(root, nm)
        const aw = (!callerIsReadonly(exec) && rt.writeWorkspace)
          ? await rt.writeWorkspace(root, ACTIVE_REL, activeText, exec)
          : { ok: false, code: 'READONLY_CALLER', reason: '只读角色调用:不代写 .active' }
        activeWritten = aw.ok === true
        if (!activeWritten) activeWriteError = `${aw.code || ''}${aw.reason ? `:${aw.reason}` : ''}`
        // B-22:`.active` 变了(激活/stateName 切换)→ 技能目录缓存当场失效。
        if (activeWritten && typeof rt.invalidateSkills === 'function') {
          try { rt.invalidateSkills() } catch { /* 缓存失效尽力而为,不影响落盘结果 */ }
        }
      }
      const gateHint = gateHintNeeded && !activeWritten
        ? `;并把 ${ACTIVE_REL} 写成下面这段(**保留你原有的其它行**,别整篇重写 —— approval=skip/profile= 丢了会改变门的行为):\n${suggestionFor(root, nm)}`
        : ''
      // 0.0.4:插件按 sandboxPolicy 直接写;失败才回落“回全文 → 会话 write”。
      const wr = (!callerIsReadonly(exec) && rt.writeWorkspace)
        ? await rt.writeWorkspace(root, rel, bodyText, exec)
        : { ok: false, code: 'READONLY_CALLER', reason: '只读角色调用:不代写,回落全文交有写权限的一方' }
      const written = wr.ok === true
      // B-12:只有**真的写盘成功**才更新摘要。写在盘之前落库,会让写失败后的对账
      // 长期误报"落盘不一致/文件不存在",并把下一次成功的判断也弄脏。
      if (written && slot && typeof slot === 'object') {
        slot.lastSaveDigest = { relPath: rel, sha256: documentSha256, bytes: documentBytes, at: makeTS() }
      }
      /**
       * M-06 / D-14:角色 save 成功后把**任务板里它的任务**标完成(自动回写)。
       * 口径:
       *   · 只在**写盘成功**时做(`renderOnly`/回落全文/`dryRun` 一律不碰任务板);
       *   · 失败只当告警(`taskSync.ok=false`),**不改变 save 结果**;
       *   · 找不到 in_progress 任务不会替角色 claim(`completeRoleTask` 自己保证)。
       */
      const roleForTask = String(a.role === undefined || a.role === null ? '' : a.role).trim()
      /**
       * 0.3.1 / D-26:**save 成功即交还单写者租约**。
       * 只有"真的写盘成功 + 传了 role + 租约正由该角色持有"才清;renderOnly/dryRun/
       * 写失败都不动租约(否则一次失败的保存会把别的角色的保护状态清掉)。
       * 口径与下面任务板回写一致:role 参数就是"这个角色这一轮做完了"的声明。
       */
      let writeLeaseReleased = null
      if (written && a.dryRun !== true && slot && typeof slot === 'object' && roleForTask !== ''
        && slot.writeLease && typeof slot.writeLease === 'object'
        && String(slot.writeLease.role || '') === roleForTask) {
        writeLeaseReleased = {
          role: String(slot.writeLease.role || ''),
          expiresAt: String(slot.writeLease.expiresAt || ''),
        }
        slot.writeLease = null
      }
      let taskSync = null
      if (written && roleForTask !== '' && a.dryRun !== true) {
        const board = rt.teamBoard
        if (!board || typeof board.completeRoleTask !== 'function') {
          taskSync = { ok: false, reason: 'unavailable', error: '任务板模块未就绪(没有 completeRoleTask)' }
        } else {
          try {
            const rootAgent = (typeof rt.rootAgentOf === 'function' && exec && exec.agent)
              ? (rt.rootAgentOf(exec.agent) || exec.agent)
              : (exec && exec.agent)
            const sync = await board.completeRoleTask(rootAgent, { root, role: roleForTask })
            taskSync = {
              ok: sync && sync.ok === true,
              ...(sync && sync.taskId ? { taskId: String(sync.taskId) } : {}),
              ...(sync && sync.reason ? { reason: String(sync.reason) } : {}),
              ...(sync && sync.error ? { error: String(sync.error) } : {}),
            }
          } catch (e) {
            taskSync = { ok: false, reason: 'error', error: String((e && e.message) || e) }
          }
        }
      }
      const saved = rt.save()
      const persistFailed = saved === false
      if (persistFailed && registration && registration.ok) {
        registration.persisted = false
        registration.note = `${registration.note};⚠️ 私有状态写盘失败,**登记未持久化**(重启后靠状态文档机读标记恢复)`
      }
      // WP-17:直写失败回落正文超过阈值 → 默认只回摘要 + 写盘指令;full=true 才回全文。
      const fb = written ? { full: true } : fallbackBody(bodyText, a.full, '状态文档正文')
      const fallbackNote = !written && !fb.full ? `\n${fb.omitted.note}` : ''
      return {
        op: 'save', status: written ? 'written' : 'rendered', ok: written, root, gate: gate || 'active', gateSource: gate, targetPath: rel,
        ...stateNameFields(nameView, rel),
        written,
        ...(written ? {} : { writeTo: rel, renderOnly: true }),
        profileId: profile.id,
        stateName: nameView.stateNameApplied || gateNm,
        // WP-12:阶段写回执/文档;非法值点名但不覆盖旧 marker。
        ...(savedPhase ? { phase: savedPhase.phase, phaseAt: savedPhase.at } : {}),
        ...(phaseInfo && !phaseInfo.ok ? { phaseOk: false, phaseNote: phaseInfo.reason + '(本次未改阶段)' } : {}),
        // 只有回落路径才回正文(让会话 write);成功直写时只回指纹/摘要,省掉整份文档的双付费。
        // 回落正文 > 8000 字时默认不贴全文(见 fallbackBody),full=true 才回。
        ...(written ? {} : {
          writeError: `${wr.code || ''}${wr.reason ? `:${wr.reason}` : ''}`,
          ...(fb.full ? { documentText: fb.documentText } : fb.omitted),
        }),
        // M1:对**正文**的 sha256(hex) 与 utf8 字节数 —— status 的 persistCheck 用它比对磁盘
        documentSha256,
        bytes: documentBytes,
        mergedFrom, progress: p.text, progressClipped: p.clipped, progressTotal: p.total, todoOpen: s.todoOpen,
        ledgerPending: (slot.ledger || []).length,
        ledgerFileExists: typeof rt.readMaybe === 'function' ? rt.readMaybe(ledgerRel, root).exists : undefined,
        ledgerTarget: ledgerRel,
        todosProvided: a.todos !== undefined && a.todos !== null,
        todoNote: (a.todos === undefined || a.todos === null) && Number(s.todoOpen) > 0
          ? '待办来自旧文档/默认模板;`todos` 是**整段覆盖**,要更新请显式传(空数组=清空)'
          : undefined,
        requirementView: requirementViewTextOf(reqInfo),
        requirementApproval: registration,
        // M-06:任务板回写结果(ok/taskId/reason/error);失败只是告警,不影响 written/ok
        ...(taskSync ? { taskSync } : {}),
        // 0.3.1:本角色持有且已交还的单写者租约(仅写盘成功时)
        ...(writeLeaseReleased ? { writeLeaseReleased } : {}),
        contractVerification: verification,
        // 「顺手激活」必须如实回报 —— 否则用户以为"我只保存了一份文档",下次 load/status 却按已开工走
        autoActivated,
        reverseActivated: autoActivated ? 'relay action=deactivate' : undefined,
        currentTextIgnored,
        ...(activeWritten ? { activeWritten: true } : {}),
        ...(activeWriteError !== '' ? { activeWriteError } : {}),
        storePersist: persistFailed ? 'failed' : 'ok',
        ...(persistFailed ? { storePersistError: String(rt.store.health && rt.store.health.error || '') } : {}),
        ...(resolved.unknown ? { unknownProfile: resolved.unknown } : {}),
        note: `渲染完成(合并来源=${mergedFrom});`
          + (written
            ? `已由插件写入 ${rel}(无需再 write)`
            : (fb.full
              ? `插件直写失败(${wr.reason || wr.code || '未知'}),把 documentText(状态文档正文,不带 BEGIN/END)write 到 ${rel}`
              : `插件直写失败(${wr.reason || wr.code || '未知'}),正文超过 ${LIMITS.fallbackFullChars} 字默认不贴全文 —— 重跑本工具带 full=true 取 documentText,或按上面的摘要续写后再 save 到 ${rel}`)
              + (isChildCaller ? '(你是子会话:贴全文发回调度者代落盘)' : '(你是主会话,直接 write)'))
          + gateHint
          + (autoActivated ? `\n⚠️ 本次调用**顺手把项目记成了已开工**(首用自动激活)。要撤销:${'relay action=deactivate'}` : '')
          + (currentTextIgnored ? '\n⚠️ 你传的 currentText **被忽略了** —— 磁盘上那份更新,以磁盘为准(避免进度回退)' : '')
          + (persistFailed
            ? `\n⚠️ **私有状态写盘失败**:本次台账/登记/激活记忆**未持久化**(重启后需靠状态文档的机读标记恢复登记;台账可用 relay action=ledger 重新生成)。`
              + `原因:${String(rt.store.health && rt.store.health.error || '未知')}`
            : '')
          + (nameView.stateNameNote ? `\n${nameView.stateNameNote}` : '')
          + fallbackNote,
        ...ver,
      }
    },
  }

  // ── approve(D-7:独立审批入口 + 证据) ─────────────────────────────────────

  /**
   * 独立审批入口。与 `save requirementApproval` 的区别:
   *   · 要求**证据**(登记前 30 分钟内主会话调用过 `ask_user_question`),或显式
   *     `selfCertified=true`(红字,标明"这条是模型自证的");
   *   · 只有主会话能调;`track` 档无证据放行但红字,`enforce` 档拒绝。
   */
  const approveTool = {
    async execute(args, exec) {
      const a = args || {}
      const root = rt.gate.resolveRoot(a, exec)
      const resolved = rt.resolveProfile(root, a.profile)
      const profile = resolved.profile
      const ver = versionFields()
      const slot = rt.store.slotOf(root, profile.id)
      const caller = exec && exec.agent
      const callerRole = rt.roles.roleSlotOfAgent(rt.store, caller)
      const isChildCaller = rt.parentOf(caller) !== null || callerRole !== null
      if (isChildCaller) {
        return {
          op: 'approve', status: 'rejected', reason: 'delegated_caller', root, profileId: profile.id,
          note: '只有主会话能登记「用户已确认需求最终稿」—— 角色子会话问不到用户。把要问的问题发给调度者,由它代问并登记。',
          ...ver,
        }
      }
      const mode = rt.reqMode()
      if (mode.mode === 'off') {
        return {
          op: 'approve', status: 'disabled', root, profileId: profile.id,
          note: `需求确认门已关(requirementApproval=${mode.raw || 'off'})—— 不需要登记,也不会拦人。`,
          ...ver,
        }
      }
      const doc = rt.gate.requirementDoc(profile, root)
      if (!doc.exists || doc.unreadable) {
        return {
          op: 'approve', status: 'rejected', reason: doc.unreadable ? 'doc_unreadable' : 'doc_missing',
          root, profileId: profile.id, docPath: doc.rel,
          note: doc.unreadable
            ? `需求文档 ${doc.rel} **存在但读取失败**(${doc.error || 'IO/权限'}) —— 读不到内容就无从钉住版本;修好后重试。`
            : `读不到需求文档 ${doc.rel} —— 先让 @pm 产出需求终稿;路径不同则在档案里写 requirementFile。`,
          ...ver,
        }
      }
      if (!doc.nonSpaceChars) {
        return { op: 'approve', status: 'rejected', reason: 'doc_empty', root, profileId: profile.id, docPath: doc.rel, note: `需求文档 ${doc.rel} 是空文件/纯空白,不能登记。`, ...ver }
      }
      const evidence = rt.askUserEvidence ? rt.askUserEvidence(caller, root) : { seen: false, match: '' }
      const selfCertified = a.selfCertified === true
      const trackMode = mode.mode === 'track'
      if (!evidence.seen && !selfCertified && !trackMode) {
        return {
          op: 'approve', status: 'evidence_required', root, profileId: profile.id, docPath: doc.rel, docChars: doc.chars,
          note: '未观测到登记前 30 分钟内主会话调用 `ask_user_question` —— 默认拒绝"模型自证"。'
            + '先向用户提问并拿到确认,再重试;确需无证据登记时显式传 selfCertified=true(回执/台账会红字标明"自证")。',
          nextActions: [
            'ask_user_question 问用户“是否确认这版需求”,拿到回答后重试 workflow_state action=approve',
            '或 workflow_state action=approve selfCertified=true(模型自证,红字留痕;track 档才默认放行)',
            `.active 写 approval=skip(用户侧逃生阀,不算"用户已确认")`,
          ],
          ...ver,
        }
      }
      const r = rt.gate.registerApproval(rt.store, profile, root, {
        by: a.by, note: a.note,
        evidence: evidence.seen
          ? `已观测到登记前 ${Math.round(APPROVAL_EVIDENCE_MS / 60000)} 分钟内本会话调用过 ask_user_question`
          : (selfCertified ? 'selfCertified=true(模型自证,未观测到提问)' : 'track 档:未要求证据'),
        evidenceMatch: evidence.match || '',
      })
      if (!r.ok) {
        return { op: 'approve', status: 'rejected', reason: r.reason, root, profileId: profile.id, docPath: doc.rel, note: '需求文档不满足登记条件。', ...ver }
      }
      // 0.3.2:批准只登记在**当前轮**;旧轮批准自动失效(新轮开始时已清空)
      const cycleId = bindApprovalToCycle(slot, r.record)
      rt.store.pushLedger(slot, {
        ts: makeTS(), from: MAIN_SESSION_ROLE, to: '(需求)', status: '✅ 需求已确认(approve)',
        note: `${cycleLabel(cycleId)};登记人=${r.record.by};指纹=${String(r.record.digest).slice(0, 12)}…;对象=${r.record.docPath || doc.rel};证据=${evidence.seen ? 'ask_user_question' : (selfCertified ? '自证' : 'track')}`,
        summary: String(a.note || ''),
      })
      const saved = rt.save()
      const persistFailed = saved === false
      return {
        op: 'approve', status: 'approved', root, profileId: profile.id,
        digest: r.record.digest, at: r.record.at, by: r.record.by, docPath: r.record.docPath || doc.rel,
        docChars: r.record.chars, evidence: r.record.evidence,
        cycle: cycleId, cycleLabel: cycleLabel(cycleId),
        selfCertified: selfCertified || undefined,
        trackMode: trackMode || undefined,
        ledgerPending: (slot.ledger || []).length,
        persisted: persistFailed ? false : undefined,
        note: (evidence.seen
          ? '已登记(已观测到本轮向用户提问)'
          : (selfCertified
            ? '⚠️ 已登记但**未观测到向用户提问** —— 这条是模型自证(selfCertified=true),请人工核对'
            : '⚠️ track 档:无证据也登记(红字);enforce 档会拒绝'))
          + (persistFailed ? '\n⚠️ 私有状态写盘失败,登记未持久化(重启后靠状态文档机读标记恢复)' : ''),
        ...ver,
      }
    },
  }

  // ── use ───────────────────────────────────────────────────────────────────

  const useTool = {
    async execute(args, exec) {
      const a = args || {}
      const root = rt.gate.resolveRoot(a, exec)
      const resolved = rt.resolveProfile(root, a.profile)
      const profile = resolved.profile
      const active = rt.gate.readActive(root)
      // use 只按**工具参数**切文件,不沿用 .active 的 stateName(E-03:实际 targetPath 以本回执为准)
      const nameView = stateNameView(a.stateName, { active: {} })
      const nm = nameView.stateNameApplied
      const rel = rt.gate.stateFilePath(profile, nameView.stateNameSource === 'arg' ? String(a.stateName) : '', {})
      const cur = rt.readMaybe(rel, root)
      const isOff = active.exists === true && active.off === true

      // B-02:`off` 是用户显式停工,压过一切来源。use 不得静默把它改成 active。
      if (isOff && a.force !== true) {
        return {
          op: 'use', status: 'rejected_off', root, profileId: profile.id,
          ...stateNameFields(nameView, rel),
          stateName: nm, exists: cur.exists === true, written: false, gate: 'off',
          nextActions: [
            `relay action=kickoff goal="<一句话需求>"(显式重新开工,会解除停工)`,
            `主会话/协调者:workflow_state action=use stateName="${nm}" force=true(显式解除,回执会注明)`,
            `或用户自己删掉 ${ACTIVE_REL} 里的 off 行`,
          ],
          note: `${ACTIVE_REL} 写了 off —— 本项目被**用户显式停工**,本次**没有改** .active。`
            + '要重新开工请 relay action=kickoff(或 relay_spawn);只有主会话/协调者能传 force=true 显式解除,'
            + '且回执会写明"已解除用户停工"。',
          ...versionFields(),
        }
      }

      // force 的授权:主会话,或当前项目协调者。普通角色子会话不能替用户解除停工。
      const caller = exec && exec.agent
      const callerRole = (rt.roles && typeof rt.roles.roleSlotOfAgent === 'function')
        ? rt.roles.roleSlotOfAgent(rt.store, caller)
        : null
      const isMainCaller = typeof rt.parentOf === 'function' ? rt.parentOf(caller) === null : true
      const isCoordinator = !!(callerRole && String(callerRole.role || '') === String(profile.coordinator || ''))
      if (isOff && a.force === true && !isMainCaller && !isCoordinator) {
        return {
          op: 'use', status: 'rejected_force', root, profileId: profile.id,
          ...stateNameFields(nameView, rel),
          stateName: nm, exists: cur.exists === true, written: false, gate: 'off',
          callerRole: callerRole ? String(callerRole.role || '') : '',
          note: `拒绝 force:只有主会话或协调者 @${profile.coordinator} 能解除用户停工`
            + `(当前调用者=${callerRole ? `@${callerRole.role}` : '未知子会话'})。把这件事发给调度者,由它执行。`,
          ...versionFields(),
        }
      }

      const activeLine = suggestionFor(root, nm, isOff && a.force === true ? { clearOff: true } : undefined)
      // `.active` 不是状态文档:写它的正文,不加 BEGIN/END 标记(否则 parseActive 会告警)。
      const wr = (!callerIsReadonly(exec) && rt.writeWorkspace)
        ? await rt.writeWorkspace(root, ACTIVE_REL, activeLine, exec)
        : { ok: false, code: 'READONLY_CALLER', reason: '只读角色调用:不代写 .active' }
      const written = wr.ok === true
      // B-22:切 stateName 改了 `.active` → 技能目录按新根/新档案重算。
      if (written && typeof rt.invalidateSkills === 'function') {
        try { rt.invalidateSkills() } catch { /* 尽力而为 */ }
      }
      return {
        op: 'use', status: 'ok', root, profileId: profile.id,
        ...stateNameFields(nameView, rel),
        stateName: nm, exists: cur.exists === true,
        written,
        ...(resolved.unknown ? { unknownProfile: resolved.unknown } : {}),
        ...(written ? {} : { writeTo: ACTIVE_REL, documentText: activeLine, writeError: `${wr.code || ''}${wr.reason ? `:${wr.reason}` : ''}` }),
        ...(isOff && a.force === true ? { offCleared: true } : {}),
        note: (written
          ? `已由插件把 ${ACTIVE_REL} 写成 active + stateName(原有其它行保留)`
          : `插件直写失败(${wr.reason || wr.code || '未知'}),把下面这段写进 ${ACTIVE_REL}(**保留原有其它行**)`)
          + (isOff && a.force === true ? '\n⚠️ **已解除用户停工**(.active 里的 off 行被移除;这是显式 force 的结果)' : '')
          + `;之后 load/save/status 都会落在 ${rel} 上`
          + (cur.exists ? '' : `;该文件还不存在,下一次 workflow_state action=save 会用默认模板建它`)
          + (nameView.stateNameNote ? `\n${nameView.stateNameNote}` : ''),
        ...versionFields(),
      }
    },
  }

  // ── 合并入口(WP-16 / D-5) ────────────────────────────────────────────────

  /**
   * `workflow_state(action=...)` —— 五个状态动作的**唯一入口**。
   *
   * 参数是五个动作的并集;互斥关系写在 `action.description` 里(每个调用只用一个 action,
   * 别把 save 的参数传给 status)。0.1.x 的五个旧名分工具已在 0.2.0 删除,
   * 这里只做 action 分发 —— 注册面只有本工具一个名字。
   */
  const STATE_ACTIONS = ['status', 'load', 'save', 'use', 'approve']
  const workflowStateTool = {
    name: 'workflow_state',
    description: '流程状态(唯一入口):status=项目面(门/阶段/待办);load=读小节;save=渲染+直写;use=切流程文件;'
      + 'approve=需求终稿(仅主会话+证据)。开工=relay action=kickoff;协调面用 relay action=status',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: STATE_ACTIONS,
          description: 'status/load/save/use/approve;save 字段见下;互斥',
        },
        root: ROOT_PROP.root,
        profile: { type: 'string', description: '档案 id;写错点名并回落' },
        stateName: { type: 'string', description: 'load/save/use:状态文件名;use 必填' },
        full: { type: 'boolean', description: 'true=回全文(默认省)' },
        role: { type: 'string', description: 'save:刚完成的角色 id' },
        nextStep: { type: 'string', description: 'save:下一步' },
        phase: { type: 'string', enum: ['pm', 'arch', 'be', 'fe', 'qa', 'done'], description: 'save:阶段 marker' },
        projectName: { type: 'string', description: 'save:项目名' },
        outputs: { type: 'array', items: { type: 'string' }, description: 'save:产出(整段覆盖)' },
        apiSpecs: { type: 'array', items: { type: 'string' }, description: 'save:API 契约(整段覆盖)' },
        todos: { type: 'array', items: { type: 'string' }, description: 'save:待办(整段覆盖;空=清空)' },
        risks: { type: 'array', items: { type: 'string' }, description: 'save:风险(整段覆盖)' },
        contractRevision: { type: 'object', additionalProperties: true, description: 'save:契约修订' },
        requirementApproval: { type: 'object', additionalProperties: true, description: 'save:仅主会话登记需求终稿' },
        currentText: { type: 'string', description: 'save:仅磁盘读不到时兜底' },
        force: { type: 'boolean', description: 'use:解除 .active off(仅主会话/协调者)' },
        note: { type: 'string', description: 'approve:用户原话摘要' },
        by: { type: 'string', description: 'approve:登记人' },
        selfCertified: { type: 'boolean', description: 'approve:无证据自证(红字)' },
      },
      required: [],
    },
    output: { schema: { type: 'object', additionalProperties: true }, render(args, value) { return renderState(value) } },
    async execute(args, exec) {
      const a = args || {}
      const action = String(a.action === undefined || a.action === null || String(a.action).trim() === '' ? 'status' : a.action)
      const hit = STATE_ACTIONS.indexOf(action)
      if (hit === -1) {
        return {
          op: 'workflow_state', status: 'invalid_action', ok: false, action,
          available: STATE_ACTIONS.slice(),
          note: `未知 action:${action};可用:${STATE_ACTIONS.join(', ')}`,
          nextActions: [`workflow_state action=status(查项目状态)`, `workflow_state action=load(读状态文档;save/use/approve 同理)`],
        }
      }
      const target = { status: statusTool, load: loadTool, save: saveTool, use: useTool, approve: approveTool }[action]
      // WP-03:统一入口被只读 allow-list 放行后,写类 action 必须在执行期拒绝 ——
      // 白名单只放"状态查询",不能借合并后的名字把 save/use/approve 带过去。
      if ((action === 'save' || action === 'use' || action === 'approve') && callerIsReadonlyStrict(exec)) {
        return {
          op: 'workflow_state', status: 'readonly_denied', ok: false, action,
          callerRole: (() => {
            try { return String(rt.roles.callerReadonly(rt.store, exec && exec.agent).role || '') } catch { return '' }
          })(),
          note: `只读角色不允许 workflow_state action=${action}(它会写盘/改 .active/登记审批)。`
            + '只读可用 status/load;写类动作请发给调度者或协调者执行。',
          nextActions: ['workflow_state action=status(项目状态)', '把要写的内容发给调度者,由它 save'],
        }
      }
      return await target.execute(Object.assign({}, a, { action }), exec)
    },
  }

  /** 统一入口与内部实现共用一个渲染。 */
  function renderState(v) {
    const value = v || {}
    const lines = [`${value.op || 'state'} ${value.status || 'ok'}${value.op === 'save' ? ` | ok=${value.ok === true}` : ''}`]
    if (value.renderOnly === true) lines.push('⚠️ 仅渲染,未写盘(written=false;按上面的 writeTo 落盘或重跑 full=true)')
    if (value.version) lines.push(`插件:${NAME} v${value.version}(本进程已加载)`)
    // 历史文案是「磁盘 v…」(不点名 package.json):diskSource='' 逐字保留
    lines.push(...versionWarnLines(value.versions, { diskSource: '' }))
    if (value.unknownProfile) lines.push(`⚠️ 你请求的 profile「${value.unknownProfile}」不存在 → 本次按 profile=${value.profileId} 执行`)
    if (value.root) lines.push(`项目根:${value.root}`)
    if (value.gate) lines.push(`激活门:${value.gate}${value.gateSource && value.gateSource !== value.gate ? `(来源=${value.gateSource})` : ''}${value.presetSuppressed ? ' | 🔒 本项目被**用户显式关闭**过(deactivate;显式开工即解除)' : ''}`)
    // D1:`.active` 无法识别的行(拼错 off / 未知键 / approval 未知值)
    if (Array.isArray(value.gateWarn) && value.gateWarn.length > 0) for (const w of value.gateWarn) lines.push(`⚠️ .active 告警:${w}`)
    // B-24/A-06:profiles.json 解析失败/字段非法必须可见(不再静默回落)
    if (value.profiles) {
      if (value.profiles.error) lines.push(`⚠️ profiles.json 解析失败:${value.profiles.error} —— 已保留上一次成功加载的档案表;修好后自动生效`)
      const bad = Array.isArray(value.profiles.invalid) ? value.profiles.invalid : []
      for (const p of bad.slice(0, 5)) lines.push(`⚠️ profiles.json 无效字段:${p.id}.${p.field}=${p.value}(${p.reason})`)
      if (bad.length > 5) lines.push(`⚠️ profiles.json 还有 ${bad.length - 5} 条无效字段,修好后自动生效`)
    }
    if (value.targetPath) lines.push(`状态文件:${value.targetPath}${value.exists === false ? '(不存在)' : ''}`)
    // WP-12/F-04:机器可读阶段(status 显式给 null = 文档里没有 marker)
    if (value.phase !== undefined) {
      lines.push(value.phase
        ? `阶段:${value.phase}${value.phaseNext ? ` → 建议下一位 @${String(value.phaseNext).split('/')[0]}` : ''}${value.phaseAt ? `(自 ${value.phaseAt})` : ''}`
        : '阶段:—(文档没有机器可读 phase marker;用 workflow_state action=save phase=pm|arch|be|fe|qa|done 写入)')
    }
    if (value.phaseOk === false) lines.push(`⚠️ ${value.phaseNote || 'phase 非法,本次未改阶段'}`)
    // E-03:stateName 被静默回落/替换必须点名(显式参数 vs .active vs 默认)
    if (value.stateNameNote) lines.push(String(value.stateNameNote))
    else if (value.stateNameChanged) {
      lines.push(`⚠️ stateName 被归一:来源=${value.stateNameSource || 'default'}`
        + `(raw="${value.stateNameRaw || ''}") → 实际 "${value.stateNameApplied || '(主状态文档)'}"`)
    }
    // M1:落盘对账结论(只读比对;无记录时明说无法对账,不冒充一致)
    if (value.persistCheck) {
      const pc = value.persistCheck
      if (pc.match === false) lines.push(`⚠️ 落盘不一致:${pc.relPath || ''} —— ${pc.reason || '磁盘内容与保存时不同'}`)
      else if (pc.match === true) lines.push(`落盘对账:✓ ${pc.relPath} sha256=${String(pc.expected || '').slice(0, 12)}…`)
      else lines.push(`落盘对账:— ${pc.reason || '插件没有落盘记录'}`)
    }
    if (value.note) for (const seg of String(value.note).split('\n')) lines.push(seg)
    if (value.requirementCycle) {
      const rc = value.requirementCycle
      lines.push(`需求轮次:第 ${rc.id} 轮(${rc.approved ? '已批准' : '未批准'}`
        + `${rc.approved && rc.approvedDigest ? `,指纹 ${String(rc.approvedDigest).slice(0, 12)}…` : ''})`)
    }
    /**
     * 0.4.0 / 阶段2:自动续跑。只在有记录(开启/急停/起跑过)时占一行 —— 默认关不刷屏;
     * 关着且从没跑过时连"✗ 关"都不占行(与 relay status 同一口径)。
     */
    if (value.autoFlow) {
      const af = value.autoFlow
      if (af.enabled || af.halted || af.startedAt || af.goal) {
        const runnable = af.enabled === true && af.halted !== true && !(af.optIn && af.optIn.ok === false)
        const stateText = runnable ? '✓ 开启' : (af.halted === true ? '⏸ 已停(halted)' : '✗ 关')
        lines.push(`自动续跑:${stateText}`
          + (af.goal ? ` | goal=${String(af.goal).slice(0, 40)}` : '')
          + (af.lastTickAt ? ` | 最近 tick=${af.lastTickAt}` : '')
          + (!runnable && af.optIn && af.optIn.reason ? ` | ${af.optIn.reason}` : '')
          + (af.lastError ? ` | lastError=${af.lastError}` : ''))
      }
    }
    if (value.requirementView) lines.push(String(value.requirementView))
    if (value.todoOpen !== undefined) lines.push(`未完成待办:${value.todoOpen}${value.todoShown !== undefined && value.todoShown < value.todoOpen ? `(只列前 ${value.todoShown} 条)` : ''}`)
    if (Array.isArray(value.todoRows) && value.todoRows.length > 0) for (const r of value.todoRows) lines.push(`  ${r}`)
    if (value.progress) lines.push(`当前进度:\n${value.progress}${value.progressClipped ? `\n…(共 ${value.progressTotal} 字,已截断)` : ''}`)
    if (value.outputs) lines.push(`产出文件:\n${value.outputs}`)
    if (value.apiSpecs) lines.push(`API 契约:\n${value.apiSpecs}`)
    if (value.contractLog) lines.push(`契约修订台账:\n${value.contractLog}`)
    if (value.risks) lines.push(`遗留风险:\n${value.risks}`)
    if (value.requirement) lines.push(`【需求确认小节】\n${value.requirement}`)
    if (value.requirementApproval) {
      const ra = value.requirementApproval
      lines.push(ra.ok
        ? `需求登记:✓ ${ra.note}(指纹 ${String(ra.digest || '').slice(0, 12)}… | 对象 ${ra.docPath})`
        : `需求登记:✗ ${ra.op}/${ra.reason} —— ${ra.note}`)
    }
    // M-06:任务板回写结果(失败只是告警;save 的书面结果不变)
    if (value.taskSync) {
      const ts = value.taskSync
      if (ts.ok) {
        lines.push(`任务回写:✓ 已把该角色的任务标为完成${ts.taskId ? `(taskId=${ts.taskId})` : ''}`)
      } else {
        lines.push(`⚠️ 任务回写未生效(${ts.reason || 'unknown'}${ts.taskId ? `,taskId=${ts.taskId}` : ''})`
          + `${ts.error ? ` —— ${ts.error}` : ''};本次 save 结果不受影响`)
      }
    }
    // 0.3.1:save 成功交还单写者租约(只是"该角色这轮写完了"的观测,不是惩罚)
    if (value.writeLeaseReleased) {
      lines.push(`写租约:✓ 已交还 @${value.writeLeaseReleased.role}(原至 ${value.writeLeaseReleased.expiresAt || '?'})`)
    }
    // D-7:独立 approve 回执
    if (value.op === 'approve') {
      lines.push(value.status === 'approved'
        ? `需求审批:✓ 已登记(指纹 ${String(value.digest || '').slice(0, 12)}… | 对象 ${value.docPath}|证据=${value.evidence || '无'})`
        : `需求审批:✗ ${value.status}/${value.reason || ''}${value.note ? ` —— ${value.note}` : ''}`)
      if (value.selfCertified) lines.push('⚠️ 本次登记是**模型自证**(selfCertified=true),没有问到用户的硬证据')
      if (value.persisted === false) lines.push('⚠️ 私有状态写盘失败:登记未持久化(重启后靠状态文档机读标记恢复)')
    }
    if (value.contractVerification) {
      const cv = value.contractVerification
      if (cv.unverified && cv.unverified.length > 0) {
        lines.push(`⚠️ 确认人未验证:${cv.unverified.map((u) => `@${u.role}`).join(' ')}(${cv.unverified[0].why}) —— 已照写台账并标注`)
      } else if (cv.verified && cv.verified.length > 0) {
        lines.push(`确认人参与度已核对:${cv.verified.map((u) => `@${u.role}(${u.why})`).join(' ')}`)
      } else if (cv.empty) {
        lines.push('确认人:未填(登记不会因此被拒)')
      }
    }
    if (value.ledgerPending !== undefined) {
      lines.push(`协作台账:${value.ledgerPending} 行${value.ledgerFileExists === false
        ? ` | 行已持久化于插件状态;${value.ledgerTarget || '协作台账.md'} **尚未导出** —— relay action=ledger 可生成(不是数据丢失)`
        : ''}`)
    }
    if (value.todoNote) lines.push(`⚠️ ${value.todoNote}`)
    if (value.roleSkills) lines.push(value.roleSkills)
    if (value.roleSkillsHint) lines.push(value.roleSkillsHint)
    if (value.apiSkill) lines.push(value.apiSkill)
    if (value.documentText) lines.push(value.documentText)
    if (value.documentTextOmitted === true) {
      lines.push(`全文已省略:${value.documentChars} 字(阈值 ${value.threshold});重跑本工具带 full=true 取 documentText`)
    }
    if (value.written === true) lines.push('落盘:✓ 已由插件写入(无需再 write)')
    else if (value.writeTo) lines.push(`落盘:插件直写失败,请把上面整段 write 到 ${value.writeTo}${value.writeError ? `(原因:${value.writeError})` : ''}`)
    if (value.activeWritten) lines.push('.active:✓ 已由插件写入')
    if (value.activeWriteError) lines.push(`⚠️ .active 未由插件写入:${value.activeWriteError}`)
    if (value.reverseActivated) lines.push(`撤销开工记忆:${value.reverseActivated}`)
    if (value.reducedSkills) lines.push(value.reducedSkills)
    if (value.storePersist === 'failed') lines.push(`⚠️ 私有状态:未持久化${value.storePersistError ? `(${value.storePersistError})` : ''}`)
    // WP-19:health 与 relay status 同源;失败面必须可见,不能"正常/0 条"。
    if (value.health) {
      const issues = []
      if (value.health.store && value.health.store.ok === false) issues.push(`store:${value.health.store.error || (value.health.store.blocked ? '锁存' : '不可写')}`)
      if (value.health.profiles && value.health.profiles.ok === false) issues.push(`profiles:${value.health.profiles.error || `${value.health.profiles.invalid} 个无效字段`}`)
      if (value.health.team && value.health.team.error) issues.push(`team:${value.health.team.error}`)
      if (value.health.skills && value.health.skills.ok === false) issues.push(`skills:${value.health.skills.error || '未注册'}`)
      lines.push(issues.length > 0
        ? `⚠️ 健康检查:${issues.join(' | ')}`
        : '健康检查:✓ store/profiles/team/skills 均正常')
    }
    // 必须返回 ContentBlock 数组(见 relay-tool.js 同处的说明)
    return [{ type: 'text', text: lines.join('\n') }]
  }

  return {
    /** 注册面只有一个名字:`workflow_state`(0.1.x 的五个旧名已在 0.2.0 删除)。 */
    tools: [workflowStateTool],
    workflowStateTool, stateActions: STATE_ACTIONS.slice(),
    /** 五个 action 的内部实现:不带工具名/描述,不参与注册,只供嵌入方直接调用。 */
    statusTool, loadTool, saveTool, approveTool, useTool,
    stateRelFor, reconcileRequirementSection, renderState, LIMITS,
  }
}
