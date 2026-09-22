/**
 * dsh-dev-workflow — **随包技能注册层**(25 份)。
 *
 * 一个 provider 交出**两批**技能:`api-architect` + 22 份角色联动技能 + 2 份全员引导技能。
 * 为什么是一个 provider 而不是 25 个:`skills.registerProvider` 的**提供者名在同一层必须唯一**
 * (重名直接抛),25 个提供者就是 25 个名字;而 `get(candidate)` 本来就收 candidate,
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
 *   · **跟着激活门走** —— 未激活的项目里 25 份一份都不出现;
 *   · **按当前档案的角色集收窄** —— `lean3`(pm/be/qa)里没有 @arch,
 *     `excalidraw` / `architecture-diagram` 就不进目录;切档案后**当场生效**。
 *   · **例外**:两份引导技能 `project-archive` / `api-docs` **只看激活门,不收窄** ——
 *     它们产出的基线文档是**所有角色**开工的第一读物。
 *
 * 三条模式开关(`cfg.*`,手册 §八):`"active"(缺省) | "always" | "off"`。
 * `roleSkills` 只管角色技能,`bootstrapSkills` 是**另一档**、只管两份引导技能,
 * `apiSkill` 只管 api-architect —— 三者互不影响。
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  NAME,
  SKILLS_ROOT,
  API_SKILL_NAME,
  API_SKILL_DIR,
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
 * 把 frontmatter 的两个 invocation 键投影成 DSH 的规范化策略。
 *
 * 与 `dsh-skill-filesystem` **逐字同源**:键名是精确的 kebab-case
 * `disable-model-invocation` 与 `user-invocable`,缺省都为 true。旧实现恒定
 * 报 true/true 并且把这些键静默丢弃 —— 于是"给某份技能关掉模型调用"这件事
 * 在本插件里根本不存在。
 *
 * ⚠️ 本插件的定位是"内置技能库",不开放这两个键:要让某份技能不参与模型调用,
 * 需要 `disable-model-invocation: true`,而 DSH 的策略校验只认两个布尔字段
 * (`modelInvocable` / `userInvocable` 必须是 boolean,额外键不查)——本插件的
 * **批量投影**做不到"只对某一份生效"。所以这里如实点名,然后**按 true/true 走**:
 * 宁可让那一行不生效,也不假装它生效了。
 */
function invocationFor(parsed) {
  const disable = frontmatterFlag(parsed.attrs, 'disable-model-invocation')
  const user = frontmatterFlag(parsed.attrs, 'user-invocable')
  const unsupported = [
    disable === false ? 'disable-model-invocation: false' : '',
    user === true ? 'user-invocable: true' : '',
  ].filter(Boolean).join(' + ')
  // 只回两个键:这个对象是**发布给消费端的策略值本身**,内部备注不混进去。
  return { invocation: { modelInvocable: true, userInvocable: true }, unsupported }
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
  }
}

/**
 * 建技能注册层。
 *
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {object} deps.cfg - 组合级配置(`apiSkill` / `roleSkills` / `bootstrapSkills` / `enableApi`)。
 * @param {(root:string) => boolean} deps.isActiveRoot - 激活门判定(调用方注入,避免本层依赖 store)。
 * @param {(cwd:string) => {root:string, via:string, project:string}} deps.skillRootForCwd
 *   —— 按 cwd 现算"这个 cwd 该看哪个项目";反查不到返回 `{root:'', via:'none'}`。
 * @param {(root:string) => object} deps.profileForRoot - 该根当前生效的档案(用于角色集收窄)。
 */
