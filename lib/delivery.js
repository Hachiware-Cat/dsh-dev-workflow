/**
 * dsh-dev-workflow — **投递层**(DSH 0.2.2:同一棵 subagent 树)。
 *
 * 0.2.2 里角色不再是「Team 具名成员 + mailbox」,而是 `subagents.startActivation`
 * 派出的**同一棵 subagent 树**里的 continuable 会话。投递因此只有一条协议:
 *
 *   `subagents.sendMessage(sender, targetId, ContentBlock[], { signal })`
 *
 * 它的语义正好覆盖三种日常:
 *   · 主会话 → 角色(根发给子);
 *   · 角色 → 兄弟角色(同一棵树里,发件人就是角色本人);
 *   · 角色 → 主会话(根,`to=lead/main`);
 * 目标不在线时宿主会冷恢复;发送方不是树成员/目标不在树里则抛 `UNAUTHORIZED`,
 * 此时 relay 层再回落「调度者(root)代投」—— 只有这一种降级。
 *
 * 旧 Team mailbox 的 `spawnTeammate/sendMessage/listMembers/tryMembership` 在 0.2.2
 * 已不存在;本模块不再探测它们,也不再把「没有 Team」当成通道不可用。
 */

import { createHash } from 'node:crypto'

/** 子会话名:1–32 个小写字母/数字/连字符,字母开头,不能是 `lead`(宿主 names.ts)。 */
export const SUBAGENT_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/

/** 保留名:宿主把 `lead` 固定给根会话。 */
export const RESERVED_MEMBER_NAMES = ['lead']

/**
 * 归一化项目根,仅用于**派生名字后缀**。
 * 只做"同一台机器上同一个目录的不同写法应当得到同一个 tag":
 * 反斜杠转正斜杠、去尾部斜杠、盘符统一小写。**不整体小写**。
 */
export function normalizeRootKey(root) {
  let s = String(root === undefined || root === null ? '' : root).trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (/^[A-Za-z]:\//.test(s)) s = s[0].toLowerCase() + s.slice(1)
  return s
}

/** 项目根 → 8 位短标签(多项目并行时给子会话名加后缀用)。 */
export function rootTagFor(root) {
  const key = normalizeRootKey(root)
  if (key === '') return 'x0'
  try { return createHash('sha256').update(key).digest('hex').slice(0, 8) } catch { return 'x0' }
}

/**
 * 分配本项目的子会话名(稳定:写进槽后不再变)。
 * 名字被占由 `spawnActivation` 的 `DUPLICATE_AGENT_NAME` 重试兜底。
 *
 * @returns {{name:string, reason:string}}
 */
export function allocateSubagentName(role, root, slot) {
  const table = slot && (Object.keys(slot.subagentNames || {}).length > 0
    ? slot.subagentNames
    : (slot.teamNames || slot.subagentNames))
  const recorded = table ? String(table[role] || '') : ''
  if (recorded !== '' && SUBAGENT_NAME_RE.test(recorded) && RESERVED_MEMBER_NAMES.indexOf(recorded) === -1) {
    return { name: recorded, reason: 'recorded' }
  }
  const bare = String(role || '')
  if (SUBAGENT_NAME_RE.test(bare) && RESERVED_MEMBER_NAMES.indexOf(bare) === -1) {
    return { name: bare, reason: 'bare' }
  }
  const tag = rootTagFor(root)
  const base = `${bare}-${tag}`.slice(0, 32).replace(/-+$/, '')
  return { name: SUBAGENT_NAME_RE.test(base) ? base : `role-${tag}`, reason: 'aliased' }
}

/**
 * 建投递层。
 *
 * @param {object} deps - `{ ctx, name }`。
 */
export function createDelivery(deps) {
  const ctx = deps.ctx

  function subagentsSvc() {
    try { return ctx.get('subagents') || null } catch { return null }
  }

  function subagentsAvailable() {
    const s = subagentsSvc()
    return !!(s && typeof s.startActivation === 'function' && typeof s.sendMessage === 'function')
  }

  function directAvailable() {
    const s = subagentsSvc()
    return !!(s && typeof s.sendMessage === 'function')
  }

  /**
   * 生命周期绑定的真 AbortSignal。
   *
   * `subagents.sendMessage` 的 `options.signal` 是「inbox 接受前」的取消;不能喂手搓的
   * 假 signal,也不能用永不 abort 的裸 controller —— 插件卸载后那次挂起的投递要能收尾。
   */
  function makeDisposableSignal() {
    const ctrl = new AbortController()
    if (ctx && typeof ctx.effect === 'function') {
      ctx.effect(() => () => { try { ctrl.abort() } catch { /* 已经 abort 过 */ } }, `${deps.name}: abort in-flight deliveries`)
    }
    return ctrl.signal
  }

  const lifetimeSignal = makeDisposableSignal()

  /**
   * 当前调用者能走哪条投递通道。
   * @returns {{channel:'direct'|'none', why:string}}
   */
  function channelFor() {
    if (!subagentsAvailable()) return { channel: 'none', why: 'no-subagents', detail: '本部署没有 subagents.sendMessage' }
    return { channel: 'direct', why: 'subagent-tree', detail: '同一棵 subagent 树内直投;失败回落调度者代投' }
  }

  /** 直投计划:发件人就是调用者本人(角色/主会话)。 */
  function planDirect(opts) {
    const o = opts || {}
    return {
      channel: 'direct',
      sender: o.sender,
      targetId: String(o.targetId || ''),
      role: String(o.role || ''),
      text: String(o.text || ''),
      via: String(o.via || 'subagent-direct'),
      signal: o.signal || lifetimeSignal,
    }
  }

  /** 代投计划:发件人是调度者(root),用于直投失败后的邻接兜底。 */
  function planProxy(opts) {
    const o = opts || {}
    return {
      channel: 'proxy',
      sender: o.sender,
      targetId: String(o.targetId || ''),
      role: String(o.role || ''),
      text: String(o.text || ''),
      via: String(o.via || 'scheduler-proxy'),
      signal: o.signal || lifetimeSignal,
    }
  }

  async function deliver(plan) {
    if (!plan) return { ok: false, reason: '投递计划为空', via: 'none', targetId: '' }
    const sub = subagentsSvc()
    if (!sub || typeof sub.sendMessage !== 'function') {
      return { ok: false, reason: 'subagents 服务不可用', via: plan.via || 'subagent-direct', targetId: plan.targetId }
    }
    if (!plan.sender) return { ok: false, reason: '没有可用的投递身份', via: plan.via || '?', targetId: plan.targetId }
    try {
      const id = await sub.sendMessage(plan.sender, plan.targetId, [{ type: 'text', text: String(plan.text || '') }], {
        signal: plan.signal || lifetimeSignal,
      })
      return {
        ok: true,
        messageId: String(id || ''),
        via: plan.via || 'subagent-direct',
        targetId: plan.targetId,
        senderId: String((plan.sender && plan.sender.id) || ''),
      }
    } catch (e) {
      return {
        ok: false,
        reason: String((e && e.message) || e),
        code: String((e && e.code) || ''),
        via: plan.via || 'subagent-direct',
        targetId: plan.targetId,
      }
    }
  }

  return {
    subagentsSvc,
    subagentsAvailable,
    directAvailable,
    makeDisposableSignal,
    lifetimeSignal,
    channelFor,
    planDirect,
    planProxy,
    deliver,
  }
}
