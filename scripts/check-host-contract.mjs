#!/usr/bin/env node
/**
 * dsh-dev-workflow — 宿主契约检查(只读,无 git、无网络、无第三方依赖)。
 *
 * 用途(task-9 / findings-04):插件 `cordis.patch.yml` 的预设行列表是**宿主 standard 预设的
 * 快照**,DSH 升级会改 standard 预设。本脚本从**运行中的桌面端 app.asar** 里读 rc.x 的
 * `@deepseek-ai/dsh-web-app/presets/standard.patch.yml`,与插件快照逐行对比,并检查
 * 快照里引用的包在 asar 里是否存在:
 *
 *   node scripts/check-host-contract.mjs                 # 默认优先用**当前运行中的宿主**的 app.asar
 *   node scripts/check-host-contract.mjs --app <asar>    # 指定 app.asar
 *   node scripts/check-host-contract.mjs --require       # 找不到 app.asar 时视为失败(exit 2)
 *
 * 默认候选顺序:DSH_APP_ASAR → 由 DSH_INSTALL_DIR 推出的运行中宿主 → 安装目录的
 * app.asar(%LOCALAPPDATA%/Programs/DeepSeek Harness)→ F:/AI/dsh/dsh-desktop 的开发构建。
 * ⚠️ 顺序有讲究:开发构建可能比安装版旧,拿它对比会给出假 OK(曾因此漏掉 0.2.2-rc.5 的
 * `list-agents` 子路径删除,那时 snapshot 对旧构建仍然"一致")。
 *
 * 允许的差异(设计上就应该不同):
 *   · persona 行的 `config.suffix`(本预设自己的后缀);
 *   · 末行 `dsh-dev-workflow`(插件自己);
 *   · 行顺序(不比较)。
 *
 * 0.0.4 起额外做**服务 API 形状**检查(行级对齐不够的教训):
 *   · `dsh-subagent` 的 `SubagentStartRequest` 是否仍把 `parent`/`prompt` 放顶层;
 *   · `dsh-agent-team` 是否仍是任务板(不是旧 mailbox 的 spawnTeammate/tryMembership)。
 *   0.2.2-rc.5 上这两项都通过;任何一项漂移都意味着 relay_spawn/任务板会坏,
 *   即使预设行逐行一致、预设卡片也不报“加载失败”。
 *
 * 退出码:0 = 匹配 / 1 = 不匹配 / 2 = 无法检查(--require 且找不到宿主)。
 * 只读:本脚本不写入任何文件、不调用 git、不访问网络。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')
const PLUGIN_PATCH = path.join(PLUGIN_ROOT, 'cordis.patch.yml')
const PLUGIN_PKG = path.join(PLUGIN_ROOT, 'package.json')

/** 当前进程所在宿主的 app.asar:DSH_INSTALL_DIR 形如 `<app>/resources/app.asar/dsh/node_modules/<pkg>`。 */
function runningHostAsar() {
  const dir = String(process.env.DSH_INSTALL_DIR || '').replace(/\\/g, '/')
  const index = dir.indexOf('/resources/app.asar')
  return index < 0 ? '' : `${dir.slice(0, index)}/resources/app.asar`
}

/** 与 scripts/asar-read.mjs 的 findHostAsar 同序(运行中宿主优先,开发构建最后)。 */
const DEFAULT_ASAR_CANDIDATES = [
  process.env.DSH_APP_ASAR || '',
  runningHostAsar(),
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'),
  'F:/AI/dsh/dsh-desktop/resources/app.asar',
]

const args = process.argv.slice(2)
const argValue = (name) => {
  const hit = args.find((a) => a.startsWith(`${name}=`))
  return hit ? hit.slice(name.length + 1) : ''
}
const hasFlag = (name) => args.includes(name)
const ASAR = argValue('--app') || DEFAULT_ASAR_CANDIDATES.find((p) => p && fs.existsSync(p)) || ''
const REQUIRE_HOST = hasFlag('--require')