export function createSkills(deps) {
  const ctx = deps.ctx
  const cfg = deps.cfg || {}
  const isActiveRoot = deps.isActiveRoot
  const skillRootForCwd = deps.skillRootForCwd
  const profileForRoot = deps.profileForRoot

  const API_MODE = resolveMode(cfg.apiSkill, 'active')
  const ROLE_MODE = resolveMode(cfg.roleSkills, 'active')
  const BOOTSTRAP_MODE = resolveMode(cfg.bootstrapSkills, 'active')

  let control = null
  /** 上一次给每个 cwd 报出去的候选签名 —— 用来发现"可见性翻转"并主动让目录缓存失效。 */
  const lastSignature = new Map()

  // ── 读技能 ────────────────────────────────────────────────────────────────

  const readWarnings = new Map()

  /** 丢技能必须留痕(D6):同一原因只报一次,免得每次 list 都刷屏。 */
  function warnReadMiss(name, why) {
    const key = `${name}:${why}`
    if (readWarnings.has(key)) return
    readWarnings.set(key, true)
    ctx.logger?.warn?.(`[${NAME}] 随包技能 ${name} 未进技能目录:${why}`)
  }

  /** 收下一份读出来的技能:点名不受支持的 frontmatter 键,并把名字补齐。 */
  function adopt(r, name) {
    if (r.unsupported) {
      warnReadMiss(name, `frontmatter 里的 ${r.unsupported} 本插件不支持(内置技能库恒为真);已按 true/true 处理`)
    }
    return Object.assign(r.skill, { name: r.skill.name || name })
  }

  function readApiSkill() {
    const r = readSkill(API_SKILL_DIR)
    if (!r || !r.skill) { warnReadMiss(API_SKILL_NAME, r ? r.missing : '读不出来'); return null }
    return adopt(r, API_SKILL_NAME)
  }

  function roleSkillDir(key) {
    return path.join(SKILLS_ROOT, String(key))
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
    const root = where && where.root ? where.root : ''
    const via = where && where.via ? where.via : 'none'
    const active = root !== '' && isActiveRoot(root)
    const profile = root !== '' ? profileForRoot(root) : null
    const apiVisible = cfg.enableApi !== false && modeAllows(API_MODE.mode, active)
    const bootstrapVisible = modeAllows(BOOTSTRAP_MODE.mode, active)
    const rolesVisible = modeAllows(ROLE_MODE.mode, active)
    return { root, via, active, profile, apiVisible, bootstrapVisible, rolesVisible }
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
      if (!modeAllows(API_MODE.mode, v.active)) return { readable: false, view: v, why: `hidden(apiSkill=${API_MODE.mode})` }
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
      source: 'runtime',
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
          const signature = candidates.map((c) => c.name).join(',')
          const last = lastSignature.get(cwd)
          if (last !== undefined && last !== signature && control && typeof control.invalidate === 'function') {
            // 可见性翻转(`.active` 被建/被删、档案换掉)→ 主动让目录缓存失效,下一次 list 就跟着变
            try { control.invalidate() } catch { /* ignore */ }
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
    return true
  }

  // ── 状态面 ────────────────────────────────────────────────────────────────

  /** 不可见的成因(排障表要能一眼看出是"没激活"还是"被开关关了")。 */
  function hiddenReason(view) {
    if (view.root === '') {
      return view.via === 'none'
        ? '隐藏(本 cwd 未激活,且此 cwd 上没有活跃项目的角色子会话)'
        : '隐藏(本 cwd 未激活)'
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
    if (!view.active) {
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
    const total = roleCount + bootstrapCount
    const why = ROLE_MODE.mode === 'always' ? 'always' : (view.via === 'own' ? '本 root 已激活' : `随活跃项目 ${view.root}`)
    return {
      count: total,
      // 份数如实报:期望几份、真进目录几份、差的都是谁(读不出名字单独列)。
      text: `角色技能:${total}/${expected} 个已注册(${why};引导技能 ${bootstrapCount} 份不按角色收窄)`
        + (misses > 0 ? ` ⚠️ 有 ${misses} 份 SKILL.md 读不出、没写 description 或名字不是 kebab-case,已跳过` : ''),
      misses,
      hidden: ROLE_SKILLS.length + BOOTSTRAP_SKILLS.length - expected,
    }
  }

  /** 「skill api-architect=」一行的渲染。 */
  function apiSkillView() {
    if (cfg.enableApi === false) return { registered: false, text: `skill ${API_SKILL_NAME}=未注册(enableApi=false)` }
    if (API_MODE.mode === 'off') return { registered: false, text: `skill ${API_SKILL_NAME}=未注册(apiSkill=off)` }
    return { registered: true, text: `skill ${API_SKILL_NAME}=已注册(${API_MODE.mode})` }
  }

  return {
    register,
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
