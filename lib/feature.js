/**
 * dsh-dev-workflow — **插件本体(装配层)**。
 *
 * 把「多个 AI 角色协作做一个软件项目」从**靠模型自觉转述**变成**由插件保证送达**。
 * 四个模型工具(relay / relay_spawn / workflow_state / api_contract)+ 24 份随包技能 + 三份内置角色档案(可自定义扩展)。
 * DSH 0.2.2 起,每个角色是**同一棵 subagent 树**里的独立会话(带角色人格):
 * `relay_spawn` 用 `subagents.startActivation` 派角色,`relay action=send` 用
 * `subagents.sendMessage` 直投(发件人 = 发起角色本人),失败才回落调度者代投。
 * Agent Teams 任务板负责“谁做什么”:派角色时建任务并分配到子会话。
 * 状态文档/台账/模板由插件按 sandboxPolicy 直接落盘,失败才回全文交会话 write。
 * 等待关系、熔断、仲裁、台账、开工记忆全部落盘,跨重启保留。
 *
 * ── 本文件的位置:唯一的组合行写在**预设**里 ────────────────────────────────
 * 包根 `cordis.patch.yml` 的 `preset-dsh-dev-workflow` 行 → 该预设 `config.plugins` 的
 * 最后一行 `id: dsh-dev-workflow`(main 指向本文件)。预设的行挂在 preset 的 standing
 * scope 上,注册进**那个预设的层** —— 于是只有选中 dsh-dev-workflow 预设的会话才装得上
 * 这四个工具与 24 份技能,别的预设的会话一个字节都不装,从没开过该预设的宿主进程根本
 * 不会 import 本文件。宿主平面没有常驻行,设置里也没有总开关。
 *
 * ── 模块划分 ──────────────────────────────────────────────────────────────
 *   constants.js   纯数据(常量 / 人设 / 档案表 / 扫描参数)
 *   utils.js       纯函数(状态文档渲染、契约 lint、RelayCoordinator……)
 *   store.js       私有状态(锁 / 隔离 / 清扫 / 台账边车 / 仲裁队列)
 *   gate.js        项目根解析 / 激活门 / 需求确认门
 *   roles.js       角色绑定 + 进程内身份表(跨项目隔离)
 *   delivery.js    subagent 同树直投 / 调度者代投
 *   team.js        Agent Teams 任务板薄适配
 *   write.js       工作区直写(sandboxPolicy + fs.writeText,越界拒绝)
 *   write-guard.js L1 运行期写守卫 + 单写者租约(只拦 write/edit;shell 仍是已知边界)
 *   skills.js      24 份技能的 provider
 *   spawn-tool.js  relay_spawn(扁平 spec + 只读三层 + 任务板)
 *   relay-tool.js  relay(12 个 action + help)
 *   state-tools.js 状态文档/`.active`(workflow_state 唯一入口,5 个 action;旧名已删)
 *   api-tool.js    api_contract
 *   feature.js     ← 本文件:装配 + 事件监听 + 就绪日志
 *
 * ── 实机验证过的硬事实(改动它们会立刻破坏功能) ─────────────────────────────
 *   · `subagents.sendMessage` 的 `options.signal` 必须是**真 AbortSignal**。手搓的假
 *     signal 会让冷恢复投递静默失败(`NOT_RESUMABLE`);故一律用 `realSignal()`。
 *   · 插件**可以**写工作区文件,但必须同时给 `sandboxPolicy` 与 actor:
 *     `sandboxPolicy.resolve({ session })` + `fs/write-intent`(actor=exec) +
 *     `fs.writeText(target, text, intent, signal, policy)`。漏掉 policy 才会
 *     `FS_SANDBOX_DENIED`;失败一律回全文交会话 write。插件私有的 JSON 状态仍用 `node:fs`。
 *   · 子会话**人格继承父会话 preset**;`startActivation` 没有 persona 字段,人格/环境
 *     约束只能拼进 `prompt`(扁平 spec 的顶层)。
 *   · `tools.restrict()` 只作用于**全局/祖先作用域**的工具,对未知名字会抛错 ——
 *     只读加固必须**逐名**下发(存在才收),再补 agent 级 guard 与执行期校验,三层各自自证。
 *   · 激活门只挡**技能**(`ctx.skills` 的 provider 形态),**挡不住工具** ——
 *     这些工具在 apply 时无条件注册。省 schema 这件事由**预设的作用域**保证。
 *
 * 模块形态:loader 的 unwrapExports 接受 ESM default export,插件对象 = `{ name, inject, apply }`。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { canonicalRoot } from './utils.js'
import {
  NAME,
  VERSION,
  ENV_NOTES_BY_PLATFORM,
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
  versionWarnLines,
} from './utils.js'
import { createStore, storeDirFor } from './store.js'
import { createGate } from './gate.js'
import { createRoles, cwdOf as cwdOfAgent, headerOf } from './roles.js'
import { createDelivery } from './delivery.js'
import { createSkills, resolveMode } from './skills.js'
import { createWorkspaceWriter } from './write.js'
import { createTeamBoard } from './team.js'
import {
  guardDecision,
  resolveWriteTarget,
  writeGuardError,
  effectiveWriteIsolation,
  WRITE_TOOL_NAMES,
} from './write-guard.js'
import {
  createSpawnTool,
  createReadonlyRetryQueue,
  normalizeReadonlyUnsafeAllow,
  isReadonlyToolAllowed,
} from './spawn-tool.js'
import { createRelayTool } from './relay-tool.js'
import { createStateTools } from './state-tools.js'
import { createApiTool } from './api-tool.js'
import { detectProjectKind } from './project-kind.js'

export const name = NAME
/** 唯一的硬依赖:注册工具要走 `tools` 注册表。其余服务一律 `ctx.get()` 后判空。 */
export const inject = ['tools']

/**
 * **lib/ 源码指纹**。版本自证原先只看 `package.json` 的 version:
 * 只改 `lib/*.js` 而不 bump 版本时,进程内旧代码和磁盘新代码"版本一致",
 * 排查会被误导。这里在**模块加载时**记下 lib 目录的哈希,status/spawn
 * 再按需重算磁盘哈希;不一致就提示"源码变了,重启 DSH"。
 *
 * 读不到(裁剪安装/只读 asar 不支持 readdir)时返回 `''` —— 宁可不告警,
 * 也不要误报。
 */
const LIB_DIR = path.dirname(fileURLToPath(import.meta.url))

/**
 * 对目录下所有 `.js` 文件算一个 16 位 hex 指纹(文件名 + 内容一起进哈希)。
 * 读不到/空目录返回 `''` —— 调用方据此跳过告警,不误报。
 * 导出是为了单测能直接验证"内容变了指纹就变"。
 */
export function libDigestFor(dir) {
  try {
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort()
    if (names.length === 0) return ''
    const h = createHash('sha256')
    for (const n of names) {
      h.update(n)
      h.update('\0')
      h.update(fs.readFileSync(path.join(dir, n)))
      h.update('\0')
    }
    return h.digest('hex').slice(0, 16)
  } catch { return '' }
}

/** 本进程加载时的 lib 指纹。 */
const LOADED_LIB_DIGEST = libDigestFor(LIB_DIR)

/* ────────────────────────────────────────────────────────────────────────────
 * 纯函数层(可单测,不依赖 Cordis)。
 *
 * task-9(rc.3 适配)新增:readMaybe 的错误语义、预设投影读取、预设行缓存/渲染、
 * lifetime 计数累加、宿主契约探测。apply 内部只是把 ctx 包一层再调用这些函数;
 * test/feature.test.mjs 直接 import 它们,不需要伪造整个插件上下文。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 这些 code 表示"确实不存在";其余读取异常都是"不可读",必须与缺失区分。 */
const FS_NOT_FOUND_CODES = new Set(['ENOENT', 'ENOTDIR'])

/**
 * 只读读取工作区文件。
 *
 * @returns {{exists:boolean,text:string|null,size:number,path:string,error:string,missing:boolean,unreadable:boolean}}
 *   · `exists:true`  ⇒ 读到了,`error:''`;
 *   · `missing:true` ⇒ 文件确实不存在(ENOENT/ENOTDIR),`error:''`;
 *   · `unreadable:true` ⇒ 存在但读不出来(EACCES/EISDIR/编码/IO),`error` 带 code。
 * gate.js 依赖 `error`/`unreadable` 把"读失败"从"文件不存在"里分出来:
 * 前者不能当成"没有 .active / 没有需求文档",否则会静默忽略 off 或误判 doc_missing。
 */
export function readMaybeFile(root, rel, options = {}) {
  const fsImpl = (options && options.fsImpl) || fs
  const p = path.join(String(root || ''), String(rel || ''))
  try {
    const buf = fsImpl.readFileSync(p)
    const text = buf.toString('utf8')
    let size = buf.length
    try {
      const st = fsImpl.statSync(p)
      if (st && typeof st.size === 'number' && st.size >= 0) size = st.size
    } catch { /* size 退化到字节长度 */ }
    return { exists: true, text, buffer: buf, size, path: p, error: '', missing: false, unreadable: false }
  } catch (e) {
    const code = String((e && e.code) || '')
    const missing = FS_NOT_FOUND_CODES.has(code)
    return {
      exists: false, text: null, buffer: null, size: 0, path: p,
      error: missing ? '' : (code || 'EUNKNOWN'), missing, unreadable: !missing,
    }
  }
}

