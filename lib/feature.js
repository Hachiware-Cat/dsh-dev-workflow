/**
 * dsh-dev-workflow — **插件本体(装配层)**。
 *
 * 把「多个 AI 角色协作做一个软件项目」从**靠模型自觉转述**变成**由插件保证送达**。
 * 七个模型工具 + 25 份随包技能 + 四份角色档案。每个角色是一个独立会话(带自己的角色人格);
 * v0.0.2 起**角色间直连** —— 装了 Agent Teams 的部署上角色是该 Team 的**具名成员**,
 * 互呼经 mailbox 直达队友(**发件人 = 发起角色本人**),没有它的部署原样回落旧通道
 * (continuable 子会话 + 调度者代投)。
 *
 * ── 本文件的位置:唯一的组合行写在**预设**里 ────────────────────────────────
 * `preset/dsh-dev-workflow/agent.cordis.yml` → `id: dsh-dev-workflow, name: dsh-dev-workflow`
 * (main 指向本文件)。预设的行挂在 preset 的 standing scope 上,注册进**那个预设的层** ——
 * 于是只有选中 dsh-dev-workflow 预设的会话才装得上这七个工具与 25 份技能,
 * 别的预设的会话一个字节都不装,从没开过该预设的宿主进程根本不会 import 本文件。
 * 包根的 `cordis.patch.yml` 是**空数组**,宿主平面没有常驻行、设置里也没有总开关。
 *
 * ── 模块划分 ──────────────────────────────────────────────────────────────
 *   constants.js   纯数据(常量 / 人设 / 档案表 / 扫描参数)
 *   utils.js       纯函数(状态文档渲染、契约 lint、RelayCoordinator……)
 *   store.js       私有状态(锁 / 隔离 / 清扫 / 台账边车 / 仲裁队列)
 *   gate.js        项目根解析 / 激活门 / 需求确认门
 *   roles.js       角色绑定表(跨项目隔离)
 *   delivery.js    Team 直连 / 旧通道双形态投递
 *   skills.js      25 份技能的 provider
 *   spawn-tool.js  relay_spawn(只读三层各自自证)
 *   relay-tool.js  relay(10 个 action)
 *   state-tools.js 四个 workflow_state_*
 *   api-tool.js    api_contract
 *   feature.js     ← 本文件:装配 + 事件监听 + 就绪日志
 *
 * ── 实机验证过的硬事实(改动它们会立刻破坏功能) ─────────────────────────────
 *   · `sendMessage` 必须拿到**真 AbortSignal**。内部走
 *     `query.observeSession(childId, { signal })`;手搓的假 signal 会让**非驻留子会话的
 *     冷恢复投递**静默失败(`NOT_RESUMABLE`)。故一律用 `realSignal()`。
 *   · 插件**无权写工作区文件**。`ctx.get('fs').writeText()` 由插件发起时没有 actor,
 *     沙箱一律拒绝(`FS_SANDBOX_DENIED`)。所以状态文档 / 台账 / 契约模板一律
 *     「插件回全文 → 会话 write 落盘」;插件私有的 JSON 状态才用 `node:fs`。
 *   · 子会话**人格继承父会话 preset**,与 relay_spawn 的 preset 参数无关 ——
 *     给角色一份人格的唯一可靠手段是透传 `request.persona`。
 *   · `tools.restrict()` **只作用于全局注册的工具**(作用域内注册的它碰不到),
 *     且对未知名字会**抛错** —— 所以只读边界是**三层**(收窄 + 闸门 + 执行期校验),
 *     每层各自在回执里自证。
 *   · 激活门只挡**技能**(`ctx.skills` 的 provider 形态),**挡不住工具** ——
 *     七个工具在 apply 时无条件注册。省 schema 这件事由**预设的作用域**保证。
 *
 * 模块形态:loader 的 unwrapExports 接受 ESM default export,插件对象 = `{ name, inject, apply }`。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

import {
  NAME,
  VERSION,
  ENV_NOTES,
  TEAM_NOTES,
  MAIN_SESSION_ROLE,
  API_SKILL_NAME,
  ROLE_SKILLS,
  BOOTSTRAP_SKILLS,
  SWEEP_EMPTY_TTL_MS,
  DEAD_SLOT_TTL_MS,
} from './constants.js'
import {
  makeTS,
  parsePackageVersion,
  buildProfileTable,
  resolveAutoActivatePresets,
  resolveSessionPreset,
  resolveRequirementMode,
  formatPresetAutoStats,
  requirementStateText,
  buildDocument,
  pruneUndefined,
} from './utils.js'
import { createStore, storeDirFor } from './store.js'
import { createGate } from './gate.js'
import { createRoles, cwdOf as cwdOfAgent, headerOf } from './roles.js'
import { createDelivery } from './delivery.js'
import { createSkills } from './skills.js'
import { createSpawnTool } from './spawn-tool.js'
import { createRelayTool } from './relay-tool.js'
import { createStateTools } from './state-tools.js'
import { createApiTool } from './api-tool.js'

export const name = NAME
/** 唯一的硬依赖:注册工具要走 `tools` 注册表。其余服务一律 `ctx.get()` 后判空。 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = config || {}
  const BOOT_ID = `boot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

  // ── 配置档位 ──────────────────────────────────────────────────────────────
  const AUTO_ACTIVATE_PRESETS = resolveAutoActivatePresets(cfg.autoActivatePresets)
  const REQ_MODE = resolveRequirementMode(cfg.requirementApproval)

  // ── 私有状态 ──────────────────────────────────────────────────────────────
  const storeDir = cfg.stateStore === 'memory' ? '' : storeDirFor(process.env, os.homedir())
  const store = createStore({
    dir: storeDir,
    bootId: BOOT_ID,
    onWarn: (e) => ctx.logger?.warn?.(`[${NAME}] ${(e && e.message) || e}`),
  })
  const storeProbe = store.load()
  store.state.boot = BOOT_ID

  /** 目录是不是"确实已删"(只有 ENOENT/ENOTDIR 算)。清扫用它当判据。 */
  function isDirGone(root) {
    try {
      const st = fs.statSync(String(root))
      return !st.isDirectory()
    } catch (e) {
      const code = String((e && e.code) || '')
      return code === 'ENOENT' || code === 'ENOTDIR'
    }
  }

  // 开机清扫:死槽 / 空槽 / 崩溃残留的 tmp / deactivate 抑制记录
  const sweep = store.sweepDeadSlots(isDirGone)
  const sweptEmpty = store.sweepEmptySlots()
  const sweptTmp = store.sweepStaleTmpFiles()
  const sweptSuppressed = store.prunePresetSuppressed(isDirGone)
  store.save()

  // ── 版本自证 ──────────────────────────────────────────────────────────────
  const diskPkg = (() => {
    try {
      const p = fileURLToPath(new URL('../package.json', import.meta.url))
      const parsed = parsePackageVersion(fs.readFileSync(p, 'utf8'))
      if (parsed.error) return { version: '', error: `${p}:${parsed.error}` }
      return { version: parsed.version, error: '' }
    } catch {
      // 文件读不到(裁剪安装)不算异常 —— 那种安装形态本就没有 package.json,不该每次启动报警
      return { version: '', error: '' }
    }
  })()
  const diskVersion = diskPkg.version
  const diskVersionError = diskPkg.error
  const versionMismatch = diskVersion !== '' && diskVersion !== VERSION
  const versionUnverifiable = diskVersion === '' && diskVersionError !== ''

  /** 把"磁盘版本"从**启动时取一次**改成**按需重读**(按 mtime 缓存)。 */
  let diskCache = { mtimeMs: -1, version: diskVersion, error: diskVersionError }
  function currentDiskVersion() {
    try {
      const p = fileURLToPath(new URL('../package.json', import.meta.url))
      const st = fs.statSync(p)
      if (st.mtimeMs !== diskCache.mtimeMs) {
        const parsed = parsePackageVersion(fs.readFileSync(p, 'utf8'))
        diskCache = { mtimeMs: st.mtimeMs, version: parsed.error ? '' : parsed.version, error: parsed.error ? `${p}:${parsed.error}` : '' }
      }
    } catch { /* 读不到就沿用上次的值 */ }
    return { version: diskCache.version, error: diskCache.error }
  }
  function versionState() {
    const cur = currentDiskVersion()
    return {
      loaded: VERSION, disk: cur.version, error: cur.error,
      mismatch: cur.version !== '' && cur.version !== VERSION,
      unverifiable: cur.version === '' && cur.error !== '',
    }
  }

  // ── 服务句柄(全部可选,一律判空) ─────────────────────────────────────────
  const svc = (n) => { try { return ctx.get(n) || null } catch { return null } }
  const agentsSvc = () => svc('agents')
  const subagentsSvc = () => svc('subagents')

  /** 工作区读取。插件**只读**工作区(写一律交回会话)。 */
  function readMaybe(rel, root) {
    const p = path.join(String(root || ''), String(rel || ''))
    try {
      const text = fs.readFileSync(p, 'utf8')
      const st = fs.statSync(p)
      return { exists: true, text, size: st.size, path: p }
    } catch {
      return { exists: false, text: null, size: 0, path: p }
    }
  }

  /**
   * **最后一道**兜底:连 agent 都没有(无会话调用)时的根。
   *
   * ⚠️ 这里返回的是**宿主进程的 cwd**,不是任何会话的工作区 —— DSH 一个进程服务多个会话,
   * 每个会话各有各的 cwd,所以这个值只对"agentless 调用"才有意义。
   * 旧版还在这里试过 `ctx.get('shell').cwd`:但 `ShellExecutor` 没有 `cwd`,
   * workdir 是按 `ShellExecRequest.workdir` 逐次传的,那条路永远读不到东西,已删。
   * 只要 agent 在,就绝不该走到这里 —— 会走到说明 `roles.js` 的 `cwdOf` 又读不到会话头了。
   */
  function workspaceRoot() {
    try { return process.cwd() } catch { return '' }
  }

  /**
   * 会话头一律走 `roles.js` 的 `headerOf` —— 这里曾经另写一份 `ag.header`(错形状,
   * 活 agent 上没有这个字段),于是 `parentSession` 恒为空、「主会话」启发式判据和
   * `schedulerIdOf` 的谱系上溯全部退化成"永远停在原地"。**同一个事实只留一处实现。**
   */
  function parentSessionOf(ag) {
    try { const h = headerOf(ag); return h && h.parentSession ? String(h.parentSession) : '' } catch { return '' }
  }
  const cwdOf = (ag) => cwdOfAgent(ag) || ''

  function agentOf(id) {
    const a = agentsSvc()
    if (!a || !id) return null
    try { return (typeof a.get === 'function' ? a.get(String(id)) : null) || null } catch { return null }
  }

  /** 会话谱系顶端:沿 `parentSession` 上溯;查不动就地停(**绝不**在"读不到"下结论)。 */
  function schedulerIdOf(ag) {
    let cur = ag
    const seen = new Set()
    for (let i = 0; i < 8; i += 1) {
      const p = parentSessionOf(cur)
      if (p === '' || seen.has(p)) return cur ? String(cur.id || '') : ''
      seen.add(p)
      const next = agentOf(p)
      if (!next) return p
      cur = next
    }
    return cur ? String(cur.id || '') : ''
  }

  // ── 档案表(每次调用重读,改 profiles.json 立刻生效) ─────────────────────
  const profilesPath = storeDir === '' ? '' : path.join(storeDir, 'profiles.json')
  const profilesCache = { mtimeMs: -2, stamp: '', table: null, raw: {} }
  function userProfiles() {
    if (profilesPath === '') return {}
    try {
      const st = fs.statSync(profilesPath)
      if (st.mtimeMs === profilesCache.mtimeMs) return profilesCache.raw || {}
      const raw = JSON.parse(fs.readFileSync(profilesPath, 'utf8'))
      profilesCache.mtimeMs = st.mtimeMs
      profilesCache.raw = raw && typeof raw === 'object' ? raw : {}
      profilesCache.table = null
      return profilesCache.raw
    } catch {
      profilesCache.mtimeMs = -2
      return {}
    }
  }
  function profileTable() {
    const raw = userProfiles()
    const stamp = JSON.stringify(raw)
    if (profilesCache.table && profilesCache.stamp === stamp) return profilesCache.table
    const table = buildProfileTable(raw, cfg.profiles)
    profilesCache.table = table
    profilesCache.stamp = stamp
    return table
  }
  function currentProfileId(root) {
    const table = profileTable()
    const active = gate.readActive(root)
    if (active.profile && table[active.profile]) return active.profile
    const remembered = store.state.activeProfiles[String(root)]
    if (remembered && table[remembered]) return remembered
    if (cfg.defaultProfile && table[cfg.defaultProfile]) return cfg.defaultProfile
    return table.standard ? 'standard' : Object.keys(table)[0]
  }
  function setActiveProfile(root, id) { store.state.activeProfiles[String(root)] = String(id) }
  /**
   * 解析本次使用哪个档案。**不存在的 id 静默回落 standard**,但把 `unknown` 带回去 ——
   * 回执必须当场点名,否则调用方会按**以为的**角色集往下走。
   */
  function resolveProfile(root, requested) {
    const table = profileTable()
    const ids = Object.keys(table)
    if (requested !== undefined && requested !== null && String(requested) !== '') {
      const want = String(requested)
      if (table[want]) return { profile: table[want], unknown: '', ids, table }
      return { profile: table.standard || table[ids[0]], unknown: want, ids, table }
    }
    const cur = currentProfileId(root)
    return { profile: table[cur] || table.standard || table[ids[0]], unknown: '', ids, table }
  }

  // ── 门禁 / 绑定 / 投递 / 技能 ─────────────────────────────────────────────
  const roleBindings = createRoles({
    slotOf: (r, p) => store.slotOf(r, p),
    profileForRoot: (root) => resolveProfile(root, undefined).profile,
  })
  const gate = createGate({
    readMaybe,
    cwdOf,
    rootOfRoleAgent: (ag) => roleBindings.rootOfRoleAgent(store, ag),
    workspaceRoot,
  })
  const delivery = createDelivery({ ctx, name: NAME })

  /**
   * 「主会话」的判据 —— DSH 眼里确切的 **live runtime root**,与 userQuestions seam 自己
   * 用的同一把尺(`agents.roots().includes(agent)`;子级调用 ask_user_question 会被它抛
   * `DELEGATED_CALLER`)。查不到 `roots()` 时回落到启发式:没有父会话 **且** 不是任何项目的
   * 角色绑定(DSH 里确实存在 header 没写 parentSession 的角色子会话,所以两条都要看)。
   */
  function isRuntimeRoot(ag) {
    if (!ag) return false
    const a = agentsSvc()
    if (a && typeof a.roots === 'function') {
      try { if (a.roots().includes(ag) === true) return true } catch { /* 回落启发式 */ }
    }
    return parentSessionOf(ag) === '' && roleBindings.roleSlotOfAgent(store, ag) === null
  }

  function currentInitiator() {
    const a = agentsSvc()
    try { return a && typeof a.currentInitiator === 'function' ? a.currentInitiator() : null } catch { return null }
  }

  /** 进程内活动统计(全部项目;与项目槽的分桶统计分开)。 */
  const activity = {
    stateSaves: 0, relayCalls: 0, spawns: 0, toolCalls: 0, inFlight: 0,
    deliveries: 0, deliveryFailures: 0, duplicates: 0, busyMerged: 0, staleRebinds: 0,
    lastAt: '', lastSaveAt: '', lastRelayAt: '', lastDeliveryAt: '', lastError: '',
  }
  const derivedGuards = new Map()
  /**
   * 「这个会话问过用户吗」—— 登记批准时唯一的**外部事实**。
   * 只记进程内:它回答的是"本次登记有没有事实可核",落盘只会把跨重启的旧事实翻出来冒充新证据。
   */
  const askUserSeen = new Map()

  const skills = createSkills({
    ctx,
    cfg,
    isActiveRoot: (root) => gate.isActive(root, store, resolveProfile(root, undefined).profile),
    skillRootForCwd: (cwd) => roleBindings.projectRootForCwd(store, cwd, (r) => gate.isActive(r, store, resolveProfile(r, undefined).profile)),
    profileForRoot: (root) => resolveProfile(root, undefined).profile,
  })

  // ── runtime(所有模块共享的依赖面) ────────────────────────────────────────
  function providerNameOf(p) {
    if (typeof p === 'string') return p
    if (!p || typeof p !== 'object') return ''
    return String(p.name || p.id || p.provider || '')
  }
  /**
   * subagent provider 的名字清单。
   *
   * ⚠️ **这里曾经只猜两种形状(`providers()` / `listProviders()`),而真实的 `subagents`
   * 服务一个都没有** —— 注册表把成员名列作 `list()`,签名是 `() => string[]`(按注册顺序)。
   * 后果不是"少一个名字",而是 `kickoff` 把每个角色都判成 `unavailable`,报
   * "没有已注册的 subagent provider" —— 而同一部署里 `relay_spawn provider=spawn` 明明能派。
   * 报错文本把人引向"部署没装 provider",真正的故障在插件这一行。
   *
   * 现在按**权威 → 兼容形状 → 逐名探针**三级取,并且把探测过程本身如实回报(providerProbe),
   * 让"读不到"与"真的没有"在回执里可分辨。
   */
  const PROVIDER_LIST_METHODS = ['list', 'providers', 'listProviders']
  const PROVIDER_PROBE_NAMES = ['spawn', 'subagent', 'subagents', 'default']
  function providerProbe() {
    const sub = subagentsSvc()
    const report = { service: !!sub, via: '', methods: [], names: [] }
    if (!sub) return report
    try { report.methods = PROVIDER_LIST_METHODS.filter((fn) => typeof sub[fn] === 'function') } catch { report.methods = [] }
    for (const fn of PROVIDER_LIST_METHODS) {
      if (typeof sub[fn] !== 'function') continue
      let list = null
      try {
        const v = sub[fn]()
        if (Array.isArray(v)) list = v.map(providerNameOf).filter(Boolean)
      } catch { list = null }              // 这个形状抛了 → 换下一个
      if (list === null) continue
      // 数组就是答案:**空数组 = 真的没注册**,不再往下猜(否则会把"空注册表"误报成"有 provider")
      report.via = fn === 'list' ? 'list' : `compat:${fn}`
      report.names = list
      return report
    }
    // 最后兜底:只给 `getProvider(name)` 的部署,逐名探针(只有真拿到对象才算数)
    if (typeof sub.getProvider === 'function') {
      const names = []
      for (const n of PROVIDER_PROBE_NAMES) {
        try { if (sub.getProvider(n)) names.push(n) } catch { /* 探不动就不算 */ }
      }
      report.via = 'probe:getProvider'
      report.names = names
    }
    return report
  }
  function providerNames() { return providerProbe().names }
  /** 回执里给"为什么没 provider"留一条可核的现场(服务在不在、服务上都有哪些列名方法、探到了什么)。 */
  function providerDiagnostics() {
    const r = providerProbe()
    if (!r.service) return 'subagents 服务本身不在(ctx.get("subagents") 为空)'
    if (r.names.length > 0) return `provider=${r.names.join(', ')}(取自 ${r.via})`
    return `subagents 在册但没有 provider:服务上可用的取名单方法=[${r.methods.join(', ') || '无'}],`
      + `逐名探针 ${PROVIDER_PROBE_NAMES.join('/')} 均未命中`
  }
  function defaultProvider(list) {
    const arr = Array.isArray(list) ? list : providerNames()
    return arr.find((p) => String(p).indexOf('spawn') !== -1) || arr[0] || ''
  }

  /** 项目根与调度者 cwd 不同时,开场白里必须补一段显式提示(否则角色会跑到别的目录去干活)。 */
  function rootHintFor(root, caller) {
    const cwd = cwdOf(caller)
    if (root === '' || cwd === '' || String(cwd) === String(root)) return ''
    return `\n\n【项目根】${root}\n你的会话 cwd 与项目根不同 —— 调用工具一律带 root=${root}。`
  }

  function kickoffPrompt(role, goal, profile) {
    const def = profile.roles.find((r) => r.id === String(role))
    const label = def ? def.label : role
    return [
      `【开工】你是 ${label}(@${role})。`,
      goal ? `本次目标:${goal}` : '本次目标:见流程状态文档',
      '调度者是主会话;按你的人设与产出契约开工,遇到需要别人拍板的事用 relay action=send 互呼。',
      '第一件事:读项目根的 AGENTS.md 与 接口文档.md(缺哪份就加载对应引导技能补齐)。',
    ].join('\n')
  }

  function reqInfoFor(profile, root) {
    const d = gate.evaluateRequirement(store, profile, root, gate.readActive(root), REQ_MODE)
    return {
      state: d.state, mode: REQ_MODE.mode, raw: REQ_MODE.raw, rawKnown: REQ_MODE.known,
      docPath: gate.requirementFilePath(profile), docChars: d.doc ? d.doc.chars : 0,
      approval: d.approval, digestWas: d.digestWas, digestNow: d.digestNow,
      gatedRoles: gate.gatedRoles(profile),
    }
  }
  function requirementViewText(profile, root) { return requirementStateText(reqInfoFor(profile, root)) }

  /** 初始流程状态文档(由会话 write 落盘;插件没有工作区写权限)。 */
  function renderInitialState(profile, root, goal) {
    const coord = profile.roles.find((r) => r.id === profile.coordinator)
    return buildDocument(null, {
      header: { coordinator: profile.coordinator },
      projectName: path.basename(String(root)) || String(root),
      todos: [`${coord ? coord.label : profile.coordinator} 理需求${goal ? `:${goal}` : ''}`],
      requirement: reqInfoFor(profile, root),
    })
  }

  /** 预设装没装 —— **可选项**,角色子会话不依赖它;只有"装了但组合坏了"才值得报警。 */
  function presetRows() {
    const svcPresets = svc('agentPresets')
    if (!svcPresets || typeof svcPresets.list !== 'function') return []
    try {
      const list = svcPresets.list()
      if (!Array.isArray(list)) return []
      return list.filter((p) => String((p && p.id) || '').indexOf('wf-') === 0)
        .map((p) => ({ id: String(p.id), name: String(p.name || '') }))
    } catch { return [] }
  }
  function presetLine() {
    const rows = presetRows()
    if (rows.length === 0) return '人工入口预设:未装(可选项,角色子会话不依赖它)'
    return `人工入口预设:${rows.map((r) => r.id).join(', ')}(已装)`
  }

  // ── 预设驱动的自动激活 ────────────────────────────────────────────────────
  const presetAutoSeen = new Set()
  const presetAutoStats = {
    reached: { 'agent/created': 0, 'session/event': 0, 'agent-preset/selected': 0, 'tools/execute': 0 },
    judged: 0,
    judgedVia: { 'agent/created': 0, 'session/event': 0, 'agent-preset/selected': 0, 'tools/execute': 0 },
    activated: 0,
    activatedVia: { 'agent/created': 0, 'session/event': 0, 'agent-preset/selected': 0, 'tools/execute': 0 },
    gateOpen: 0, notInList: 0, noRoot: 0, noAgent: 0, disabled: 0, deactivated: 0,
    last: '',
  }
  function bumpPresetReached(via) {
    const k = String(via || '')
    if (Object.prototype.hasOwnProperty.call(presetAutoStats.reached, k)) presetAutoStats.reached[k] += 1
  }
  function bumpPresetJudged(via, outcome, desc) {
    const k = String(via || '')
    presetAutoStats.judged += 1
    if (Object.prototype.hasOwnProperty.call(presetAutoStats.judgedVia, k)) presetAutoStats.judgedVia[k] += 1
    if (Object.prototype.hasOwnProperty.call(presetAutoStats, outcome)) presetAutoStats[outcome] += 1
    if (outcome === 'activated' && Object.prototype.hasOwnProperty.call(presetAutoStats.activatedVia, k)) {
      presetAutoStats.activatedVia[k] += 1
    }
    presetAutoStats.last = `${desc}(via=${via})`
  }
  function presetAutoPayload() {
    const copy = (m) => Object.assign({}, m)
    return {
      reached: copy(presetAutoStats.reached),
      judged: presetAutoStats.judged,
      judgedVia: copy(presetAutoStats.judgedVia),
      activated: presetAutoStats.activated,
      activatedVia: copy(presetAutoStats.activatedVia),
      gateOpen: presetAutoStats.gateOpen,
      notInList: presetAutoStats.notInList,
      deactivated: presetAutoStats.deactivated,
      noRoot: presetAutoStats.noRoot,
      noAgent: presetAutoStats.noAgent,
      disabled: presetAutoStats.disabled,
      last: presetAutoStats.last,
      view: formatPresetAutoStats(presetAutoStats),
    }
  }

  /** 会话**运行时**的 preset:投影优先,header 兜底(header 是创建时的化石,单独用不够)。 */
  function presetOf(ag) {
    let live = ''
    try {
      const sp = svc('sessionProjections')
      if (sp && typeof sp.get === 'function' && ag && ag.session && ag.session.id) {
        const v = sp.get(ag.session.id)
        if (v && typeof v.agentPreset === 'string') live = v.agentPreset
      }
    } catch { /* 投影读不到就用 header */ }
    const header = headerOf(ag)
    return resolveSessionPreset(live, header ? header.agentPreset : '')
  }

  /**
   * 预设命中即把项目的 cwd 记成一笔"已开工"。
   *
   * **为什么必须落进 remembered、而不是做成"预设匹配就当场算激活"的瞬态判定**:
   * skills 的 `SkillProvider.list()` 只收 `{ cwd }`、拿不到 agent/预设,
   * 而随包技能是按 cwd 查门的 —— 瞬态判定会造出"状态已激活、技能还藏着"的**半开态**。
   */
  function autoActivateByPreset(ag, via) {
    try {
      bumpPresetReached(via)
      if (AUTO_ACTIVATE_PRESETS.length === 0) { bumpPresetJudged(via, 'disabled', '清单已关'); return }
      if (!ag) { bumpPresetJudged(via, 'noAgent', '查不到会话'); return }
      const preset = presetOf(ag)
      const root = cwdOf(ag)
      if (root === '') { bumpPresetJudged(via, 'noRoot', '根未就绪'); return }
      const key = `${String(ag.id)}\u0000${preset}`
      if (presetAutoSeen.has(key)) return
      presetAutoSeen.add(key)
      if (AUTO_ACTIVATE_PRESETS.indexOf(preset) === -1) {
        bumpPresetJudged(via, 'notInList', `不命中清单:预设=${preset}, 清单=${AUTO_ACTIVATE_PRESETS.join('/')}`)
        return
      }
      const profile = resolveProfile(root, undefined).profile
      if (gate.gateStateOf(root, store, profile) !== 'none') {
        bumpPresetJudged(via, 'gateOpen', `门已开:root=${root}`)
        return
      }
      if (gate.isSuppressed(store, root)) {
        bumpPresetJudged(via, 'deactivated', `用户已 deactivate(root=${root})`)
        return
      }
      gate.markActive(store, root, `preset=${preset}`)
      store.save()
      bumpPresetJudged(via, 'activated', `激活:root=${root}, 预设=${preset}`)
    } catch (e) {
      ctx.logger?.warn?.(`[${NAME}] preset auto-activate failed:${(e && e.message) || e}`)
    }
  }

  const rt = {
    name: NAME,
    version: VERSION,
    store, gate, roles: roleBindings, delivery, skills, activity, derivedGuards,
    MAIN_SESSION_ROLE, envNotes: ENV_NOTES, teamNotes: TEAM_NOTES,
    readMaybe, cwdOf, parentOf: (ag) => agentOf(parentSessionOf(ag)), parentSessionOf, agentOf, schedulerIdOf,
    isRuntimeRoot, currentInitiator, workspaceRoot, rootHintFor,
    resolveRoot: (a, exec) => gate.resolveRoot(a, exec),
    agentsSvc, subagentsSvc, teamSvc: () => svc('agentTeams'),
    profileTable, currentProfileId, setActiveProfile, resolveProfile,
    reqMode: () => REQ_MODE,
    providerNames, providerProbe, providerDiagnostics, defaultProvider,
    markActive: (root, reason) => gate.markActive(store, root, reason),
    save: () => store.save(),
    bumpStat: (slot, k) => { if (slot && slot.stats) slot.stats[k] = (slot.stats[k] || 0) + 1 },
    presetRows, presetLine,
    presetAutoView: () => formatPresetAutoStats(presetAutoStats),
    presetAutoPayload,
    versionState,
    askUserEvidence: (ag, root) => {
      if (!ag) return { seen: false, match: '' }
      const cwd = cwdOf(ag)
      const hit = askUserSeen.get(`${String(ag.id)}\u0000${cwd}`)
      if (!hit) return { seen: false, match: '' }
      return { seen: Date.now() - hit.at <= 30 * 60 * 1000, match: hit.cwd === root ? 'cwd' : '' }
    },
    kickoffPrompt, renderInitialState, requirementViewText,
    afterSpawn: (slot, profile, root, a) => {
      // 显式传了 profile 且真的解析到它 → 落盘,否则子会话回来时会回退到 standard 槽
      if (a && a.profile && String(profile.id) === String(a.profile)
        && String(store.state.activeProfiles[root] || '') !== String(profile.id)) {
        setActiveProfile(root, profile.id)
      }
      store.save()
    },
    // 由下面的工具创建过程回填(relay 与 state 都要用协调器)
    spawn: null, relayCoordinator: null,
  }

  // ── 建工具 ────────────────────────────────────────────────────────────────
  const relay = createRelayTool({ ctx, cfg, rt })
  rt.relayCoordinator = (root, profile) => relay.coordinatorFor(root, profile)
  const spawn = createSpawnTool({ ctx, cfg, rt })
  rt.spawn = (arg) => spawn.spawnRole(arg)
  const state = createStateTools({ ctx, cfg, rt })
  const api = createApiTool({ ctx, cfg, rt })

  // ── 注册工具 ──────────────────────────────────────────────────────────────
  // 「要不要注册」是**两把独立的开关**:enableRelay 管 relay 那 6 个,enableApi 只管 api_contract
  // —— 两半各自独立,关掉一半不会连带关掉另一半。
  const registered = []
  /**
   * 注册口统一把返回值过一遍 `pruneUndefined`(**唯一的漏斗**)。
   *
   * 宿主对工具返回值跑 `snapshotJsonValue`(逐键走查),一个 `undefined` 值就判
   * "value is not lossless JSON" 并让**整次调用失败** —— 而 `undefined` 又极容易从
   * "可选字段写成 `x.length > 0 ? x : undefined`"里漏出来(实测:`relay action=status`
   * 在没有超时事件时**必炸**,`action=send` 的 `delivery.via` 同理)。
   * `JSON.stringify` 本来就会丢掉这些键,所以在注册口剪掉它们对模型看到的内容零改动,
   * 只是不再让宿主判定失败。放在这里而不是逐处 return:一个出口,所有工具都吃到。
   */
  function registerAll(list) {
    for (const t of list) {
      try {
        if (t && typeof t.execute === 'function') {
          const rawExecute = t.execute
          t.execute = async (args, exec) => pruneUndefined(await rawExecute(args, exec))
        }
        ctx.tools.register(t); registered.push(t.name)
      } catch (e) {
        ctx.logger?.warn?.(`[${NAME}] 注册工具 ${t.name} 失败:${(e && e.message) || e}`)
      }
    }
  }
  if (cfg.enableRelay !== false) registerAll([relay.tool, spawn.tool].concat(state.tools))
  if (cfg.enableApi !== false) registerAll([api.tool])

  // ── 技能 provider ─────────────────────────────────────────────────────────
  const skillsRegistered = skills.register()

  // ── 事件监听(全部通过 ctx.on,随 Fiber 撤销) ─────────────────────────────
  ctx.on('agent/created', (payload) => {
    try {
      const ag = payload && payload.agent ? payload.agent : payload
      autoActivateByPreset(ag, 'agent/created')
    } catch (e) {
      ctx.logger?.warn?.(`[${NAME}] agent/created hook failed:${(e && e.message) || e}`)
    }
  })

  /**
   * 真宿主的 Web 时序是**先建会话、后提交预设** —— 建会话时 header 写的是默认预设,
   * 用户选的预设大约 2 秒后才作为 `agent-preset/selected` 追加。
   * 所以"会话一发布就判定"这条在这条时序上**注定读不到**目标预设。
   * 两条投递形状都挂,重复到达由 `presetAutoSeen` 的复合键吸收。
   */
  ctx.on('session/event', (session, event) => {
    try {
      bumpPresetReached('session/event')
      if (!session) { bumpPresetJudged('session/event', 'noAgent', '会话为空'); return }
      if (event && event.type && String(event.type).indexOf('preset') === -1) return
      const ag = agentOf(session.id) || { id: session.id, session }
      autoActivateByPreset(ag, 'session/event')
    } catch (e) {
      ctx.logger?.warn?.(`[${NAME}] session/event hook failed:${(e && e.message) || e}`)
    }
  })

  ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
    try {
      bumpPresetReached('agent-preset/selected')
      const ag = agentOf(sessionId)
      if (!ag) { bumpPresetJudged('agent-preset/selected', 'noAgent', `查不到会话 ${String(sessionId)}`); return }
      const preset = String(agentPreset === undefined || agentPreset === null ? '' : agentPreset)
      const root = cwdOf(ag)
      if (root === '') { bumpPresetJudged('agent-preset/selected', 'noRoot', '根未就绪'); return }
      const key = `${String(ag.id)}\u0000${preset}`
      if (presetAutoSeen.has(key)) return
      presetAutoSeen.add(key)
      if (AUTO_ACTIVATE_PRESETS.indexOf(preset) === -1) {
        bumpPresetJudged('agent-preset/selected', 'notInList', `不命中清单:预设=${preset}`)
        return
      }
      const profile = resolveProfile(root, undefined).profile
      if (gate.gateStateOf(root, store, profile) !== 'none') {
        bumpPresetJudged('agent-preset/selected', 'gateOpen', `门已开:root=${root}`)
        return
      }
      if (gate.isSuppressed(store, root)) {
        bumpPresetJudged('agent-preset/selected', 'deactivated', `用户已 deactivate(root=${root})`)
        return
      }
      gate.markActive(store, root, `preset=${preset}`)
      store.save()
      bumpPresetJudged('agent-preset/selected', 'activated', `激活:root=${root}, 预设=${preset}`)
    } catch (e) {
      ctx.logger?.warn?.(`[${NAME}] agent-preset/selected hook failed:${(e && e.message) || e}`)
    }
  })

  /**
   * Waterfall 监听器:工具执行**前**触发。
   * 必须调用并返回 `next()` 以允许工具继续执行;本监听器只维护在飞计数与预设自动激活兜底。
   */
  ctx.on('tools/execute', async (exec, next) => {
    activity.inFlight += 1
    try {
      try {
        // 兜底入口:前两条都没赶上(header 未就绪 / 事件路径不可用)时,第一次工具调用补上
        autoActivateByPreset(exec && exec.agent ? exec.agent : undefined, 'tools/execute')
      } catch { /* 自动激活失败绝不能挡住工具调用 */ }
      return await next()
    } finally {
      activity.inFlight -= 1
      if (activity.inFlight < 0) activity.inFlight = 0
    }
  })

  /**
   * Waterfall 监听器:工具执行**后**触发。
   * 维护 `toolCalls(已完成)` 计数、需求确认门的**外部事实**、以及"每 25 次调用落一次盘"。
   */
  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      activity.toolCalls += 1
      store.state.lifetime.toolCalls = (store.state.lifetime.toolCalls || 0) + 1
      activity.lastAt = makeTS()
      const toolName = exec && exec.name ? String(exec.name) : ''
      // 需求确认门唯一的外部事实:主会话真的调用过 ask_user_question
      if (toolName === 'ask_user_question' && exec && exec.agent && isRuntimeRoot(exec.agent)) {
        const cwd = cwdOf(exec.agent)
        askUserSeen.set(`${String(exec.agent.id)}\u0000${cwd}`, { at: Date.now(), cwd })
        const now = Date.now()
        for (const [k, v] of askUserSeen) if (now - Number((v && v.at) || 0) > 30 * 60 * 1000) askUserSeen.delete(k)
        while (askUserSeen.size > 64) askUserSeen.delete(askUserSeen.keys().next().value)
      }
      if (result && result.isError === true) {
        activity.lastError = `${toolName}: ${String((result.error && result.error.message) || 'error')}`
        const hit = roleBindings.roleSlotOfAgent(store, exec && exec.agent)
        if (hit && hit.slot && hit.slot.stats) hit.slot.stats.lastError = activity.lastError
      } else if (toolName === 'workflow_state_save') activity.lastSaveAt = makeTS()
      else if (toolName === 'relay') activity.lastRelayAt = makeTS()
      if (activity.toolCalls % 25 === 0) store.save()
    } catch (e) {
      ctx.logger?.warn?.(`[${NAME}] post-execute hook failed:${(e && e.message) || e}`)
    }
    return await next()
  })

  // ── 副作用必须可逆(插件停止 / 更新 / 卸载时) ─────────────────────────────
  ctx.effect(() => () => { try { store.save() } catch { /* ignore */ } }, `${NAME}: flush state on dispose`)
  ctx.effect(() => () => {
    // 挂在**别人作用域**上的东西尤其不能留:插件的 Fiber 没了、闸门还在,
    // 会让下一次排查"为什么这个角色调不了 subagent"变成悬案。
    for (const dispose of derivedGuards.values()) {
      try { dispose() } catch { /* 单个撤销失败不影响其余 */ }
    }
    derivedGuards.clear()
  }, `${NAME}: release readonly derived-path guards`)

  // ── 就绪日志(进程侧唯一的版本锚点) ───────────────────────────────────────
  const teamMode = delivery.teamAvailable()
  ctx.logger?.info?.(
    `[${NAME}] v${VERSION} ready: relay(自动投递+kickoff) / relay_spawn(persona 注入) / `
    + `workflow_state_status|load|save|use / api_contract(api-architect)`
    + ` | 通道=${teamMode ? 'team(Agent Teams 直连)' : 'legacy(子会话+调度者代投)'}(采样于 apply 时刻)`
    + ` | 工具=${registered.length} 个(${registered.join('/')})`
    + ` | profiles=${Object.keys(profileTable()).join('/')}`
    + ` | state=${store.health.blocked ? '🔒locked' : (store.health.ok === true ? 'file' : `memory(${store.health.error})`)}`
    + (store.health.quarantined ? `(已隔离损坏文件:${path.basename(store.health.quarantined)})` : '')
    + ` | 激活记忆=${Object.keys(store.state.activeProjects).length} 个项目`
    + ` | skill ${API_SKILL_NAME}=${skillsRegistered && cfg.enableApi !== false ? `已注册(${skills.modes.api.mode})` : '未注册'}`
    + ` | autoActivate=${AUTO_ACTIVATE_PRESETS.length > 0 ? AUTO_ACTIVATE_PRESETS.join('/') : 'off'}`
    + ` | 角色技能=${skillsRegistered && skills.modes.role.mode !== 'off' ? `${ROLE_SKILLS.length} 个已注册(${skills.modes.role.mode})` : '未注册'}`
    + ` | 引导技能=${skillsRegistered && skills.modes.bootstrap.mode !== 'off' ? `${BOOTSTRAP_SKILLS.join('/')}(${skills.modes.bootstrap.mode})` : '未注册'}`
    + ` | 需求门=${REQ_MODE.mode}${REQ_MODE.known ? '' : `(配置值 "${REQ_MODE.raw}" 未识别,按 enforce)`}`
    + (versionMismatch ? ` | ⚠️ 版本不一致:进程内 v${VERSION} ≠ 磁盘 package.json v${diskVersion} —— 部署后没重启` : '')
    + (versionUnverifiable ? ` | ⚠️ 版本自证失效:${diskVersionError}` : '')
    + (sweep.done.length > 0 ? ` | 🧹 启动清扫回收 ${sweep.done.length} 个已删目录的死槽` : '')
    + (sweptEmpty.length > 0 ? ` | 🧹 空槽 TTL 回收 ${sweptEmpty.length} 个(空置 ≥${Math.round(SWEEP_EMPTY_TTL_MS / 86400000)} 天)` : '')
    + (sweptTmp.length > 0 ? ` | 🧹 清理崩溃残留临时文件 ${sweptTmp.length} 个` : '')
    + (sweptSuppressed.length > 0 ? ` | 🧹 关闭抑制记录回收 ${sweptSuppressed.length} 个(目录已删 ≥${Math.round(DEAD_SLOT_TTL_MS / 86400000)} 天)` : '')
    + (storeProbe.blocked ? ` | 🔒 状态读不出来,本进程**不落盘**(保护原文件:${store.health.readError})` : ''),
  )
}

export default { name, inject, apply }
