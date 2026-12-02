/**
 * dsh-dev-workflow — **`api_contract` 工具**:随包 `api-architect` 技能的**可执行一面**。
 *
 * 五个 action(手册 §4.4):`guide` 选范式 / `template` 取模板全文 / `lint` 校验 /
 * `checklist` 核对表 / `status` 现状。
 *
 * **默认只读**;唯一例外是 `template`:插件按 sandboxPolicy 直接写模板(B-06 起:
 * 目标已存在时**默认拒绝**,只有显式 `force=true` 才先备份再覆盖)。lint 只读文件。
 * 只读角色/权限判定失败时不代写(fail-closed)。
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

import { parse as parseYaml } from 'yaml'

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
  API_FINDINGS_INLINE_MAX,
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
  finding,
  summarizeLint,
} from './utils.js'

/**
 * 建 `api_contract`。
 * @param {object} deps - `{ ctx, cfg, rt }`。
 */
export function createApiTool(deps) {
  const rt = deps.rt
  const NAME = rt.name
  const ROOT_PROP = { root: { type: 'string', description: '项目根;缺省取 agent cwd / 进程 cwd' } }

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

  /**
   * 收窄调用方显式给的 `paths`:只允许**项目根内的相对路径**。
   *
   * 为什么不用 `path.join(root, p)` 了事:`join` 会把 `../secret.yaml` 静默解析到
   * 项目根**外面**读文件;绝对路径同理。本工具是只读的,但"只读"不等于"可以读
   * 项目外的东西"。判据用 `path.resolve` 后的根前缀(含 realpath 兜底,挡住
   * `root/link → 盘外目录` 这种符号链接逃逸),越界的一律不读、不抛异常,只把
   * 拒绝原因与条数交回调用方(`pathsRejected` 进 payload,渲染面也会点名)。
   *
   * @param {string} root - 项目根。
   * @param {any} rawPaths - 工具参数里的 `paths`。
   * @returns {{accepted: string[], rejected: Array<{path: string, reason: string}>}}
   */
  function acceptedExtraPaths(root, rawPaths) {
    const rootAbs = path.resolve(String(root || '.'))
    let rootReal = ''
    try { rootReal = fs.realpathSync(rootAbs) } catch { /* 根不存在:只按 resolve 结果判 */ }
    const sameOrInside = (parent, candidate) => {
      if (candidate === parent) return true
      const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`
      return candidate.startsWith(prefix)
    }
    const accepted = []
    const rejected = []
    for (const item of (Array.isArray(rawPaths) ? rawPaths : [])) {
      const raw = String(item === undefined || item === null ? '' : item)
      if (raw.trim() === '') { rejected.push({ path: raw, reason: 'empty' }); continue }
      // 绝对路径一律拒绝:paths 的契约是"相对项目根" —— 允许绝对路径等于把
      // "只读项目内"的边界交给调用方自己填。
      if (path.isAbsolute(raw)) { rejected.push({ path: raw, reason: 'absolute' }); continue }
      const abs = path.resolve(rootAbs, raw)
      let real = ''
      try { real = fs.realpathSync(abs) } catch { /* 不存在:按 resolve 结果判 */ }
      if (!sameOrInside(rootAbs, abs) || (real !== '' && rootReal !== '' && !sameOrInside(rootReal, real))) {
        rejected.push({ path: raw, reason: 'outside-root' })
        continue
      }
      accepted.push(raw)
    }
    return { accepted, rejected }
  }

  /** 从 `yaml` 的异常上取行号(YAMLParseError 带 `linePos`;消息里也常带 line N)。 */
  function yamlParseLine(error) {
    const pos = error && error.linePos
    const first = Array.isArray(pos) ? pos[0] : pos
    if (first && Number.isFinite(Number(first.line))) return Math.max(1, Number(first.line))
    const m = /\bline\s+(\d+)/i.exec(String((error && error.message) || ''))
    return m ? Number(m[1]) : 0
  }

  /**
   * **真解析闸门**:启发式 `validateYamlStructure` 只认几种常见坏法,一份语法上
   * 真的不合法的 YAML(如 flow map 里的重复键)能骗过它。这里再用仓库依赖的
   * `yaml` 包按 `uniqueKeys: true` 真解析一次,异常转成一条 `spec-parse` finding。
   *
   * 两条边界:
   *   · JSON / GraphQL / proto 不走这里(JSON 已在 utils 里用 `JSON.parse` 判);
   *   · 启发式已经判出 `spec-parse` 的文件不重复报 —— 保留原 findings,避免同一
   *     个坏文件出现两条"根因相同"的 ERROR。
   *
   * @param {Array} entries - `discoverApiSpecs` 的候选(含 `rel/text/kind`)。
   * @param {Set<string>} heuristicFailed - 启发式已判语法失败的文件。
   */
  function realYamlParseFindings(entries, heuristicFailed) {
    const findings = []
    const files = []
    for (const e of (Array.isArray(entries) ? entries : [])) {
      const rel = String(e && e.rel !== undefined ? e.rel : '')
      const text = String(e && e.text !== undefined && e.text !== null ? e.text : '')
      if (rel === '') continue
      if (e.kind === 'graphql' || e.kind === 'graphql-op' || e.kind === 'proto') continue
      // JSON 契约保持 JSON.parse 口径,不在 YAML 解析器里再判一遍
      if (/\.json$/i.test(rel) || /^\s*[{[]/.test(text)) continue
      if (heuristicFailed.has(rel)) continue
      try {
        parseYaml(text, { uniqueKeys: true })
      } catch (error) {
        const line = yamlParseLine(error)
        const detail = String((error && error.message) || error).split(/\r?\n/)[0].replace(/\s+$/, '')
        findings.push(finding(rel, 'error', 'spec-parse',
          `YAML 真解析失败${line ? `(第 ${line} 行)` : ''}:${detail}`,
          '按 YAML 规范修好语法(缩进/重复键/别名/括号);真解析器读不了的文件无法用于 Swagger UI、codegen 与客户端 SDK', line))
        files.push(rel)
      }
    }
    return { findings, files }
  }

  /**
   * WP-17/T-09:`guide` / `checklist` 默认只回**目录/关键段**。
   * 全文要 `brief=false` 才回 —— 这两份文档约 0.55k/1k token,单次调用不值得全量下发。
   * 只压缩展示,不改 lint 判定/模板写入等任何行为。
   */
  function briefDoc(text) {
    const lines = String(text || '').split('\n')
    const out = []
    let bullets = 0
    for (const raw of lines) {
      const line = String(raw)
      if (/^#{1,4}\s/.test(line)) { out.push(line); bullets = 0; continue }
      if (/^\s*-\s+/.test(line)) {
        if (bullets < 2) out.push(line)
        bullets += 1
        continue
      }
      const numbered = /^(\d+)\.\s+\*\*([^*]+)\*\*/.exec(line)
      if (numbered) { out.push(`${numbered[1]}. **${numbered[2]}** —— 要点见 brief=false 全文`); continue }
    }
    out.push('', '(brief=true:只回目录/关键段;全文传 brief=false)')
    return out.join('\n')
  }

  const tool = {
    name: 'api_contract',
    description: 'API 契约(api-architect 面):guide=范式;template=模板;lint=校验(ERROR>0 FAIL);checklist=清单;status=现状。'
      + 'template 插件直写(失败回全文;只读不代写),已存在默认拒覆盖(force 备份)',
    parameters: {
      type: 'object',
      properties: Object.assign({}, {
        action: { type: 'string', enum: ['guide', 'template', 'checklist', 'lint', 'status'], description: 'guide/template/checklist/lint/status' },
        kind: { type: 'string', enum: ['openapi', 'graphql', 'proto', 'ratelimit', 'security'], description: 'template 模板' },
        force: { type: 'boolean', description: 'template:存在时备份后覆盖' },
        brief: { type: 'boolean', description: 'guide/checklist:默认只回关键段;false=全文' },
        full: { type: 'boolean', description: `lint:内联全部 findings(默认前 ${API_FINDINGS_INLINE_MAX} 条)` },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'lint/status 追加扫描路径(项目根内相对;追加非只扫)。',
        },
      }, ROOT_PROP, {
        profile: {
          type: 'string',
          description: '档案 id;写错回落并点名',
        },
      }),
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
      const unknownProfile = typeof resolved.unknown === 'string' ? resolved.unknown : ''
      const skillView = rt.skills.visibilityForCwd(root) || {}
      const visible = skillView.apiVisible === true
      // 状态行 `apiSkillView(active)` 要的是**项目激活门**,不是 `apiVisible`
      // (后者还叠了 enableApi/apiSkill 开关)。传错会让未激活项目同时出现
      // "技能不可见"与"已注册"两句自相矛盾的话。
      const rootActive = skillView.active === true
      const skill = rt.skills.readApiSkill()
      const base = {
        root, profileId: profile.id,
        skillName: API_SKILL_NAME,
        skillVisible: visible,
        skillPath: apiSkillFilePath(),
        version: rt.version,
        versions: rt.versionState(),
      }
      // 写错 profile 会被静默回落 standard —— 必须点名,否则调用方以为用的是自己那份档案。
      if (unknownProfile !== '') {
        base.unknownProfile = unknownProfile
        base.profileFallback = { requested: unknownProfile, used: profile.id, ids: resolved.ids }
      }
      if (!visible) {
        const mode = rt.skills.modes.api
        base.skillHiddenReason = mode.mode === 'off'
          ? 'apiSkill=off(配置关掉了)'
          : `项目未激活(激活门=${rt.gate.gateStateOf(root, rt.store, profile)})—— 技能跟着激活门走`
      }

      if (action === 'guide') {
        const fullText = apiGuide()
        const briefMode = a.brief !== false
        return Object.assign(base, {
          op: 'guide', status: 'ok', brief: briefMode,
          text: briefMode ? briefDoc(fullText) : fullText,
          note: skill
            ? `技能 ${API_SKILL_NAME} 随包发布:${skill.file}${briefMode ? ';默认只回目录/关键段,全文传 brief=false' : ''}`
            : `插件包内找不到 ${apiSkillFilePath()}(安装时 skills/ 目录没一起拷?)`,
        })
      }

      if (action === 'checklist') {
        const fullText = apiChecklist()
        const briefMode = a.brief !== false
        return Object.assign(base, {
          op: 'checklist', status: 'ok', brief: briefMode,
          text: briefMode ? briefDoc(fullText) : fullText,
          ...(briefMode ? { note: '默认只回目录/关键段;逐条核对要全文请传 brief=false' } : {}),
        })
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
        const targetAbs = path.join(root, rel)
        // A-05:权限判定本身抛错 → 按只读处理(fail-closed);无法确定时不代写。
        // 注意区分"服务没注入"(测试/嵌入,按可写处理)与"判定抛错"(按只读处理)。
        const callerReadonly = (() => {
          if (!rt.roles || typeof rt.roles.callerReadonly !== 'function') return false
          try { return rt.roles.callerReadonly(rt.store, exec && exec.agent).readonly === true } catch { return true }
        })()
        const cur = typeof rt.readMaybe === 'function' ? rt.readMaybe(rel, root) : { exists: false }
        if (cur && cur.exists === true && cur.unreadable === true) {
          return Object.assign(base, {
            op: 'template', status: 'target_unreadable', kind, assetPath: asset, targetPath: targetAbs, targetRel: rel,
            written: false,
            note: `目标 ${rel} **存在但读不出**(${cur.error || 'IO/权限'}) —— 不覆盖(无法确定里面是什么);`
              + '先修好权限/编码,或改用别的文件名。',
          })
        }
        // B-06:目标已存在 → 默认拒绝。唯一一份手写契约被模板冲掉是不可恢复的数据丢失。
        if (cur && cur.exists === true && (callerReadonly || !rt.writeWorkspace || a.force !== true)) {
          const stamp = makeTS().replace(/[^0-9]/g, '')
          const backupRel = `${API_SPEC_DIR}/.backup/${path.basename(rel)}.${stamp}`
          return Object.assign(base, {
            op: 'template', status: 'exists', kind, assetPath: asset, targetPath: targetAbs, targetRel: rel,
            written: false, exists: true,
            nextActions: callerReadonly
              ? [`目标已存在且你是只读调用者:不要覆盖;要换模板请让调度者/有写权限的一方执行`]
              : [
                `改现有的 ${rel},再跑 api_contract action=lint`,
                `确要换成新模板:主会话/有写权限一方传 force=true(先备份到 ${backupRel} 再覆盖)`,
              ],
            note: `目标 ${rel} 已存在 —— **默认不覆盖**(可能是唯一一份手写契约)`
              + `${callerReadonly ? '(只读调用者:本工具不代写)' : ''}。现有内容原样保留。`,
          })
        }
        // force 覆盖前先备份旧文件 —— 备份失败就不覆盖,不拿"可能写坏"换一次覆盖。
        let backupPath = ''
        let backupRel = ''
        if (cur && cur.exists === true) {
          const stamp = makeTS().replace(/[^0-9]/g, '')
          backupRel = `${API_SPEC_DIR}/.backup/${path.basename(rel)}.${stamp}`
          const bak = await rt.writeWorkspace(root, backupRel, String(cur.text || ''), exec)
          if (!bak || bak.ok !== true) {
            return Object.assign(base, {
              op: 'template', status: 'backup_failed', kind, assetPath: asset, targetPath: targetAbs, targetRel: rel,
              written: false, backupRel,
              note: `目标 ${rel} 已存在,但**备份失败**(${(bak && (bak.reason || bak.code)) || '未知'}) —— 本次没有覆盖。`
                + '修好写权限后重试,或先手工把旧文件挪走。',
            })
          }
          backupPath = path.join(root, backupRel)
        }
        const wr = (!callerReadonly && rt.writeWorkspace)
          ? await rt.writeWorkspace(root, rel, text, exec)
          : { ok: false, code: 'READONLY_CALLER', reason: '只读角色调用:不代写,回落全文交有写权限的一方' }
        const written = wr.ok === true
        return Object.assign(base, {
          op: 'template', status: 'ok', kind, assetPath: asset,
          targetPath: targetAbs,
          written,
          ...(backupPath !== '' ? { backupPath, backupRel } : {}),
          ...(written ? {} : { documentText: text, writeError: `${wr.code || ''}${wr.reason ? `:${wr.reason}` : ''}` }),
          persistInstruction: written
            ? `模板 ${kind} 已由插件写入 ${rel}${backupPath !== '' ? `(旧文件已备份到 ${backupRel})` : ''};按项目改写 base URL / 鉴权 / 错误结构,再跑 api_contract action=lint。`
            : `主会话:把上面的模板用 write 落到 ${rel},再按项目改写 base URL / 鉴权 / 错误结构;改完跑 api_contract action=lint。`,
          note: written
            ? `模板 ${kind} 已写入 ${rel}${backupPath !== '' ? `(覆盖前的旧文件备份在 ${backupRel})` : ''}`
            : `模板 ${kind} 已取全文(插件直写失败:${wr.reason || wr.code || '未知'};落盘由会话执行)`,
        })
      }

      if (action !== 'lint' && action !== 'status') {
        return Object.assign(base, {
          op: action, status: 'invalid_action',
          note: `未知 action:${action};可用:guide, template, lint, checklist, status`,
        })
      }

      // ── lint / status 共用同一段扫描 ──────────────────────────────────────
      // paths 先过收窄闸:越界/绝对路径**绝不交给 discoverApiSpecs**(那里的 fs
      // 调用会把项目外文件读进来),拒绝条数如实进 payload。
      const extraPaths = acceptedExtraPaths(root, a.paths)
      const found = discoverApiSpecs(root, extraPaths.accepted)
      const slot = rt.store.slotOf(root, profile.id)
      const out = Object.assign(base, { op: action, scanned: found.length, scanDirs: API_SCAN_DIRS.slice() })
      if (Number.isFinite(Number(found.candidateTotal))) out.candidates = found.candidateTotal
      if (Array.isArray(a.paths) && a.paths.length > 0) {
        out.pathsGiven = extraPaths.accepted
        out.pathsRejected = extraPaths.rejected.length
        if (extraPaths.rejected.length > 0) {
          out.rejectedPaths = extraPaths.rejected.map((r) => ({ path: r.path, reason: r.reason }))
          out.pathsRejectedNote = `· ${extraPaths.rejected.length} 条 paths 被拒绝(只接受项目根内的相对路径;绝对路径与越界 ../ 一律不读):`
            + extraPaths.rejected.map((r) => `"${r.path}"(${r.reason})`).join('、')
        }
      }

      // 80 文件上限挤掉的候选也进 coverage(与 utils 的 `discoverApiSpecs` 唯一同源):
      // 它决定 `scanLimited`,并让这里 `degraded` 的口径与 utils 的覆盖口径一致。
      const coverage = apiSkipCoverage(found.skipped, found.length, found.skippedTotal, {
        capDropped: found.capDropped, scanTruncated: found.scanTruncated,
      })
      if (coverage.skipped > 0 || coverage.scanLimited) {
        out.scanSkipped = coverage.entries
        out.scanCoverage = coverage
        out.scanSkippedNote = apiSkipNote(coverage)
      }
      // generic(非契约 yaml/json)**不计候选、不占 80 上限、不进 verdict**;只做说明,
      // 否则一份带 localhost 的 k8s yaml 就能把整个项目的 lint 判成 pass_with_warnings。
      if (Number(found.genericDropped) > 0) {
        const sample = Array.isArray(found.genericSample) ? found.genericSample : []
        out.scanGenericDropped = found.genericDropped
        out.scanGenericNote = `· 另有 ${found.genericDropped} 个 yaml/json **不是契约**(头部没有 openapi:/swagger:/asyncapi: 根键)—— 已忽略:不计候选、不占扫描上限、不影响判定`
          + `${sample.length > 0 ? `(如 ${sample.join('、')}${found.genericDropped > sample.length ? '…' : ''})` : ''}`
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
      if (found.scanTruncated) {
        // 判据是"被上限**挤掉**了候选",不是 `found.length >= 80`:恰好扫满 80 个
        // 但没挤掉任何候选时,结果是完整的、不该报截断(P2-7 的第 2 点)。
        out.scanTruncated = true
        out.scanCapDropped = found.capDropped
        out.scanNote = `⚠️ 候选文件共 ${found.candidateTotal} 个,超过扫描上限 ${API_SCAN_MAX_FILES} 个 —— 已按**路径排序**扫描前 ${API_SCAN_MAX_FILES} 个`
          + `(显式 paths 优先,其余按相对路径字典序;**排序保证同一仓库两次结果与指纹一致**)`
          + `,另有 ${found.capDropped} 个**没扫到** —— 指纹漂移可能只是"有契约被挤出窗口",不是文件被改。请用 paths 明确指定契约目录。`
      }

      const nowSpecs = specRowsOf(found)
      const nowDigest = specDigest(nowSpecs)

      if (action === 'status') {
        const specs = found.filter((f) => f.kind !== 'generic').map((f) => ({ rel: f.rel, kind: f.kind, size: f.size }))
        out.specs = specs
        out.status = 'ok'
        out.apiLint = slot.apiLint || null
        // 传 rootActive:未激活时 `apiSkillView` 才会报「已注册但隐藏」,
        // 与 base.skillVisible=false 口径一致,不再自相矛盾。
        out.apiSkill = rt.skills.apiSkillView(rootActive).text
        out.specDigest = nowDigest
        const recDigest = slot.apiLint && slot.apiLint.digest ? String(slot.apiLint.digest) : ''
        // 记录里**没存指纹**(更早写的记录)→ 返回 null(未知),不冒充"已核对"
        out.specDrift = recDigest && nowDigest ? recDigest !== nowDigest : null
        out.specDriftUnknown = !recDigest && !!slot.apiLint
        out.note = specs.length === 0
          ? (found.scanTruncated
            ? `已扫描的候选里没有契约文件,但扫描**因 ${API_SCAN_MAX_FILES} 文件上限被截断**(候选 ${found.candidateTotal} 个,只扫了前 ${API_SCAN_MAX_FILES} 个)—— 别把这读成"项目没写 spec",用 paths 指定契约目录`
            : (Number(found.genericDropped) > 0
              ? `没找到契约文件(已忽略 ${found.genericDropped} 个没有契约头的 yaml/json)→ 用 action=template 取一份落到 ${API_SPEC_DIR}/,或用 paths 指到真正的 spec`
              : (out.pathsGiven && out.pathsGiven.length > 0
                ? `你给的 paths(${out.pathsGiven.join(', ')})里没找到契约文件:先确认路径拼写、相对位置(相对项目根)与目录是否存在 —— 别把它读成"项目没写 spec"`
                : `没找到契约文件 → 用 action=template 取一份落到 ${API_SPEC_DIR}/,或把已有 spec 的目录用 paths 传进来`)))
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
      // 启发式之外再跑一道真 YAML 解析:启发式漏掉的(如 flow map 重复键)必须
      // 也判 ERROR,否则一份解析器读不了的文件能拿到 pass。合并后**重算计数与
      // verdict**,不能让新 finding 只停在数组里不影响判定。
      const heuristicFailed = new Set(Array.isArray(res.parseFailed) ? res.parseFailed.map(String) : [])
      const realParse = realYamlParseFindings(found, heuristicFailed)
      if (realParse.findings.length > 0) {
        for (const f of realParse.findings) res.findings.push(f)
        for (const rel of realParse.files) if (res.parseFailed.indexOf(rel) === -1) res.parseFailed.push(rel)
        Object.assign(res, summarizeLint(res.findings))
      }
      /**
       * 判定跟着覆盖面走。降级只发生在**本来是通过**的两种判定 ——
       * `fail` 更紧急、`no_specs` 已经明说"不算通过",这两者保持原判(覆盖面照样渲染出来,不掩盖)。
       * `scanTruncated`(80 文件上限挤掉候选)**必须参与降级**,否则"没扫到"会被读成"扫过且通过"。
       */
      const degraded = (coverage.skipped > 0 || coverage.scanLimited || found.scanTruncated === true)
        && (res.verdict === 'pass' || res.verdict === 'pass_with_warnings')
      const verdict = degraded ? 'pass_with_skips' : res.verdict
      if (degraded) {
        out.scanVerdictNote = coverage.exactTotal
          ? `⚠️ 判定降级:ERROR 0 只对**已扫描到的 ${coverage.covered} 个候选**成立(整体候选 ${coverage.total} 个,跳过 ${apiSkipCountText(coverage)} 处)`
            + '→ verdict=`pass_with_skips`,**不算通过**。'
          : `⚠️ 判定降级:ERROR 0 只对**已扫描到的 ${coverage.covered} 个候选**成立(跳过 ${apiSkipCountText(coverage)} 处,${apiSkipBreakdown(coverage)}`
            + `${coverage.truncated ? ',只按已留明细算' : ''};子树里还有几个候选是未知数,**整体候选数无法确定**)→ verdict=\`pass_with_skips\`,**不算通过**。`
      }

      slot.apiLint = Object.assign(
        {
          at: makeTS(), root, files: res.files.length, errors: res.errors, warnings: res.warnings,
          verdict, digest: res.digest, specs: res.files,
        },
        (coverage.skipped > 0 || coverage.scanLimited) ? {
          coverage: {
            covered: coverage.covered, skipped: coverage.skipped, total: coverage.total,
            files: coverage.files, regions: coverage.regions, exactTotal: coverage.exactTotal,
            reasons: coverage.reasons, skippedTotal: coverage.skippedTotal,
            missingDetail: coverage.missingDetail, truncated: coverage.truncated,
            capDropped: coverage.capDropped, scanLimited: coverage.scanLimited,
          },
        } : {},
      )
      rt.bumpStat(slot, 'apiLints')
      rt.save()

      out.status = 'ok'
      out.specs = res.files
      out.kinds = res.kinds
      out.parseFailed = res.parseFailed
      // S9:默认只内联前 `API_FINDINGS_INLINE_MAX` 条(全量 FAIL 场景可省 2.8k–4k 字符),
      // 计数与结构化字段始终完整;要全部明细传 full=true —— 渲染面会告诉模型"另有 N 条"
      // 以及怎么拿全。上限**只认 constants 一处**,不在本文件里另写字号。
      const inlineLimit = API_FINDINGS_INLINE_MAX
      const inlineAll = a.full === true
      out.findings = inlineAll ? res.findings.slice() : res.findings.slice(0, inlineLimit)
      out.findingsTotal = res.findings.length
      out.findingsInline = out.findings.length
      out.findingsInlineLimit = inlineAll ? res.findings.length : inlineLimit
      out.findingsFull = inlineAll
      out.errors = res.errors
      out.warnings = res.warnings
      out.infos = res.infos
      out.verdict = verdict
      // E-06:status 与 verdict 分离 —— `status:'ok'` 只表示"这次 lint 跑完了",不代表通过。
      // 调用方只看首行时会误判,所以把结论单列成 `ok/verdictText`,渲染首行也带上。
      out.ok = verdict === 'pass' || verdict === 'pass_with_warnings'
      out.verdictText = out.ok ? '通过' : '不通过'
      out.digest = res.digest
      out.coverage = coverage
      out.note = (verdict === 'no_specs'
        ? (found.scanTruncated
          ? `⚠️ 已扫描的候选里没有契约文件,但本轮扫描**因 ${API_SCAN_MAX_FILES} 文件上限被截断**(候选 ${found.candidateTotal} 个,只扫了前 ${API_SCAN_MAX_FILES} 个)—— **不能据此断言项目没有 spec**。用 paths 明确指定契约目录再跑`
          : (out.pathsRejected > 0 && (!out.pathsGiven || out.pathsGiven.length === 0)
            ? `⚠️ 你给的 paths **全部被拒绝**(只接受项目根内的相对路径;绝对路径与越界 ../ 一律不读,详见 rejectedPaths)—— 本轮的"没扫到"只对默认候选成立。用相对项目根的路径重传再跑`
            : (Number(found.genericDropped) > 0
              ? `⚠️ 没扫到契约文件(另有 ${found.genericDropped} 个 yaml/json 因头部没有 openapi:/swagger:/asyncapi: 根键被忽略)—— **空集不算通过**(verdict=no_specs)。用 action=template 取模板落盘,或用 paths 指路`
              : '⚠️ 一个契约文件都没扫到 —— **空集不算通过**(verdict=no_specs)。用 action=template 取模板落盘,或用 paths 指路')))
        : (res.errors > 0
          ? `ERROR ${res.errors} / WARN ${res.warnings} → ${verdict};ERROR 必须清零才算过门`
          : (verdict === 'pass_with_skips'
            ? `ERROR 0,但**有候选被跳过/没扫到** → verdict=pass_with_skips,**不算通过**(见上面的覆盖面说明)`
            : `ERROR 0 → verdict=${verdict};可以写进「API 契约」小节了:spec 路径 + 版本策略 + 本条 lint 结论(${slot.apiLint.at},覆盖 ${apiCoverageText(coverage)},指纹 ${String(res.digest).slice(0, 12)}…)`)))
      return out
    },
  }

  /** 渲染。跳过的**结构性字段**必须在这里露面 —— 只写在 payload 里等于没写(模型看不见)。 */
  function renderApi(v) {
    const value = v || {}
    const lines = [`api_contract ${value.op || '?'} → ${value.status || 'ok'}`
      + (value.verdict ? ` | verdict=${value.verdict}${value.ok === false ? '(**不通过**)' : value.ok === true ? '(通过)' : ''}` : '')]
    if (value.versions && value.versions.mismatch) lines.push(`⚠️ 版本不一致:进程内 v${value.version} ≠ 磁盘 v${value.versions.disk} —— 部署后没重启`)
    if (value.versions && value.versions.build && value.versions.build.changed) lines.push('⚠️ lib/ 源码已变但版本号没变:进程内仍是旧代码,重启 DSH 后生效')
    if (value.versions && value.versions.unverifiable) lines.push(`⚠️ 版本自证失效:${value.versions.error}`)
    if (value.root) lines.push(`项目根:${value.root}`)
    if (value.skillName) {
      lines.push(`技能:${value.skillName}${value.skillVisible ? '(可见)' : `(**不可见**:${value.skillHiddenReason || '未激活'})`}`)
    }
    // 写错 profile 被静默回落是 P2-7 的"可纠错性"缺口:必须在渲染面点名。
    if (value.unknownProfile) {
      lines.push(`⚠️ 未知档案 profile=${value.unknownProfile} —— 已回落 ${value.profileId}`
        + `${(value.profileFallback && Array.isArray(value.profileFallback.ids)) ? `(可用:${value.profileFallback.ids.join(', ')})` : ''};要按指定档案出结果请重传正确 id`)
    }
    if (value.scanNote) lines.push(value.scanNote)
    if (value.scanSkippedNote) lines.push(value.scanSkippedNote)
    if (value.scanProbedNote) lines.push(value.scanProbedNote)
    if (value.scanCoveredNote) lines.push(value.scanCoveredNote)
    if (value.scanGenericNote) lines.push(value.scanGenericNote)
    if (value.scanVerdictNote) lines.push(value.scanVerdictNote)
    // paths 被拒是**调用方可纠正**的问题:必须渲染出来,否则模型只看到"没扫到"。
    if (value.pathsRejectedNote) lines.push(value.pathsRejectedNote)
    if (value.note) lines.push(value.note)
    if (value.scanned !== undefined) {
      lines.push(`扫描:契约候选 ${value.scanned} 个${value.candidates !== undefined ? ` / 候选文件总数 ${value.candidates}` : ''}`
        + `${Array.isArray(value.scanDirs) ? ` | 候选目录:${value.scanDirs.join(', ')}` : ''}`)
    }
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
      if (value.findingsTotal > value.findings.length) lines.push(`  …另有 ${value.findingsTotal - value.findings.length} 条(full=true 查看全量;计数见 findingsTotal)`)
    }
    if (value.backupPath) lines.push(`旧文件备份:${value.backupPath}`)
    if (value.persistInstruction) lines.push(value.persistInstruction)
    if (value.documentText) lines.push(value.documentText)
    if (value.text) lines.push(value.text)
    if (Array.isArray(value.nextActions)) for (const n of value.nextActions) lines.push(`→ ${n}`)
    // 必须返回 ContentBlock 数组(见 relay-tool.js 同处的说明)
    return [{ type: 'text', text: lines.join('\n') }]
  }

  return { tool, apiSkillVisible, renderApi, apiSkillFilePath }
}
