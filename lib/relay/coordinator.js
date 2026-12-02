/**
 * dsh-dev-workflow — **互呼协调器(等待图 / 熔断 / 仲裁提示)**
 *
 * 从 `lib/utils.js` 拆出:`RelayCoordinator` 类、等待环扫描、互呼标记解析与
 * 仲裁提示文案。全部是纯内存逻辑(不读写文件、不访问 `ctx`)。
 *
 * 依赖方向:`constants.js` → `text.js`(makeTS/numOr)→ 本模块 → `utils.js`(兼容转发)。
 * 本模块**只 import 常量与 text.js**,不 import utils.js,因此不会成环。
 */

import {
  MAIN_SESSION_ROLE,
  MARK_RE,
  PREFIXES,
  RELAY_LIMIT,
  RELAY_WINDOW_MS,
} from '../constants.js'
import { makeTS, numOr } from '../text.js'

// ── 回答末尾 @relay: 标记 ───────────────────────────────────────────────────

export function extractRelayMarks(text) {
  const all = extractRelayMarksAll(text)
  if (!all) return null
  const last = all[all.length - 1]
  return { to: last.to, msg: last.msg }
}

/**
 * 解析回答末尾的 `@relay:` 标记(数组形状;实际最多一条)。
 *
 * 修复口径:只认**最后一个非空行**,且只认这一行里的**第一个** `@relay:` 标记。
 *   · 正文里出现的 `@relay:`(引用、示例、历史回答)一律不算 —— 旧实现会把末行
 *     按空白拆成多条,一段引用就能凭空多投几次,甚至投给正文里点名的角色;
 *   · 末行之后的空行不影响(取最后一个**非空**行);
 *   · CR-only 文件也要能分行(与 parseActive 的换行口径一致)。
 *
 * @param {string} text - 回答正文。
 * @returns {Array<{to:string, msg:string}>|null} 解析出的标记(0 或 1 条),没有则 null。
 */
export function extractRelayMarksAll(text) {
  if (!text || typeof text !== 'string') return null
  const lines = text.split(/\r\n|\r|\n/).filter((ln) => ln.trim() !== '')
  if (lines.length === 0) return null
  const one = MARK_RE.exec(lines[lines.length - 1])
  if (!one) return null
  if (!/^[a-z][a-z0-9_-]*$/.test(one[1])) return null
  // 同一个末行里若还写了别的 @relay:,那是**正文文本**,不解析成第二条互呼。
  return [{ to: one[1], msg: String(one[2] === undefined || one[2] === null ? '' : one[2]).trim() }]
}

export function finish(parts, status, note, extra) {
  const out = { status, note, attempts: parts.slice() }
  if (extra) for (const k of Object.keys(extra)) out[k] = extra[k]
  return out
}

export function arbitrateHint(who, coordinatorRole) {
  const coordRole = String(coordinatorRole || '')
  // M-10:熔断是**节流**不是惩罚。阈值来自档案 `relay.limit`(默认 8,review 12),
  // 文案必须给出"取回后继续"的出路,不能让人以为踩了红线要等惩罚结束。
  const throttle = '这是**节流**,不是惩罚 —— 协调者 drain 后直接继续'
  if (who === MAIN_SESSION_ROLE || (coordRole !== '' && who === coordRole)) {
    return `用 relay action=arbitrate 可取回原文;${throttle}`
  }
  return `原文在仲裁队列里,但取回动作**只放行协调者 @${coordRole || '(未配置)'} 或调度者** —— 请让 @${coordRole || '调度者'} 调 relay action=arbitrate 取回;${throttle}`
}

// ── RelayCoordinator ────────────────────────────────────────────────────────

/**
 * **只读**扫描等待图里的环(A-01 / M-07)。
 *
 * 背景:`checkDeadlock` 是"边触发"的 —— 只有空闲方新建边时才判一次;三向合并
 * 可能把两个进程各自新增的边合成 `A→B, B→A`,而环两端都在 busy 时**永远**不会
 * 再触发检测,环会无症状活到超时。`relay action=status` 用本函数做一次全图扫描,
 * 只报告、不释放、不写盘(释放仍走 `release` / `cleanup`)。
 *
 * 口径与 `RelayCoordinator.checkDeadlock` 一致:
 *   · 每个节点最多一条出边(单等待位);
 *   · 指向主会话的边是"等调度者拍板"的终点,不是环;
 *   · 自环(`a→a`)也算环(正常 send 已拦 `self_send`,但合并可能造出来)。
 *
 * @param {object} waiting - `{ [role]: targetRole }` 的等待图。
 * @returns {string[][]} 每个环按遍历顺序给出角色 id(已轮转成字典序最小者开头);
 *   没有环时返回 `[]`。不修改入参。
 */
