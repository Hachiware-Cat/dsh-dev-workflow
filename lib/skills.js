/**
 * dsh-dev-workflow — **随包技能注册层**(24 份)。
 *
 * 一个 provider 交出**两批**技能:`api-architect` + 21 份角色联动技能 + 2 份全员引导技能。
 * 为什么是一个 provider 而不是 24 个:`skills.registerProvider` 的**提供者名在同一层必须唯一**
 * (重名直接抛),24 个提供者就是 24 个名字;而 `get(candidate)` 本来就收 candidate,
 * 按 `candidate.locator.name` 分流即可。更重要的是一条不变量:
 * **两批技能必须在同一个 `list` 里一起出现、一起消失**,不出现"半开态"。
 *
 * 与 DSH 的 `SkillProvider` 契约对齐(2026-09 修订):
 *   · `list()` 只在**全部读得出**时才返回裸数组;有读不出来的份数返回
 *     `{ candidates, complete: false }` —— 不权威的观察不该被注册表缓存;
 *   · `get()` 与 `list()` 共用同一套可见性判据,不可见的技能一律返回 undefined;
 *   · frontmatter 用真 YAML 解析,`name` 上报前先按注册表同一条正则校验
 *     (注册表对非法名是 fail-fast,会把整层目录一起带走);
 *   · 丢技能的每一条原因都 `logger.warn` 点名,不再静默。
 *
 * 可见性两层(手册 §4.5):
 *   · **跟着激活门走** —— 未激活的项目里 24 份一份都不出现;
 *   · **按当前档案的角色集收窄** —— `lean3`(pm/be/qa)里没有 @arch,
 *     `architecture-diagram` 等 arch 专属技能就不进目录;切档案后**当场生效**。
 *   · **例外**:两份引导技能 `project-archive` / `api-docs` **只看激活门,不收窄** ——
 *     它们产出的基线文档是**所有角色**开工的第一读物。
 *
 * 三条模式开关(`cfg.*`,手册 §八):`"active"(缺省) | "always" | "off"`。
 * `roleSkills` 只管角色技能,`bootstrapSkills` 是**另一档**、只管两份引导技能,
 * `enableApi` 同时管 `api_contract` 工具与 api-architect 技能。
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  NAME,
  SKILLS_ROOT,
  API_SKILL_NAME,
  ROLE_SKILLS,
  BOOTSTRAP_SKILLS,
  ROLE_SKILL_RANK,
} from './constants.js'
import { parseSkillFrontmatter, isSkillName } from './utils.js'

/** 三档模式归一化。认不出的值按缺省走,但**如实点名**(与 requirementMode 同一口径)。 */
export function resolveMode(value, fallback) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  const def = fallback || 'active'
  if (raw === '') return { mode: def, raw, known: true }
  if (raw === 'always' || raw === 'on' || raw === 'true' || raw === '1') return { mode: 'always', raw, known: true }
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === 'disabled' || raw === 'none') return { mode: 'off', raw, known: true }
  if (raw === 'active' || raw === 'auto') return { mode: 'active', raw, known: true }
  return { mode: def, raw, known: false }
}

