/**
 * dsh-dev-workflow — **`relay` 工具**:互呼编排(10 个 action)。
 *
 * 这是整个插件的主干。手册 §4.1 给参数与 action 语义,§6.3 给等待/去重/熔断的口径。
 *
 * 三条**不变的编排语义**(它们合起来才是"由插件保证送达"这句话的兑现):
 *   ① **单等待位**:一个角色同时只等一个人。已在等别人时再发互呼 → 正文**照样投给目标**、
 *      等待图一个字节都不改(`busy`,回执叫"已并线送达")—— 静默丢弃正文是明令禁止的。
 *   ② **回复闭合**:B 回覆正在等它的 A → A 的等待自动释放,且**不判死锁**。
 *   ③ **熔断与死锁**:超限 / 成环的正文**不投递**,扣进仲裁队列(唯一一份,取出即清空)。
 *
 * 投递走 `delivery.js` 的双通道;等待图与窗口计数由 `utils.RelayCoordinator` 算
 * —— 它是**纯逻辑**,不碰任何服务,所以可以离线断言。
 */

import {
  MARK_RE,
  PREFIXES,
  MAIN_SESSION_ROLE,
  ACTIVE_REL,
  DOC_BEGIN,
  DOC_END,
  LEDGER_BEGIN,
  LEDGER_END,
  DEDUPE_MS,
  ARBITRATION_MAX,
  SHARED_SERVICE_REMINDER,
} from './constants.js'
import {
  makeTS,
  hashText,
  extractRelayMarksAll,
  extractRelayMarks,
  arbitrateHint,
  renderLedger,
  requirementStateText,
  roleOf,
  boolTrue,
  RelayCoordinator,
} from './utils.js'

/** 仲裁取出时每条正文的展示上限(手册 §6.6);超出标"全文共 N 字"。 */
const ARBITRATION_SHOW_MAX = 4000
/** 未激活时状态类工具的统一口吻。 */
const INACTIVE_PREFIX = 'inactive'

/**
 * 建 `relay` 工具。
 * @param {object} deps - `{ ctx, cfg, rt }`,与 spawn 共用同一份 runtime。
 */
