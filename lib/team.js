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

/** 任务字段长度上限(宿主 validation 的硬口径)。 */
const SUBJECT_MAX = 200
const DESC_MAX = 16384

/**
 * B-10:任务板按**项目根**打标,归档只删本项目的任务。
 * 标签写进 description 开头(宿主 createTask 的字段以 subject/description/writeScopes 为准,
 * 不假设有 tags 字段);旧任务没有标签时一律保守不删并告警,绝不按"全量删"处理。
 */
const PROJECT_TAG_PREFIX = '[dsh-dev-workflow:project='

function projectTag(root) {
  return `${PROJECT_TAG_PREFIX}${String(root || '')}]`
}

function projectOf(task) {
  const desc = String((task && task.description) || '')
  const start = desc.indexOf(PROJECT_TAG_PREFIX)
  if (start === -1) return ''
  const end = desc.indexOf(']', start)
  if (end === -1) return ''
  return desc.slice(start + PROJECT_TAG_PREFIX.length, end)
}

function clip(text, max) {
  const chars = [...String(text === undefined || text === null ? '' : text)]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`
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
    const body = String((spec && spec.description) || '无描述')
    const request = {
      subject: clip((spec && spec.subject) || '未命名任务', SUBJECT_MAX),
      // 项目标签放在最前面:即使描述被宿主截断,标签也一定保留(归档时才敢按它过滤)。
      description: clip(`${project !== '' ? `${projectTag(project)} ` : ''}${body}`, DESC_MAX),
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

  return { available, enabled, createTask, assign, drop, list, summary, unavailableReason, projectTag, projectOf, health: healthOf }
}
