/**
 * dsh-dev-workflow — **门禁层**:项目根解析 / 激活门 / 需求确认门 / 状态文件定位。
 *
 * 三件事,各自对应手册里的三节:
 *   · **项目根**(§6.3 末条):`root=` 参数 → 角色绑定的项目根 → agent cwd → shell cwd → 进程 cwd。
 *     后两档是**推断**出来的,必须如实标 `inferred` —— 实测"忘带 root"会把一个无关目录
 *     记成已开工项目,之后 load/status 全按它走,还会拦住 `.active=off` 的清除。
 *   · **激活门**(§6.1):优先级 `off > 文件 > 记忆 > 状态文档 > 未激活`。
 *     `.active` 一票否决(`off`/`inactive`/`false`/`0`/`disabled`),并且它还能携带
 *     `stateName=` / `profile=` / `approval=skip`。
 *   · **需求确认门**(§6.2):判据是需求文档的 **SHA256 指纹**;文档一改,上次那句
 *     "用户已确认"自动作废。插件侧记录丢了还能从状态文档里的机读标记恢复,
 *     恢复后照样走正常判定(漂移仍然判漂移)。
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
  isActiveGate,
  requirementDecision,
  requirementGatedRole,
  reqApprovalFromSection,
  sectionClaimsRegistered,
  withStateName,
  sha256Hex,
  makeTS,
  isExplicitActivationReason,
} from './utils.js'

/** `.active` 里的 `off` 一族(大小写不敏感,整行匹配)。 */
const OFF_WORDS = ['off', 'inactive', 'false', '0', 'disabled', 'disable', 'none']
/** `.active` 里的 `approval=skip` 一族。 */
const SKIP_WORDS = ['skip', 'off', 'none', 'bypass']

/**
 * 解析 `docs/workflow/.active` 的正文。
 *
 * 只认"独立成行"的键值,不做 YAML —— 这个文件的全部用途就是三行开关,
 * 用 YAML 的代价(多一个解析面、多一类失败)换不来任何东西。
 *
 * @param {string} text - 文件正文(不存在时传空串)。
 * @returns {{off:boolean, stateName:string, profile:string, approvalSkip:boolean}}
 */