const failures = []
const warnings = []
const notes = []
const fail = (msg) => failures.push(msg)
const warn = (msg) => warnings.push(msg)

/* ── asar 读取(最小实现:pickle 头 + 文件树) ─────────────────────────────── */

function openAsar(asarPath) {
  const fd = fs.openSync(asarPath, 'r')
  try {
    const head = Buffer.alloc(8)
    fs.readSync(fd, head, 0, 8, 0)
    // asar: [uint32=4][uint32=header pickle 总长][header pickle: uint32 payload 长][uint32 字符串长][JSON][padding]
    const headerPickleSize = head.readUInt32LE(4)
    if (!headerPickleSize || headerPickleSize > 128 * 1024 * 1024) throw new Error(`asar 头部尺寸异常: ${headerPickleSize}`)
    const headerBuf = Buffer.alloc(headerPickleSize)
    fs.readSync(fd, headerBuf, 0, headerPickleSize, 8)
    const jsonLen = headerBuf.readUInt32LE(4)
    const header = JSON.parse(headerBuf.subarray(8, 8 + jsonLen).toString('utf8'))
    const dataStart = 8 + headerPickleSize
    const files = new Map()
    const walk = (node, prefix) => {
      const children = (node && node.files) || {}
      for (const [name, info] of Object.entries(children)) {
        if (!info || typeof info !== 'object') continue
        const full = prefix === '' ? name : `${prefix}/${name}`
        if (info.files) { walk(info, full); continue }
        files.set(full, { offset: Number(info.offset), size: Number(info.size), unpacked: info.unpacked === true })
      }
    }
    walk(header, '')
    return { fd, dataStart, files, header }
  } catch (e) {
    try { fs.closeSync(fd) } catch { /* ignore */ }
    throw e
  }
}

function asarRead(asar, innerPath) {
  const key = String(innerPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (asar.files.has(key)) {
    const info = asar.files.get(key)
    if (info.unpacked) throw new Error(`文件是 unpacked 条目,本脚本不处理: ${key}`)
    const buf = Buffer.alloc(info.size)
    fs.readSync(asar.fd, buf, 0, info.size, asar.dataStart + info.offset)
    return buf.toString('utf8')
  }
  // 大小写/斜杠差异兜底
  const lower = key.toLowerCase()
  for (const k of asar.files.keys()) if (k.toLowerCase() === lower) return asarRead(asar, k)
  return undefined
}

/* ── YAML 解析:loader 的 `!!js` 是私有 tag,先替换成字符串占位再交给 yaml ── */

function parseYamlWithJsTags(text) {
  // 动态 import:yaml 是插件自己的依赖;缺失时给明确提示而不是堆栈。
  return import('yaml').then((mod) => {
    const YAML = mod.default || mod
    const safe = text.replace(/!!js\s+([^\n]+)/g, (_m, expr) => JSON.stringify(`<js:${String(expr).trim()}>`))
    return YAML.parse(safe)
  })
}

/* ── 预设行扁平化(与 analysis/_compare-presets.mjs 同口径) ───────────────── */

function pluginsOf(doc) {
  const list = Array.isArray(doc) ? doc : [doc]
  const inserts = []
  for (const entry of list) {
    if (entry && Array.isArray(entry.insert)) inserts.push(...entry.insert)
    else if (entry && entry.config) inserts.push(entry)
  }
  const preset = inserts.find((e) => e && e.config && Array.isArray(e.config.plugins))
  return preset ? preset.config.plugins : null
}

function flattenRows(rows) {
  const out = new Map()
  const walk = (list, prefix) => {
    if (!Array.isArray(list)) return
    for (const row of list) {
      if (!row || typeof row !== 'object') continue
      const key = prefix === '' ? String(row.id) : `${prefix}/${row.id}`
      out.set(key, JSON.parse(JSON.stringify(row)))
      if (Array.isArray(row.config)) walk(row.config, key)
    }
  }
  walk(rows, '')
  return out
}

const metaKeys = ['name', 'disabled', 'group', 'isolate', 'order']

function metaOf(row) {
  const out = {}
  for (const k of metaKeys) if (row[k] !== undefined) out[k] = row[k]
  return out
}

function jsonEq(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b)
}