/** rc.3 的 live 预设投影 key(agent-preset-registry 注册的 sessionProjections 单元)。 */
export const AGENT_PRESET_PROJECTION_KEY = 'agentPreset'

/**
 * 读 agent 的 **live** 预设(投影优先)。rc.3 `sessionProjections` 没有 `get()`,
 * 只有 `stateOf(session,key)`:registry 自己就用 `stateOf(agent.session,'agentPreset')`
 * 重建会话预设,所以这是唯一正确的读法。读不到/抛错一律回 `''`,调用方再用 header 兜底。
 */
export function presetFromProjection(sp, ag) {
  if (!sp || typeof sp.stateOf !== 'function') return ''
  if (!ag || !ag.session) return ''
  try {
    const v = sp.stateOf(ag.session, AGENT_PRESET_PROJECTION_KEY)
    return typeof v === 'string' ? v.trim() : ''
  } catch { return '' }
}

/** 把 agentPresets.list() 的返回规整成 {id,name?,description?,broken?}[],按 id 稳定排序。 */
export function normalizePresetRows(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  const seen = new Set()
  for (const p of list) {
    if (!p || typeof p !== 'object') continue
    const id = String(p.id || '').trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const row = { id }
    if (p.name !== undefined && p.name !== null) row.name = String(p.name)
    if (p.description !== undefined && p.description !== null) row.description = String(p.description)
    if (p.broken !== undefined && p.broken !== null && String(p.broken) !== '') row.broken = String(p.broken)
    out.push(row)
  }
  out.sort((a, b) => a.id.localeCompare(b.id))
  return out
}

/** 单行化错误/诊断文本,避免把整个 broken 堆进 status 面板。 */
function presetOneLine(text, limit = 160) {
  const s = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim()
  return s.length > limit ? `${s.slice(0, limit)}…` : s
}

/**
 * 渲染"预设探测"一行。
 *
 * 语义修正(task-9):原来只列 `wf-*` 并把主预设 id 当"别人的东西"过滤掉 —— 现在主预设
 * 就是 `dsh-dev-workflow`,所以先报主预设装没装,再列其余人工入口预设(wf-* 之类的别名);
 * 一个都没探测到时如实说"未装/未取到",不冒充已装。
 */
export function formatPresetLine(rows, options = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.id) : []
  const error = String((options && options.error) || '')
  const warnings = Array.isArray(options && options.warnings)
    ? options.warnings.map((w) => String(w || '')).filter(Boolean)
    : []
  const main = list.find((r) => r.id === 'dsh-dev-workflow') || null
  const entries = list.filter((r) => r.id !== 'dsh-dev-workflow')
  const parts = []
  if (main) {
    parts.push(`主预设 dsh-dev-workflow(${main.broken ? `broken:${presetOneLine(main.broken)}` : '已装'})`)
  }
  if (entries.length > 0) {
    parts.push(`人工入口预设:${entries.map((r) => (r.broken ? `${r.id}(broken)` : r.id)).join(', ')}`)
  }
  if (!main && entries.length === 0) {
    parts.push(error
      ? `人工入口预设:未取到(${presetOneLine(error)})`
      : '人工入口预设:未装(可选项,角色子会话不依赖它)')
  } else if (!main) {
    parts.push('⚠️ 未发现主预设 dsh-dev-workflow')
  }
  if (warnings.length > 0) parts.push(`⚠️ 宿主契约告警:${warnings.join(';')}`)
  return parts.join(' | ')
}

/**
 * **lifetime / activity 计数累加**(task-9:修复"死计数器")。
 *
 * 纯函数:不动 IO,只改传入的两个对象。返回 {changed,saved,toolName};`saved` 表示
 * 这是一次"状态落盘"类调用(stateSaves),调用方可据此更积极落盘。
 *
 * 投递口径:优先看 `value.deliveries[]`(relay send 的逐目标结果);老回执只有
 * `value.delivery` 时退回看那一条。`ok:false` 记 deliveryFailures,`ok:true` 记 deliveries。
 */
export function accumulateCounters(lifetime, activity, toolName, result) {
  const life = lifetime && typeof lifetime === 'object' ? lifetime : null
  const act = activity && typeof activity === 'object' ? activity : null
  const name = String(toolName || '')
  const isError = !!(result && result.isError === true)
  const value = !isError && result && result.value && typeof result.value === 'object' ? result.value : null
  let changed = false
  const inc = (obj, key, n = 1) => {
    if (!obj) return
    obj[key] = (Number(obj[key]) || 0) + n
    changed = true
  }
  inc(life, 'toolCalls')
  inc(act, 'toolCalls')
  let saved = false
  /**
   * 0.2.0 起旧名状态保存工具已删除:状态落盘只能从统一入口
   * `workflow_state(action=save)` 的回执(`op:'save'`)识别。
   */
  if (name === 'workflow_state' && !isError && value && value.op === 'save') {
    inc(life, 'stateSaves')
    inc(act, 'stateSaves')
    saved = true
  }
  if (name === 'relay') {
    inc(life, 'relayCalls')
    inc(act, 'relayCalls')
    if (value) {
      const rows = Array.isArray(value.deliveries) ? value.deliveries.filter(Boolean) : null
      if (rows && rows.length > 0) {
        for (const d of rows) {
          if (d && d.ok === true) { inc(life, 'deliveries'); inc(act, 'deliveries') }
          else { inc(life, 'deliveryFailures'); inc(act, 'deliveryFailures') }
        }
      } else if (value.delivery && typeof value.delivery.ok === 'boolean') {
        if (value.delivery.ok) { inc(life, 'deliveries'); inc(act, 'deliveries') }
        else { inc(life, 'deliveryFailures'); inc(act, 'deliveryFailures') }
      }
      if (Array.isArray(value.spawned) && value.spawned.length > 0) {
        inc(life, 'spawns', value.spawned.length)
        inc(act, 'spawns', value.spawned.length)
      }
      if (value.status === 'duplicate') inc(act, 'duplicates')
      if (value.coordination === 'busy' || value.status === 'busy') inc(act, 'busyMerged')
    }
  }
  if (name === 'relay_spawn' && value && value.status === 'spawned') {
    inc(life, 'spawns')
    inc(act, 'spawns')
  }
  return { changed, saved, toolName: name }
}

/**
 * **事件驱动的引擎 tick 安全包装**(WP-24 / D-20e)。
 *
 * 由 `tools/post-execute` 在 `return await next()` 之前调用;任何异常只 `logger.warn`,
 * **绝不**把这次工具调用打成失败 —— 引擎是旁路能力,不能反噬编排主链路。
 * 没有 `rt.engineTick`(旧装配/未启用)时直接返回 null。
 *
 * @param {object} rt - 插件运行时(读 `rt.engineTick`)。
 * @param {object} exec - 宿主工具执行上下文。
 * @param {object} [logger] - 宿主 logger。
 * @returns {Promise<object|null>} tick 结果(通常为 null 表示没动作)。
 */
export async function runEngineTick(rt, exec, logger) {
  try {
    if (!rt || typeof rt.engineTick !== 'function') return null
    return await rt.engineTick(exec)
  } catch (e) {
    try {
      logger?.warn?.(`[dsh-dev-workflow] engineTick 异常(已忽略,不影响工具调用):${String((e && e.message) || e)}`)
    } catch { /* 日志失败不影响主链路 */ }
    return null
  }
}

/**
 * 轻量宿主契约自检(task-9 版本门禁的一部分):只检查"插件真正会调用的方法"存在性,
 * 不发任何业务调用、不改运行时。返回告警字符串数组(空数组=通过)。
 *
 * 注意:apply 时刻部分 host 平面服务可能还没就绪,所以调用方应把结果标成"apply 时点"
 * 并在启动后复核一次(见 apply 里的 2.5s 复核定时器)。
 */
