/**
 * dsh-dev-workflow — **`api_contract` 工具**:随包 `api-architect` 技能的**可执行一面**。
 *
 * 五个 action(手册 §4.4):`guide` 选范式 / `template` 取模板全文 / `lint` 校验 /
 * `checklist` 核对表 / `status` 现状。
 *
 * **全程只读**(§6.7 末条):模板取全文交会话落盘,lint 只读文件 —— 插件从不替会话写 spec。
 *
 * 两条最容易做错的判定,都在这里守着:
 *   · **判定必须跟着覆盖面走**。`ERROR 0` 只对"扫描到的那些候选"成立;直接报"✅ PASS"
 *     会把"只覆盖 M/N 个候选"读成"整个项目已过门槛"(实测形态:上写「有 3 个候选被跳过」、
 *     下写「✅ PASS | ERROR 0 / WARN 0」)。所以只要本来是通过、而又有跳过,一律降级。
 *   · **没存指纹就不许宣称"已核对"**。老的 lint 记录里没有 `digest` 字段时,
 *     `specDrift` 返回 `null`(未知)而不是 `false` —— 否则同一屏里会出现
 *     "指纹 ✓ 与磁盘一致"和"无法核对是否同一批文件"两句自相矛盾的话。
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  API_SKILL_NAME,
  API_SKILL_DIR,
  API_SPEC_DIR,
  API_TEMPLATES,
  API_SCAN_DIRS,
  API_SCAN_MAX_FILES,
  API_SCAN_MAX_DEPTH,
  API_PROBE_MAX_DEPTH,
  API_PROBE_ENTRIES,
} from './constants.js'
import {
  makeTS,
  apiGuide,
  apiChecklist,
  discoverApiSpecs,
  lintApiFiles,
  apiSkipCoverage,
  apiSkipNote,
  apiSkipCountText,
  apiSkipBreakdown,
  apiCoverageText,
  specDigest,
  sha256Hex,
} from './utils.js'

/**
 * 建 `api_contract`。
 * @param {object} deps - `{ ctx, cfg, rt }`。
 */