function compareRows(stdRows, pluginRows) {
  const std = flattenRows(stdRows)
  const plugin = flattenRows(pluginRows)
  const diffs = []
  for (const [key, stdRow] of std) {
    const pluginRow = plugin.get(key)
    if (!pluginRow) { diffs.push(`缺少行 ${key}(宿主 standard 有,插件快照没有)`); continue }
    if (!jsonEq(metaOf(stdRow), metaOf(pluginRow))) {
      diffs.push(`行 ${key} 的 id/name/disabled/group/isolate 不一致: 插件=${JSON.stringify(metaOf(pluginRow))} 宿主=${JSON.stringify(metaOf(stdRow))}`)
      continue
    }
    if (Array.isArray(stdRow.config)) continue // group:子行单独比较
    if (key === 'persona') {
      const sp = (stdRow.config && stdRow.config.prefix) || ''
      const pp = (pluginRow.config && pluginRow.config.prefix) || ''
      if (sp !== pp) diffs.push(`persona.config.prefix 不一致(前缀必须与宿主一致)`)
      const stdSuffix = (stdRow.config && stdRow.config.suffix) || ''
      const pluginSuffix = (pluginRow.config && pluginRow.config.suffix) || ''
      if (stdSuffix !== '' && stdSuffix !== pluginSuffix) {
        diffs.push('persona.config.suffix 宿主非空且与插件不同 —— 可能宿主已改用人格后缀,需要人工核对')
      }
      continue
    }
    if (!jsonEq(stdRow.config, pluginRow.config)) {
      diffs.push(`行 ${key} 的 config 不一致: 插件=${JSON.stringify(pluginRow.config)} 宿主=${JSON.stringify(stdRow.config)}`)
    }
  }
  for (const key of plugin.keys()) {
    if (std.has(key)) continue
    // 设计上允许:插件自己的末行(id 就是 dsh-dev-workflow),以及它下面不存在的子行。
    if (key === 'dsh-dev-workflow' || key.startsWith('dsh-dev-workflow/')) continue
    diffs.push(`多出宿主 standard 没有的行 ${key}`)
  }
  return diffs
}

function packageRootOf(name) {
  const n = String(name || '')
  if (n === '' || n.startsWith('cordis:')) return ''
  if (n.startsWith('@')) {
    const parts = n.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : n
  }
  return n.split('/')[0]
}