export function probeHostContract(getService) {
  const warnings = []
  const get = typeof getService === 'function' ? getService : null
  if (!get) return ['ctx.get 不可用,无法自检宿主契约']
  const svcOf = (n) => {
    try { return get(n) || null } catch { return null }
  }
  const REQUIRED = [
    ['tools', ['register', 'schemas'], true],
    ['agents', ['get', 'currentInitiator'], true],
    /**
     * 0.2.2 的 subagents 没有 `list`;provider 名单只能逐名 `getProvider` 探。
     * `startActivation` 是唯一派活入口(`startContinuable` 已删除),`sendMessage`
     * 是 role 间直连/调度者代投的唯一投递入口。
     */
    ['subagents', ['startActivation', 'sendMessage', 'getProvider'], true],
    ['agentPresets', ['list'], false],
    ['sessionProjections', ['stateOf'], false],
    ['skills', ['registerProvider'], false],
    ['agentTeams', ['isEnabled', 'createTask', 'updateTask', 'listTasks'], false],
    ['fs', ['resolve', 'writeText'], false],
    ['sandboxPolicy', ['resolve'], false],
  ]
  for (const [name, methods, required] of REQUIRED) {
    const s = svcOf(name)
    if (!s) {
      if (required) warnings.push(`${name} 服务缺失`)
      else if (name === 'sessionProjections') warnings.push('sessionProjections 服务缺失(live 预设读取退化为 header)')
      else if (name === 'skills') warnings.push('skills 服务缺失(随包技能不会注册)')
      else if (name === 'agentTeams') warnings.push('agentTeams 服务缺失(任务板不接入)')
      else if (name === 'fs' || name === 'sandboxPolicy') warnings.push(`${name} 服务缺失(插件不能直接落盘,回落会话 write)`)
      continue
    }
    for (const m of methods) {
      if (typeof s[m] !== 'function') warnings.push(`${name}.${m}() 缺失`)
    }
  }
  const sub = svcOf('subagents')
  if (sub && typeof sub.rootOf !== 'function' && typeof sub.list !== 'function') {
    warnings.push('subagents 没有 rootOf()/list(),主会话判定退化为 header 启发式')
  }
  return warnings
}

/** Promise 超时包装:永不悬住的 promise 不能让 status 面板挂死。 */
function withTimeout(promise, ms) {
  let timer = null
  return new Promise((resolve, reject) => {
    // 定时器**不 unref**:超时是唯一能把悬住的 list() 变成 rejection 的把手,
    // unref 会让进程空转退出时这次探测永远不结算。
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
    Promise.resolve(promise).then(
      (v) => { if (timer) clearTimeout(timer); resolve(v) },
      (e) => { if (timer) clearTimeout(timer); reject(e) },
    )
  })
}

/**
 * 预设行缓存/异步探测(task-9)。
 *
 * rc.3 的 `agentPresets.list()` 是 `async`;旧代码同步取回后 `Array.isArray(Promise)` 恒 false,
 * 于是 action=presets / status 永远报"未装"。这里把"取"和"读缓存"拆开:
 *   · `presetRowsAsync()` 真正 await list(),结果按 ttl 缓存,失败回退空数组 + error;
 *   · `presetRows()` 只吐缓存(sync,供 status 实时渲染,绝不 await);
 *   · `presetLine()`= formatPresetLine(缓存, {error, warnings})。
 */
export function makePresetCache(getService, options = {}) {
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Number(options.ttlMs) : 30000
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 5000
  const getWarnings = typeof options.getWarnings === 'function' ? options.getWarnings : () => []
  const state = { rows: [], error: '', at: 0 }
  const svcPresets = () => {
    try { return (typeof getService === 'function' ? getService('agentPresets') : null) || null } catch { return null }
  }
  function presetRows() { return state.rows.slice() }
  function presetLine() {
    let warnings = []
    try { warnings = getWarnings() || [] } catch { warnings = [] }
    return formatPresetLine(state.rows, { error: state.error, warnings })
  }
  async function presetRowsAsync(opts = {}) {
    const force = opts && opts.force === true
    const now = Date.now()
    if (!force && state.at > 0 && now - state.at < ttlMs) return presetRows()
    const s = svcPresets()
    if (!s || typeof s.list !== 'function') {
      state.rows = []
      state.error = 'agentPresets 服务不可用'
      state.at = now
      return presetRows()
    }
    try {
      const raw = await withTimeout(Promise.resolve().then(() => s.list()), timeoutMs)
      state.rows = normalizePresetRows(raw)
      state.error = ''
    } catch (e) {
      state.rows = []
      state.error = `列表读取失败:${(e && e.message) || e}`
    }
    state.at = Date.now()
    return presetRows()
  }
  async function presetLineAsync(opts = {}) {
    await presetRowsAsync(opts)
    return presetLine()
  }
  return { presetRows, presetRowsAsync, presetLine, presetLineAsync, state }
}

/* ────────────────────────────────────────────────────────────────────────────
 * 配置校验(D2)/ `.active` 档案点名(D3)/ 档案固定视图(F-11b)。
 *
 * 全部是**纯函数**:apply 只负责收集、`logger.warn`、把数组挂到 `rt.configWarnings`
 * 上供 W2 在 status 面板渲染。这里刻意**不改行为** —— 非法的值仍按代码现有口径生效
 * (通常是缺省),warning 负责回答"你写的值没生效,实际生效的是什么"。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 三档技能模式的可接受值(与 skills.resolveMode 同一词表,这里只用于"期望值"文案)。 */
const SKILL_MODE_EXPECTED = 'active|always|off(或 on/true/1、false/0/disabled/none)'

function configWarn(key, value, expected, fallback) {
  return { key, value, expected, fallback }
}

function isConfigObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/**
 * 校验组合级配置(D2)。返回 `configWarnings:[{key,value,expected,fallback}]`。
 *
 * 历史行为是"配错静默按默认":`"enableRelay":"false"`(字符串)不生效、
 * `stateStore:"Memory"` 不生效、`apiSkill:"sometimes"` 回退 active 且没人点名。
 * 使用者按文档写错一个引号,得到的是**另一套行为且无任何提示**;这里把这种失败变成
 * 可渲染的告警(仍不阻断)。
 *
 * @param {object} cfg - apply 收到的组合级配置。
 * @returns {Array<{key:string,value:any,expected:string,fallback:string}>}
 */
export function validateConfig(cfg) {
  const c = isConfigObject(cfg) ? cfg : {}
  const out = []
  const add = (key, value, expected, fallback) => out.push(configWarn(key, value, expected, fallback))

  // 两个工具开关:代码只认严格的 boolean false,字符串 "false" 会被当成"开"。
  for (const key of ['enableRelay', 'enableApi']) {
    const v = c[key]
    if (v === undefined || v === null || typeof v === 'boolean') continue
    add(key, v, 'boolean(true|false)', v === false ? '关' : '开(缺省)')
  }

  // 状态存储:只有 'memory' 是显式值,其余一律按文件模式(写错会静默落盘)。
  if (c.stateStore !== undefined && c.stateStore !== null && c.stateStore !== '') {
    if (typeof c.stateStore !== 'string') add('stateStore', c.stateStore, '"memory" 或省略(文件模式)', '文件模式')
    else if (c.stateStore !== 'memory') add('stateStore', c.stateStore, '"memory" 或省略(文件模式;大小写敏感)', '文件模式')
  }

  // 需求门档位:resolveRequirementMode 认 enforce/track/off 三族,认不出的按 enforce。
  {
    const mode = resolveRequirementMode(c.requirementApproval)
    if (mode.known !== true) add('requirementApproval', c.requirementApproval, 'enforce|track|off(或同义词)', mode.mode)
  }

  // 预设自动激活清单:false/空串 = 关;字符串或字符串数组 = 清单。
  {
    const v = c.autoActivatePresets
    const ok = v === undefined || v === null || v === false || typeof v === 'string'
      || (Array.isArray(v) && v.every((x) => typeof x === 'string'))
    if (!ok) add('autoActivatePresets', v, 'false | 预设 id 字符串 | 预设 id 数组', resolveAutoActivatePresets(v).join('/') || 'off')
  }

  // 三档技能模式:resolveMode 认 active/always/off 三族,认不出的按 active。
  for (const key of ['roleSkills', 'apiSkill', 'bootstrapSkills']) {
    const v = c[key]
    if (v === undefined || v === null) continue
    const mode = resolveMode(v, 'active')
    if (mode.known !== true) add(key, v, SKILL_MODE_EXPECTED, mode.mode)
  }

  // 默认档案:必须是字符串;id 是否存在要等 profileTable 建好后才能点名(见 apply 内的二次校验)。
  if (c.defaultProfile !== undefined && c.defaultProfile !== null && c.defaultProfile !== '' && typeof c.defaultProfile !== 'string') {
    add('defaultProfile', c.defaultProfile, '档案 id 字符串', '忽略该值,按记忆/standard 回落')
  }

  // 内联档案:必须是对象;角色里的 awaitRequirement(若写)必须是布尔。
  if (c.profiles !== undefined && c.profiles !== null && !isConfigObject(c.profiles)) {
    add('profiles', c.profiles, '对象:{ 档案id: { roles, ... } }', '忽略内联档案(只用内置档 + profiles.json)')
  } else if (isConfigObject(c.profiles)) {
    for (const pid of Object.keys(c.profiles)) {
      const prof = c.profiles[pid]
      if (!isConfigObject(prof) || !Array.isArray(prof.roles)) continue
      for (const r of prof.roles) {
        if (!isConfigObject(r) || r.awaitRequirement === undefined || r.awaitRequirement === null) continue
        if (typeof r.awaitRequirement !== 'boolean') {
          add(`profiles.${pid}.roles.${String(r.id || '?')}.awaitRequirement`, r.awaitRequirement, 'boolean', '按默认(仍受需求门约束)')
        }
      }
    }
  }
  return out
}

