/**
 * dsh-dev-workflow — **`relay_spawn` 工具**:派一个角色(Team 具名成员 / continuable 子会话)。
 *
 * `relay action=kickoff` 复用本模块的 `spawnRole` —— 派角色的链路**只有一条**,
 * 免得两条路各写一遍、其中一条忘了挂闸门(那正是只读边界最容易漂移的地方)。
 *
 * 手册里约束本模块的四节:
 *   · **§4.2** 参数、Team 通道多出的自证字段、三种 Team 专属非成功状态;
 *   · **§6.2** 需求确认门:生产角色**首次**入场处拦下,`deferred` **不是失败**;
 *   · **§6.4** 只读三层,每层**各自自证**(别把"闸门 ✓"读成"写工具也收走了");
 *   · **§5.2** 档案字段:`persona` / `readonly` / `model` / `provider` / `awaitRequirement`。
 */

import path from 'node:path'

import {
  READONLY_ALLOW,
  READONLY_DENY,
  READONLY_WRITE_GRANTS,
  READONLY_GUARD_DENY,
  ACTIVE_REL,
} from './constants.js'
import {
  makeTS,
  roleOf,
  requirementGatedRole,
  requirementStateText,
} from './utils.js'

/** 只有真 signal 才喂给服务 —— 假 signal 会让冷恢复投递静默失败(`NOT_RESUMABLE`)。 */
export function isRealSignal(s) {
  return !!s && typeof s.addEventListener === 'function' && typeof s.aborted === 'boolean'
    && !!s.constructor && s.constructor.name === 'AbortSignal'
}

/** 拿一个真 signal;拿不到返回 undefined(调用方**如实拒绝**,不喂假的)。 */
export function realSignal(preferred) {
  if (isRealSignal(preferred)) return preferred
  try {
    if (typeof AbortController === 'function') return new AbortController().signal
  } catch { /* ignore */ }
  return undefined
}

/**
 * 建 `relay_spawn`。
 *
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {object} deps.cfg
 * @param {object} deps.rt - 共享运行时(见 feature.js 的 `runtime` 对象)。
 */
