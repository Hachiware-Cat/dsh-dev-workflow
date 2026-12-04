/**
 * dsh-dev-workflow — **`relay` 工具**:互呼编排(15 个 action + help,共 16 个)。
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
  MAIN_TARGETS,
  ACTIVE_REL,
  DEDUPE_MS,
  FALLBACK_FULL_CHARS,
  ARBITRATION_MAX,
  ARBITRATION_MSG_MAX,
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
  requirementGatedRole,
  roleOf,
  boolTrue,
  findWaitCycles,
  canonicalRoot,
  clipCodePoints,
  versionWarnLines,
  normalizeKickoffRoles,
  ROOT_PROP,
  RelayCoordinator,
} from './utils.js'
// 0.3.2:需求轮次(纯函数;ledger 只读/合并在 store.js)
import {
  approvalCoversCycle,
  bindingCycleId,
  cycleChangedText,
  cycleLabel,
  cycleOf,
  ensureRequirementCycle,
} from './requirement-cycle.js'
import { activeWriteLease, effectiveWriteIsolation } from './write-guard.js'
// WP-24/25:自动流程引擎(纯逻辑在 engine.js;本文件只做控制面 + 事件驱动入口)
import {
  ENGINE_ACTIVE_STATES,
  ENGINE_CONTROLS,
  ENGINE_LIMITS,
  autoFlowGate,
  autoFlowSnapshot,
  engineAutoFlowOptIn,
  engineOptIn,
  engineSnapshot,
  finishAutoFlow,
  haltAutoFlow,
  markAutoFlowTick,
  normalizeAutoFlow,
  normalizeEngine,
  resumeAutoFlow,
  startAutoFlow,
  stepEngine,
  stopAutoFlow,
} from './engine.js'

/** 仲裁取出时每条正文的展示上限(手册 §6.6);超出标"全文共 N 字"。 */
const ARBITRATION_SHOW_MAX = 4000

// ── D-10 显式 ack ───────────────────────────────────────────────────────────
/** 单槽最多保留的待确认记录数(与 `store.normalizeSlot` 同一口径,超出按 sentAt 最旧淘汰)。 */
const PENDING_ACKS_MAX = 200
/** `pendingAcks.summary` 只存摘要(与台账同口径,正文不进 state.json)。 */
const PENDING_ACK_SUMMARY_MAX = 160
/** 状态机四态:`sent`(已投递待确认)→ `acked`(已确认)→ `done`(已处理);失败单列。 */
const ACK_STATES = ['sent', 'acked', 'done', 'delivery_failed']
const ACK_REQUESTS = ['ack', 'done']
const ACK_STATE_LABELS = { sent: '未确认', acked: '已确认', done: '已处理', delivery_failed: '投递失败' }
/** 状态面板最多列出的 ack 行数(其余只计数)。 */
const ACK_ROWS_MAX = 10
/**
 * D-15:ack 超时提醒阈值(**默认 30 分钟**;档案 `relay.ackTtlMs` 可覆盖)。
 * 只用于**提示**"这条消息超过阈值还没确认"—— 不改状态、不重发、不写台账。
 */
const ACK_TTL_MS = 30 * 60 * 1000

/** 追加给**目标**的确认指引(不改正文主体,只在末尾多一行)。 */
function ackGuideLine(msgId) {
  return `【确认】收到后请调用 relay action=ack msgId=${msgId}(读完/处理完可 action=ack state=done)`
}

/**
 * B-18:投递种类。`forward` 才是正文投递;`notice`(熔断/拆环/并线通知)与
 * `escalate`(升级给协调者/主会话)都**不是**本次互呼的送达结果。
 */