export function findWaitCycles(waiting) {
  const graph = waiting && typeof waiting === 'object' ? waiting : {}
  const done = new Set()
  const cycles = []
  for (const start of Object.keys(graph)) {
    if (start === MAIN_SESSION_ROLE || done.has(start)) continue
    const path = []
    const at = new Map()
    let cur = start
    while (cur !== '' && cur !== MAIN_SESSION_ROLE && Object.prototype.hasOwnProperty.call(graph, cur)) {
      if (done.has(cur)) break
      if (at.has(cur)) {
        const cyc = path.slice(at.get(cur))
        if (cyc.length > 0) cycles.push(canonicalCycle(cyc))
        break
      }
      at.set(cur, path.length)
      path.push(cur)
      const nxt = graph[cur]
      cur = nxt === undefined || nxt === null ? '' : String(nxt)
    }
    for (const node of path) done.add(node)
  }
  // 稳定输出:按环成员的字典序排序,便于断言/渲染对比
  cycles.sort((a, b) => a.join('\u0000').localeCompare(b.join('\u0000')))
  return cycles
}

/** 把环轮转成"字典序最小的角色开头",让同一环只有一种写法。 */
function canonicalCycle(roles) {
  if (roles.length <= 1) return roles.slice()
  let best = 0
  for (let i = 1; i < roles.length; i += 1) {
    if (String(roles[i]) < String(roles[best])) best = i
  }
  return roles.slice(best).concat(roles.slice(0, best))
}

export class RelayCoordinator {
  constructor(limit, windowMs) {
    this.waiting = {}
    this.waitMeta = {}
    this.relayTs = {}
    /**
     * 刚因**超时**释放的等待边(只在进程内,不落盘):
     * `{ [role]: { to, at } }`。目标在超时后才回覆时,按"回覆"处理 ——
     * 投递不建立新等待边,也不把提问方变成新的等待者(B-04 的第二半)。
     * 不持久化:重启后丢这条线索最多让一次回覆退化成普通转发,不会伪造等待。
     */
    this.timedOut = {}
    // 显式 0 必须生效(修复):旧实现 `Number(x) || 默认值` 会把 limit=0 / windowMs=0 吞掉。
    this.limit = numOr(RELAY_LIMIT, limit)
    this.windowMs = numOr(RELAY_WINDOW_MS, windowMs)
    /**
     * 能力探测位(F-06 dry-run 接口约定)。
     *
     * relay 层要在**不产生任何副作用**的前提下判"这次互呼会不会 busy/limit/deadlock",
     * 用来实现 `noDeliver` / `档案 autoDeliver:false` 的干跑。老版本 Coordinator 没有
     * 这个能力,relay 侧会先探测 `supportsDryRun === true` 再用 `tryRelay(...,{dryRun:true})`
     * 或 `preview()`;探测不到时它会用本地等价实现兜底 —— 所以这两个标志是稳定接口的一部分。
     */
    this.supportsDryRun = true
    this.supportsPreview = true
  }

  checkDeadlock(from, to) {
    let cur = to
    const seen = new Set()
    while (Object.prototype.hasOwnProperty.call(this.waiting, cur)) {
      if (seen.has(cur)) return false
      seen.add(cur)
      cur = this.waiting[cur]
      // 主会话不持有等待边,链尾到主会话是"等调度者拍板",不是环。
      if (cur === MAIN_SESSION_ROLE) return false
      if (cur === from) return true
    }
    return false
  }

  breakWaitChain(from, to) {
    let cur = to
    const cleared = []
    while (Object.prototype.hasOwnProperty.call(this.waiting, cur) && cleared.indexOf(cur) === -1) {
      cleared.push(cur)
      const nxt = this.waiting[cur]
      delete this.waiting[cur]
      delete this.waitMeta[cur]
      if (nxt === from) break
      cur = nxt
    }
    return cleared
  }