/**
 * D3:`.active` 里 `profile=` 写了档案表里没有的 id 时点名。
 *
 * 工具参数写错 profile 会回 `unknownProfile`,而**文件里写错**原来最安静 ——
 * 继续走记忆/defaultProfile,使用者以为固定住了。返回 null 表示没问题。
 */
export function activeProfileWarning(table, activeProfile, fallbackId) {
  const raw = String(activeProfile === undefined || activeProfile === null ? '' : activeProfile)
  if (raw === '') return null
  const t = isConfigObject(table) ? table : {}
  if (t[raw]) return null
  return configWarn('active.profile', raw, `档案表里的 id(${Object.keys(t).join('/') || '(空)'})`, String(fallbackId || ''))
}

/**
 * F-11b:`.active` 有没有把本项目的档案**固定住**(供 W2 在 `relay action=profile` 判
 * `profile_pinned`,不再谎报"已切换")。
 *
 * @returns {{active:string, current:string}} `active` = `.active` 里**有效**的 profile=(无/无效为 '');
 *   `current` = 当前实际生效的档案 id。
 */
export function activeProfilePinOf(table, activeProfile, current) {
  const raw = String(activeProfile === undefined || activeProfile === null ? '' : activeProfile)
  const t = isConfigObject(table) ? table : {}
  return { active: raw !== '' && !!t[raw] ? raw : '', current: String(current || '') }
}

/**
 * `profiles.json` 顶层可能是全局配置键(不是档案 id)。保留键必须从档案表里剔除,
 * 否则 `{ "readonlyUnsafeAllow": [...] }` 会凭空多出一档 `readonlyUnsafeAllow`。
 */
const PROFILE_RESERVED_KEYS = new Set(['readonlyUnsafeAllow', 'READONLY_UNSAFE_ALLOW'])

export function profileEntriesOf(raw) {
  const out = {}
  for (const [id, value] of Object.entries(raw || {})) {
    if (PROFILE_RESERVED_KEYS.has(id)) continue
    out[id] = value
  }
  return out
}

/**
 * 档案字段校验 + 消毒(纯函数,便于单测):数值字段必须是非负有限数字。
 * 非法字段**从这一档里剔除并回落默认**,同时在 `invalid` 里点名 —— 不静默吞掉。
 * @returns {{entries:object, invalid:Array<{id:string,field:string,value:string,reason:string}>}}
 */
export function sanitizeUserProfiles(raw) {
  const entries = profileEntriesOf(raw)
  const invalid = []
  const out = {}
  for (const [id, value] of Object.entries(entries)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      invalid.push({ id, field: '(entry)', value: String(value), reason: '档案必须是对象(已忽略)' })
      continue
    }
    const copy = Object.assign({}, value)
    if (copy.relay !== undefined) {
      if (!copy.relay || typeof copy.relay !== 'object' || Array.isArray(copy.relay)) {
        invalid.push({ id, field: 'relay', value: String(copy.relay), reason: 'relay 必须是对象(已忽略并回落默认)' })
        delete copy.relay
      } else {
        const relay = Object.assign({}, copy.relay)
        for (const field of ['limit', 'windowMs', 'waitTimeoutMs', 'ackTtlMs']) {
          if (relay[field] === undefined) continue
          const n = Number(relay[field])
          if (!Number.isFinite(n) || n < 0) {
            invalid.push({ id, field: `relay.${field}`, value: String(relay[field]), reason: '必须是非负有限数字(已忽略并回落默认)' })
            delete relay[field]
          }
        }
        copy.relay = relay
      }
    }
    /**
     * 0.3.1 写隔离配置:非法档位/非法 TTL 从这一档剔除(回落默认 warn / 15 分钟),
     * 并在 `invalid` 里点名 —— 不能让手滑的 `writeIsolation=enforced` 静默变 warn
     * (用户以为已强拦)也不能让脏 TTL 变成"立即过期"。
     */
    if (copy.writeIsolation !== undefined) {
      const v = typeof copy.writeIsolation === 'string' ? copy.writeIsolation.trim().toLowerCase() : ''
      if (v !== 'warn' && v !== 'enforce') {
        invalid.push({
          id, field: 'writeIsolation', value: String(copy.writeIsolation),
          reason: '只接受 warn/enforce(已忽略并回落 warn)',
        })
        delete copy.writeIsolation
      }
    }
    if (copy.writeLeaseTtlMs !== undefined) {
      const n = Number(copy.writeLeaseTtlMs)
      if (!Number.isFinite(n) || n <= 0) {
        invalid.push({
          id, field: 'writeLeaseTtlMs', value: String(copy.writeLeaseTtlMs),
          reason: '必须是正有限数字(已忽略并回落 15 分钟)',
        })
        delete copy.writeLeaseTtlMs
      }
    }
    out[id] = copy
  }
  return { entries: out, invalid }
}

/**
 * `profile=` 是否落盘(D-3,2026-12-02 用户拍板):**默认单次,不落盘**;
 * 只有显式 `setProfile=true` 才改项目档案。
 */
export function shouldPersistSpawnProfile(a, profile) {
  const o = a || {}
  if (o.setProfile !== true) return false
  if (o.profile === undefined || o.profile === null || String(o.profile) === '') return false
  return String((profile && profile.id) || '') === String(o.profile)
}

/**
 * 角色开场 prompt(纯函数,便于单测)。
 *
 * 0.3.3 增加可选第 4 参 `hints`:`string[]` 或单个 `string`,追加到 prompt **末尾**
 * (空串/空白项过滤)。旧调用(不传第 4 参)输出与 0.3.2 **逐字一致** ——
 * 手动 kickoff 的提示词一个字节都不变;只有 `relay action=kickoff auto=true`
 * 才会传自动开工的 hints(由 relay-tool 构造)。
 *
 * @param {string} role - 角色 id。
 * @param {string} [goal] - 一句话需求。
 * @param {object} profile - 当前档案(取角色 label 用)。
 * @param {string[]|string} [hints] - 追加提示(可选)。
 * @returns {string}
 */
export function kickoffPrompt(role, goal, profile, hints) {
  const p = profile && typeof profile === 'object' ? profile : { roles: [] }
  const def = Array.isArray(p.roles) ? p.roles.find((r) => r && r.id === String(role)) : null
  const label = def ? def.label : role
  const lines = [
    `【开工】你是 ${label}(@${role})。`,
    goal ? `本次目标:${goal}` : '本次目标:见流程状态文档',
    '调度者是主会话;按你的人设与产出契约开工,遇到需要别人拍板的事用 relay action=send 互呼。',
    // 「先读 AGENTS.md」只保留在 ENV_NOTES / PM 人设各一处:开场 prompt 不再重复。
  ]
  const extra = hints === undefined || hints === null ? [] : (Array.isArray(hints) ? hints : [hints])
  for (const h of extra) {
    const text = String(h === undefined || h === null ? '' : h).trim()
    if (text !== '') lines.push(text)
  }
  return lines.filter((x) => x !== '').join('\n')
}

