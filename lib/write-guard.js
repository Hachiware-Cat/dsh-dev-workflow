/**
 * dsh-dev-workflow — **L1 运行期写守卫 + 单写者租约**(0.3.1 / WP-26 写隔离)。
 *
 * 这一层解决的是 L0(`relay_spawn` 派活前的 writeScopes 冲突预检)**管不到**的现场:
 * 任务板预检只比较"派活那一刻"的未完成任务;角色跑起来之后,`write` / `edit` 的每个目标
 * 路径才是真正的写入点。本模块给出**纯函数**判定,feature.js 的 `tools/execute` 中间件
 * 负责把判定接到工具调用上。
 *
 * 判定口径(详见 docs/workflow 决策记录 D-26):
 *   ① **越出项目根** → 一律拒绝(即使 warn 模式 / 主会话;越界不是"作用域冲突",是边界)。
 *   ② **例外**(始终放行,日志标注):`docs/workflow/**`、`AGENTS.md`、`.active`。
 *      状态文档/台账/需求文档都在这下面 —— 角色即使没有 writeScopes 也必须能汇报状态。
 *   ③ **无角色绑定**(主会话 / 未登记为角色的会话)→ 不受写作用域与租约限制(① 仍生效)。
 *   ④ **有角色绑定**:
 *      · 绑定 `writeScopes` 为空 → warn 放行 / enforce 拒绝 `no_write_scope`;
 *      · 目标不在任一 scope 前缀内 → warn 放行 / enforce 拒绝 `write_scope_denied`;
 *      · 同项目单写者租约被**别的角色**持有且未过期 → warn 放行 / enforce 拒绝 `write_lease_busy`;
 *      · 无租约 / 已过期 / 自己持有 → 允许,并刷新 `{role,agentId,at,expiresAt}`(默认 TTL 15 分钟)。
 *
 * **已知边界(不是 bug)**:本层只拦 `write` / `edit` 两个工具。`pwsh` / `bash` 可以写任意
 * 文件,本守卫**不扫描 shell 命令** —— 正则扫命令既不可靠又会误伤;L1 的承诺是"让误写
 * 变成显式冲突",不是"沙箱"。彻底隔离要等工作区/worktree(0.4 候选)。
 *
 * 纯函数原则:这里不读写文件、不碰 ctx、不落盘;租约状态的持久化在 store.js,
 * 装配/异常兜底在 feature.js。守卫自己抛错时由 feature **fail-open + logger.warn**
 * (守卫 bug 不能卡死所有写);但本模块明确返回的拒绝在 enforce 下**必须生效**。
 */

import path from 'node:path'

import { makeTS } from './utils.js'

/** 本守卫拦的工具名(只拦落盘写入,不拦 read/search/派生工具)。 */
export const WRITE_TOOL_NAMES = ['write', 'edit']

/**
 * 单写者租约默认 TTL:15 分钟。与 `utils.normalizeProfile` 里的档案默认值同口径
 * (utils.js 的导出面被测试钉死,不能从那里导出这个常量)。
 */
export const DEFAULT_WRITE_LEASE_TTL_MS = 15 * 60 * 1000
/** 别名:租约默认 TTL。 */
export const WRITE_LEASE_TTL_MS = DEFAULT_WRITE_LEASE_TTL_MS

/** `warn` / `enforce`(大小写不敏感);其它值返回空串。 */
function writeIsolationValue(v) {
  const s = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
  return s === 'warn' || s === 'enforce' ? s : ''
}

/**
 * **生效的写隔离档位**:`active.writeIsolation || profile.writeIsolation`(项目级覆盖档案)。
 * 读不懂的配置一律按 `warn`(旧项目行为),绝不让脏配置悄悄变成 enforce。
 */
export function effectiveWriteIsolation(profile, active) {
  const fromActive = writeIsolationValue(active && active.writeIsolation)
  if (fromActive !== '') return fromActive
  const fromProfile = writeIsolationValue(profile && profile.writeIsolation)
  return fromProfile === 'enforce' ? 'enforce' : 'warn'
}

/**
 * 始终放行的例外(项目相对路径)。`docs/workflow/**` 是前缀,其余是精确匹配。
 * 例外不看模式、不看租约 —— 否则角色连"汇报自己卡住了"的状态文档都写不了。
 */
export const WRITE_SCOPE_EXCEPTION_PREFIX = 'docs/workflow'
export const WRITE_SCOPE_EXCEPTION_FILES = ['AGENTS.md', '.active']

