/**
 * dsh-dev-workflow — **Agent Teams 任务板接入**(DSH 0.2.2 形态)。
 *
 * 0.2.2 的 `agentTeams` 不再是「具名成员 + mailbox」,而是**任务板**:
 *   `isEnabled / setEnabled / createTask / getTask / listTasks / updateTask`。
 * 角色本身由 `subagents.startActivation` 派成同一棵 subagent 树里的子会话,
 * 任务板只负责「谁做什么、做到哪」——两者合起来才是这一代的协作面。
 *
 * 本模块是**尽力而为**的薄适配:
 *   · Team 未启用 → 一律返回 `{enabled:false}` 并说明,不自行 `setEnabled`(那是用户选择);
 *   · 建任务/分配失败 → 记 `error` 回执,**不影响派角色本身**;
 *   · 任务读写都用 Team Lead(主会话根 Agent)作为 caller。
 */

import { canonicalRoot, clipCodePoints } from './text.js'

/** 任务字段长度上限(宿主 validation 的硬口径)。 */
const SUBJECT_MAX = 200
const DESC_MAX = 16384

/**
 * B-10:任务板按**项目根**打标,归档只删本项目的任务。
 * 标签写进 description 开头(宿主 createTask 的字段以 subject/description/writeScopes 为准,
 * 不假设有 tags 字段);旧任务没有标签时一律保守不删并告警,绝不按"全量删"处理。
 *
 * M-06:项目标签之后追加**角色标签** `[dsh-dev-workflow:role=<role>]`,让"角色完成 →
 * 把它的任务标完成"有可靠的定位依据(不靠 subject 文本/owner 猜)。项目标签必须仍在最前,
 * 这样描述被宿主截断时项目边界不会先丢。
 */
const PROJECT_TAG_PREFIX = '[dsh-dev-workflow:project='
const ROLE_TAG_PREFIX = '[dsh-dev-workflow:role='

function projectTag(root) {
  return `${PROJECT_TAG_PREFIX}${String(root || '')}]`
}

/** 从 `description` 里抠出某个标签的值(没有/写坏 → 空串)。 */
function tagValueOf(task, prefix) {
  const desc = String((task && task.description) || '')
  const start = desc.indexOf(prefix)
  if (start === -1) return ''
  const end = desc.indexOf(']', start)
  if (end === -1) return ''
  return desc.slice(start + prefix.length, end)
}

function projectOf(task) {
  return tagValueOf(task, PROJECT_TAG_PREFIX)
}

/** 角色标签(`[dsh-dev-workflow:role=be]`);空 role 由调用方决定不写。 */
function roleTag(role) {
  return `${ROLE_TAG_PREFIX}${String(role === undefined || role === null ? '' : role).trim()}]`
}

/** 任务所属角色(没有标签/写坏 → 空串)。 */
function roleOf(task) {
  return tagValueOf(task, ROLE_TAG_PREFIX)
}

/**
 * 按 code point 截断(不劈 emoji)—— 实现统一走 `text.clipCodePoints`(Q-03),
 * 这里只保留本模块的历史口径:**总长度含省略号**(截到 `max` 个码点,不是 `max`+`…`)。
 */
function clip(text, max) {
  const s = String(text === undefined || text === null ? '' : text)
  const limit = Number(max) > 0 ? Math.floor(Number(max)) : 0
  const chars = [...s]
  if (chars.length <= limit) return s
  return clipCodePoints(s, Math.max(0, limit - 1), { suffix: '…' })
}


/**
 * @param {{ctx:object}} deps
 */