  windowCheck(from, to, project) {
    const key = `${from}\u0000${to}\u0000${project}`
    const now = Date.now()
    let dq = this.relayTs[key]
    if (!dq) { dq = []; this.relayTs[key] = dq }
    while (dq.length > 0 && now - dq[0] > this.windowMs) dq.shift()
    return { ok: dq.length < this.limit, used: dq.length, key }
  }

  release(from) {
    delete this.waiting[from]
    delete this.waitMeta[from]
    return true
  }

  /** 记下"这条边是超时释放的",供超时后的回覆按 reply 处理(进程内)。 */
  markTimedOut(role, to) {
    const r = String(role || '')
    if (r === '') return false
    this.timedOut[r] = { to: String(to || ''), at: Date.now() }
    return true
  }

  /** `role` 刚超时释放的边是不是在等 `from`?(是 → 本次回覆按 reply 处理) */
  timedOutFor(role, from) {
    const e = this.timedOut[String(role || '')]
    if (!e) return false
    return String(e.to || '') === String(from || '')
  }

  clearTimedOut(role) {
    delete this.timedOut[String(role || '')]
  }

  markWait(from, to, msg) {
    this.waiting[from] = to
    // 按 **code point** 截 120,不切出孤立代理项(修复:旧实现 slice 按 UTF-16 code unit,
    // 第 120 个位置正好落在 emoji 中间时会留下半个字符)。
    const chars = [...String(msg === undefined || msg === null ? '' : msg)]
    const clipped = chars.length > 120 ? chars.slice(0, 120).join('') : chars.join('')
    this.waitMeta[from] = { to, ts: makeTS(), since: Date.now(), msg: clipped }
  }

  /**
   * **只读**窗口计数:与 `windowCheck` 同一口径,但**不修剪、不创建** `relayTs` 条目。
   * dry-run 判定必须零副作用,不能为了数一个数就把空数组写进状态快照。
   * @returns {{ok:boolean, used:number, key:string}} 是否还可发、已用次数、分桶键。
   */
  windowUsed(from, to, project) {
    const key = `${from}\u0000${to}\u0000${project}`
    const dq = this.relayTs[key]
    if (!Array.isArray(dq)) return { ok: this.limit > 0, used: 0, key }
    const now = Date.now()
    const used = dq.filter((stamp) => now - stamp <= this.windowMs).length
    return { ok: used < this.limit, used, key }
  }

  /**
   * **只读**地算出"若此刻拆环,`breakWaitChain(from,to)` 会清掉哪些节点"。
   * 与 `breakWaitChain` 的遍历顺序一致(从 `to` 开始沿 waiting 链走到 `from`)。
   * @returns {string[]} 会被释放的等待节点(按遍历顺序)。
   */
  wouldBreakWaitChain(from, to) {
    const cleared = []
    let cur = to
    while (Object.prototype.hasOwnProperty.call(this.waiting, cur) && cleared.indexOf(cur) === -1) {
      cleared.push(cur)
      const nxt = this.waiting[cur]
      if (nxt === from) break
      cur = nxt
    }
    return cleared
  }