/** 按 mtime 缓存读文件:改 `SKILL.md` **立刻生效**,不用重启(手册 §4.5 规矩③)。 */
function readCached(file) {
  let stamp = ''
  try {
    const st = fs.statSync(file)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch { return null }
  const hit = readCached.cache.get(file)
  if (hit && hit.stamp === stamp) return hit.value
  let value = null
  try { value = fs.readFileSync(file, 'utf8') } catch { value = null }
  readCached.cache.set(file, { stamp, value })
  return value
}
readCached.cache = new Map()

/** 前端 matter 里读一个布尔:认 true/1/on/yes,认 false/0/off/no,其余忽略。 */
function frontmatterFlag(attrs, key) {
  if (!Object.prototype.hasOwnProperty.call(attrs, key)) return undefined
  const v = attrs[key]
  if (typeof v === 'boolean') return v
  const raw = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
  if (raw === '') return undefined
  if (raw === 'true' || raw === '1' || raw === 'on' || raw === 'yes') return true
  if (raw === 'false' || raw === '0' || raw === 'off' || raw === 'no') return false
  return undefined
}

/**
 * 本 provider 真正消费的 frontmatter 键(name/description 是 DSH 注册表契约,
 * 两个 invocation 键投影成 `invocation` 策略)。其余键**不转发** —— 但必须告警,
 * 否则作者加了键却静默无效(E17 / findings-08 B6)。
 */
const FORWARDED_FRONTMATTER_KEYS = ['name', 'description', 'disable-model-invocation', 'user-invocable']

/**
 * 宿主 filesystem provider 支持、但**本 provider 不转发**的键(写进 frontmatter 不会报错,
 * 也不会生效)。`whenToUse` 是刻意不转发的(见 `readSkill` 注释:DSH 技能目录只渲染
 * name + description);`metadata` 同理不转发,留给宿主 provider 的路径使用。
 */
const NOT_FORWARDED_FRONTMATTER = {
  whenToUse: 'whenToUse 不转发(DSH 技能目录只渲染 name/description;把"何时加载"写进 description)',
  'when-to-use': 'when-to-use 不转发(改用 description;DSH 不渲染独立触发字段)',
  metadata: 'metadata 不转发(本 provider 不投影该字段)',
}

/**
 * 收集一份 frontmatter 里**不生效**的键(只用于告警,不改变加载行为)。
 * @param {object} attrs - 解析出的 frontmatter 对象。
 * @returns {string[]} 人读告警(每个键一条;不含 invocation 键的合法性,那走 unsupported)。
 */
function frontmatterKeyWarnings(attrs) {
  const warnings = []
  for (const key of Object.keys(attrs || {})) {
    if (FORWARDED_FRONTMATTER_KEYS.indexOf(key) !== -1) continue
    if (Object.prototype.hasOwnProperty.call(NOT_FORWARDED_FRONTMATTER, key)) {
      warnings.push(NOT_FORWARDED_FRONTMATTER[key])
      continue
    }
    warnings.push(`未知 frontmatter 键 "${key}" 不生效(只认 name/description/disable-model-invocation/user-invocable)`)
  }
  return warnings
}

/**
 * 把 frontmatter 的两个 invocation 键投影成 DSH 的规范化策略。
 *
 * 与 `dsh-skill-filesystem` **同源**:键名是精确的 kebab-case
 * `disable-model-invocation` 与 `user-invocable`,缺省都为 true。
 * 本 provider 是**逐份读取**的,所以这两个键按份生效(旧实现恒定报 true/true,
 * 等于把"给某份技能关掉模型调用"静默吞掉)。
 *
 * 只有**存在但无法解析成布尔**的值才回报 `unsupported`(那是真的没生效),
 * 合法布尔一律投影进 invocation,不再产生噪音告警。
 */
function invocationFor(parsed) {
  const hasDisable = Object.prototype.hasOwnProperty.call(parsed.attrs, 'disable-model-invocation')
  const hasUser = Object.prototype.hasOwnProperty.call(parsed.attrs, 'user-invocable')
  const disable = frontmatterFlag(parsed.attrs, 'disable-model-invocation')
  const user = frontmatterFlag(parsed.attrs, 'user-invocable')
  const bad = []
  if (hasDisable && disable === undefined) bad.push(`disable-model-invocation: ${JSON.stringify(parsed.attrs['disable-model-invocation'])}`)
  if (hasUser && user === undefined) bad.push(`user-invocable: ${JSON.stringify(parsed.attrs['user-invocable'])}`)
  const unsupported = bad.length > 0 ? `${bad.join(' + ')} 不是布尔值(按缺省 true 处理)` : ''
  // 只回两个键:这个对象是**发布给消费端的策略值本身**,内部备注不混进去。
  return { invocation: { modelInvocable: disable !== true, userInvocable: user !== false }, unsupported }
}

/**
 * 读一份随包技能:`SKILL.md` 的 frontmatter 是 name/description 的**唯一事实来源**。
 *
 * frontmatter **不写 `whenToUse`**:DSH 的技能目录只渲染 name + description,
 * `whenToUse` 既不进目录也不进加载后的包装层,对模型等于不存在(见
 * `packages/skill/tool-skill/README.md` 的 Known Limitations)。"什么时候该加载"
 * 必须写进 `description` 本体 —— 这里曾读并转发该键,现已按手册口径取消。
 */
export function readSkill(dir) {
  const file = path.join(dir, 'SKILL.md')
  const text = readCached(file)
  if (text === null) return { skill: null, missing: 'SKILL.md 读不出来' }
  const parsed = parseSkillFrontmatter(text)
  const name = String(parsed.attrs.name || path.basename(dir))
  const description = String(parsed.attrs.description || '').trim()
  // 没写 description 的技能在目录里等于一条没有说明的条目 —— 宁可不进目录(手册口径)。
  if (description === '') return { skill: null, missing: 'frontmatter 没写 description' }
  // 🔴 必须在上报**之前**校验:注册表对非法名是 fail-fast(直接抛),而那个抛
  //    发生在候选循环里,会把**整层**技能目录一起带走 —— 一份坏文件不该有这种权力。
  if (!isSkillName(name)) return { skill: null, missing: `frontmatter 的 name "${name}" 不是 kebab-case` }
  const { invocation, unsupported } = invocationFor(parsed)
  return {
    skill: {
      name,
      description,
      invocation,
      body: String(parsed.body || ''),
      dir,
      file,
    },
    missing: '',
    unsupported,
    // E17:不转发/未知键只告警一次(由 createSkills 的 adopt 落日志),加载行为不变
    warnings: frontmatterKeyWarnings(parsed.attrs),
  }
}

/**
 * 建技能注册层。
 *
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {object} deps.cfg - 组合级配置(`roleSkills` / `bootstrapSkills` / `enableApi`)。
 * @param {string} [deps.skillsRoot] - 技能根覆盖(默认随包 `skills/`;测试注入临时目录,只读工作区也能验证落盘类行为)。
 * @param {(root:string) => boolean} deps.isActiveRoot - 激活门判定(调用方注入,避免本层依赖 store)。
 * @param {(cwd:string) => {root:string, via:string, project:string}} deps.skillRootForCwd
 *   —— 按 cwd 现算"这个 cwd 该看哪个项目";反查不到返回 `{root:'', via:'none'}`。
 * @param {(root:string) => object} deps.profileForRoot - 该根当前生效的档案(用于角色集收窄)。
 */
export function createSkills(deps) {
  const ctx = deps.ctx
  const cfg = deps.cfg || {}
  /**
   * 技能根:默认随包 `skills/`,可用 `deps.skillsRoot` 覆盖。
   *
   * 留这个口子是为了让测试可注入临时目录:此前 `roleSkillDir` 直接拼 `SKILLS_ROOT`,
   * 夹具只能写进包内目录 —— 在只读工作区(沙箱)下 EPERM,只能 skip 掉「同因只告警
   * 一次」与「mtime 变化触发 invalidate」两条断言。生产调用从不传它,行为不变。
   */
  const skillsRoot = deps.skillsRoot ? String(deps.skillsRoot) : SKILLS_ROOT
  const isActiveRoot = deps.isActiveRoot
  const skillRootForCwd = deps.skillRootForCwd
  const profileForRoot = deps.profileForRoot
  /** `roleSkills:"always"` 且 cwd 反查不到项目根时的兜底档案(A-07:与状态面一致)。 */
  const defaultProfile = typeof deps.defaultProfile === 'function' ? deps.defaultProfile : () => null

  const API_MODE = resolveMode(cfg.enableApi === false ? 'off' : 'active', 'active')
  const ROLE_MODE = resolveMode(cfg.roleSkills, 'active')
  const BOOTSTRAP_MODE = resolveMode(cfg.bootstrapSkills, 'active')

  let control = null
  /** 上一次给每个 cwd 报出去的候选签名 —— 用来发现"可见性翻转"并主动让目录缓存失效。 */
  const lastSignature = new Map()

  // ── 读技能 ────────────────────────────────────────────────────────────────

  const readWarnings = new Map()

  /** 同一原因只报一次,免得每次 list 都刷屏(丢技能与 frontmatter 告警共用)。 */
  function warnOnce(key, message) {
    if (readWarnings.has(key)) return
    readWarnings.set(key, true)
    ctx.logger?.warn?.(message)
  }

  /** 丢技能必须留痕(D6)。 */
  function warnReadMiss(name, why) {
    warnOnce(`${name}:${why}`, `[${NAME}] 随包技能 ${name} 未进技能目录:${why}`)
  }

  /** 收下一份读出来的技能:点名不受支持的 frontmatter 键,并把名字补齐。 */
  function adopt(r, name) {
    if (r.unsupported) {
      warnReadMiss(name, `frontmatter 里的 ${r.unsupported} 本插件不支持(内置技能库恒为真);已按 true/true 处理`)
    }
    // E17:不转发/未知键不改变加载行为,但必须让人看见(否则作者加了键以为生效)
    for (const warning of Array.isArray(r.warnings) ? r.warnings : []) {
      warnOnce(
        `${name}:fm:${warning}`,
        `[${NAME}] 随包技能 ${name} 的 frontmatter:${warning} —— 已忽略该键,加载行为不变`,
      )
    }
    return Object.assign(r.skill, { name: r.skill.name || name })
  }

  /** 工具技能目录(api-architect):跟随 `skillsRoot`,注入根时一起换。 */
  function apiSkillDir() {
    return path.join(skillsRoot, API_SKILL_NAME)
  }

  function readApiSkill() {
    const r = readSkill(apiSkillDir())
    if (!r || !r.skill) { warnReadMiss(API_SKILL_NAME, r ? r.missing : '读不出来'); return null }
    return adopt(r, API_SKILL_NAME)
  }

  function roleSkillDir(key) {
    return path.join(skillsRoot, String(key))
  }

  function readRoleSkill(key) {
    const name = String(key === undefined || key === null ? '' : key)
    const r = readSkill(roleSkillDir(name))
    if (!r || !r.skill) { warnReadMiss(name, r ? r.missing : '读不出来'); return null }
    return adopt(r, name)
  }

  /** 当前档案的角色集 → 该出现的角色技能名(顺序即 `ROLE_SKILLS` 的声明顺序)。 */
  function roleSkillNames(profile) {
    const ids = {}
    for (const r of (profile && profile.roles) || []) ids[String(r.id)] = true
    const out = []
    for (const entry of ROLE_SKILLS) {
      if (entry.roles.some((rid) => ids[rid] === true)) out.push(entry.name)
    }
    return out
  }

  // ── 可见性 ────────────────────────────────────────────────────────────────

  /**
   * 算出"这个 cwd 能看到哪些技能"以及**来路**。
   * 状态面与 provider 必须**逐字同源**(手册 §4.5 规矩④:行里报的份数 == 目录里真有的份数),
   * 所以两边都走这一个函数。
   */
  function visibilityForCwd(cwd) {
    const where = skillRootForCwd(String(cwd || ''))
    // A-08:多个活跃项目共用同一 cwd 时,技能归属无法判定 → 按"读不到"处理(宁缺不串),
    // 并把 ambiguous 真正带进状态面/隐藏原因,而不是静默取最新一条。
    const ambiguous = !!(where && where.ambiguous === true)
    const root = !ambiguous && where && where.root ? where.root : ''
    const via = ambiguous ? 'ambiguous' : (where && where.via ? where.via : 'none')
    const active = root !== '' && isActiveRoot(root)
    // A-07:`roleSkills:"always"` 时,即使 cwd 反查不到项目根,也要按**默认档案**列角色技能;
    // 否则配置说"总是可见"、目录却空,状态面还报"隐藏"。
    let profile = root !== '' ? profileForRoot(root) : null
    if (profile === null && ROLE_MODE.mode === 'always') {
      try { profile = defaultProfile() } catch { profile = null }
    }
    const apiVisible = cfg.enableApi !== false && modeAllows(API_MODE.mode, active)
    const bootstrapVisible = modeAllows(BOOTSTRAP_MODE.mode, active)
    const rolesVisible = modeAllows(ROLE_MODE.mode, active)
    return { root, via, active, profile, apiVisible, bootstrapVisible, rolesVisible, ambiguous }
  }

  /** `always` 恒真、`off` 恒假、`active` 看激活门。 */
  function modeAllows(mode, active) {
    if (mode === 'off') return false
    if (mode === 'always') return true
    return active === true
  }

  /** 该 cwd 下应当出现的技能名(去重、稳定顺序:api → 引导技能 → 角色技能)。 */
  function expectedNamesForCwd(cwd) {
    const v = visibilityForCwd(cwd)
    const names = []
    if (v.apiVisible) names.push(API_SKILL_NAME)
    if (v.bootstrapVisible) for (const n of BOOTSTRAP_SKILLS) names.push(n)
    if (v.rolesVisible) for (const n of roleSkillNames(v.profile)) names.push(n)
    return { names, view: v }
  }

  function visibleNamesForCwd(cwd) {
    const { names, view } = expectedNamesForCwd(cwd)
    return { names, view }
  }

  /**
   * `get()` 的判据:**这个名字在当前 cwd 下会不会被 list 出来**。
   * 目录与加载器必须同一套口径 —— 否则"看不见的技能照样能加载",
   * 而未激活/换档案/开关关掉之后,旧引用会继续命中。
   */
  function skillContextFor(name, cwd) {
    const wanted = String(name === undefined || name === null ? '' : name)
    const v = visibilityForCwd(cwd)
    const { names } = expectedNamesForCwd(cwd)
    if (names.indexOf(wanted) === -1) {
      return { readable: false, view: v, why: hiddenReason(v) }
    }
    if (wanted === API_SKILL_NAME) {
      if (cfg.enableApi === false) return { readable: false, view: v, why: 'hidden(enableApi=false)' }
      if (!modeAllows(API_MODE.mode, v.active)) return { readable: false, view: v, why: `hidden(enableApi=${API_MODE.mode})` }
    } else if (BOOTSTRAP_SKILLS.indexOf(wanted) !== -1) {
      if (!modeAllows(BOOTSTRAP_MODE.mode, v.active)) return { readable: false, view: v, why: `hidden(bootstrapSkills=${BOOTSTRAP_MODE.mode})` }
    } else if (!modeAllows(ROLE_MODE.mode, v.active)) {
      return { readable: false, view: v, why: `hidden(roleSkills=${ROLE_MODE.mode})` }
    }
    return { readable: true, view: v, why: '' }
  }

  // ── 候选构造 ──────────────────────────────────────────────────────────────

  function candidateOf(skill, rank) {
    const c = {
      name: skill.name,
      description: skill.description,
      // 归因标签:本 provider 是随包(bundled)技能库,不是宿主 runtime 注入;
      // rc.3 里 `runtime` 是运行时注册技能的保留来源语义,误用会干扰 UI 归类与排障。
      source: 'bundled',
      provider: NAME,
      invocation: skill.invocation || { modelInvocable: true, userInvocable: true },
      resourceBase: { kind: 'directory', path: skill.dir },
      path: skill.file,
      rank,
      locator: { kind: `${NAME}-skill`, name: skill.name, file: skill.file },
    }
    // 不转发 whenToUse:DSH 的目录与加载包装层都不渲染它,转发等于把一条
    // 谁也不读的字段塞进候选 —— 路由只认 description。
    return c
  }

  function definitionOf(skill, name) {
    const c = candidateOf(name ? Object.assign({}, skill, { name }) : skill, ROLE_SKILL_RANK)
    c.content = skill.body
    return c
  }

  /** 一次算出候选 + "有几份读不出来"(状态行要如实报,不编条目)。 */
  function candidatesForCwd(cwd) {
    const { names, view } = expectedNamesForCwd(cwd)
    const out = []
    let misses = 0
    for (const name of names) {
      const skill = name === API_SKILL_NAME ? readApiSkill() : readRoleSkill(name)
      if (!skill) { misses += 1; continue }
      out.push(candidateOf(skill, name === API_SKILL_NAME ? 60 : ROLE_SKILL_RANK))
    }
    return { candidates: out, misses, expected: names.length, view }
  }

  /**
   * 全部随包 SKILL.md 的 mtime+size 指纹。
   *
   * 注册表对 `(cwd, scope, revision)` 做发现缓存;只改 description / 改 name 时
   * 候选**名字集不变**,没有这个指纹就永远不会触发 invalidate —— 文档里
   * 「改 description 立刻生效」会变成空话。指纹按文件系统事实算,不读正文。
   */
  function skillsStamp() {
    const dirs = [apiSkillDir()]
    for (const name of BOOTSTRAP_SKILLS) dirs.push(path.join(skillsRoot, name))
    for (const entry of ROLE_SKILLS) dirs.push(path.join(skillsRoot, entry.name))
    const parts = []
    for (const dir of dirs) {
      try {
        const st = fs.statSync(path.join(dir, 'SKILL.md'))
        parts.push(`${st.mtimeMs}:${st.size}`)
      } catch {
        parts.push('-')
      }
    }
    return parts.join('|')
  }

  /**
   * 文件变化 → 主动让注册表缓存失效。
   *
   * provider.list 只有在**缓存未命中**时才会被注册表调用;没有 watcher 的话
   * mtime 指纹只能在下一轮发现时才发现变化。这里用低频轮询把「下一轮」提前到
   * 约 2 秒,兜住 description / 改名 / 正文变化(正文变化本来就走 readCached)。
   */
  function watchSkillFiles() {
    let last = skillsStamp()
    const timer = setInterval(() => {
      const stamp = skillsStamp()
      if (stamp === last) return
      last = stamp
      lastSignature.clear()
      invalidate()
    }, 2000)
    if (timer && typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }

  /**
   * 让注册表的技能发现缓存失效(可见性翻转 / SKILL.md 内容或名字变化时用)。
   *
   * 这是**加在 createSkills 返回值上的公开入口**:状态面或外部调用方改了
   * `.active` / 档案后可以直接触发一次,不必等下一轮 list 的签名比对。
   * 注册表不在位(register 未成功)时安静返回 false —— 缓存失效是尽力而为,
   * 不能因为拿不到 control 就抛异常打断调用方。
   *
   * @returns {boolean} 真的调用到 `control.invalidate()` 返回 true。
   */
  function invalidate() {
    if (!control || typeof control.invalidate !== 'function') return false
    try {
      control.invalidate()
      return true
    } catch {
      return false
    }
  }

  // ── 注册 ──────────────────────────────────────────────────────────────────

  function register() {
    const skills = ctx.get('skills')
    if (!skills || typeof skills.registerProvider !== 'function') {
      ctx.logger?.warn?.(`[${NAME}] skills 服务不可用,随包技能未注册(api_contract 工具仍可用)`)
      return false
    }
    const dispose = skills.registerProvider((ctl) => {
      control = ctl
      return {
        // 提供者名带插件前缀,避免与 DSH 自带的 filesystem 提供者撞名
        name: NAME,
        async list(options) {
          const cwd = options && options.cwd ? String(options.cwd) : ''
          const { candidates, misses } = candidatesForCwd(cwd)
          // 名字集 + 文件指纹:visibility 翻转(名字集变化)与 description/改名
          // (名字集不变、mtime 变)都要能触发注册表缓存失效。
          const signature = `${candidates.map((c) => c.name).join(',')}|${skillsStamp()}`
          const last = lastSignature.get(cwd)
          if (last !== undefined && last !== signature) {
            // 可见性翻转(`.active` 被建/被删、档案换掉)→ 主动让目录缓存失效,下一次 list 就跟着变
            invalidate()
          }
          lastSignature.set(cwd, signature)
          // `complete` 的语义是"本次发现是否权威、可否被缓存"(DSH 手册)。
          // 有读不出来的份数还报 true,等于让注册表**缓存一份残缺目录**,
          // 消费端也就不会保留 last-good。宁可让这一次不被缓存。
          if (misses > 0) return { candidates, complete: false }
          return candidates
        },
        /**
         * 按 `candidate.locator.name` 分流。拿不到 locator 时退回 `candidate.name` 再找一次 ——
         * 宁可多花一次查找,也不要静默返回 undefined 让 `skill` 工具说"技能不可用"。
         */
        async get(candidate, options) {
          const loc = (candidate && candidate.locator) || {}
          const wanted = String(loc.name || (candidate && candidate.name) || '')
          if (wanted === '') return undefined
          // 🔴 与 list() 同一套可见性判据:迁移/未激活/换档案/开关关掉之后,
          //    旧引用不允许继续命中 —— 否则目录说"没有",加载器说"有"。
          const cwd = options && options.cwd ? String(options.cwd) : ''
          const vis = skillContextFor(wanted, cwd)
          if (!vis.readable) {
            ctx.logger?.debug?.(`[${NAME}] 随包技能 ${wanted} 未加载:${vis.why}`)
            return undefined
          }
          // 定义的名字**直接取候选身上的**:注册表会回比 definition.name 与候选名,
          // 不一致就把这次选择判为失效并让目录重新发现 —— 于是"目录按目录名、
          // 加载按 frontmatter 名"这种不一致会让技能反复不可用。
          const name = String((candidate && candidate.name) || wanted)
          const skill = name === API_SKILL_NAME ? readApiSkill() : readRoleSkill(name)
          if (!skill) return undefined
          return definitionOf(skill, name)
        },
      }
    })
    ctx.effect(() => dispose)
    // 文件指纹变化 → 主动 invalidate(见 watchSkillFiles 注释)
    ctx.effect(() => watchSkillFiles())
    return true
  }

  // ── 状态面 ────────────────────────────────────────────────────────────────

  /** 不可见的成因(排障表要能一眼看出是"没激活"还是"被开关关了")。 */
  function hiddenReason(view) {
    if (view.via === 'ambiguous') {
      return '隐藏(该 cwd 同时对应多个活跃项目,无法判定技能归属 —— 宁缺不串;cd 到具体项目根,或用 root= 明确项目)'
    }
    if (view.root === '') {
      return view.via === 'none'
        ? '隐藏(本 cwd 未激活,且此 cwd 上没有活跃项目的角色子会话;cd 到项目根或用 root= 明确项目)'
        : '隐藏(本 cwd 未激活;从项目根启动,或用 root= 明确项目)'
    }
    if (!view.active) return `隐藏(本 root 未激活:${view.root})`
    return '隐藏(开关已关)'
  }

  /**
   * 「角色技能」一行的渲染(手册 §4.5 规矩④)。
   * **份数 == 目录里真有的份数**:misses(读不出来/无 description)单独报出来。
   */
  function roleSkillsView(cwd) {
    const { candidates, misses, expected, view } = candidatesForCwd(cwd)
    if (!modeAllows(ROLE_MODE.mode, view.active) && ROLE_MODE.mode !== 'active') {
      return { count: 0, text: `角色技能:未注册(${ROLE_MODE.mode}${ROLE_MODE.known ? '' : `,配置值 "${ROLE_MODE.raw}" 未识别`})`, misses: 0 }
    }
    if (!view.active && ROLE_MODE.mode !== 'always') {
      const sameAddr = view.via === 'other-project'
      return {
        count: 0,
        text: `角色技能:${sameAddr
          ? `隐藏(本 root 未激活;此 cwd 与活跃项目 ${view.root} 的角色子会话同址)`
          : hiddenReason(view)}`,
        misses: 0,
      }
    }
    const roleCount = candidates.filter((c) => c.name !== API_SKILL_NAME && BOOTSTRAP_SKILLS.indexOf(c.name) === -1).length
    const bootstrapCount = candidates.filter((c) => BOOTSTRAP_SKILLS.indexOf(c.name) !== -1).length
    const apiCount = candidates.filter((c) => c.name === API_SKILL_NAME).length
    // 分子/分母**同一口径**:都 = 本次真进目录的份数(含 api 1 份、引导 2 份),
    // api 另有一行 `skill api-architect=` 单独报。旧实现分子排 api、分母含 api,
    // 旧实现分子排 api、分母含 api,标准档会因此少报 1 份。
    const total = roleCount + bootstrapCount + apiCount
    const why = ROLE_MODE.mode === 'always' ? 'always' : (view.via === 'own' ? '本 root 已激活' : `随活跃项目 ${view.root}`)
    return {
      count: total,
      // 份数如实报:期望几份、真进目录几份、差的都是谁(读不出名字单独列)。
      text: `角色技能:${total}/${expected} 个已注册(${why};引导技能 ${bootstrapCount} 份不按角色收窄)`
        + (misses > 0 ? ` ⚠️ 有 ${misses} 份 SKILL.md 读不出、没写 description 或名字不是 kebab-case,已跳过` : ''),
      misses,
      // 被当前档案角色集排除在外的**角色技能**份数(api/引导技能不算),下限 0。
      hidden: Math.max(0, ROLE_SKILLS.length - roleCount),
    }
  }

  /**
   * 「skill api-architect=」一行的渲染。
   *
   * @param {boolean|undefined} active - 该 root 是否已激活;undefined 保持旧调用方
   *   的兼容语义(只报注册位)。未激活时技能目录里**看不到**它,状态行必须
   *   如实写成「已注册但隐藏(项目未激活)」,不能报「已注册」让人以为加载器坏了。
   */
  function apiSkillView(active) {
    if (cfg.enableApi === false) return { registered: false, visible: false, text: `skill ${API_SKILL_NAME}=未注册(enableApi=false)` }
    if (API_MODE.mode === 'off') return { registered: false, visible: false, text: `skill ${API_SKILL_NAME}=未注册(enableApi=false)` }
    if (active === false && API_MODE.mode === 'active') {
      return { registered: true, visible: false, text: `skill ${API_SKILL_NAME}=已注册但隐藏(项目未激活)` }
    }
    return { registered: true, visible: true, text: `skill ${API_SKILL_NAME}=已注册(${API_MODE.mode})` }
  }

  return {
    register,
    invalidate,
    candidatesForCwd,
    visibleNamesForCwd,
    expectedNamesForCwd,
    visibilityForCwd,
    skillContextFor,
    roleSkillsView,
    apiSkillView,
    readApiSkill,
    readRoleSkill,
    roleSkillNames,
    modes: { api: API_MODE, role: ROLE_MODE, bootstrap: BOOTSTRAP_MODE },
    skillCount: ROLE_SKILLS.length + BOOTSTRAP_SKILLS.length + 1,
  }
}