function main() {
  if (!fs.existsSync(PLUGIN_PATCH)) {
    console.error(`[FAIL] 找不到插件组合文件: ${PLUGIN_PATCH}`)
    process.exit(1)
  }
  const pluginPkg = JSON.parse(fs.readFileSync(PLUGIN_PKG, 'utf8'))
  console.log(`插件: ${pluginPkg.name}${pluginPkg.version ? `@${pluginPkg.version}` : '(未声明版本号)'}`)
  console.log(`组合: ${PLUGIN_PATCH}`)
  if (!ASAR) {
    const msg = '未找到宿主 app.asar(可用 --app=<path> 或 DSH_APP_ASAR 指定)'
    if (REQUIRE_HOST) {
      console.error(`[FAIL] ${msg}`)
      process.exit(2)
    }
    console.log(`[SKIP] ${msg} —— 只做静态提示,不判失败`)
    process.exit(0)
  }
  console.log(`宿主: ${ASAR}`)

  let asar
  try {
    asar = openAsar(ASAR)
  } catch (e) {
    console.error(`[FAIL] 读取 app.asar 失败: ${(e && e.message) || e}`)
    process.exit(2)
  }

  try {
    /* 1) 宿主版本 */
    let hostVersion = ''
    for (const rel of [
      'dsh/node_modules/@deepseek-ai/dsh-desktop-runtime/package.json',
      'dsh/node_modules/@deepseek-ai/dsh/package.json',
      'dsh/package.json',
    ]) {
      const text = asarRead(asar, rel)
      if (!text) continue
      try {
        const pkg = JSON.parse(text)
        hostVersion = String(pkg.version || '')
        notes.push(`宿主包 ${pkg.name || rel}@${hostVersion}`)
        break
      } catch { /* try next */ }
    }
    if (hostVersion === '') warn('无法从 app.asar 读出宿主版本')
    else console.log(`宿主版本: ${hostVersion}`)

    /* 2) 读宿主 standard 预设(rc.x 权威) */
    const stdKey = [...asar.files.keys()]
      .filter((k) => /presets\/standard\.patch\.yml$/i.test(k) && /dsh-web-app/i.test(k))
      .sort((a, b) => a.length - b.length)[0]
    if (!stdKey) {
      fail('app.asar 中找不到 @deepseek-ai/dsh-web-app/presets/standard.patch.yml —— 无法做预设行对比')
    }

    /* 3) 解析两边 */
    const pluginDoc = parseYamlWithJsTags(fs.readFileSync(PLUGIN_PATCH, 'utf8'))
    const tasks = [pluginDoc]
    if (stdKey) tasks.push(parseYamlWithJsTags(asarRead(asar, stdKey)))
    return Promise.all(tasks).then(([pluginYaml, stdYaml]) => {
      const pluginRows = pluginsOf(pluginYaml)
      if (!pluginRows) {
        fail('插件 cordis.patch.yml 里找不到带 config.plugins 的 preset 行')
        return finish(asar)
      }
      const stdRows = stdYaml ? pluginsOf(stdYaml) : null
      if (stdYaml && !stdRows) fail('宿主 standard.patch.yml 解析不出 config.plugins')
      if (pluginRows && stdRows) {
        console.log(`预设行: 插件 ${flattenRows(pluginRows).size} 行 / 宿主 standard ${flattenRows(stdRows).size} 行`)
        const diffs = compareRows(stdRows, pluginRows)
        if (diffs.length === 0) console.log('[OK] 预设行与宿主 standard 一致(允许 persona.suffix 与末行 dsh-dev-workflow 的差异)')
        for (const d of diffs) fail(`预设行漂移: ${d}`)
      }

      /* 4) 快照引用的包是否在 asar 里 */
      const names = new Set()
      for (const row of pluginRows || []) {
        const root = packageRootOf(row && row.name)
        if (root !== '') names.add(root)
      }
      names.delete('dsh-dev-workflow') // 由 profile link/安装提供,不在 asar
      for (const name of [...names].sort()) {
        const present = asar.files.has(`dsh/node_modules/${name}/package.json`)
        if (!present) fail(`快照引用的包在宿主 asar 里不存在: ${name}(行列表会 broken)`)
      }
      console.log(`[OK] 快照引用包检查完成(${names.size} 个;dsh-dev-workflow 由 profile 提供,跳过)`)

      /**
       * 4.5) **服务 API 形状**(行级对齐不够的教训):
       *     0.2.2 把 startActivation 从 `{request:{…}}` 改成扁平 spec,且 agentTeams
       *     从 mailbox 变成任务板。行列表全对、API 全错时,预设卡片仍会显示正常,
       *     但 relay_spawn 会在真机上炸。这里做两项静态形状检查。
       */
      const subTypes = asarRead(asar, 'dsh/node_modules/@deepseek-ai/dsh-subagent/src/types.ts')
      if (!subTypes) {
        warn('读不到 dsh-subagent/src/types.ts,无法校验 startActivation 形状')
      } else {
        const start = subTypes.slice(
          subTypes.indexOf('export interface SubagentStartRequest'),
          subTypes.indexOf('export interface ResolvedSubagentStartRequest'),
        )
        const okShape = start.includes('readonly parent: Agent') && start.includes('readonly prompt: ContentBlock[]')
        if (okShape) console.log('[OK] subagent 契约:startActivation 是扁平 spec(parent/prompt 顶层)')
        else fail('宿主 subagent 契约已变:SubagentStartRequest 不再把 parent/prompt 放顶层;relay_spawn 会 TypeError')
        const activation = subTypes.slice(
          subTypes.indexOf('export interface SubagentActivationSpec'),
          subTypes.indexOf('export interface SubagentActivation '),
        )
        if (/\breadonly request\b/.test(activation)) {
          warn('宿主 SubagentActivationSpec 仍有 request 包装?请复核 relay_spawn 的 spec 形状')
        }
      }
      const teamSrc = asarRead(asar, 'dsh/node_modules/@deepseek-ai/dsh-agent-team/src/index.ts')
      if (!teamSrc) {
        warn('读不到 dsh-agent-team/src/index.ts,无法校验 task-board 形态')
      } else if (teamSrc.includes('spawnTeammate(') || teamSrc.includes('tryMembership(')) {
        warn('宿主 agentTeams 仍是旧 mailbox 形态;本插件的任务板接入会跳过(relay 仍可走 subagent 直投)')
      } else {
        console.log('[OK] agentTeams 契约:任务板形态(createTask/updateTask/listTasks)')
      }

      /* 5) engines.dsh 门禁(若插件声明;本包已不声明,跳过) */
      const engines = pluginPkg.engines && pluginPkg.engines.dsh
      if (engines && hostVersion) {
        const min = String(engines).match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/)
        if (min) {
          const cmp = compareVersions(hostVersion, min[0])
          if (cmp < 0) fail(`宿主版本 ${hostVersion} 低于 engines.dsh 要求 ${engines}`)
          else console.log(`[OK] engines.dsh=${engines} 与宿主 ${hostVersion} 相容`)
        } else warn(`engines.dsh="${engines}" 无法解析出最低版本,跳过版本比较`)
      } else if (engines && !hostVersion) {
        warn(`engines.dsh=${engines} 存在,但宿主版本未知,跳过`)
      } else {
        console.log('[INFO] package.json 未声明 engines.dsh(不设宿主版本门禁,以预设行比对为准)')
      }

      return finish(asar)
    })
  } catch (e) {
    fail(`检查过程异常: ${(e && e.message) || e}`)
    return finish(asar)
  }
}