/** 路径归一:`\` → `/`、去 `./`、合并重复 `/`、去尾 `/`。 */
export function normalizeRelPath(value) {
  let s = String(value === undefined || value === null ? '' : value).trim().replace(/\\/g, '/')
  s = s.replace(/^\.\//, '')
  s = s.replace(/\/{2,}/g, '/')
  return s.replace(/\/+$/, '')
}

/**
 * 写作用域归一 + 去重保序。空项 / `.` 跳过(作用域是**前缀**,空前缀等于全仓放行,
 * 不能让一个手滑的 `['']` 把隔离变成摆设)。
 */
export function normalizeScopeList(scopes) {
  const list = Array.isArray(scopes) ? scopes : (typeof scopes === 'string' ? [scopes] : [])
  const out = []
  for (const raw of list) {
    const s = normalizeRelPath(raw)
    if (s === '' || s === '.') continue
    if (out.indexOf(s) === -1) out.push(s)
  }
  return out
}

/**
 * `write` / `edit` 的目标路径。取 `file_path`(DSH 当前 schema)或 `path`(兼容形状),
 * `resolve(root, raw)` 后算相对路径;越出 root → `outside:true`。
 *
 * @returns {{outside:boolean,relPath:string,absPath:string,known:boolean,rawPath:string,pathKey:string,root:string,noRoot:boolean}}
 */
export function resolveWriteTarget(input) {
  const o = input && typeof input === 'object' ? input : {}
  const toolName = String(o.toolName || '')
  const root = String(o.root === undefined || o.root === null ? '' : o.root).trim()
  const args = o.args && typeof o.args === 'object' ? o.args : {}
  let rawPath = ''
  let pathKey = ''
  for (const key of ['file_path', 'filePath', 'path']) {
    const v = args[key]
    if (typeof v === 'string' && v.trim() !== '') { rawPath = v.trim(); pathKey = key; break }
  }
  const out = {
    toolName, root, rawPath, pathKey,
    outside: false, known: false, noRoot: false,
    relPath: '', absPath: '',
  }
  if (root === '') { out.noRoot = true; return out }
  if (rawPath === '') return out
  const rootAbs = path.resolve(root)
  const abs = path.resolve(rootAbs, rawPath)
  const rel = path.relative(rootAbs, abs)
  out.known = true
  out.absPath = abs
  out.relPath = normalizeRelPath(rel)
  // Windows 跨盘符时 path.relative 会回一个带盘符的"绝对相对路径";显式再判一次。
  if (rel === '' || path.isAbsolute(rel) || /^[A-Za-z]:\//.test(out.relPath)) {
    out.outside = rel !== ''
    return out
  }
  if (out.relPath === '..' || out.relPath.startsWith('../')) out.outside = true
  return out
}

/** 路径是否落在例外内。返回例外标签(空串 = 不是例外)。 */
export function writeGuardException(relPath) {
  const rel = normalizeRelPath(relPath)
  if (rel === '') return ''
  if (rel === WRITE_SCOPE_EXCEPTION_PREFIX || rel.startsWith(`${WRITE_SCOPE_EXCEPTION_PREFIX}/`)) {
    return `${WRITE_SCOPE_EXCEPTION_PREFIX}/**`
  }
  if (WRITE_SCOPE_EXCEPTION_FILES.indexOf(rel) !== -1) return rel
  return ''
}

/**
 * scope 前缀匹配:相等,或 `scope + '/'` 前缀。
 * `src/api` 与 `src/apix` **不重叠**(必须带目录分隔符);空 scope 不参与匹配。
 */
export function scopeAllows(scopes, relPath) {
  const rel = normalizeRelPath(relPath)
  if (rel === '') return false
  for (const scope of normalizeScopeList(scopes)) {
    if (rel === scope || rel.startsWith(`${scope}/`)) return true
  }
  return false
}

/** 租约 `expiresAt` 归一为毫秒(兼容数字与时间戳字符串;坏值返回 0)。 */
export function leaseExpiresAtMs(lease) {
  const v = lease && typeof lease === 'object' ? lease.expiresAt : lease
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const s = String(v === undefined || v === null ? '' : v).trim()
  if (s === '') return 0
  if (/^\d+$/.test(s)) return Number(s)
  const t = Date.parse(s.replace(' ', 'T'))
  return Number.isFinite(t) ? t : 0
}

/** 租约形状归一;坏形状(无 role / 无 expiresAt)返回 null。 */
export function normalizeLeaseView(lease) {
  if (!lease || typeof lease !== 'object' || Array.isArray(lease)) return null
  const role = String(lease.role || '').trim()
  const expiresMs = leaseExpiresAtMs(lease)
  if (role === '' || !(expiresMs > 0)) return null
  return {
    role,
    agentId: String(lease.agentId || ''),
    at: String(lease.at || ''),
    expiresAt: lease.expiresAt,
  }
}

/** 未过期租约;已过期/坏形状按"无租约"处理(自然过期 = 释放)。 */
export function activeWriteLease(lease, now) {
  const view = normalizeLeaseView(lease)
  if (!view) return null
  const nowMs = Number(now)
  const t = Number.isFinite(nowMs) ? nowMs : Date.now()
  return leaseExpiresAtMs(view) > t ? view : null
}

/** 新建一次租约(时间为 makeTS 字符串,与仓库其它时间戳同口径)。 */
function freshLease(role, agentId, now, ttlMs) {
  const ttl = Number(ttlMs)
  const span = Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_WRITE_LEASE_TTL_MS
  return {
    role: String(role || ''),
    agentId: String(agentId || ''),
    at: makeTS(now),
    expiresAt: makeTS(now + span),
  }
}

function leaseText(lease) {
  if (!lease) return '无'
  return `@${lease.role || '?'} 持有至 ${String(lease.expiresAt || '?')}`
}

function scopesText(scopes) {
  const list = normalizeScopeList(scopes)
  return list.length === 0 ? '(未登记 writeScopes)' : `[${list.join(', ')}]`
}

/** 统一的拒绝消息:允许范围 / 当前租约 / 如何改 —— 三件事必须在一条错误里看全。 */
function denyMessage(reason, info) {
  const role = info.role ? `@${info.role}` : '(未登记角色)'
  const rel = info.relPath || '(未知路径)'
  const lease = leaseText(info.lease)
  const scopes = scopesText(info.scopes)
  const how = '如何改:① relay_spawn 时用 writeScopes=[...] 给出本项目允许的路径前缀;'
    + '② 等租约释放(或让持有者先 workflow_state action=save 交还);'
    + '③ 确需只告警时把项目 `.active` 写成 writeIsolation=warn(项目级覆盖档案)。'
  if (reason === 'outside_root') {
    return `写作用域拒绝:目标 ${info.absPath || rel} **越出了项目根**(只允许写项目根之内)。`
      + '如何改:把 file_path 改到项目根内的路径;这是沙箱边界,与 writeIsolation 模式无关。'
  }
  if (reason === 'no_write_scope') {
    return `写作用域拒绝(${role}):该角色在本项目的**绑定没有 writeScopes**,无法确认 ${rel} 是否属于它。`
      + `当前允许范围:${scopes};当前租约:${lease}。${how}`
  }
  if (reason === 'write_lease_busy') {
    return `写作用域拒绝(${role}):${rel} 本身在允许范围内,但同项目的**单写者租约**由 ${lease} 持有,`
      + `当前角色 ${role} 不是持有者。当前允许范围:${scopes}。`
      + '如何改:等租约到期(默认 15 分钟)或让持有者先保存/交还;确认要并发写时把 `.active` 改为 writeIsolation=warn。'
  }
  return `写作用域拒绝(${role}):目标 ${rel} 不在允许范围 ${scopes} 内。当前租约:${lease}。${how}`
}

/**
 * 纯判定(L1 的核心)。调用方(feature)负责把 exec/agent/store 里的现场取出来,
 * 这里只回答"放不放行、为什么、租约怎么变"。
 *
 * @param {object} input
 * @param {'warn'|'enforce'} input.mode - 生效的写隔离档位。
 * @param {object|null} [input.leaseNow] - 槽里现有的 `writeLease`。
 * @param {number} [input.now] - 当前毫秒(测试注入,默认 Date.now())。
 * @param {string} [input.role] - 当前角色 id(空 = 无绑定)。
 * @param {string} [input.agentId] - 当前 agent id。
 * @param {boolean} [input.hasRoleBinding] - 是否有角色绑定(缺省按 role!=='' 推断)。
 * @param {string[]} [input.taskScopes] - 该角色绑定的 writeScopes(spawn 时写入)。
 * @param {string} [input.relPath] - 项目相对目标路径。
 * @param {boolean} [input.outside] - resolveWriteTarget 判定的越界。
 * @param {boolean} [input.pathKnown] - 是否拿到了目标路径(拿不到只告警,不拦)。
 * @param {number} [input.ttlMs] - 租约 TTL(档案顶层 writeLeaseTtlMs,缺省 15 分钟)。
 * @param {string} [input.toolName]
 * @param {string} [input.root]
 * @returns {{allow:boolean,mode:string,reason:string,code:string,warning:string,exception:string,
 *   role:string,agentId:string,relPath:string,scopes:string[],lease:object|null,
 *   leaseAction:'none'|'refresh',outside:boolean,pathKnown:boolean,toolName:string,root:string,message:string}}
 */
export function guardDecision(input) {
  const o = input && typeof input === 'object' ? input : {}
  const mode = o.mode === 'enforce' ? 'enforce' : 'warn'
  const nowRaw = Number(o.now)
  const now = Number.isFinite(nowRaw) ? nowRaw : Date.now()
  const role = String(o.role || '').trim()
  const agentId = String(o.agentId || '')
  const relPath = normalizeRelPath(o.relPath)
  const hasRoleBinding = o.hasRoleBinding === undefined ? role !== '' : o.hasRoleBinding === true
  const scopes = normalizeScopeList(o.taskScopes)
  const outside = o.outside === true
  const pathKnown = o.pathKnown !== false
  const leaseNow = activeWriteLease(o.leaseNow, now)
  const out = {
    allow: true,
    mode,
    reason: '',
    code: '',
    warning: '',
    exception: '',
    role,
    agentId,
    relPath,
    scopes,
    lease: leaseNow,
    leaseAction: 'none',
    outside,
    pathKnown,
    toolName: String(o.toolName || ''),
    root: String(o.root || ''),
    message: '',
  }
  const deny = (reason, extra) => {
    out.allow = false
    out.reason = reason
    out.code = 'WRITE_SCOPE_DENIED'
    Object.assign(out, extra || {})
    out.message = denyMessage(reason, out)
    return out
  }
  const allowRefresh = () => {
    out.leaseAction = 'refresh'
    out.lease = freshLease(role, agentId, now, o.ttlMs)
    return out
  }

  // ① 越出项目根:沙箱边界,与模式/角色/例外无关,一律拒绝。
  if (outside) return deny('outside_root')
  // 拿不到目标路径(工具参数还没就绪/形状不认识):只告警放行,不能凭"路径未知"拒绝。
  if (!pathKnown) {
    out.reason = 'path_unknown'
    out.warning = `无法从 ${out.toolName || '工具'} 参数确定目标路径(args 里没有 file_path/path),写隔离无法判定 —— 本次放行(仅告警)`
    return out
  }
  // ② 例外:始终放行,不取租约(状态文档/台账不该参与单写者竞争)。
  const exception = writeGuardException(relPath)
  if (exception !== '') {
    out.reason = 'exception'
    out.exception = exception
    return out
  }
  // ③ 无角色绑定(主会话/协调者等):不受作用域与租约限制。
  if (!hasRoleBinding) {
    out.reason = 'main_session'
    return out
  }

  const scopeReason = scopes.length === 0
    ? 'no_write_scope'
    : (scopeAllows(scopes, relPath) ? '' : 'write_scope_denied')
  const leaseBusy = !!(leaseNow && String(leaseNow.role) !== role)

  if (mode === 'warn') {
    // warn:放行但把冲突原因写进 warning;租约被别的角色持有时**不抢**、不刷新。
    const notes = []
    if (scopeReason === 'no_write_scope') {
      out.reason = 'no_write_scope'
      notes.push(`@${role} 的绑定没有 writeScopes,无法核对 ${relPath || '(未知路径)'};写隔离=warn,本次放行(仅告警)`)
    } else if (scopeReason === 'write_scope_denied') {
      out.reason = 'write_scope_denied'
      notes.push(`@${role} 写 ${relPath} 不在 writeScopes ${scopesText(scopes)} 内;写隔离=warn,本次放行(仅告警)`)
    }
    if (leaseBusy) {
      if (out.reason === '') out.reason = 'write_lease_busy'
      notes.push(`单写者租约由 ${leaseText(leaseNow)} 持有,当前角色 @${role} 不是持有者;写隔离=warn,本次放行(仅告警)`)
    }
    if (notes.length > 0) out.warning = notes.join(';')
    if (!leaseBusy) return allowRefresh()
    return out
  }

  // enforce:先作用域、再租约;明确拒绝(错误消息在 feature 侧抛 code=WRITE_SCOPE_DENIED)。
  if (scopeReason !== '') return deny(scopeReason)
  if (leaseBusy) return deny('write_lease_busy')
  out.reason = 'allowed'
  return allowRefresh()
}

/**
 * 把拒绝判定变成可抛出的工具错误。feature 的 `tools/execute` 中间件直接抛它,
 * 宿主会把工具调用标成失败;`code` 供回执/日志识别。
 */
export function writeGuardError(decision) {
  const d = decision && typeof decision === 'object' ? decision : {}
  const err = new Error(String(d.message || '写作用域拒绝'))
  err.code = 'WRITE_SCOPE_DENIED'
  err.writeGuard = {
    reason: String(d.reason || ''),
    mode: String(d.mode || ''),
    role: String(d.role || ''),
    agentId: String(d.agentId || ''),
    relPath: String(d.relPath || ''),
    scopes: Array.isArray(d.scopes) ? d.scopes.slice() : [],
    lease: d.lease || null,
  }
  return err
}