export function apply(ctx, config = {}) {
  const cfg = config || {}
  const BOOT_ID = `boot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

  // ── 配置校验(D2):非法值只告警不阻断;`configWarnings` 同时供 status 面板点名 ──
  const configWarnings = validateConfig(cfg)
  for (const w of configWarnings) {
    ctx.logger?.warn?.(`[${NAME}] 配置 ${w.key}=${JSON.stringify(w.value)} 非法(期望 ${w.expected});实际生效:${w.fallback}`)
  }
  /** 运行期补充的告警(如 `.active` 的 profile= 写错)也进同一个数组,按 key+value 去重。 */
  function noteConfigWarning(w) {
    if (!w || typeof w !== 'object') return
    if (configWarnings.some((x) => x && x.key === w.key && String(x.value) === String(w.value))) return
    configWarnings.push(w)
  }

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
  /**
   * boot 只作**进程身份锚点**:lifetime 计数是跨重启累计语义,本文件只累加、不做"重启对账"
   * (task-9 之前 store.js 里那句"重启对账靠它"是误导,账目校正不属于插件层)。
   */
  const previousBoot = String((storeProbe && storeProbe.state && storeProbe.state.boot) || '')
  store.state.boot = BOOT_ID
  // lifetime 是累计计数:老 state.json 可能整段缺失,这里补齐键(真正的累加在
  // tools/post-execute 的 accumulateCounters;此前除 toolCalls 外从不更新)。
  if (!store.state.lifetime || typeof store.state.lifetime !== 'object') store.state.lifetime = {}
  for (const k of ['stateSaves', 'relayCalls', 'spawns', 'toolCalls', 'deliveries', 'deliveryFailures']) {
    const v = store.state.lifetime[k]
    if (typeof v !== 'number' || !Number.isFinite(v)) store.state.lifetime[k] = 0
  }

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
  /**
   * B-27 补:崩溃/被杀留下的 `.stale-*`/`.release-*` 残留在**运行期**也要清,
   * 不必等下一次宿主重启(开机清扫只覆盖启动时刻)。10 分钟一次,失败静默。
   */
  const tmpSweepTimer = setInterval(() => {
    try { store.sweepStaleTmpFiles() } catch { /* 清理失败不影响主流程 */ }
  }, 10 * 60 * 1000)
  if (tmpSweepTimer && typeof tmpSweepTimer.unref === 'function') tmpSweepTimer.unref()
  try {
    ctx.effect(() => () => { try { clearInterval(tmpSweepTimer) } catch { /* ignore */ } }, `${NAME}: tmp sweep timer`)
  } catch { /* effect 不可用:定时器随进程退出 */ }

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

  /** 按 mtime/size 缓存 lib 指纹;只有文件变了才重读重算。 */
  let libDigestCache = { stamp: '', digest: LOADED_LIB_DIGEST }
  function currentLibDigest() {
    try {
      const names = fs.readdirSync(LIB_DIR).filter((n) => n.endsWith('.js')).sort()
      if (names.length === 0) return ''
      let stamp = ''
      for (const n of names) {
        const st = fs.statSync(path.join(LIB_DIR, n))
        stamp += `${n}:${st.size}:${st.mtimeMs}:${st.ctimeMs};`
      }
      if (stamp === libDigestCache.stamp) return libDigestCache.digest
      const h = createHash('sha256')
      for (const n of names) {
        h.update(n)
        h.update('\0')
        h.update(fs.readFileSync(path.join(LIB_DIR, n)))
        h.update('\0')
      }
      libDigestCache = { stamp, digest: h.digest('hex').slice(0, 16) }
      return libDigestCache.digest
    } catch { return '' }
  }

  function versionState() {
    const cur = currentDiskVersion()
    const build = currentLibDigest()
    return {
      loaded: VERSION, disk: cur.version, error: cur.error,
      mismatch: cur.version !== '' && cur.version !== VERSION,
      unverifiable: cur.version === '' && cur.error !== '',
      build: {
        loaded: LOADED_LIB_DIGEST,
        disk: build,
        changed: LOADED_LIB_DIGEST !== '' && build !== '' && LOADED_LIB_DIGEST !== build,
      },
    }
  }

  // ── 服务句柄(全部可选,一律判空) ─────────────────────────────────────────
  const svc = (n) => { try { return ctx.get(n) || null } catch { return null } }
  const agentsSvc = () => svc('agents')
  const subagentsSvc = () => svc('subagents')

  // ── 宿主契约自检(版本门禁) ───────────────────────────────────────────────
  // apply 时点先探一次(只告警、不抛错),2.5s 后再复核一次:部分 host 平面服务在
  // preset 的 standing mount 期间可能还没就绪,第一次的"缺失"不能当真警报给用户。
  const contractWarnings = []
  function refreshContractProbe(via) {
    const found = probeHostContract((n) => svc(n))
    contractWarnings.length = 0
    for (const w of found) contractWarnings.push(w)
    if (found.length > 0) {
      try {
        ctx.logger?.warn?.(`[${NAME}] 宿主契约自检(${via}): ${found.join('; ')} —— 相关功能会降级,见 relay action=status`)
      } catch { /* 日志失败不影响插件 */ }
    }
    return contractWarnings.slice()
  }
  refreshContractProbe('apply')

  /**
   * 工作区读取(**只读**;写一律交回会话)。
   *
   * task-9:返回 `{exists,text,size,path,error,missing,unreadable}` —— 读失败(权限/IO/EISDIR)
   * 与"文件不存在"必须分开;gate.js 依赖 `error`/`unreadable` 区分"读不到"和"没有"。
   */
  function readMaybe(rel, root) {
    return readMaybeFile(root, rel)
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

  /** 这棵 subagent 树的根(0.2.2 的 `subagents.rootOf`;读不到回 null)。 */
  function rootAgentOf(ag) {
    if (!ag) return null
    const sub = subagentsSvc()
    if (sub && typeof sub.rootOf === 'function') {
      try {
        const root = sub.rootOf(ag)
        if (root) return root
      } catch { /* 不是树成员/树根不可用 → 回落 */ }
    }
    return null
  }

  /** 会话谱系顶端:优先 `subagents.rootOf`;查不动再沿 `parentSession` 上溯。 */
  function schedulerIdOf(ag) {
    const root = rootAgentOf(ag)
    if (root) return String(root.id || '')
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
  const profilesCache = { stamp: '', table: null }
  /** profiles.json 的运行态健康信息:解析失败/字段非法都要在 status 里看得见(B-24/A-06)。 */
  const profilesState = { error: '', invalid: [], lastGoodRaw: {} }
  /**
   * B-24/A-06:`profiles.json` **每次调用都重读**(不再用 mtime 缓存,与文档一致)。
   *   · 文件不存在 = 正常(空档案,不报错);
   *   · 解析失败:保留上一次成功加载的档案表(避免自定义档案"凭空消失"),把错误写进
   *     `profilesState.error`,status/relay status 会点名;
   *   · 顶层不是对象也按解析失败处理。
   * @returns {object} 原始顶层对象(失败时回上一次成功的)。
   */
  function userProfiles() {
    if (profilesPath === '') return {}
    try {
      const raw = JSON.parse(fs.readFileSync(profilesPath, 'utf8'))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('顶层必须是 JSON 对象')
      profilesState.error = ''
      profilesState.lastGoodRaw = raw
      return raw
    } catch (e) {
      const code = String((e && e.code) || '')
      if (code === 'ENOENT') {
        profilesState.error = ''
        profilesState.invalid = []
        profilesState.lastGoodRaw = {}
        return {}
      }
      profilesState.error = `${profilesPath}:${String((e && e.message) || e)}`
      // WP-19/Q-06:档案读失败不能静默(错误只记一次;同一错误不刷屏)。
      if (profilesState.warnedError !== profilesState.error) {
        profilesState.warnedError = profilesState.error
        ctx.logger?.warn?.(`[${NAME}] profiles.json 读取/解析失败,沿用上次成功档案表:${profilesState.error}`)
      }
      return profilesState.lastGoodRaw || {}
    }
  }
  /**
   * 档案健康快照(status/relay status 用):解析错误 + 非法字段都点名。
   * (sanitizeUserProfiles / shouldPersistSpawnProfile 是模块级纯函数,便于单测。)
   */
  function profileTable() {
    const raw = userProfiles()
    profilesState.invalid = []
    const sanitized = sanitizeUserProfiles(raw)
    profilesState.invalid = sanitized.invalid.slice()
    const stamp = JSON.stringify(sanitized.entries)
    if (profilesCache.table && profilesCache.stamp === stamp) return profilesCache.table
    const table = buildProfileTable(sanitized.entries, cfg.profiles)
    profilesCache.table = table
    profilesCache.stamp = stamp
    return table
  }
  /** 档案健康快照(status/relay status 用):解析错误 + 非法字段都点名。 */
  function profileDiagnostics() {
    const table = profileTable()
    return {
      path: profilesPath,
      ok: profilesState.error === '' && profilesState.invalid.length === 0,
      error: profilesState.error,
      invalid: profilesState.invalid.slice(),
      ids: Object.keys(table),
    }
  }
  /** D2(续):`defaultProfile` 指向不存在的档案 —— 要等档案表建好才能点名(只查一次)。 */
  let defaultProfileChecked = false
  function checkDefaultProfileConfig() {
    if (defaultProfileChecked) return
    defaultProfileChecked = true
    const dp = cfg.defaultProfile
    if (dp === undefined || dp === null || typeof dp !== 'string' || dp === '') return
    const table = profileTable()
    if (table[dp]) return
    noteConfigWarning(configWarn('defaultProfile', dp,
      `档案表里的 id(${Object.keys(table).join('/')})`, '按记忆/standard 回落'))
  }
  function currentProfileId(root) {
    const table = profileTable()
    checkDefaultProfileConfig()
    const active = gate.readActive(root)
    const activeProfile = String(active.profile || '')
    let chosen = ''
    if (activeProfile && table[activeProfile]) chosen = activeProfile
    else {
      const remembered = store.state.activeProfiles[canonicalRoot(root)]
      if (remembered && table[remembered]) chosen = remembered
      else if (cfg.defaultProfile && table[cfg.defaultProfile]) chosen = cfg.defaultProfile
      else chosen = table.standard ? 'standard' : Object.keys(table)[0]
    }
    // D3:`.active` 的 profile= 写错时点名(不阻断;仍按记忆/defaultProfile 回落)
    noteConfigWarning(activeProfileWarning(table, activeProfile, chosen))
    return chosen
  }
  function setActiveProfile(root, id) { store.state.activeProfiles[canonicalRoot(root)] = String(id) }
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
    store,
  })
  const gate = createGate({
    readMaybe,
    readBytes: (rel, root) => readMaybeFile(root, rel),
    cwdOf,
    rootOfRoleAgent: (ag) => roleBindings.rootOfRoleAgent(store, ag),
    workspaceRoot,
  })
  const delivery = createDelivery({ ctx, name: NAME })
  const writeWorkspace = createWorkspaceWriter({ ctx })
  const teamBoard = createTeamBoard({ ctx })

  /**
   * 「主会话」的判据 —— 0.2.2 用 `subagents.rootOf(agent)` 的**树根身份**:
   * 根就是主会话,子会话无论 header 怎么写都不是。查不到时回落启发式:
   * 没有父会话 **且** 不是任何项目的角色绑定。
   */
  function isRuntimeRoot(ag) {
    if (!ag) return false
    const root = rootAgentOf(ag)
    if (root) return String(root.id || '') === String(ag.id || '')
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
    defaultProfile: () => resolveProfile(workspaceRoot(), undefined).profile,
  })
  function invalidateSkills() {
    try { if (skills && typeof skills.invalidate === 'function') skills.invalidate() } catch (e) {
      // WP-19:技能缓存失效失败要留日志(不让目录一直停在旧可见性)。
      ctx.logger?.warn?.(`[${NAME}] 技能缓存失效失败:${(e && e.message) || e}`)
    }
  }
  /**
   * 显式开工/切档/撤销后主动让技能目录缓存失效。注册表按 (cwd, scope, revision) 缓存,
   * `.active`/档案变化不改 SKILL.md mtime;不主动 invalidate 的话目录会一直是旧的空集。
   */
  function markActive(root, reason) {
    let wasRemembered = false
    try { wasRemembered = !!(store.state.activeProjects && store.state.activeProjects[canonicalRoot(root || '')]) } catch { wasRemembered = false }
    const ok = gate.markActive(store, root, reason)
    // 只有“第一次记成开工”才需要让技能目录缓存失效;每次 send 都 invalidate 会白刷 24 份文件状态。
    if (ok && !wasRemembered) invalidateSkills()
    return ok
  }

  /**
   * 只读加固的**提前挂载 + 失败重试**窗口(WP-03 / B-03)。
   *
   * `installReadonly` 在 startActivation 返回时子 agent 可能还没出现在 agents.get,
   * 或两层加固都失败 —— 两件事都**不记账**,只把 `{readonly, retry}` 交给这个队列。
   * `agent/created` 与每次 `tools/execute` 前都会再试;只有成功才移除,失败累计
   * `attempts/lastError` 且保留(旧实现"记一次 already 就永不再装"的根因)。
   */
  const readonlyRetry = createReadonlyRetryQueue({
    label: `${NAME} readonly`,
    logger: ctx.logger,
    ttlMs: 5 * 60 * 1000,
    apply: (ag, info) => {
      if (typeof rt.applyReadonlyTo !== 'function') {
        return { ok: false, why: 'applyReadonlyTo 尚未回填(spawn 工具未建好)' }
      }
      try { return rt.applyReadonlyTo(ag, info) } catch (e) {
        return { ok: false, why: String((e && e.message) || e) }
      }
    },
  })

  /** 只读例外逃生口:插件 cfg + profiles.json 顶层 `readonlyUnsafeAllow`(默认空)。 */
  function readonlyUnsafeAllowList() {
    try { return normalizeReadonlyUnsafeAllow(cfg, userProfiles()) } catch { return [] }
  }

  /**
   * 对一个 agent 做只读兜底(agent/created 与 tools/execute 共用)。
   *
   * 返回 `{ok, readonly, applied, pending, attempted, why, role}`:
   *   · `readonly:false` → 不是只读绑定,放行;
   *   · `ok:true`        → 已记账或本次装上,放行;
   *   · `ok:false`       → 仍是只读、但加固没成功;调用方按 allow-list 决定放行/拒绝。
   *
   * 这里**不依赖 pending 里有没有记录**:绑定表里 readonly=true 的会话即使
   * pending 被清扫/进程重启,第一次工具调用也会重新尝试装加固(fail-closed 兜底)。
   */
  function ensureReadonly(ag, via) {
    const id = String((ag && ag.id) || '')
    if (id === '') return { ok: false, attempted: false, pending: false, applied: false, readonly: false, why: 'no-agent', via }
    if (rt.readonlyApplied && rt.readonlyApplied.has(id)) {
      return { ok: true, attempted: false, pending: false, applied: true, readonly: true, via }
    }
    let caller = null
    try { caller = rt.roles.callerReadonly(rt.store, ag) } catch { caller = null }
    if (!caller || caller.readonly !== true) {
      return { ok: true, attempted: false, pending: false, applied: false, readonly: false, why: 'not-readonly', via }
    }
    const info = {
      readonly: true,
      readonlyBasis: String(caller.readonlyBasis || 'binding'),
      readonlyRole: String(caller.role || ''),
    }
    try { readonlyRetry.expect(id, info) } catch { /* 排程失败也要试这一次 */ }
    const r = readonlyRetry.retryFor(ag, via || 'agent/created')
    if (r.ok === true) {
      return {
        ok: true, attempted: r.attempted === true, pending: false, applied: true, readonly: true,
        role: String(caller.role || ''), via,
      }
    }
    return {
      ok: false, attempted: r.attempted === true, pending: r.pending === true, applied: false, readonly: true,
      role: String(caller.role || ''), why: r.why || 'readonly install failed', via,
    }
  }

  function applyReadonlyToAgent(ag, via) {
    return ensureReadonly(ag, via).ok === true
  }

  /**
   * 失败窗口的**执行期 fail-closed**:只读会话的 restrict/guard 都没装上时,
   * 白名单/例外之外的工具一律拒绝(宁可拒绝,也不让写工具裸奔)。
   * 白名单内的 read/relay/状态查询照常放行,保证角色还能汇报/自查。
   */
  function readonlyBlockedError(ag, toolName, via) {
    const state = ensureReadonly(ag, via || 'tools/execute')
    if (state.ok === true || state.readonly !== true) return null
    if (isReadonlyToolAllowed(toolName, readonlyUnsafeAllowList())) return null
    const err = new Error(`只读加固未完成,拒绝执行 ${String(toolName || '(未命名工具)')}:`
      + `不在只读白名单,且 restrict/guard 均未装上(${state.why || 'unknown'})。`
      + '需要该能力时,请由主会话/有权限角色代做,或由用户显式配置 readonlyUnsafeAllow 并重启 DSH。')
    err.code = 'READONLY_NOT_READY'
    err.readonlyRole = state.role || ''
    return err
  }

  /**
   * 0.3.1 / D-26:**L1 运行期写守卫**的现场采集(纯判定在 `write-guard.js`)。
   *
   * 只拦 `write` / `edit`;`pwsh` / `bash` 不在扫描范围内(见 write-guard.js 头注释:
   * shell 仍可绕过,这是 L1 的**已知边界**,不是 bug)。
   *
   * 现场:
   *   · 角色/绑定:`roles.roleSlotOfAgent(store, agent)` → `{root, role, rec}`;
   *   · 主会话/未绑定:role=''、hasRoleBinding=false → 不受作用域限制(越界仍拒);
   *   · 档案/生效档位:`resolveProfile(root)` + `.active.writeIsolation` 覆盖;
   *   · scopes:绑定记录里的 `writeScopes`(relay_spawn 时写入;旧绑定可能没有);
   *   · 租约:`slot.writeLease`(store 归一;自然过期在 guard 里按无租约处理)。
   *
   * 本函数**不吞异常**:取不到 root 时只告警返回 null(fail-open);其余异常交给
   * tools/execute 中间件统一 fail-open + logger.warn —— 守卫 bug 不能卡死所有写。
   */
  function evaluateWriteGuard(exec) {
    const toolName = String((exec && exec.name) || '')
    if (WRITE_TOOL_NAMES.indexOf(toolName) === -1) return null
    const ag = exec && exec.agent
    if (!ag) return null
    const hit = roleBindings.roleSlotOfAgent(store, ag)
    const role = hit && hit.role ? String(hit.role) : ''
    let root = hit && hit.root ? String(hit.root) : ''
    if (root === '') {
      try { root = canonicalRoot(cwdOfAgent(ag)) } catch { root = '' }
    }
    if (root === '') {
      ctx.logger?.warn?.(`[${NAME}] 写隔离:取不到项目根,本次放行 ${toolName}(fail-open)`)
      return null
    }
    const active = gate.readActive(root) || {}
    const profile = resolveProfile(root, undefined).profile || {}
    const mode = effectiveWriteIsolation(profile, active)
    const args = exec && exec.arguments !== undefined ? exec.arguments : (exec && exec.args)
    const target = resolveWriteTarget({ toolName, args, root })
    // 只有角色绑定需要租约;主会话不建槽(避免一次普通 write 在插件状态里凭空建项目槽)。
    const slot = hit ? store.slotOf(root, profile.id) : null
    const scopes = hit && hit.rec && Array.isArray(hit.rec.writeScopes) ? hit.rec.writeScopes : []
    const decision = guardDecision({
      mode,
      now: Date.now(),
      role,
      agentId: String(ag.id || ''),
      hasRoleBinding: !!hit,
      taskScopes: scopes,
      relPath: target.relPath,
      outside: target.outside === true,
      pathKnown: target.known !== false,
      ttlMs: profile.writeLeaseTtlMs,
      leaseNow: slot ? slot.writeLease : null,
      toolName,
      root,
    })
    if (decision.allow === true && decision.leaseAction === 'refresh' && slot) {
      // 租约是进程内协调态:随既有周期 save 落盘即可,不必每次 write 都写 state.json。
      slot.writeLease = decision.lease
    }
    if (decision.warning) ctx.logger?.warn?.(`[${NAME}] 写隔离(${mode}):${decision.warning}`)
    else if (decision.exception) ctx.logger?.debug?.(`[${NAME}] 写隔离例外放行:${target.relPath}(${decision.exception})`)
    return decision
  }

  const pendingReadonlyTimer = setInterval(() => {
    try { readonlyRetry.sweep() } catch { /* 清扫失败不影响重试 */ }
  }, 60 * 1000)
  if (pendingReadonlyTimer && typeof pendingReadonlyTimer.unref === 'function') pendingReadonlyTimer.unref()
  ctx.effect(() => () => {
    try { clearInterval(pendingReadonlyTimer) } catch { /* ignore */ }
    readonlyRetry.clear()
  }, `${NAME}: clear readonly retry queue`)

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

  /** 初始流程状态文档(0.0.4 起由插件直写;失败才回全文交会话 write)。 */
  function renderInitialState(profile, root, goal) {
    const coord = profile.roles.find((r) => r.id === profile.coordinator)
    return buildDocument(null, {
      header: { coordinator: profile.coordinator },
      projectName: path.basename(String(root)) || String(root),
      todos: [`${coord ? coord.label : profile.coordinator} 理需求${goal ? `:${goal}` : ''}`],
      requirement: reqInfoFor(profile, root),
    })
  }

  /**
   * 预设探测 —— **可选项**,角色子会话不依赖它;只有"装了但组合坏了"才值得报警。
   *
   * task-9(rc.3 适配):`agentPresets.list()` 是 async,旧代码同步取回后 `Array.isArray(Promise)`
   * 恒 false → action=presets / status 永远报"未装"。现在拆成两条:
   *   · `presetRowsAsync()/presetLineAsync()` 真正 await(relay 的 action=presets 用);
   *   · `presetRows()/presetLine()` 只读缓存供 status 同步渲染(缓存由启动后 2.5s 预热)。
   * `wf-` 过滤语义修正:主预设 id 就是 `dsh-dev-workflow`,先报主预设,其余才是人工入口别名预设。
   */
  const presetCache = makePresetCache((n) => svc(n), {
    ttlMs: 30000,
    timeoutMs: 5000,
    getWarnings: () => contractWarnings,
  })
  const presetRows = () => presetCache.presetRows()
  const presetLine = () => presetCache.presetLine()
  const presetRowsAsync = (opts) => presetCache.presetRowsAsync(opts)
  const presetLineAsync = (opts) => presetCache.presetLineAsync(opts)

  // 启动 2.5s 后:复核宿主契约 + 预热预设行缓存(status 面板立刻有准确数据;不 await,失败就空)。
  let bootProbeTimer = null
  try {
    bootProbeTimer = setTimeout(() => {
      bootProbeTimer = null
      refreshContractProbe('boot+2.5s')
      presetRowsAsync().catch(() => {})
    }, 2500)
    if (bootProbeTimer && typeof bootProbeTimer.unref === 'function') bootProbeTimer.unref()
  } catch { bootProbeTimer = null }
  ctx.effect(() => () => {
    if (bootProbeTimer !== null) {
      try { clearTimeout(bootProbeTimer) } catch { /* ignore */ }
      bootProbeTimer = null
    }
  }, `${NAME}: clear boot probe / preset warm timer`)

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

  /**
   * 会话**运行时**的 preset:投影优先,header 兜底(header 是创建时的化石,单独用不够)。
   *
   * rc.3 适配(task-9):`sessionProjections` 只有 `stateOf(session,key)`,`get(sessionId)`
   * 已不存在 —— 用 `stateOf(ag.session,'agentPreset')` 读 rc.3 registry 注册的投影单元
   * (它自己的重建路径也是这一句)。header 仍然兜底,读不到时不抛。
   */
  function presetOf(ag) {
    let live = ''
    try {
      live = presetFromProjection(svc('sessionProjections'), ag)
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
      markActive(root, `preset=${preset}`)
      store.save()
      bumpPresetJudged(via, 'activated', `激活:root=${root}, 预设=${preset}`)
    } catch (e) {
      ctx.logger?.warn?.(`[${NAME}] preset auto-activate failed:${(e && e.message) || e}`)
    }
  }

  const rt = {
    name: NAME,
    version: VERSION,
    /** Q-06/WP-19:state/relay 的健康面要能记日志;没有 ctx.logger 时消费方会静默跳过。 */
    logger: ctx.logger,
    store, gate, roles: roleBindings, delivery, skills, activity, derivedGuards,
    readonlyApplied: new Set(),
    MAIN_SESSION_ROLE,
    envNotes: ENV_NOTES_BY_PLATFORM[process.platform] || ENV_NOTES_BY_PLATFORM.dev,
    teamNotes: TEAM_NOTES,
    readMaybe, cwdOf, parentOf: (ag) => agentOf(parentSessionOf(ag)), parentSessionOf, agentOf, schedulerIdOf,
    isRuntimeRoot, currentInitiator, workspaceRoot, rootHintFor,
    /**
     * 0.3.3:项目类型探测(纯读启发式)。relay 的 `kickoff auto=true` 用它决定提示文案,
     * 并把 `{kind,evidence}` 写进回执。注入成 rt 方法便于测试替身;读失败按 new,绝不抛。
     */
    detectProjectKind: (root) => detectProjectKind(root),
    resolveRoot: (a, exec) => gate.resolveRoot(a, exec),
    agentsSvc, subagentsSvc,
    profileTable, currentProfileId, setActiveProfile, resolveProfile, profileDiagnostics,
    /** E-05:技能注册失败(宿主 skills 服务缺失/注册抛错)必须能在 status 里看到。 */
    skillsRegistered: () => skillsRegistered === true,
    reqMode: () => REQ_MODE,
    providerNames, providerProbe, providerDiagnostics, defaultProvider,
    markActive: (root, reason) => markActive(root, reason),
    /**
     * 落盘。task-9:统一返回 boolean(store 侧若返回 false 表示锁/健康检查拒绝写),
     * 调用方**忽略返回值也不会变坏**;需要知道成败的调用方(如 relay_spawn 回执)可用它。
     */
    save: () => {
      try { return store.save() !== false } catch { return false }
    },
    bumpStat: (slot, k) => { if (slot && slot.stats) slot.stats[k] = (slot.stats[k] || 0) + 1 },
    presetRows, presetLine,
    presetRowsAsync, presetLineAsync,
    contractWarnings: () => contractWarnings.slice(),
    /**
     * D2/D3:**配置校验告警**(W2 在 status 面板渲染用)。
     * 数组元素形状固定 `{key,value,expected,fallback}`;apply 时点收集配置值,
     * 之后的 `.active` profile= 写错等运行期事实也会补进同一个数组(按 key+value 去重)。
     */
    configWarnings,
    /**
     * F-11b:`.active` 的 `profile=` 是否固定住本项目档案 —— W2 在 `relay action=profile`
     * 判 `profile_pinned` 用。
     *
     * 签名:`rt.activeProfilePin(root) -> {active:string, current:string}`
     *   · `active` = `.active` 里**有效**的 `profile=`(无/不在档案表 → '');
     *   · `current` = 当前实际生效的档案 id(`currentProfileId(root)` 的口径)。
     * 调用方判据:`active !== '' && active !== 目标档案` ⇒ 切档不会生效,回 `profile_pinned`。
     */
    activeProfilePin: (root) => {
      const r = String(root || '')
      return activeProfilePinOf(profileTable(), gate.readActive(r).profile, currentProfileId(r))
    },
    refreshContractProbe: (via) => refreshContractProbe(via || 'manual'),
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
    writeWorkspace, teamBoard, invalidateSkills, rootAgentOf,
    expectReadonly: (childId, info) => readonlyRetry.expect(childId, info),
    /** 只读例外逃生口(插件 cfg + profiles.json);消费方:spawn-tool 的 guard/执行期判定。 */
    readonlyUnsafeAllow: () => readonlyUnsafeAllowList(),
    applyReadonlyTo: null, // 由 spawn-tool 回填
    afterSpawn: (slot, profile, root, a) => {
      // D-3:`profile=` 默认**单次、不落盘**;只有显式 setProfile=true 才改项目档案。
      // (旧实现无条件落盘,与工具描述"不改项目记忆"相反 —— B-21/B-25。)
      if (shouldPersistSpawnProfile(a, profile)
        && String(store.state.activeProfiles[canonicalRoot(root)] || '') !== String(profile.id)) {
        setActiveProfile(root, profile.id)
        invalidateSkills()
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
  rt.applyReadonlyTo = (ag, info) => spawn.applyReadonlyTo(ag, info)
  const state = createStateTools({ ctx, cfg, rt })
  /**
   * WP-24:引擎的装配回填。
   *   · `rt.stateTools` —— relay 的 `engineState=step` / engineTick 用 `statusTool` 读 phase;
   *   · `rt.engineTick` —— `tools/post-execute` 的唯一入口(relay-tool 暴露,闭包里带
   *     in-memory busy 标志与 1500ms 节流;这里只是转发,不注册任何定时器)。
   */
  rt.stateTools = state
  rt.engineTick = (exec) => relay.engineTick(exec)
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
  /**
   * WP-16 工具面收敛:`relay_spawn` 的 schema 是历史最长的一份(逐参数长文案)。
   * 行为/参数集**完全不变**,只把注册给模型的描述压到最短(执行仍用原 tool 对象),
   * 否则合并 `workflow_state` 后的工具定义总量降不到目标。
   */
  function compactSpawnTool(t) {
    return Object.assign({}, t, {
      description: '派角色(kickoff 底层入口):startActivation 在同树建子会话(cwd=项目根),顺带建任务板任务;首次成功即激活。'
        + '只读不能调;force/profile 仅协调者/主会话。',
      parameters: {
        type: 'object',
        properties: {
          role: { type: 'string', description: '角色 id(必填;档案角色集)' },
          prompt: { type: 'string', description: '初始指令' },
          provider: { type: 'string', description: 'subagent provider' },
          readonly: { type: 'boolean', description: '只读工具集' },
          force: { type: 'boolean', description: '已登记时强制重派' },
          bypass: { type: 'boolean', description: '未确认需求显式放行' },
          root: { type: 'string', description: '项目根;缺省推断' },
          profile: { type: 'string', description: '本次档案(单次)' },
          setProfile: { type: 'boolean' },
          persona: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
          writeScopes: { type: 'array', items: { type: 'string' }, description: '写作用域(任务板冲突 + 运行期 write/edit 守卫范围;enforce 默认硬拦,warn 只警告)' },
          blockedBy: { type: 'array', items: { type: 'string' }, description: '任务依赖 id(未完成默认警告;enforce=true 才拦)' },
          enforce: { type: 'boolean', description: '显式覆盖:true=依赖/写冲突硬拦;false=只警告;缺省时写冲突按 writeIsolation、依赖按旧默认' },
        },
        required: ['role'],
      },
    })
  }
  if (cfg.enableRelay !== false) registerAll([relay.tool, compactSpawnTool(spawn.tool)].concat(state.tools))
  if (cfg.enableApi !== false) registerAll([api.tool])

  // ── 技能 provider ─────────────────────────────────────────────────────────
  const skillsRegistered = skills.register()
  if (!skillsRegistered) {
    // WP-19:技能注册失败必须在启动日志里点名(status.health.skills 也会带 error)。
    ctx.logger?.warn?.(`[${NAME}] 随包技能未注册:宿主 skills.registerProvider 缺失或注册抛错(工具本身仍可用)`)
  }

  // ── 事件监听(全部通过 ctx.on,随 Fiber 撤销) ─────────────────────────────
  ctx.on('agent/created', (payload) => {
    try {
      const ag = payload && payload.agent ? payload.agent : payload
      // 只读加固优先:子 agent 一出现就装 restrict/guard(不等第一轮工具面)
      applyReadonlyToAgent(ag, 'agent/created')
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
      markActive(root, `preset=${preset}`)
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
      } catch (e) {
        // WP-19:自动激活失败不能挡住工具调用,但必须留日志。
        ctx.logger?.warn?.(`[${NAME}] tools/execute 自动激活失败:${(e && e.message) || e}`)
      }
      try {
        /**
         * 只读失败窗口的**执行期 fail-closed**:
         *   · 每次工具调用前重试一次 restrict/guard(B-03 的第二个重试窗口);
         *   · 仍是只读、但两层都没装上时,白名单/例外之外的工具直接拒绝 ——
         *     不让 write/edit/pwsh 在"加固没装上"的窗口里裸奔。
         */
        const denied = readonlyBlockedError(exec && exec.agent, exec && exec.name, 'tools/execute')
        if (denied) throw denied
      } catch (e) {
        if (e && e.code === 'READONLY_NOT_READY') throw e
        /* 其它只读重试异常不能挡住工具调用 */
      }
      /**
       * 0.3.1 / D-26:**L1 运行期写守卫**(只拦 write/edit)。
       * 位置在只读 fail-closed **之后**、`next()` 之前 —— 只读边界优先(它连白名单都管),
       * 写隔离只在真正要落盘时判作用域/租约。
       *
       * 异常口径:
       *   · 守卫自身抛错 → **fail-open + logger.warn**(守卫 bug 不能卡死所有写);
       *   · 守卫**明确返回拒绝**(enforce 下的 no_write_scope / write_scope_denied /
       *     write_lease_busy / outside_root)→ 抛 `code=WRITE_SCOPE_DENIED`,工具调用失败。
       */
      let writeDecision = null
      try {
        writeDecision = evaluateWriteGuard(exec)
      } catch (e) {
        ctx.logger?.warn?.(`[${NAME}] 写隔离守卫异常,本次放行(fail-open,避免守卫 bug 卡死写):${(e && e.message) || e}`)
      }
      if (writeDecision && writeDecision.allow === false) throw writeGuardError(writeDecision)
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
      const toolName = exec && exec.name ? String(exec.name) : ''
      activity.lastAt = makeTS()
      /**
       * lifetime / activity 真实累加(task-9)。
       * 旧代码只加 `toolCalls`,其余 5 个计数器(stateSaves/relayCalls/spawns/deliveries/
       * deliveryFailures)与 activity 的同名计数**从不更新**,运行态永远是 0。口径见
       * `accumulateCounters`(纯函数,test/feature.test.mjs 直接覆盖)。
       */
      let counters = { changed: false, saved: false }
      try {
        counters = accumulateCounters(store.state.lifetime, activity, toolName, result)
      } catch (e) {
        ctx.logger?.warn?.(`[${NAME}] lifetime 计数失败:${(e && e.message) || e}`)
      }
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
      } else if (toolName === 'workflow_state' && result && result.value && result.value.op === 'save') activity.lastSaveAt = makeTS()
      else if (toolName === 'relay') activity.lastRelayAt = makeTS()
      // 落盘策略:保持原"每 25 次一次";状态类调用成功后额外落一次,避免 lifetime.stateSaves
      // 只活在内存里(dispose 时 feature 尾部还有一次 flush)。
      if (activity.toolCalls % 25 === 0 || counters.saved === true) store.save()
    } catch (e) {
      ctx.logger?.warn?.(`[${NAME}] post-execute hook failed:${(e && e.message) || e}`)
    }
    /**
     * WP-24 / D-20e:**事件驱动**的自动流程引擎 tick —— 放在 `next()` 之前,
     * 每次工具调用后给引擎一次"推进一轮"的机会。没有后台定时器;引擎自身的工具
     * 调用也会触发本 hook,靠 `relay-tool` 闭包里的 busy 标志 + 1500ms 节流防循环。
     * `runEngineTick` 内部吞掉所有异常(只 logger.warn),绝不影响本次工具结果。
     */
    await runEngineTick(rt, exec, ctx.logger)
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
  const teamMode = delivery.subagentsAvailable()
  ctx.logger?.info?.(
    `[${NAME}] v${VERSION} ready: relay(自动投递+kickoff) / relay_spawn(subagent 树+任务板) / `
    + `workflow_state(status/load/save/use/approve;旧名已删) / api_contract(api-architect)`
    + ` | 通道=${teamMode ? 'subagent-direct(同树直投;失败回落调度者代投)' : 'unavailable(subagents 服务缺失)'}(采样于 apply 时刻)`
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
    + versionWarnLines(versionState(), { build: false }).map((l) => ` | ${l}`).join('')
    + (sweep.done.length > 0 ? ` | 🧹 启动清扫回收 ${sweep.done.length} 个已删目录的死槽` : '')
    + (sweptEmpty.length > 0 ? ` | 🧹 空槽 TTL 回收 ${sweptEmpty.length} 个(空置 ≥${Math.round(SWEEP_EMPTY_TTL_MS / 86400000)} 天)` : '')
    + (sweptTmp.length > 0 ? ` | 🧹 清理崩溃残留临时文件 ${sweptTmp.length} 个` : '')
    + (sweptSuppressed.length > 0 ? ` | 🧹 关闭抑制记录回收 ${sweptSuppressed.length} 个(目录已删 ≥${Math.round(DEAD_SLOT_TTL_MS / 86400000)} 天)` : '')
    + (storeProbe.blocked ? ` | 🔒 状态读不出来,本进程**不落盘**(保护原文件:${store.health.readError})` : '')
    + (previousBoot !== '' && previousBoot !== BOOT_ID ? ` | 进程切换:${previousBoot} → ${BOOT_ID}(lifetime 为累计值)` : '')
    + ` | 预设探测=${presetCache.state.at > 0 ? '已缓存' : '延后(启动 2.5s 预热)'}`
    + (contractWarnings.length > 0 ? ` | ⚠️ 宿主契约告警:${contractWarnings.join('; ')}` : '')
    + (configWarnings.length > 0 ? ` | ⚠️ 配置告警 ${configWarnings.length} 条(${configWarnings.map((w) => w.key).join('/')};见 status)` : ''),
  )
}

export default { name, inject, apply }
