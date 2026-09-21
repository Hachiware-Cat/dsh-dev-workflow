/**
 * dsh-dev-workflow — **投递层**(Team 直连 / 旧通道双形态)。
 *
 * 这是 v0.0.2 的核心变更。手册 §6.3 与 §4.2 的硬口径:
 *
 *   · **Team 通道**(部署里有 `agentTeams` 服务):角色是 Team 的**具名成员**,
 *     `relay action=send` 经 mailbox 直投,**发件人就是发起角色本人** ——
 *     服务层明确拒绝"把兄弟消息伪装成 Lead",所以插件**不许**再代投,身份必须是真的。
 *   · **旧通道**(没有 Agent Teams,或角色名不合法,或调用者本人不是成员):
 *     continuable 子会话 + 调度者代投,行为与 v0.0.1 逐字相同。
 *
 * 两条**实测硬事实**(改了会立刻坏功能,见 feature.js 头部):
 *   ① `subagents.sendMessage` 必须拿到**真 AbortSignal** —— 手搓的假 signal 会让
 *      非驻留子会话的冷恢复投递**静默失败**(`NOT_RESUMABLE`)。
 *   ② Team 成员名**一次性、永不复用**:`spawnTeammate` 对已存在的名字只回
 *      `TEAM_MEMBER_NAME_TAKEN`,插件如实回报,**不假装重派过**。
 *
 * 地址表的权威性:Team 名册 > 插件绑定。名册能读到时,插件顺手把绑定修回来。
 */

import { createHash } from 'node:crypto'

/** Team 成员名的合法形状(不匹配就回落旧通道)。 */
export const TEAM_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 保留成员名:服务端把 `lead` 直接映射到根会话,自定义档案里真有角色叫 lead 时必须走别名。 */
export const RESERVED_MEMBER_NAMES = ['lead']

/**
 * 归一化项目根,仅用于**派生成员名后缀**。
 * 只做"同一台机器上同一个目录的不同写法应当得到同一个 tag"这件事:
 * 反斜杠转正斜杠、去尾部斜杠、盘符统一小写。**不整体小写** ——
 * 大小写敏感的文件系统上,两个只差大小写的目录是两个项目,不该被折成同一个 tag。
 */