export function createRelayTool(deps) {
  const ctx = deps.ctx
  const cfg = deps.cfg
  const rt = deps.rt
  const NAME = rt.name
  const autoDeliverDefault = true

  /** 每个项目一个协调器实例(进程内),槽是它的持久化落点。 */
  const coords = new Map()

  function coordinatorFor(root, profile) {
    const key = String(root)
    let c = coords.get(key)
    if (!c) {
      c = new RelayCoordinator(profile.relay.limit, profile.relay.windowMs)
      const slot = rt.store.state.projects[key]
      // 水合:等待图跨重启保留,否则重启后所有等待关系凭空消失
      if (slot && slot.coord) c.hydrate(slot.coord)
      coords.set(key, c)
    }
    c.limit = Number(profile.relay.limit) || c.limit
    c.windowMs = Number(profile.relay.windowMs) || c.windowMs
    return c
  }

  function syncSlot(slot, coord) {
    if (!slot || !coord) return
    slot.coord = coord.snapshot()
  }

  /**
   * 等待超时释放。没有这条,等待关系就**只进不出** ——
   * 目标永远不会回话时,发起方会一直"在等"。
   */
  function releaseTimedOut(slot, coord, profile) {
    const timeout = Number(profile.relay.waitTimeoutMs) || 900000
    const now = Date.now()
    const freed = []
    for (const role of Object.keys(coord.waiting)) {
      const meta = coord.waitMeta[role] || {}
      const since = Number(meta.since || 0)
      if (since > 0 && now - since > timeout) {
        coord.release(role)
        freed.push({ role, to: String(meta.to || '') })
        rt.store.pushLedger(slot, {
          ts: makeTS(), from: role, to: String(meta.to || ''), status: '⏱ 超时释放',
          note: `等待超过 ${Math.round(timeout / 60000)} 分钟未回覆,已自动释放`, summary: String(meta.msg || ''),
        })
      }
    }
    return freed
  }

  // ── 投递规划(同步) ───────────────────────────────────────────────────────

  /**
   * 旧通道的投递身份分流。三种日常情形各有一条出路:
   *   · `scheduler`       —— 调度者(根会话)投给自己的角色;
   *   · `to-parent`       —— 角色回话给协调者 = 原生边;
   *   · `scheduler-proxy` —— 角色发兄弟,插件**以父会话身份**代投。
   * 深度 > 2 的调用者(角色自己派了 helper)还要换成绑定真正的父会话,否则 DSH 的
   * 邻接校验(`parentSession === parent.id`)必然 `UNAUTHORIZED`,表现是"正文一条都发不出去"。
   */
  function planLegacy(opts) {
    const { caller, profile, slot, role, text } = opts
    let targetId = String(opts.targetAgentId || '')
    let fromBinding = false
    if (!targetId && slot.roleAgents && slot.roleAgents[role]) {
      const rec = slot.roleAgents[role]
      // Team 通道的绑定存的是成员 id;旧通道才是会话 id
      targetId = String(rec.agentId || rec)
      fromBinding = true
    }
    const callerParent = rt.parentSessionOf ? String(rt.parentSessionOf(caller) || '') : ''
    let sender = null
    let via = ''
    if (!targetId && callerParent && role === profile.coordinator) {
      targetId = callerParent
      sender = caller
      via = 'to-parent'
    }
    if (!targetId) return { ok: false, reason: `角色 @${role} 没有已登记的 agent 会话` }
    if (caller && String(caller.id) === targetId) return { ok: false, reason: '目标就是发起者本身,跳过投递' }

    if (caller && callerParent === '') { sender = caller; via = 'scheduler' }
    else if (caller && callerParent && targetId === callerParent) { sender = caller; via = 'to-parent' }
    else if (caller && callerParent) {
      const p = rt.agentOf(callerParent)
      if (p) { sender = p; via = 'scheduler-proxy' }
      if (fromBinding && sender) {
        const ownerId = rt.parentSessionOf ? String(rt.parentSessionOf(rt.agentOf(targetId)) || '') : ''
        if (ownerId !== '' && ownerId !== callerParent) {
          if (ownerId === String(caller.id || '')) { sender = caller; via = 'self-owner' }
          else if (ownerId === rt.schedulerIdOf(caller)) {
            const topAg = rt.agentOf(ownerId)
            if (topAg) { sender = topAg; via = 'scheduler-top-proxy' }
          }
        }
      }
    }
    if (!sender) return { ok: false, reason: '找不到可用投递身份(调度者会话可能已关闭)' }
    return { ok: true, sender, targetId, via, role, text, fromBinding }
  }

  /**
   * 规划一次投递(**同步**)。
   * 手册 §6.3:Team 通道下角色名换算成**本项目成员名**;映射里没有就**如实拒绝**,
   * 宁可报"本项目还没派 @X",也不回落到裸名把正文送进**另一个项目**的同名角色。
   */
  function planFor(opts) {
    const { caller, profile, slot, role, text } = opts
    if (!autoDeliverDefault || opts.autoDeliver === false) return { ok: true, plan: null, note: '档案关闭了自动投递' }
    const team = rt.delivery.teamAvailable()
    const membership = team ? rt.delivery.teamMembership(caller) : null
    if (team && membership) {
      /**
       * **只认本项目槽里的映射**,绝不回落到名册里的裸名。
       *
       * Team 成员名在**一个会话内全局唯一**,而角色 id 是档案固定的 —— 同一个会话里做
       * 第二个项目时,裸名必然已经被第一个项目占住。此时若"名册里有 `arch` 就发给它",
       * 正文会静默送进**另一个项目**的 @arch(实测发生过两次的跨项目串簿记)。
       * 所以映射缺失时**如实拒绝**:宁可报"本项目还没派 @X",也不猜。
       */
      const rec = slot.roleAgents ? slot.roleAgents[role] : null
      const mapped = (slot.teamNames && String(slot.teamNames[role] || ''))
        || (rec && rec.memberName ? String(rec.memberName) : '')
      if (mapped === '') {
        return { ok: false, via: 'team-mailbox', reason: `本项目还没派 @${role}(本项目槽里没有它的成员名映射)——先 relay_spawn role=${role}` }
      }
      const roster = rt.delivery.teamRoster(caller)
      const row = rt.delivery.teamMemberRow(roster, mapped)
      if (!row) {
        return { ok: false, via: 'team-mailbox', reason: rt.delivery.teamMemberBlockedReason(roster, mapped) }
      }
      return {
        ok: true,
        plan: { channel: 'team', sender: caller, targetId: String(row.id || ''), targetName: mapped, role, text, via: 'team-mailbox' },
      }
    }
    const p = planLegacy({ caller, profile, slot, role, text, targetAgentId: opts.targetAgentId })
    if (!p.ok) return { ok: false, via: 'legacy', reason: p.reason }
    return { ok: true, plan: { channel: 'legacy', sender: p.sender, targetId: p.targetId, role, text, via: p.via } }
  }

  // ── send ──────────────────────────────────────────────────────────────────

  async function actionSend(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const coord = coordinatorFor(root, profile)

    // from 推断:调用者的登记身份 → 根会话默认协调者
    const callerHit = rt.roles.roleSlotOfAgent(rt.store, caller)
    let from = String(a.from || (callerHit && callerHit.root === root ? callerHit.role : '') || '')
    if (from === '' && rt.isRuntimeRoot(caller)) from = profile.coordinator
    if (from === '') {
      return { status: 'unresolved_from', root, profileId: profile.id, note: '推不出 from:请显式传 from=<角色>' }
    }
    if (!roleOf(profile, from) && from !== MAIN_SESSION_ROLE) {
      return { status: 'role_not_in_profile', role: from, available: profile.roles.map((r) => r.id), profileId: profile.id }
    }

    // to 解析:显式 to= 优先;否则取 answer 末行最后一个合法 @relay: 标记
    let to = String(a.to || '')
    let msg = String(a.msg || '')
    let note = ''
    if (String(a.answer || '') !== '') {
      const marks = extractRelayMarksAll(String(a.answer))
      if (!marks || marks.length === 0) {
        return { status: 'no_mark', root, profileId: profile.id, note: 'answer 的末行没有合法的 `@relay:<角色> <问题>` 标记;改用 to= + msg= 直接指定' }
      }
      const last = marks[marks.length - 1]
      if (to === '') to = last.to
      if (msg === '') msg = last.msg
      note = `从 answer 末行解析出 @relay:${last.to}`
    }
    if (to === '') return { status: 'no_target', root, profileId: profile.id, note: '缺少 to=(或 answer 末行标记)' }
    if (msg === '') return { status: 'empty_msg', root, profileId: profile.id, note: '互呼正文为空' }
    if (!roleOf(profile, to)) {
      return { status: 'role_not_in_profile', role: to, available: profile.roles.map((r) => r.id), profileId: profile.id }
    }

    const noDeliver = boolTrue(a.noDeliver)
    const skipDedupe = boolTrue(a.skipDedupe)
    const bucket = `${profile.id}@${root}`

    // 去重(60 秒,同一 profile+项目+from+to+内容)
    if (!noDeliver && !skipDedupe) {
      const key = `${bucket}|${from}|${to}|${hashText(msg)}`
      if (rt.store.dedupeHit(key, Date.now(), DEDUPE_MS)) {
        rt.bumpStat(slot, 'duplicates')
        return {
          status: 'duplicate', root, profileId: profile.id, from, to,
          note: `60 秒内已投过同一句话(@${from}→@${to})。改措辞、等 60 秒,或传 skipDedupe=true / noDeliver=true`,
        }
      }
    }

    // 投递规划 + 编排判定
    const plans = []
    const writeBack = (target, text) => {
      const p = planFor({ caller, profile, slot, role: target, text })
      plans.push(Object.assign({ role: target, text }, p))
      return p.ok === true
    }

    /**
     * **回复闭合必须在编排判定之前。**
     *
     * 手册 §6.3 的第一条释放路径:B 回覆正在等它的 A(**且 B 自己没在等别人**)→
     * A 的等待自动释放,**不判死锁**。
     *
     * 顺序错了就出事:A 等 B 时 B 回话,`checkDeadlock(B, A)` 会沿 A 的等待链走到 B,
     * 当场判成"成环"把正文扣进仲裁队列 —— 而这是**最日常的一次回覆**。
     * 所以先释放 A 的等待,环自然不存在,再走正常投递。
     */
    let replyClosed = ''
    if (profile.relay.replyClosesWait !== false && coord.waiting[to] === from && !coord.waiting[from]) {
      coord.release(to)
      replyClosed = to
    }

    const res = coord.tryRelay(from, to, msg, bucket, writeBack, {
      bucket, coordinator: profile.coordinator, roles: profile.roles.map((r) => r.id),
    })

    // 真正投递(await 在规划之外 —— writeBack 是**同步**上下文)
    const deliveries = []
    for (const p of plans) {
      if (!p.ok || !p.plan) { deliveries.push({ role: p.role, ok: false, reason: p.reason || p.note || '未投递' }); continue }
      if (noDeliver) {
        // `noDeliver` = 只做编排判定。回执必须**如实**标"投递由模型执行",不能谎报已转发。
        deliveries.push({ role: p.role, ok: true, via: 'none', targetId: p.plan.targetId || '', note: '✅ 已判定(投递由模型执行)' })
        continue
      }
      const d = await rt.delivery.deliver(p.plan)
      deliveries.push(Object.assign({ role: p.role }, d))
    }
    const main = deliveries.find((d) => d.role === to) || null

    const timedOut = releaseTimedOut(slot, coord, profile)

    // 台账 / 统计 / 落盘
    if (res.ledger) rt.store.pushLedger(slot, res.ledger)
    else {
      rt.store.pushLedger(slot, {
        ts: makeTS(), from, to, status: res.status === 'no_reply' ? '⚠️ 投递失败' : '✅ 已转发',
        note: String(res.note || ''), summary: msg,
      })
    }
    rt.bumpStat(slot, 'relayCalls')
    if (main && main.ok) rt.bumpStat(slot, 'deliveries')
    if (main && !main.ok) rt.bumpStat(slot, 'deliveryFailures')
    if (res.status === 'busy') rt.bumpStat(slot, 'busyMerged')
    if (res.status === 'limit') rt.bumpStat(slot, 'limitTrips')
    if (res.status === 'deadlock') rt.bumpStat(slot, 'deadlocks')
    if (res.arbitration) rt.store.pushArbitration(slot, res.arbitration)

    const activated = rt.markActive(root, `relay_send:${from}`)
    if (boolTrue(a.release) && res.status === 'done') coord.release(from)
    syncSlot(slot, coord)
    rt.save()

    const delivery = main
      ? (main.ok
        ? {
          ok: true, via: main.via, targetId: main.targetId, messageId: main.messageId, mailboxStatus: main.mailboxStatus,
          // `noDeliver` 的说明挂在这里 —— 回执必须如实标"投递由模型执行",不能谎报已转发
          ...(main.note ? { note: main.note } : {}),
        }
        : { ok: false, via: main.via, targetId: main.targetId, reason: main.reason, code: main.code })
      : null

    return {
      status: res.status === 'done' ? 'ok' : res.status,
      root, projectRoot: root, profileId: profile.id, from, to,
      coordination: res.status,
      note: [note, res.note].filter(Boolean).join(' | '),
      attempts: res.attempts,
      delivery,
      deliveries,
      replyClosed: replyClosed !== '' ? `@${replyClosed} 的等待关系已释放` : '',
      timedOut: timedOut.length > 0 ? timedOut : undefined,
      rootInferred: rootInfo.inferred ? rootInfo.source : undefined,
      ...(res.status === 'limit' || res.status === 'deadlock'
        ? { arbitrationHint: arbitrateHint(from, profile.coordinator) }
        : {}),
    }
  }

  // ── kickoff ───────────────────────────────────────────────────────────────

  /**
   * 一句话开工:确保激活 → 按 profile 派齐角色(**协调者先**)→ 回初始 `流程状态.md` 全文。
   * 幂等:已登记的角色 `skipped`;已有状态文档时**不覆盖**,回 `existingState`。
   */
  async function actionKickoff(a, exec) {
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const active = rt.gate.readActive(root)
    if (active.off) {
      return { status: 'inactive', root, profileId: profile.id, note: `${ACTIVE_REL} 写了 off —— kickoff 直接拒绝(off 是一票否决,压过一切来源)` }
    }

    const requested = Array.isArray(a.roles) && a.roles.length > 0 ? a.roles.map(String) : profile.roles.map((r) => r.id)
    const wanted = requested.slice()
    let coordinatorAdded = false
    if (wanted.indexOf(profile.coordinator) === -1) { wanted.unshift(profile.coordinator); coordinatorAdded = true }

    const spawned = []
    const skipped = []
    const failed = []
    const deferred = []
    let unknownProfile
    for (const role of wanted) {
      const r = await rt.spawn({ a: { role, prompt: rt.kickoffPrompt(role, a.goal, profile), profile: a.profile, force: a.force, provider: a.provider }, exec, root, role })
      if (r.unknownProfile) unknownProfile = r.unknownProfile
      if (r.status === 'spawned') spawned.push({ role, agentId: r.agentId, memberName: r.memberName, transport: r.transport })
      else if (r.status === 'exists' || r.status === 'team_name_taken') skipped.push({ role, agentId: r.agentId, note: r.note })
      else if (r.status === 'deferred') deferred.push({ role, state: r.requirement && r.requirement.state })
      else failed.push({ role, status: r.status, note: r.note })
    }

    const stateRel = rt.gate.stateFilePath(profile, a.stateName, active)
    const existing = rt.readMaybe(stateRel, root)
    rt.markActive(root, 'kickoff')
    syncSlot(slot, coordinatorFor(root, profile))
    rt.save()

    const goal = String(a.goal || '')
    if (existing.exists) {
      return {
        status: 'existingState', root, profileId: profile.id,
        spawned, skipped, failed, deferred, coordinatorAdded,
        stateFile: stateRel, existingState: true,
        note: `已存在 ${stateRel} —— **不覆盖**。先 workflow_state_load 读回来再决定怎么改`
          + `\n▪ 开工提醒:${SHARED_SERVICE_REMINDER}`,
        ...(unknownProfile ? { unknownProfile } : {}),
      }
    }
    const doc = rt.renderInitialState(profile, root, goal, a.stateName, active, slot)
    return {
      status: 'ok', root, projectRoot: root, profileId: profile.id,
      spawned, skipped, failed, deferred, coordinatorAdded,
      stateFile: stateRel,
      documentText: `${DOC_BEGIN}\n${doc}\n${DOC_END}`,
      writeTo: stateRel,
      note: `已派 ${spawned.length} 个 / 跳过 ${skipped.length} 个`
        + (deferred.length > 0 ? ` / 被需求门拦下 ${deferred.length} 个(**不是失败**)` : '')
        + `;把 ${DOC_BEGIN}/${DOC_END} 之间的全文 write 到 ${stateRel}`
        + `\n▪ 开工提醒:${SHARED_SERVICE_REMINDER}`,
      ...(unknownProfile ? { unknownProfile } : {}),
    }
  }

  // ── status ────────────────────────────────────────────────────────────────

  async function actionStatus(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const coord = coordinatorFor(root, profile)
    const timedOut = releaseTimedOut(slot, coord, profile)
    const active = rt.gate.readActive(root)
    const gate = rt.gate.gateStateOf(root, rt.store, profile)

    const teamCapable = rt.delivery.teamAvailable()
    const membership = teamCapable ? rt.delivery.teamMembership(caller) : null
    const roster = membership ? rt.delivery.teamRoster(caller) : null
    const channelLine = teamCapable
      ? (membership
        ? '通道:Agent Team 直连(mailbox 直投,**发件人 = 发起角色本人**;角色之间可直连 send_message)'
        : '通道:Agent Team 直连可用,但**调用者本人不是本 Team 的成员** —— 投递会回落旧通道(team-nonmember)')
      : '通道:旧通道(continuable 子会话 + 调度者代投;本部署没有 Agent Teams)'

    const reqMode = rt.reqMode()
    const reqDecision = rt.gate.evaluateRequirement(rt.store, profile, root, active, reqMode)
    const waiting = {}
    for (const k of Object.keys(coord.waiting)) {
      const meta = coord.waitMeta[k] || {}
      waiting[k] = {
        to: coord.waiting[k],
        since: meta.ts || '',
        ageSec: meta.since ? Math.round((Date.now() - meta.since) / 1000) : null,
      }
    }
    const reqView = requirementStateText({
      state: reqDecision.state, mode: reqMode.mode, raw: reqMode.raw, rawKnown: reqMode.known,
      docPath: rt.gate.requirementFilePath(profile), docChars: reqDecision.doc ? reqDecision.doc.chars : 0,
      approval: reqDecision.approval, digestWas: reqDecision.digestWas, digestNow: reqDecision.digestNow,
      gatedRoles: rt.gate.gatedRoles(profile),
    })

    const skillView = rt.skills.roleSkillsView(rt.cwdOf(caller) || root)
    const apiView = rt.skills.apiSkillView()
    const worktreeRel = rt.gate.ledgerFilePath(profile)
    const ledgerFile = rt.readMaybe(worktreeRel, root)

    rt.save()
    return {
      status: 'ok', root, projectRoot: root, rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
      profileId: profile.id, profiles: Object.keys(resolved.table || {}),
      version: rt.version,
      versions: rt.versionState(),
      channel: channelLine,
      gate, active: rt.gate.isActive(root, rt.store, profile),
      gateSource: rt.gate.gateStateOf(root, rt.store, profile),
      suppressed: rt.gate.isSuppressed(rt.store, root),
      suppressedAll: Object.keys(rt.store.state.presetSuppressed),
      projectRoleNames: slot.teamNames || {},
      teamRoster: roster ? [...roster.values()].map((r) => ({ name: String(r.name), role: String(r.role || ''), status: String(r.status || ''), id: String(r.id || '') })) : [],
      roleAgents: slot.roleAgents || {},
      enteredRoles: slot.enteredRoles || {},
      waiting,
      relayWindow: { limit: profile.relay.limit, windowMs: profile.relay.windowMs },
      arbitration: slot.arbitration.length,
      arbitrationDropped: slot.arbitrationDropped || 0,
      ledgerRows: Array.isArray(slot.ledger) ? slot.ledger.length : 0,
      ledgerFileExists: ledgerFile.exists === true,
      ledgerRel: worktreeRel,
      requirement: reqView,
      skillLine: skillView.text,
      apiSkillLine: apiView.text,
      presetLine: rt.presetLine(),
      timedOut: timedOut.length > 0 ? timedOut : undefined,
      stats: { project: slot.stats, activity: rt.activity, lifetime: rt.store.state.lifetime },
      store: {
        path: rt.store.statePath(), enabled: rt.store.enabled,
        ok: rt.store.health.ok, blocked: rt.store.health.blocked, error: rt.store.health.error,
        bytes: rt.store.health.lastWriteBytes, warnBytes: rt.store.warnBytes,
      },
      // 与 `workflow_state_status` **同源**:都回结构化 payload(渲染用 `.view`)——
      // 一处回字符串、一处回对象的话,调用方按同一字段名取到的类型会不同。
      presetAuto: rt.presetAutoPayload(),
    }
  }

  // ── 其余 action ───────────────────────────────────────────────────────────

  async function actionRelease(a, exec) {
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const slot = rt.store.slotOf(root, resolved.profile.id)
    const coord = coordinatorFor(root, resolved.profile)
    const who = String(a.from || '')
    if (who === '') return { status: 'error', root, note: 'release 需要 from=<角色>' }
    const had = !!coord.waiting[who]
    coord.release(who)
    syncSlot(slot, coord)
    rt.save()
    return { status: 'ok', root, from: who, note: had ? `已释放 @${who} 的等待关系` : `@${who} 本来就没有在等谁(无操作)` }
  }

  async function actionArbitrate(a, exec) {
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const slot = rt.store.slotOf(root, resolved.profile.id)
    const events = rt.store.drainArbitration(slot)
    rt.save()
    const rendered = events.map((e) => {
      const full = String(e.msg || '')
      const chars = [...full].length
      const shown = chars > ARBITRATION_SHOW_MAX ? `${[...full].slice(0, ARBITRATION_SHOW_MAX).join('')}\n…(全文共 ${chars} 字,此处截断)` : full
      return { ts: e.ts, from: e.from, to: e.to, reason: e.reason, bytes: e.bytes, chars, text: shown }
    })
    return {
      status: 'ok', root, count: rendered.length,
      droppedTotal: slot.arbitrationDropped || 0,
      queueLimit: ARBITRATION_MAX,
      events: rendered,
      note: rendered.length === 0
        ? '仲裁队列本来就是空的(没有超限或死锁事件)'
        : `取出 ${rendered.length} 条并**清空队列**(正文只有这一份,取出即清空)`,
    }
  }

  async function actionLedger(a, exec) {
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const rows = Array.isArray(slot.ledger) ? slot.ledger : []
    const rel = rt.gate.ledgerFilePath(profile)
    const doc = renderLedger(rows, {
      project: root, profile: profile.id,
      stateFile: rt.gate.stateFilePath(profile, a.stateName, rt.gate.readActive(root)),
      limit: profile.relay.limit, windowMs: profile.relay.windowMs,
    })
    rt.save()
    return {
      status: 'ok', root, profileId: profile.id, rows: rows.length,
      writeTo: rel,
      documentText: `${LEDGER_BEGIN}\n${doc}\n${LEDGER_END}`,
      note: rows.length === 0
        ? `台账还没有行;仍然把 ${LEDGER_BEGIN}/${LEDGER_END} 之间的全文 write 到 ${rel}(先建空台账也是对的)`
        : `把 ${LEDGER_BEGIN}/${LEDGER_END} 之间的全文 write 到 ${rel}(插件没有工作区写权限)`,
    }
  }

  async function actionProfile(a, exec) {
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const table = rt.profileTable()
    const cur = rt.currentProfileId(root)
    const want = String(a.profile || '')
    if (want === '') {
      return {
        status: 'ok', root, current: cur,
        available: Object.keys(table).map((id) => ({
          id, label: table[id].label, coordinator: table[id].coordinator,
          roles: table[id].roles.map((r) => r.id),
          readonly: table[id].roles.filter((r) => r.readonly).map((r) => r.id),
        })),
        note: `当前档案 ${cur};切换用 relay action=profile profile=<id>`,
      }
    }
    if (!table[want]) {
      return { status: 'unknown_profile', root, available: Object.keys(table), note: `没有名为 ${want} 的档案` }
    }
    rt.setActiveProfile(root, want)
    rt.save()
    return {
      status: 'ok', root, current: want,
      roles: table[want].roles.map((r) => r.id),
      note: `已把这个项目的档案切到 ${want}(写进插件状态,按项目记住,不需要重启)`,
    }
  }

  async function actionProviders() {
    const probe = rt.providerProbe ? rt.providerProbe() : { names: rt.providerNames(), via: '', service: false, methods: [] }
    const list = probe.names
    return {
      status: 'ok',
      providers: list,
      // 探测现场:服务在不在、名字是从哪个方法取的、服务上还提供哪些取名单方法。
      // 上一轮"有 provider 却报没有"的故障,就是这行信息缺位导致的误判。
      service: probe.service,
      via: probe.via,
      listMethods: probe.methods,
      note: list.length === 0
        ? `没有已注册的 subagent provider —— ${rt.providerDiagnostics ? rt.providerDiagnostics() : '现场不可得'}`
        : `可用 provider:${list.join(', ')}(取自 subagents.${probe.via})`,
    }
  }

  async function actionPresets() {
    const line = rt.presetLine()
    return { status: 'ok', presets: rt.presetRows(), note: line }
  }

  async function actionDeactivate(a, exec) {
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const slot = rt.store.slotOf(root, resolved.profile.id)
    const coord = coordinatorFor(root, resolved.profile)
    if (!slot.enteredRoles && slot.roleAgents) slot.enteredRoles = slot.enteredRoles || {}
    const releasedWaits = Object.keys(coord.waiting)
    for (const k of releasedWaits) coord.release(k)
    const unbound = rt.roles.unbindAll(root)
    rt.gate.deactivate(rt.store, root)
    syncSlot(slot, coord)
    rt.save()
    return {
      status: 'ok', root, projectId: root,
      releasedWaits, unboundRoles: unbound,
      note: `已撤销开工记忆:解绑 ${unbound.length} 个角色(@${unbound.join(', ') || '无'})、清空 ${releasedWaits.length} 条等待关系。`
        + '⚠️ **没有撤销动作**:旧的角色会话仍在跑,插件无法下线它们;"救回"只有重新派或直接投递(离线会被冷恢复)。'
        + `该抑制**已落盘、跨重启保留**;只有显式开工(kickoff / relay_spawn / workflow_state_save)才解除。`
        + `\n注意:${ACTIVE_REL} 文件与已有的流程状态文档**仍会激活**这个项目 —— 要连它们一起关,得删文件。`,
      affects: { activeFileStillActivates: rt.gate.readActive(root).exists },
    }
  }

  // ── 工具定义 ──────────────────────────────────────────────────────────────

  const ACTIONS = ['send', 'kickoff', 'status', 'providers', 'presets', 'arbitrate', 'profile', 'ledger', 'release', 'deactivate']
  /** 只读角色允许的 action(手册 §6.4)—— 会派角色 / 改项目状态 / 切档案的一律拒。 */
  const READONLY_OK_ACTIONS = ['send', 'status', 'release', 'ledger', 'providers', 'presets', 'arbitrate']

  const tool = {
    name: 'relay',
    description: 'dsh-dev-workflow 互呼编排:登记一次角色间互呼(@relay)并**自动投递**到目标角色'
      + '(无需再调 send_message),内联做死锁环检测、并线忙等与滑动窗口熔断。'
      + '角色之间**直连**:装了 Agent Teams 时由 mailbox 直投(**发件人就是发起角色本人**),'
      + '没装时自动回落到旧的子会话 + 调度者代投通道。**不需要用户先建任何文件**:'
      + '首次 relay_spawn 或 action=kickoff 会自动激活项目(记在插件私有状态里)。'
      + '回复闭合:B 回覆正在等它的 A 时,A 的等待关系自动释放;等待超过 waitTimeoutMs 也会自动释放。'
      + '各 action 的用途见下面 action 字段。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: 'send=发起互呼(默认);kickoff=一句话开工(派齐角色);status=总览;profile=list/use;'
            + 'ledger=协作台账全文;release=释放等待关系(from=<角色>);deactivate=撤销开工记忆;providers/presets/arbitrate=查询',
        },
        goal: { type: 'string', description: 'kickoff 时:用户的一句话需求(写进协调者的开场指令与流程状态待办)' },
        roles: { type: 'array', items: { type: 'string' }, description: 'kickoff 时:只派这些角色(默认派 profile 全部角色;协调者必须,不在列表里会自动补上)' },
        from: { type: 'string', description: '发起角色(按当前 profile 的角色 id);省略时按调用者 agent 的登记身份自动推断' },
        to: { type: 'string', description: '目标角色(send 必填,或由 answer 末行 @relay: 标记解析);取值按当前 profile 的角色 id' },
        targetAgentId: { type: 'string', description: '目标角色的 durable agent/session id;提供后跳过角色登记表' },
        msg: { type: 'string', description: '互呼问题原文;若给了 answer 则可省略' },
        answer: { type: 'string', description: '角色回答原文:取最后一行 @relay:<角色> <问题> 作为本次互呼' },
        project: { type: 'string', description: '项目标识,用于熔断计数分对隔离' },
        root: { type: 'string', description: '项目根目录;不传时取 agent cwd / shell cwd' },
        profile: { type: 'string', description: 'profile id;send/status 时用于指定本次使用哪个角色集,action=profile 时表示要切换到的目标' },
        release: { type: 'boolean', description: 'send 成功后立即释放等待关系' },
        noDeliver: { type: 'boolean', description: 'true = 只做编排判定、不实际投递(只返回指令,不投递)' },
        skipDedupe: { type: 'boolean', description: 'true = 跳过去重(60 秒内强制重发同一句话,内容一字不改也照发);默认 false' },
      },
      required: [],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        const v = value || {}
        const lines = [`relay ${v.status || 'ok'}`]
        if (v.version) lines.push(`插件:${NAME} v${v.version}(本进程已加载)`)
        if (v.versions && v.versions.mismatch) lines.push(`⚠️ 版本不一致:进程内 v${v.version} ≠ 磁盘 package.json v${v.versions.disk} —— 部署后没重启`)
        if (v.versions && v.versions.unverifiable) lines.push(`⚠️ 版本自证失效:${v.versions.error}`)
        if (v.channel) lines.push(v.channel)
        if (v.projectRoot) lines.push(`项目根:${v.projectRoot} —— 本回执只对**这个根**有效(同名角色在别的项目里是另一个人)`)
        if (v.note) for (const seg of String(v.note).split('\n')) lines.push(seg)
        if (v.coordination) lines.push(`coordination=${v.coordination}`)
        if (v.replyClosed) lines.push(`回复闭合:${v.replyClosed}`)
        if (v.delivery) {
          if (v.delivery.ok && v.delivery.mailboxStatus === 'queued') {
            lines.push(`投递:📥 已入队(**目标当前离线**,mailbox 会在它恢复后送达)via ${v.delivery.via} → ${v.delivery.targetId}`
              + `${v.delivery.messageId ? ` (msg=${String(v.delivery.messageId).slice(0, 8)})` : ''} —— 队列里的消息**不要重发**`)
          } else {
            lines.push(v.delivery.ok
              ? `投递:✓ ${v.delivery.via} → agent=${v.delivery.targetId}${v.delivery.messageId ? ` (msg=${String(v.delivery.messageId).slice(0, 8)})` : ''}`
              : `投递:✗ ${v.delivery.via || '-'} ${v.delivery.reason || ''}${v.delivery.code ? ` [${v.delivery.code}]` : ''}`)
          }
        }
        if (v.arbitrationHint) lines.push(`→ ${v.arbitrationHint}`)
        if (Array.isArray(v.timedOut) && v.timedOut.length > 0) {
          for (const t of v.timedOut) lines.push(`⏱ 超时释放:@${t.role}(原在等 @${t.to})`)
        }
        if (v.documentText) lines.push(v.documentText)
        if (v.writeTo) lines.push(`落盘:${v.writeTo}(插件没有工作区写权限,请用 write 落盘)`)
        // ── status 面板 ──
        if (v.gate !== undefined) lines.push(`激活门:${v.gate}${v.gateSource && v.gateSource !== v.gate ? `(来源=${v.gateSource})` : ''}${v.suppressed ? ' | 🔒 本项目被**用户显式关闭**过(deactivate;显式开工即解除)' : ''}`)
        if (v.rootSource) lines.push(`项目根来源:${v.rootSource}${v.rootInferred ? '(**推断**,不是你要的项目时请显式传 root=)' : ''}`)
        if (v.profileId) lines.push(`档案:${v.profileId}${Array.isArray(v.profiles) ? ` | 可用:${v.profiles.join('/')}` : ''}`)
        if (v.requirement) lines.push(String(v.requirement))
        if (v.waiting && Object.keys(v.waiting).length > 0) {
          lines.push('等待图:')
          for (const k of Object.keys(v.waiting)) lines.push(`  @${k} 在等 @${v.waiting[k].to}(${v.waiting[k].ageSec}s${v.waiting[k].since ? `,自 ${v.waiting[k].since}` : ''})`)
        }
        if (v.roleAgents && Object.keys(v.roleAgents).length > 0) {
          lines.push('角色绑定:')
          for (const k of Object.keys(v.roleAgents)) {
            const r = v.roleAgents[k] || {}
            lines.push(`  @${k} → ${r.channel === 'team' ? `成员 ${r.memberName}` : String(r.agentId || '').slice(0, 12)}`)
          }
        }
        if (v.projectRoleNames && Object.keys(v.projectRoleNames).length > 0) {
          lines.push(`本项目角色名:${Object.keys(v.projectRoleNames).map((k) => `${k}=${v.projectRoleNames[k]}`).join(' ')}`)
        }
        if (Array.isArray(v.teamRoster) && v.teamRoster.length > 0) {
          lines.push('Team 名册:')
          for (const r of v.teamRoster) lines.push(`  ${r.name}${r.role ? `(${r.role})` : ''} status=${r.status} id=${String(r.id).slice(0, 10)}`)
        }
        if (v.skillLine) lines.push(v.skillLine)
        if (v.apiSkillLine) lines.push(v.apiSkillLine)
        if (v.presetLine) lines.push(v.presetLine)
        if (v.ledgerRows !== undefined) {
          lines.push(`协作台账:${v.ledgerRows} 行`
            + (v.ledgerRows > 0 && v.ledgerFileExists === false
              ? ` | ⚠️ 但 ${v.ledgerRel} **还不存在** —— 最后一跳必须由主会话 write 落盘(relay action=ledger 取全文)`
              : ''))
        }
        if (v.arbitration !== undefined) lines.push(`仲裁队列:${v.arbitration} 条${v.arbitrationDropped ? `(累计淘汰 ${v.arbitrationDropped} 条)` : ''}`)
        if (v.stats) {
          const s = v.stats.project || {}
          lines.push(`本项目统计(profile@根):互呼 ${s.relayCalls || 0} | 投递 ${s.deliveries || 0} | 失败 ${s.deliveryFailures || 0} | 去重 ${s.duplicates || 0} | 并线 ${s.busyMerged || 0} | 熔断 ${s.limitTrips || 0} | 死锁 ${s.deadlocks || 0}${s.lastError ? ` | 最后错误=${s.lastError}` : ''}`)
        }
        if (v.store) lines.push(`插件私有状态:${v.store.enabled ? (v.store.blocked ? '🔒 锁存(读不出来,本进程不落盘)' : (v.store.ok === true ? `可写(${v.store.bytes} 字节)` : '不可写(已降级内存态)')) : '纯内存(stateStore=memory)'}${v.store.error ? ` | ${v.store.error}` : ''}`)
        if (v.presetAuto) lines.push(typeof v.presetAuto === 'string' ? v.presetAuto : String(v.presetAuto.view || ''))
        if (v.count !== undefined && Array.isArray(v.events)) {
          lines.push(`仲裁取出:${v.count} 条(队列上限 ${v.queueLimit};正文只有这一份,取出即清空)`)
          for (const e of v.events) lines.push(`--- ${e.ts} @${e.from}→@${e.to} [${e.reason}] ${e.bytes}B ---\n${e.text}`)
        }
        if (Array.isArray(v.spawned) || Array.isArray(v.skipped)) {
          lines.push(`开工:派 ${(v.spawned || []).length} / 跳过 ${(v.skipped || []).length} / 失败 ${(v.failed || []).length} / 被门拦 ${(v.deferred || []).length}${v.coordinatorAdded ? '(协调者已自动补上)' : ''}`)
          for (const x of v.deferred || []) lines.push(`  ⏳ @${x.role} 被需求确认门拦下(${x.state})—— **不是失败**`)
          for (const x of v.failed || []) lines.push(`  ✗ @${x.role} ${x.status}:${x.note || ''}`)
        }
        if (Array.isArray(v.nextActions)) for (const n of v.nextActions) lines.push(`→ ${n}`)
        // `ToolOutputDefinition.render` 的契约是返回 **ContentBlock 数组**,不是字符串数组。
        // 返回裸 `lines` 在**注册期不会报错**(注册只校验 schema),但**每一次调用的结果渲染**
        // 都会失败 —— 属于"mock 冒烟测不出、上真机才炸"的那一类。
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(a, exec) {
      const action = String((a && a.action) || 'send')
      if (ACTIONS.indexOf(action) === -1) {
        return {
          status: 'invalid_action',
          note: `未知 action:${action};可用:${ACTIONS.join(', ')}`,
          available: ACTIONS,
        }
      }
      // 只读角色:会派角色 / 改项目状态 / 切档案的三类一律拒(执行期硬校验,不依赖白名单)
      const callerRole = rt.roles.callerReadonly(rt.store, exec && exec.agent)
      if (callerRole.readonly && READONLY_OK_ACTIONS.indexOf(action) === -1) {
        return {
          status: 'readonly_denied', action,
          callerRole: callerRole.role,
          note: `只读角色 @${callerRole.role} 不允许 relay action=${action}(它会派角色 / 改项目激活态 / 切档案)。`
            + `只读角色可用:${READONLY_OK_ACTIONS.join('、')}。`,
          nextActions: ['把需求写成一条消息发给调度者(主会话),由它执行这个动作'],
        }
      }
      try {
        if (action === 'send') return await actionSend(a, exec)
        if (action === 'kickoff') return await actionKickoff(a, exec)
        if (action === 'status') return await actionStatus(a, exec)
        if (action === 'release') return await actionRelease(a, exec)
        if (action === 'arbitrate') return await actionArbitrate(a, exec)
        if (action === 'ledger') return await actionLedger(a, exec)
        if (action === 'profile') return await actionProfile(a, exec)
        if (action === 'providers') return await actionProviders(a, exec)
        if (action === 'presets') return await actionPresets(a, exec)
        return await actionDeactivate(a, exec)
      } catch (e) {
        // 编排层的异常绝不能把工具调用打成"未知失败":如实回报,让人看得到是哪一步
        return { status: 'error', action, note: `relay ${action} 执行失败:${String((e && e.message) || e)}`, stack: String((e && e.stack) || '').split('\n').slice(0, 4).join('\n') }
      }
    },
  }

  return { tool, actionSend, actionKickoff, actionStatus, actionRelease, actionArbitrate, actionLedger, actionProfile, actionDeactivate, coordinatorFor, syncSlot, releaseTimedOut, planFor, planLegacy, ACTIONS }
}
