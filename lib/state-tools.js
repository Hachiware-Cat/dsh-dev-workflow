/**
 * dsh-dev-workflow — **四个 `workflow_state_*` 工具**:状态文档的读 / 写 / 切。
 *
 * 落盘铁律(手册 §6.5):**插件没有工作区写权限**,所以分工固定是
 * 「插件负责计算与合并并回传全文,会话负责 `write` 落盘」。四个工具同一条规则:
 * 回传 `BEGIN/END` 之间的全文 + 一句落盘指令。
 *
 * 状态文件落点(§4.3):① 显式 `stateName=` → `流程状态-<需求名>.md`;
 * ② 否则读 `.active` 里的 `stateName=`;③ 都没有 → 主 `流程状态.md`。
 */

import {
  ACTIVE_REL,
  DOC_BEGIN,
  DOC_END,
  APPROVAL_EVIDENCE_MS,
  MAIN_SESSION_ROLE,
} from './constants.js'
import {
  makeTS,
  summarize,
  buildDocument,
  verifyConfirmers,
  requirementStateText,
  requirementSectionRows,
} from './utils.js'

/** §6.6 的截断口径 —— 都是硬数字,不是建议值。 */
export const LIMITS = {
  sectionChars: 1200,
  todoRows: 20,
  todoChars: 300,
  docSplitAt: 2048,
  docHalf: 1024,
  stateFileWarnBytes: 15360,
}

/** 占位写法(`-` / `(空)` / `无`)与不传等价 —— 回执里也就不能把它当需求名报出去。 */
export function isBlankStateNameToken(v) {
  const s = String(v === undefined || v === null ? '' : v).trim()
  return s === '' || s === '-' || s === '--' || s === '(空)' || s === '无' || s === 'none'
}