  /**
   * **零副作用判定**(F-06 dry-run 接口):若现在发这条互呼会得到什么结果。
   *
   * 不做任何写动作 —— 不 `markWait`、不 `relayTs.push`、不 `breakWaitChain`、
   * 不产生 arbitration/ledger/通知(也不调用调用方给的 writeBack)。返回形状与
   * `tryRelay` 对齐(`status` / `note` / `attempts`),另带 `dryRun:true` 与判定明细:
   *   · `done`     —— 无阻塞,可发;`limit` 给当前窗口用量;
   *   · `busy`     —— 发起方已有等待边(`busyOn` 是它在等的角色),正文将并线送达;
   *   · `limit`    —— 窗口超限(`limit:{used,limit}`,`arbitration` 是**将会**入队的记录);
   *   · `deadlock` —— 将形成等待环(`wouldDeadlock:true`,`deadlockWouldClear` 是**将会**拆掉的链)。
   *
   * relay 层用 `coord.supportsDryRun === true` 探测本能力,探测失败时可用本地等价实现。
   * @param {string} from - 发起角色 id。
   * @param {string} to - 目标角色 id。
   * @param {string} msg - 互呼正文(只用于判定与返回明细,不投递)。
   * @param {string} [project] - 项目分桶键(与 tryRelay 的 project 同义)。
   * @param {object} [opts] - `{bucket, coordinator, roles}`(与 tryRelay 同形)。
   * @returns {{status:string, note:string, attempts:Array, dryRun:true, [key:string]:any}} 判定结果。
   */
  preview(from, to, msg, project, opts) {
    const pkey = project || 'no-project'
    const o = opts || {}
    const bucket = String(o.bucket || pkey)
    const done = (status, note, extra) => finish([], status, note, Object.assign({ dryRun: true }, extra || {}))
    // B-04:回覆预览 —— 不判 busy/死锁(回覆不新建等待边),只判窗口与投递可行性。
    if (o.reply === true) {
      const winR = this.windowUsed(from, to, bucket)
      if (!winR.ok) {
        return done('limit', `@${from} 回覆超限(${winR.used}/${this.limit}),dryRun 判定:正文将扣进仲裁队列`, {
          limit: { used: winR.used, limit: this.limit },
          arbitration: { ts: makeTS(), from, to, msg, reason: 'limit', project: pkey },
          escalatedTo: '',
        })
      }
      return done('done', `dryRun 判定:本次按**回覆**处理,投递成功即闭合 @${to} 的等待(不新建等待边)`, {
        reply: true, wouldWait: null, wouldClose: String(to),
        limit: { used: winR.used, limit: this.limit },
      })
    }
    if (Object.prototype.hasOwnProperty.call(this.waiting, from)) {
      const prev = this.waiting[from]
      const winB = this.windowUsed(from, to, bucket)
      if (!winB.ok) {
        return done('limit', `@${from} 互呼超限(${winB.used}/${this.limit}),已熔断;dryRun 判定:正文将扣进仲裁队列`, {
          limit: { used: winB.used, limit: this.limit },
          arbitration: { ts: makeTS(), from, to, msg, reason: 'limit', project: pkey },
          escalatedTo: '',
        })
      }
      return done('busy', `@${from} 已在等待 @${prev};dryRun 判定:本次正文将并线送达 @${to}(等待关系不改写)`, {
        busyOn: prev, merged: true, delivered: false,
        limit: { used: winB.used, limit: this.limit },
      })
    }
    if (this.checkDeadlock(from, to)) {
      return done('deadlock', `@${from}→@${to} dryRun 判定:将形成死锁环(真发会拆环并熔断)`, {
        wouldDeadlock: true,
        deadlockWouldClear: this.wouldBreakWaitChain(from, to),
        arbitration: { ts: makeTS(), from, to, msg, reason: 'deadlock', project: pkey },
        escalatedTo: '',
      })
    }
    const win = this.windowUsed(from, to, bucket)
    if (!win.ok) {
      return done('limit', `@${from} 互呼超限(${win.used}/${this.limit}),已熔断;dryRun 判定:正文将扣进仲裁队列`, {
        limit: { used: win.used, limit: this.limit },
        arbitration: { ts: makeTS(), from, to, msg, reason: 'limit', project: pkey },
        escalatedTo: '',
      })
    }
    return done('done', `dryRun 判定:可转发给 @${to},等待目标回答`, {
      wouldWait: String(from) === MAIN_SESSION_ROLE ? null : { from, to },
      limit: { used: win.used, limit: this.limit },
    })
  }