export function createTeamBoard(deps) {
  const ctx = deps.ctx
  function svc() {
    try { return ctx.get('agentTeams') || null } catch { return null }
  }
  function available() {
    const t = svc()
    return !!(t
      && typeof t.isEnabled === 'function'
      && typeof t.createTask === 'function'
      && typeof t.updateTask === 'function'
      && typeof t.listTasks === 'function')
  }
  /** 这棵树是否启用了 Team(任务板);读不到一律按 false。 */
  function enabled(rootAgent) {
    if (!rootAgent || !available()) return false
    try { return svc().isEnabled(rootAgent) === true } catch { return false }
  }
  function unavailableReason(rootAgent) {
    if (!available()) return '宿主没有可用的 agentTeams 任务板服务'
    if (!rootAgent) return '拿不到 Team Lead(主会话根 Agent)'
    return '本项目未启用 Agent Teams 任务板(在设置里开启;插件不替你改)'
  }

  /**
   * 建一条 unowned 任务。
   * @returns {Promise<{enabled:boolean, task?:object, error?:string}>}
   */
  async function createTask(rootAgent, spec, signal) {
    if (!enabled(rootAgent)) return { enabled: false, error: unavailableReason(rootAgent) }
    const project = String((spec && spec.project) || '')
    const role = String((spec && spec.role) || '').trim()
    const body = String((spec && spec.description) || '无描述')
    const tags = []
    // 项目标签放在最前面:即使描述被宿主截断,标签也一定保留(归档时才敢按它过滤)。
    if (project !== '') tags.push(projectTag(project))
    // M-06:角色标签紧跟项目标签 —— 截断时先保住"哪个项目",再保住"哪个角色"。
    if (role !== '') tags.push(roleTag(role))
    const request = {
      subject: clip((spec && spec.subject) || '未命名任务', SUBJECT_MAX),
      description: clip(tags.length > 0 ? `${tags.join(' ')} ${body}` : body, DESC_MAX),
    }
    const scopes = Array.isArray(spec && spec.writeScopes) ? spec.writeScopes.map(String).filter(Boolean) : []
    if (scopes.length > 0) request.writeScopes = scopes
    // D-11/M-04:任务依赖在任务板留档(宿主 createTask 原生支持 blockedBy);调用方派活前自行判完成度。
    const blockedBy = Array.isArray(spec && spec.blockedBy) ? spec.blockedBy.map((x) => String(x).trim()).filter(Boolean) : []
    if (blockedBy.length > 0) request.blockedBy = blockedBy
    try {
      const task = await svc().createTask(rootAgent, request, signal)
      return { enabled: true, task }
    } catch (e) {
      return { enabled: true, error: String((e && e.message) || e) }
    }
  }

  /** 把任务分配给某个子会话(只有 Team Lead 能 reassign)。 */
  async function assign(rootAgent, task, ownerId, signal) {
    if (!task || !task.id || !ownerId) return { ok: false, reason: '缺少 task/owner' }
    try {
      const next = await svc().updateTask(rootAgent, {
        taskId: task.id,
        expectedRevision: Number(task.revision) || 1,
        action: 'reassign',
        owner: ownerId,
      }, signal)
      return { ok: true, task: next }
    } catch (e) {
      return { ok: false, reason: String((e && e.message) || e) }
    }
  }

  /** 删除一条未完成的任务(派角色失败时清场;失败不影响主流程)。 */
  async function drop(rootAgent, task, signal) {
    if (!task || !task.id) return false
    try {
      await svc().updateTask(rootAgent, {
        taskId: task.id,
        expectedRevision: Number(task.revision) || 1,
        action: 'delete',
      }, signal)
      return true
    } catch { return false }
  }

  /** 任务板健康(Q-06/E-05):list 失败不再静默返回 0 条,错误必须能被 status 看到。 */
  const health = { lastError: '', lastErrorAt: '', listFailures: 0, lastListCount: 0 }
  function recordError(message) {
    health.lastError = String(message || '未知错误')
    health.lastErrorAt = new Date().toISOString()
    health.listFailures += 1
  }

  /** 当前任务板(失败回空数组,但错误记进 health)。 */
  function list(rootAgent) {
    if (!enabled(rootAgent)) return []
    try {
      const rows = svc().listTasks(rootAgent)
      if (!Array.isArray(rows)) {
        recordError('listTasks 返回的不是数组')
        return []
      }
      health.lastListCount = rows.length
      return rows
    } catch (e) {
      recordError(`listTasks 失败:${String((e && e.message) || e)}`)
      return []
    }
  }

  function healthOf(rootAgent) {
    return {
      enabled: enabled(rootAgent),
      listFailures: health.listFailures,
      lastError: health.lastError,
      lastErrorAt: health.lastErrorAt,
      lastListCount: health.lastListCount,
    }
  }

  /** 给 status/ledger 用的紧凑摘要。 */
  function summary(rootAgent) {
    if (!enabled(rootAgent)) {
      return { enabled: false, reason: unavailableReason(rootAgent), total: 0, pending: 0, inProgress: 0, completed: 0, ready: 0, tasks: [] }
    }
    const rows = list(rootAgent)
    const count = (s) => rows.filter((r) => String(r && r.status) === s).length
    const tasks = rows
      .filter((r) => r && String(r.status) !== 'deleted')
      .slice(0, 100)
      .map((r) => ({
        id: String(r.id || ''),
        subject: String(r.subject || ''),
        status: String(r.status || ''),
        owner: String(r.ownerName || (r.ownerId ? String(r.ownerId).slice(0, 8) : '')),
        ready: r.ready === true,
        blockedBy: Array.isArray(r.blockedBy) ? r.blockedBy.map(String) : [],
        writeScopes: Array.isArray(r.writeScopes) ? r.writeScopes.map(String) : [],
        warnings: Array.isArray(r.writeScopeWarnings) ? r.writeScopeWarnings.map(String) : [],
      }))
    return {
      enabled: true,
      total: tasks.length,
      pending: count('pending'),
      inProgress: count('in_progress'),
      completed: count('completed'),
      ready: tasks.filter((t) => t.ready === true).length,
      tasks,
      ...(health.lastError !== '' ? { error: health.lastError } : {}),
    }
  }

  /**
   * 改一条任务的**完成态**(M-06 / D-14):`completed` → 宿主 `action:'complete'`,
   * `reopened` → `action:'reopen'`。`expectedRevision` 取任务当前 revision(乐观锁)。
   * 失败只回 `{ok:false, error}`,不抛。
   *
   * @param {object} rootAgent - Team Lead(主会话根 Agent)。
   * @param {object} task - 任务板返回的任务对象(需要 `id`/`revision`)。
   * @param {'completed'|'reopened'} next - 目标状态。
   * @returns {Promise<{ok:boolean, task?:object, error?:string}>}
   */
  async function changeStatus(rootAgent, task, next, signal) {
    const action = String(next) === 'completed' ? 'complete' : (String(next) === 'reopened' ? 'reopen' : '')
    if (!task || !task.id || action === '') {
      return { ok: false, error: `缺少 task 或任务状态非法(${String(next)})` }
    }
    try {
      const updated = await svc().updateTask(rootAgent, {
        taskId: task.id,
        expectedRevision: Number(task.revision) || 1,
        action,
      }, signal)
      return { ok: true, task: updated }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  }

  /**
   * **M-06 / D-14:角色完成后回写任务板**。
   *
   * 只认同项目(`projectOf`)+ 同 `role` 标签 + 未 `deleted`/`completed` 的任务:
   *   · 有 `in_progress` → `updateTask action:'complete'` → `{ok:true, taskId}`;
   *   · 只有 `pending` → `{ok:false, reason:'not_in_progress', taskId}` ——
   *     **绝不替角色 claim**(claim 会改 owner,等于插件假造"谁在做");
   *   · 无匹配 → `{ok:false, reason:'no_task'}`;
   *   · Team 未启用/服务缺失/列表失败 → `{ok:false, reason:'unavailable', error}`;
   *   · 改状态失败 → `{ok:false, reason:'complete_failed', taskId, error}`。
   *
   * 任何异常都在内部收口,**绝不抛** —— callers(save 回执)只把它当一条告警。
   *
   * @param {object} rootAgent - Team Lead(主会话根 Agent)。
   * @param {{root:string, role:string}} opts - 项目根 + 角色 id。
   * @returns {Promise<{ok:boolean, taskId?:string, reason?:string, error?:string}>}
   */
  async function completeRoleTask(rootAgent, opts) {
    const spec = opts && typeof opts === 'object' ? opts : {}
    const role = String(spec.role === undefined || spec.role === null ? '' : spec.role).trim()
    let root = ''
    try { root = canonicalRoot(spec.root) } catch { root = '' }
    try {
      if (role === '' || root === '') return { ok: false, reason: 'no_task' }
      if (!enabled(rootAgent)) return { ok: false, reason: 'unavailable', error: unavailableReason(rootAgent) }
      const failuresBefore = health.listFailures
      const rows = list(rootAgent)
      if (health.listFailures > failuresBefore) {
        return { ok: false, reason: 'unavailable', error: String(health.lastError || 'listTasks 失败') }
      }
      let target = null
      let pendingHit = null
      for (const task of rows) {
        if (!task || !task.id) continue
        const status = String(task.status || '')
        if (status === 'deleted' || status === 'completed') continue
        if (roleOf(task) !== role) continue
        let taskRoot = ''
        try { taskRoot = canonicalRoot(projectOf(task)) } catch { taskRoot = '' }
        if (taskRoot === '' || taskRoot !== root) continue
        if (status === 'in_progress') { target = task; break }
        if (status === 'pending' && !pendingHit) pendingHit = task
      }
      if (!target) {
        if (pendingHit) return { ok: false, reason: 'not_in_progress', taskId: String(pendingHit.id || '') }
        return { ok: false, reason: 'no_task' }
      }
      const taskId = String(target.id || '')
      const changed = await changeStatus(rootAgent, target, 'completed')
      if (changed.ok) return { ok: true, taskId }
      return { ok: false, reason: 'complete_failed', taskId, error: String(changed.error || 'updateTask 失败') }
    } catch (e) {
      return { ok: false, reason: 'error', error: String((e && e.message) || e) }
    }
  }

  return {
    available, enabled, createTask, assign, drop, list, summary, unavailableReason,
    projectTag, projectOf, roleTag, roleOf, changeStatus, completeRoleTask, health: healthOf,
  }
}