const DELIVERY_KINDS = ['forward', 'notice', 'escalate']
function normalizeDeliveryKind(kind) {
  const k = String(kind || '')
  return DELIVERY_KINDS.indexOf(k) !== -1 ? k : 'forward'
}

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
    const slot = rt.store && rt.store.state && rt.store.state.projects ? rt.store.state.projects[key] : null
    const snap = slot && slot.coord && typeof slot.coord === 'object' ? slot.coord : null
    let snapJson = ''
    try { snapJson = snap ? JSON.stringify(snap) : '' } catch { snapJson = '' }
    let c = coords.get(key)
    if (!c) {
      c = new RelayCoordinator(profile.relay.limit, profile.relay.windowMs)
      // 水合:等待图跨重启保留,否则重启后所有等待关系凭空消失
      if (snap) c.hydrate(snap)
      c.lastSyncedJson = snapJson
      coords.set(key, c)
    } else if (snapJson !== c.lastSyncedJson) {
      /**
       * A-02:跨进程三向合并可能把别的实例新增的等待边写回 `slot.coord`,而活协调器
       * 只在创建时 hydrate 过。若继续用旧快照 `syncSlot`,下一次保存就会把合并结果覆盖掉。
       * 这里以"上次成功 sync 的 JSON 快照"为基线:槽变了才回灌;**本进程刚改、尚未 sync
       * 的内存改动不会被覆盖**(那种情况下槽还停在旧快照,与本基线相等)。
       */
      if (typeof c.hydrate === 'function') c.hydrate(snap || {})
      c.lastSyncedJson = snapJson
    }
    // M-10:熔断阈值只认档案 `profile.relay.limit`(默认常量 8、review 12)。显式 0 必须生效。
    const relayCfg = (profile && profile.relay) || {}
    if (relayCfg.limit !== undefined && relayCfg.limit !== null && relayCfg.limit !== '') {
      const lim = Number(relayCfg.limit)
      if (Number.isFinite(lim)) c.limit = lim
    }
    if (relayCfg.windowMs !== undefined && relayCfg.windowMs !== null && relayCfg.windowMs !== '') {
      const win = Number(relayCfg.windowMs)
      if (Number.isFinite(win)) c.windowMs = win
    }
    return c
  }

  function syncSlot(slot, coord) {
    if (!slot || !coord) return
    slot.coord = coord.snapshot()
    // A-02:记下"上次成功同步的槽快照",供 coordinatorFor 判断槽是否被外部合并改写
    try { coord.lastSyncedJson = JSON.stringify(slot.coord) } catch { /* 快照不可序列化时跳过 */ }
  }

  /**
   * 0.3.1 / D-26:清掉单写者租约(archive / deactivate / 切档时调用)。
   * 返回被清掉的租约摘要(给回执留痕);本来就没有/形状坏 → null。
   * 不 push 台账:这是生命周期收口的附属动作,台账主线已经记了归档/切档。
   */
  function releaseWriteLease(slot) {
    const lease = slot && typeof slot === 'object' ? slot.writeLease : null
    if (!lease || typeof lease !== 'object') return null
    slot.writeLease = null
    return {
      role: String(lease.role || ''),
      ...(lease.expiresAt ? { expiresAt: String(lease.expiresAt) } : {}),
    }
  }

  /**
   * 等待超时释放。没有这条,等待关系就**只进不出** ——
   * 目标永远不会回话时,发起方会一直"在等"。
   */
  /**
   * 等待超时口径(与 `releaseTimedOut` 共用)。
   * ⚠️ `activity:'inactive'` **不是**下线:宿主明确说它不编码 durable outcome,
   * 等待者这一轮跑完本来就是 inactive。因此**绝不**按 activity 自动释放等待边。
   */
  function waitTimeoutMs(profile) {
    return Number(profile && profile.relay && profile.relay.waitTimeoutMs) || 900000
  }

  /**
   * D-15:ack 超时提醒阈值。档案 `relay.ackTtlMs` 可覆盖(`Number(...) || 默认` ——
   * 非数值/0/空一律回落 30 分钟,不让脏配置把提醒变成"每条都超时"或"永不超时")。
   */
  function ackTtlMsOf(profile) {
    return Number(profile && profile.relay && profile.relay.ackTtlMs) || ACK_TTL_MS
  }

  function releaseTimedOut(slot, coord, profile) {
    const timeout = waitTimeoutMs(profile)
    const now = Date.now()
    const freed = []
    for (const role of Object.keys(coord.waiting)) {
      const meta = coord.waitMeta[role] || {}
      const since = Number(meta.since)
      // B-17:缺 since / since<=0 的旧边曾"永不过期"。这里 fail-safe 直接按超时释放;
      // 正常水合会把它们补成 now+legacy,所以不会误杀刚恢复的等待。
      const missingSince = !(since > 0)
      const expired = missingSince || (now - since > timeout)
      if (expired) {
        coord.release(role)
        if (typeof coord.markTimedOut === 'function') coord.markTimedOut(role, meta.to)
        freed.push({ role, to: String(meta.to || ''), ...(missingSince ? { legacy: true } : {}) })
        rt.store.pushLedger(slot, {
          ts: makeTS(), from: role, to: String(meta.to || ''), status: '⏱ 超时释放',
          note: missingSince
            ? '等待边缺少 since(旧快照/损坏),按超时 fail-safe 释放'
            : `等待超过 ${Math.round(timeout / 60000)} 分钟未回覆,已自动释放`,
          summary: String(meta.msg || ''),
        })
      }
    }
    return freed
  }

  // ── 跨文件接口的防御式调用 + 等待超时清扫 ────────────────────────────────

  /**
   * `store.js` / `feature.js` 的新 API 由其它 agent 并行提供:
   *   · `store.dedupeClear(key)` —— 投递失败时撤销本次去重;
   *   · `save()` 返回值改为 boolean —— 回执要如实报"落盘成功/失败"。
   * 未就绪时降级调用,绝不因接口缺失把工具调用打成异常。
   */
  function persistNow() {
    try {
      // 纯内存模式(stateStore=memory):"没落盘"是设计,不是失败 —— 回执不谎报落盘失败
      if (rt.store && rt.store.enabled === false) return null
      const r = rt.save()
      if (r === undefined || r === null) return null // 旧实现不返回值:记为"未知",不谎报成功/失败
      return r !== false
    } catch { return false }
  }

  /** 撤销一次去重(接口未就绪时直接删 state.dedupe[key],语义等价)。 */
  function dedupeClear(key) {
    const k = String(key || '')
    if (k === '') return false
    try {
      if (rt.store && typeof rt.store.dedupeClear === 'function') return rt.store.dedupeClear(k) !== false
      const st = rt.store && rt.store.state
      if (st && st.dedupe && Object.prototype.hasOwnProperty.call(st.dedupe, k)) {
        delete st.dedupe[k]
        return true
      }
    } catch { /* 撤销失败不影响回执主体 */ }
    return false
  }

  // ── F-05 权限门 ───────────────────────────────────────────────────────────

  /** 调用者是不是"主会话"(调度者)—— 0.2.2 用 subagent 树根判定。 */
  function callerIsMain(caller) {
    try { return rt.isRuntimeRoot(caller) === true } catch { return false }
  }

  /** `to` 是不是主会话地址(`lead` / `main` / `(主会话)`)。 */
  function isMainTarget(to) {
    return MAIN_TARGETS.indexOf(String(to || '')) !== -1
  }

  /**
   * WP-16/U-09:`from` / `to` / `release from` 接受 `@role` 前缀并归一。
   * 模型写 `@be` 是常态;旧实现直接 `role_not_in_profile`,把一次可纠正的输入
   * 变成一次失败的互呼。归一只去**一个行首** `@`,不改变角色 id 本身。
   */
  function normalizeRoleArg(v) {
    let s = String(v === undefined || v === null ? '' : v).trim()
    if (s.startsWith('@')) s = s.slice(1).trim()
    return s
  }

  /** 归一结果 + 点名信息(原始值带 @ 时回执要说清)。 */
  function roleArgOf(v) {
    const raw = String(v === undefined || v === null ? '' : v).trim()
    const normalized = normalizeRoleArg(raw)
    return { raw, normalized, changed: raw !== normalized }
  }

  /** 调用者在本项目里的登记角色(反查失败返回 '')。 */
  function callerRoleIn(root, caller) {
    try {
      const hit = rt.roles.roleSlotOfAgent(rt.store, caller)
      if (hit && String(hit.root) === String(root)) return String(hit.role || '')
    } catch { /* 反查失败按未登记处理 */ }
    return ''
  }

  /** 调用者是不是本项目的协调者(主会话视为最高权威)。 */
  function callerIsCoordinator(root, profile, caller) {
    if (callerIsMain(caller)) return true
    const role = callerRoleIn(root, caller)
    return role !== '' && role === String((profile && profile.coordinator) || '')
  }

  /**
   * **F-05 通用破坏性权限门**。返回 `null` = 放行,否则返回统一的拒绝回执
   * (形状与 `arbitrateDeniedReason` 的回执一致:status + note + nextActions)。
   *
   * 口径(只读三层之外的"编排权威性"一层):
   *   · `deactivate` / `profile`(切换)/ `archive` —— 仅本项目协调者或主会话;
   *   · `cleanup` / `task`(改任务完成态) —— 仅本项目协调者或主会话;
   *   · `release from=X` —— 仅 X 本人(调用者的登记角色)或协调者/主会话。
   * 只读角色能不能调这个 action 仍由 `execute()` 的动作白名单先拦一道,本函数只管"谁有权"。
   */
  function denyDestructive(action, caller, root, profile, extra) {
    const role = callerRoleIn(root, caller)
    const main = callerIsMain(caller)
    const coordinator = String((profile && profile.coordinator) || '')
    const coord = main || (role !== '' && role === coordinator)
    const deny = (what, nextActions, detail) => ({
      status: 'destructive_denied',
      action,
      root,
      projectRoot: root,
      profileId: profile && profile.id ? profile.id : '',
      callerRole: role,
      required: action === 'release'
        ? `${role === '' ? '等待的本人' : `@${role} 本人`}或协调者 @${coordinator}/主会话`
        : `协调者 @${coordinator} 或主会话`,
      note: `权限不足:${what}。${detail
        || `${action === 'release' ? 'release' : `relay action=${action}`} 会改动整个项目/他人等待关系,`}`
        + (role === '' ? '当前调用者不是本项目已登记角色也不是主会话。' : `当前调用者是 @${role}。`),
      nextActions,
    })
    if (action === 'deactivate') {
      if (coord) return null
      return deny('只有本项目的协调者或主会话能撤销开工', [
        `请协调者 @${coordinator} 或主会话执行 relay action=deactivate`,
        '只清理某条等待:relay action=release from=<角色>(仅本人/协调者/主会话)',
        'relay action=status verbose=true 看当前绑定与等待图',
      ])
    }
    if (action === 'profile' || action === 'archive') {
      if (coord) return null
      return deny(action === 'archive'
        ? '只有本项目的协调者或主会话能归档收口'
        : '只有本项目的协调者或主会话能切换档案', [
        action === 'archive'
          ? `请协调者 @${coordinator} 或主会话执行 relay action=archive`
          : `请协调者 @${coordinator} 或主会话执行 relay action=profile profile=<id>`,
        'relay action=status verbose=true 看当前档案与激活门',
      ])
    }
    if (action === 'cleanup') {
      if (coord) return null
      return deny('只有本项目的协调者或主会话能清理超时等待', [
        `请协调者 @${coordinator} 或主会话执行 relay action=cleanup`,
        '只清理自己的等待:relay action=release from=<角色>',
      ])
    }
    // M-06/D-14:手动改任务完成态是编排级动作(会改别人任务的 owner/状态归属)。
    if (action === 'task') {
      if (coord) return null
      return deny('只有本项目的协调者或主会话能改任务完成态', [
        `请协调者 @${coordinator} 或主会话执行 relay action=task taskId=<id> taskStatus=completed|reopened`,
        '角色自己完成任务:team_task_update taskId=<id> action=complete',
        'relay action=status 看任务板',
      ])
    }
    if (action === 'release') {
      const who = String((extra && extra.from) || '')
      if (coord) return null
      if (who !== '' && who === role) return null
      return deny(`@${role || '(未登记角色)'} 只能释放自己的等待,@${who || '(未指定)'} 的等待要由本人/协调者/主会话释放`, [
        `释放自己的等待:relay action=release from=${role || '<你的角色>'}`,
        `要释放 @${who || '别人'} 的等待:请 @${who || '本人'} 或协调者 @${coordinator}/主会话执行`,
        'relay action=status verbose=true 看等待图',
      ])
    }
    /**
     * WP-24 / D-25:`relay action=engine` 的 on/off/halt/step 会改整个项目的自动推进状态
     * (on 会打开自动派活、halt 会急停后续 step),与切档/归档同权限:协调者/主会话。
     * 只读的 `engineState=status` 在 `execute()` 的只读分支就已被单独放行,不会走到这里。
     */
    if (action === 'engine') {
      if (coord) return null
      return deny('只有本项目的协调者或主会话能开/关/急停/推进自动流程引擎', [
        `请协调者 @${coordinator} 或主会话执行 relay action=engine engineState=on|off|halt|step`,
        '只查看引擎状态:relay action=engine engineState=status(任何人可看)',
        'relay action=status verbose=true 看当前档案/角色绑定',
      ], 'relay action=engine 会改动项目自动推进状态(on 自动派活 / halt 急停),')
    }
    return null
  }

  /** `.active` 解析告警(D1 由 W1 在 gate.js 提供;未就绪时从 readActive 兜底)。 */
  function gateWarningsFor(root) {
    const out = []
    try {
      if (rt.gate && typeof rt.gate.gateWarnings === 'function') {
        const list = rt.gate.gateWarnings(root)
        if (Array.isArray(list)) for (const x of list) if (String(x || '') !== '') out.push(String(x))
      }
    } catch { /* 新接口异常 → 走兜底 */ }
    if (out.length > 0) return out
    try {
      const act = rt.gate.readActive(root) || {}
      const list = Array.isArray(act.gateWarn) ? act.gateWarn : (Array.isArray(act.warnings) ? act.warnings : [])
      for (const x of list) if (String(x || '') !== '') out.push(String(x))
      if (out.length === 0 && Array.isArray(act.unknownLines)) {
        for (const line of act.unknownLines) out.push(`无法识别的 ${ACTIVE_REL} 行:${String(line)}`)
      }
    } catch { /* ignore */ }
    return out
  }

  // ── F-06 干跑预判(优先用 utils 公共实现,W4 提供) ─────────────────────────

  /** 滑窗用量(**只读**:不修剪、不建立新桶)。key 口径与 utils.windowCheck 一致。 */
  function windowUsageOf(coord, from, to, bucket) {
    const key = `${from}\u0000${to}\u0000${bucket}`
    const arr = (coord && coord.relayTs && Array.isArray(coord.relayTs[key])) ? coord.relayTs[key] : []
    const now = Date.now()
    const windowMs = Number(coord && coord.windowMs) || 0
    let used = 0
    for (const t of arr) if (now - Number(t) <= windowMs) used += 1
    return { key, used, limit: Number(coord && coord.limit) || 0 }
  }

  /** 与 tryRelay 判定顺序等价的**零副作用**预判(本层兜底实现)。 */
  function localPreview(coord, from, to, bucket, opts) {
    const waiting = (coord && coord.waiting) || {}
    const o = opts || {}
    if (o.reply === true) {
      const winR = windowUsageOf(coord, from, to, bucket)
      if (winR.limit > 0 && winR.used >= winR.limit) {
        return {
          status: 'limit', limit: { used: winR.used, limit: winR.limit },
          note: `判定=回覆将超限熔断(窗口内 ${winR.used}/${winR.limit})`,
        }
      }
      return { status: 'done', reply: true, wouldWait: null, wouldClose: String(to), note: `判定=按回覆处理(投递成功即闭合 @${to} 的等待,不新建等待边)` }
    }
    if (Object.prototype.hasOwnProperty.call(waiting, from)) {
      const prev = String(waiting[from])
      return {
        status: 'busy', busyOn: prev,
        note: `判定=将 busy:@${from} 已在等 @${prev};真实投递会把正文并线投给 @${to}(等待图不改写)`,
      }
    }
    let deadlock = false
    try { deadlock = typeof coord.checkDeadlock === 'function' && coord.checkDeadlock(from, to) === true } catch { deadlock = false }
    if (deadlock) {
      const wouldClear = []
      let cur = to
      const seen = new Set()
      while (Object.prototype.hasOwnProperty.call(waiting, cur) && !seen.has(cur)) {
        seen.add(cur)
        wouldClear.push(cur)
        const nxt = waiting[cur]
        if (nxt === from) break
        cur = nxt
      }
      return {
        status: 'deadlock', wouldDeadlock: true, deadlockWouldClear: wouldClear,
        note: `判定=将成环并熔断(拆环:${wouldClear.join('→') || '无'})`,
      }
    }
    const win = windowUsageOf(coord, from, to, bucket)
    if (win.limit > 0 && win.used >= win.limit) {
      return {
        status: 'limit', limit: { used: win.used, limit: win.limit },
        note: `判定=将超限熔断(窗口内 ${win.used}/${win.limit})`,
      }
    }
    return { status: 'done', note: `判定=可正常投递(将建立 @${from}→@${to} 的等待)` }
  }

  /**
   * **F-06**:问 coordinator "这次互呼会发生什么",**零副作用**
   * (不 markWait、不占窗口、不拆环、不建仲裁、不发通知)。
   * 优先走 utils 的公共实现(W4:`RelayCoordinator.prototype.preview`);未就绪时用本层等价实现。
   * 回执里 `preview.via` 自证本次判定来源。
   */
  function previewRelay(coord, from, to, bucket, opts) {
    try {
      if (coord && typeof coord.preview === 'function') {
        const r = coord.preview(from, to, '', bucket, opts)
        if (r && typeof r.status === 'string') return Object.assign({ via: 'coordinator.preview' }, r)
      }
    } catch { /* 公共实现异常 → 本层兜底 */ }
    return Object.assign(localPreview(coord, from, to, bucket, opts), { via: 'relay-tool.local' })
  }

  // ── F-11 档案钉死(W3 提供 rt.activeProfilePin) ──────────────────────────

  /**
   * `.active` 里有效的 `profile=` 行(档案钉死)。优先用 `rt.activeProfilePin(root)`
   * (`{active,current}`);未就绪时回退读 `.active`,并且**只在目标档案真实存在时**
   * 才算钉死(不存在时 currentProfileId 本来就会回落,切换是有效的)。
   */
  function profilePinOf(root, table) {
    const known = (id) => (id !== '' && (!table || !!table[id]))
    try {
      if (typeof rt.activeProfilePin === 'function') {
        const p = rt.activeProfilePin(root)
        const active = String((p && p.active) || (typeof p === 'string' ? p : '') || '')
        if (known(active)) return active
        if (active !== '') return ''
      }
    } catch { /* 回退读 .active */ }
    try {
      const act = rt.gate.readActive(root) || {}
      const pinned = String(act.profile || '')
      return known(pinned) ? pinned : ''
    } catch { return '' }
  }

  /**
   * 通道自证行(与 `status` 同源)。0.2.2 只有 subagent 树一条协议:
   * 直投失败会明确写 `fallbackFromDirect`,不再宣称 Team mailbox。
   */
  function channelLineFor() {
    const ch = rt.delivery.channelFor()
    if (ch.channel === 'none') return `通道:不可用(${ch.detail || ch.why})`
    return '通道:subagent 树(同一棵树内直投,**发件人 = 发起角色本人**;失败回落调度者代投)'
  }

  /**
   * 周期清扫:对所有已知项目槽做一次超时释放并落盘。
   * 单靠 send/status 的惰性释放会让"目标永不回话"的等待关系一直挂到下次调用
   * (实测 state.json 里有悬挂 900+ 小时的等待)。定时器 `unref`,插件 dispose 时清理。
   */
  function sweepWaitTimeouts() {
    const projects = (rt.store && rt.store.state && rt.store.state.projects) || {}
    const freedAll = []
    let changed = false
    for (const root of Object.keys(projects)) {
      try {
        const profile = rt.resolveProfile(root, undefined).profile
        const slot = rt.store.slotOf(root, profile.id)
        const coord = coordinatorFor(root, profile)
        const freed = releaseTimedOut(slot, coord, profile)
        if (freed.length > 0) {
          for (const f of freed) freedAll.push(Object.assign({ root }, f))
          syncSlot(slot, coord)
          changed = true
        }
      } catch { /* 单个槽失败不影响其它槽 */ }
    }
    const persisted = changed ? persistNow() : null
    return { freed: freedAll, persisted }
  }

  const WAIT_SWEEP_INTERVAL_MS = 60 * 1000
  let sweepTimer = null
  function stopTimeoutSweeper() {
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null }
  }
  function startTimeoutSweeper() {
    if (sweepTimer || typeof setInterval !== 'function') return
    sweepTimer = setInterval(() => { try { sweepWaitTimeouts() } catch { /* ignore */ } }, WAIT_SWEEP_INTERVAL_MS)
    if (sweepTimer && typeof sweepTimer.unref === 'function') sweepTimer.unref()
  }
  startTimeoutSweeper()
  if (ctx && typeof ctx.effect === 'function') {
    try { ctx.effect(() => () => stopTimeoutSweeper(), 'dsh-dev-workflow: wait timeout sweeper') } catch { /* ignore */ }
  }

  // ── 投递规划(同步) ───────────────────────────────────────────────────────

  /**
   * 规划一次投递(**同步**;真正发送在 `deliver` 里 await)。
   *
   * 0.2.2 只有一条协议:`subagents.sendMessage(sender, targetId, …)`。
   * 先按**调用者本人**作发件人直投(角色 → 兄弟/主会话都合法);失败时 relay 层
   * 再用 `proxyPlan`(根/调度者作发件人)重试一次 —— 这就是唯一的降级。
   *
   * @returns {{ok:boolean, plan?:object, proxyPlan?:object|null, targetId?:string, role?:string, mainTarget?:boolean, reason?:string, nextActions?:string[]}}
   */
  function planFor(opts) {
    const { caller, slot, role, text } = opts
    if (!autoDeliverDefault || opts.autoDeliver === false) {
      return { ok: true, plan: null, skipped: true, note: '档案 autoDeliver=false:仅做编排判定,**未投递**' }
    }
    if (!caller) return { ok: false, via: 'subagent-direct', reason: '拿不到调用者 agent,无法投递', nextActions: ['在会话里重试'] }
    const mainTarget = isMainTarget(role)
    let targetId = String(opts.targetAgentId || '')
    if (targetId === '' && mainTarget) {
      const root = (rt.rootAgentOf && rt.rootAgentOf(caller)) || rt.agentOf(rt.schedulerIdOf(caller))
      targetId = root ? String(root.id || '') : ''
      if (targetId === '') {
        return {
          ok: false, via: 'subagent-direct', reason: '拿不到主会话(树根)agent',
          nextActions: ['relay action=status 看 subagent 树', '确认当前会话仍在工作流预设里'],
        }
      }
    }
    if (targetId === '') {
      const rec = slot.roleAgents ? slot.roleAgents[role] : null
      targetId = rec ? String(rec.agentId || '') : ''
    }
    if (targetId === '') {
      return {
        ok: false, via: 'subagent-direct',
        reason: mainTarget ? '主会话不可达' : `角色 @${role} 没有已登记的 agent 会话`,
        nextActions: mainTarget ? ['relay action=status 看 subagent 树'] : [`relay_spawn role=${role}(若确实还没派)`, 'relay action=status 看绑定与树'],
      }
    }
    if (String(caller.id || '') === targetId) {
      return { ok: false, via: 'subagent-direct', reason: '目标就是发起者本身,跳过投递', nextActions: ['relay action=status 看等待图'] }
    }
    const displayRole = mainTarget ? MAIN_SESSION_ROLE : role
    const plan = rt.delivery.planDirect({ sender: caller, targetId, role: displayRole, text })
    const root = (rt.rootAgentOf && rt.rootAgentOf(caller)) || rt.agentOf(rt.schedulerIdOf(caller))
    const proxyPlan = root
      && String(root.id || '') !== String(caller.id || '')
      && String(root.id || '') !== targetId
      ? rt.delivery.planProxy({ sender: root, targetId, role: displayRole, text, via: 'scheduler-proxy' })
      : null
    return { ok: true, plan, proxyPlan, targetId, role: displayRole, mainTarget }
  }

  // ── D-10 显式 ack:msgId / pendingAcks / status 视图 ────────────────────────

  /** 槽里的 pendingAcks(**只读**;旧槽/坏形状一律当空,不顺手创建 —— status 必须只读)。 */
  function pendingAcksOf(slot) {
    const cur = slot && slot.pendingAcks
    return cur && typeof cur === 'object' && !Array.isArray(cur) ? cur : {}
  }

  /** 写入口:确保槽里有 pendingAcks 对象。 */
  function ensurePendingAcks(slot) {
    if (!slot) return {}
    const cur = slot.pendingAcks
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) slot.pendingAcks = {}
    return slot.pendingAcks
  }

  /** 生成不与槽内已有 id 冲突的 `m-<时间戳36>-<4位随机>`。 */
  function makeMsgId(slot) {
    const acks = pendingAcksOf(slot)
    for (let i = 0; i < 64; i += 1) {
      const stamp = Date.now().toString(36)
      const rnd = Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, '0')
      const id = `m-${stamp}-${rnd}`
      if (!Object.prototype.hasOwnProperty.call(acks, id)) return id
    }
    return `m-${Date.now().toString(36)}-${Math.floor(Math.random() * 36 ** 6).toString(36).padStart(6, '0')}`
  }

  /**
   * 上限淘汰:超过 `PENDING_ACKS_MAX` 时按 **sentAt 最旧** 删,淘汰数累计进
   * `pendingAcksDropped`(回执/status 可见,不静默丢)。
   * @returns {number} 本次淘汰条数。
   */
  function prunePendingAcks(slot) {
    const acks = ensurePendingAcks(slot)
    let count = Object.keys(acks).length
    if (count <= PENDING_ACKS_MAX) return 0
    const ids = Object.keys(acks).sort((a, b) => {
      const ea = acks[a] && typeof acks[a] === 'object' ? acks[a] : {}
      const eb = acks[b] && typeof acks[b] === 'object' ? acks[b] : {}
      const ta = Date.parse(String(ea.sentAt || '').replace(' ', 'T'))
      const tb = Date.parse(String(eb.sentAt || '').replace(' ', 'T'))
      const na = Number.isFinite(ta) && ta > 0 ? ta : 0
      const nb = Number.isFinite(tb) && tb > 0 ? tb : 0
      if (na !== nb) return na - nb
      return String(a).localeCompare(String(b))
    })
    let dropped = 0
    for (const id of ids) {
      if (count <= PENDING_ACKS_MAX) break
      delete acks[id]
      count -= 1
      dropped += 1
    }
    if (dropped > 0) slot.pendingAcksDropped = (Number(slot.pendingAcksDropped) || 0) + dropped
    return dropped
  }

  /**
   * 记一条待确认。**只存摘要不存全文**;投递失败记 `delivery_failed`(可追溯,不假装已送达)。
   * @returns {{entry:object, dropped:number}}
   */
  function recordPendingAck(slot, opts) {
    const acks = ensurePendingAcks(slot)
    const ok = opts.delivered === true
    const entry = {
      from: String(opts.from || ''),
      to: String(opts.to || ''),
      expectsAck: true,
      state: ok ? 'sent' : 'delivery_failed',
      sentAt: makeTS(),
      ackedAt: '',
      doneAt: '',
      delivery: { ok, via: String(opts.via || '') },
      summary: clipCodePoints(opts.msg || '', PENDING_ACK_SUMMARY_MAX, { suffix: '…' }),
    }
    acks[String(opts.msgId)] = entry
    return { entry, dropped: prunePendingAcks(slot) }
  }

  /** 单条 ack 的年龄(秒;sentAt 解析不出来给 null,不冒充 0)。 */
  function ackAgeSec(sentAt, nowMs) {
    const n = Date.parse(String(sentAt || '').replace(' ', 'T'))
    if (!Number.isFinite(n) || n <= 0) return null
    return Math.max(0, Math.round(((nowMs || Date.now()) - n) / 1000))
  }

  /** sentAt → 毫秒时间戳(解析不出给 0:年龄未知,不据此判 overdue)。 */
  function ackSentMs(sentAt) {
    const n = Date.parse(String(sentAt || '').replace(' ', 'T'))
    return Number.isFinite(n) && n > 0 ? n : 0
  }

  /**
   * **status 的 pendingAcks 只读视图**:计数 + 未结优先的行(最多 `ACK_ROWS_MAX` 条)。
   * 排序:未确认 → 投递失败 → 已确认 → 已处理;同组按 sentAt 旧→新(等得久的先露头)。
   *
   * D-15:`state==='sent'` 且 `now - sentAt > ttl` 的行标 `overdue:true`(计数给 `overdue`),
   * **只提醒** —— 不改状态、不重发、不落盘。`ttlMs` 由档案 `relay.ackTtlMs` 传入(默认 30 分钟)。
   *
   * @param {object} slot - 项目槽。
   * @param {number} [ttlMs] - 超时阈值(毫秒);非数值/0 回落 `ACK_TTL_MS`。
   */
  function pendingAcksView(slot, ttlMs) {
    const acks = pendingAcksOf(slot)
    const ids = Object.keys(acks)
    const counts = { sent: 0, acked: 0, done: 0, delivery_failed: 0 }
    const ttl = Number(ttlMs) || ACK_TTL_MS
    const now = Date.now()
    const rows = []
    for (const id of ids) {
      const e = acks[id] && typeof acks[id] === 'object' ? acks[id] : {}
      const state = ACK_STATES.indexOf(String(e.state || '')) !== -1 ? String(e.state) : 'sent'
      counts[state] += 1
      const sentMs = ackSentMs(e.sentAt)
      // 只有"已投递待确认"且时间可解析才判 overdue;acked/done/failed 不算"等确认"。
      const overdue = state === 'sent' && sentMs > 0 && (now - sentMs) > ttl
      rows.push({
        msgId: String(id),
        from: String(e.from || ''),
        to: String(e.to || ''),
        state,
        ageSec: ackAgeSec(e.sentAt, now),
        sentAt: String(e.sentAt || ''),
        ackedAt: String(e.ackedAt || ''),
        doneAt: String(e.doneAt || ''),
        overdue,
        delivery: e.delivery && typeof e.delivery === 'object'
          ? { ok: e.delivery.ok === true, via: String(e.delivery.via || '') }
          : { ok: false, via: '' },
      })
    }
    const rank = (r) => (r.state === 'sent' ? 0 : r.state === 'delivery_failed' ? 1 : r.state === 'acked' ? 2 : 3)
    rows.sort((a, b) => {
      const ra = rank(a)
      const rb = rank(b)
      if (ra !== rb) return ra - rb
      const na = ackSentMs(a.sentAt)
      const nb = ackSentMs(b.sentAt)
      if (na !== nb) return na - nb
      return a.msgId.localeCompare(b.msgId)
    })
    const shown = rows.slice(0, ACK_ROWS_MAX)
    return {
      total: rows.length,
      sent: counts.sent,
      acked: counts.acked,
      done: counts.done,
      failed: counts.delivery_failed,
      overdue: rows.filter((r) => r.overdue === true).length,
      ttlMs: ttl,
      dropped: Number(slot && slot.pendingAcksDropped) || 0,
      limit: ACK_ROWS_MAX,
      rows: shown,
      omitted: rows.length - shown.length,
    }
  }

  /** 面板/回执共用的行文案:`<msgId> @from→@to 状态 年龄`;D-15 超时行追加 `⚠️ overdue`。 */
  function ackRowLine(row) {
    const age = row.ageSec === null || row.ageSec === undefined ? '年龄?' : `${row.ageSec}s`
    const via = row.delivery && row.delivery.via ? `(${row.delivery.via})` : ''
    return `${row.msgId} @${row.from}→@${row.to} ${ACK_STATE_LABELS[row.state] || row.state} ${age}${via}`
      + (row.overdue === true ? ' ⚠️ overdue' : '')
  }

  /** D-15:TTL 展示口径(分钟;小于 1 分钟按 1 分钟,避免 "0 分钟未确认")。 */
  function ackTtlMinutes(ttlMs) {
    return Math.max(1, Math.round(Number(ttlMs || ACK_TTL_MS) / 60000))
  }

  /** D-15:超时提醒的**同一句话**(回执/渲染共用,避免两处口径漂移)。 */
  function ackOverdueNote(pa) {
    if (!pa || !(Number(pa.overdue) > 0)) return ''
    return `待确认 ${pa.sent} 条,其中 ${pa.overdue} 条已超过 ${ackTtlMinutes(pa.ttlMs)} 分钟未确认(仅提醒,不自动改状态/不重发)`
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

    // F-16a:归档是"成功收口"标记 —— 归档后的项目只保留历史,send 一律拒绝
    if (slot.archivedAt) {
      return {
        status: 'archived', root, projectRoot: root, profileId: profile.id,
        archivedAt: String(slot.archivedAt),
        note: `本项目已归档收口(${slot.archivedAt})—— send 不再接收互呼;项目槽与台账历史都保留(未删除)`,
        nextActions: [
          '要重新开工:relay action=kickoff(会清除归档标记并按档案重新派角色)',
          '查历史:relay action=ledger / relay action=status verbose=true',
          '彻底停工(解绑+抑制):relay action=deactivate',
        ],
      }
    }

    // from 推断:调用者的登记身份 → 主会话特例(回覆/目标是协调者) → 根会话默认协调者
    const callerHit = rt.roles.roleSlotOfAgent(rt.store, caller)
    const fromArg = roleArgOf(a.from)
    const explicitFrom = fromArg.normalized
    const ownRole = callerHit && String(callerHit.root) === String(root) ? String(callerHit.role || '') : ''
    // F-05:显式 from 只有主会话(调度者)能代填;其它调用者必须等于反查出的登记角色
    if (explicitFrom !== '' && !callerIsMain(caller) && explicitFrom !== ownRole) {
      return {
        status: 'from_spoofed', root, projectRoot: root, profileId: profile.id, from: explicitFrom,
        ...(fromArg.changed ? { fromRaw: fromArg.raw } : {}),
        callerRole: ownRole,
        rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
        note: `from=${fromArg.raw} 与调用者的登记身份${ownRole === '' ? '(未登记角色)' : ` @${ownRole}`}不符 ——`
          + (fromArg.changed ? `(已按 @ 前缀归一为 "${explicitFrom}")` : '')
          + '只有主会话(调度者)可以代他人记账,角色子会话只能以自己的身份发起互呼',
        nextActions: [
          '删掉 from=,让插件按调用者的登记身份自动推断',
          ownRole !== '' ? `要记自己:from=${ownRole}` : '先确认自己是否已被 relay_spawn 派为本项目角色',
          '要代他人记账:请主会话(调度者)执行',
        ],
      }
    }
    let from = explicitFrom || ownRole
    // B-07:主会话省略 `from` 时**一律**记 `(主会话)`,不再按目标猜成协调者 ——
    // 冒充 @pm 会把协调者变成假的等待者,目标回覆也就会错投给 @pm。
    if (from === '' && callerIsMain(caller)) from = MAIN_SESSION_ROLE
    if (from === '') {
      return {
        status: 'unresolved_from', root, profileId: profile.id,
        note: '推不出 from:请显式传 from=<角色>(可写 @pm 或 pm)',
        nextActions: [`from 取 ${profile.roles.map((r) => r.id).join('/')} 之一;主会话省略 from 时一律记 ${MAIN_SESSION_ROLE}(要代某角色记账请显式 from=<角色>)`],
      }
    }
    // B-07:只有主会话显式 `from=<角色>` 才是"代记账"。被代的角色并没有真的在等,
    // 所以本次不建立它的等待边(noWaitEdge),回执必须点名"代记账"。
    const delegatedByMain = callerIsMain(caller) && from !== MAIN_SESSION_ROLE
    if (!roleOf(profile, from) && from !== MAIN_SESSION_ROLE) {
      return {
        status: 'role_not_in_profile', role: from, roleInput: fromArg.raw,
        ...(fromArg.changed ? { roleNormalized: from } : {}),
        available: profile.roles.map((r) => r.id), profileId: profile.id,
        note: `from=${fromArg.changed ? `${fromArg.raw}(已归一为 "${from}")` : from} 不在档案 ${profile.id} 的角色集里`,
        nextActions: [`from 取 ${profile.roles.map((r) => r.id).join('/')} 之一(可带 @ 前缀)`, 'relay action=profile 看当前档案与角色'],
      }
    }

    // to 解析:显式 to= 优先;否则取 answer 末行最后一个合法 @relay: 标记
    const toArg = roleArgOf(a.to)
    let to = toArg.normalized
    let msg = String(a.msg || '')
    let note = ''
    if (String(a.answer || '') !== '') {
      const marks = extractRelayMarksAll(String(a.answer))
      if (!marks || marks.length === 0) {
        return {
          status: 'no_mark', root, profileId: profile.id,
          note: 'answer 的末行没有合法的 `@relay:<角色> <问题>` 标记;改用 to= + msg= 直接指定',
          nextActions: ['在回答末行写一行 `@relay:<角色> <问题>`(角色 id 只用小写字母)', '或直接传 to= 与 msg='],
        }
      }
      const last = marks[marks.length - 1]
      if (to === '') to = last.to
      if (msg === '') msg = last.msg
      note = `从 answer 末行解析出 @relay:${last.to}`
    }
    if (to === '') {
      return {
        status: 'no_target', root, profileId: profile.id,
        note: '缺少 to=(或 answer 末行标记)',
        nextActions: ['relay action=status 看当前档案的角色与等待图', '传 to=<角色 id>(或 to=lead 发给主会话)与 msg=<问题>'],
      }
    }
    if (msg === '') {
      return { status: 'empty_msg', root, profileId: profile.id, note: '互呼正文为空', nextActions: ['传 msg=<问题原文>(或提供含 @relay: 末行的 answer)'] }
    }
    const mainTarget = isMainTarget(to)
    if (mainTarget) to = MAIN_SESSION_ROLE
    if (!mainTarget && !roleOf(profile, to)) {
      return {
        status: 'role_not_in_profile', role: to, roleInput: toArg.raw,
        ...(toArg.changed ? { roleNormalized: to } : {}),
        available: profile.roles.map((r) => r.id), profileId: profile.id,
        note: `to=${toArg.changed ? `${toArg.raw}(已归一为 "${to}")` : to} 不在档案 ${profile.id} 的角色集里`,
        nextActions: [`to 取 ${profile.roles.map((r) => r.id).join('/')} 之一(可带 @ 前缀;或 to=lead 发给主会话)`, 'relay action=status 看当前档案与角色绑定'],
      }
    }

    /**
     * 主会话身份(B-07):省略 `from` 已在上面统一记 `(主会话)`;这里不再按目标猜。
     * 显式 `from=<角色>` 只表示"主会话代该角色记账",等待边由 `noWaitEdge` 跳过。
     */
    // 自己发给自己不会产生等待关系,还会留下永远闭合不了的边 —— 直接拒绝。
    if (from === to) {
      return {
        status: 'self_send', root, projectRoot: root, profileId: profile.id, from, to,
        rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
        note: `from 与 to 都是 @${from} —— 自己发给自己不会建立等待关系,已拒绝`,
        nextActions: [
          '要问用户/调度者:to=lead',
          '要问某个角色:to=<另一个角色 id>',
          '主会话回覆角色时省略 from:插件会按目标推断(回覆/协调者场景记 (主会话))',
        ],
      }
    }

    /**
     * ── 0.3.2 需求轮次门(send 与 spawn 同口径)──────────────────────────────
     *
     * 目标为 **gated 角色**(`utils.requirementGatedRole`:非协调者、非只读、非 arch)时:
     *   · 当前轮未批准(无批准/漂移/登记丢失/文档缺失/旧轮批准)→ 主会话
     *     `bypass_required`、角色 `requirement_pending`;
     *   · 已批准但目标绑定属于旧轮 → `requirement_stale`(先 `relay_spawn` 自动重绑);
     *   · 主会话 `bypass=true` 可放行(回执 `bypassed`/红字 note),**角色不能 bypass**;
     *   · 判定发生在**真正投递前**:不写台账、不占去重额度、不动等待图。
     * 目标 @pm/@arch/@qa/主会话不受此门影响。
     */
    let sendRequirement = null
    let sendBypassed = false
    const targetRoleDef = mainTarget ? null : roleOf(profile, to)
    if (!mainTarget && requirementGatedRole(targetRoleDef, profile.coordinator)) {
      const reqMode = rt.reqMode()
      if (reqMode.mode !== 'off') {
        const cycle = cycleOf(slot)
        const cycleId = cycle.id
        const cycleText = cycleLabel(cycle)
        const activeForReq = rt.gate.readActive(root)
        const decision = rt.gate.evaluateRequirement(rt.store, profile, root, activeForReq, reqMode)
        const covered = decision.state === 'approved'
          && approvalCoversCycle(slot, cycleId, { restored: decision.restored === true })
        const binding = slot.roleAgents && slot.roleAgents[to] ? slot.roleAgents[to] : null
        const bindingCycle = binding ? bindingCycleId(binding) : cycleId
        const bindingStale = !!(covered && binding && binding.agentId && bindingCycle !== cycleId)
        const mainCaller = callerIsMain(caller)
        const requirementCycle = {
          id: cycleId, label: cycleText, approved: covered,
          approvedDigest: covered
            ? String((slot.requirement && slot.requirement.digest) || cycle.approvedDigest || '')
            : '',
          bindingCycle,
        }
        const requirement = {
          state: covered ? 'approved' : String(decision.state || ''),
          mode: reqMode.mode, cycleId, cycle: cycleText,
        }
        const base = {
          root, projectRoot: root, profileId: profile.id, from, to,
          rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
          requirementCycle, requirement,
        }
        const cycleChanged = decision.state === 'approved' && !covered
        // 当前轮未批准 → 拦(enforce);track 档只记账不拦
        const needApproval = !covered && (decision.locked === true || cycleChanged)
        if (needApproval && reqMode.mode === 'enforce') {
          if (mainCaller && a.bypass === true) {
            sendBypassed = true
            sendRequirement = { requirementCycle, requirement }
          } else {
            const status = mainCaller ? 'bypass_required' : 'requirement_pending'
            const digestWas = String((decision.approval && decision.approval.digest) || cycle.approvedDigest || '')
            const digestNow = String((decision.doc && decision.doc.digest) || decision.digestNow || '')
            return {
              ...base,
              status,
              reason: status,
              requirement: { ...requirement, ...(cycleChanged ? { state: 'cycle_changed' } : {}) },
              ...(cycleChanged ? { cycleChanged: true, digestWas, digestNow } : {}),
              note: `${cycleText}需求未确认,@${to} 是受需求门约束的生产角色 —— send **没有投递**(不是失败,是等确认)。`
                + (cycleChanged
                  ? `\n▪ ${cycleChangedText({ cycleId, digestWas, digestNow })}`
                  : '')
                + (mainCaller
                  ? '\n要显式放行请传 bypass=true:回执会红字留痕;更推荐先登记需求终稿。'
                  : '\n角色不能 bypass:把"要 @' + to + ' 做什么"发给协调者/主会话,由它确认后派活。'),
              nextActions: mainCaller
                ? [
                  `relay action=send to=${to} msg="…" bypass=true(显式放行,红字留痕)`,
                  `workflow_state action=approve note="<用户原话>"(只登记**当前${cycleText}**)`,
                  `.active 写一行 approval=skip(用户侧逃生阀)`,
                ]
                : [
                  `relay action=send to=${profile.coordinator} msg="需要 @${to}:<任务与验收标准>"`,
                  `workflow_state action=approve note="<用户原话>"(主会话执行;只登记**当前${cycleText}**)`,
                  `.active 写一行 approval=skip(用户侧逃生阀)`,
                ],
            }
          }
        } else if (bindingStale) {
          if (mainCaller && a.bypass === true) {
            sendBypassed = true
            sendRequirement = { requirementCycle, requirement }
          } else {
            const hint = `relay_spawn role=${to}(自动 interrupt 旧会话并重绑到${cycleText},无需 force)`
            return {
              ...base,
              status: 'requirement_stale',
              cycleReboundHint: hint,
              note: `${cycleText}需求已批准,但 @${to} 的绑定属于${cycleLabel(bindingCycle)} —— send **没有投递**。`
                + `先 ${hint};重绑后再发。`
                + (mainCaller ? '\n或主会话传 bypass=true 显式放行(红字留痕,不推荐)。' : '\n角色不能 bypass。'),
              nextActions: [
                hint,
                `再用原 msg 重发:relay action=send to=${to} msg="…"`,
                ...(mainCaller ? [`relay action=send to=${to} msg="…" bypass=true(显式放行,红字留痕)`] : []),
              ],
            }
          }
        } else {
          sendRequirement = { requirementCycle, requirement }
        }
      }
    }

    const noDeliver = boolTrue(a.noDeliver)
    const skipDedupe = boolTrue(a.skipDedupe)
    // F-06:**干跑** = 显式 noDeliver 或档案 autoDeliver=false。干跑只做判定,
    // 不写等待图、不占熔断窗口、不建仲裁(也不占 60 秒去重额度)。
    const dryRun = noDeliver || profile.relay.autoDeliver === false
    // D-10:显式 ack。干跑零副作用 → 不生成 msgId、不写 pendingAcks。
    const expectsAck = boolTrue(a.expectsAck)
    const ackMsgId = expectsAck && !dryRun ? makeMsgId(slot) : ''
    // 主会话不持有等待边。旧版本可能留下 `(主会话) → 某角色` 的边,真实发送前清掉:
    // 否则下面的回覆闭合判断会看到"发起方自己也在等",把这次回覆误判成 busy。
    // 干跑不动等待图(零副作用)。
    if (!dryRun && from === MAIN_SESSION_ROLE && Object.prototype.hasOwnProperty.call(coord.waiting, from)) {
      coord.release(from)
    }
    // `project` 是真参数:同一 profile+root 下再按标签隔离熔断窗口与去重
    const projectTag = String(a.project || '').trim()
    const bucket = `${profile.id}@${root}${projectTag !== '' ? `#${projectTag}` : ''}`

    // ① 超时释放**前置**:先对账等待图,再判死锁/并线(否则过期等待会把新互呼误判成 busy)
    //    B-15:干跑必须**零副作用** —— 不释放超时边、不写台账、不落盘、不 sync。
    const timedOut = dryRun ? [] : releaseTimedOut(slot, coord, profile)

    // ② 去重(60 秒,同一 bucket+from+to+内容);投递失败会回滚(见下)。干跑不占去重额度。
    let dedupeKey = ''
    if (!dryRun && !skipDedupe) {
      dedupeKey = `${bucket}|${from}|${to}|${hashText(msg)}`
      if (rt.store.dedupeHit(dedupeKey, Date.now(), DEDUPE_MS)) {
        rt.bumpStat(slot, 'duplicates')
        if (timedOut.length > 0) syncSlot(slot, coord) // 先落超时释放,再写去重回执
        persistNow()
        return {
          status: 'duplicate', root, projectRoot: root, profileId: profile.id, from, to,
          note: `60 秒内已投过同一句话(@${from}→@${to})。改措辞、等 60 秒,或传 skipDedupe=true / noDeliver=true`
            + (timedOut.length > 0 ? `;本次顺手释放了 ${timedOut.length} 条超时等待` : ''),
          timedOut: timedOut.length > 0 ? timedOut : undefined,
          nextActions: ['改措辞后重发', '同一句话确需重发:传 skipDedupe=true', '若上次回执是 `投递:✗`,去重已回滚,可直接重发'],
        }
      }
    }

    // ③ 投递规划(同步):coordinator 的 writeBack 只产出计划,不代表已送达
    //    B-18:每份计划带 `kind` —— `forward` 才是正文投递;`notice`/`escalate` 是
    //    熔断通知与升级,不能被当成 `main` 的投递结果(否则死锁会谎报 delivery.ok)。
    const plans = []
    const writeBack = (target, text, kind) => {
      // D-10:确认指引只附加在**本条正文的主投递**上;旁路通知/升级/拆环通知不带。
      const isMainForward = normalizeDeliveryKind(kind) === 'forward' && target === to
      const outText = isMainForward && ackMsgId !== '' ? `${text}\n\n${ackGuideLine(ackMsgId)}` : text
      const p = planFor({
        caller, profile, slot, role: target, text: outText,
        autoDeliver: profile.relay.autoDeliver === false ? false : true,
        // targetAgentId 只对本次主目标生效(旁路通知/升级不继承它)
        targetAgentId: target === to ? String(a.targetAgentId || '') : '',
      })
      plans.push(Object.assign({ role: target, text, kind: normalizeDeliveryKind(kind) }, p))
      return p.ok === true
    }

    /**
     * **回复闭合改"投递成功后落账"**(F-03)。
     *
     * 手册 §6.3 的第一条释放路径:B 回覆正在等它的 A(**且 B 自己没在等别人**)→
     * A 的等待自动释放,**不判死锁**。旧实现"先 release(A) 再投递":投递失败时
     * 被释放的边不会恢复 → 台账写「⚠️ 投递失败」,等待图却认为"已经回复过了"。
     *
     * 现在只把闭合的**意图**记下来,并用"临时摘边"让本次判定跳过这条回复边
     * (等价于给 `checkDeadlock` 传 from/to 跳过参数,但不改 utils),判定后**立即原样恢复**:
     *   · 投递成功(mainDelivered)→ 正式 `release(A)`;
     *   · 投递失败 / 熔断 → 原等待边(含 since/msg)原样保留,回执给 `replyWaitPreserved` + 出路。
     * 干跑只预判"成功后会闭合",不动边。
     */
    let replyWait = null
    let timedOutReply = null
    let replyExpired = false
    let replyClosed = ''
    const replyClosesWait = profile.relay.replyClosesWait !== false
    if (replyClosesWait && coord.waiting[to] === from) {
      // B-04:不再要求 `!coord.waiting[from]` —— 回覆者自己也可能在等别人;
      // 回覆不新建等待边,所以原边(若有)在 tryRelay 里被跳过,投递成功后照常闭合。
      replyWait = { role: String(to), from: String(from), meta: Object.assign({}, coord.waitMeta[to] || {}) }
      coord.release(to) // 临时:只为让死锁检测跳过"本次回复"这条边;下面 finally 原样恢复
    } else if (replyClosesWait && typeof coord.timedOutFor === 'function' && coord.timedOutFor(to, from)) {
      // 目标刚因超时被释放:迟到回覆也按 reply 处理,不把回覆变成新的等待。
      timedOutReply = { role: String(to), from: String(from) }
    }
    const replyMode = replyWait !== null || timedOutReply !== null
    let res
    try {
      res = dryRun
        ? previewRelay(coord, from, to, bucket, { bucket, coordinator: profile.coordinator, roles: profile.roles.map((r) => r.id), reply: replyMode })
        : coord.tryRelay(from, to, msg, bucket, writeBack, {
          bucket, coordinator: profile.coordinator, roles: profile.roles.map((r) => r.id),
          reply: replyMode, noWaitEdge: delegatedByMain,
        })
    } finally {
      if (replyWait) {
        coord.waiting[replyWait.role] = replyWait.from
        coord.waitMeta[replyWait.role] = replyWait.meta
      }
    }

    // ④ 真实投递(await 在规划之外)。直投失败 → 根/调度者代投重试一次。
    //    干跑(dryRun)一条都不投:只规划主目标"会投到哪/会不会失败",回执给预判。
    const deliveries = []
    if (dryRun) {
      const dryPlan = planFor({
        caller, profile, slot, role: to, text: msg,
        autoDeliver: profile.relay.autoDeliver === false ? false : true,
        targetAgentId: String(a.targetAgentId || ''),
      })
      const planNote = dryPlan && dryPlan.ok
        ? (dryPlan.plan
          ? `;真实投递将走 ${dryPlan.plan.via}${dryPlan.plan.targetId ? ` → ${dryPlan.plan.targetId}` : ''}`
          : `;${dryPlan.note || '真实投递会被跳过'}`)
        : `;真实投递会失败(${(dryPlan && (dryPlan.reason || dryPlan.note)) || '无可投递身份'})`
      deliveries.push({
        role: to, kind: 'forward', ok: true, via: 'none', delivered: false, skipped: true,
        targetId: dryPlan && dryPlan.plan ? String(dryPlan.plan.targetId || '') : '',
        note: `仅做编排判定,正文**未投递**(干跑:noDeliver/autoDeliver=false)`
          + (res && res.note ? `;${res.note}` : '') + planNote,
      })
    }
    for (const p of dryRun ? [] : plans) {
      const kind = normalizeDeliveryKind(p.kind)
      if (!p.ok) {
        deliveries.push({ role: p.role, kind, ok: false, via: p.via || 'none', reason: p.reason || p.note || '未投递', nextActions: p.nextActions })
        continue
      }
      if (p.plan === null) {
        deliveries.push({ role: p.role, kind, ok: true, via: 'none', delivered: false, skipped: true, note: p.note || '仅做编排判定,未投递' })
        continue
      }
      let d
      try {
        d = await rt.delivery.deliver(p.plan)
      } catch (e) {
        // A-03:投递层抛错不能把异常冒出去,也不能留下"已建边"的假等待。
        d = { ok: false, via: p.plan.via || 'subagent-direct', reason: `投递抛错:${String((e && e.message) || e)}`, code: 'DELIVERY_THROW' }
      }
      if (!d || d.ok !== true) {
        if (p.proxyPlan) {
          const directError = `${(d && d.reason) || '直投失败'}${d && d.code ? ` [${d.code}]` : ''}`
          let d2
          try {
            d2 = await rt.delivery.deliver(p.proxyPlan)
          } catch (e) {
            d2 = { ok: false, via: 'scheduler-proxy', reason: `代投抛错:${String((e && e.message) || e)}`, code: 'DELIVERY_THROW' }
          }
          d = Object.assign({}, d2, {
            fallbackFromDirect: true,
            directError,
            directVia: (d && d.via) || '',
          })
        }
      }
      deliveries.push(Object.assign({ role: p.role, kind }, d))
    }
    // B-18:只有 `kind==='forward'` 的投递才是"本次正文送达"。死锁/超限时 `to`
    // 可能收到一条拆环通知(cleared 含 `to`),旧实现会把它当成 delivery.ok。
    const main = deliveries.find((d) => d.kind === 'forward' && d.role === to) || null
    const mainFailed = !!(main && main.ok === false)
    const mainDelivered = !!(main && main.ok === true && main.delivered !== false)
    // 干跑计划成立,但**正文没有真正投递**
    const mainDry = !!(main && main.ok === true && main.via === 'none' && main.delivered === false)

    // ⑤ 失败回滚 + F-03 回复闭合落账
    //    判据是**真实投递**(mainDelivered),不是编排状态 —— 并线失败/熔断/去重被占
    //    都算"这次没送达",去重必须回滚(否则模型被告知重复而无法重发)。
    let releasedOnFailure = false
    let dedupeRolledBack = false
    let replyWaitPreserved = false
    if (!dryRun) {
      if (mainFailed && res.status === 'done' && coord.waiting[from] === to) {
        coord.release(from)
        releasedOnFailure = true
      }
      if (replyWait) {
        if (mainDelivered) {
          coord.release(replyWait.role) // 投递成功后才正式闭合
          replyClosed = replyWait.role
        } else {
          replyWaitPreserved = true // 失败:原等待边已原样恢复(含 since/msg)
        }
      }
      if (timedOutReply) {
        // 超时后的迟到回覆:边早已释放,投递成功只清掉"刚超时"标记(不新建任何边)。
        if (mainDelivered) {
          if (typeof coord.clearTimedOut === 'function') coord.clearTimedOut(timedOutReply.role)
          replyClosed = timedOutReply.role
          replyExpired = true
        }
      }
    }
    if (dedupeKey !== '' && !mainDelivered) {
      dedupeRolledBack = dedupeClear(dedupeKey)
    }
    // A-03:投递失败/抛错时把本次占用的熔断窗口戳也回滚 —— 否则失败也会计入限流,
    // 连续几次网络错误就能把正常互呼熔断掉。
    let windowRolledBack = false
    if (!dryRun && !mainDelivered && res && res.limitToken && res.limitToken.key) {
      const arr = coord.relayTs[res.limitToken.key]
      if (Array.isArray(arr)) {
        const i = arr.lastIndexOf(res.limitToken.stamp)
        if (i !== -1) { arr.splice(i, 1); windowRolledBack = true }
      }
    }

    // ⑥ 台账:按**真实投递结果**落账(不再拿编排状态冒充投递状态)
    const viaText = (d) => `${d.via || '?'}${d.targetId ? ` → ${d.targetId}` : ''}`
    const failText = (d) => `${d.reason || '投递失败'}${d.code ? ` [${d.code}]` : ''}`
    const findDelivery = (role, kind) => deliveries.find((d) => d.role === role && (kind ? d.kind === kind : true)) || null
    const isDelivered = (d) => !!(d && d.ok === true && d.delivered !== false)
    // 升级目标按 coordinator 的候选序列取(utils.escalateTo 的同一口径),按真实结果判定
    const escRoleOrder = (() => {
      const coordinator = String(profile.coordinator || '')
      if (coordinator !== from && coordinator !== to) return [coordinator]
      const out = [MAIN_SESSION_ROLE]
      for (const r of profile.roles.map((x) => x.id)) {
        if (r !== from && r !== to && r !== coordinator) out.push(r)
      }
      return out
    })()
    const escCandidates = escRoleOrder.map((r) => findDelivery(r, 'escalate')).filter((d) => d && typeof d.ok === 'boolean')
    // 优先报"真的投出去"的那个候选(escalateTo 会按候选序逐个试到成功为止)
    const escDelivery = escCandidates.find(isDelivered) || escCandidates[0] || null
    const escText = escDelivery
      ? (isDelivered(escDelivery) ? `已投 @${escDelivery.role}(${escDelivery.via})` : `**未投出**(${failText(escDelivery)})`)
      : '未投出(无可投递身份)'
    // 回覆的台账口径(B-04):回覆不是"已转发等待回答",而是"已投递并闭合对方等待"。
    const replyLedgerNote = (delivered) => {
      if (!delivered) return `回覆投递失败:${mainFailed ? failText(main) : (res.note || '未投递')}`
      const closed = replyWait
        ? `,并闭合 @${replyWait.role} 的等待`
        : (timedOutReply ? `(对方等待已超时释放,本次按迟到回覆送达)` : '')
      return `回覆 @${to}${closed}${delegatedByMain ? `;主会话代 @${from} 记账(未建立等待边)` : ''}`
        + (from && coord.waiting[from] ? `;@${from} 自己的等待 @${coord.waiting[from]} 保持不变` : '')
    }
    const replyStatus = (delivered) => (delivered ? (replyExpired ? '✅ 回覆(超时后)' : '✅ 回覆') : '⚠️ 回覆失败')
    // B-15:干跑**不写台账**(旧实现会落一行「— 仅判定」,与"零副作用"矛盾)。
    if (!dryRun) {
      if (res.ledger) {
      const row = Object.assign({}, res.ledger)
      if (mainDry) {
        row.status = '— 仅判定(未投递)'
        row.note = (main && main.note) || '仅做编排判定,正文未投递'
      } else if (replyMode && res.status === 'done') {
        row.status = replyStatus(mainDelivered)
        row.note = replyLedgerNote(mainDelivered)
      } else if (res.status === 'busy') {
        row.status = mainDelivered ? '🔀 并线送达' : '⚠️ 并线失败'
        row.note = `已在等 @${res.busyOn || '?'},等待图未改写;正文`
          + (mainDelivered ? `已并线送达(${viaText(main)})` : `**未送达**(${mainFailed ? failText(main) : '未投递'})`)
          + (main && main.fallbackFromDirect ? ';直投失败已回落调度者代投' : '')
      } else if (res.status === 'limit' || res.status === 'deadlock') {
        const cleared = Array.isArray(res.deadlockCleared) ? res.deadlockCleared : []
        const notified = cleared.filter((n) => isDelivered(findDelivery(n, 'notice')))
        row.status = res.status === 'limit' ? '🔴 熔断-超限' : '🔴 熔断-死锁'
        row.note = res.status === 'limit'
          ? `窗口内已超限;正文在仲裁队列(relay action=arbitrate 取回);升级${escText}`
          : `升级${escText};拆环:${cleared.join('→') || '无'};已通知 ${notified.length}/${cleared.length} 个中间节点`
      } else {
        row.status = mainDelivered ? '✅ 已转发' : '⚠️ 投递失败'
        row.note = mainDelivered
          ? `已转发(${viaText(main)});等待目标回答` + (main.fallbackFromDirect ? `;直投失败已回落调度者代投(${main.directError})` : '')
          : `投递失败:${mainFailed ? failText(main) : (res.note || '未投递')}`
      }
      rt.store.pushLedger(slot, row)
    } else {
      const status = mainDry
        ? '— 仅判定(未投递)'
        : (replyMode ? replyStatus(mainDelivered) : (mainDelivered ? '✅ 已转发' : '⚠️ 投递失败'))
      const ledgerNote = mainDry
        ? ((main && main.note) || '仅做编排判定,正文未投递')
        : (replyMode
          ? replyLedgerNote(mainDelivered)
          : (mainDelivered
            ? `已转发(${viaText(main)});等待目标回答` + (main.fallbackFromDirect ? `;直投失败已回落调度者代投(${main.directError})` : '')
            : `投递失败:${mainFailed ? failText(main) : (res.note || '未投递')}`))
      rt.store.pushLedger(slot, { ts: makeTS(), from, to, status, note: ledgerNote, summary: msg })
      }
    }

    // ⑥.5 D-10:把本条待确认写进槽 —— 投递失败也留痕(delivery_failed),不假装已送达。
    let pendingAck = null
    if (ackMsgId !== '') {
      const rec = recordPendingAck(slot, {
        msgId: ackMsgId,
        from,
        to,
        msg,
        delivered: mainDelivered,
        via: main && main.via ? String(main.via) : '',
      })
      pendingAck = { msgId: ackMsgId, state: rec.entry.state, dropped: rec.dropped }
    }

    // ⑦ 统计 / 仲裁 / 激活 / 落盘
    rt.bumpStat(slot, 'relayCalls')
    if (mainDelivered) rt.bumpStat(slot, 'deliveries')
    if (mainFailed) rt.bumpStat(slot, 'deliveryFailures')
    if (main && main.fallbackFromDirect) rt.bumpStat(slot, 'deliveryFallbacks')
    if (res.status === 'busy') rt.bumpStat(slot, 'busyMerged')
    if (res.status === 'limit') rt.bumpStat(slot, 'limitTrips')
    if (res.status === 'deadlock') rt.bumpStat(slot, 'deadlocks')
    // F-06:干跑**不建仲裁**(预判里的 arbitration 只是"将会进队列"的描述)
    if (res.arbitration && !dryRun) rt.store.pushArbitration(slot, res.arbitration)

    // send 不是显式开工动作:被用户 deactivate 的项目**不因一次互呼解除抑制**;
    // 干跑也不激活项目(零副作用)。
    if (!dryRun && !rt.gate.isSuppressed(rt.store, root)) rt.markActive(root, `relay_send:${from}`)
    if (!dryRun && boolTrue(a.release) && res.status === 'done' && mainDelivered && !replyMode && !delegatedByMain) coord.release(from)
    // B-15:干跑连 syncSlot/persist 都不做(等待图与落盘都必须逐字不变)。
    if (!dryRun) syncSlot(slot, coord)
    const persisted = dryRun ? undefined : persistNow()

    const statusOut = mainFailed
      ? 'delivery_failed'
      : (mainDry ? 'dry_run' : (res.status === 'done' ? 'ok' : res.status))
    const nextActions = []
    if (mainFailed) {
      nextActions.push('用原生 send_message 直接投递(target 写子会话的模型侧名字;不经本插件编排)')
      nextActions.push('relay action=status 看通道、subagent 树与任务板')
      if (main.fallbackFromDirect) nextActions.push('直投已回落调度者代投仍失败:确认目标子会话仍在同一棵 subagent 树里')
      if (dedupeKey !== '') nextActions.push('本次去重已回滚:同一句话可直接重发')
      nextActions.push('若目标确实未派:relay_spawn role=<角色>')
    }
    if (replyWaitPreserved) {
      // F-03:回覆没投出去 → 发起方的等待关系原样保留,必须给出路(不能静默)
      nextActions.push(`等待关系已保留:@${replyWait.role} 仍在等 @${replyWait.from} 的回覆;可重试本次回覆(同一句话可直接重发)`)
      nextActions.push(`若确认不再等:relay action=release from=${replyWait.role}(本人/协调者/主会话可释放)`)
    }
    if (dryRun) {
      nextActions.push('本次是**干跑**(noDeliver / 档案 autoDeliver=false):未写等待图、未写台账、未占熔断窗口、未建仲裁、未落盘;去掉 noDeliver 才会真正投递')
      if (res && res.status !== 'done') nextActions.push(`真实投递会被判 ${res.status}:${res.note || '见 preview'}`)
    }
    if (rootInfo.inferred && (mainFailed || dryRun)) {
      nextActions.push(`本次项目根是**推断**的(来源=${rootInfo.source});要写项目请显式传 root=<项目根>`)
    }
    // D-10:投递失败时明确"目标收不到确认指引",不回显成正常待确认。
    if (pendingAck && pendingAck.state === 'delivery_failed') {
      nextActions.push('本条 expectsAck 消息**没有送达**:目标不会收到确认指引;已记 pendingAcks[msgId]=delivery_failed,修好通道后重发')
    }
    // 回执 note 必须与真实投递一致:不能沿用 coordinator 的"已转发/升级已投"计划态文案
    const noteParts = []
    if (note) noteParts.push(note)
    if (delegatedByMain) noteParts.push(`主会话代 @${from} 记账:本次**不建立** @${from} 的等待边(它不是真正的等待者)`)
    if (mainFailed) noteParts.push(`投递失败:${failText(main)}`)
    else if (mainDry) noteParts.push((main && main.note) || '仅做编排判定,未投递')
    else if (mainDelivered) noteParts.push(res.note || '已转发,等待目标回答')
    else if (res.status === 'limit' || res.status === 'deadlock') noteParts.push(`已熔断;升级${escText}`)
    else if (res.note) noteParts.push(res.note)
    const noteOut = noteParts.filter(Boolean).join(' | ')

    const delivery = main
      ? (mainFailed
        ? {
          ok: false, via: main.via, targetId: main.targetId, reason: main.reason, code: main.code,
          ...(main.fallbackFromDirect ? { fallbackFromDirect: true, directError: main.directError } : {}),
        }
        : {
          ok: true, via: main.via, targetId: main.targetId, messageId: main.messageId,
          targetStatus: main.targetStatus, delivered: main.delivered,
          ...(main.note ? { note: main.note } : {}),
          ...(main.skipped ? { skipped: true } : {}),
          ...(main.fallbackFromDirect ? { fallbackFromDirect: true, directError: main.directError } : {}),
        })
      : null

    return {
      status: statusOut,
      root, projectRoot: root, profileId: profile.id, from, to,
      channel: channelLineFor(caller),
      coordination: res.status,
      note: noteOut,
      attempts: res.attempts,
      delivery,
      deliveries,
      // 0.3.2:受需求门约束的目标带上轮次快照(未受约束则不出现,回执形状不变)
      ...(sendRequirement || {}),
      ...(sendBypassed
        ? {
          bypassed: true,
          bypassNote: `⚠️ ${sendRequirement && sendRequirement.requirementCycle ? sendRequirement.requirementCycle.label : ''}`
            + `主会话 bypass=true:send 放行了受需求门约束的 @${to}(未确认需求/旧轮绑定;红字留痕)`,
        }
        : {}),
      replyClosed: replyClosed !== '' ? `@${replyClosed} 的等待关系已释放` : '',
      // B-04:本次按"回覆"处理(不再要求回覆者自己没在等);超时后的迟到回覆也走这里。
      replyMode: replyMode || undefined,
      replyExpired: replyExpired || undefined,
      // B-07:主会话显式 from=<角色> 的代记账 —— 不建立被代记角色的等待边。
      ...(delegatedByMain
        ? {
          delegatedByMain: String(from),
          delegatedNote: `主会话代 @${from} 记账;本次不建立 @${from} 的等待边(它不是真正的等待者)`,
        }
        : {}),
      // F-03:回覆投递失败时,**原等待边保留**的明确字段(含原 since)
      replyWaitPreserved: replyWaitPreserved
        ? { role: String(replyWait.role), waitingFor: String(replyWait.from), since: replyWait.meta.since || null }
        : undefined,
      // 干跑:真实投递成功后才闭合,这里只预告
      replyWaitWillClose: dryRun && replyWait ? String(replyWait.role) : undefined,
      dryRun: dryRun || undefined,
      // F-06:干跑时给出"将会 busy/limit/deadlock"的判定(零副作用)
      preview: dryRun && res
        ? {
          status: res.status, busyOn: res.busyOn, wouldDeadlock: res.wouldDeadlock,
          limit: res.limit, deadlockWouldClear: res.deadlockWouldClear,
          via: res.via || '', note: res.note || '',
        }
        : undefined,
      timedOut: timedOut.length > 0 ? timedOut : undefined,
      rootSource: rootInfo.source,
      rootInferred: rootInfo.inferred,
      releasedOnFailure: releasedOnFailure || undefined,
      dedupeRolledBack: dedupeRolledBack || undefined,
      windowRolledBack: windowRolledBack || undefined,
      fallbackFromDirect: main && main.fallbackFromDirect ? true : undefined,
      // D-10:显式 ack —— 回执带 msgId(目标据此 action=ack);投递失败也带,便于追溯。
      ...(pendingAck
        ? {
          expectsAck: true,
          msgId: pendingAck.msgId,
          ackState: pendingAck.state,
          ...(pendingAck.dropped > 0 ? { pendingAcksDropped: pendingAck.dropped } : {}),
        }
        : {}),
      persisted: persisted === null ? undefined : persisted,
      nextActions: nextActions.length > 0 ? nextActions : undefined,
      ...(res.status === 'limit' || res.status === 'deadlock'
        ? { arbitrationHint: arbitrateHint(from, profile.coordinator) }
        : {}),
    }
  }

  // ── kickoff ───────────────────────────────────────────────────────────────

  /**
   * 0.3.3 / 阶段1「一句话开工」的自动角色集。
   *
   * `auto=true` 且**没显式传 roles** 时,kickoff 自己决定派谁:
   *   · 需求门**未锁定**当前轮(已批准 / skipped / track / off)→ 全档角色;
   *   · 当前轮未批准 / 旧轮批准 → 只派 `[协调者]` + `arch`(若档案里有)。
   * 需求门本身**不被绕过**:被拦的角色即便进了名单,仍由 `spawnRole` 按原逻辑拒/延后;
   * 这里只是"不主动派"生产角色。显式 roles 永远优先,auto 只加回执与提示。
   */
  const AUTO_HINT_COMMON = '【自动开工】主会话已一句话启动;不要询问档案/引擎/写作用域;默认 standard/warn;批准后按阶段自动续跑(engine halt/off 可停)。'
  const AUTO_HINT_PROJECT_NEW = '新项目:从零设计/建档'
  const AUTO_HINT_PROJECT_EXISTING = '存量项目:先读 AGENTS/README/现有代码与测试,给最小改动与兼容边界'
  const AUTO_HINT_PM = '需求未确认前不要派生产角色;写完需求稿后提示主会话向用户确认。'
  const AUTO_HINT_ARCH = '需求确认前先做可并行的设计/盘点,不要等。'

  /** 项目类型探测(rt 注入;缺失/异常按 new,绝不把 kickoff 打成失败)。 */
  function projectKindOf(root) {
    let detected = null
    try {
      if (typeof rt.detectProjectKind === 'function') detected = rt.detectProjectKind(root)
    } catch { detected = null }
    const kind = detected && detected.kind === 'existing' ? 'existing' : 'new'
    const evidence = detected && Array.isArray(detected.evidence)
      ? detected.evidence.map((x) => String(x === undefined || x === null ? '' : x)).filter((x) => x !== '')
      : []
    return { kind, evidence }
  }

  /**
   * 当前需求轮是否"锁着"(auto 只派协调者+架构的判据)。
   *
   * 与 send/spawn 的门同一口径,但**只读**:`evaluateRequirement()` 的 `locked`;
   * 另外补一条 `state==='approved'` 但 `approvalCoversCycle()` 为 false(旧轮批准)
   * → 同样视为 locked —— 不让旧轮批准把生产角色带进新需求轮。
   */
  function autoGateOf(profile, root, slot) {
    let reqMode = { mode: 'enforce' }
    try { reqMode = rt.reqMode() || reqMode } catch { reqMode = { mode: 'enforce' } }
    const cycle = cycleOf(slot)
    try {
      const decision = rt.gate.evaluateRequirement(rt.store, profile, root, rt.gate.readActive(root), reqMode)
      const covered = !!(decision && decision.state === 'approved'
        && approvalCoversCycle(slot, cycle.id, { restored: decision.restored === true }))
      const locked = !!(decision && decision.locked === true) || (!!decision && decision.state === 'approved' && !covered)
      return { locked, decision, cycle, reqMode, covered }
    } catch (e) {
      // 门判定本身异常 → 保守按 locked(不主动派生产角色),绝不因探测失败绕过需求门。
      return { locked: true, decision: null, cycle, reqMode, covered: false, error: String((e && e.message) || e) }
    }
  }

  /** auto 的角色集:locked → 协调者+arch(仍按档案顺序);否则全档(都去重保序)。 */
  function autoRolesFor(profile, roleIds, locked) {
    const ids = []
    for (const raw of Array.isArray(roleIds) ? roleIds : []) {
      const id = String(raw)
      if (id !== '' && ids.indexOf(id) === -1) ids.push(id)
    }
    if (!locked) return ids
    const coord = String((profile && profile.coordinator) || '')
    const out = []
    for (const id of ids) {
      if (id !== 'arch' && id !== coord) continue
      out.push(id)
    }
    return out
  }

  /** 开工提示词追加的 hints(只有 auto=true 才传;手动 kickoff 的 prompt 保持一个字节不变)。 */
  function autoHintsFor(role, profile, projectKind) {
    const pk = projectKind || { kind: 'new', evidence: [] }
    const hints = [
      AUTO_HINT_COMMON,
      pk.kind === 'existing' ? AUTO_HINT_PROJECT_EXISTING : AUTO_HINT_PROJECT_NEW,
    ]
    const coord = String((profile && profile.coordinator) || '')
    if (role === 'pm' || (coord !== '' && role === coord)) hints.push(AUTO_HINT_PM)
    if (role === 'arch') hints.push(AUTO_HINT_ARCH)
    return hints
  }

  /**
   * 0.4.0 / 阶段2:kickoff auto **成功开工后**启动自动续跑。
   *
   * 只在"至少一个角色成功(spawned/skipped)"之后调用(调用方保证)—— 全失败的开工不能
   * 留下一个 running 的引擎去空转。判定口径与 `engineAutoFlowOptIn` 共用 `autoFlowGate`:
   * **不需要** `.active engine=on`,但 `profile.engine===false` / `.active off` /
   * `.active unreadable` 一票否决(否决时返回 `{started:false, disabled}` 只回原因)。
   *
   * 启动动作 = 新起跑 autoFlow(`halted=false`、tick 观测清零)+ 引擎 running
   * (重置预算、清暂停、`optIn='autoFlow'`)。**不写任何文件**(`.active` 一个字节不动)。
   *
   * @returns {{started:boolean, disabled:{reason:string,note:string}|null}}
   */
  function armAutoFlowOnKickoff(slot, profile, active, goalText, cycle) {
    const gate = autoFlowGate(active, profile)
    if (!gate.ok) return { started: false, disabled: { reason: gate.reason, note: gate.note } }
    const now = makeTS()
    startAutoFlow(slot, { goal: goalText, goalDigest: cycle && cycle.goalDigest ? cycle.goalDigest : '', now })
    const engine = normalizeEngine(slot.engine)
    engine.state = 'running'
    engine.enabledAt = now
    engine.updatedAt = now
    engine.lastStepAt = '' // 新起跑:清节流时间戳,下一次 tick 立刻可跑
    engine.lastAction = 'autoFlow:start'
    engine.lastError = ''
    engine.pausedReason = ''
    engine.pausedRoles = []
    engine.pendingRequirement = null
    // D-24:新起跑重置本会话预算(历史在台账里)
    engine.rounds = 0
    engine.actions = 0
    engine.spawns = 0
    engine.failures = 0
    engine.optIn = 'autoFlow'
    slot.engine = engine
    return { started: true, disabled: null }
  }

  /** 自动开工的回执文案(阶段2:批准后由引擎自动续跑;**不会**自动 approve/bypass)。 */
  function autoNoteLine(autoState, profile, autoFlowInfo) {
    if (!autoState) return ''
    const flowOff = autoFlowInfo && autoFlowInfo.disabled
      ? `\n▪ 自动续跑**未开启**(${autoFlowInfo.disabled.reason}:${autoFlowInfo.disabled.note}) —— 审批/开工照常,但引擎不会自动推进`
      : ''
    if (autoState.mode === 'gate') {
      const roles = Array.isArray(autoState.roles) && autoState.roles.length > 0
        ? autoState.roles.map((r) => `@${r}`).join('/')
        : `@${String((profile && profile.coordinator) || '')}`
      return `\n▪ 当前是**自动开工**(auto=true):需求未批准,本次只派 ${roles};`
        + '批准后自动续跑(engine tick)按阶段继续派生产角色 —— 引擎**不会** approve/bypass。'
        + flowOff
    }
    if (autoState.mode === 'continue') {
      return '\n▪ 当前是**自动开工**(auto=true):当前轮需求已批准/已放行,本次派全档角色;'
        + '之后由引擎按阶段自动续跑(engine halt/off 可停)。'
        + flowOff
    }
    return '\n▪ 当前是**自动开工**(auto=true):显式 roles 优先,本次按 roles 派发;'
      + '需求未批准时不会自动加派生产角色;之后由引擎按阶段自动续跑。'
      + flowOff
  }

  /**
   * 一句话开工:确保激活 → 按 `profile.kickoffRoles`(或显式 `roles`)派角色(**协调者先**)
   * → 回初始 `流程状态.md` 全文。
   * 幂等:已登记的角色 `skipped`;已有状态文档时**不覆盖**,回 `existingState`。
   */
  async function actionKickoff(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const callerRole = (() => {
      try {
        const hit = rt.roles.roleSlotOfAgent(rt.store, caller)
        return hit && String(hit.root) === String(root) ? String(hit.role || '') : ''
      } catch { return '' }
    })()
    const kickoffAllowed = (rt.isRuntimeRoot && rt.isRuntimeRoot(caller) === true) || callerRole === profile.coordinator
    if (!kickoffAllowed) {
      return {
        status: 'kickoff_denied', root, projectRoot: root, profileId: profile.id, callerRole,
        note: `kickoff 会一次派齐全档角色,只有协调者 @${profile.coordinator} 或主会话能调用;@${callerRole || '(未登记角色)'} 请把需求发给协调者。`,
        nextActions: [`relay action=send to=${profile.coordinator} msg="<一句话需求>"`, '主会话也可以直接 kickoff'],
      }
    }
    const active = rt.gate.readActive(root)
    if (active.off) {
      return {
        status: 'inactive', root, profileId: profile.id,
        // 0.4.0:auto 请求也要如实回"自动续跑为什么没启动"(off 是一票否决,连派角色都拒绝)
        ...(a.auto === true
          ? { autoFlowDisabled: { reason: 'active_off', note: `${ACTIVE_REL} 写了 off(项目被显式关闭):自动续跑不会启动` } }
          : {}),
        note: `${ACTIVE_REL} 写了 off —— kickoff 直接拒绝(off 是一票否决,压过一切来源)`,
      }
    }
    // F-16a:归档只是"成功收口"标记,kickoff 是显式重新开工 → 清掉归档标记。
    // B-09:但只有**至少一个角色成功**(spawned/skipped)才清 —— 全失败时状态必须保持原样。
    const wasArchived = String(slot.archivedAt || '')

    /**
     * 0.3.2 需求轮次(必须在逐个派角色**之前**):
     *   · goal 非空且指纹与当前轮不同 → 开新轮(清空旧批准,旧角色不能接新活);
     *   · 同一个 goal(重试/补派)不新开;goal 为空不新开。
     * 门判定在 `spawnRole` 里读 `slot.requirementCycle` —— 这里先落内存。
     */
    const goalText = String(a.goal === undefined || a.goal === null ? '' : a.goal)
    const cycleChange = goalText.trim() === '' ? null : ensureRequirementCycle(slot, goalText)
    const cycleNow = cycleOf(slot)
    const cycleFields = {
      cycle: cycleNow.id,
      ...(cycleChange && cycleChange.changed
        ? { requirementCycle: { id: cycleChange.id, changed: true, goalDigest: cycleChange.goalDigest } }
        : {}),
    }
    const cycleNote = cycleChange && cycleChange.changed
      ? `\n▪ 需求轮次:${cycleLabel(cycleNow)}(goal 指纹已更新;旧轮批准作废,需重新确认)`
      : ''

    // D-6 / §5.2:默认派发范围由档案 `profile.kickoffRoles` 决定 —— 内置档案不写这个键
    // (= coordinator,只派协调者);自定义档写 'all' 或角色数组可恢复旧行为。
    // 显式 roles 永远优先;roles=['all'] 的语义保持不变。
    //
    // 0.3.3 / 阶段1:`auto=true` 且**未显式传 roles** 时,上面的默认范围改由需求门判:
    // 当前轮未批准/旧轮批准 → 只派 [协调者]+arch;已批准/skipped/track/off → 全档。
    // 显式 roles + auto 完全按现有逻辑(auto 只补回执/提示)。
    const roleIds = profile.roles.map((r) => r.id)
    const kickoffDefault = normalizeKickoffRoles(profile.kickoffRoles, roleIds, profile.coordinator)
    const explicitRoles = Array.isArray(a.roles)
      ? a.roles.map(String)
      : (a.roles === undefined || a.roles === null || String(a.roles).trim() === '' ? [] : [String(a.roles)])
    const allWanted = explicitRoles.some((r) => r === 'all' || r === '*')
    const autoOn = a.auto === true
    /**
     * `auto` 的三种模式:
     *   · `gate`     —— 当前轮需求未批准(含旧轮批准/批准不覆盖当前轮):只派协调者+arch;
     *   · `continue` —— 当前轮已批准 / approval=skip / track / off:派全档;
     *   · `explicit` —— 调用方显式给了 roles:按现有逻辑派,auto 不改范围。
     * 门判定在 `ensureRequirementCycle()` **之后**做 —— 新 goal 已开新轮时,旧批准不会被读成"已批准"。
     */
    const autoState = autoOn
      ? (() => {
        const projectKind = projectKindOf(root)
        if (explicitRoles.length > 0) return { mode: 'explicit', roles: null, projectKind }
        const gate = autoGateOf(profile, root, slot)
        return {
          mode: gate.locked ? 'gate' : 'continue',
          roles: autoRolesFor(profile, roleIds, gate.locked),
          projectKind,
          gateLocked: gate.locked,
        }
      })()
      : null
    const autoRequested = autoState && Array.isArray(autoState.roles) ? autoState.roles.slice() : null
    const requested = allWanted
      ? roleIds.slice()
      : (explicitRoles.length > 0 ? explicitRoles.filter((r) => roleIds.indexOf(r) !== -1) : (autoRequested || kickoffDefault.roles.slice()))
    const wanted = requested.slice()
    let coordinatorAdded = false
    if (wanted.indexOf(profile.coordinator) === -1) { wanted.unshift(profile.coordinator); coordinatorAdded = true } else if (autoRequested !== null && wanted.indexOf(profile.coordinator) > 0) {
      // auto 口径要求协调者在前(档案顺序里它不一定第一);只在 auto 生效,手动 kickoff 不动。
      wanted.splice(wanted.indexOf(profile.coordinator), 1)
      wanted.unshift(profile.coordinator)
    }
    const rolesDefaulted = explicitRoles.length === 0
    const kickoffDefaults = rolesDefaulted
      ? {
        kickoffRolesMode: kickoffDefault.mode,
        ...(kickoffDefault.raw !== '' ? { kickoffRolesInvalid: kickoffDefault.raw } : {}),
      }
      : {}
    /**
     * 0.3.3 自动开工回执字段(只有 auto=true 才出现;手动 kickoff 的回执形状不变):
     * `auto:true` / `autoMode` / `autoRoles` / `projectKind:{kind,evidence}`。
     * 显式 roles 时 `autoMode:'explicit'`、`autoRoles` 就是最终派发名单(便于复核"没说谎")。
     */
    const autoFields = autoState
      ? {
        auto: true,
        autoMode: autoState.mode,
        autoRoles: wanted.slice(),
        projectKind: { kind: autoState.projectKind.kind, evidence: autoState.projectKind.evidence.slice() },
      }
      : {}

    const spawned = []
    const skipped = []
    const failed = []
    const deferred = []
    /**
     * F-02:`kickoff` 与 `relay_spawn` 走**同一条**派角色链路(`rt.spawn` → `spawnRole`),
     * 需求确认门的主会话放行判定(`requirementEntryDecision`)也就在那条链路里。
     * 这里只做**汇总留痕**:把每个"主会话放行未确认需求"的角色收成 `bypassed:string[]`,
     * 不在 kickoff 层另造一套门判断 —— 台账一笔已由 `spawnRole` 写。
     */
    const bypassed = []
    let bypassNote = ''
    let unknownProfile
    for (const role of wanted) {
      // 0.3.3:只有 auto=true 才追加 hints;手动 kickoff 仍按旧签名调用(第 4 参 undefined)。
      const hints = autoState ? autoHintsFor(role, profile, autoState.projectKind) : undefined
      const r = await rt.spawn({ a: { role, prompt: rt.kickoffPrompt(role, a.goal, profile, hints), profile: a.profile, force: a.force, provider: a.provider, bypass: a.bypass === true }, exec, root, role })
      if (r.unknownProfile) unknownProfile = r.unknownProfile
      if (r.bypassed === true) {
        bypassed.push(String(role))
        if (bypassNote === '') bypassNote = String(r.bypassNote || '')
      }
      if (r.status === 'spawned') spawned.push({ role, agentId: r.agentId, subagentName: r.subagentName, taskBoard: r.taskBoard })
      else if (r.status === 'exists') skipped.push({ role, agentId: r.agentId, note: r.note })
      else if (r.status === 'deferred') deferred.push({ role, state: r.requirement && r.requirement.state })
      else failed.push({ role, status: r.status, note: r.note })
    }

    const stateRel = rt.gate.stateFilePath(profile, a.stateName, active)
    const existing = rt.readMaybe(stateRel, root)
    const anyRoleOk = spawned.length > 0 || skipped.length > 0
    // B-09:**没有任何角色成功**(失败或被门拦下)→ 不改任何状态:
    // 不激活、不清归档、不写初始文档、不落盘。
    if (!anyRoleOk) {
      const allDeferred = failed.length === 0 && deferred.length > 0
      const autoFlowDisabled = autoOn
        ? { reason: 'no_role_succeeded', note: '本次没有任何角色成功(spawned/skipped),自动续跑未启动' }
        : null
      return {
        status: allDeferred ? 'deferred' : 'failed', root, projectRoot: root, profileId: profile.id,
        spawned, skipped, failed, deferred, coordinatorAdded,
        rolesDefaulted,
        ...kickoffDefaults,
        ...cycleFields,
        ...autoFields,
        ...(autoFlowDisabled ? { autoFlowDisabled } : {}),
        bypassed,
        ...(bypassNote !== '' ? { bypassNote } : {}),
        stateFile: stateRel,
        channel: channelLineFor(),
        rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
        archivedAt: wasArchived || undefined,
        persisted: undefined,
        note: (allDeferred
          ? `kickoff 派出的角色**全部被需求确认门拦下**(不是失败):本次没有可开工的角色,`
            + '因此**不激活项目、不写状态文档**。先确认需求(登记/ approval=skip)后重试。'
          : `⚠️ kickoff **失败**:没有任何角色成功派出(见 failed)${wasArchived !== '' ? `;归档标记 ${wasArchived} 保留,未清除` : ''}。`
            + '本次**没有**激活项目、没有写状态文档、没有改插件状态 —— 修好 provider/权限后重试。')
          + `\n▪ 需求轮次:${cycleLabel(cycleNow)}` + cycleNote
          + autoNoteLine(autoState, profile, autoFlowDisabled ? { disabled: autoFlowDisabled } : null),
      }
    }

    /**
     * 0.4.0 / 阶段2:auto 开工**成功**后启动自动续跑(没有 `.active engine=on` 也允许,
     * 但 profile.engine=false / .active off / unreadable 仍一票否决)。手动 kickoff 不走这里。
     */
    const autoFlowInfo = autoOn ? armAutoFlowOnKickoff(slot, profile, active, goalText, cycleNow) : null
    const autoFlowFields = autoFlowInfo
      ? (autoFlowInfo.started
        ? { autoFlow: { enabled: true, engine: 'running', note: '批准后自动续跑;engine halt/off 可停' } }
        : { autoFlowDisabled: autoFlowInfo.disabled })
      : {}

    if (wasArchived !== '') delete slot.archivedAt
    rt.markActive(root, 'kickoff')
    syncSlot(slot, coordinatorFor(root, profile))
    const persisted = persistNow()
    const channel = channelLineFor()

    const goal = String(a.goal || '')
    const archivedNote = wasArchived !== '' ? `\n▪ 已清除归档标记(${wasArchived}),本次是重新开工` : ''
    if (existing.exists) {
      return {
        status: 'existingState', root, projectRoot: root, profileId: profile.id,
        spawned, skipped, failed, deferred, coordinatorAdded,
        rolesDefaulted,
        ...kickoffDefaults,
        ...cycleFields,
        ...autoFields,
        ...autoFlowFields,
        // F-02:主会话在需求未确认时放行了哪些生产角色(留痕;空数组=没有放行)
        bypassed,
        ...(bypassNote !== '' ? { bypassNote } : {}),
        stateFile: stateRel, existingState: true,
        channel,
        rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
        reactivated: wasArchived !== '' || undefined,
        wasArchived: wasArchived || undefined,
        persisted: persisted === null ? undefined : persisted,
        note: `已存在 ${stateRel} —— **不覆盖**。先 workflow_state action=load 读回来再决定怎么改`
          + `\n▪ 开工提醒:${SHARED_SERVICE_REMINDER}${archivedNote}`
          + `\n▪ 需求轮次:${cycleLabel(cycleNow)}` + cycleNote
          + autoNoteLine(autoState, profile, autoFlowInfo),
        ...(unknownProfile ? { unknownProfile } : {}),
      }
    }
    const doc = rt.renderInitialState(profile, root, goal)
    const wr = rt.writeWorkspace ? await rt.writeWorkspace(root, stateRel, doc, exec) : { ok: false, code: 'NO_WRITER', reason: '写入口未就绪' }
    return {
      status: 'ok', root, projectRoot: root, profileId: profile.id,
      spawned, skipped, failed, deferred, coordinatorAdded,
      rolesDefaulted,
      ...kickoffDefaults,
      ...cycleFields,
      ...autoFields,
      ...autoFlowFields,
      // F-02:主会话在需求未确认时放行了哪些生产角色(留痕;空数组=没有放行)
      bypassed,
      ...(bypassNote !== '' ? { bypassNote } : {}),
      stateFile: stateRel,
      channel,
      rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
      reactivated: wasArchived !== '' || undefined,
      wasArchived: wasArchived || undefined,
      persisted: persisted === null ? undefined : persisted,
      written: wr.ok === true,
      ...(wr.ok ? {} : { documentText: doc, writeTo: stateRel, writeError: `${wr.code || ''}${wr.reason ? `:${wr.reason}` : ''}` }),
      note: `已派 ${spawned.length} 个 / 跳过 ${skipped.length} 个`
        + (deferred.length > 0 ? ` / 被需求门拦下 ${deferred.length} 个(**不是失败**)` : '')
        + (failed.length > 0 ? ` / 失败 ${failed.length} 个` : '')
        + (wr.ok
          ? `;初始状态文档已由插件写入 ${stateRel}`
          : `;插件落盘失败(${wr.reason || wr.code || '未知'}),把 documentText(正文,不带 BEGIN/END)write 到 ${stateRel}`)
        + `\n▪ 开工提醒:${SHARED_SERVICE_REMINDER}${archivedNote}`
        + `\n▪ 需求轮次:${cycleLabel(cycleNow)}` + cycleNote
        + autoNoteLine(autoState, profile, autoFlowInfo),
      ...(unknownProfile ? { unknownProfile } : {}),
    }
  }

  // ── status ────────────────────────────────────────────────────────────────

  /** 1.5s 超时,避免 listDescendants 把 status 面板挂死。 */
  function withTimeoutMs(promise, ms) {
    let timer = null
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
      Promise.resolve(promise).then(
        (v) => { if (timer) clearTimeout(timer); resolve(v) },
        (e) => { if (timer) clearTimeout(timer); reject(e) },
      )
    })
  }

  /** 当前 subagent 树的紧凑投影(读不到就如实说,不冒充空树)。 */
  async function subagentTreeSummary(rootAgent) {
    const sub = rt.subagentsSvc()
    if (!rootAgent || !sub || typeof sub.listDescendants !== 'function') {
      return { available: false, count: 0, rows: [], reason: '宿主没有 subagents.listDescendants' }
    }
    try {
      const rows = await withTimeoutMs(sub.listDescendants(String(rootAgent.id || '')), 1500)
      const list = Array.isArray(rows) ? rows : []
      return {
        available: true,
        rootId: String(rootAgent.id || ''),
        count: list.filter((r) => r && String(r.kind) === 'child').length,
        rows: list.map((r) => ({
          kind: String(r.kind || ''),
          id: String(r.id || ''),
          name: String(r.name || ''),
          label: String(r.label || ''),
          activity: String(r.activity || ''),
          depth: Number(r.depth) || 0,
          path: String(r.path || ''),
          reason: String(r.reason || ''),
        })),
      }
    } catch (e) {
      return { available: true, count: 0, rows: [], reason: String((e && e.message) || e) }
    }
  }

  // ── help(WP-16:不依赖其它状态的一页示例) ─────────────────────────────────

  const HELP_ROWS = [
    { action: 'send', example: 'relay action=send to=be msg="问题+需要的结论";from 可省(按登记身份);expectsAck=true 要求目标确认' },
    { action: 'ack', example: 'relay action=ack msgId=<send 回执里的 id>(目标确认;处理完 state=done)' },
    { action: 'task', example: 'relay action=task taskId=<id> taskStatus=completed(手动标完成;reopened=重开;协调者/主会话)' },
    { action: 'kickoff', example: 'relay action=kickoff goal="一句话需求"(goal 指纹变化=新需求轮次、旧批准作废;默认按档案 kickoffRoles;内置=只派协调者)'
      + '\n  relay action=kickoff goal="…" auto=true # 一句话开工:批准后自动续跑(engine halt/off 可停)' },
    { action: 'status', example: 'relay action=status(协调面:通道/等待/台账;需求确认带第 N 轮;verbose=true 全量)' },
    { action: 'release', example: 'relay action=release from=be(释放某角色等待;本人/协调者/主会话)' },
    { action: 'cleanup', example: 'relay action=cleanup(只清已超时等待;status 只读不自动清)' },
    { action: 'arbitrate', example: 'relay action=arbitrate(drain=true 才取出;limit=20 分页)' },
    { action: 'profile', example: 'relay action=profile profile=review(切档案;或省略看清单)' },
    { action: 'ledger', example: 'relay action=ledger(直写协作台账;sinceSeq=42 取增量)' },
    { action: 'providers', example: 'relay action=providers(列出 subagent provider)' },
    { action: 'presets', example: 'relay action=presets(列出预设行)' },
    { action: 'deactivate', example: 'relay action=deactivate(撤销开工+抑制;协调者/主会话)' },
    { action: 'archive', example: 'relay action=archive(成功收口:send 拒收;kickoff 可重开)' },
    { action: 'engine', example: 'relay action=engine engineState=status|on|off|halt|step(自动流程引擎;status 只读,其余仅协调者/主会话;autoFlow 自动续跑不需 engine=on,halt/off 可停)' },
  ]

  /**
   * `action=help`:**不解析项目根/档案/激活门** —— 用户/模型在什么状态下都能查。
   * 每个 action 一行示例(15 个;help 本身不占一行),连同 help 共 16 个 action。
   */
  function actionHelp() {
    return {
      status: 'help', action: 'help', ok: true,
      examples: HELP_ROWS.map((r) => Object.assign({}, r)),
      actions: HELP_ROWS.map((r) => r.action),
      note: `relay 共 ${HELP_ROWS.length + 1} 个 action(help 自身不占示例行);从上往下是常用顺序。项目面(门/阶段/待办)用 workflow_state action=status。`,
      nextActions: ['relay action=status 看当前通道/等待/台账', 'workflow_state action=status 看项目门/阶段/待办'],
    }
  }

  /**
   * M-08:绑定表里指向"宿主已不认识的 agent"的陈旧条目。只在能确认缺失时才报
   * (agents 服务缺失/读取抛错一律不误报);重新派活会自动重绑。
   */
  function staleBindingsOf(slot) {
    const out = []
    const a = rt.agentsSvc && rt.agentsSvc()
    if (!a || typeof a.get !== 'function') return out
    const bindings = slot && slot.roleAgents && typeof slot.roleAgents === 'object' ? slot.roleAgents : {}
    for (const role of Object.keys(bindings)) {
      const rec = bindings[role] || {}
      const id = String(rec.agentId || '')
      if (id === '') continue
      let live = null
      try { live = !!a.get(id) } catch { live = null }
      if (live === false) out.push({ role, agentId: id, name: String(rec.memberName || ''), at: String(rec.at || '') })
    }
    return out
  }

  async function actionStatus(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const coord = coordinatorFor(root, profile)
    // status **只读**:不释放超时/不写槽/不落盘。超时清理改由 relay action=cleanup 显式执行。
    const active = rt.gate.readActive(root)
    const gate = rt.gate.gateStateOf(root, rt.store, profile)
    /**
     * 0.3.1 / D-26:status 的只读写隔离快照 —— 生效档位(项目级覆盖档案)与当前
     * **未过期**的单写者租约;过期的租约不再显示(守卫按无租约处理)。
     */
    const writeIsolationMode = effectiveWriteIsolation(profile, active)
    const leaseNow = activeWriteLease(slot.writeLease, Date.now())

    const channelLine = channelLineFor()
    const rootAgent = (rt.rootAgentOf && rt.rootAgentOf(caller)) || rt.agentOf(rt.schedulerIdOf(caller)) || (caller && rt.isRuntimeRoot(caller) ? caller : null)
    const tree = await subagentTreeSummary(rootAgent)
    const taskBoard = rt.teamBoard && typeof rt.teamBoard.summary === 'function'
      ? rt.teamBoard.summary(rootAgent)
      : { enabled: false, reason: '任务板模块未就绪', total: 0, pending: 0, inProgress: 0, completed: 0, ready: 0, tasks: [] }

    const reqMode = rt.reqMode()
    const reqDecision = rt.gate.evaluateRequirement(rt.store, profile, root, active, reqMode)
    const reqCycle = cycleOf(slot)
    const reqCycleId = reqCycle.id
    const reqCycleApproved = reqDecision.state === 'approved'
      && approvalCoversCycle(slot, reqCycleId, { restored: reqDecision.restored === true })
    const requirementCycle = {
      id: reqCycleId,
      label: cycleLabel(reqCycle),
      approved: reqCycleApproved,
      approvedDigest: reqCycleApproved
        ? String((slot.requirement && slot.requirement.digest) || reqCycle.approvedDigest || '')
        : '',
    }
    const rootActive = rt.gate.isActive(root, rt.store, profile)
    const timeout = waitTimeoutMs(profile)
    // D-15:ack TTL 只用于提醒(默认 30 分钟;档案 relay.ackTtlMs 可覆盖)。
    const ackTtlMs = ackTtlMsOf(profile)
    const waiting = {}
    for (const k of Object.keys(coord.waiting)) {
      const meta = coord.waitMeta[k] || {}
      const sinceNum = Number(meta.since)
      const ageMs = sinceNum > 0 ? Date.now() - sinceNum : null
      // B-17:since<=0 的边会被 releaseTimedOut 按 fail-safe 释放,status 也要标出来
      const expired = !(sinceNum > 0) || (ageMs !== null && ageMs > timeout)
      waiting[k] = {
        to: coord.waiting[k],
        since: meta.ts || '',
        ageSec: ageMs === null ? null : Math.round(ageMs / 1000),
        ...(meta.legacy === true ? { legacy: true } : {}),
        ...(expired ? { expired: true, timeoutSec: Math.round(timeout / 1000) } : {}),
      }
    }
    /**
     * A-01 / M-07:status 做**只读**全图扫描。`checkDeadlock` 只在新建边时触发,
     * 跨进程合并出的环可能无症状存活;这里只报告 `waitCycles`/`suspectedDeadlock`,
     * **不释放、不写盘**,出路交给 `release`/`cleanup`。
     */
    const waitCycles = findWaitCycles(coord.waiting)
    /**
     * 0.3.2:需求确认文案带**当前轮次**;若门判 approved 但批准属于旧轮,按
     * `cycleChangedText` 说清"旧轮批准已失效"(不能显示成已登记)。
     */
    const reqView = (() => {
      const mismatch = reqDecision.state === 'approved' && !reqCycleApproved
      if (mismatch) {
        return `${cycleLabel(reqCycle)} | ${cycleChangedText({
          cycleId: reqCycleId,
          digestWas: String((reqDecision.approval && reqDecision.approval.digest) || ''),
          digestNow: String((reqDecision.doc && reqDecision.doc.digest) || reqDecision.digestNow || ''),
        })}`
      }
      return `${cycleLabel(reqCycle)} | ${requirementStateText({
        state: reqDecision.state, mode: reqMode.mode, raw: reqMode.raw, rawKnown: reqMode.known,
        docPath: rt.gate.requirementFilePath(profile), docChars: reqDecision.doc ? reqDecision.doc.chars : 0,
        approval: reqDecision.approval, digestWas: reqDecision.digestWas, digestNow: reqDecision.digestNow,
        gatedRoles: rt.gate.gatedRoles(profile),
      })}`
    })()

    const skillView = rt.skills.roleSkillsView(rt.cwdOf(caller) || root)
    // apiSkillView(active):传 root 的激活态,让"已注册但隐藏(未激活)"能如实显示
    const apiView = rt.skills.apiSkillView(rootActive)
    const contractWarnings = typeof rt.contractWarnings === 'function' ? rt.contractWarnings() : []
    const worktreeRel = rt.gate.ledgerFilePath(profile)
    const ledgerFile = rt.readMaybe(worktreeRel, root)
    const gateWarns = gateWarningsFor(root)

    const shared = {
      status: 'ok', root, projectRoot: root, rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
      profileId: profile.id, profiles: Object.keys(resolved.table || {}),
      version: rt.version,
      versions: rt.versionState(),
      channel: channelLine,
      mainAddress: 'lead',
      tree: { available: tree.available, count: tree.count, reason: tree.reason || undefined },
      taskBoard: {
        enabled: taskBoard.enabled, reason: taskBoard.reason || undefined,
        ...(taskBoard.error ? { error: String(taskBoard.error) } : {}),
        total: taskBoard.total, pending: taskBoard.pending,
        inProgress: taskBoard.inProgress, completed: taskBoard.completed, ready: taskBoard.ready,
      },
      gate, active: rootActive,
      gateSource: gate,
      gateWarnings: gateWarns.length > 0 ? gateWarns : undefined,
      contractWarnings: contractWarnings.length > 0 ? contractWarnings : undefined,
      suppressed: rt.gate.isSuppressed(rt.store, root),
      archivedAt: slot.archivedAt ? String(slot.archivedAt) : undefined,
      writeIsolation: {
        mode: writeIsolationMode,
        lease: leaseNow ? { role: String(leaseNow.role || ''), expiresAt: String(leaseNow.expiresAt || '') } : null,
      },
      /**
       * 0.4.0 / 阶段2:自动续跑摘要(与 `workflow_state action=status` 同源字段)。
       * 记录里是 enabled/halted/goal + 预算;optIn 说明为什么放行/不放行。只读。
       */
      autoFlow: autoFlowSnapshot(slot, active, profile),
      waiting,
      // A-01 / M-07:只读图扫描结果(有环才给字段;含 legacy 标记的旧边见 waiting[].legacy)
      waitCycles: waitCycles.length > 0 ? waitCycles : undefined,
      suspectedDeadlock: waitCycles.length > 0 ? true : undefined,
      // M-10:熔断阈值来自档案 relay.limit(默认 8 / review 12),不是写死的惩罚
      relayWindow: { limit: profile.relay.limit, windowMs: profile.relay.windowMs },
      arbitration: slot.arbitration.length,
      arbitrationDropped: slot.arbitrationDropped || 0,
      // D-10:显式 ack 的只读摘要(未确认/已确认/已处理 + 最多 10 行;status 不改状态)
      // D-15:超过 TTL 的 sent 行带 overdue(只提醒)
      pendingAcks: pendingAcksView(slot, ackTtlMs),
      ledgerRows: Array.isArray(slot.ledger) ? slot.ledger.length : 0,
      ledgerFileExists: ledgerFile.exists === true,
      ledgerRel: worktreeRel,
      requirement: reqView,
      requirementCycle,
      store: {
        path: rt.store.statePath(), enabled: rt.store.enabled,
        ok: rt.store.health.ok, blocked: rt.store.health.blocked, error: rt.store.health.error,
        bytes: rt.store.health.lastWriteBytes, warnBytes: rt.store.warnBytes,
        sweptLockTemps: rt.store.health.sweptLockTemps || 0,
        // P2-20:字节数与告警阈值一起回,渲染层据此告警(避免"可写"被读成"健康")
        warn: Number(rt.store.warnBytes || 0) > 0 && Number(rt.store.health.lastWriteBytes || 0) >= Number(rt.store.warnBytes || 0),
      },
      // B-24/A-06:profiles.json 解析失败/字段非法在 relay status 也可见(与 workflow_state action=status 同源)。
      profilesHealth: (() => {
        try { return typeof rt.profileDiagnostics === 'function' ? rt.profileDiagnostics() : undefined } catch { return undefined }
      })(),
      // M-08:绑定悬空(宿主已不认识该 agent)—— 重新派活会自动重绑,不需要先 force
      ...(() => {
        const stale = staleBindingsOf(slot)
        return stale.length > 0 ? { staleBindings: stale } : {}
      })(),
      /**
       * E-05/Q-06:失败面聚合。任何一段失败都要在 status 里看得见,不能是"0 条/正常"。
       */
      health: {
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
            return d ? { ok: d.ok !== false, error: String(d.error || ''), invalid: Array.isArray(d.invalid) ? d.invalid.length : 0 } : { ok: true, error: '', invalid: 0 }
          } catch (e) { return { ok: false, error: String((e && e.message) || e), invalid: 0 } }
        })(),
        team: (() => {
          try {
            const tb = rt.teamBoard
            if (!tb || typeof tb.health !== 'function') return { ok: true, enabled: false, error: '' }
            const h = tb.health(rootAgent) || {}
            return { ok: !h.lastError, enabled: h.enabled === true, error: String(h.lastError || ''), listFailures: Number(h.listFailures || 0) }
          } catch (e) { return { ok: false, enabled: false, error: String((e && e.message) || e) } }
        })(),
        skills: (() => {
          try {
            const registered = typeof rt.skillsRegistered === 'function' ? rt.skillsRegistered() === true : true
            return {
              ok: registered,
              registered,
              error: registered ? '' : '随包技能未注册:宿主 skills.registerProvider 缺失或注册抛错(查启动日志)',
            }
          } catch (e) { return { ok: false, registered: false, error: String((e && e.message) || e) } }
        })(),
      },
    }
    // S10:默认只回"结论 + 关键告警 + 等待/绑定摘要 + nextActions";verbose=true 才出全量
    if (boolTrue(a.verbose)) {
      return Object.assign(shared, {
        suppressedAll: Object.keys(rt.store.state.presetSuppressed),
        projectRoleNames: slot.subagentNames || slot.teamNames || {},
        subagentTree: tree.rows,
        taskBoardTasks: taskBoard.tasks,
        roleAgents: slot.roleAgents || {},
        enteredRoles: slot.enteredRoles || {},
        skillLine: skillView.text,
        apiSkillLine: apiView.text,
        presetLine: rt.presetLine(),
        stats: { project: slot.stats, activity: rt.activity, lifetime: rt.store.state.lifetime },
        // 与 `workflow_state action=status` **同源**:都回结构化 payload(渲染用 `.view`)——
        // 一处回字符串、一处回对象的话,调用方按同一字段名取到的类型会不同。
        presetAuto: rt.presetAutoPayload(),
      })
    }
    const briefActions = []
    if (waitCycles.length > 0) {
      briefActions.push(`⚠️ 疑似死锁(只读图扫描,未自动释放):${waitCycles.map((cyc) => `${cyc.map((r) => `@${r}`).join('→')}→@${cyc[0]}`).join(' ')};用 relay action=release from=<角色> 逐个释放,或 relay action=cleanup 清超时`)
    }
    if (slot.archivedAt) briefActions.push('本项目已归档:relay action=kickoff 重新开工(会清除归档标记)')
    if (shared.suppressed) briefActions.push('本项目被用户 deactivate 过:relay action=kickoff 重新开工才会解除抑制')
    const waitKeys = Object.keys(waiting)
    if (waitKeys.length > 0) briefActions.push(`等待图 ${waitKeys.length} 条:relay action=release from=<角色> 释放;verbose=true 看详情`)
    const expiredKeys = waitKeys.filter((k) => waiting[k] && waiting[k].expired === true)
    if (expiredKeys.length > 0) {
      briefActions.push(`⚠️ ${expiredKeys.map((k) => `@${k}`).join(' ')} 的等待已超时;relay action=cleanup 显式释放(status 只读,不会自动改)`)
    }
    if (slot.arbitration.length > 0) briefActions.push(`仲裁队列 ${slot.arbitration.length} 条:relay action=arbitrate 先 peek,drain=true 取(可 limit 分页)`)
    // D-10:未确认/投递失败要在 brief 的"下一步"里露头(否则 pendingAcks 只是藏起来的字段)
    const pendingView = shared.pendingAcks
    // D-15:超 TTL 的待确认只提醒(不自动改状态、不重发)
    if (pendingView && pendingView.overdue > 0) {
      briefActions.push(`⚠️ ${pendingView.overdue} 条待确认已超过 ${ackTtlMinutes(pendingView.ttlMs)} 分钟未确认(仅提醒,不自动改状态/不重发):relay action=status verbose=true 看是哪些`)
    }
    if (pendingView && pendingView.sent > 0) {
      briefActions.push(`有 ${pendingView.sent} 条消息等目标确认:目标用 relay action=ack msgId=<id>(处理完加 state=done);status 复查`)
    }
    if (pendingView && pendingView.failed > 0) {
      briefActions.push(`⚠️ ${pendingView.failed} 条 expectsAck 消息投递失败(未送达):修好通道后重发,别当已确认`)
    }
    if (Array.isArray(shared.staleBindings) && shared.staleBindings.length > 0) {
      briefActions.push(`⚠️ ${shared.staleBindings.map((s) => `@${s.role}`).join('/')} 的绑定已悬空(宿主不认识该 agent):直接重新 relay_spawn 会自动重绑,不需要先 force`)
    }
    if (taskBoard.enabled && taskBoard.ready > 0) briefActions.push(`任务板有 ${taskBoard.ready} 条 ready:team_task_list 看,角色自己 claim/complete`)
    if (shared.gateWarnings && shared.gateWarnings.length > 0) briefActions.push(`修 ${ACTIVE_REL} 里无法识别的行(见 ⚠️),改完 status 复查`)
    if (briefActions.length === 0) briefActions.push('细节用 verbose=true;协作台账用 relay action=ledger')
    return Object.assign(shared, {
      brief: true,
      roleAgents: slot.roleAgents || {},
      projectRoleNames: slot.subagentNames || slot.teamNames || {},
      nextActions: briefActions.slice(0, 4),
    })
  }

  // ── WP-24/25 自动流程引擎:控制面(D-25)+ 事件驱动(不用后台定时器) ───────

  /**
   * **in-memory busy**:`tools/post-execute` 里每次工具调用都会触发 `engineTick`;
   * 引擎 step 自己派活/保存又会走工具调用链 —— 没有这个标志就会递归。它只是进程内锁,
   * 不落盘;真正的跨调用节流看 `engineTickAt` 与槽里的 `lastStepAt`。
   */
  let engineBusy = false
  /** 每个项目最近一次 tick 的内存时间(毫秒)。持久化时间戳只有秒精度,这里做精确节流。 */
  const engineTickAt = new Map()

  /** `YYYY-MM-DD HH:mm:ss` → 毫秒(解析不出给 0,不据此判"刚跑过")。 */
  function engineTsMs(ts) {
    const n = Date.parse(String(ts || '').replace(' ', 'T'))
    return Number.isFinite(n) && n > 0 ? n : 0
  }

  /**
   * 引擎的派活入口:固定走 `rt.spawn`(= spawn-tool.spawnRole),并显式带 root ——
   * 免得 tick 发生在子会话的 cwd 上派错了项目。`exec` 由 stepEngine 原样透传。
   *
   * ⚠️ `spawnRole` 的入参形状是 `{a:{role,prompt,...}, exec, root, role}`(不是扁平
   * `{role,prompt,exec}`);引擎侧统一用扁平的 `{role,prompt,exec}` 接口,由这里做映射。
   * 漏掉这层包装会让引擎的固定 prompt 被静默丢掉 —— 注释就是为此留的。
   */
  function engineSpawnFn(root) {
    return async (arg) => {
      if (typeof rt.spawn !== 'function') {
        return { status: 'unavailable', role: String((arg && arg.role) || ''), note: 'rt.spawn 尚未就绪(插件装配未完成)' }
      }
      const role = String((arg && arg.role) || '')
      return await rt.spawn({
        a: { role, prompt: String((arg && arg.prompt) || '') },
        exec: arg && arg.exec,
        root,
        role,
      })
    }
  }

  /**
   * 事件驱动 tick 的调用者身份:引擎替**调度者(树根)**推进,而不是替触发 tick 的
   * 角色子会话派活 —— 否则 spawnRole 的"只有协调者/主会话能派角色"会把这批自动派活
   * 判成 `spawn_denied`,两次就把引擎熔断掉。控制面 `engineState=step` 仍用调用者本人
   * (它已经过 denyDestructive 的协调者/主会话校验)。
   */
  function rootAuthorityExec(exec) {
    try {
      const caller = exec && exec.agent
      if (!caller) return exec
      const root = (rt.rootAgentOf && rt.rootAgentOf(caller)) || null
      if (root && String(root.id || '') !== String(caller.id || '')) {
        return Object.assign({}, exec, { agent: root })
      }
    } catch { /* 取不到树根就按调用者本人执行 */ }
    return exec
  }

  /** 从 `workflow_state action=status` 读当前阶段;拿不到按空阶段处理(不猜)。 */
  async function enginePhaseFor(root, profile, exec) {
    try {
      const st = rt.stateTools && rt.stateTools.statusTool
      if (!st || typeof st.execute !== 'function') return ''
      const v = await st.execute({ root, profile: profile && profile.id ? profile.id : undefined }, exec)
      return v && typeof v.phase === 'string' ? v.phase : ''
    } catch { return '' }
  }

  /** 引擎回执统一的 opt-in 说明(两条人工出路;插件绝不自动改任何文件)。 */
  function engineOptInNote(opt) {
    return `自动流程引擎未 opt-in(${String((opt && opt.note) || (opt && opt.reason) || '未启用')})。`
      + `启用条件 = ${ACTIVE_REL} 里写 engine=on 且档案 engine 不为 false;`
      + `两条出路(都要人改文件,插件不会自动写):① 在 ${ACTIVE_REL} 加一行 engine=on;`
      + '② 档案里写了 engine: false 的,改成 true 或删掉该键(~/.dsh/dsh-dev-workflow/profiles.json / 预设 profiles)。'
  }

  /**
   * `relay action=engine`(D-25 控制面)。
   *
   *   · `engineState=status`:**只读**,任何人可看(只读角色也只放行这一个值),不落盘;
   *   · `on|off|halt|step`:仅协调者/主会话(`denyDestructive('engine', …)`);
   *     `on` 先过双开关 opt-in,不通过回 `engine_not_opted_in`(不改任何文件);
   *     `step` 在本步内按预算自动派活,遇 D-7 门 → `paused_on_requirement_gate` 并立即停。
   */
  async function actionEngine(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const active = rt.gate.readActive(root)
    const rawState = a && a.engineState !== undefined && a.engineState !== null && String(a.engineState).trim() !== ''
      ? String(a.engineState).trim().toLowerCase()
      : 'status'
    const base = {
      action: 'engine', engineState: rawState, root, projectRoot: root,
      rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
      profileId: profile.id,
      ...(resolved.unknown ? { unknownProfile: resolved.unknown } : {}),
    }
    if (ENGINE_CONTROLS.indexOf(rawState) === -1) {
      return {
        ...base,
        status: 'invalid_engine_state',
        available: ENGINE_CONTROLS.slice(),
        note: `未知 engineState:${rawState};可用:${ENGINE_CONTROLS.join('/')}`,
        nextActions: ['relay action=engine engineState=status(只读查看)', 'relay action=engine engineState=on(启用)'],
      }
    }

    // ── status:严格只读(不建槽之外的副作用、不 save)───────────────────────
    if (rawState === 'status') {
      const snap = engineSnapshot(slot, active, profile)
      const autoFlow = autoFlowSnapshot(slot, active, profile)
      const autoOpen = autoFlow.optIn && autoFlow.optIn.ok === true
      return {
        ...base,
        status: 'ok',
        engine: snap,
        // 0.4.0:自动续跑来源/状态(阶段2)
        autoFlow,
        note: snap.enabled
          ? `自动流程引擎已 opt-in(手动双开关),当前 state=${snap.state}`
          : (autoOpen
            ? `自动续跑(autoFlow)已开启:无需 ${ACTIVE_REL} 的 engine=on,当前 state=${snap.state};engine halt/off 可停`
            : (snap.autoFlowOptIn && snap.autoFlowOptIn.reason === 'autoflow_halted'
              ? `自动续跑已急停(autoFlow.halted=true),当前 state=${snap.state}`
              : engineOptInNote(snap.optIn))),
        nextActions: snap.tickable
          ? ['relay action=engine engineState=step(手动推进一轮)', 'relay action=engine engineState=halt(急停)']
          : [`在 ${ACTIVE_REL} 写一行 engine=on 后在档案里确认 engine 不为 false`, '要自动续跑:relay action=kickoff goal="<一句话需求>" auto=true', 'relay action=engine engineState=status 复查'],
      }
    }

    // ── 其余控制动作:协调者/主会话 ─────────────────────────────────────────
    const denied = denyDestructive('engine', caller, root, profile)
    if (denied) return Object.assign({}, denied, { engineState: rawState })

    const engine = normalizeEngine(slot.engine)
    const now = makeTS()
    if (rawState === 'on') {
      const opt = engineOptIn(active, profile)
      /**
       * 0.4.1:显式 `on` 也是自动续跑的**人工恢复**入口。
       *  · 手动双开关通过 → 正常启用;
       *  · 否则若 autoFlow.enabled=true(可由 autoFlow 放行,不受 `.active engine=on` 约束),
       *    且档案/`.active` 没有一票否决 → 允许 on,并同时清 `autoFlow.halted`;
       *  · autoFlow 已 off 时,`on` 仍按原双开关拒绝(不凭空打开自动流)。
       */
      const afNow = normalizeAutoFlow(slot.autoFlow)
      const autoResumeAllowed = !opt.ok
        && afNow.enabled === true
        && !(profile && profile.engine === false)
        && !(active && (active.off === true || active.unreadable === true))
      if (!opt.ok && !autoResumeAllowed) {
        // 不自动写 .active / 不自动改档案:只回两条人工出路。
        return {
          ...base,
          status: 'engine_not_opted_in',
          optIn: { ok: false, reason: opt.reason, note: opt.note },
          engine: engineSnapshot(slot, active, profile),
          note: engineOptInNote(opt),
          nextActions: [
            `在 ${ACTIVE_REL} 写一行 engine=on(项目级 opt-in)`,
            '若档案里写了 engine: false:改成 true 或删掉该键;然后 relay action=engine engineState=on',
            '要自动续跑:relay action=kickoff goal="<一句话需求>" auto=true',
            '查看当前状态:relay action=engine engineState=status',
          ],
        }
      }
      engine.state = 'running'
      engine.enabledAt = now
      engine.updatedAt = now
      engine.lastStepAt = ''
      engine.lastAction = 'engine:on'
      engine.lastError = ''
      engine.pausedReason = ''
      engine.pausedRoles = []
      engine.pendingRequirement = null
      // D-24:每次显式启用重置本会话预算(累计 spawns 也从 0 起算,历史在台账里)
      engine.rounds = 0
      engine.actions = 0
      engine.spawns = 0
      engine.failures = 0
      // 0.4.0/0.4.1:来源标记;若通过 autoFlow 恢复,同时清 autoFlow.halted。
      engine.optIn = autoResumeAllowed ? 'autoFlow' : 'manual'
      slot.engine = engine
      const resumed = autoResumeAllowed ? resumeAutoFlow(slot) : { wasHalted: false }
      const persisted = persistNow()
      const autoFlow = autoFlowSnapshot(slot, active, profile)
      return {
        ...base,
        status: 'ok',
        engine: engineSnapshot(slot, active, profile),
        autoFlow,
        ...(autoResumeAllowed ? { autoFlowResumed: true, autoFlowWasHalted: resumed.wasHalted === true } : {}),
        persisted: persisted === null ? undefined : persisted,
        note: '自动流程引擎已开启(state=running);本次**不自动 step**,下一轮工具调用后由 engineTick 或显式 engineState=step 推进'
          + (autoResumeAllowed
            ? `;已解除自动续跑的 halt(autoFlow.halted=false${resumed.wasHalted ? ',之前处于急停' : ''}),下一次工具事件会继续 tick`
            : (autoFlow.enabled === true ? ';自动续跑(autoFlow)记录保留不变(要停用 engineState=off)' : '')),
        nextActions: [
          'relay action=engine engineState=status(查看状态/预算)',
          'relay action=engine engineState=step(立刻推进一轮;遇需求门会暂停)',
          'relay action=engine engineState=halt(急停后续所有 step)',
        ],
      }
    }
    if (rawState === 'off' || rawState === 'halt') {
      engine.state = rawState === 'off' ? 'off' : 'halted'
      engine.updatedAt = now
      engine.lastAction = `engine:${rawState}`
      engine.pausedReason = ''
      engine.pausedRoles = []
      engine.pendingRequirement = null
      if (rawState === 'halt') engine.lastError = ''
      slot.engine = engine
      /**
       * 0.4.0 自动续跑口径:
       *   · `off`  → `autoFlow.enabled=false`(tick 不再放行;goal/startedAt 留作审计);
       *   · `halt` → **保留 enabled**,置 `halted=true`(急停,修好后人工重开或新 kickoff auto)。
       */
      const autoFlowStopped = rawState === 'off'
        ? stopAutoFlow(slot)
        : { wasEnabled: normalizeAutoFlow(slot.autoFlow).enabled === true, record: haltAutoFlow(slot, '') }
      const persisted = persistNow()
      const autoFlow = autoFlowSnapshot(slot, active, profile)
      return {
        ...base,
        status: 'ok',
        engine: engineSnapshot(slot, active, profile),
        autoFlow,
        persisted: persisted === null ? undefined : persisted,
        note: (rawState === 'off'
          ? '自动流程引擎已关闭(state=off):后续 engineTick/step 都不动作;项目/任务/已发消息不受影响'
          : '自动流程引擎已急停(state=halted):后续 step 全部停止,不清任务、不回滚已发消息;重新 engineState=on 才会再跑')
          + (rawState === 'off' && autoFlowStopped.wasEnabled
            ? ';已同时关闭自动续跑(autoFlow.enabled=false;goal 留作审计)'
            : (rawState === 'halt' && autoFlowStopped.wasEnabled
              ? ';自动续跑保留开启但置 halted=true(tick 停止;重新 kickoff auto=true 才会重开)'
              : '')),
        nextActions: rawState === 'off'
          ? ['relay action=engine engineState=status(查看)', `要再开:先在 ${ACTIVE_REL} 保持 engine=on,再 engineState=on`]
          : ['排查后 relay action=engine engineState=on(重置计数并恢复)', 'relay action=engine engineState=status 看最后一次错误'],
      }
    }

    // ── step:推进一轮(不循环、不排队;单步预算由 stepEngine 执行)────────────
    if (engine.state === 'off') {
      return {
        ...base,
        status: 'engine_off',
        engine: engineSnapshot(slot, active, profile),
        note: '自动流程引擎当前是 off:先 engineState=on(需 opt-in)才可 step',
        nextActions: ['relay action=engine engineState=on', 'relay action=engine engineState=status'],
      }
    }
    if (engine.state === 'halted') {
      return {
        ...base,
        status: 'engine_halted',
        engine: engineSnapshot(slot, active, profile),
        note: '自动流程引擎已急停(连续失败达到阈值):先 engineState=on(会重置计数)再 step',
        nextActions: ['relay action=engine engineState=status 看 lastError/lastAction', 'relay action=engine engineState=on'],
      }
    }
    const opt = engineOptIn(active, profile)
    const autoOpt = engineAutoFlowOptIn(slot, active, profile)
    if (!opt.ok && !autoOpt.ok) {
      return {
        ...base,
        status: 'engine_not_opted_in',
        optIn: { ok: false, reason: opt.reason, note: opt.note },
        autoFlow: autoFlowSnapshot(slot, active, profile),
        engine: engineSnapshot(slot, active, profile),
        note: engineOptInNote(opt),
        nextActions: [`在 ${ACTIVE_REL} 写一行 engine=on 后重试`, '要自动续跑:relay action=kickoff goal="<一句话需求>" auto=true', 'relay action=engine engineState=status'],
      }
    }
    const phase = await enginePhaseFor(root, profile, exec)
    const stepped = await stepEngine({
      slot,
      root,
      profile,
      exec,
      spawn: engineSpawnFn(root),
      logger: ctx.logger,
      phase,
    })
    slot.engine = stepped.engine
    // 0.4.0:手动 step 发生在自动流里时也刷新 autoFlow 观测(连续失败 → 自动流 halted)
    if (normalizeAutoFlow(slot.autoFlow).enabled === true) {
      markAutoFlowTick(slot, {
        at: stepped.engine.lastStepAt || makeTS(),
        error: stepped.engine.state === 'halted' ? stepped.engine.lastError : '',
        halted: stepped.engine.state === 'halted',
      })
    }
    // 0.4.1:phase=done = 本轮收口 → 关闭 autoFlow(保留 goal 作审计);下一轮需求需重新 kickoff auto。
    const autoFlowFinished = String(phase) === 'done' && normalizeAutoFlow(slot.autoFlow).enabled === true
      ? finishAutoFlow(slot).wasEnabled
      : false
    const persisted = persistNow()
    const snap = engineSnapshot(slot, active, profile)
    const autoFlow = autoFlowSnapshot(slot, active, profile)
    const paused = snap.state === 'paused_on_requirement_gate'
    return {
      ...base,
      status: 'ok',
      phase,
      actions: stepped.actions,
      engine: snap,
      autoFlow,
      ...(autoFlowFinished ? { autoFlowFinished: true } : {}),
      paused,
      ...(paused
        ? {
          pausedReason: snap.pausedReason,
          pausedRoles: snap.pausedRoles,
          pendingRequirement: snap.pendingRequirement,
        }
        : {}),
      persisted: persisted === null ? undefined : persisted,
      note: paused
        ? `D-7 需求确认门拦下:D-7 硬停(state=paused_on_requirement_gate),等用户确认 + 主会话 workflow_state action=approve 后再 engineState=step;`
          + `引擎**不会** approve/bypass(待确认角色:${snap.pausedRoles.map((r) => `@${r}`).join('/') || '—'})`
        : `step 完成:state=${snap.state},本次动作 ${stepped.actions.length} 个`
          + (snap.state === 'idle' ? '(没有可派角色/角色都已在 → idle)' : '')
          + (autoFlowFinished ? ';需求已到 done,自动续跑已关闭(autoFlowFinished)' : '')
          + (!opt.ok && autoOpt.ok ? ';本次由自动续跑(autoFlow)放行' : '')
          + (persisted === false ? ';⚠️ 状态落盘失败,重启后本次引擎状态可能丢失' : ''),
      nextActions: paused
        ? [
          '用户确认需求后:主会话 workflow_state action=approve(带证据)',
          `恢复:引擎下一次 post-execute 会自动重试(或 relay action=engine engineState=step)`,
          'relay action=engine engineState=status(看待确认/暂停角色)',
        ]
        : [
          'relay action=engine engineState=status(看预算/最近动作)',
          'relay action=engine engineState=halt(随时急停)',
        ],
    }
  }

  /**
   * **事件驱动入口**(feature 的 `tools/post-execute` 调用,不注册后台定时器)。
   *
   * 顺序:解析 root/profile/active → **放行 = 手动双开关 或 自动续跑**(阶段2;二者任一)
   * → 状态必须可动作(`running|idle|paused_on_requirement_gate`)→ 1500ms 节流
   * (内存 + 槽内 lastStepAt)→ busy 锁内 stepEngine → 保存。
   *
   * 自动续跑(autoFlow):
   *   · 不需要 `.active` 的 `engine=on`,但 `profile.engine===false` / `.active off` /
   *     `.active unreadable` 仍一票否决(`engineAutoFlowOptIn`);
   *   · `paused_on_requirement_gate` 也允许 tick —— approve 后下一次工具调用即可重试,
   *     门仍未通过则保持 paused(不刷屏);
   *   · 引擎连续失败熔断 → `autoFlow.halted=true`;`halted/off` 状态不 tick。
   *
   * 任何异常只 logger.warn,**绝不**把工具调用打成失败;返回 null 表示本次没动作。
   *
   * @param {object} exec - 宿主工具执行上下文(`exec.agent` 可能是任意角色子会话)。
   * @returns {Promise<object|null>}
   */
  async function engineTick(exec) {
    if (engineBusy) return null
    engineBusy = true
    try {
      if (!rt.store || !rt.gate) return null
      const rootInfo = rt.gate.resolveRootInfo({}, exec)
      const root = String(rootInfo.root || '')
      if (root === '') return null
      const resolved = rt.resolveProfile(root, undefined)
      const profile = resolved.profile
      const slot = rt.store.slotOf(root, profile.id)
      if (!slot) return null
      // 归档 = 只读历史:引擎不得再派活(与 spawnRole 的归档口径一致)。
      if (slot.archivedAt) return null
      const active = rt.gate.readActive(root)
      const opt = engineOptIn(active, profile)
      const autoOpt = engineAutoFlowOptIn(slot, active, profile)
      if (!opt.ok && !autoOpt.ok) return null
      const engine = normalizeEngine(slot.engine)
      // 阶段2:running / idle / paused 都可 tick(paused 让 approve 后能重试);halted/off 不动。
      if (ENGINE_ACTIVE_STATES.indexOf(engine.state) === -1) return null
      const now = Date.now()
      const lastMem = Number(engineTickAt.get(root)) || 0
      const lastStep = Math.max(lastMem, engineTsMs(engine.lastStepAt))
      if (now - lastStep < ENGINE_LIMITS.tickThrottleMs) return null
      // 先占住节流点:即使 step 抛错/慢,也不会在同一窗口里被并发触发第二次。
      engineTickAt.set(root, now)
      const phase = await enginePhaseFor(root, profile, exec)
      const stepped = await stepEngine({
        slot,
        root,
        profile,
        exec: rootAuthorityExec(exec),
        spawn: engineSpawnFn(root),
        logger: ctx.logger,
        phase,
      })
      slot.engine = stepped.engine
      /**
       * autoFlow tick 观测:刷新 lastTickAt;引擎熔断(连续失败)→ autoFlow.halted=true
       * (此后 engineAutoFlowOptIn 不再放行,tick 停止)。
       */
      let autoFlow = null
      if (normalizeAutoFlow(slot.autoFlow).enabled === true) {
        markAutoFlowTick(slot, {
          at: stepped.engine.lastStepAt || makeTS(),
          error: stepped.engine.state === 'halted' ? stepped.engine.lastError : '',
          halted: stepped.engine.state === 'halted',
        })
        autoFlow = autoFlowSnapshot(slot, active, profile)
      }
      // 0.4.1:phase=done → 自动流收口(不自动 archive/验收)。
      const autoFlowFinished = String(phase) === 'done' && normalizeAutoFlow(slot.autoFlow).enabled === true
        ? finishAutoFlow(slot).wasEnabled
        : false
      const persisted = persistNow()
      return Object.assign({}, stepped, {
        root,
        profileId: profile.id,
        source: opt.ok ? 'manual' : 'autoFlow',
        ...(autoFlowFinished ? { autoFlowFinished: true, autoFlow: autoFlowSnapshot(slot, active, profile) } : (autoFlow ? { autoFlow } : {})),
        persisted: persisted === null ? undefined : persisted,
      })
    } catch (e) {
      try { ctx.logger?.warn?.(`[${NAME}] engineTick 失败(已忽略,不影响工具调用):${String((e && e.message) || e)}`) } catch { /* ignore */ }
      return null
    } finally {
      engineBusy = false
    }
  }

  // ── 其余 action ───────────────────────────────────────────────────────────

  async function actionRelease(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const slot = rt.store.slotOf(root, resolved.profile.id)
    const coord = coordinatorFor(root, resolved.profile)
    const whoArg = roleArgOf(a.from)
    const who = whoArg.normalized
    if (who === '') {
      return {
        status: 'error', root, note: 'release 需要 from=<角色>(要释放谁的等待关系;可写 @pm 或 pm)',
        nextActions: ['relay action=status verbose=true 看等待图', 'relay action=release from=<角色>'],
      }
    }
    // F-05:仅 X 本人(调用者的登记角色)或协调者/主会话能释放 X 的等待
    const denied = denyDestructive('release', caller, root, resolved.profile, { from: who })
    if (denied) return denied
    const had = !!coord.waiting[who]
    if (!had) {
      return {
        status: 'ok', root, from: who, ...(whoArg.changed ? { fromRaw: whoArg.raw } : {}),
        rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
        note: `@${who} 本来就没有在等谁(无操作;未落盘)`,
        nextActions: ['relay action=status verbose=true 看等待图'],
      }
    }
    coord.release(who)
    syncSlot(slot, coord)
    const persisted = persistNow()
    return {
      status: 'ok', root, from: who, ...(whoArg.changed ? { fromRaw: whoArg.raw } : {}),
      released: true, persisted: persisted === null ? undefined : persisted, note: `已释放 @${who} 的等待关系`,
    }
  }

  /**
   * 显式清理**已超时**的等待边。`status` 只读;自动超时清扫仍在后台按周期跑,
   * 本 action 用于"我看 status 发现已超时,现在就要释放"。
   * 只允许协调者/主会话:释放别人的等待边是编排级动作。
   */
  async function actionCleanup(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const slot = rt.store.slotOf(root, resolved.profile.id)
    const coord = coordinatorFor(root, resolved.profile)
    const denied = denyDestructive('cleanup', caller, root, resolved.profile)
    if (denied) return denied
    const released = releaseTimedOut(slot, coord, resolved.profile)
    if (released.length > 0) syncSlot(slot, coord)
    const persisted = released.length > 0 ? persistNow() : null
    return {
      status: 'ok', action: 'cleanup', root, projectRoot: root,
      released,
      rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
      persisted: persisted === null ? undefined : persisted,
      note: released.length > 0
        ? `已释放 ${released.length} 条超时等待(${released.map((x) => `@${x.role}`).join(' ')});inactive 不是下线,本动作不按 activity 释放。`
        : '没有已超时的等待边(未改动)。inactive 不是下线,不会自动释放。',
      ...(released.length === 0 ? { nextActions: ['relay action=status verbose=true 看等待图'] } : {}),
    }
  }

  // ── ack(D-10 显式确认)────────────────────────────────────────────────────

  /**
   * **显式 ack**:目标确认"收到了"(state=ack)或"处理完了"(state=done)。
   *
   * 权限:只有该消息的**目标**(`pendingAcks[msgId].to`)能 ack;协调者/主会话可**代 ack**
   * (回执点名 `delegated=true`),其它角色一律 `ack_denied`。
   * 状态机:`sent → acked → done`;`done` 不可回退,重复 ack/对 done 再 ack 幂等
   * (`already:true`,不报错、不写第二条台账)。
   * 只读角色**可以** ack:它不写工作区,只写插件私有状态(`pendingAcks` + 台账),不进工作区。
   */
  async function actionAck(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const msgId = String(a.msgId === undefined || a.msgId === null ? '' : a.msgId).trim()
    const helpActions = [
      'send 时传 expectsAck=true 才会生成 msgId(在 send 回执里)',
      'relay action=status 看未确认/已确认/已处理(pendingAcks)',
    ]
    if (msgId === '') {
      return {
        status: 'ack_unknown', action: 'ack', root, projectRoot: root, profileId: profile.id, msgId: '',
        note: 'ack 需要 msgId:取 send 回执里的 msgId=…',
        nextActions: helpActions,
      }
    }
    const acks = pendingAcksOf(slot)
    const rawEntry = Object.prototype.hasOwnProperty.call(acks, msgId) ? acks[msgId] : null
    if (!rawEntry || typeof rawEntry !== 'object') {
      const known = Object.keys(acks).slice(-5)
      return {
        status: 'ack_unknown', action: 'ack', root, projectRoot: root, profileId: profile.id, msgId,
        ...(known.length > 0 ? { known } : {}),
        note: `没有 msgId=${msgId} 的待确认记录(可能已被上限淘汰,或不属于本项目/档案)`,
        nextActions: known.length > 0 ? [`已知 msgId(最近 5 条):${known.join(', ')}`, ...helpActions] : helpActions,
      }
    }
    const wantRaw = String(a.state === undefined || a.state === null || String(a.state).trim() === '' ? 'ack' : a.state).trim()
    if (ACK_REQUESTS.indexOf(wantRaw) === -1) {
      return {
        status: 'ack_bad_state', action: 'ack', root, projectRoot: root, profileId: profile.id, msgId,
        got: wantRaw, available: ACK_REQUESTS,
        note: `ack state 只能是 ack(默认)或 done;收到 ${wantRaw}`,
        nextActions: [`relay action=ack msgId=${msgId}(已确认)`, `relay action=ack msgId=${msgId} state=done(已处理)`],
      }
    }
    const role = callerRoleIn(root, caller)
    const main = callerIsMain(caller)
    const target = String(rawEntry.to || '')
    const coordinator = String(profile.coordinator || '')
    const isTarget = (main && target === MAIN_SESSION_ROLE) || (role !== '' && role === target)
    const isCoord = role !== '' && role === coordinator
    if (!isTarget && !main && !isCoord) {
      return {
        status: 'ack_denied', action: 'ack', root, projectRoot: root, profileId: profile.id, msgId,
        callerRole: role, target,
        required: `@${target} 本人,或协调者 @${coordinator}/主会话`,
        note: `权限不足:只有消息目标 @${target || '(未知)'} 能确认;协调者/主会话可代确认。`
          + (role === '' ? '当前调用者不是本项目已登记角色也不是主会话。' : `当前调用者是 @${role}。`),
        nextActions: [
          `把回执转给 @${target || '目标'}:relay action=ack msgId=${msgId}(state=${wantRaw})`,
          'relay action=status 看未确认列表',
        ],
      }
    }
    const delegated = !isTarget
    const actor = role !== '' ? role : (main ? MAIN_SESSION_ROLE : '')
    const currentState = ACK_STATES.indexOf(String(rawEntry.state || '')) !== -1 ? String(rawEntry.state) : 'sent'
    const originalFrom = String(rawEntry.from || '')
    // 幂等:done 不可回退;ack 已确认也不重复写台账
    const alreadyState = currentState === 'done' ? 'done' : (wantRaw === 'ack' && currentState === 'acked' ? 'acked' : '')
    if (alreadyState !== '') {
      return {
        status: 'ok', action: 'ack', root, projectRoot: root, profileId: profile.id, msgId,
        state: alreadyState, from: actor, to: originalFrom, target,
        delegated: delegated || undefined,
        already: true,
        ...(delegated ? { delegatedNote: `由 @${actor} 代 @${target} 确认(delegated=true)` } : {}),
        ackedAt: String(rawEntry.ackedAt || ''),
        doneAt: String(rawEntry.doneAt || ''),
        note: (alreadyState === 'done'
          ? '这条消息已经 state=done(已处理)'
          : '这条消息已经 ack(已确认)')
          + ';本次幂等,未改状态、未写台账',
        nextActions: ['relay action=status 看 pendingAcks'],
      }
    }
    const now = makeTS()
    const nextState = wantRaw === 'done' ? 'done' : 'acked'
    if (nextState === 'done' && String(rawEntry.ackedAt || '') === '') rawEntry.ackedAt = now
    rawEntry.state = nextState
    if (nextState === 'acked') rawEntry.ackedAt = now
    if (nextState === 'done') rawEntry.doneAt = now
    const userNote = clipCodePoints(a.note || '', 120, { suffix: '…' })
    rt.store.pushLedger(slot, {
      ts: now, from: actor, to: originalFrom,
      status: nextState === 'done' ? '✅ 已处理' : '✅ 已确认',
      note: `msgId=${msgId};` + (delegated ? `由 @${actor} 代 @${target} 确认(delegated=true)` : `由目标 @${target} 确认`)
        + (userNote ? `;备注:${userNote}` : ''),
      summary: String(rawEntry.summary || ''),
    })
    const persisted = persistNow()
    return {
      status: 'ok', action: 'ack', root, projectRoot: root, profileId: profile.id, msgId,
      state: nextState, from: actor, to: originalFrom, target,
      delegated: delegated || undefined,
      ...(delegated ? { delegatedNote: `由 @${actor} 代 @${target} 确认(delegated=true)` } : {}),
      sentAt: String(rawEntry.sentAt || ''),
      ackedAt: String(rawEntry.ackedAt || ''),
      doneAt: String(rawEntry.doneAt || ''),
      delivery: rawEntry.delivery && typeof rawEntry.delivery === 'object'
        ? { ok: rawEntry.delivery.ok === true, via: String(rawEntry.delivery.via || '') }
        : { ok: false, via: '' },
      persisted: persisted === null ? undefined : persisted,
      note: (nextState === 'done' ? '已标记为「已处理」' : '已标记为「已确认」')
        + (delegated ? `(代 @${target} 确认,delegated=true)` : '')
        + ';台账已追加一行'
        + (persisted === false ? ';⚠️ 插件私有状态落盘失败,重启后可能丢失' : ''),
      nextActions: nextState === 'done'
        ? ['relay action=status 看 pendingAcks']
        : [`处理完再调用:relay action=ack msgId=${msgId} state=done`, 'relay action=status 看 pendingAcks'],
    }
  }

  // ── task(M-06 / D-14:手动任务状态回写)──────────────────────────────────────

  /** `taskStatus` 允许值:`completed`(标完成)/ `reopened`(重开)。 */
  const TASK_STATUSES = ['completed', 'reopened']

  /**
   * **手动改一条任务的完成态**(D-14 的"手动 action";`save` 的角色回写是自动那半)。
   *
   * 口径(与宿主 `team_task_update` 互补,不替代角色自己 claim/complete):
   *   · `completed`:任务 `in_progress` → 宿主 `complete`;已 `completed` → **幂等 ok**(already:true);
   *     `pending` → `task_not_in_progress` —— 插件**不替 owner claim**(claim 会改 owner);
   *   · `reopened`:任务 `completed` → 宿主 `reopen`;其它 → `task_not_completed`;
   *   · 传错/没传 taskId → `task_not_found`(`taskStatus` 非法 → `task_bad_status`);
   *   · Team 未启用 / 列表失败 → `task_unavailable`(不拿空列表冒充"没有任务");
   *   · 任务板改状态失败(revision 冲突/权限)→ `task_error`。
   *
   * 权限:仅本项目协调者 / 主会话(`denyDestructive('task', …)`);只读角色由 `execute()` 的
   * 动作白名单先拒(`task` **不在** `READONLY_OK_ACTIONS`)。不写台账(任务板本身就是记录)。
   */
  async function actionTask(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const denied = denyDestructive('task', caller, root, profile)
    if (denied) return denied
    const taskId = String(a.taskId === undefined || a.taskId === null ? '' : a.taskId).trim()
    const wantRaw = String(a.taskStatus === undefined || a.taskStatus === null || String(a.taskStatus).trim() === ''
      ? 'completed'
      : a.taskStatus).trim()
    const base = {
      action: 'task', root, projectRoot: root, profileId: profile.id,
      rootSource: rootInfo.source, rootInferred: rootInfo.inferred,
      taskId, taskStatus: wantRaw,
    }
    // `note` 只是回执备注(不写台账;任务状态本身由任务板记录)
    const userNote = clipCodePoints(a.note || '', 120, { suffix: '…' })
    const noteSuffix = userNote ? `;备注:${userNote}` : ''
    if (TASK_STATUSES.indexOf(wantRaw) === -1) {
      return {
        ...base,
        status: 'task_bad_status',
        got: wantRaw,
        available: TASK_STATUSES.slice(),
        note: `taskStatus 只能是 completed(标完成)或 reopened(重开);收到 ${wantRaw}`,
        nextActions: [
          `relay action=task taskId=${taskId || '<id>'}(默认 taskStatus=completed)`,
          `relay action=task taskId=${taskId || '<id>'} taskStatus=reopened`,
        ],
      }
    }
    if (taskId === '') {
      return {
        ...base,
        status: 'task_not_found',
        note: 'task 需要 taskId —— 用 team_task_list 或 relay action=status verbose=true 查任务 id',
        nextActions: ['team_task_list 查任务 id', 'relay action=status verbose=true 看任务板明细'],
      }
    }
    const rootAgent = (rt.rootAgentOf && rt.rootAgentOf(caller))
      || (typeof rt.agentOf === 'function' && typeof rt.schedulerIdOf === 'function' ? rt.agentOf(rt.schedulerIdOf(caller)) : null)
      || caller || null
    const board = rt.teamBoard
    const unavailable = (note, extra) => ({
      ...base,
      status: 'task_unavailable',
      note,
      nextActions: ['在设置里开启 Agent Teams 任务板(插件不替你改)', 'relay action=status 看任务板状态'],
      ...(extra || {}),
    })
    if (!board || typeof board.list !== 'function'
      || (typeof board.enabled === 'function' && board.enabled(rootAgent) !== true)) {
      const reason = board && typeof board.unavailableReason === 'function'
        ? board.unavailableReason(rootAgent)
        : '任务板未启用'
      return unavailable(`任务板不可用(${String(reason || '任务板未启用')}):查不到 taskId=${taskId}`)
    }
    let before = null
    try { before = typeof board.health === 'function' ? board.health(rootAgent) : null } catch { before = null }
    let rows = []
    try {
      rows = board.list(rootAgent)
    } catch (e) {
      return unavailable(`任务板 list 失败:${String((e && e.message) || e)}`)
    }
    let after = null
    try { after = typeof board.health === 'function' ? board.health(rootAgent) : null } catch { after = null }
    if (after && Number(after.listFailures) > Number(before && before.listFailures)) {
      return unavailable(`任务板 list 失败:${String(after.lastError || '未知错误')}`)
    }
    const task = (Array.isArray(rows) ? rows : []).find((t) => t && String(t.id || '') === taskId) || null
    if (!task) {
      return {
        ...base,
        status: 'task_not_found',
        note: `任务板里没有 taskId=${taskId}(可能已被删除,或不在这个 Team 的任务板里)`,
        nextActions: ['team_task_list 查任务 id', 'relay action=status verbose=true 看任务板明细'],
      }
    }
    const previousStatus = String(task.status || '')
    if (previousStatus === 'deleted') {
      return {
        ...base,
        status: 'task_not_found',
        previousStatus,
        note: `taskId=${taskId} 已删除(状态=${previousStatus}),没有可改的状态`,
      }
    }
    if (wantRaw === 'completed') {
      if (previousStatus === 'completed') {
        return {
          ...base,
          status: 'ok',
          changed: false,
          already: true,
          previousStatus,
          note: `taskId=${taskId} 已经是 completed;本次幂等,未调用任务板${noteSuffix}`,
          nextActions: ['relay action=status 看任务板'],
        }
      }
      if (previousStatus !== 'in_progress') {
        return {
          ...base,
          status: 'task_not_in_progress',
          previousStatus,
          note: `taskId=${taskId} 当前是 ${previousStatus},只有 in_progress 能直接标完成 —— `
            + '先由 owner claim(或 relay_spawn 派活建任务)再标;插件不会替角色 claim(那会改 owner)',
          nextActions: [
            '让任务 owner claim 后重试 team_task_update taskId=<id> action=complete',
            'relay action=status verbose=true 看任务板明细',
          ],
        }
      }
    } else if (previousStatus !== 'completed') {
      return {
        ...base,
        status: 'task_not_completed',
        previousStatus,
        note: `taskId=${taskId} 当前是 ${previousStatus},只有 completed 能重开`,
        nextActions: [
          `relay action=task taskId=${taskId} taskStatus=completed(先标完成)`,
          'relay action=status verbose=true 看任务板明细',
        ],
      }
    }
    let changed = null
    try {
      changed = typeof board.changeStatus === 'function'
        ? await board.changeStatus(rootAgent, task, wantRaw, exec && exec.signal)
        : { ok: false, error: '任务板模块没有 changeStatus(team.js 需要 0.2.1 及以上)' }
    } catch (e) {
      changed = { ok: false, error: String((e && e.message) || e) }
    }
    if (!changed || changed.ok !== true) {
      return {
        ...base,
        status: 'task_error',
        previousStatus,
        error: String((changed && (changed.error || changed.reason)) || '任务板改状态失败'),
        note: `任务板拒绝把 taskId=${taskId} 改成 ${wantRaw};状态未变(可能 revision 冲突或权限不足)`,
        nextActions: ['team_task_list 看最新 revision 后重试', 'relay action=status verbose=true 看任务板'],
      }
    }
    return {
      ...base,
      status: 'ok',
      changed: true,
      previousStatus,
      newStatus: wantRaw === 'completed' ? 'completed' : 'in_progress',
      note: (wantRaw === 'completed' ? `已把 taskId=${taskId} 标为完成` : `已把 taskId=${taskId} 重开`) + noteSuffix,
    }
  }

  /**
   * `arbitrate` 是**取出即清空**的破坏性读取(队列是超限/死锁正文的唯一副本),
   * 因此只允许本项目的协调者或主会话调用。`utils.arbitrateHint()` 一直这么承诺,
   * 现在执行期也真的这么判 —— 文案与实现一致。
   */
  function arbitrateDeniedReason(caller, root, profile) {
    try {
      const hit = rt.roles.roleSlotOfAgent(rt.store, caller)
      if (hit && String(hit.root) === String(root) && String(hit.role) === String(profile.coordinator)) return ''
      if (rt.isRuntimeRoot(caller)) return ''
    } catch { /* 反查失败 → 按拒绝处理 */ }
    return `relay action=arbitrate 会**取出并清空**仲裁队列(唯一副本,drain=true 时不可逆),`
      + `只允许协调者 @${profile.coordinator} 或主会话(调度者)调用;当前调用者不是。`
      + '只想看一眼队列内容(不清空)也走同一权限:peek 会展示摘要。'
  }

  async function actionArbitrate(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const denied = arbitrateDeniedReason(caller, root, profile)
    if (denied !== '') {
      return {
        status: 'arbitrate_denied', root, profileId: profile.id,
        note: denied,
        nextActions: [
          `请协调者 @${profile.coordinator} 调 relay action=arbitrate(默认 peek 不清空;drain=true 才取出)`,
          '或由主会话(调度者)直接执行',
          '队列内容在插件私有状态里,不会因为被拒而丢失',
        ],
      }
    }
    // M2:默认 **peek**(只读);drain=true 才取。0.0.4 起支持 limit 分页:
    // 单次最多 20 条(可调到 100),**不再一次清空**——队列是正文唯一副本。
    const drain = boolTrue(a.drain)
    const rawLimit = Number(a.limit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(ARBITRATION_MAX, Math.max(1, Math.floor(rawLimit)))
      : 20
    const queue = Array.isArray(slot.arbitration) ? slot.arbitration : []
    const events = drain ? queue.splice(0, limit) : queue.slice(0, limit)
    const remaining = queue.length
    const persisted = drain && events.length > 0 ? persistNow() : null
    const rendered = events.map((e) => {
      const full = String(e.msg || '')
      const chars = [...full].length
      const storedBytes = Number.isFinite(Number(e.bytes)) ? Number(e.bytes) : Buffer.byteLength(full, 'utf8')
      const originalBytes = Number.isFinite(Number(e.originalBytes)) ? Number(e.originalBytes) : storedBytes
      // B-16:入库时超过 ARBITRATION_MSG_MAX 的正文被截断过;originalBytes 才是原文大小
      const truncated = e.truncated === true || originalBytes > storedBytes
      const base = {
        ts: e.ts, from: e.from, to: e.to, reason: e.reason,
        bytes: storedBytes, originalBytes,
        truncated: truncated || undefined, chars,
      }
      if (!drain) {
        const clip = clipCodePoints(full, 120, { suffix: '…' })
        return Object.assign(base, { summary: clip, summaryTruncated: chars > 120 || undefined })
      }
      const shown = clipCodePoints(full, ARBITRATION_SHOW_MAX, {
        suffix: `\n…(此处仅显示前 ${ARBITRATION_SHOW_MAX} 字;入库正文共 ${chars} 字)`,
      })
      return Object.assign(base, {
        text: shown,
        textTruncated: chars > ARBITRATION_SHOW_MAX || undefined,
        ...(truncated ? { note: `原文已截断,共 ${originalBytes} 字节(入库 ${storedBytes}B、${chars} 字;仲裁队列只保留了截断稿)` } : {}),
      })
    })
    const truncatedEvents = rendered.filter((e) => e.truncated === true)
    const truncatedNote = truncatedEvents.length > 0
      ? `;⚠️ ${truncatedEvents.map((e) => `@${e.from}→@${e.to} 原文已截断,共 ${e.originalBytes} 字节(入库 ${e.bytes}B,上限 ${ARBITRATION_MSG_MAX} 字节)`).join(';')}`
      : ''
    if (!drain) {
      return {
        status: 'ok', root, profileId: profile.id, mode: 'peek',
        count: rendered.length,
        remaining,
        limit,
        droppedTotal: slot.arbitrationDropped || 0,
        queueLimit: ARBITRATION_MAX,
        truncatedCount: truncatedEvents.length || undefined,
        bytes: rendered.reduce((n, e) => n + Number(e.bytes || e.chars || 0), 0),
        events: rendered,
        persisted: persisted === null ? undefined : persisted,
        note: rendered.length === 0
          ? '仲裁队列本来就是空的(没有超限或死锁事件);peek 模式未清空'
          : `peek:队列里有 ${remaining} 条(**未清空**);本页显示前 ${rendered.length} 条。要看全文/取回请 drain=true(可 limit 分页)${truncatedNote}`,
        nextActions: rendered.length > 0
          ? ['确认要取回:relay action=arbitrate drain=true (一次最多 20 条,可 limit=1-100)', '正文较大时先看摘要判断哪条要取']
          : undefined,
      }
    }
    return {
      status: 'ok', root, profileId: profile.id, mode: 'drain', count: rendered.length,
      remaining,
      limit,
      droppedTotal: slot.arbitrationDropped || 0,
      queueLimit: ARBITRATION_MAX,
      truncatedCount: truncatedEvents.length || undefined,
      events: rendered,
      warning: `本次已取出 ${rendered.length} 条;队列还剩 ${remaining} 条(正文只有这一份,未取出的仍保留)${truncatedNote}`,
      persisted: persisted === null ? undefined : persisted,
      note: rendered.length === 0
        ? '仲裁队列本来就是空的(没有超限或死锁事件)'
        : `取出 ${rendered.length} 条;队列还剩 ${remaining} 条。可继续 drain(limit 分页),不会一次清空。${truncatedEvents.length > 0 ? `注意:${truncatedEvents.length} 条原文已截断,共 ${truncatedEvents.reduce((n, e) => n + Number(e.originalBytes || 0), 0)} 字节(回执的 text 只是截断稿)` : ''}`,
      nextActions: remaining > 0 ? [`还有 ${remaining} 条:relay action=arbitrate drain=true limit=${limit}`] : undefined,
    }
  }

  async function actionLedger(a, exec) {
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const allRows = Array.isArray(slot.ledger) ? slot.ledger : []
    // S1:增量投影 —— sinceSeq 之后的新行;不传=全量(兼容旧行为)
    const rawSince = a.sinceSeq
    let sinceSeq = null
    if (rawSince !== undefined && rawSince !== null && String(rawSince).trim() !== '') {
      const n = Number(rawSince)
      if (!Number.isFinite(n) || n < 0) {
        return {
          status: 'bad_sinceSeq', root, profileId: profile.id, sinceSeq: rawSince,
          note: `sinceSeq 必须是非负整数(收到 ${JSON.stringify(rawSince)})`,
          nextActions: ['不传 sinceSeq 取全量', `或传 sinceSeq=<上次回执的 lastSeq>`],
        }
      }
      sinceSeq = Math.floor(n)
    }
    const rows = sinceSeq === null ? allRows : allRows.filter((r) => Number.isFinite(Number(r.seq)) && Number(r.seq) > sinceSeq)
    const seqOf = (r) => (Number.isFinite(Number(r.seq)) ? Number(r.seq) : 0)
    const lastSeq = Math.max(Number(slot.ledgerSeq) || 0, ...allRows.map(seqOf), 0)
    const unsequenced = allRows.filter((r) => !Number.isFinite(Number(r.seq))).length
    const rel = rt.gate.ledgerFilePath(profile)
    const renderOpts = {
      project: root, profile: profile.id,
      stateFile: rt.gate.stateFilePath(profile, a.stateName, rt.gate.readActive(root)),
      limit: profile.relay.limit, windowMs: profile.relay.windowMs,
    }
    const doc = renderLedger(rows, renderOpts)
    const incremental = sinceSeq !== null
    const remaining = allRows.length - rows.length
    // B-28/T-06:只读角色只回"行数 + 最近 5 行摘要",**不渲染/不返回全文** ——
    // 200 行台账 ≈30KB,既贵又不能执行(它没有写权限,回全文只会诱发一次注定失败的 write)。
    const readonlyCaller = (() => {
      if (!rt.roles || typeof rt.roles.callerReadonly !== 'function') return false
      // 判定本身抛错按只读处理(fail-closed):拿不准时宁可不给全文、不代写。
      try { return rt.roles.callerReadonly(rt.store, exec && exec.agent).readonly === true } catch { return true }
    })()
    if (readonlyCaller) {
      const brief = rows.slice(-5).slice().reverse().map((r) => ({
        seq: seqOf(r),
        ts: String(r.ts || ''),
        from: String(r.from || ''),
        to: String(r.to || ''),
        status: String(r.status || ''),
        summary: clipCodePoints(r.summary || '', 120, { suffix: '…' }),
      }))
      return {
        status: 'ok', root, profileId: profile.id, readonly: true,
        rows: rows.length, totalRows: allRows.length,
        ...(incremental ? { incremental: true, sinceSeq, lastSeq, remaining } : { lastSeq }),
        unsequenced: unsequenced > 0 ? unsequenced : undefined,
        preview: brief,
        written: false,
        note: `只读角色调用:只回行数 + 最近 ${brief.length} 行摘要,**不回全文**(台账满 200 行约 30KB)。`
          + '落盘/取全文由主会话或协调者执行;你不需要 write 自己无权限的文件。',
        nextActions: [
          '请主会话/协调者执行 relay action=ledger(插件直写台账)',
          incremental ? `下次增量:sinceSeq=${lastSeq}` : `需要某条明细:让主会话取全文后转述`,
        ],
      }
    }
    const fullDoc = incremental ? renderLedger(allRows, renderOpts) : doc
    const wr = rt.writeWorkspace
      ? await rt.writeWorkspace(root, rel, fullDoc, exec)
      : { ok: false, code: 'READONLY_CALLER', reason: '只读角色调用:不代写,回落全文交有写权限的一方' }
    const base = {
      status: 'ok', root, profileId: profile.id, rows: rows.length,
      totalRows: allRows.length,
      ...(incremental ? { incremental: true, sinceSeq, lastSeq, remaining } : { lastSeq }),
      unsequenced: unsequenced > 0 ? unsequenced : undefined,
      written: wr.ok === true,
    }
    if (wr.ok) {
      return Object.assign(base, {
        note: (incremental
          ? `增量视图:只显示 seq > ${sinceSeq} 的 ${rows.length} 行;台账全文(${allRows.length} 行)已由插件写入 ${rel}。`
          : `台账全文(${rows.length} 行)已由插件写入 ${rel}。`)
          + `;lastSeq=${lastSeq},下次可传 sinceSeq=${lastSeq}`,
      })
    }
    if (incremental) {
      return Object.assign(base, {
        writeError: `${wr.code || ''}${wr.reason ? `:${wr.reason}` : ''}`,
        note: `增量视图:只含 seq > ${sinceSeq} 的 ${rows.length} 行(另有 ${remaining} 行未含;无 seq 的旧行 ${unsequenced} 行);`
          + `lastSeq=${lastSeq}。**增量结果不能用来覆盖落盘**;要重写台账全文请不传 sinceSeq。`
          + (wr.reason ? `;插件落盘失败(${wr.reason})` : ''),
        nextActions: [`重写台账全文:relay action=ledger(不传 sinceSeq)`, `下次增量:sinceSeq=${lastSeq}`],
      })
    }
    // WP-17:回落正文 > 8000 字时默认只回摘要 + 写盘指令;full=true 才回全文。
    const docChars = [...String(fullDoc)].length
    const withFullText = a.full === true || docChars <= FALLBACK_FULL_CHARS
    // 省全文时至少给最近 5 行摘要,别让调用方在"没全文"时连发生了什么都不知道。
    const previewRows = withFullText ? null : rows.slice(-5).slice().reverse().map((r) => ({
      seq: seqOf(r),
      ts: String(r.ts || ''),
      from: String(r.from || ''),
      to: String(r.to || ''),
      status: String(r.status || ''),
      summary: clipCodePoints(r.summary || '', 120, { suffix: '…' }),
    }))
    return Object.assign(base, {
      writeTo: rel,
      ...(withFullText
        ? { documentText: fullDoc, documentChars: docChars }
        : {
          documentTextOmitted: true,
          documentChars: docChars,
          documentBytes: Buffer.byteLength(String(fullDoc), 'utf8'),
          documentThreshold: FALLBACK_FULL_CHARS,
          preview: previewRows,
        }),
      writeError: `${wr.code || ''}${wr.reason ? `:${wr.reason}` : ''}`,
      note: (rows.length === 0
        ? `台账还没有行;仍然把 documentText(正文)write 到 ${rel}(先建空台账也是对的)`
        : `插件落盘失败(${wr.reason || wr.code || '未知'});`
          + (withFullText
            ? `把 documentText(正文)write 到 ${rel}`
            : `台账 ${docChars} 字超过回落阈值 ${FALLBACK_FULL_CHARS},默认不贴全文 —— 重跑 relay action=ledger full=true 取 documentText,或让主会话直写 ${rel}`)),
      nextActions: withFullText
        ? ['把 documentText 正文 write 到 writeTo']
        : [`重跑 relay action=ledger full=true 取全文(只多一次调用)`, `或让主会话/协调者直写 ${rel}`],
    })
  }

  /**
   * D-13(M-09):切档清场专用 —— 只 interrupt 绑定的旧子会话,**不删任务/台账历史**
   * (与 archive/deactivate 的收口不同;切档只是换角色集,历史仍要留着)。
   */
  async function stopBoundChildren(caller, slot) {
    const rootAgent = (rt.rootAgentOf && rt.rootAgentOf(caller))
      || rt.agentOf(rt.schedulerIdOf(caller))
      || (caller && rt.isRuntimeRoot(caller) ? caller : null)
    const stopped = []
    const stopErrors = []
    const sub = rt.subagentsSvc && rt.subagentsSvc()
    if (sub && typeof sub.interrupt === 'function' && rootAgent) {
      const bindings = slot && slot.roleAgents && typeof slot.roleAgents === 'object' ? slot.roleAgents : {}
      for (const role of Object.keys(bindings)) {
        const id = String((bindings[role] && bindings[role].agentId) || '')
        if (id === '') continue
        try {
          sub.interrupt(id, { kind: 'ancestor', agent: rootAgent })
          stopped.push(role)
        } catch (e) {
          stopErrors.push({ role, error: String((e && e.message) || e) })
        }
      }
    }
    return { stoppedSessions: stopped, stopErrors }
  }

  async function actionProfile(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const table = rt.profileTable()
    const cur = rt.currentProfileId(root)
    const want = String(a.profile || '')
    const pin = profilePinOf(root, table)
    if (want === '') {
      return {
        status: 'ok', root, current: cur, pinnedTo: pin || undefined,
        available: Object.keys(table).map((id) => ({
          id, label: table[id].label, coordinator: table[id].coordinator,
          roles: table[id].roles.map((r) => r.id),
          readonly: table[id].roles.filter((r) => r.readonly).map((r) => r.id),
        })),
        note: `当前档案 ${cur}`
          + (pin ? `(被 ${ACTIVE_REL} 的 profile=${pin} 钉死)` : '')
          + ';切换用 relay action=profile profile=<id>',
      }
    }
    if (!table[want]) {
      return {
        status: 'unknown_profile', root, available: Object.keys(table),
        note: `没有名为 ${want} 的档案`,
        nextActions: ['不传 profile 列出可用档案', 'relay action=status 看当前档案'],
      }
    }
    // F-05:切换档案是破坏性动作 —— 仅协调者/主会话
    const currentProfile = rt.resolveProfile(root, undefined).profile
    const denied = denyDestructive('profile', caller, root, currentProfile)
    if (denied) return denied
    // F-11:`.active` 的 profile= 钉死时切换不会生效 → 如实回 profile_pinned,不谎报成功
    if (pin !== '' && pin !== want) {
      return {
        status: 'profile_pinned', root, current: cur, pinnedTo: pin, requested: want,
        note: `${ACTIVE_REL} 里写了 profile=${pin} —— 档案被钉死,本次**没有切换**到 ${want}(切换不会生效,所以不谎报成功)`,
        nextActions: [
          `改/删项目根下 ${ACTIVE_REL} 里的 profile=${pin} 那行,再重试 relay action=profile profile=${want}`,
          `或保持固定:继续用档案 ${pin}`,
          'relay action=status 看当前档案与激活门',
        ],
      }
    }
    // D-13:切档是破坏性动作 —— 旧角色/等待/熔断桶不清掉,下一次派活会撞到"已登记"的幽灵绑定。
    // 默认**先出计划、要求 confirm**,不在模型只发一句 profile= 时静默打断正在跑的角色。
    const coord = coordinatorFor(root, currentProfile)
    const slot = rt.store.slotOf(root, currentProfile.id)
    const boundRoles = Object.keys((slot && slot.roleAgents) || {})
    const waitKeys = Object.keys(coord.waiting || {})
    const circuitCount = Object.keys(coord.relayTs || {}).length
    const needsClean = want !== cur && (boundRoles.length > 0 || waitKeys.length > 0 || circuitCount > 0)
    if (needsClean && a.confirm !== true) {
      return {
        status: 'profile_switch_needs_confirm', root, current: cur, requested: want, pinnedTo: pin || undefined,
        willClean: { roles: boundRoles, waits: waitKeys.length, circuits: circuitCount },
        note: `切换档案到 ${want} 会**解绑 ${boundRoles.length} 个旧角色(${boundRoles.join('/') || '无'})、`
          + `释放 ${waitKeys.length} 条等待、清空 ${circuitCount} 个熔断桶,并 interrupt 旧会话** —— 破坏性动作,本次**未执行**。`
          + `确认清场后重试:relay action=profile profile=${want} confirm=true`,
        nextActions: [
          `relay action=profile profile=${want} confirm=true(确认清场并切换)`,
          '先 relay action=status 看当前绑定/等待',
          '不切了:忽略本次',
        ],
      }
    }
    let cleanup = null
    if (needsClean) {
      const stopped = await stopBoundChildren(caller, slot)
      const releasedWaits = waitKeys.slice()
      for (const k of releasedWaits) coord.release(k)
      coord.relayTs = {}
      if (coord.timedOut && typeof coord.timedOut === 'object') coord.timedOut = {}
      const unbound = rt.roles.unbindAll(root)
      syncSlot(slot, coord)
      cleanup = {
        unboundRoles: unbound, releasedWaits,
        clearedCircuits: circuitCount,
        stoppedSessions: stopped.stoppedSessions,
        ...(stopped.stopErrors.length > 0 ? { stopErrors: stopped.stopErrors } : {}),
      }
    }
    rt.setActiveProfile(root, want)
    if (rt.invalidateSkills) rt.invalidateSkills()
    // 0.3.1:切档换角色集 —— 旧档案下的单写者租约随旧绑定一起作废,不能带到新档。
    const writeLeaseReleased = want !== cur ? releaseWriteLease(slot) : null
    // 0.4.0:切档换角色集/协调者 —— 自动续跑必须停(否则引擎会按旧进度往新档里派角色)。
    const autoFlowStopped = stopAutoFlow(slot)
    const persisted = persistNow()
    return {
      status: 'ok', root, current: want, pinnedTo: pin || undefined,
      roles: table[want].roles.map((r) => r.id),
      ...(cleanup ? { cleanup } : {}),
      ...(writeLeaseReleased ? { writeLeaseReleased } : {}),
      ...(autoFlowStopped.wasEnabled ? { autoFlowDisabled: { reason: 'profile_switch', note: '切档清场,自动续跑已关闭;要自动推进请重新 kickoff auto=true' } } : {}),
      persisted: persisted === null ? undefined : persisted,
      note: `已把这个项目的档案切到 ${want}(写进插件状态,按项目记住,不需要重启)`
        + (cleanup
          ? `;已清场:解绑 ${cleanup.unboundRoles.length} 个旧角色、释放 ${cleanup.releasedWaits.length} 条等待、`
            + `清 ${cleanup.clearedCircuits} 个熔断桶、interrupt ${cleanup.stoppedSessions.length} 个旧会话`
          : '')
        + (writeLeaseReleased ? `;已释放单写者租约 @${writeLeaseReleased.role}` : '')
        + (autoFlowStopped.wasEnabled ? ';已关闭自动续跑' : '')
        + (pin === want ? `;与 ${ACTIVE_REL} 的固定值一致` : ''),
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
    // feature.js 将提供 async 版(名字解析要读会话投影);未就绪时回退 sync 缓存版
    const rows = typeof rt.presetRowsAsync === 'function' ? await rt.presetRowsAsync() : rt.presetRows()
    const line = typeof rt.presetLineAsync === 'function' ? await rt.presetLineAsync() : rt.presetLine()
    return { status: 'ok', presets: rows, note: line }
  }

  /**
   * 收口时停掉项目绑定的子会话,并删除任务板上未删除的任务。
   * 只在 archive/deactivate 调用;任何单步失败都如实回传,不阻断插件的解绑/归档。
   */
  async function stopChildrenAndTasks(caller, slot, root, profile) {
    const rootAgent = (rt.rootAgentOf && rt.rootAgentOf(caller))
      || rt.agentOf(rt.schedulerIdOf(caller))
      || (caller && rt.isRuntimeRoot(caller) ? caller : null)
    const stopped = []
    const stopErrors = []
    const sub = rt.subagentsSvc && rt.subagentsSvc()
    if (sub && typeof sub.interrupt === 'function' && rootAgent) {
      const bindings = slot && slot.roleAgents && typeof slot.roleAgents === 'object' ? slot.roleAgents : {}
      for (const role of Object.keys(bindings)) {
        const id = String((bindings[role] && bindings[role].agentId) || '')
        if (id === '') continue
        try {
          sub.interrupt(id, { kind: 'ancestor', agent: rootAgent })
          stopped.push(role)
        } catch (e) {
          stopErrors.push({ role, error: String((e && e.message) || e) })
        }
      }
    }
    let tasksDeleted = 0
    const taskErrors = []
    // B-10:任务板按项目标签过滤。旧任务没有标签时**保守不删并告警** ——
    // 宁可留一条垃圾任务,也不能把同一主会话下另一个项目的任务删掉。
    const tasksKeptUntagged = []
    const tasksKeptOtherProject = []
    if (rt.teamBoard && typeof rt.teamBoard.enabled === 'function' && rt.teamBoard.enabled(rootAgent)) {
      let rows = []
      try { rows = rt.teamBoard.list(rootAgent) } catch (e) { taskErrors.push({ task: '', error: String((e && e.message) || e) }) }
      const projectOf = typeof rt.teamBoard.projectOf === 'function' ? rt.teamBoard.projectOf : () => ''
      for (const task of rows) {
        if (!task || !task.id || String(task.status || '') === 'deleted') continue
        const project = canonicalRoot(projectOf(task) || '')
        if (project === '') { tasksKeptUntagged.push(String(task.id)); continue }
        if (String(root || '') === '' || project !== canonicalRoot(root)) { tasksKeptOtherProject.push(String(task.id)); continue }
        const ok = await rt.teamBoard.drop(rootAgent, task)
        if (ok) tasksDeleted += 1
        else taskErrors.push({ task: String(task.id), error: 'delete 失败' })
      }
    }
    return { stopped, stopErrors, tasksDeleted, taskErrors, tasksKeptUntagged, tasksKeptOtherProject }
  }

  async function actionDeactivate(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const slot = rt.store.slotOf(root, resolved.profile.id)
    const coord = coordinatorFor(root, resolved.profile)
    // F-05:撤销开工是破坏性动作 —— 仅协调者/主会话
    const denied = denyDestructive('deactivate', caller, root, resolved.profile)
    if (denied) return denied
    const cleanup = await stopChildrenAndTasks(caller, slot, root, resolved.profile)
    if (!slot.enteredRoles && slot.roleAgents) slot.enteredRoles = slot.enteredRoles || {}
    const releasedWaits = Object.keys(coord.waiting)
    for (const k of releasedWaits) coord.release(k)
    const unbound = rt.roles.unbindAll(root)
    const writeLeaseReleased = releaseWriteLease(slot)
    // 0.4.0:撤销开工 = 生命周收口 —— 自动续跑一并关闭(引擎不能往已停工项目里派活)。
    const autoFlowStopped = stopAutoFlow(slot)
    rt.gate.deactivate(rt.store, root)
    // B-22:停工后技能可见性可能翻转 → 当场失效目录缓存
    if (typeof rt.invalidateSkills === 'function') { try { rt.invalidateSkills() } catch { /* ignore */ } }
    syncSlot(slot, coord)
    const persisted = persistNow()
    return {
      status: 'ok', root, projectId: root,
      releasedWaits, unboundRoles: unbound,
      ...(writeLeaseReleased ? { writeLeaseReleased } : {}),
      ...(autoFlowStopped.wasEnabled ? { autoFlowDisabled: { reason: 'deactivate', note: '撤销开工,自动续跑已关闭;要自动推进请重新 kickoff auto=true' } } : {}),
      stoppedSessions: cleanup.stopped,
      stopErrors: cleanup.stopErrors.length > 0 ? cleanup.stopErrors : undefined,
      tasksDeleted: cleanup.tasksDeleted,
      taskErrors: cleanup.taskErrors.length > 0 ? cleanup.taskErrors : undefined,
      tasksKeptUntagged: cleanup.tasksKeptUntagged.length > 0 ? cleanup.tasksKeptUntagged : undefined,
      tasksKeptOtherProject: cleanup.tasksKeptOtherProject.length > 0 ? cleanup.tasksKeptOtherProject : undefined,
      persisted: persisted === null ? undefined : persisted,
      note: `已撤销开工记忆:解绑 ${unbound.length} 个角色(@${unbound.join(', ') || '无'})、清空 ${releasedWaits.length} 条等待关系。`
        + (cleanup.stopped.length > 0 ? `已 interrupt ${cleanup.stopped.length} 个绑定子会话(@${cleanup.stopped.join(', ')})` : '没有可 interrupt 的绑定子会话')
        + (cleanup.stopErrors.length > 0 ? `;⚠️ ${cleanup.stopErrors.length} 个会话停止失败(见 stopErrors)` : '')
        + (cleanup.tasksDeleted > 0 ? `;已删除 ${cleanup.tasksDeleted} 条本项目任务` : '')
        + (cleanup.taskErrors.length > 0 ? `;⚠️ ${cleanup.taskErrors.length} 条任务删除失败(见 taskErrors)` : '')
        + (cleanup.tasksKeptUntagged.length > 0 ? `;⚠️ ${cleanup.tasksKeptUntagged.length} 条旧任务没有项目标签,保守**未删除**` : '')
        + (cleanup.tasksKeptOtherProject.length > 0 ? `;跳过 ${cleanup.tasksKeptOtherProject.length} 条属于其它项目的任务` : '')
        + (writeLeaseReleased ? `;已释放单写者租约 @${writeLeaseReleased.role}` : '')
        + (autoFlowStopped.wasEnabled ? ';已关闭自动续跑' : '')
        + `该抑制**已落盘、跨重启保留**;只有显式开工(kickoff / relay_spawn / workflow_state action=save)才解除。`
        + `\n注意:${ACTIVE_REL} 文件与已有的流程状态文档**仍会激活**这个项目 —— 要连它们一起关,得删文件。`,
      affects: { activeFileStillActivates: rt.gate.readActive(root).exists },
    }
  }

  /**
   * **F-16a `action=archive`:成功收口**。
   *
   * 生命周期以前只有"撤销"(deactivate),没有"完成";归档是**保留历史**的收口:
   *   · 标记 `slot.archivedAt`(之后 send 一律回 `archived`,kickoff 可重新开工并清标记);
   *   · 清等待图、解绑角色(不再接收互呼);
   *   · 写一条**终态台账行**(可追溯"这个项目什么时候收的口");
   *   · **不删除**项目槽与台账(历史与统计都留着)。
   * 权限与 deactivate 同档:仅协调者/主会话。
   */
  async function actionArchive(a, exec) {
    const caller = exec && exec.agent
    const rootInfo = rt.gate.resolveRootInfo(a, exec)
    const root = rootInfo.root
    const resolved = rt.resolveProfile(root, a.profile)
    const profile = resolved.profile
    const slot = rt.store.slotOf(root, profile.id)
    const coord = coordinatorFor(root, profile)
    const denied = denyDestructive('archive', caller, root, profile)
    if (denied) return denied
    const already = String(slot.archivedAt || '')
    if (already !== '') {
      return {
        status: 'ok', root, projectId: root, archived: true, alreadyArchived: true, archivedAt: already,
        note: `本项目早在 ${already} 就归档过了(本次未重复改状态/写台账)`,
        nextActions: [
          '要重新开工:relay action=kickoff(会清除归档标记)',
          '查历史:relay action=ledger / relay action=status verbose=true',
        ],
      }
    }
    const actorRole = callerRoleIn(root, caller) || MAIN_SESSION_ROLE
    const cleanup = await stopChildrenAndTasks(caller, slot, root, profile)
    const releasedWaits = Object.keys(coord.waiting)
    for (const k of releasedWaits) coord.release(k)
    const unbound = rt.roles.unbindAll(root)
    const writeLeaseReleased = releaseWriteLease(slot)
    // 0.4.0:归档 = 成功收口 —— 自动续跑关闭(归档后 engineTick 本来也早退,这里保证状态一致)。
    const autoFlowStopped = stopAutoFlow(slot)
    const archivedAt = makeTS()
    slot.archivedAt = archivedAt
    // B-22:归档后技能可见性翻转 → 当场失效目录缓存
    if (typeof rt.invalidateSkills === 'function') { try { rt.invalidateSkills() } catch { /* ignore */ } }
    rt.store.pushLedger(slot, {
      ts: archivedAt, from: actorRole, to: profile.coordinator,
      status: '🗄 归档收口', summary: '项目归档(成功收口)',
      note: `释放 ${releasedWaits.length} 条等待、解绑 ${unbound.length} 个角色;interrupt ${cleanup.stopped.length} 个子会话、删除 ${cleanup.tasksDeleted} 条任务;保留项目槽与台账历史(未删除)`,
    })
    syncSlot(slot, coord)
    const persisted = persistNow()
    return {
      status: 'ok', root, projectId: root, archived: true, archivedAt,
      releasedWaits, unboundRoles: unbound,
      ...(writeLeaseReleased ? { writeLeaseReleased } : {}),
      ...(autoFlowStopped.wasEnabled ? { autoFlowDisabled: { reason: 'archive', note: '已归档收口,自动续跑已关闭;要重新开工请 kickoff auto=true' } } : {}),
      stoppedSessions: cleanup.stopped,
      stopErrors: cleanup.stopErrors.length > 0 ? cleanup.stopErrors : undefined,
      tasksDeleted: cleanup.tasksDeleted,
      taskErrors: cleanup.taskErrors.length > 0 ? cleanup.taskErrors : undefined,
      tasksKeptUntagged: cleanup.tasksKeptUntagged.length > 0 ? cleanup.tasksKeptUntagged : undefined,
      tasksKeptOtherProject: cleanup.tasksKeptOtherProject.length > 0 ? cleanup.tasksKeptOtherProject : undefined,
      persisted: persisted === null ? undefined : persisted,
      note: `已归档收口(${archivedAt}):清空 ${releasedWaits.length} 条等待、解绑 ${unbound.length} 个角色,`
        + `interrupt ${cleanup.stopped.length} 个绑定子会话、删除 ${cleanup.tasksDeleted} 条本项目任务,并写了一条终态台账行。`
        + (cleanup.stopErrors.length > 0 ? `⚠️ ${cleanup.stopErrors.length} 个会话停止失败(见 stopErrors);` : '')
        + (cleanup.taskErrors.length > 0 ? `⚠️ ${cleanup.taskErrors.length} 条任务删除失败(见 taskErrors);` : '')
        + (cleanup.tasksKeptUntagged.length > 0 ? `⚠️ ${cleanup.tasksKeptUntagged.length} 条旧任务没有项目标签,保守**未删除**;` : '')
        + (cleanup.tasksKeptOtherProject.length > 0 ? `跳过 ${cleanup.tasksKeptOtherProject.length} 条属于其它项目的任务;` : '')
        + (writeLeaseReleased ? `已释放单写者租约 @${writeLeaseReleased.role};` : '')
        + (autoFlowStopped.wasEnabled ? '已关闭自动续跑;' : '')
        + '**没有删除**项目槽/台账历史;归档后 send 会被拒(回 archived)。',
      nextActions: [
        '要重新开工:relay action=kickoff(会清除归档标记并重新派角色)',
        '查历史:relay action=ledger / relay action=status verbose=true',
        '彻底停工(解绑+抑制):relay action=deactivate',
      ],
    }
  }

  // ── S10:status 默认精简视图的渲染器 ──────────────────────────────────────

  /**
   * 默认 status 只回"结论 + 关键告警 + 等待/绑定摘要 + nextActions"。
   * **所有告警都保留**:版本不一致/自证失效、Team 发送契约不兼容、`.active` 告警、
   * 宿主契约告警、store 不可写/阈值、落盘失败、超时释放、root 推断、归档状态。
   * 全量字段(`verbose=true`)仍走完整面板,排障不受影响。
   */
  function renderStatusBrief(v) {
    const lines = [`relay ${v.status || 'ok'}(精简视图;verbose=true 出全量)`]
    lines.push(...versionWarnLines(v.versions))
    if (v.channel) lines.push(v.channel)
    if (v.mainAddress) lines.push(`主会话地址:${v.mainAddress}(角色问用户/找调度者:relay action=send to=${v.mainAddress} msg=…)`)
    if (v.rootInferred === true) {
      lines.push(`⚠️ 项目根是**推断**的(来源=${v.rootSource || '未知'}) —— 要写项目请显式传 root=`)
    }
    const head = [`项目根:${v.projectRoot || v.root || '-'}`]
    if (v.profileId) head.push(`档案:${v.profileId}`)
    if (v.gate !== undefined) head.push(`激活门:${v.gate}${v.suppressed ? '(🔒 被用户 deactivate 过;kickoff 才解除)' : ''}`)
    if (v.archivedAt) head.push(`🗄 已归档:${v.archivedAt}`)
    lines.push(head.join(' | '))
    if (v.writeIsolation) {
      lines.push(`写隔离:${v.writeIsolation.mode} | 单写者租约:${v.writeIsolation.lease
        ? `@${v.writeIsolation.lease.role} 至 ${v.writeIsolation.lease.expiresAt}`
        : '无'}`)
    }
    // 0.4.0:自动续跑只在有记录(enabled/halted/起跑过)时占一行,健康时少刷屏
    if (v.autoFlow && (v.autoFlow.enabled || v.autoFlow.halted || v.autoFlow.startedAt || v.autoFlow.goal)) {
      const af = v.autoFlow
      const runnable = af.enabled === true && af.halted !== true && !(af.optIn && af.optIn.ok === false)
      const stateText = runnable ? '✓ 开启' : (af.halted === true ? '⏸ 已停(halted)' : '✗ 关')
      lines.push(`自动续跑:${stateText}${af.goal ? ` | goal=${clipCodePoints(af.goal, 40, { suffix: '…' })}` : ''}`
        + (af.lastTickAt ? ` | 最近 tick=${af.lastTickAt}` : '')
        + (!runnable && af.optIn && af.optIn.reason ? ` | ${af.optIn.reason}` : ''))
    }
    if (v.profilesHealth) {
      if (v.profilesHealth.error) lines.push(`⚠️ profiles.json 解析失败:${v.profilesHealth.error} —— 已保留上次成功加载的档案表;修好后自动生效`)
      for (const p of (v.profilesHealth.invalid || []).slice(0, 3)) lines.push(`⚠️ profiles.json 无效字段:${p.id}.${p.field}=${p.value}(${p.reason})`)
    }
    if (Array.isArray(v.staleBindings) && v.staleBindings.length > 0) {
      lines.push(`⚠️ 悬空绑定:${v.staleBindings.map((s) => `@${s.role}=${String(s.agentId).slice(0, 8)}…`).join('、')} —— 宿主不认识该 agent,重新派活会自动重绑`)
    }
    for (const w of (v.gateWarnings || [])) lines.push(`⚠️ .active 告警:${w}`)
    if (v.requirement) lines.push(String(v.requirement).split('\n')[0])
    const waitKeys = v.waiting ? Object.keys(v.waiting) : []
    const waitText = waitKeys.length === 0
      ? '无'
      : waitKeys.map((k) => {
        const w = v.waiting[k] || {}
        return `@${k}→@${w.to}(${w.ageSec === null || w.ageSec === undefined ? '?' : w.ageSec}s${w.legacy ? ',旧快照' : ''}${w.expired ? ',⚠️已超时,可 cleanup' : ''})`
      }).join(' ')
    const bindKeys = v.roleAgents ? Object.keys(v.roleAgents) : []
    const bindText = bindKeys.length === 0
      ? '无'
      : bindKeys.map((k) => {
        const r = v.roleAgents[k] || {}
        return `@${k}=${String(r.memberName || r.agentId || '').slice(0, 12)}`
      }).join(' ')
    lines.push(`等待:${waitText} | 绑定:${bindText}`)
    if (Array.isArray(v.waitCycles) && v.waitCycles.length > 0) {
      const cycText = v.waitCycles.map((cyc) => `${cyc.map((r) => `@${r}`).join('→')}→@${cyc[0]}`).join(' ')
      lines.push(`⚠️ 疑似死锁(只读图扫描,**未自动释放**):${cycText} —— 用 relay action=release from=<角色> 逐个释放,或 relay action=cleanup 清超时`)
    }
    if (v.tree) {
      const treeText = v.tree.available
        ? `${v.tree.count} 个成员` + (v.tree.reason ? `(${v.tree.reason})` : '')
        : `不可用(${v.tree.reason || ''})`
      lines.push(`subagent 树:${treeText}`)
    }
    if (v.taskBoard) {
      lines.push(`任务板:${v.taskBoard.enabled
        ? `${v.taskBoard.total} 条(待办 ${v.taskBoard.pending} / 进行 ${v.taskBoard.inProgress} / 完成 ${v.taskBoard.completed} / ready ${v.taskBoard.ready})`
        : `未启用(${v.taskBoard.reason || 'Team 未开启'})`}`)
      if (v.taskBoard.error) lines.push(`⚠️ 任务板错误:${v.taskBoard.error}`)
    }
    if (v.health) {
      const issues = []
      if (v.health.store && v.health.store.ok === false) issues.push(`store:${v.health.store.error || (v.health.store.blocked ? '锁存' : '不可写')}`)
      if (v.health.profiles && v.health.profiles.ok === false) issues.push(`profiles:${v.health.profiles.error || `${v.health.profiles.invalid} 个无效字段`}`)
      if (v.health.team && v.health.team.error) issues.push(`team:${v.health.team.error}`)
      if (v.health.skills && v.health.skills.ok === false) issues.push(`skills:${v.health.skills.error || '未注册'}`)
      if (issues.length > 0) lines.push(`⚠️ 健康检查:${issues.join(' | ')}`)
    }
    lines.push(`仲裁:${v.arbitration || 0} 条${v.arbitrationDropped ? `(累计淘汰 ${v.arbitrationDropped})` : ''}`
      + ` | 台账:${v.ledgerRows || 0} 行${v.ledgerRows > 0 && v.ledgerFileExists === false
        ? `(行已持久化于插件状态;${v.ledgerRel} 尚未导出,relay action=ledger 可生成)` : ''}`)
    // D-10:显式 ack 摘要(未确认/已确认/已处理 + 最多 5 行;verbose 看全量)
    if (v.pendingAcks && v.pendingAcks.total > 0) {
      const pa = v.pendingAcks
      lines.push(`确认回执:未确认 ${pa.sent} / 已确认 ${pa.acked} / 已处理 ${pa.done}`
        + (pa.failed > 0 ? ` / 投递失败 ${pa.failed}` : '')
        + (pa.dropped > 0 ? `(累计淘汰 ${pa.dropped} 条)` : ''))
      // D-15:超时只提醒(不改状态/不重发)
      if (ackOverdueNote(pa) !== '') lines.push(`  ⚠️ ${ackOverdueNote(pa)}`)
      for (const row of (pa.rows || []).slice(0, 5)) lines.push(`  ${ackRowLine(row)}`)
      if (pa.omitted > 0) lines.push(`  …另有 ${pa.omitted} 条(已完成/旧记录)未列出;verbose=true 看全量`)
    }
    for (const w of (v.contractWarnings || [])) lines.push(`⚠️ 宿主契约告警:${w}`)
    // store 只在有问题时占一行(健康时不刷屏;全量面板仍显示)
    if (v.store && (!v.store.enabled || v.store.blocked || v.store.ok !== true || v.store.warn === true || v.store.error)) {
      lines.push(`插件私有状态:${v.store.enabled
        ? (v.store.blocked ? '🔒 锁存(读不出来,本进程不落盘)' : (v.store.ok === true ? `可写(${v.store.bytes} 字节)` : '不可写(已降级内存态)'))
        : '纯内存(stateStore=memory)'}${v.store.error ? ` | ${v.store.error}` : ''}`)
      if (v.store.warn === true) {
        lines.push(`⚠️ 插件私有状态已 ${v.store.bytes}B ≥ 阈值 ${v.store.warnBytes}B —— 建议 stateStore=memory 或清理 state.json`)
      }
      if (Number(v.store.sweptLockTemps) > 0) lines.push(`清理崩溃残留:${v.store.sweptLockTemps} 个锁临时文件/隔离目录(运行期周期清扫,不是数据丢失)`)
    }
    for (const n of (v.nextActions || [])) lines.push(`→ ${n}`)
    return lines
  }

  /**
   * `relay action=engine` 的**专用渲染**(不复用 status 大面板):
   * 状态 / opt-in / 预算 / 暂停原因 / 本次 actions,一行一条。
   */
  function renderEngine(v) {
    const e = v.engine || {}
    const lines = []
    const head = [`relay engine ${v.engineState || 'status'}`, `state=${e.state || 'off'}`]
    if (v.phase) head.push(`phase=${v.phase}`)
    head.push(e.enabled === true ? 'opt-in=✓' : 'opt-in=✗')
    lines.push(head.join(' · '))
    const budget = e.budget || ENGINE_LIMITS
    lines.push(`预算:rounds=${e.rounds || 0} actions=${e.actions || 0} spawns=${e.spawns || 0} failures=${e.failures || 0}`
      + `(单步 ≤${budget.maxActionsPerStep} actions / ≤${budget.maxSpawnsPerStep} spawns;连续失败 ${budget.failuresBeforeHalt} 次 → halted)`)
    if (e.enabled !== true && e.optIn && (e.optIn.note || e.optIn.reason)) {
      lines.push(`未 opt-in:${e.optIn.note || e.optIn.reason}`)
    }
    if (e.enabledAt) lines.push(`启用:${e.enabledAt}${e.lastStepAt ? ` | 最近 step:${e.lastStepAt}` : ''}`)
    if (e.origin) lines.push(`引擎来源:${e.origin === 'autoFlow' ? '自动续跑(autoFlow)' : String(e.origin)}`)
    // 0.4.0 / 阶段2:自动续跑来源/状态(有记录才占行)
    const af = v.autoFlow
    if (af && (af.enabled || af.halted || af.startedAt || af.goal)) {
      const runnable = af.enabled === true && af.halted !== true && !(af.optIn && af.optIn.ok === false)
      const stateText = runnable ? '✓ 开启' : (af.halted === true ? '⏸ 已停(halted)' : '✗ 关')
      lines.push(`自动续跑:${stateText}`
        + (af.goal ? ` | goal=${clipCodePoints(af.goal, 40, { suffix: '…' })}` : '')
        + (af.startedAt ? ` | 起跑=${af.startedAt}` : '')
        + (af.lastTickAt ? ` | 最近 tick=${af.lastTickAt}` : '')
        + (!runnable && af.optIn && af.optIn.reason ? ` | ${af.optIn.reason}` : '')
        + (af.lastError ? ` | lastError=${af.lastError}` : ''))
    }
    if (v.note) for (const seg of String(v.note).split('\n')) lines.push(seg)
    const acts = Array.isArray(v.actions) ? v.actions : []
    if (acts.length > 0) {
      lines.push(`本次动作:${acts.map((x) => `@${x.role}=${x.status}${x.reason ? `(${x.reason})` : ''}`).join(' ')}`)
    }
    if (e.state === 'paused_on_requirement_gate') {
      lines.push(`⏸ D-7 硬停:${e.pausedReason || 'requirement_gate'}`
        + (e.pausedRoles && e.pausedRoles.length > 0 ? `;待派角色:${e.pausedRoles.map((r) => `@${r}`).join('/')}` : '')
        + (e.pendingRequirement ? ';已记录待确认需求' : ';需求字段未随回执返回'))
      lines.push('恢复条件:用户确认需求 + 主会话 workflow_state action=approve → relay action=engine engineState=step(引擎不会 approve/bypass)')
    }
    if (e.state === 'halted') lines.push(`🛑 已急停(state=halted)${e.lastError ? ` | lastError=${e.lastError}` : ''} —— relay action=engine engineState=on 重置并恢复`)
    if (e.lastAction) lines.push(`最近动作:${e.lastAction}${e.lastError ? ` | lastError=${e.lastError}` : ''}`)
    if (v.persisted === false) lines.push('⚠️ 本次引擎状态落盘失败:重启后可能丢失(见 relay action=status 的「插件私有状态」)')
    for (const n of (v.nextActions || [])) lines.push(`→ ${n}`)
    return lines
  }

  // ── 工具定义 ──────────────────────────────────────────────────────────────

  const ACTIONS = ['send', 'ack', 'task', 'kickoff', 'status', 'providers', 'presets', 'arbitrate', 'profile', 'ledger', 'release', 'cleanup', 'deactivate', 'archive', 'engine', 'help']
  /**
   * 只读角色允许的 action(手册 §6.4)。
   * `arbitrate` **不在**这里:它默认 peek,但 `drain=true` 会取出并清空唯一副本,
   * 只允许协调者或主会话调用(见 `arbitrateDeniedReason`);review 档案的协调者
   * 本身是只读,`execute()` 对它有一处特判(放行到 `arbitrateDeniedReason` 终审)。
   * `ack` **在**这里:显式确认不写工作区,只写插件私有状态(pendingAcks + 台账),
   * 且权限另由 `actionAck` 判(只有消息目标/协调者/主会话)。
   * `task` **不在**这里:改任务完成态是破坏性动作(会改别人任务的归属状态),仅协调者/主会话。
   * `engine` **在**这里,但 `execute()` 只放行 `engineState=status`(只读):on/off/halt/step
   * 会打开自动派活/急停整个项目,即使调用者是只读协调者也只回 `readonly_denied`。
   */
  const READONLY_OK_ACTIONS = ['send', 'ack', 'status', 'release', 'ledger', 'providers', 'presets', 'engine', 'help']

  const tool = {
    name: 'relay',
    description: '互呼:send=to+msg(或 answer 末行 @relay:;expectsAck=true 要求目标确认);ack=msgId;kickoff=goal(goal 指纹变化=新需求轮次,旧批准作废;auto=true 一句话开工);status=协调面(通道/等待/台账);'
      + 'task=任务完成/重开;engine=自动引擎(仅协调者/主会话);help=15 action 示例;from/to 可带 @;to=lead 是主会话;'
      + '只读见 help;项目面用 workflow_state action=status。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: '缺省 send;help 看示例;arbitrate 用 drain/limit;ack 用 msgId/state;task 用 taskId/taskStatus;engine 用 engineState',
        },
        engineState: {
          type: 'string',
          enum: ['on', 'off', 'halt', 'status', 'step'],
          description: 'engine:status=只读查看(默认)/on=启用(需 .active engine=on 且档案未关)/off=关闭/halt=急停/step=推进一轮',
        },
        goal: { type: 'string', description: 'kickoff 需求' },
        roles: { type: 'array', items: { type: 'string' }, description: 'kickoff 角色;缺省=档案 kickoffRoles;"all"=派齐' },
        auto: {
          type: 'boolean',
          description: '一句话开工:自动探测项目类型;未批准当前需求轮时只派协调者+架构,批准后由引擎自动续跑(不需 .active engine=on;engine halt/off 可停);显式 roles 优先',
        },
        bypass: { type: 'boolean', description: 'kickoff/spawn/send:未确认需求显式放行(主会话;每轮都要重新给;回执红字留痕)' },
        from: { type: 'string', description: '角色(可带 @);缺省=登记身份' },
        to: { type: 'string', description: '目标角色(可带 @)/lead;或 answer 末行 @relay:' },
        targetAgentId: { type: 'string', description: '精确目标 agent id' },
        msg: { type: 'string', description: '互呼正文' },
        expectsAck: { type: 'boolean', description: 'send:true=要求目标确认(生成 msgId)' },
        msgId: { type: 'string', description: 'ack:send 回执里的 msgId' },
        state: { type: 'string', enum: ['ack', 'done'], description: 'ack:ack=已确认(默认)/done=已处理' },
        taskId: { type: 'string', description: 'task:任务 id' },
        taskStatus: { type: 'string', enum: ['completed', 'reopened'], description: 'task:completed=标完成(默认)/reopened=重开' },
        note: { type: 'string', description: 'ack/task:备注(可选)' },
        answer: { type: 'string', description: '末行行首 @relay:<角色> <问题>' },
        project: { type: 'string', description: '熔断/去重隔离标签' },
        ...ROOT_PROP,
        profile: { type: 'string', description: '档案 id' },
        stateName: { type: 'string', description: '状态名后缀' },
        release: { type: 'boolean', description: 'send:成功后释放本次等待' },
        noDeliver: { type: 'boolean', description: 'true=干跑' },
        skipDedupe: { type: 'boolean', description: '跳过 60 秒去重' },
        force: { type: 'boolean', description: 'kickoff:强制重派' },
        confirm: { type: 'boolean', description: 'profile:确认清场(解绑/清等待/清熔断/interrupt)' },
        provider: { type: 'string', description: 'kickoff:provider' },
        drain: { type: 'boolean', description: 'arbitrate:true=取出' },
        limit: { type: 'integer', description: 'arbitrate 分页上限(默认 20)' },
        sinceSeq: { type: 'integer', description: 'ledger:seq>N 的增量' },
        verbose: { type: 'boolean', description: 'status:全量' },
      },
      required: [],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        const v = value || {}
        // WP-16:help 一页示例(不依赖项目状态)
        if (v.action === 'help') {
          const lines = ['relay help(每个 action 一行示例)']
          for (const row of (v.examples || [])) lines.push(`  ${row.action}: ${row.example}`)
          if (v.note) lines.push(String(v.note))
          for (const n of (v.nextActions || [])) lines.push(`→ ${n}`)
          return [{ type: 'text', text: lines.join('\n') }]
        }
        // S10:status 默认精简视图(全量仍走下面的完整面板)
        if (v.brief === true) return [{ type: 'text', text: renderStatusBrief(v).join('\n') }]
        // WP-24:engine 回执有专用渲染,不复用 status 大面板
        if (v.action === 'engine') return [{ type: 'text', text: renderEngine(v).join('\n') }]
        const lines = [`relay ${v.status || 'ok'}`]
        if (v.version) lines.push(`插件:${NAME} v${v.version}(本进程已加载)`)
        lines.push(...versionWarnLines(v.versions))
        if (v.channel) lines.push(v.channel)
    if (v.mainAddress) lines.push(`主会话地址:${v.mainAddress}(角色问用户/找调度者:relay action=send to=${v.mainAddress} msg=…)`)
        // F-09:root 是推断的就必须在**首屏**说清(写项目/建槽之前要看到)
        if (v.rootInferred === true) {
          lines.push(`⚠️ 项目根是**推断**的(来源=${v.rootSource || '未知'}) —— 要写项目请显式传 root=`)
        }
        if (v.projectRoot) lines.push(`项目根:${v.projectRoot} —— 本回执只对**这个根**有效(同名角色在别的项目里是另一个人)`)
        if (v.note) for (const seg of String(v.note).split('\n')) lines.push(seg)
        if (v.coordination) lines.push(`coordination=${v.coordination}`)
        // D-10:ack 回执(成功路径);被拒/未知走通用 note + nextActions
        if (v.action === 'ack' && v.status === 'ok' && v.msgId) {
          lines.push(`ack:msgId=${v.msgId} → ${v.state === 'done' ? '✅ 已处理' : '✅ 已确认'}(${v.from}→${v.to})`
            + (v.delegated ? ' [协调者/主会话代确认 delegated=true]' : '')
            + (v.already ? '(幂等:之前已确认,本次未改)' : ''))
        }
        // M-06/D-14:手动任务状态回写(成功/幂等/失败各一行,失败原因在字段里)
        if (v.action === 'task') {
          const head = `task:${v.taskId || '-'}${v.taskStatus ? ` → ${v.taskStatus}` : ''}`
          if (v.status === 'ok') {
            lines.push(`${head} ${v.taskStatus === 'reopened' ? '↻ 已重开' : '✅ 已完成'}`
              + (v.changed === false ? '(幂等:已是目标状态,未调用任务板)' : `(previous=${v.previousStatus || '-'})`))
          } else {
            lines.push(`task:${v.taskId || '-'} 未变更(${v.status}${v.previousStatus ? `,当前=${v.previousStatus}` : ''})`)
          }
        }
        if (v.replyClosed) lines.push(`回复闭合:${v.replyClosed}`)
        if (v.replyMode === true) lines.push('本次按**回覆**处理(回覆者自己也可能在等别人;不新建等待边)')
        if (v.replyExpired === true) lines.push('对方等待此前已超时释放;本次是迟到回覆(按回覆送达,不新建等待)')
        if (v.delegatedByMain) lines.push(`⚠️ ${v.delegatedNote}`)
        // F-03:回覆投递失败 → 原等待边保留(不静默,不谎报已闭合)
        if (v.replyWaitPreserved) {
          lines.push(`↩ 回覆投递失败:@${v.replyWaitPreserved.role} 的等待关系**已保留**(仍在等 @${v.replyWaitPreserved.waitingFor};可重试或 relay action=release)`)
        }
        if (v.replyWaitWillClose) lines.push(`👀 干跑:真实投递成功后才会闭合 @${v.replyWaitWillClose} 的等待(本次未动等待图)`)
        // F-06:干跑预判(零副作用)
        if (v.preview) {
          const pv = v.preview
          const bits = [`status=${pv.status}`]
          if (pv.busyOn) bits.push(`busyOn=@${pv.busyOn}`)
          if (pv.wouldDeadlock) bits.push(`wouldDeadlock=true${Array.isArray(pv.deadlockWouldClear) && pv.deadlockWouldClear.length ? `(拆环:${pv.deadlockWouldClear.join('→')})` : ''}`)
          if (pv.limit) bits.push(`窗口=${pv.limit.used}/${pv.limit.limit}`)
          lines.push(`编排预判(干跑):${bits.join(' | ')}${pv.note ? ` —— ${pv.note}` : ''}`)
        }
        if (v.delivery) {
          const d = v.delivery
          if (d.ok === false) {
            lines.push(`投递:✗ ${d.via || '-'} ${d.reason || ''}${d.code ? ` [${d.code}]` : ''}`)
            if (d.fallbackFromDirect) lines.push(`  ↳ 直投失败后已回落调度者代投,仍失败:${d.directError || '原因未知'}`)
          } else if (d.via === 'none' || d.skipped) {
            lines.push(`投递:— **仅判定,正文未投递**${d.note ? `(${d.note})` : ''}`)
          } else {
            lines.push(`投递:✓ ${d.via} → agent=${d.targetId || '-'}${d.messageId ? ` (msg=${String(d.messageId).slice(0, 8)})` : ''}`
              + (d.targetStatus === 'inactive' ? '(目标当时不在线,已按直投语义提交)' : '')
              + (d.fallbackFromDirect ? `;直投失败已回落调度者代投(${d.directError || '原因见字段'})` : ''))
          }
        }
        if (v.releasedOnFailure) lines.push('↩ 本次等待关系已释放(投递失败,避免悬挂等待)')
        // D-10:显式 ack 的回执(投递失败也带 msgId,但明确"未送达")
        if (v.expectsAck === true && v.msgId) {
          const ackState = v.ackState === 'delivery_failed'
            ? '⚠️ 本条**投递失败**,目标未收到确认指引;已记 pendingAcks=delivery_failed'
            : '等待目标确认'
          lines.push(`确认回执:msgId=${v.msgId}(${ackState};目标执行 relay action=ack msgId=${v.msgId},处理完加 state=done)`)
          if (v.pendingAcksDropped) {
            lines.push(`⚠️ pendingAcks 超过上限 ${PENDING_ACKS_MAX},本次淘汰最旧 ${v.pendingAcksDropped} 条(累计见 status)`)
          }
        }
        if (v.dedupeRolledBack) lines.push('↩ 本次去重已回滚(同一句话可直接重发)')
        if (v.arbitrationHint) lines.push(`→ ${v.arbitrationHint}`)
        if (Array.isArray(v.timedOut) && v.timedOut.length > 0) {
          for (const t of v.timedOut) lines.push(`⏱ 超时释放:@${t.role}(原在等 @${t.to})`)
        }
        if (v.action === 'cleanup') {
          lines.push(`cleanup:释放 ${Array.isArray(v.released) ? v.released.length : 0} 条超时等待`)
          if (v.persisted === false) lines.push('⚠️ cleanup 状态落盘失败:改动重启后可能丢失')
        }
        if (v.status === 'profile_switch_needs_confirm' && v.willClean) {
          lines.push(`切档预览:将解绑 ${(v.willClean.roles || []).length} 个角色(${(v.willClean.roles || []).join('/') || '无'});`
            + `释放 ${v.willClean.waits || 0} 条等待;清 ${v.willClean.circuits || 0} 个熔断桶`)
          lines.push('确认执行:relay action=profile profile=<id> confirm=true(会 interrupt 旧会话)')
        }
        if (v.cleanup) {
          lines.push(`切档清场:解绑 ${(v.cleanup.unboundRoles || []).length} 个角色、释放 ${(v.cleanup.releasedWaits || []).length} 条等待、`
            + `清 ${v.cleanup.clearedCircuits || 0} 个熔断桶、interrupt ${(v.cleanup.stoppedSessions || []).length} 个旧会话`)
          if (Array.isArray(v.cleanup.stopErrors) && v.cleanup.stopErrors.length > 0) lines.push(`⚠️ ${v.cleanup.stopErrors.length} 个旧会话停止失败(见 cleanup.stopErrors)`)
        }
        if (v.documentText) lines.push(v.documentText)
        if (v.documentTextOmitted === true) {
          lines.push(`全文已省略:${v.documentChars} 字(阈值 ${v.documentThreshold || FALLBACK_FULL_CHARS});重跑 action=ledger full=true 取 documentText`)
        }
        if (Array.isArray(v.preview)) {
          lines.push(v.readonly
            ? '台账预览(只读角色:只回最近几行摘要,不回全文):'
            : '台账预览(全文已省略,最近 5 行摘要):')
          for (const r of v.preview) lines.push(`  #${r.seq || '-'} ${r.ts} @${r.from}→@${r.to} [${r.status}] ${r.summary}`)
        }
        if (v.writeTo) lines.push(`落盘:插件直写失败,请把上面的 documentText(正文)write 到 ${v.writeTo}${v.writeError ? `(原因:${v.writeError})` : ''}`)
        if (v.written === true) lines.push('落盘:✓ 已由插件写入(无需再 write)')
        // ── status 面板 ──
        if (v.gate !== undefined) lines.push(`激活门:${v.gate}${v.gateSource && v.gateSource !== v.gate ? `(来源=${v.gateSource})` : ''}${v.suppressed ? ' | 🔒 本项目被**用户显式关闭**过(deactivate;显式开工即解除)' : ''}`)
        if (v.archivedAt) lines.push(`🗄 已归档收口:${v.archivedAt}(send 会被拒;kickoff 可重新开工并清标记;槽/台账历史保留)`)
        if (Array.isArray(v.gateWarnings)) for (const w of v.gateWarnings) lines.push(`⚠️ .active 告警:${w}`)
        if (v.rootSource) lines.push(`项目根来源:${v.rootSource}${v.rootInferred ? '(**推断**,不是你要的项目时请显式传 root=)' : ''}`)
        if (v.profileId) lines.push(`档案:${v.profileId}${Array.isArray(v.profiles) ? ` | 可用:${v.profiles.join('/')}` : ''}`)
        if (v.writeIsolation) {
          lines.push(`写隔离:${v.writeIsolation.mode} | 单写者租约:${v.writeIsolation.lease
            ? `@${v.writeIsolation.lease.role} 至 ${v.writeIsolation.lease.expiresAt}(到期自动释放;save/archive/切档会提前交还)`
            : '无'}`)
        }
        if (v.writeLeaseReleased) {
          lines.push(`写租约:已释放 @${v.writeLeaseReleased.role || '-'}`
            + `${v.writeLeaseReleased.expiresAt ? `(原至 ${v.writeLeaseReleased.expiresAt})` : ''}`)
        }
        if (v.profilesHealth) {
          if (v.profilesHealth.error) lines.push(`⚠️ profiles.json 解析失败:${v.profilesHealth.error} —— 已保留上次成功加载的档案表`)
          for (const p of (v.profilesHealth.invalid || []).slice(0, 5)) lines.push(`⚠️ profiles.json 无效字段:${p.id}.${p.field}=${p.value}(${p.reason})`)
        }
        if (Array.isArray(v.staleBindings) && v.staleBindings.length > 0) {
          lines.push(`⚠️ 悬空绑定(${v.staleBindings.length}):${v.staleBindings.map((s) => `@${s.role}=${String(s.agentId).slice(0, 8)}…`).join('、')} —— 重新派活会自动重绑`)
        }
        if (v.requirement) lines.push(String(v.requirement))
        if (v.waiting && Object.keys(v.waiting).length > 0) {
          lines.push('等待图:')
          for (const k of Object.keys(v.waiting)) {
            const w = v.waiting[k] || {}
            lines.push(`  @${k} 在等 @${w.to}(${w.ageSec}s${w.since ? `,自 ${w.since}` : ''})${w.legacy ? ' [旧快照:缺 since,已按 now 补]' : ''}${w.expired ? ' ⚠️ 已超时;relay action=cleanup 可显式释放' : ''}`)
          }
        }
        if (Array.isArray(v.waitCycles) && v.waitCycles.length > 0) {
          lines.push('⚠️ 疑似死锁环(只读图扫描,**未自动释放**):')
          for (const cyc of v.waitCycles) {
            lines.push(`  ${cyc.map((r) => `@${r}`).join('→')}→@${cyc[0]}`)
          }
          lines.push('  出路:relay action=release from=<角色>(逐个释放)或 relay action=cleanup(清超时);不要继续等这条链')
        }
        if (v.relayWindow) {
          const winMin = Math.round(Number(v.relayWindow.windowMs || 0) / 60000)
          lines.push(`熔断阈值:每对角色 ${v.relayWindow.limit} 次 / ${winMin} 分钟(来源:档案 relay.limit / relay.windowMs)—— 这是**节流**,不是惩罚;协调者 drain 后继续`)
        }
        if (v.roleAgents && Object.keys(v.roleAgents).length > 0) {
          lines.push('角色绑定:')
          for (const k of Object.keys(v.roleAgents)) {
            const r = v.roleAgents[k] || {}
            lines.push(`  @${k} → ${String(r.agentId || '').slice(0, 12)}${r.memberName ? ` (name=${r.memberName})` : ''}`)
          }
        }
        if (v.projectRoleNames && Object.keys(v.projectRoleNames).length > 0) {
          lines.push(`本项目子会话名:${Object.keys(v.projectRoleNames).map((k) => `${k}=${v.projectRoleNames[k]}`).join(' ')}`)
        }
        if (v.tree) {
          const treeText = v.tree.available
            ? `${v.tree.count} 个成员` + (v.tree.reason ? `(${v.tree.reason})` : '')
            : `不可用(${v.tree.reason || ''})`
          lines.push(`subagent 树:${treeText}`)
        }
        if (Array.isArray(v.subagentTree) && v.subagentTree.length > 0) {
          lines.push('subagent 树明细:')
          for (const r of v.subagentTree) {
            const indent = '  '.repeat(Math.min(4, Number(r.depth) || 0))
            const who = r.kind === 'child' ? (r.name || String(r.id).slice(0, 8)) : `[${r.kind}:${r.reason}]`
            lines.push(`  ${indent}${who}${r.label ? `(${r.label})` : ''} activity=${r.activity || '-'}${r.path ? ` path=${r.path}` : ''}`)
          }
        }
        if (v.taskBoard) {
          lines.push(`任务板:${v.taskBoard.enabled
            ? `${v.taskBoard.total} 条(待办 ${v.taskBoard.pending} / 进行 ${v.taskBoard.inProgress} / 完成 ${v.taskBoard.completed} / ready ${v.taskBoard.ready})`
            : `未启用(${v.taskBoard.reason || 'Team 未开启'})`}`)
          if (v.taskBoard.error) lines.push(`⚠️ 任务板错误:${v.taskBoard.error}`)
        }
        if (v.health) {
          const issues = []
          if (v.health.store && v.health.store.ok === false) issues.push(`store:${v.health.store.error || (v.health.store.blocked ? '锁存' : '不可写')}`)
          if (v.health.profiles && v.health.profiles.ok === false) issues.push(`profiles:${v.health.profiles.error || `${v.health.profiles.invalid} 个无效字段`}`)
          if (v.health.team && v.health.team.error) issues.push(`team:${v.health.team.error}`)
          if (v.health.skills && v.health.skills.ok === false) issues.push(`skills:${v.health.skills.error || '未注册'}`)
          if (issues.length > 0) lines.push(`⚠️ 健康检查:${issues.join(' | ')}`)
        }
        if (Array.isArray(v.taskBoardTasks) && v.taskBoardTasks.length > 0) {
          lines.push('任务板明细:')
          for (const t of v.taskBoardTasks) {
            lines.push(`  ${t.id} [${t.status}] ${t.subject}${t.owner ? ` @${t.owner}` : ''}${t.ready ? ' ready' : ''}${t.blockedBy && t.blockedBy.length ? ` blockedBy=${t.blockedBy.join(',')}` : ''}`)
          }
        }
        if (v.skillLine) lines.push(v.skillLine)
        if (v.apiSkillLine) lines.push(v.apiSkillLine)
        if (v.presetLine) lines.push(v.presetLine)
        if (Array.isArray(v.contractWarnings) && v.contractWarnings.length > 0) {
          for (const w of v.contractWarnings) lines.push(`⚠️ 宿主契约告警:${w}`)
        }
        if (v.ledgerRows !== undefined) {
          lines.push(`协作台账:${v.ledgerRows} 行`
            + (v.ledgerRows > 0 && v.ledgerFileExists === false
              ? ` | 行已持久化于插件状态;${v.ledgerRel} **尚未导出** —— relay action=ledger 可生成(不是数据丢失)`
              : ''))
        }
        if (v.arbitration !== undefined) lines.push(`仲裁队列:${v.arbitration} 条${v.arbitrationDropped ? `(累计淘汰 ${v.arbitrationDropped} 条)` : ''}`)
        // D-10:显式 ack 面板(verbose:最多 10 行 + 其余计数)
        if (v.pendingAcks && v.pendingAcks.total > 0) {
          const pa = v.pendingAcks
          lines.push(`确认回执(send expectsAck=true):未确认 ${pa.sent} / 已确认 ${pa.acked} / 已处理 ${pa.done}`
            + (pa.failed > 0 ? ` / 投递失败 ${pa.failed}` : '')
            + (pa.dropped > 0 ? `(累计淘汰 ${pa.dropped} 条)` : ''))
          // D-15:超时只提醒(行尾 ⚠️ overdue;不改状态/不重发)
          if (ackOverdueNote(pa) !== '') lines.push(`⚠️ ${ackOverdueNote(pa)}`)
          for (const row of (pa.rows || [])) lines.push(`  ${ackRowLine(row)}`)
          if (pa.omitted > 0) lines.push(`  …另有 ${pa.omitted} 条未列出(面板最多 ${pa.limit || ACK_ROWS_MAX} 条)`)
        }
        if (v.stats) {
          const s = v.stats.project || {}
          lines.push(`本项目统计(profile@根):互呼 ${s.relayCalls || 0} | 投递 ${s.deliveries || 0} | 失败 ${s.deliveryFailures || 0}`
            + ` | 回落 ${s.deliveryFallbacks || 0} | 去重 ${s.duplicates || 0} | 并线 ${s.busyMerged || 0} | 熔断 ${s.limitTrips || 0} | 死锁 ${s.deadlocks || 0}${s.lastError ? ` | 最后错误=${s.lastError}` : ''}`)
          const act = v.stats.activity || {}
          if (act && typeof act === 'object') {
            // 按 feature 提供的字段**通用渲染**(它可能新增 activity 键,这里不写死白名单)
            const bits = []
            for (const k of Object.keys(act)) {
              if (k === 'lastError') continue
              const raw = act[k]
              if (typeof raw === 'number' && raw > 0) bits.push(`${k}=${raw}`)
              else if (typeof raw === 'string' && raw !== '') bits.push(`${k}=${raw}`)
            }
            if (act.lastError) bits.push(`lastError=${act.lastError}`)
            if (bits.length > 0) lines.push(`进程活动:${bits.join(' | ')}`)
          }
          const life = v.stats.lifetime || {}
          if (life && typeof life === 'object') {
            const lb = []
            for (const k of Object.keys(life)) {
              const n = Number(life[k] || 0)
              if (n > 0) lb.push(`${k}=${n}`)
            }
            if (lb.length > 0) lines.push(`进程累计:${lb.join(' | ')}`)
          }
        }
        if (v.store) {
          const storeLine = `插件私有状态:${v.store.enabled
            ? (v.store.blocked
              ? '🔒 锁存(读不出来,本进程不落盘)'
              : (v.store.ok === true ? `可写(${v.store.bytes} 字节)` : '不可写(已降级内存态)'))
            : '纯内存(stateStore=memory)'}${v.store.error ? ` | ${v.store.error}` : ''}`
          lines.push(storeLine)
          if (v.store.warn === true) {
            lines.push(`⚠️ 插件私有状态已 ${v.store.bytes}B ≥ 阈值 ${v.store.warnBytes}B —— 建议 stateStore=memory 或清理 state.json`)
          }
          if (v.store.ok === null && v.store.enabled && !v.store.blocked) lines.push('ℹ️ 私有状态尚未尝试落盘(本进程还没写过)')
        }
        if (v.persisted === false) lines.push('⚠️ **本次状态落盘失败**:改动重启后可能丢失(见上面「插件私有状态」行)')
        if (v.presetAuto) lines.push(typeof v.presetAuto === 'string' ? v.presetAuto : String(v.presetAuto.view || ''))
        if (v.count !== undefined && Array.isArray(v.events)) {
          if (v.mode === 'peek') {
            lines.push(`仲裁 peek:本页 ${v.count} 条${v.remaining !== undefined ? `,队列共 ${v.remaining} 条` : ''}(**未清空**;drain=true 才取,可 limit 分页)`)
            if (v.bytes) lines.push(`队列字节:${v.bytes}B${v.truncatedCount ? `(${v.truncatedCount} 条原文已截断,入库字节≠原文)`:''}`)
            for (const e of v.events) {
              // B-16:入库截断必须显式标注;`bytes` 是入库字节,`originalBytes` 才是原文大小
              const sizeText = e.truncated === true
                ? `原文已截断,共 ${e.originalBytes} 字节(入库 ${e.bytes}B)`
                : `${e.bytes}B`
              lines.push(`--- ${e.ts} @${e.from}→@${e.to} [${e.reason}] ${sizeText} 摘要:${e.summary || ''}${e.summaryTruncated ? '…' : ''}`)
            }
          } else {
            lines.push(`仲裁取出:本次 ${v.count} 条,队列剩余 ${v.remaining !== undefined ? v.remaining : '?'} 条(队列上限 ${v.queueLimit};正文只有这一份,未取出的仍保留)`)
            if (v.truncatedCount) lines.push(`⚠️ ${v.truncatedCount} 条原文已截断(入库上限);回执的 text 只是截断稿,原文总字节见 events[].originalBytes`)
            for (const e of v.events) {
              const sizeText = e.truncated === true
                ? `原文已截断,共 ${e.originalBytes} 字节(入库 ${e.bytes}B)`
                : `${e.bytes}B`
              lines.push(`--- ${e.ts} @${e.from}→@${e.to} [${e.reason}] ${sizeText} ---\n${e.text}`)
            }
          }
        }
        if (v.incremental) {
          lines.push(`增量视图:sinceSeq=${v.sinceSeq} → 本次显示 ${v.rows} 行(lastSeq=${v.lastSeq},另有 ${v.remaining} 行未显示${v.written ? ';台账全文已由插件写入' : ';要重写全文请不传 sinceSeq'})`)
        }
        if (v.written === true) lines.push('本次文档已由插件写入工作区(无需再 write)')
        if (Array.isArray(v.spawned) || Array.isArray(v.skipped)) {
          lines.push(`开工:派 ${(v.spawned || []).length} / 跳过 ${(v.skipped || []).length} / 失败 ${(v.failed || []).length} / 被门拦 ${(v.deferred || []).length}${v.coordinatorAdded ? '(协调者已自动补上)' : ''}`)
          if (v.cycle) lines.push(`需求轮次:第 ${v.cycle} 轮${v.requirementCycle && v.requirementCycle.changed ? '(goal 指纹变化 → 新轮,旧批准作废)' : ''}`)
          // 0.4.0 / 阶段2:自动开工回执 —— 批准后由引擎按阶段自动续跑(不绕门、不代 approve)
          if (v.auto === true) {
            const pk = v.projectKind || {}
            const kindText = pk.kind === 'existing' ? '存量项目' : '新项目'
            const ev = Array.isArray(pk.evidence) && pk.evidence.length > 0
              ? `(证据:${pk.evidence.join('、')})`
              : '(无项目标记)'
            lines.push(`自动开工:autoMode=${v.autoMode || '-'} | 项目类型=${kindText}${ev}`)
            if (Array.isArray(v.autoRoles) && v.autoRoles.length > 0) {
              lines.push(`自动角色:${v.autoRoles.map((r) => `@${r}`).join('/')}`)
            }
            if (v.autoFlow && v.autoFlow.enabled === true) {
              lines.push('自动续跑:✓ 已开启(engine running;批准后按阶段继续派生产角色;engine halt/off 可停;不会自动 approve/bypass)')
            } else if (v.autoFlowDisabled) {
              lines.push(`自动续跑:✗ 未开启(${v.autoFlowDisabled.reason}:${v.autoFlowDisabled.note})`)
            }
            if (v.autoMode === 'gate') {
              lines.push('需求未批准:本次只派协调者+架构;批准后自动续跑(engine tick)继续派生产角色 —— 引擎不会 approve/bypass')
            } else if (v.autoMode === 'continue') {
              lines.push('当前轮需求已批准/已放行:本次派全档角色;之后由引擎按阶段自动续跑')
            } else if (v.autoMode === 'explicit') {
              lines.push('显式 roles 优先:auto 只补提示,不改派发范围;之后由引擎按阶段自动续跑')
            }
          }
          if (v.rolesDefaulted && v.auto !== true) {
            const mode = v.kickoffRolesMode || 'coordinator'
            if (mode === 'all') lines.push('开工范围:未传 roles,按档案 kickoffRoles=all **一次派齐全部角色**')
            else if (mode === 'list') lines.push('开工范围:未传 roles,按档案 kickoffRoles 列表默认派发')
            else lines.push('开工范围:默认**只派协调者**(D-6);要一次派齐传 roles=["all"]')
          }
          if (v.kickoffRolesInvalid) {
            lines.push(`⚠️ 档案 kickoffRoles=${v.kickoffRolesInvalid} 非法(期望 coordinator / all / 角色数组)—— 本次按 coordinator 回落`)
          }
          // F-02:主会话放行未确认需求必须**可见**(与 relay_spawn 的 bypassNote 同一句话)
          if (Array.isArray(v.bypassed) && v.bypassed.length > 0) {
            lines.push(v.bypassNote
              ? `${v.bypassNote}(本次:@${v.bypassed.join('、@')})`
              : `⚠️ 未确认即派活(主会话放行):@${v.bypassed.join('、@')} —— 需求确认门未登记,已记台账一笔`)
          }
          if (v.reactivated) lines.push(`↻ 已清除归档标记(${v.wasArchived})—— 本次是重新开工`)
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
      // WP-16:help 不解析 root/profile/激活门,任何状态下都能查(也不触发只读判定)。
      if (action === 'help') return actionHelp()
      // 只读角色:会派角色 / 改项目状态 / 切档案 / 归档 / 取出即清空的 action 一律拒
      // (执行期硬校验,不依赖白名单)。
      const callerRole = rt.roles.callerReadonly(rt.store, exec && exec.agent)
      if (callerRole.readonly && READONLY_OK_ACTIONS.indexOf(action) === -1) {
        // F-07:review 档案的协调者本身是只读 —— arbitrate 的最终授权由
        // arbitrateDeniedReason 判(它允许本项目的协调者/主会话),这里先放行到终审。
        let coordinatorPass = false
        if (action === 'arbitrate') {
          try {
            const root = rt.gate.resolveRootInfo(a, exec).root
            const profile = rt.resolveProfile(root, a.profile).profile
            coordinatorPass = callerIsCoordinator(root, profile, exec && exec.agent)
          } catch { coordinatorPass = false }
        }
        if (!coordinatorPass) {
          return {
            status: 'readonly_denied', action,
            callerRole: callerRole.role,
            note: `只读角色 @${callerRole.role} 不允许 relay action=${action}(它会派角色 / 改项目激活态 / 切档案 / 归档 / 取出即清空)。`
              + `只读角色可用:${READONLY_OK_ACTIONS.join('、')}。`,
            nextActions: ['把需求写成一条消息发给调度者(主会话),由它执行这个动作'],
          }
        }
      }
      /**
       * WP-24 / D-25:`engine` 在只读白名单里**只放行 status**。
       * on/off/halt/step 会打开自动派活或急停整个项目 —— 只读角色(即使 review 档案的
       * 协调者是只读)一律 `readonly_denied`,不进入 denyDestructive 的协调者放行分支。
       */
      if (callerRole.readonly && action === 'engine') {
        const es = String(a && a.engineState !== undefined && a.engineState !== null && String(a.engineState).trim() !== ''
          ? a.engineState
          : 'status').trim().toLowerCase()
        if (es !== 'status') {
          return {
            status: 'readonly_denied', action, engineState: es, callerRole: callerRole.role,
            note: `只读角色 @${callerRole.role} 不允许 relay action=engine engineState=${es}:它会打开自动派活/急停整个项目。`
              + '只读可用:relay action=engine engineState=status(只查看)。',
            nextActions: [
              '把需求写成一条消息发给调度者(主会话),由它执行 engineState=on/off/halt/step',
              'relay action=engine engineState=status(只读查看引擎状态)',
            ],
          }
        }
      }
      try {
        if (action === 'send') return await actionSend(a, exec)
        if (action === 'ack') return await actionAck(a, exec)
        if (action === 'task') return await actionTask(a, exec)
        if (action === 'kickoff') return await actionKickoff(a, exec)
        if (action === 'status') return await actionStatus(a, exec)
        if (action === 'release') return await actionRelease(a, exec)
        if (action === 'cleanup') return await actionCleanup(a, exec)
        if (action === 'arbitrate') return await actionArbitrate(a, exec)
        if (action === 'ledger') return await actionLedger(a, exec)
        if (action === 'profile') return await actionProfile(a, exec)
        if (action === 'providers') return await actionProviders(a, exec)
        if (action === 'presets') return await actionPresets(a, exec)
        if (action === 'archive') return await actionArchive(a, exec)
        if (action === 'engine') return await actionEngine(a, exec)
        return await actionDeactivate(a, exec)
      } catch (e) {
        // 编排层的异常绝不能把工具调用打成"未知失败":如实回报,让人看得到是哪一步
        return { status: 'error', action, note: `relay ${action} 执行失败:${String((e && e.message) || e)}`, stack: String((e && e.stack) || '').split('\n').slice(0, 4).join('\n') }
      }
    },
  }

  return {
    tool, actionSend, actionAck, actionTask, actionKickoff, actionStatus, actionRelease, actionCleanup, actionArbitrate, actionLedger,
    actionProfile, actionDeactivate, actionArchive, actionHelp, actionEngine, HELP_ROWS,
    coordinatorFor, syncSlot, releaseTimedOut, planFor,
    ACTIONS, READONLY_OK_ACTIONS, arbitrateDeniedReason, sweepWaitTimeouts, stopTimeoutSweeper,
    denyDestructive, callerIsCoordinator, previewRelay, pendingAcksView,
    /** WP-24:事件驱动入口(feature 的 tools/post-execute 调用);busy 锁在闭包里。 */
    engineTick,
    /** 供测试/排障:只读快照与 opt-in 判定的同源实现。 */
    engineSnapshot,
    engineOptIn,
  }
}