  tryRelay(from, to, msg, project, writeBack, opts) {
    const ts = makeTS()
    const pkey = project || 'no-project'
    const parts = []
    const deliver = typeof writeBack === 'function' ? writeBack : () => true
    const o = opts || {}
    const bucket = String(o.bucket || pkey)
    /**
     * B-04:回覆语义。`o.reply === true` 时:
     *   · 不判 busy —— 回覆者自己可能在等别人,但这不影响它回答别人的问题;
     *   · 不判死锁 —— 回覆**不新建等待边**,不可能成环;
     *   · 不 `markWait` —— 回覆者的原等待边(若有)保持不动;
     *   · 投递失败也不 `release(from)` —— 它本来就不是本次建立的边。
     */
    const isReply = o.reply === true
    // F-06 干跑:只判"会不会 busy/limit/deadlock",不做任何写动作(见 preview 注释)。
    // 默认行为完全不变 —— 只有显式传 `dryRun: true` 才走这一支。
    if (o.dryRun === true) return this.preview(from, to, msg, project, o)
    const escalateTo = (notice) => {
      const coordRole = String(o.coordinator || '')
      if (coordRole === '') return { ok: false, target: '', reason: 'profile 未配协调者(coordinator 为空)' }
      const direct = coordRole !== from && coordRole !== to
      const candidates = direct ? [coordRole] : [MAIN_SESSION_ROLE]
      if (!direct) {
        const others = (Array.isArray(o.roles) ? o.roles : []).filter((r) => r !== from && r !== to && r !== coordRole)
        if (others.length > 0) candidates.push(others[0])
      }
      const tries = []
      for (const target of candidates) {
        // B-18:升级通知是 `escalate`,**不是**正文投递 —— 调用方不能把它当 delivery.ok
        const okc = deliver(target, notice, 'escalate') !== false
        tries.push({ target, delivered: okc })
        if (okc) break
      }
      const hit = tries.filter((t) => t.delivered)[0] || null
      parts.push({
        actor: 'escalate',
        target: hit ? hit.target : tries.map((t) => t.target).join(','),
        delivered: !!hit,
        kind: 'escalate',
      })
      if (hit) return { ok: true, target: hit.target, reason: '' }
      return {
        ok: false, target: '',
        reason: direct
          ? `协调者 @${coordRole} 投不出去(没有可用投递身份)`
          : `协调者 @${coordRole} 就是本次互呼的一方,且没有可投递的主会话或第三方角色`,
      }
    }

    if (!isReply && Object.prototype.hasOwnProperty.call(this.waiting, from)) {
      const prev = this.waiting[from]
      const winB = this.windowCheck(from, to, bucket)
      if (!winB.ok) {
        const lim = `${PREFIXES.circuit}本窗口互呼已达上限(${winB.used}/${this.limit}次)。本次互呼已熔断,正文**未投给 @${to}**、已扣进仲裁队列 —— ${arbitrateHint(from, o.coordinator)}。`
        const sentL = deliver(from, lim, 'notice') !== false
        parts.push({ actor: 'limit-breaker', target: from, delivered: sentL, used: winB.used, kind: 'notice' })
        const escL = escalateTo(`${PREFIXES.circuit}@${from}→@${to} 互呼超限(${winB.used}/${this.limit}),正文已扣进仲裁队列(用 relay action=arbitrate 取回),需要你裁决。`)
        return finish(parts, 'limit', `@${from} 互呼超限(${winB.used}/${this.limit}),已熔断;${escL.ok ? `升级已投给 @${escL.target}` : `升级**未投出**(${escL.reason})`}`, {
          arbitration: { ts, from, to, msg, reason: 'limit', project: pkey },
          ledger: { ts, from, to, summary: msg, status: '🔴 熔断-超限', note: `窗口内已 ${winB.used} 次(上限 ${this.limit});正文在仲裁队列(relay action=arbitrate 取回);升级${escL.ok ? `已投 @${escL.target}` : `未投出(${escL.reason})`}` },
          escalatedTo: escL.ok ? escL.target : '',
        })
      }
      this.relayTs[winB.key] = this.relayTs[winB.key] || []
      const stampB = Date.now()
      this.relayTs[winB.key].push(stampB)
      const forwardB = `${PREFIXES.forward}@${from} 直接向你提问(请直接回答,无需转述):\n${msg}`
      const sentB = deliver(to, forwardB, 'forward') !== false
      if (!sentB) {
        const arrB = this.relayTs[winB.key] || []
        const iB = arrB.lastIndexOf(stampB)
        if (iB !== -1) arrB.splice(iB, 1)
      }
      parts.push({ actor: 'forward-busy', target: to, delivered: sentB, kind: 'forward' })
      const noticeB = sentB
        ? `${PREFIXES.busy}你已有互呼在等 @${prev} 回答(等待关系保持不改写)。本次发给 @${to} 的正文已并线送达,无需重发。`
        : `${PREFIXES.busy}你已有互呼在等 @${prev} 回答(等待关系保持不改写)。⚠️ **本次发给 @${to} 的正文未送达**,请重发。`
      const sentI = deliver(from, noticeB, 'notice') !== false
      parts.push({ actor: 'busy-notice', target: from, delivered: sentI, kind: 'notice' })
      return finish(parts, 'busy', sentB
        ? `@${from} 已在等待 @${prev};本次正文已并线送达 @${to}(等待关系未改写)`
        : `@${from} 已在等待 @${prev};⚠️ 本次正文**未送达** @${to},请重发(等待关系未改写)`, {
        ledger: {
          ts, from, to, summary: msg,
          status: sentB ? '🔀 并线送达' : '⚠️ 并线失败',
          note: sentB ? `已在等 @${prev},等待图未改写` : `已在等 @${prev};**投递失败、正文未送达**,等待图未改写`,
        },
        busyOn: prev, delivered: sentB,
        merged: sentB,
      })
    }

    if (!isReply && this.checkDeadlock(from, to)) {
      const before = Object.assign({}, this.waiting)
      const cleared = this.breakWaitChain(from, to)
      const notice = `${PREFIXES.circuit}检测到互呼死锁环(你与 @${to} 互相等待)。本次互呼已熔断,正文**未投给 @${to}**、已扣进仲裁队列 —— ${arbitrateHint(from, o.coordinator)}。请暂停等待,回到主任务。`
      const sentD = deliver(from, notice, 'notice') !== false
      parts.push({ actor: 'deadlock-breaker', target: from, delivered: sentD, cleared, kind: 'notice' })
      const notified = []
      for (const n of cleared) {
        if (n === from) continue
        const wasWaitingFor = String(before[n] || '')
        const nNotice = `${PREFIXES.circuit}检测到互呼环并已拆环:你等 @${wasWaitingFor || '(未知)'} 的等待关系**已被释放**,不必再等那条回覆。请回到主任务,或重新发起互呼。`
        const okn = deliver(n, nNotice, 'notice') !== false
        notified.push({ role: n, wasWaitingFor, delivered: okn })
      }
      if (notified.length > 0) parts.push({ actor: 'deadlock-notify', targets: notified.map((x) => x.role).join(','), delivered: notified.every((x) => x.delivered), kind: 'notice' })
      const escD = escalateTo(`${PREFIXES.circuit}@${from}→@${to} 形成死锁环(已拆环:${cleared.join('→') || '无'};已通知 ${notified.length} 个中间节点),正文在仲裁队列(用 relay action=arbitrate 取回),需要你裁决。`)
      return finish(parts, 'deadlock', `@${from}→@${to} 形成死锁环,已拆环并熔断;${escD.ok ? `升级已投给 @${escD.target}` : `升级**未投出**(${escD.reason})`}`, {
        arbitration: { ts, from, to, msg, reason: 'deadlock', project: pkey },
        ledger: {
          ts, from, to, summary: msg, status: '🔴 熔断-死锁',
          note: `${escD.ok ? `升级已投 @${escD.target}` : `升级未投出(${escD.reason})`};拆环:${cleared.join('→') || '无'};已通知 ${notified.length} 个中间节点${notified.filter((x) => !x.delivered).length > 0 ? `(其中 ${notified.filter((x) => !x.delivered).length} 个通知**未送达**)` : ''}`,
        },
        deadlockCleared: cleared,
        deadlockNotified: notified,
        escalatedTo: escD.ok ? escD.target : '',
      })
    }

    const win = this.windowCheck(from, to, bucket)
    if (!win.ok) {
      const notice = `${PREFIXES.circuit}本窗口互呼已达上限(${win.used}/${this.limit}次)。本次互呼已熔断,正文**未投给 @${to}**、已扣进仲裁队列 —— ${arbitrateHint(from, o.coordinator)}。`
      const sentL = deliver(from, notice, 'notice') !== false
      parts.push({ actor: 'limit-breaker', target: from, delivered: sentL, used: win.used, kind: 'notice' })
      const esc = escalateTo(`${PREFIXES.circuit}@${from}→@${to} 互呼超限(${win.used}/${this.limit}),正文已扣进仲裁队列(用 relay action=arbitrate 取回),需要你裁决。`)
      return finish(parts, 'limit', `@${from} 互呼超限(${win.used}/${this.limit}),已熔断;${esc.ok ? `升级已投给 @${esc.target}` : `升级**未投出**(${esc.reason})`}`, {
        arbitration: { ts, from, to, msg, reason: 'limit', project: pkey },
        ledger: { ts, from, to, summary: msg, status: '🔴 熔断-超限', note: `窗口内已 ${win.used} 次(上限 ${this.limit});正文在仲裁队列(relay action=arbitrate 取回);升级${esc.ok ? `已投 @${esc.target}` : `未投出(${esc.reason})`}` },
        escalatedTo: esc.ok ? esc.target : '',
      })
    }

    // 主会话是调度者,不参与等待图:它发出的互呼不建立自己的等待边。
    // `noWaitEdge`(主会话显式代某个角色记账)同理 —— 被代记的角色并没有真的在等。
    if (!isReply && o.noWaitEdge !== true && String(from) !== MAIN_SESSION_ROLE) this.markWait(from, to, msg)
    this.relayTs[win.key] = this.relayTs[win.key] || []
    const stamp = Date.now()
    this.relayTs[win.key].push(stamp)
    const forward = isReply
      ? `${PREFIXES.forward}@${from} 回覆你(直接送达,无需转述):\n${msg}`
      : `${PREFIXES.forward}@${from} 直接向你提问(请直接回答,无需转述):\n${msg}`
    const sent = deliver(to, forward, 'forward') !== false
    parts.push({ actor: 'forward', target: to, delivered: sent, kind: 'forward' })
    if (!sent) {
      const arr = this.relayTs[win.key] || []
      const i = arr.lastIndexOf(stamp)
      if (i !== -1) arr.splice(i, 1)
      // 回覆 / 代记本来就没有建立本次的边,失败不能去删别人的等待边。
      if (!isReply && o.noWaitEdge !== true) this.release(from)
      return finish(parts, 'no_reply', `@${to} 无已知 agent 会话,转发失败`)
    }
    return finish(parts, 'done', isReply ? '已投递回覆' : '已转发,等待目标回答', {
      ...(isReply ? { reply: true } : {}),
      limitToken: { key: win.key, stamp },
    })
  }