export function createApiTool(deps) {
  const rt = deps.rt
  const NAME = rt.name
  const ROOT_PROP = { root: { type: 'string', description: '项目根目录;不传时取 agent cwd / shell cwd' } }

  const apiSkillFilePath = () => path.join(API_SKILL_DIR, 'SKILL.md')

  /**
   * 技能当前可见吗(激活门 + `apiSkill` 开关)。
   * 不可见时**不是失败** —— `api_contract` 工具本身照常可用,只是技能正文不在目录里。
   */
  function apiSkillVisible(root) {
    return rt.skills.visibilityForCwd(root).apiVisible === true
  }

  /** 算出"这批契约文件"的当前指纹(排除 generic:非契约的 yaml/json 不算进同一批)。 */
  function specRowsOf(found) {
    return found.filter((f) => f.kind !== 'generic')
      .map((f) => ({ rel: f.rel, kind: f.kind, bytes: Buffer.byteLength(String(f.text || ''), 'utf8'), sha256: sha256Hex(f.text) }))
  }

  const tool = {
    name: 'api_contract',
    description: 'dsh-dev-workflow 的 API 契约工具(api-architect 技能的可执行一面):'
      + 'action=guide 选范式/信封/版本化;'
      + 'action=template 取 OpenAPI 3.1 / GraphQL SDL / .proto / 限流 / 安全模板全文(由主会话用 write 落到 docs/api/);'
      + 'action=lint 递归扫描项目里的契约文件做校验(ERROR / WARN 两级,ERROR>0 即 FAIL);'
      + 'action=checklist 出质检核对表;action=status 看项目里有哪些契约与上次 lint 结论。'
      + '插件无工作区写权限:模板与 spec 一律取全文交会话落盘。',
    parameters: {
      type: 'object',
      properties: Object.assign({}, {
        action: { type: 'string', enum: ['guide', 'template', 'checklist', 'lint', 'status'], description: 'guide=范式与规范(默认);template=取模板;lint=校验;checklist=核对表;status=现状' },
        kind: { type: 'string', enum: ['openapi', 'graphql', 'proto', 'ratelimit', 'security'], description: 'template 要哪份模板(默认 openapi)' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'lint/status 额外扫描的路径(文件或目录,相对项目根)。⚠️ 语义是**追加**:结果 = 默认候选目录 ∪ paths'
            + '(不是"只扫这里")。⚠️ 超过 512 KB 的文件**即便精确指到文件路径也会被跳过**,这类只能拆小或登记为未校验。',
        },
      }, ROOT_PROP, { profile: { type: 'string' } }),
      required: [],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) { return renderApi(value) },
    },
    async execute(args, exec) {
      const a = args || {}
      const action = String(a.action || 'guide')
      const root = rt.gate.resolveRoot(a, exec)
      const resolved = rt.resolveProfile(root, a.profile)
      const profile = resolved.profile
      const skill = rt.skills.readApiSkill()
      const visible = apiSkillVisible(root)
      const base = {
        root, profileId: profile.id,
        skillName: API_SKILL_NAME,
        skillVisible: visible,
        skillPath: apiSkillFilePath(),
        version: rt.version,
        versions: rt.versionState(),
      }
      if (!visible) {
        const mode = rt.skills.modes.api
        base.skillHiddenReason = mode.mode === 'off'
          ? 'apiSkill=off(配置关掉了)'
          : `项目未激活(激活门=${rt.gate.gateStateOf(root, rt.store, profile)})—— 技能跟着激活门走`
      }

      if (action === 'guide') {
        return Object.assign(base, {
          op: 'guide', status: 'ok',
          text: apiGuide(),
          note: skill
            ? `技能 ${API_SKILL_NAME} 随包发布:${skill.file}`
            : `插件包内找不到 ${apiSkillFilePath()}(安装时 skills/ 目录没一起拷?)`,
        })
      }

      if (action === 'checklist') {
        return Object.assign(base, { op: 'checklist', status: 'ok', text: apiChecklist() })
      }

      if (action === 'template') {
        const kind = String(a.kind || 'openapi')
        const entry = API_TEMPLATES[kind]
        if (!entry) {
          return Object.assign(base, {
            op: 'template', status: 'invalid_kind',
            note: `未知模板 ${kind};可用:${Object.keys(API_TEMPLATES).join(', ')}`,
          })
        }
        const asset = path.join(API_SKILL_DIR, 'references', entry[0])
        let text = ''
        try { text = fs.readFileSync(asset, 'utf8') } catch {
          return Object.assign(base, {
            op: 'template', status: 'missing_asset', assetPath: asset,
            note: `插件包内缺少参考件:${asset}(安装时 skills/ 没随包拷?)`,
          })
        }
        const rel = `${API_SPEC_DIR}/${entry[1]}`
        return Object.assign(base, {
          op: 'template', status: 'ok', kind, assetPath: asset,
          targetPath: path.join(root, rel),
          documentText: text,
          persistInstruction: `主会话:把上面的模板用 write 落到 ${rel},再按项目改写 base URL / 鉴权 / 错误结构;改完跑 api_contract action=lint。`
            + '⚠️ **模板原文不是本项目的契约** —— lint 做归属校验(与包内参考件逐行重合 ≥85% 直接判 ERROR),照抄落盘必挂。',
          note: `模板 ${kind} 已取全文(插件没有工作区写权限,落盘由会话执行)`,
        })
      }

      if (action !== 'lint' && action !== 'status') {
        return Object.assign(base, {
          op: action, status: 'invalid_action',
          note: `未知 action:${action};可用:guide, template, lint, checklist, status`,
        })
      }

      // ── lint / status 共用同一段扫描 ──────────────────────────────────────
      const found = discoverApiSpecs(root, a.paths)
      const slot = rt.store.slotOf(root, profile.id)
      const out = Object.assign(base, { op: action, scanned: found.length, scanDirs: API_SCAN_DIRS.slice() })
      if (Array.isArray(a.paths) && a.paths.length > 0) out.pathsGiven = a.paths.map(String)

      const coverage = apiSkipCoverage(found.skipped, found.length, found.skippedTotal)
      if (coverage.skipped > 0) {
        out.scanSkipped = coverage.entries
        out.scanCoverage = coverage
        out.scanSkippedNote = apiSkipNote(coverage)
      }
      // 「免除降级」那一批也要可审计 —— 否则等于把"过度拦"悄悄翻成"静默放过"
      const benign = Array.isArray(found.benignRegions) ? found.benignRegions : []
      if (benign.length > 0) {
        out.scanProbed = benign
        const shown = benign.slice(0, 3).map((b) => b.rel).join('、')
        out.scanProbedNote = `· 另有 ${benign.length} 棵子树超过 ${API_SCAN_MAX_DEPTH} 层深度,**已探过并确认其中没有契约形状的文件**`
          + `(有界探测:逐层到第 ${API_PROBE_MAX_DEPTH} 层 / 每次调用上限 ${API_PROBE_ENTRIES} 个条目;`
          + '只认 .graphql/.gql/.graphqls/.proto 扩展名,或**头部**有 `openapi:`/`swagger:`/`asyncapi:` 的 yaml/json)'
          + `—— 它们**不计入跳过、不降级 verdict**${benign.length > 3 ? `(前 3 个:${shown}…)` : `(${shown})`}`
      }
      if (Number(found.droppedByCoverage) > 0) {
        out.scanCoveredNote = `· 有 ${found.droppedByCoverage} 条 depth 跳过记录**因已被 paths 精确覆盖而消掉**`
          + '(那些子树里确实有文件进了结论)—— 这是"用 paths 精确指到文件可以补进结论"这句指引的兑现口径'
      }
      if (found.length >= API_SCAN_MAX_FILES) {
        out.scanTruncated = true
        out.scanNote = `⚠️ 候选文件已达扫描上限 ${API_SCAN_MAX_FILES} 个,**本次结果只覆盖其中一部分**`
          + `(按目录读取顺序取前 ${API_SCAN_MAX_FILES} 个)—— 指纹漂移可能只是"有契约被挤出窗口",不是文件被改。请用 paths 明确指定契约目录。`
      }

      const nowSpecs = specRowsOf(found)
      const nowDigest = specDigest(nowSpecs)

      if (action === 'status') {
        const specs = found.filter((f) => f.kind !== 'generic').map((f) => ({ rel: f.rel, kind: f.kind, size: f.size }))
        out.specs = specs
        out.status = 'ok'
        out.apiLint = slot.apiLint || null
        out.apiSkill = rt.skills.apiSkillView().text
        out.specDigest = nowDigest
        const recDigest = slot.apiLint && slot.apiLint.digest ? String(slot.apiLint.digest) : ''
        // 记录里**没存指纹**(更早写的记录)→ 返回 null(未知),不冒充"已核对"
        out.specDrift = recDigest && nowDigest ? recDigest !== nowDigest : null
        out.specDriftUnknown = !recDigest && !!slot.apiLint
        out.note = specs.length === 0
          ? (out.pathsGiven && out.pathsGiven.length > 0
            ? `你给的 paths(${out.pathsGiven.join(', ')})里没找到契约文件:先确认路径拼写、相对位置(相对项目根)与目录是否存在 —— 别把它读成"项目没写 spec"`
            : `没找到契约文件 → 用 action=template 取一份落到 ${API_SPEC_DIR}/,或把已有 spec 的目录用 paths 传进来`)
          : (!slot.apiLint
            ? `契约 ${specs.length} 份,还没跑过 lint(建议 action=lint)`
            : (out.specDrift === true
              ? `⚠️ 磁盘上的契约与上次 lint **不是同一批文件**(指纹 ${String(nowDigest).slice(0, 12)}… ≠ 记录里 ${recDigest.slice(0, 12)}…):`
                + `上次那条「${slot.apiLint.verdict} @${slot.apiLint.at}」**已经不成立**,请重跑 action=lint`
              : (out.specDrift === null
                ? `契约 ${specs.length} 份;上次 ${slot.apiLint.at} 判定 ${slot.apiLint.verdict},但**那条记录没存指纹**,无法核对是否同一批文件 —— 请重跑一次 action=lint 建立指纹`
                : `契约 ${specs.length} 份;上次 ${slot.apiLint.at} 判定 ${slot.apiLint.verdict}`
                  + `${slot.apiLint.coverage ? `(覆盖 ${apiCoverageText(slot.apiLint.coverage, true)})` : ''}(指纹 ${recDigest.slice(0, 12)}…,与磁盘一致)`)))
        rt.save()
        return out
      }

      // ── lint ──
      const res = lintApiFiles(found.map((f) => ({ rel: f.rel, text: f.text })))
      /**
       * 判定跟着覆盖面走。降级只发生在**本来是通过**的两种判定 ——
       * `fail` 更紧急、`no_specs` 已经明说"不算通过",这两者保持原判(覆盖面照样渲染出来,不掩盖)。
       */
      const degraded = coverage.skipped > 0 && (res.verdict === 'pass' || res.verdict === 'pass_with_warnings')
      const verdict = degraded ? 'pass_with_skips' : res.verdict
      if (degraded) {
        out.scanVerdictNote = coverage.exactTotal
          ? `⚠️ 判定降级:ERROR 0 只对**已扫描到的 ${coverage.covered} 个候选**成立(整体候选 ${coverage.total} 个,跳过 ${coverage.skipped} 处)`
            + '→ verdict=`pass_with_skips`,**不算通过**。'
          : `⚠️ 判定降级:ERROR 0 只对**已扫描到的 ${coverage.covered} 个候选**成立(跳过 ${apiSkipCountText(coverage)} 处,${apiSkipBreakdown(coverage)}`
            + `${coverage.truncated ? ',只按已留明细算' : ''};子树里还有几个候选是未知数,**整体候选数无法确定**)→ verdict=\`pass_with_skips\`,**不算通过**。`
      }

      slot.apiLint = Object.assign(
        {
          at: makeTS(), root, files: res.files.length, errors: res.errors, warnings: res.warnings,
          verdict, digest: res.digest, specs: res.files,
        },
        coverage.skipped > 0 ? {
          coverage: {
            covered: coverage.covered, skipped: coverage.skipped, total: coverage.total,
            files: coverage.files, regions: coverage.regions, exactTotal: coverage.exactTotal,
            reasons: coverage.reasons, skippedTotal: coverage.skippedTotal,
            missingDetail: coverage.missingDetail, truncated: coverage.truncated,
          },
        } : {},
      )
      rt.bumpStat(slot, 'apiLints')
      rt.save()

      out.status = 'ok'
      out.specs = res.files
      out.kinds = res.kinds
      out.parseFailed = res.parseFailed
      out.findings = res.findings.slice(0, 40)
      out.findingsTotal = res.findings.length
      out.errors = res.errors
      out.warnings = res.warnings
      out.infos = res.infos
      out.verdict = verdict
      out.digest = res.digest
      out.coverage = coverage
      out.note = (verdict === 'no_specs'
        ? '⚠️ 一个契约文件都没扫到 —— **空集不算通过**(verdict=no_specs)。用 action=template 取模板落盘,或用 paths 指路'
        : (res.errors > 0
          ? `ERROR ${res.errors} / WARN ${res.warnings} → ${verdict};ERROR 必须清零才算过门`
          : (verdict === 'pass_with_skips'
            ? `ERROR 0,但**有候选被跳过** → verdict=pass_with_skips,**不算通过**(见上面的覆盖面说明)`
            : `ERROR 0 → verdict=${verdict};可以写进「API 契约」小节了:spec 路径 + 版本策略 + 本条 lint 结论(${slot.apiLint.at},覆盖 ${apiCoverageText(coverage)},指纹 ${String(res.digest).slice(0, 12)}…)`)))
      return out
    },
  }

  /** 渲染。跳过的**结构性字段**必须在这里露面 —— 只写在 payload 里等于没写(模型看不见)。 */
  function renderApi(v) {
    const value = v || {}
    const lines = [`api_contract ${value.op || '?'} → ${value.status || 'ok'}`]
    if (value.versions && value.versions.mismatch) lines.push(`⚠️ 版本不一致:进程内 v${value.version} ≠ 磁盘 v${value.versions.disk} —— 部署后没重启`)
    if (value.versions && value.versions.unverifiable) lines.push(`⚠️ 版本自证失效:${value.versions.error}`)
    if (value.root) lines.push(`项目根:${value.root}`)
    if (value.skillName) {
      lines.push(`技能:${value.skillName}${value.skillVisible ? '(可见)' : `(**不可见**:${value.skillHiddenReason || '未激活'})`}`)
    }
    if (value.scanNote) lines.push(value.scanNote)
    if (value.scanSkippedNote) lines.push(value.scanSkippedNote)
    if (value.scanProbedNote) lines.push(value.scanProbedNote)
    if (value.scanCoveredNote) lines.push(value.scanCoveredNote)
    if (value.scanVerdictNote) lines.push(value.scanVerdictNote)
    if (value.note) lines.push(value.note)
    if (value.scanned !== undefined) lines.push(`扫描:候选 ${value.scanned} 个${Array.isArray(value.scanDirs) ? ` | 候选目录:${value.scanDirs.join(', ')}` : ''}`)
    if (value.apiLint) {
      lines.push(`上次 lint:${value.apiLint.at} | ERROR ${value.apiLint.errors} / WARN ${value.apiLint.warnings} → ${value.apiLint.verdict}`
        + `${value.apiLint.coverage ? `(覆盖 ${apiCoverageText(value.apiLint.coverage, true)})` : ''}`
        + `${value.apiLint.digest ? ` | 指纹 ${String(value.apiLint.digest).slice(0, 12)}…` : ''}`)
    }
    if (value.specDrift === true) lines.push(`⚠️ 契约指纹漂移:磁盘当前 ${String(value.specDigest || '').slice(0, 12)}… ≠ 记录里的 ${String((value.apiLint && value.apiLint.digest) || '').slice(0, 12)}…`)
    if (value.specDriftUnknown) lines.push('⚠️ 上次 lint 记录**没存指纹**,无法核对是否同一批文件')
    if (Array.isArray(value.specs) && value.specs.length > 0) {
      lines.push('契约文件:')
      for (const s of value.specs) lines.push(`  ${s.rel}${s.kind ? ` (${s.kind})` : ''}${s.bytes !== undefined ? ` ${s.bytes}B` : (s.size !== undefined ? ` ${s.size}B` : '')}`)
    }
    if (Array.isArray(value.findings) && value.findings.length > 0) {
      lines.push(`问题(${value.errors} ERROR / ${value.warnings} WARN,内联 ${value.findings.length}/${value.findingsTotal}):`)
      for (const f of value.findings) {
        lines.push(`  [${String(f.level).toUpperCase()}] ${f.file}${f.line ? `:${f.line}` : ''} ${f.rule} —— ${f.message}`)
        if (f.fix) lines.push(`      fix: ${f.fix}`)
      }
      if (value.findingsTotal > value.findings.length) lines.push(`  …另有 ${value.findingsTotal - value.findings.length} 条(见结构化字段 findings)`)
    }
    if (value.persistInstruction) lines.push(value.persistInstruction)
    if (value.documentText) lines.push(value.documentText)
    if (value.text) lines.push(value.text)
    if (Array.isArray(value.nextActions)) for (const n of value.nextActions) lines.push(`→ ${n}`)
    // 必须返回 ContentBlock 数组(见 relay-tool.js 同处的说明)
    return [{ type: 'text', text: lines.join('\n') }]
  }

  return { tool, apiSkillVisible, renderApi, apiSkillFilePath }
}