export function parseActive(text) {
  const out = { off: false, stateName: '', profile: '', approvalSkip: false }
  for (const raw of String(text === undefined || text === null ? '' : text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const eq = /^([A-Za-z][\w-]*)\s*=\s*(.*)$/.exec(line)
    if (eq) {
      const key = eq[1].toLowerCase()
      const val = eq[2].trim()
      if (key === 'statename') out.stateName = val
      else if (key === 'profile') out.profile = val
      else if (key === 'approval') out.approvalSkip = SKIP_WORDS.indexOf(val.toLowerCase()) !== -1
      continue
    }
    if (OFF_WORDS.indexOf(line.toLowerCase()) !== -1) out.off = true
  }
  return out
}

/**
 * 状态文档的落点(§4.3,四个 `workflow_state_*` 工具同一条规则):
 * ① 显式 `stateName=` → `流程状态-<需求名>.md`;② 否则 `.active` 里的 `stateName=`;
 * ③ 都没有 → 档案里那份主文件名。
 *
 * @param {object} profile - 已归一化的档案。
 * @param {string} explicitName - 本次调用显式传的 stateName。
 * @param {object} active - `parseActive()` 的结果。
 * @returns {string} 相对项目根的状态文件路径。
 */
export function stateFilePath(profile, explicitName, active) {
  const base = (profile && profile.state && profile.state.file) || DEFAULT_STATE_REL
  const name = String(explicitName || (active && active.stateName) || '').trim()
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
 * @param {(rel:string, root:string) => {exists:boolean,text:string|null,size:number,path:string}} deps.readMaybe
 * @param {(agent:any) => string} deps.cwdOf
 * @param {(agent:any) => string} deps.rootOfRoleAgent
 * @param {(agent:any) => string} deps.workspaceRoot
 */
export function createGate(deps) {
  const readMaybe = deps.readMaybe
  const cwdOf = deps.cwdOf
  const rootOfRoleAgent = deps.rootOfRoleAgent
  const workspaceRoot = deps.workspaceRoot

  /**
   * 项目根从哪来。**显式算出来并标注来路**,不做静默回退 ——
   * `inferred: true` 的回执必须让调用者知道"这可能是按 cwd 猜的,不是你要的项目"。
   */
  function resolveRootInfo(a, exec) {
    if (a && a.root) return { root: String(a.root), inferred: false, source: 'arg' }
    const agent = exec && exec.agent
    const roleRoot = agent ? rootOfRoleAgent(agent) : ''
    if (roleRoot !== '') return { root: roleRoot, inferred: false, source: 'role-binding' }
    const cwd = agent ? cwdOf(agent) : ''
    if (cwd) return { root: cwd, inferred: true, source: 'agent-cwd' }
    return { root: workspaceRoot(), inferred: true, source: 'workspace-cwd' }
  }

  function resolveRoot(a, exec) {
    return resolveRootInfo(a, exec).root
  }

  /** 读 `.active`。文件不存在返回一个全空的解析结果。 */
  function readActive(root) {
    const f = readMaybe(ACTIVE_REL, root)
    const parsed = parseActive(f.exists ? f.text || '' : '')
    return Object.assign(parsed, { exists: f.exists === true })
  }

  /**
   * 当前这个根"是怎么激活的"(状态面显示与排障用)。
   * 优先级由 `gateDecision` 一处说了算,这里只负责把四个事实备齐。
   *
   * `profile` 可省:省略时状态文档按缺省主文件(`docs/workflow/流程状态.md`)探测 ——
   * 激活门的第三档本来就是"项目里已有 `流程状态.md`"这个**跨机器自愈**的兜底。
   */
  function gateStateOf(root, store, profile) {
    const key = String(root || '')
    if (key === '') return 'none'
    const activeFile = readMaybe(ACTIVE_REL, key)
    const fileText = activeFile.exists ? String(activeFile.text || '') : ''
    const active = parseActive(fileText)
    const remembered = !!(store && store.state.activeProjects[key])
    const stateDoc = readMaybe(stateFilePath(profile, '', active), key)
    return gateDecision({
      fileExists: activeFile.exists === true,
      fileText,
      remembered,
      stateDocExists: stateDoc.exists === true,
    })
  }

  /** 激活门的判定(不落盘、不写记忆)。 */
  function decide(root, store, profile) {
    return gateStateOf(root, store, profile)
  }

  function isActive(root, store, profile) {
    return isActiveGate(gateStateOf(root, store, profile))
  }

  /**
   * 记一笔"这个项目开工了"。**只有显式动作能解除 deactivate 抑制** ——
   * 预设自动激活那一路不许解除自己(它压根不该在被抑制的根上激活)。
   */
  function markActive(store, root, reason) {
    const key = String(root || '')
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
    const key = String(root || '')
    if (key === '') return false
    delete store.state.activeProjects[key]
    store.state.presetSuppressed[key] = { at: makeTS() }
    return true
  }

  function isSuppressed(store, root) {
    return !!store.state.presetSuppressed[String(root || '')]
  }

  // ── 需求确认门 ────────────────────────────────────────────────────────────

  /**
   * 需求文档的当前指纹。读不到就报 `exists:false` —— 门据此判 `doc_missing`,
   * **绝不**在"读不到"时当作"已确认"。
   */
  function requirementDoc(profile, root) {
    const rel = requirementFilePath(profile)
    const f = readMaybe(rel, root)
    if (!f.exists) return { exists: false, rel, digest: '', text: '', chars: 0 }
    const text = String(f.text || '')
    return { exists: true, rel, digest: sha256Hex(text), text, chars: [...text].length }
  }

  /**
   * 取本次批准记录:插件侧槽优先;槽里没有时回退读状态文档的**机读标记**(§6.2 自愈)。
   * 恢复出来的记录 `evidence` 为空 —— 它自然落到"这条是自证的"那一档,语义没有失真。
   */
  function approvalOf(store, profile, root, active) {
    const slot = store.state.projects[String(root || '')]
    if (slot && slot.requirement && slot.requirement.digest) return { approval: slot.requirement, restored: false }
    const rel = stateFilePath(profile, '', active)
    const f = readMaybe(rel, root)
    if (!f.exists) return { approval: null, restored: false }
    const section = readSectionSafe(f.text || '', '需求确认')
    const recovered = reqApprovalFromSection(section)
    if (recovered) return { approval: recovered, restored: true }
    return { approval: null, restored: false, claimed: sectionClaimsRegistered(section) }
  }

  /**
   * 门的判定。返回 `requirementDecision` 的结果,外加"记录是恢复来的"与
   * "文档里自称登记过"这两个事实 —— 文案要分开说"从没登记过"与"登记记录已丢失"。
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
    return Object.assign(decision, {
      doc,
      restored: got.restored === true,
      docClaim: got.claimed === true,
    })
  }

  /** 登记"用户已确认需求最终稿"。调用方负责先确认"只有主会话能调"。 */
  function registerApproval(store, profile, root, opts) {
    const o = opts || {}
    const doc = requirementDoc(profile, root)
    if (!doc.exists) return { ok: false, reason: 'doc_missing', doc }
    const slot = store.slotOf(root, profile.id)
    const rec = {
      digest: doc.digest,
      chars: doc.chars,
      at: makeTS(),
      by: String(o.by || 'user'),
      note: String(o.note || ''),
      evidence: String(o.evidence || ''),
      evidenceMatch: String(o.evidenceMatch || ''),
    }
    slot.requirement = rec
    if (!Array.isArray(slot.requirementHistory)) slot.requirementHistory = []
    slot.requirementHistory.unshift({ digest: rec.digest, at: rec.at, by: rec.by })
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