export function createSpawnTool(deps) {
  const ctx = deps.ctx
  const cfg = deps.cfg
  const rt = deps.rt
  const NAME = rt.name

  // ── 只读边界的三个探针 ────────────────────────────────────────────────────

  /**
   * **与本进程真实可见的工具名求交**。
   *
   * `restrict()` 对不存在的工具名会**抛错**,而它抛在子 agent 的创建窗口里 ——
   * 等于"只读角色直接派不出来"。所以:名字存在才下发;**枚举不出来时返回空数组**
   * (宁可退回旧行为,也不能因为一条加固把角色派死)。这条取舍是"加固"与"可用"之间
   * 唯一的那条线。
   */
  function filterKnownToolNames(names) {
    const wanted = Array.isArray(names) ? names : []
    if (wanted.length === 0) return []
    let known = null
    try {
      if (ctx && ctx.tools && typeof ctx.tools.schemas === 'function') {
        const schemas = ctx.tools.schemas()
        if (Array.isArray(schemas)) known = new Set(schemas.map((s) => String((s && s.name) || '')).filter(Boolean))
      }
    } catch { known = null }
    if (!known || known.size === 0) return []
    return wanted.filter((n) => known.has(n))
  }

  /**
   * 只读边界**第二层**:agent 级闸门。
   *
   * 为什么不能只靠白名单:宿主契约写明 `tools.restrict()` 只作用于**全局注册**的工具
   * ("scoped registrations remain visible"),而 `subagent` 这类派生路径工具正是作用域内注册的 ——
   * 受控实测:只读子会话里 `pwsh`/`write` 是 `unknown tool`,而 `subagent` **能解析**。
   * 所以必须补一条**按调用**拦截、挂在子 agent 自己作用域上的闸门。
   *
   * 挂不上时**如实降级**,绝不谎称已加固。
   */
  function installReadonlyGuard(childId, readonly) {
    if (!readonly) return { ok: false, why: '' }
    try {
      const agentsSvc = rt.agentsSvc()
      const childAg = agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(childId) : undefined
      const childTools = childAg && childAg.ctx && typeof childAg.ctx.get === 'function' ? childAg.ctx.get('tools') : undefined
      if (childTools && typeof childTools.guard === 'function') {
        const dispose = childTools.guard((execution) => {
          const nm = String((execution && execution.name) || '')
          if (READONLY_GUARD_DENY.indexOf(nm) === -1) return undefined
          return `只读角色不允许调用 ${nm}:它是"派生路径"工具(能绕开只读边界),宿主侧的白名单挡不住它,`
            + '所以由这条 agent 级闸门拦下(dsh-dev-workflow P-15)。需要更大权限时,把需求发给调度者,由它派一个有权限的角色。'
        })
        if (typeof dispose === 'function') {
          rt.derivedGuards.set(String(childId), dispose)
          return { ok: true, why: '' }
        }
        return { ok: false, why: 'guard() 没有返回 disposer' }
      }
      return { ok: false, why: '从 agent 的 ctx 上拿不到 tools.guard' }
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) }
    }
  }

  /**
   * 只读边界**第一层**(Team 通道专用):在子会话**自己的作用域**上补一次 `restrict`,
   * 把写授权类全局工具收走 —— 旧通道由 `toolFilter` 一次做完,Team 通道没有 `toolFilter`,
   * 只有这一条路。
   *
   * 形状是**只 deny**:allow 名单里混着作用域内注册的名字(对 Team 成员而言 `send_message` /
   * `list_agents` 是它自己作用域里的),照抄下发给 `restrict` 会**整条抛错** ——
   * "整条抛错"等于**一点也没收**。
   */
  function installReadonlyRestriction(childId, readonly) {
    if (!readonly) return { ok: false, why: '', denied: [] }
    try {
      const agentsSvc = rt.agentsSvc()
      const childAg = agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(childId) : undefined
      const childTools = childAg && childAg.ctx && typeof childAg.ctx.get === 'function' ? childAg.ctx.get('tools') : undefined
      if (!childTools || typeof childTools.restrict !== 'function') {
        return { ok: false, why: '从 agent 的 ctx 上拿不到 tools.restrict', denied: [] }
      }
      const denied = filterKnownToolNames(READONLY_DENY.concat(READONLY_WRITE_GRANTS))
      if (denied.length === 0) {
        return { ok: false, why: '本进程看不到任何可 deny 的全局工具(restrict 对未知名字会抛错)', denied: [] }
      }
      const dispose = childTools.restrict({ deny: denied })
      if (typeof dispose !== 'function') return { ok: false, why: 'restrict() 没有返回 disposer', denied }
      rt.derivedGuards.set(`restrict:${String(childId)}`, dispose)
      return { ok: true, why: '', denied }
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e), denied: [] }
    }
  }

  // ── 需求确认门在"首次入场"处拦人 ──────────────────────────────────────────

  /**
   * 这个角色现在能不能入场。
   *
   * 四条**不拦**的情形(手册 §6.2):① 门没锁;② 角色不受约束(协调者/只读/@arch);
   * ③ 该角色**已经在本项目入场过**;④ 调用者是主会话(放行但**留痕**)。
   *
   * "已经入场过"必须与 `roleAgents` **分开记**(`slot.enteredRoles`)——
   * 绑定会因为失败重派 / `deactivate` 被清掉,而入场是**历史事实**。
   * 这件事此前只存在于会被裁到 200 行的台账里,于是门禁结论会随台账滚动而**翻转**。
   */
  function requirementEntryDecision(opts) {
    const { roleDef, profile, slot, root, callerIsRoot } = opts
    const mode = rt.reqMode()
    if (mode.mode === 'off') return { blocked: false, state: 'disabled', mode }
    const decision = rt.gate.evaluateRequirement(rt.store, profile, root, rt.gate.readActive(root), mode)
    if (!decision.locked) return { blocked: false, state: decision.state, mode, decision }
    if (!requirementGatedRole(roleDef, profile.coordinator)) {
      return { blocked: false, state: decision.state, mode, decision, exempt: true }
    }
    const entered = (slot.enteredRoles && slot.enteredRoles[roleDef.id]) || ''
    const bound = !!(slot.roleAgents && slot.roleAgents[roleDef.id])
    const inLedger = Array.isArray(slot.ledger)
      && slot.ledger.some((r) => String(r.from) === roleDef.id || String(r.to) === roleDef.id)
    if (entered !== '' || bound || inLedger) return { blocked: false, state: decision.state, mode, decision, enteredBefore: true }
    if (callerIsRoot) {
      // 主会话亲手派一个未确认的生产角色 = **放行 + 回执一行 + 台账一笔**
      return { blocked: false, state: decision.state, mode, decision, bypassByRoot: true }
    }
    return { blocked: true, state: decision.state, mode, decision, reason: 'requirement_pending' }
  }

  /** 被门拦下时的**四条出路**(照做得到的,不是泛泛建议)。 */
  function requirementNextActions(profile, role) {
    return [
      `① 主会话:ask_user_question 问过用户后 → workflow_state_save requirementApproval={by:"user", note:"…"}`,
      `② 用户(不经模型):${ACTIVE_REL} 里写一行 approval=skip(可接受 skip|off|none|bypass)`,
      '③ 配置:预设里 dsh-dev-workflow 那一行加 requirementApproval: "track"(只记账)或 "off"(都不做)',
      `④ 逐角色:档案里给 @${role} 写 awaitRequirement: false`,
    ]
  }

  // ── 派角色(relay_spawn 与 kickoff 共用) ──────────────────────────────────

  async function spawnRole(opts) {
    const a = opts.a || {}
    const exec = opts.exec
    const root = String(opts.root || '')
    const role = String(opts.role || '')
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const unknown = resolved.unknown

    const profileFallback = unknown
      ? `⚠️ 你请求的 profile=「${unknown}」**不存在**(本机可用:${resolved.ids.join('/')});本次按 profile=${profile.id} 执行。`
        + `自定义档要放在 \${DSH_HOME:-~/.dsh}/dsh-dev-workflow/profiles.json 里(别的机器上默认没有)。`
      : ''

    const roleDef = roleOf(profile, role)
    if (!roleDef) {
      const holders = Object.keys(resolved.table || {}).filter((id) => roleOf(resolved.table[id], role))
      return {
        status: 'role_not_in_profile', role,
        available: resolved.ids,
        profilesWithRole: holders,
        profileId: profile.id,
        note: profileFallback + `profile=${profile.id} 不含角色 @${role};其角色集是 ${profile.roles.map((r) => r.id).join('/')};`
          + (holders.length > 0
            ? `**含 @${role} 的档:${holders.join('/')}** —— 先 relay action=profile profile=${holders[0]} 切换后再派`
            : `当前**没有任何一档含 @${role}**(可用档:${resolved.ids.join('/')})—— 请换角色,或往 ~/.dsh/dsh-dev-workflow/profiles.json 里加一档`),
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    const callerAg = (exec && exec.agent) || rt.currentInitiator()
    const callerIsRoot = rt.isRuntimeRoot(callerAg)

    // ── 只读第三层:执行期硬校验 ──
    const callerRole = rt.roles.callerReadonly(rt.store, callerAg)
    if (callerRole.readonly) {
      return {
        status: 'readonly_denied', role, roleLabel: roleDef.label, profileId: profile.id,
        callerRole: callerRole.role,
        note: `只读角色 @${callerRole.role} 不允许派角色:relay_spawn 派出的新会话只读与否取决于**目标角色**,`
          + '不拦的话只读角色用 relay_spawn role=be 就能造一个持有 write 的 @be,而这条路径不受只读白名单约束。',
        nextActions: [
          '由**调度者(主会话)**派这个角色',
          '或把"要谁、为什么"写成一条消息发给调度者,由它决定',
        ],
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    const slot = rt.store.slotOf(root, profile.id)
    const readonly = a.readonly === undefined ? roleDef.readonly === true : a.readonly === true
    const force = a.force === true

    // ── 需求确认门 ──
    const reqEntry = requirementEntryDecision({ roleDef, profile, slot, root, callerIsRoot })
    if (reqEntry.blocked) {
      return {
        status: 'deferred', role, roleLabel: roleDef.label, profileId: profile.id,
        transport: rt.delivery.teamAvailable() ? 'team' : 'legacy',
        requirement: { state: reqEntry.state, mode: reqEntry.mode.mode },
        note: `@${role} 被需求确认门拦下(**不是失败**):${requirementStateText({
          state: reqEntry.state, mode: reqEntry.mode.mode, raw: reqEntry.mode.raw, rawKnown: reqEntry.mode.known,
          docPath: rt.gate.requirementFilePath(profile),
          approval: reqEntry.decision && reqEntry.decision.approval,
          digestWas: reqEntry.decision && reqEntry.decision.digestWas,
          digestNow: reqEntry.decision && reqEntry.decision.digestNow,
          gatedRoles: rt.gate.gatedRoles(profile),
        })}`,
        nextActions: requirementNextActions(profile, role),
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    // ── 已登记? ──
    const existing = slot.roleAgents ? slot.roleAgents[role] : null
    if (existing && existing.agentId && !force) {
      return {
        status: 'exists', role, roleLabel: roleDef.label, profileId: profile.id,
        transport: existing.channel === 'team' ? 'team' : 'legacy',
        agentId: String(existing.agentId), memberName: String(existing.memberName || ''),
        note: `@${role} 已在本项目登记(${existing.channel === 'team' ? 'Team 成员' : '子会话'});`
          + '要重派请传 force=true —— ⚠️ Team 名册不可变,force 也不会换人',
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    // ── 通道与成员名 ──
    const delivery = rt.delivery
    const teamCapable = delivery.teamAvailable()
    const teamLead = teamCapable
      ? (callerIsRoot ? callerAg : rt.agentOf(rt.schedulerIdOf(callerAg)))
      : null
    const roster = teamLead ? delivery.teamRoster(teamLead) : null
    const allocated = (teamCapable && teamLead && roster)
      ? delivery.allocateTeamName(role, root, slot, roster)
      : { name: '', reason: 'legacy' }
    const teamMemberName = allocated.name
    const teamMode = !!(teamCapable && teamLead && roster && teamMemberName !== '')

    if (teamCapable && teamLead && roster && teamMemberName === '') {
      return {
        status: 'team_name_unavailable', role, roleLabel: roleDef.label, profileId: profile.id,
        transport: 'team',
        note: `裸名 @${role} 被别的项目占住,连项目后缀别名也占满了 —— 本项目**派不出**这个角色(不静默换身份)。`,
        nextActions: [
          '先 relay action=status 看 Team 名册与「本项目角色名」行',
          '**新开一个会话**再做这个项目(新会话 = 新 Team,名字池是新的)',
          '不要把消息发给别的项目的同名角色',
        ],
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    if (teamMode) {
      const row = delivery.teamMemberRow(roster, teamMemberName)
      const raw = roster.get(teamMemberName)
      const recorded = slot.teamNames && String(slot.teamNames[role] || '') === teamMemberName
      if (row) {
        // 名册里已经有这个成员 —— 名册不可变,**不会换人**
        rt.roles.bind(root, role, {
          agentId: String(row.id || ''), memberName: teamMemberName, channel: 'team',
          label: roleDef.label, readonly, at: makeTS(), cwd: rt.cwdOf(callerAg),
        })
        rt.markActive(root, `relay_spawn:${role}`)
        rt.save()
        return {
          status: 'team_name_taken', role, roleLabel: roleDef.label, profileId: profile.id,
          transport: 'team', agentId: String(row.id || ''), memberName: teamMemberName,
          teamStatus: String(row.status || ''),
          note: `Team 成员名 @${teamMemberName} 已被本 Team 占用(名册不可变、名字永不复用)—— `
            + '不必重派:那个成员就是这个角色,直接 relay action=send 投递即可(不在线时 mailbox 会冷恢复)。'
            + '要换全新实例只能**新开会话**。',
          nextActions: [`relay action=send to=${role} msg=… 直接投递`, '或新开会话重新开工'],
          ...(unknown ? { unknownProfile: unknown } : {}),
        }
      }
      if (raw && String(raw.status) === 'failed' && recorded) {
        return {
          status: 'team_member_failed', role, roleLabel: roleDef.label, profileId: profile.id,
          transport: 'team', memberName: teamMemberName,
          note: `本项目记下的成员名 @${teamMemberName} 在名册里是 failed —— 这个名字已经被用过,派不出新实例。`,
          nextActions: ['新开一个会话重新开工', '或先 relay action=status 看名册里是否还有可用实例,直接投递'],
          ...(unknown ? { unknownProfile: unknown } : {}),
        }
      }
    }

    // ── 拼开场指令 / 人格 ──
    const persona = String(a.persona || roleDef.persona || '')
    const taskText = String(a.prompt || '')
    const rootHint = rt.rootHintFor(root, callerAg)
    const providers = rt.providerNames()
    const provider = String(a.provider || rt.defaultProvider(providers) || '')
    const model = String(a.model || roleDef.model || '')
    const effort = String(a.reasoningEffort || roleDef.reasoningEffort || '')
    const askedAgentOptions = [model ? `model=${model}` : '', effort ? `reasoningEffort=${effort}` : ''].filter(Boolean).join(' ')

    const signal = realSignal(opts.signal)

    if (teamMode) {
      // Team 的 spawn 入口**只透传 prompt** —— 人格/环境约束/通道说明全拼进首条消息
      if (!signal) {
        return {
          status: 'error', role, roleLabel: roleDef.label, profileId: profile.id, transport: 'team',
          note: profileFallback + '拿不到真 AbortSignal:Team 的 spawn 入口内部走 `AbortSignal.any([request.signal, …])`,'
            + '喂 undefined 会当场抛 TypeError,所以本次**拒绝派活**。',
          providers,
          ...(unknown ? { unknownProfile: unknown } : {}),
        }
      }
      const knownNames = slot.teamNames && typeof slot.teamNames === 'object'
        ? Object.keys(slot.teamNames).map((r) => `${r}=${slot.teamNames[r]}`)
        : []
      const nameNote = `【你的成员名】${teamMemberName}`
        + (teamMemberName !== role
          ? `(本项目在这个会话里排在第二个及以后,裸名 @${role} 已被别的项目占用,所以本项目的成员名带项目后缀;`
            + '你照常按**角色 id** 写 relay 的 to=,插件自己换算;只有原生 send_message 才需要写成员名)'
          : '')
        + (knownNames.length > 0 ? `\n本会话已登记的成员名:${knownNames.join('、')}(完整名册见 relay action=status)` : '')
      const promptText = [
        persona,
        rt.teamNotes,
        nameNote,
        rt.envNotes,
        readonly
          ? '【只读角色】你**不直接写盘**:产出文档请**贴全文发回调度者**代落盘(由它 write)。'
            + '插件已尽力在你这一层收走写工具并拦下派生路径(结果见派出回执),但"不写盘"首先是你**签下的契约**,不是可以试探的技术边界。'
          : '',
        taskText,
        rootHint.replace(/^\s+/, ''),
      ].filter((x) => String(x || '') !== '').join('\n\n')
      const desc = `${roleDef.label || role}·${profile.id}·${path.basename(root) || root}`
      let res
      try {
        res = await rt.teamSvc().spawnTeammate(teamLead, {
          name: teamMemberName,
          description: desc.length > 200 ? `${desc.slice(0, 197)}…` : desc,
          prompt: [{ type: 'text', text: promptText }],
          context: 'fresh',
          provider,
          signal,
        })
      } catch (e) {
        const code = String((e && e.code) || '')
        return {
          status: code === 'TEAM_MEMBER_NAME_TAKEN' ? 'team_name_taken' : 'error',
          role, roleLabel: roleDef.label, profileId: profile.id, transport: 'team', memberName: teamMemberName,
          note: `派出失败(Team 通道):${String((e && e.message) || e)}${code ? ` [${code}]` : ''}`,
          providers,
          nextActions: code === 'TEAM_MEMBER_NAME_TAKEN'
            ? [`Team 成员名一次性、永不复用。直接 relay action=send to=${role} 投递(不在线会冷恢复),或新开会话重新开工`]
            : ['先 relay action=status 看通道与名册现状,再决定重试', '部署里没有 Agent Teams 时会自动走旧通道'],
          ...(unknown ? { unknownProfile: unknown } : {}),
        }
      }
      const memberId = String((res && res.member && res.member.id) || (res && res.memberId) || '')
      const memberStatus = String((res && res.member && res.member.status) || '')
      const restriction = installReadonlyRestriction(memberId, readonly)
      const guard = installReadonlyGuard(memberId, readonly)
      rt.roles.bind(root, role, {
        agentId: memberId, memberName: teamMemberName, channel: 'team',
        label: roleDef.label, readonly, at: makeTS(), cwd: rt.cwdOf(callerAg),
      })
      slot.enteredRoles = slot.enteredRoles && typeof slot.enteredRoles === 'object' ? slot.enteredRoles : {}
      slot.enteredRoles[role] = makeTS()
      if (reqEntry.bypassByRoot) {
        rt.store.pushLedger(slot, {
          ts: makeTS(), from: rt.MAIN_SESSION_ROLE, to: role, status: '⚠️ 未确认即派活',
          note: '主会话在需求未确认时亲手派出生产角色(放行但留痕)', summary: String(a.prompt || ''),
        })
      }
      rt.markActive(root, `relay_spawn:${role}`)
      rt.afterSpawn(slot, profile, root, a)
      return {
        status: 'spawned', role, roleLabel: roleDef.label, profileId: profile.id,
        transport: 'team', memberName: teamMemberName, teamStatus: memberStatus,
        agentId: memberId,
        personaMode: 'prompt', envNotesMode: 'prompt', envNotesInjected: true,
        // Team 通道**不透传 agentOptions** —— 如实回报"没生效",不静默降级
        ...(askedAgentOptions ? { agentOptionsUnsupported: askedAgentOptions } : {}),
        ...(readonly ? {
          readonlyRestriction: restriction.ok,
          readonlyDenied: restriction.denied,
          ...(restriction.ok ? {} : { readonlyRestrictionWhy: restriction.why }),
          derivedGuard: guard.ok,
          ...(guard.ok ? {} : { derivedGuardWhy: guard.why }),
        } : {}),
        note: `已派出(Team 直连):成员 name=${teamMemberName}${memberStatus ? `,status=${memberStatus}` : ''}`
          + (readonly
            ? `\n▪ 只读收窄:${restriction.ok
              ? `✓ 已在它作用域上 restrict 收走写授权(${restriction.denied.join(', ')})—— Team 通道没有 toolFilter,这一层由插件补`
              : `⚠️ **没补上**(${restriction.why})—— 该角色的写工具**仍在**它工具面上,只靠闸门与约定`}`
              + `\n▪ 派生路径闸门:${guard.ok ? '✓ 已挂上(按调用拦截子会话派生的工具)' : `⚠️ 没挂上(${guard.why})—— 只读**只靠约定**`}`
            : '')
          + (askedAgentOptions ? `\n▪ ⚠️ 你要求的 ${askedAgentOptions} **在 Team 通道不生效**(不透传 agentOptions),该角色继承调度者档位` : ''),
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }

    // ── 旧通道:continuable 子会话 ──
    const sub = rt.subagentsSvc()
    if (!sub || typeof sub.startContinuable !== 'function') {
      return {
        status: 'unavailable', role, roleLabel: roleDef.label, profileId: profile.id, transport: 'legacy',
        note: profileFallback + 'subagents 服务不可用(既没有 Agent Teams,也派不出子会话)'
          + `\n▪ 现场:${rt.providerDiagnostics ? rt.providerDiagnostics() : '无'}`,
        providers,
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }
    if (provider === '') {
      return {
        status: 'unavailable', role, roleLabel: roleDef.label, profileId: profile.id, transport: 'legacy',
        note: profileFallback + '取不到可用的 subagent provider'
          + `\n▪ 现场:${rt.providerDiagnostics ? rt.providerDiagnostics() : '无'}`
          + '\n▪ 若确认部署里其实有 provider,先用 relay action=providers 看插件读到了什么;'
          + '急救可以直接把名字写死:`relay_spawn role=… provider=<名字>`(或 kickoff 时带 provider=)。',
        providers,
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }
    const request = {
      parent: rt.parentOf(callerAg) || callerAg,
      prompt: [{ type: 'text', text: taskText + rootHint }],
    }
    if (persona) request.persona = rt.envNotes === '' ? persona : `${persona}\n\n${rt.envNotes}`
    if (readonly) {
      // allow 白名单 + **显式 deny 派生路径工具**;只 deny 本进程确实可见的名字
      const deny = filterKnownToolNames(READONLY_DENY)
      request.toolFilter = deny.length > 0 ? { allow: READONLY_ALLOW, deny } : { allow: READONLY_ALLOW }
    }
    if (model || effort) {
      request.agentOptions = {}
      if (model) request.agentOptions.model = model
      if (effort) request.agentOptions.reasoningEffort = effort
    }
    let res
    try {
      res = await sub.startContinuable({ provider, label: role, request, signal: signal || rt.delivery.lifetimeSignal })
    } catch (e) {
      return {
        status: 'error', role, roleLabel: roleDef.label, profileId: profile.id, transport: 'legacy',
        note: `派出失败:${String((e && e.message) || e)}${(e && e.code) ? ` [${e.code}]` : ''}`,
        providers,
        ...(unknown ? { unknownProfile: unknown } : {}),
      }
    }
    const childId = String((res && res.childId) || '')
    rt.roles.bind(root, role, {
      agentId: childId, channel: 'legacy', label: roleDef.label, readonly,
      at: makeTS(), cwd: rt.cwdOf(callerAg), parentSession: String((res && res.parentSession) || ''),
    })
    slot.enteredRoles = slot.enteredRoles && typeof slot.enteredRoles === 'object' ? slot.enteredRoles : {}
    slot.enteredRoles[role] = makeTS()
    const guard = installReadonlyGuard(childId, readonly)
    if (reqEntry.bypassByRoot) {
      rt.store.pushLedger(slot, {
        ts: makeTS(), from: rt.MAIN_SESSION_ROLE, to: role, status: '⚠️ 未确认即派活',
        note: '主会话在需求未确认时亲手派出生产角色(放行但留痕)', summary: String(a.prompt || ''),
      })
    }
    rt.markActive(root, `relay_spawn:${role}`)
    rt.afterSpawn(slot, profile, root, a)
    return {
      status: 'spawned', role, roleLabel: roleDef.label, profileId: profile.id,
      transport: 'legacy',
      provider, agentId: childId, messageId: String((res && res.messageId) || ''),
      personaMode: 'persona', envNotesMode: 'persona', envNotesInjected: true,
      ...(readonly ? {
        readonlyAllow: READONLY_ALLOW,
        derivedGuard: guard.ok,
        ...(guard.ok ? {} : { derivedGuardWhy: guard.why }),
      } : {}),
      note: `已派出(旧通道:continuable 子会话 + 调度者代投)`
        + (readonly
          ? `\n▪ 只读白名单：已下发 allow(${READONLY_ALLOW.length} 项)`
            + `\n▪ 派生路径闸门:${guard.ok ? '✓ 已挂上' : `⚠️ 没挂上(${guard.why})—— 只读**只靠约定**`}`
          : ''),
      ...(unknown ? { unknownProfile: unknown } : {}),
    }
  }

  // ── 工具定义 ──────────────────────────────────────────────────────────────

  const tool = {
    name: 'relay_spawn',
    description: '派一个角色会话(dsh-dev-workflow)。装了 Agent Teams 时该角色成为本 Team 的'
      + '**具名成员**(人格随开场指令注入,互呼经 mailbox 直达),否则派出 continuable 子会话(人格 per-child 注入)。'
      + '**第一条成功的 relay_spawn 就会把项目激活**(记在插件私有状态里,不需要用户建任何文件)。'
      + '只读角色不允许调用本工具(它派出的新会话只读与否取决于目标角色)。',
    parameters: {
      type: 'object',
      properties: {
        role: { type: 'string', description: '要派出的角色 id(必填);必须匹配 ^[a-z0-9]+(?:-[a-z0-9]+)*$,不匹配就回落旧通道' },
        prompt: { type: 'string', description: '初始指令(Team 通道下随开场指令下发)' },
        provider: { type: 'string', description: 'subagent provider;默认挑名字含 spawn 的' },
        readonly: { type: 'boolean', description: '只读工具集;默认取档案里该角色的设定' },
        force: { type: 'boolean', description: '已登记时强制重派。⚠️ Team 通道下名册不可变:对已存在的成员 force 只回 team_name_taken,不会派出新会话' },
        root: { type: 'string', description: '项目根;不传时按 agent cwd → shell cwd → 进程 cwd 解析' },
        profile: { type: 'string', description: '本次使用哪个档案(不改变项目记忆)' },
        persona: { type: 'string', description: '覆盖档案里的角色人格文本' },
        model: { type: 'string', description: '覆盖模型 id。⚠️ Team 通道下不生效' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: '覆盖 reasoning effort。⚠️ Team 通道下不生效' },
      },
      required: ['role'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        const v = value || {}
        const lines = [`relay_spawn ${v.status || 'ok'}${v.role ? ` @${v.role}` : ''}`]
        if (v.version) lines.push(`插件:${NAME} v${v.version}(本进程已加载)`)
        /**
         * 档案回落必须**当场说出来**。`unknownProfile` 是结构化字段,而"一行 ⚠️"是给人看的 ——
         * 只留字段的话,调用方写 `profile=platform6` 而本机没有那份 `profiles.json` 时,
         * 六个角色会被按 standard **派出去**,回执里只有 `profile=standard`,
         * 调用方以为自己拿到的是六角色档。
         * 放在 render 层是刻意的:它对**每一条**分支(成功/被拦/失败)一视同仁。
         */
        if (v.unknownProfile) {
          lines.push(`⚠️ 你请求的 profile「${v.unknownProfile}」**不存在**(本机可用:${(v.available || []).join('/') || '见 relay action=profile'})`
            + `→ 本次按 profile=${v.profileId || 'standard'} 执行 —— **别按你以为的角色集往下走**`)
        }
        if (v.transport) {
          lines.push(v.transport === 'team'
            ? `通道:Agent Team 直连(成员 name=${v.memberName || v.role}${v.teamStatus ? `,status=${v.teamStatus}` : ''})`
            : '通道:旧通道(continuable 子会话 + 调度者代投;本部署没有 Agent Teams)')
        }
        if (v.profileId) lines.push(`profile=${v.profileId}${v.roleLabel ? ` | 角色=${v.roleLabel}` : ''}`)
        if (v.agentId) lines.push(`agentId=${v.agentId}${v.memberName ? ` | memberName=${v.memberName}` : ''}`)
        if (v.personaMode) lines.push(`人格注入=${v.personaMode}${v.envNotesMode ? ` | 环境约束=${v.envNotesMode}` : ''}`)
        if (v.note) lines.push(String(v.note))
        if (v.agentOptionsUnsupported) {
          lines.push(`⚠️ 档位**未生效**:${v.agentOptionsUnsupported} —— Team 通道不透传 agentOptions,该角色继承调度者档位`)
        }
        if (v.readonlyRestriction === true) {
          lines.push(`只读收窄:✓ 已在它作用域上 restrict 收走写授权(${v.readonlyDenied || '(无)'})—— Team 通道没有 toolFilter,这一层由插件补`)
        } else if (v.readonlyRestriction === false) {
          lines.push(`只读收窄:⚠️ **没补上**(${v.readonlyRestrictionWhy || '原因未知'})—— 该角色的写工具**仍在**它工具面上,只靠闸门与约定`)
        }
        if (v.derivedGuard === true) lines.push('派生路径闸门:✓ 已挂上(按调用拦截子会话派生的工具)')
        else if (v.derivedGuard === false) lines.push(`派生路径闸门:⚠️ 没挂上(${v.derivedGuardWhy || '原因未知'})—— 只读**只靠约定**`)
        if (Array.isArray(v.providers)) lines.push(`可用 provider: ${v.providers.length === 0 ? '(无)' : v.providers.join(', ')}`)
        if (Array.isArray(v.available)) lines.push(`可用档案: ${v.available.join('/')}`)
        if (Array.isArray(v.profilesWithRole) && v.profilesWithRole.length > 0) lines.push(`含该角色的档: ${v.profilesWithRole.join('/')}`)
        if (Array.isArray(v.nextActions)) for (const n of v.nextActions) lines.push(`→ ${n}`)
        // 必须返回 ContentBlock 数组(见 relay-tool.js 同处的说明)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(a, exec) {
      const root = rt.resolveRoot(a, exec)
      return spawnRole({ a: a || {}, exec, root, role: String((a && a.role) || ''), signal: exec && exec.signal })
    },
  }

  return { tool, spawnRole, filterKnownToolNames, installReadonlyGuard, installReadonlyRestriction, requirementEntryDecision }
}