/** 极简 semver 比较(支持 a.b.c 与 -rc.N 后缀;不认识时返回 0=视为相等并给出 warning)。 */
function compareVersions(a, b) {
  const parse = (v) => {
    const m = String(v).trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?/)
    if (!m) return null
    return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' }
  }
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return 0
  for (let i = 0; i < 3; i += 1) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1
  if (x.pre === y.pre) return 0
  if (x.pre === '') return 1 // 正式版 > 预发布
  if (y.pre === '') return -1
  const preCmp = (p) => {
    const m = p.match(/^([a-zA-Z]+)\.?(\d+)?$/)
    return m ? { tag: m[1], n: Number(m[2] || 0) } : { tag: p, n: 0 }
  }
  const px = preCmp(x.pre)
  const py = preCmp(y.pre)
  if (px.tag !== py.tag) return px.tag < py.tag ? -1 : 1
  if (px.n !== py.n) return px.n < py.n ? -1 : 1
  return 0
}

function finish(asar) {
  if (asar && asar.fd !== undefined) {
    try { fs.closeSync(asar.fd) } catch { /* ignore */ }
  }
  for (const n of notes) console.log(`[INFO] ${n}`)
  for (const w of warnings) console.log(`[WARN] ${w}`)
  for (const f of failures) console.log(`[FAIL] ${f}`)
  if (failures.length > 0) {
    console.log(`\n结果: ${failures.length} 项失败 / ${warnings.length} 项告警`)
    process.exit(1)
  }
  console.log(`\n结果: OK(${warnings.length} 项告警)`)
  process.exit(0)
}

main()