export function normalizeRootKey(root) {
  let s = String(root === undefined || root === null ? '' : root).trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (/^[A-Za-z]:\//.test(s)) s = s[0].toLowerCase() + s.slice(1)
  return s
}

/** 项目根 → 8 位短标签(多项目并行时给成员名加后缀用)。 */
export function rootTagFor(root) {
  const key = normalizeRootKey(root)
  if (key === '') return 'x0'
  try { return createHash('sha256').update(key).digest('hex').slice(0, 8) } catch { return 'x0' }
}

/**
 * 分配本项目、本角色的 **Team 成员名**。
 *
 * 分配是**稳定**的:一旦写进项目槽就不再变(否则同一个角色的地址会漂移)。
 * 优先裸角色名(单项目会话里又好看又好读),被占才加项目后缀,连别名都占满返回 `''`
 * —— 调用方必须**如实拒绝**,不静默换身份。
 *
 * @param {string} role - 角色 id。
 * @param {string} root - 项目根。
 * @param {object} slot - 项目槽(读/写 `teamNames`)。
 * @param {Map<string,object>|null} roster - Team 名册;`null` = 读不到,按"空"处理。
 * @returns {{name:string, reason:string}} `name === ''` 表示无可用名字。
 */
export function allocateTeamName(role, root, slot, roster) {
  const recorded = slot && slot.teamNames ? String(slot.teamNames[role] || '') : ''
  if (recorded !== '') return { name: recorded, reason: 'recorded' }
  const bare = String(role)
  const reserved = RESERVED_MEMBER_NAMES.indexOf(bare) !== -1 || bare.length > 64 || !TEAM_NAME_RE.test(bare)
  const taken = (n) => !!(roster && roster.has(n))
  if (!reserved && !taken(bare)) return { name: bare, reason: 'bare' }
  const tag = rootTagFor(root)
  for (let i = 0; i < 6; i += 1) {
    const candidate = i === 0 ? `${bare}-${tag}` : `${bare}-${tag}-${i + 1}`
    if (!taken(candidate)) return { name: candidate, reason: 'aliased' }
  }
  return { name: '', reason: 'exhausted' }
}

/**
 * 建投递层。
 *
 * @param {object} deps
 * @param {object} deps.ctx - Cordis ctx(只用来 `get` 两个可选服务 + 挂生命周期)。
 * @param {string} deps.name - 插件名(日志前缀)。
 */
export function createDelivery(deps) {
  const ctx = deps.ctx

  /** `agentTeams` 服务(可选)。拿不到返回 null —— 调用方一律按"没有 Team"处理。 */
  function teamSvc() {
    try {
      const t = ctx.get('agentTeams')
      return t || null
    } catch { return null }
  }

  /** Team 通道的最小能力判据:`spawnTeammate` 与直投/名册/身份四件都在,才算这个部署能用它当角色通道。 */
  function teamAvailable() {
    const t = teamSvc()
    return !!(t
      && typeof t.spawnTeammate === 'function'
      && typeof t.sendMessage === 'function'
      && typeof t.listMembers === 'function'
      && typeof t.tryMembership === 'function')
  }

  /** 调用者在 Team 里的身份;不是成员返回 null(那时它本来就没有直投通道)。 */
  function teamMembership(caller) {
    const t = teamSvc()
    if (!t || !caller || typeof t.tryMembership !== 'function') return null
    try { return t.tryMembership(caller) || null } catch { return null }
  }

  /** 名册:`成员名 → 名册行`。调用者不是成员(或读不到)返回 null。 */
  function teamRoster(caller) {
    const t = teamSvc()
    if (!t || !caller || typeof t.listMembers !== 'function') return null
    try {
      const rows = t.listMembers(caller)
      if (!Array.isArray(rows)) return null
      const map = new Map()
      for (const row of rows) if (row && row.name) map.set(String(row.name), row)
      return map
    } catch { return null }
  }

  /**
   * 名册里某个成员名对应的**可投递**行。
   *
   * `failed` 与 `provisioning` 都**不算**:Team 的 `resolveActiveMember` 只认
   * 相位 `active`,`provisioning` 会被它抛 `TEAM_MEMBER_NOT_FOUND`。
   * `kickoff` 是逐个 await 派角色的,先派完的 @pm 完全可能在这里撞上正在 provisioning
   * 的 @arch —— 那时说"名册里没有这个成员"会把人绕进死循环。
   * `inactive` **算**(它的相位就是 active,只是当前没有活 agent,mailbox 会冷恢复)。
   */
  function teamMemberRow(roster, name) {
    if (!roster) return null
    const row = roster.get(String(name))
    if (!row) return null
    const st = String(row.status || '')
    return (st === 'failed' || st === 'provisioning') ? null : row
  }

  /** 这个成员名当前为什么不可投 —— 把原因**说准**,而不是一律"名册里没有"。 */
  function teamMemberBlockedReason(roster, name) {
    if (!roster) return '读不到 Team 名册'
    const row = roster.get(String(name))
    if (!row) return `名册里没有成员 ${name}`
    const st = String(row.status || '')
    if (st === 'failed') return `成员 ${name} 的 provisioning 失败(名册里那条是 failed)`
    if (st === 'provisioning') return `成员 ${name} 还在 provisioning(Team 只对 active 成员投递)`
    return `成员 ${name} 当前不可投(status=${st})`
  }

  /**
   * **生命周期绑定的真 AbortSignal**。
   *
   * 为什么不能每次现搓一个:`subagents.sendMessage` 内部走
   * `query.observeSession(childId, { signal })`,喂一个手搓的假 signal 会让
   * **非驻留子会话的冷恢复投递**静默失败(NOT_RESUMABLE)。
   * 也不能用永不 abort 的裸 controller —— 插件卸载后那次挂起的投递要能收尾。
   */
  function makeDisposableSignal() {
    const ctrl = new AbortController()
    if (ctx && typeof ctx.effect === 'function') {
      ctx.effect(() => () => { try { ctrl.abort() } catch { /* 已经 abort 过 */ } }, `${deps.name}: abort in-flight deliveries`)
    }
    return ctrl.signal
  }

  const lifetimeSignal = makeDisposableSignal()

  /** `subagents` 服务(旧通道)。 */
  function subagentsSvc() {
    try {
      const s = ctx.get('subagents')
      return s || null
    } catch { return null }
  }

  /**
   * Team 直投。**发件人必须是发起角色本人** —— 服务层会拒 Lead 伪装。
   *
   * @returns {Promise<{ok:boolean, via:string, targetId:string, messageId?:string, mailboxStatus?:string, reason?:string, code?:string}>}
   */
  async function sendTeam(plan) {
    const t = teamSvc()
    if (!t || typeof t.sendMessage !== 'function') {
      return { ok: false, reason: 'agentTeams 服务不可用(投递计划是在它可用时做的)', via: 'team-mailbox', targetId: plan.targetId }
    }
    try {
      const res = await t.sendMessage(plan.sender, { target: plan.targetName, text: plan.text })
      return {
        ok: true,
        messageId: String((res && res.messageId) || ''),
        // `queued` = 目标当时离线、消息已安全落盘(冷恢复由 mailbox 负责)——
        // **不是**"已送达",回执必须分开说。
        mailboxStatus: String((res && res.status) || ''),
        via: 'team-mailbox',
        senderId: String((plan.sender && plan.sender.id) || ''),
        targetId: plan.targetId,
      }
    } catch (e) {
      return {
        ok: false,
        reason: String((e && e.message) || e),
        code: String((e && e.code) || ''),
        via: 'team-mailbox',
        targetId: plan.targetId,
      }
    }
  }

  /**
   * 旧通道投递:continuable 子会话边。
   * `signal` 必须是**本插件生命周期里的那个真 signal**(见 makeDisposableSignal)。
   */
  async function sendLegacy(plan) {
    const sub = subagentsSvc()
    if (!sub || typeof sub.sendMessage !== 'function') {
      return { ok: false, reason: 'subagents 服务不可用', via: plan.via || 'scheduler', targetId: plan.targetId }
    }
    try {
      const id = await sub.sendMessage(plan.sender, plan.targetId, [{ type: 'text', text: plan.text }], { signal: plan.signal || lifetimeSignal })
      return { ok: true, messageId: String(id || ''), via: plan.via || 'scheduler', targetId: plan.targetId }
    } catch (e) {
      return {
        ok: false,
        reason: String((e && e.message) || e),
        code: String((e && e.code) || ''),
        via: plan.via || 'scheduler',
        targetId: plan.targetId,
      }
    }
  }

  /** 按计划形状分发到对应通道。 */
  async function deliver(plan) {
    if (!plan) return { ok: false, reason: '投递计划为空', via: 'none', targetId: '' }
    return plan.channel === 'team' ? sendTeam(plan) : sendLegacy(plan)
  }

  /**
   * 规划一次投递 —— **同步**函数(RelayCoordinator 的 writeBack 在同步上下文里被调用)。
   * 它只决定"走哪条通道、发给谁",真正发送在 `deliver` 里 await。
   */
  function planDelivery(opts) {
    const o = opts || {}
    if (o.noDeliver === true) return { deliver: false, channel: 'none', via: 'none', note: '只做编排判定、不实际投递' }
    const sender = o.sender
    const channel = o.channel === 'team' ? 'team' : 'legacy'
    return {
      deliver: true,
      channel,
      via: channel === 'team' ? 'team-mailbox' : String(o.via || 'scheduler'),
      sender,
      senderId: String((sender && sender.id) || ''),
      targetId: String(o.targetId || ''),
      targetName: String(o.targetName || ''),
      role: String(o.role || ''),
      text: String(o.text || ''),
      signal: o.signal || lifetimeSignal,
    }
  }

  /**
   * 通道自检:当前**这个调用者**能走哪条通道。
   * 三条回落条件(手册 §6.3):`agentTeams` 不可用 / 角色名不合法 / 调用者本人不是成员。
   */
  function channelFor(caller, role) {
    if (!teamAvailable()) return { channel: 'legacy', why: 'no-agent-teams' }
    const membership = teamMembership(caller)
    if (!membership) return { channel: 'legacy', why: 'caller-not-member' }
    if (role !== undefined && role !== null && role !== '' && !TEAM_NAME_RE.test(String(role))) {
      return { channel: 'legacy', why: 'role-name-invalid' }
    }
    return { channel: 'team', membership }
  }

  return {
    teamSvc,
    teamAvailable,
    teamMembership,
    teamRoster,
    teamMemberRow,
    teamMemberBlockedReason,
    allocateTeamName,
    makeDisposableSignal,
    subagentsSvc,
    sendTeam,
    sendLegacy,
    deliver,
    planDelivery,
    channelFor,
    lifetimeSignal,
  }
}