  snapshot() {
    return {
      waiting: Object.assign({}, this.waiting),
      waitMeta: Object.assign({}, this.waitMeta),
      relayTs: JSON.parse(JSON.stringify(this.relayTs)),
    }
  }

  hydrate(snap) {
    if (!snap || typeof snap !== 'object') return this
    this.waiting = Object.assign({}, snap.waiting || {})
    /**
     * B-17:旧快照/旧版本写的等待边可能**没有 `since`**(或写了 `0`/脏值)。
     * 旧实现把 `since<=0` 当成"永不过期",这种边会一直挂到人工 cleanup。
     * 水合时补 `since=Date.now()` 并标 `legacy:true`,让超时逻辑重新有起点;
     * `releaseTimedOut` 另外对 `since<=0` 直接按超时处理(fail-safe,见 relay-tool)。
     */
    const now = Date.now()
    this.waitMeta = {}
    const metaSrc = snap.waitMeta && typeof snap.waitMeta === 'object' ? snap.waitMeta : {}
    for (const role of Object.keys(metaSrc)) {
      const raw = metaSrc[role]
      const meta = raw && typeof raw === 'object' ? Object.assign({}, raw) : { to: '' }
      if (!(Number(meta.since) > 0)) {
        meta.since = now
        meta.legacy = true
      }
      this.waitMeta[role] = meta
    }
    // 有等待边、却没有对应 waitMeta 的旧快照同样补上(否则永远算不出年龄)
    for (const role of Object.keys(this.waiting)) {
      if (this.waitMeta[role]) continue
      this.waitMeta[role] = { to: String(this.waiting[role] || ''), since: now, legacy: true }
    }
    this.relayTs = {}
    const src = snap.relayTs || {}
    for (const k of Object.keys(src)) this.relayTs[k] = Array.isArray(src[k]) ? src[k].slice() : []
    return this
  }
}