/** 需求名要能安全地变成文件名片段。 */
export function safeStateName(v) {
  return String(v === undefined || v === null ? '' : v).trim().replace(/[\\/:*?"<>|\r\n]+/g, '-').slice(0, 60)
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
 * 建四个状态工具。
 * @param {object} deps - `{ ctx, cfg, rt }`。
 */
export function createStateTools(deps) {
  const rt = deps.rt
  const NAME = rt.name
  const ROOT_PROP = { root: { type: 'string', description: '项目根目录;不传时取 agent cwd / shell cwd' } }

  function stateRelFor(profile, root, explicitName) {
    const active = rt.gate.readActive(root)
    const nm = isBlankStateNameToken(explicitName) ? '' : safeStateName(explicitName)
    return rt.gate.stateFilePath(profile, nm, active)
  }

  function requirementViewOf(profile, root) {
    const mode = rt.reqMode()
    const active = rt.gate.readActive(root)
    const d = rt.gate.evaluateRequirement(rt.store, profile, root, active, mode)
    return {
      decision: d,
      info: {
        state: d.state, mode: mode.mode, raw: mode.raw, rawKnown: mode.known,
        docPath: rt.gate.requirementFilePath(profile),
        docChars: d.doc ? d.doc.chars : 0,
        approval: d.approval, digestWas: d.digestWas, digestNow: d.digestNow,
        gatedRoles: rt.gate.gatedRoles(profile),
      },
    }
  }

  /**
   * 门判定与小节文字**对账**(§6.2)。同一次回执里不许出现两种互斥结论 ——
   * 修之前的实测形态是第一行「未登记」、隔 6 行的小节却写「✅ 已登记」。
   * **以门判定为准**,并在小节前面加一段裁定说明为什么、该怎么办。
   */
  function reconcileRequirementSection(sectionText, info) {
    const declared = String(sectionText || '')
    const authoritative = requirementSectionRows(info)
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

  // ── status ────────────────────────────────────────────────────────────────

  const statusTool = {
    name: 'workflow_state_status',
    description: '检查项目是否已激活 dsh-dev-workflow(存在 docs/workflow/.active)并报告状态概况、当前 profile 与协作台账行数。开工第一步调用它。',
    parameters: { type: 'object', properties: Object.assign({}, ROOT_PROP, { profile: { type: 'string' } }), required: [] },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) { return renderState(value) },
    },
    async execute(args, exec) {
      const a = args || {}
      const root = rt.gate.resolveRoot(a, exec)
      const resolved = rt.resolveProfile(root, a.profile)
      const profile = resolved.profile
      const slot = rt.store.slotOf(root, profile.id)
      const gate = rt.gate.gateStateOf(root, rt.store, profile)
      const suppressed = rt.gate.isSuppressed(rt.store, root)
      const req = requirementViewOf(profile, root)
      const ledgerRel = rt.gate.ledgerFilePath(profile)

      if (gate !== 'file' && gate !== 'remembered' && gate !== 'state-doc') {
        return {
          op: 'status', status: 'inactive', root, gate, profileId: profile.id,
          autoStart: gate === 'none' && !suppressed,
          presetSuppressed: suppressed,
          presetAuto: rt.presetAutoPayload(),
          // 门的答案与激活态无关:未激活的项目里,生产角色同样要等确认
          requirementView: requirementStateText(req.info),
          note: gate === 'off'
            ? `${ACTIVE_REL} 写了 off:本项目被**显式关闭**,不会自动激活;要去掉这行才恢复`
            : '未激活 —— 但**不需要建任何文件**:直接 relay action=kickoff goal="<一句话需求>" 一次派齐角色,'
              + '或 relay_spawn role=<角色> 逐个派(首用即自动开工,记在插件状态里)。'
              + `只有要固定 stateName=/profile= 才需要建 ${ACTIVE_REL}(内容 active);要显式关掉就写 off。`
              + (suppressed
                ? ' ⚠️ 另外:本项目**被用户显式关闭过**(relay action=deactivate,该记录已落盘、跨重启保留),'
                  + '所以**进入 dsh-dev-workflow 预设不会再自动激活它**;显式 kickoff / relay_spawn 仍可开工,并且会当场解除这条抑制。'
                : ''),
        }
      }

      const rel = stateRelFor(profile, root, '')
      const cur = rt.readMaybe(rel, root)
      if (!cur.exists) {
        return {
          op: 'status', status: 'active', root, gate: 'active', targetPath: rel, hasState: false,
          todoOpen: 0, progress: '', profileId: profile.id,
          ledgerPending: (slot.ledger || []).length,
          ledgerFileExists: rt.readMaybe(ledgerRel, root).exists,
          ledgerTarget: ledgerRel,
          roleSkills: rt.skills.roleSkillsView(root).text,
          apiSkill: rt.skills.apiSkillView().text,
          apiLint: slot.contractLint || null,
          presetAuto: rt.presetAutoPayload(),
          presetSuppressed: suppressed,
          requirementView: requirementStateText(req.info),
          note: `已激活但尚无状态文档(profile=${profile.id}${resolved.unknown ? `,未知 profile ${resolved.unknown} 已回退 standard` : ''})`,
        }
      }
      const s = summarize(cur.text)
      return {
        op: 'status', status: 'active', root, gate: 'active', targetPath: rel, hasState: true,
        todoOpen: s.todoOpen, progress: s.progress, profileId: profile.id,
        ledgerPending: (slot.ledger || []).length,
        presetSuppressed: suppressed,
        ledgerFileExists: rt.readMaybe(ledgerRel, root).exists,
        ledgerTarget: ledgerRel,
        roleSkills: rt.skills.roleSkillsView(root).text,
        apiSkill: rt.skills.apiSkillView().text,
        apiLint: slot.contractLint || null,
        presetAuto: rt.presetAutoPayload(),
        requirementView: requirementStateText(req.info),
        requirement: reconcileRequirementSection(s.requirement, req.info),
        note: cur.size > LIMITS.stateFileWarnBytes ? '状态文件超 15KB,建议折叠早期记录' : '正常',
      }
    },
  }

  // ── load ──────────────────────────────────────────────────────────────────

  const loadTool = {
    name: 'workflow_state_load',
    description: '读取 docs/workflow/流程状态.md 并返回进度/产出/待办/契约台账/遗留风险,用于跨会话续跑。',
    parameters: { type: 'object', properties: Object.assign({}, ROOT_PROP, { stateName: { type: 'string', description: '多流程并行时的需求名' }, profile: { type: 'string' } }), required: [] },
    output: { schema: { type: 'object', additionalProperties: true }, render(args, value) { return renderState(value) } },
    async execute(args, exec) {
      const a = args || {}
      const root = rt.gate.resolveRoot(a, exec)
      const profile = rt.resolveProfile(root, a.profile).profile
      const gate = rt.gate.gateStateOf(root, rt.store, profile)
      if (gate !== 'file' && gate !== 'remembered' && gate !== 'state-doc') {
        return { op: 'load', status: 'inactive', root, gate, profileId: profile.id, note: '未激活:不注入任何状态。要开工先 relay action=kickoff 或 relay_spawn(会自动激活)' }
      }
      const rel = stateRelFor(profile, root, a.stateName)
      const cur = rt.readMaybe(rel, root)
      if (!cur.exists) {
        return { op: 'load', status: 'absent', root, gate: 'active', targetPath: rel, profileId: profile.id, note: '无状态文档。按新流程走:先让 ① 项目经理开工' }
      }
      const s = summarize(cur.text)
      const p = clip(s.progress, LIMITS.sectionChars)
      const o = clip(s.outputs, LIMITS.sectionChars)
      const ap = clip(s.apiSpecs, LIMITS.sectionChars)
      const t = clip(s.todos, LIMITS.sectionChars)
      const cl = clip(s.contractLog, LIMITS.sectionChars)
      const rk = clip(s.risks, LIMITS.sectionChars)
      const todos = clipTodos(s.todos)
      const full = clipFull(cur.text)
      return {
        op: 'load', status: 'loaded', root, gate: 'active', targetPath: rel, profileId: profile.id,
        title: s.title,
        progress: p.text, progressClipped: p.clipped, progressTotal: p.total,
        requirement: reconcileRequirementSection(s.requirement, requirementViewOf(profile, root).info),
        outputs: o.text, outputsClipped: o.clipped,
        apiSpecs: ap.text, apiSpecsClipped: ap.clipped,
        todos: t.text, todoOpen: todos.open, todoShown: todos.shown, todoRows: todos.rows,
        contractLog: cl.text, contractLogClipped: cl.clipped,
        risks: rk.text, risksClipped: rk.clipped,
        summary: full.text, summaryElided: full.elided, summaryTotal: full.total,
        note: todos.open > todos.shown
          ? `待办共 ${todos.open} 条未完成,只列了前 ${todos.shown} 条(§6.6 上限)`
          : `状态文档 ${full.total} 字`,
      }
    },
  }

  // ── save ──────────────────────────────────────────────────────────────────

  const saveTool = {
    name: 'workflow_state_save',
    description: '渲染新的流程状态.md 全文并回传(BEGIN/END 之间),由主会话用 write 工具落盘(插件无工作区写权限)。'
      + '合并口径:role/nextStep = 改「当前进度」小节;outputs/apiSpecs/todos/risks = **整段覆盖**对应小节'
      + '(传了就以你给的为准,不传才保留磁盘原文 —— 要保留旧条目就得连同旧的一起传);'
      + 'contractRevision = 在「契约修订台账」**追加一条**;'
      + 'requirementApproval = **主会话**登记「用户已确认需求最终稿」(钉住需求文档指纹,文档一改即自动作废)。',
    parameters: {
      type: 'object',
      properties: Object.assign({}, ROOT_PROP, {
        role: { type: 'string', description: '刚完成的角色(按当前 profile 的角色 id;内置 standard = pm/arch/be/fe/qa)' },
        stateName: { type: 'string', description: '多流程并行:写哪份状态文档(流程状态-<需求名>.md);留空 = 按 .active 里的 stateName=,再留空 = 主状态文档' },
        nextStep: { type: 'string', description: '下一步要做什么(写进「当前进度」)' },
        projectName: { type: 'string', description: '项目名(写进标题)' },
        outputs: { type: 'array', items: { type: 'string' }, description: '产出文件条目(**整段覆盖**,要保留旧条目就得连同旧的一起传)' },
        apiSpecs: { type: 'array', items: { type: 'string' }, description: 'API 契约条目(**整段覆盖**),建议格式:docs/api/openapi.yaml | 类型=openapi | 版本=/v1 | lint=ERROR 0(verdict=pass,覆盖 M/M)' },
        todos: { type: 'array', items: { type: 'string' }, description: '待办条目(**整段覆盖**;未完成/已完成由你给的前缀标记决定)' },
        risks: { type: 'array', items: { type: 'string' }, description: '遗留风险条目(**整段覆盖**)' },
        contractRevision: { type: 'object', additionalProperties: true, description: '{content, affected, confirmedBy} 契约修订台账一条' },
        requirementApproval: { type: 'object', additionalProperties: true, description: '**只有主会话能调**:登记「用户已确认需求最终稿」({by:"user", note:"<用户原话摘要>"})。登记把当前需求文档的 SHA256 钉住 —— 该文档一改即自动作废,要重新确认。角色子会话调用会被拒(它问不到用户,DELEGATED_CALLER)' },
        currentText: { type: 'string', description: '现状文档全文(**仅在插件读不到磁盘时兜底**;磁盘读得到时以磁盘为准)' },
        profile: { type: 'string' },
      }),
      required: [],
    },
    output: { schema: { type: 'object', additionalProperties: true }, render(args, value) { return renderState(value) } },
    async execute(args, exec) {
      const a = args || {}
      const root = rt.gate.resolveRoot(a, exec)
      const resolved = rt.resolveProfile(root, a.profile)
      const profile = resolved.profile
      const gate = rt.gate.gateStateOf(root, rt.store, profile)

      // 保存状态**本身**就是开工行为 —— 不再因为没 .active 就拒绝,而是顺手把项目记进插件状态
      let autoActivated = false
      if (gate !== 'file' && gate !== 'remembered' && gate !== 'state-doc') {
        if (gate === 'off') {
          return { op: 'save', status: 'inactive', root, gate, profileId: profile.id, note: `${ACTIVE_REL} 写了 off:本项目被显式关闭,不生成任何文档。要去掉这行才恢复` }
        }
        autoActivated = rt.gate.markActive(rt.store, root, 'workflow_state_save')
      }

      const slot = rt.store.slotOf(root, profile.id)
      const caller = exec && exec.agent
      const callerRole = rt.roles.roleSlotOfAgent(rt.store, caller)
      // 子会话判定不能只看 header.parentSession —— 角色子会话还有一条更强的信号:
      // 它的 agent id 就在本项目的角色绑定表里。两条任一成立即按子会话走。
      const isChildCaller = rt.parentOf(caller) !== null || callerRole !== null

      const nm = isBlankStateNameToken(a.stateName) ? '' : safeStateName(a.stateName)
      const rel = stateRelFor(profile, root, a.stateName)
      const active = rt.gate.readActive(root)
      const gateNm = safeStateName(active.stateName)
      const cur = rt.readMaybe(rel, root)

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
        const req = typeof a.requirementApproval === 'object' ? a.requirementApproval : {}
        if (isChildCaller) {
          registration = {
            ok: false, op: 'rejected', reason: 'delegated_caller',
            note: '只有主会话能登记「用户已确认需求最终稿」—— 角色子会话**问不到用户**(ask_user_question 对'
              + '归属另一个活动 agent 的子会话直接抛 DELEGATED_CALLER)。把要问的问题发给调度者,由它代问并登记。',
          }
        } else {
          const doc = rt.gate.requirementDoc(profile, root)
          if (!doc.exists) {
            registration = {
              ok: false, op: 'rejected', reason: 'doc_missing',
              note: `读不到需求文档 ${doc.rel} —— 无从钉住"用户批准的是哪一版"。先让 ① 项目经理产出它;路径不同则在档案里加 requirementFile。`,
            }
          } else {
            const evidence = rt.askUserEvidence ? rt.askUserEvidence(caller, root) : { seen: false, match: '' }
            const r = rt.gate.registerApproval(rt.store, profile, root, {
              by: req.by, note: req.note,
              evidence: evidence.seen ? `已观测到登记前 ${Math.round(APPROVAL_EVIDENCE_MS / 60000)} 分钟内本会话调用过 ask_user_question` : '',
              evidenceMatch: evidence.match || '',
            })
            registration = {
              ok: true, op: 'registered',
              digest: r.record.digest, chars: r.record.chars, at: r.record.at, by: r.record.by,
              evidence: r.record.evidence, docPath: r.doc.rel,
              note: r.record.evidence === ''
                ? '已登记,但**未观测到向用户提问** —— 这条登记是自证的,请人工核对'
                : '已登记(已观测到本轮向用户提问)',
            }
            rt.store.pushLedger(slot, {
              ts: makeTS(), from: MAIN_SESSION_ROLE, to: '(需求)', status: '✅ 需求已确认',
              note: `登记人=${r.record.by};指纹=${String(r.record.digest).slice(0, 12)}…;对象=${r.doc.rel}`,
              summary: String(req.note || ''),
            })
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
        requirement: reqInfo,
        contractRevision: verification ? Object.assign({}, a.contractRevision, { verification }) : a.contractRevision,
      }))
      const s = summarize(documentText)

      if (a.role) {
        rt.store.pushLedger(slot, {
          ts: makeTS(), from: String(a.role), to: '(状态)', status: '✅ 已完成',
          note: 'workflow_state_save', summary: a.nextStep ? `下一步:${a.nextStep}` : '状态保存',
        })
      }
      rt.bumpStat(slot, 'stateSaves')
      rt.activity.stateSaves = (rt.activity.stateSaves || 0) + 1
      if (autoActivated) { /* markActive 已在上面做过 */ }
      rt.save()

      const gateHint = (nm !== '' && nm !== gateNm)
        ? `;并把 ${ACTIVE_REL} 写成 active / stateName=${nm}(这样后续 load/save/status 才会一致落在同一份文件上)`
        : ''
      return {
        op: 'save', status: 'rendered', root, gate: 'active', targetPath: rel, writeTo: rel, profileId: profile.id,
        stateName: nm || gateNm,
        // 带 BEGIN/END 一起回传:模型的落盘动作是"把这两个标记**之间**的全文 write 出去"
        documentText: `${DOC_BEGIN}\n${documentText}\n${DOC_END}`,
        mergedFrom, progress: s.progress, todoOpen: s.todoOpen,
        ledgerPending: (slot.ledger || []).length,
        requirementView: requirementStateText(reqInfo),
        requirementApproval: registration,
        contractVerification: verification,
        // 「顺手激活」必须如实回报 —— 否则用户以为"我只保存了一份文档",下次 load/status 却按已开工走
        autoActivated,
        reverseActivated: autoActivated ? 'relay action=deactivate' : undefined,
        currentTextIgnored,
        ...(resolved.unknown ? { unknownProfile: resolved.unknown } : {}),
        note: `渲染完成(合并来源=${mergedFrom});把 ${DOC_BEGIN}/${DOC_END} 之间的全文 write 到 ${rel}`
          + (isChildCaller ? '(由**能落盘的一方**执行:你是子会话,请贴全文发回调度者代落盘)' : '(你是主会话,直接 write)')
          + gateHint
          + (autoActivated ? `\n⚠️ 本次调用**顺手把项目记成了已开工**(首用自动激活)。要撤销:${'relay action=deactivate'}` : '')
          + (currentTextIgnored ? '\n⚠️ 你传的 currentText **被忽略了** —— 磁盘上那份更新,以磁盘为准(避免进度回退)' : ''),
      }
    },
  }

  function MAIN_ROLE() { return MAIN_SESSION_ROLE }

  // ── use ───────────────────────────────────────────────────────────────────

  const useTool = {
    name: 'workflow_state_use',
    description: '多流程并行:切换状态文件到 流程状态-<需求名>.md,返回需要落盘的内容与指示。',
    parameters: {
      type: 'object',
      properties: Object.assign({}, ROOT_PROP, {
        stateName: { type: 'string', description: '需求名(会变成 流程状态-<需求名>.md);留空则切回主状态文档' },
        profile: { type: 'string' },
      }),
      required: ['stateName'],
    },
    output: { schema: { type: 'object', additionalProperties: true }, render(args, value) { return renderState(value) } },
    async execute(args, exec) {
      const a = args || {}
      const root = rt.gate.resolveRoot(a, exec)
      const profile = rt.resolveProfile(root, a.profile).profile
      const nm = isBlankStateNameToken(a.stateName) ? '' : safeStateName(a.stateName)
      const rel = rt.gate.stateFilePath(profile, nm, {})
      const cur = rt.readMaybe(rel, root)
      const activeLine = nm === '' ? 'active' : `active\nstateName=${nm}`
      return {
        op: 'use', status: 'ok', root, profileId: profile.id,
        stateName: nm, targetPath: rel, exists: cur.exists === true,
        writeTo: ACTIVE_REL,
        documentText: `${DOC_BEGIN}\n${activeLine}\n${DOC_END}`,
        note: `把 ${ACTIVE_REL} 写成上面那段(activate + stateName),之后 load/save/status 都会落在 ${rel} 上`
          + (cur.exists ? '' : `;该文件还不存在,下一次 workflow_state_save 会用默认模板建它`),
      }
    },
  }

  /** 四个工具共用的渲染。 */
  function renderState(v) {
    const value = v || {}
    const lines = [`${value.op || 'state'} ${value.status || 'ok'}`]
    if (value.version) lines.push(`插件:${NAME} v${value.version}(本进程已加载)`)
    if (value.versions && value.versions.mismatch) lines.push(`⚠️ 版本不一致:进程内 v${value.version} ≠ 磁盘 v${value.versions.disk} —— 部署后没重启`)
    if (value.unknownProfile) lines.push(`⚠️ 你请求的 profile「${value.unknownProfile}」不存在 → 本次按 profile=${value.profileId} 执行`)
    if (value.root) lines.push(`项目根:${value.root}`)
    if (value.gate) lines.push(`激活门:${value.gate}${value.presetSuppressed ? ' | 🔒 本项目被**用户显式关闭**过(deactivate;显式开工即解除)' : ''}`)
    if (value.targetPath) lines.push(`状态文件:${value.targetPath}${value.exists === false ? '(不存在)' : ''}`)
    if (value.note) for (const seg of String(value.note).split('\n')) lines.push(seg)
    if (value.requirementView) lines.push(String(value.requirementView))
    if (value.todoOpen !== undefined) lines.push(`未完成待办:${value.todoOpen}${value.todoShown !== undefined && value.todoShown < value.todoOpen ? `(只列前 ${value.todoShown} 条)` : ''}`)
    if (Array.isArray(value.todoRows) && value.todoRows.length > 0) for (const r of value.todoRows) lines.push(`  ${r}`)
    if (value.progress) lines.push(`当前进度:\n${value.progress}`)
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
    if (value.ledgerPending !== undefined) lines.push(`协作台账:${value.ledgerPending} 行${value.ledgerFileExists === false ? ` | ⚠️ 但 ${value.ledgerTarget || '协作台账.md'} **还不存在** —— 最后一跳要 relay action=ledger 取全文再 write` : ''}`)
    if (value.roleSkills) lines.push(value.roleSkills)
    if (value.apiSkill) lines.push(value.apiSkill)
    if (value.documentText) lines.push(value.documentText)
    if (value.writeTo) lines.push(`落盘:${value.writeTo}`)
    if (value.reverseActivated) lines.push(`撤销开工记忆:${value.reverseActivated}`)
    if (value.reducedSkills) lines.push(value.reducedSkills)
    // 必须返回 ContentBlock 数组(见 relay-tool.js 同处的说明)
    return [{ type: 'text', text: lines.join('\n') }]
  }

  return { tools: [statusTool, loadTool, saveTool, useTool], statusTool, loadTool, saveTool, useTool, stateRelFor, reconcileRequirementSection, renderState, LIMITS }
}
