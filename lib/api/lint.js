/**
 * dsh-dev-workflow — **API 契约层(纯函数区,便于单测)**
 *
 * 从 `lib/utils.js` 拆出:契约分类、YAML/JSON 结构自检、OpenAPI/AsyncAPI/GraphQL/
 * proto 的最小 lint、模板归属校验、结构比对、契约文件发现与覆盖面文案。
 *
 * `api-tool.js` 只做薄壳(参数/回执/写盘),判定与文案都在这里 —— 拆分前后逐字一致。
 *
 * 依赖方向:`constants.js` → `text.js`(sha256Hex/fmtBytes)→ 本模块 → `utils.js`(兼容转发)。
 * 本模块不 import utils.js,因此不会成环。
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  API_PROBE_ENTRIES,
  API_PROBE_HEAD_BYTES,
  API_PROBE_MAX_DEPTH,
  API_SCAN_DIRS,
  API_SCAN_EXT,
  API_SCAN_MAX_BYTES,
  API_SCAN_MAX_DEPTH,
  API_SCAN_MAX_FILES,
  API_SCAN_SKIP,
  API_SKILL_DIR,
  API_SKILL_NAME,
  API_SKIP_DETAIL_MAX,
  API_SPEC_DIR,
  API_TEMPLATES,
} from '../constants.js'
import { fmtBytes, sha256Hex } from '../text.js'

// ── findings / 分类 ─────────────────────────────────────────────────────────

export function finding(rel, level, rule, message, fix, line) {
  const out = { file: String(rel), level, rule, message: String(message) }
  if (fix) out.fix = String(fix)
  if (line) out.line = Number(line)
  return out
}

export function lineOf(text, re) {
  const lines = String(text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i])) return i + 1
  return 0
}

export function classifySpec(rel, text) {
  const p = String(rel || '').toLowerCase()
  const t = String(text || '')
  if (p.endsWith('.proto') || /^\s*syntax\s*=\s*["']proto[23]["']/m.test(t)) return 'proto'
  if (/\.(graphql|gql|graphqls)$/.test(p)) {
    return looksLikeGraphqlOperations(t) ? 'graphql-op' : 'graphql'
  }
  if (/^\s*(openapi|swagger)\s*:/m.test(t) || /"(openapi|swagger)"\s*:/.test(t)) return 'openapi'
  // AsyncAPI 与 OpenAPI 一样是**根键可识别**的契约。旧实现只在
  // `looksLikeContract`/深度探测里认 `asyncapi:`,classifySpec 却把它落进 generic
  // → 只有 AsyncAPI 契约的项目 files.length===0 → verdict=no_specs,回执还说
  // "一个契约文件都没扫到"(P2-12)。两处判定现在一致。
  if (/^\s*asyncapi\s*:/m.test(t) || /"asyncapi"\s*:/.test(t)) return 'asyncapi'
  if (/^\s*type\s+Query\b/m.test(t) || /^\s*schema\s*\{/m.test(t)) return 'graphql'
  if (/\.(ya?ml|json)$/.test(p)) return 'generic'
  return 'unknown'
}

export function looksLikeGraphqlOperations(t) {
  const hasTypeDef = /^\s*(type|interface|union|enum|input|scalar|schema|directive)\s+/m.test(t)
  if (hasTypeDef) return false
  return /^\s*(query|mutation|subscription)\s+[A-Za-z_]/m.test(t)
    || /^\s*fragment\s+[A-Za-z_]/m.test(t)
    || /^\s*extend\s+(type|interface|union|enum|input|scalar|schema)\b/m.test(t)
    || /^\s*\{\s*$/m.test(t)
}

export function pathsRegion(t) {
  const s = String(t || '')
  const j = /"paths"\s*:\s*\{/.exec(s)
  if (j) {
    const start = s.indexOf('{', j.index)
    let depth = 0
    for (let k = start; k < s.length; k += 1) {
      if (s[k] === '{') depth += 1
      else if (s[k] === '}') {
        depth -= 1
        if (depth === 0) return s.slice(start, k + 1)
      }
    }
    return s.slice(start)
  }
  const m = /^paths\s*:/m.exec(s)
  if (!m) return ''
  const rest = s.slice(m.index + m[0].length).split(/\r?\n/)
  const body = [rest[0] || '']
  for (let i = 1; i < rest.length; i += 1) {
    const ln = rest[i]
    if (ln.trim() !== '' && !/^\s/.test(ln) && !ln.trim().startsWith('#')) break
    body.push(ln)
  }
  return body.join('\n')
}

export function pathKeys(t) {
  const region = pathsRegion(t)
  const out = []
  const lines = region.split(/\r?\n/)
  const indentOf = (ln) => ln.length - ln.replace(/^[ \t]+/, '').length
  let keyIndent = -1
  for (let i = 1; i < lines.length; i += 1) {
    const body = lines[i].trim()
    if (body === '' || body.startsWith('#') || body.startsWith('-') || /^[}\],]/.test(body)) continue
    const ind = indentOf(lines[i])
    if (keyIndent === -1 || ind < keyIndent) keyIndent = ind
  }
  const atKeyLevel = (i) => i === 0 || keyIndent < 0 || indentOf(lines[i]) === keyIndent
  for (let i = 0; i < lines.length; i += 1) {
    if (!atKeyLevel(i)) continue
    const y = /^\s*"?'?(\/[^"'\s:]*)"?'?\s*:/.exec(lines[i])
    if (y) out.push(y[1])
    const jre = /"(\/[^"]*)"\s*:/g
    let jm = jre.exec(lines[i])
    while (jm !== null) { out.push(jm[1]); jm = jre.exec(lines[i]) }
  }
  return Array.from(new Set(out))
}

export function hasKeyYamlOrJson(t, key) {
  return new RegExp(`"?${key}"?\\s*:`).test(String(t || ''))
}

// ── 结构语法自检(lint 的第一道闸) ───────────────────────────────────────────

export function validateSpecSyntax(kind, rel, text) {
  const t = String(text === undefined || text === null ? '' : text)
  const isJson = /\.json$/i.test(String(rel || '')) || /^\s*[{[]/.test(t)
  if (kind === 'proto') return validateBraceBalance(rel, t, 'proto')
  if (kind === 'graphql' || kind === 'graphql-op') return validateBraceBalance(rel, t, 'graphql')
  if (isJson) return validateJsonSyntax(rel, t)
  return validateYamlStructure(rel, t)
}

export function stripYamlComment(s) {
  let quote = ''
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]
    if (quote) {
      if (c === '\\' && quote === '"') i += 1
      else if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") { quote = c; continue }
    if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).replace(/\s+$/, '')
  }
  return s
}

export function hasUnclosedQuote(s) {
  let quote = ''
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]
    if (quote) {
      if (c === '\\' && quote === '"') i += 1
      else if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") quote = c
  }
  return quote !== ''
}

export function topLevelKeySplit(line) {
  let quote = ''
  let flow = 0
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]
    if (quote) {
      if (c === '\\' && quote === '"') i += 1
      else if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") { quote = c; continue }
    if (c === '{' || c === '[') { flow += 1; continue }
    if (c === '}' || c === ']') { flow -= 1; continue }
    if (c === ':' && flow === 0 && (i === line.length - 1 || /\s/.test(line[i + 1]))) {
      return { key: line.slice(0, i).trim(), value: line.slice(i + 1).trim(), at: i }
    }
  }
  return null
}

export function plainScalarHasColon(s) {
  return /:\s/.test(s) || /:$/.test(s)
}

export function validateYamlStructure(rel, text) {
  const out = []
  const lines = text.split(/\r?\n/)
  const seenByIndent = new Map()
  let prevIndent = -1
  let flowBalance = 0
  let blockIndent = -1
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const noComment = stripYamlComment(raw)
    if (noComment.trim() === '' ) continue
    const rawIndent = raw.length - raw.replace(/^[ \t]+/, '').length
    if (blockIndent >= 0) {
      if (rawIndent > blockIndent) continue
      blockIndent = -1
    }
    if (/^\s*#/.test(noComment)) continue
    if (/^\s*---\s*$/.test(noComment) || /^\s*\.\.\.\s*$/.test(noComment)) continue

    if (/^\t|^ *\t/.test(raw)) {
      out.push(finding(rel, 'error', 'spec-parse',
        `第 ${i + 1} 行用 Tab 做缩进 —— YAML 禁止 Tab 缩进,任何解析器都会拒绝`,
        '把该行的缩进换成空格(每层 2 或 4 个,全文统一)', i + 1))
      continue
    }
    if (hasUnclosedQuote(noComment)) {
      out.push(finding(rel, 'error', 'spec-parse',
        `第 ${i + 1} 行有未闭合的引号`,
        '补齐引号;或用块标量(description: |)写多行文本', i + 1))
      continue
    }
    for (const c of noComment.replace(/"[^"]*"|'[^']*'/g, '')) {
      if (c === '{' || c === '[') flowBalance += 1
      else if (c === '}' || c === ']') {
        flowBalance -= 1
        if (flowBalance < 0) {
          out.push(finding(rel, 'error', 'spec-parse',
            `第 ${i + 1} 行的 flow 括号( { } / [ ] )多了一个右括号`,
            '检查这一行的括号配对', i + 1))
          flowBalance = 0
          break
        }
      }
    }

    const indent = raw.length - raw.replace(/^[ \t]+/, '').length
    if (indent < prevIndent) for (const k of Array.from(seenByIndent.keys())) if (k > indent) seenByIndent.delete(k)
    prevIndent = indent

    const body = noComment.trim()
    const seqItem = /^-\s+/.test(body) || body === '-'
    const content = seqItem ? body.replace(/^-\s*/, '') : body
    if (content === '' || content.startsWith('#')) continue
    const seqLevel = indent + 2
    if (seqItem) {
      for (const k of Array.from(seenByIndent.keys())) if (k >= seqLevel) seenByIndent.delete(k)
    }
    const split = topLevelKeySplit(seqItem ? ' '.repeat(seqLevel) + content : noComment.replace(/\s+$/, ''))
    if (!split) continue
    if (/^[|>][+-]?\d*\s*$/.test(split.value)) { blockIndent = indent; continue }

    const keyName = split.key.replace(/^["']|["']$/g, '')
    const level = seqItem ? seqLevel : indent
    if (split.key !== '' && !split.key.startsWith('-')) {
      if (!seenByIndent.has(level)) seenByIndent.set(level, new Map())
      const seen = seenByIndent.get(level)
      if (seen.has(keyName)) {
        out.push(finding(rel, 'error', 'spec-parse',
          `第 ${i + 1} 行与前文(第 ${seen.get(keyName)} 行)是**重复的映射键** \`${keyName}\` —— YAML 会静默取后者,前一个字段被吃掉`,
          '删掉其中一个,或把两个字段合并;重复键在严格解析器下会直接报错', i + 1))
      } else {
        seen.set(keyName, i + 1)
      }
    }

    const value = split.value
    if (value !== '' && !/^["'|>[{&*!]/.test(value) && plainScalarHasColon(value)) {
      out.push(finding(rel, 'error', 'spec-parse',
        `第 ${i + 1} 行的值里出现第二个 \`: \`(冒号+空格)而**没有加引号** —— 任何 YAML 解析器都会报 mapping values are not allowed here`,
        `给整个值加引号,如 ${split.key}: "${value.replace(/"/g, '\\"')}"`, i + 1))
    }
  }
  if (flowBalance > 0) {
    out.push(finding(rel, 'error', 'spec-parse',
      `flow 括号( { } / [ ] )有 ${flowBalance} 个未闭合`,
      '补齐括号', lines.length))
  }
  return out
}

export function validateJsonSyntax(rel, text) {
  const out = []
  let lineHint = 0
  try {
    JSON.parse(text)
  } catch (e) {
    const msg = String((e && e.message) || e)
    const m = /position\s+(\d+)/i.exec(msg)
    if (m) lineHint = text.slice(0, Number(m[1])).split(/\r?\n/).length
    out.push(finding(rel, 'error', 'spec-parse',
      `不是合法 JSON:${msg}${lineHint ? `(约第 ${lineHint} 行)` : ''}`,
      '先修成 JSON.parse 能读的文件;契约读不了就无法用于 Swagger UI / codegen / 客户端 SDK', lineHint || 1))
    return out
  }
  for (const dup of jsonDuplicateKeys(text)) {
    out.push(finding(rel, 'error', 'spec-parse',
      `JSON 里出现重复键 \`${dup.key}\`(第 ${dup.line} 行) —— 后一个会静默覆盖前一个`,
      '删掉其中一个,或把两个字段合并', dup.line))
  }
  return out
}

export function jsonDuplicateKeys(text) {
  const out = []
  const stack = []
  let line = 1
  let i = 0
  let pendingKey = null
  while (i < text.length) {
    const c = text[i]
    if (c === '\n') { line += 1; i += 1; continue }
    if (c === '{') { stack.push({ keys: new Set(), expectKey: true }); i += 1; continue }
    if (c === '}') { stack.pop(); i += 1; continue }
    if (c === ',') { if (stack.length) stack[stack.length - 1].expectKey = true; i += 1; continue }
    if (c === '"') {
      let j = i + 1
      let s = ''
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\') { s += text[j + 1]; j += 2; continue }
        if (text[j] === '\n') line += 1
        s += text[j]
        j += 1
      }
      let k = j + 1
      while (k < text.length && /\s/.test(text[k])) { if (text[k] === '\n') line += 1; k += 1 }
      const frame = stack[stack.length - 1]
      if (frame && frame.expectKey && text[k] === ':') {
        if (frame.keys.has(s)) out.push({ key: s, line })
        else frame.keys.add(s)
        frame.expectKey = false
      }
      i = k
      continue
    }
    i += 1
    pendingKey = null
  }
  return out
}

export function validateBraceBalance(rel, text, kind) {
  const out = []
  const stripped = text
    .replace(/"""[\s\S]*?"""/g, '')
    .replace(/'''[\s\S]*?'''/g, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/#[^\n]*/g, '')
    .replace(/\/\/[^\n]*/g, '')
  const counts = { '{': 0, '}': 0, '(': 0, ')': 0 }
  for (const c of stripped) if (c in counts) counts[c] += 1
  const bad = []
  if (counts['{'] !== counts['}']) bad.push(`花括号 { ${counts['{']} / } ${counts['}']}`)
  if (counts['('] !== counts[')']) bad.push(`圆括号 ( ${counts['(']} / ) ${counts[')']}`)
  if (bad.length > 0) {
    out.push(finding(rel, 'error', 'spec-parse',
      `${kind === 'proto' ? 'proto' : 'GraphQL SDL'} 的括号不配对:${bad.join('、')} —— 文件无法被解析`,
      '补齐括号(常见成因:注释掉了一半、或复制时漏了收尾的 } )', 1))
  }
  return out
}

/**
 * 取 OpenAPI/AsyncAPI 的 `info` 小节区域(查 title/version 这类**必填子字段**用)。
 * 支持三种真实写法:
 *   · YAML 缩进块:`info:` 换行后的缩进块;
 *   · YAML/JSON flow:`info: { … }`、`"info": { … }`。
 * 找不到返回 `''`。
 */
export function infoRegion(text) {
  const t = String(text === undefined || text === null ? '' : text)
  const flow = /"?info"?[ \t]*:[ \t]*\{/.exec(t)
  if (flow) {
    const start = t.indexOf('{', flow.index)
    let depth = 0
    for (let k = start; k < t.length; k += 1) {
      const c = t[k]
      if (c === '"') {
        k += 1
        while (k < t.length) {
          if (t[k] === '\\') { k += 2; continue }
          if (t[k] === '"') break
          k += 1
        }
        continue
      }
      if (c === "'") {
        k += 1
        while (k < t.length) {
          if (t[k] === "'") { if (t[k + 1] === "'") { k += 2; continue } break }
          k += 1
        }
        continue
      }
      if (c === '{') depth += 1
      else if (c === '}') {
        depth -= 1
        if (depth === 0) return t.slice(start, k + 1)
      }
    }
    return t.slice(start)
  }
  const lines = t.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)info\s*:\s*(?:#.*)?$/.exec(lines[i])
    if (!m) continue
    const baseIndent = m[1].length
    const body = []
    for (let j = i + 1; j < lines.length; j += 1) {
      const l = lines[j]
      if (l.trim() === '') { body.push(l); continue }
      const ind = l.length - l.replace(/^[ \t]+/, '').length
      if (ind <= baseIndent) break
      body.push(l)
    }
    return body.join('\n')
  }
  return ''
}

/** info 区域里有没有 `field` 键(YAML/JSON 两种写法都认)。 */
export function hasInfoField(text, field) {
  const region = infoRegion(text)
  if (region === '') return false
  const key = String(field === undefined || field === null ? '' : field).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (key === '') return false
  return new RegExp(`(^|[\\s{,])"?${key}"?\\s*:`, 'm').test(region)
}

// ── 各范式的 lint ──────────────────────────────────────────────────────────

export function lintOpenApi(rel, text) {
  const t = String(text || '')
  const out = []
  if (/^\s*swagger\s*:/m.test(t) || /"swagger"\s*:/.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-version', '用的是 Swagger 2.0,建议升到 OpenAPI 3.1', '3.x 的 components/schemas 与 webhooks 更完整,迁移面很小', lineOf(t, /swagger/)))
  } else if (!/^\s*openapi\s*:\s*["']?3\.\d+\.\d+/m.test(t) && !/"openapi"\s*:\s*["']?3\.\d+\.\d+/.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-version', '缺少 3.x 的 openapi 版本号(或版本号格式不对)', '首行写 openapi: 3.1.0', 1))
  }
  if (!/^\s*info\s*:/m.test(t) && !/"info"\s*:/.test(t)) {
    out.push(finding(rel, 'error', 'openapi-info', '缺少 info 小节(title/version 是必需的)', '补 info: { title, version, description }'))
  } else {
    // 文案一直写"title/version 是必需的",实现却只查了 `info:` 键 ——
    // `info: {title}` 的最小 spec 照样 pass(实测 errors=0, P2-13)。补上必填子字段检查。
    if (!hasInfoField(t, 'title')) {
      out.push(finding(rel, 'error', 'openapi-info-title', 'info 里缺少 title —— OpenAPI 要求 info.title 必填', '补 info.title(项目/服务名),不要留空'))
    }
    if (!hasInfoField(t, 'version')) {
      out.push(finding(rel, 'error', 'openapi-info-version', 'info 里缺少 version —— OpenAPI 要求 info.version 必填(它也是版本策略的一部分)', '补 info.version,如 1.0.0;版本策略写进 spec'))
    }
  }
  if (!/^\s*servers\s*:/m.test(t) && !/"servers"\s*:/.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-servers', '缺少 servers 小节', '写明 base URL,用变量占位而不是写死域名'))
  }
  if (!hasKeyYamlOrJson(t, 'securitySchemes')) {
    out.push(finding(rel, 'warn', 'openapi-security', '缺少 securitySchemes(鉴权方式没声明)', '补 components.securitySchemes: bearerAuth / apiKey / oauth2'))
  }
  const hasOps = /^\s{2,}(get|post|put|patch|delete)\s*:/m.test(t) || /"(get|post|put|patch|delete)"\s*:/.test(t)
  if (hasOps && !hasKeyYamlOrJson(t, 'operationId')) {
    out.push(finding(rel, 'warn', 'openapi-operationid', '有操作但缺 operationId(SDK 生成会退化成随机名)', '每个操作补唯一的 operationId'))
  }
  const badPath = pathKeys(t).find((p) => /\/(get|create|update|delete|remove|fetch)[A-Z][A-Za-z]*/.test(p))
  if (badPath) {
    out.push(finding(
      rel, 'error', 'openapi-verb-url', `路径里出现动词式命名(${badPath})`,
      '用名词路径 + HTTP 方法表达动作:/users + POST',
      lineOf(t, new RegExp(badPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))),
    ))
  }
  if (hasKeyYamlOrJson(t, 'responses') && !/['"]?4\d\d['"]?\s*:/.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-4xx', '缺少 4xx 错误响应(错误路径没定义)', '至少补 400/401/404/409 的统一错误体'))
  }
  if ((/^\s{2,}post\s*:/m.test(t) || /"post"\s*:/.test(t)) && !/Idempotency-Key/i.test(t)) {
    out.push(finding(rel, 'warn', 'openapi-idempotency', '有 POST 但没提 Idempotency-Key(重试会建重复资源)', '变更类接口收 Idempotency-Key 头,回放首次响应'))
  }
  const verHit = /^\s*openapi\s*:\s*["']?(3\.\d+)/m.exec(t) || /"openapi"\s*:\s*["']?(3\.\d+)/.exec(t)
  const ver = verHit ? String(verHit[1]) : ''
  if (ver === '3.1' || ver === '3.2' || ver === '3.3') {
    const nullableYaml = (t.match(/^\s*nullable\s*:/gm) || []).length
    const nullableJson = (t.match(/"nullable"\s*:/g) || []).length
    const nullableAll = nullableYaml + nullableJson
    if (nullableAll > 0) {
      out.push(finding(
        rel, 'error', 'openapi-31-nullable',
        `声明的是 OpenAPI ${ver},却用了 ${nullableAll} 处 \`nullable:\` —— 该关键字在 3.1 已被删除,注解器/codegen 会**静默忽略**它,字段会被当成"不可为 null"`,
        '改成 3.1 的写法:`type: [string, "null"]`(若工具链只支持 3.0,就把版本号降到 3.0.3,别让两者打架)',
        lineOf(t, /^\s*nullable\s*:/m) || lineOf(t, /"nullable"\s*:/),
      ))
    }
  }
  return out
}

/**
 * AsyncAPI(消息/事件契约)的最小结构闸。
 *
 * 为什么必须有一条:旧实现 `classifySpec` 把 AsyncAPI 归 generic,只有 AsyncAPI
 * 契约的项目 `files.length===0` → `no_specs`,回执却说"一个契约文件都没扫到" ——
 * 结论与事实相反(P2-12)。这里只做与 OpenAPI **同级**的检查(版本号、
 * info.title/version、channels 存在),不假装校验消息 payload 的语义。
 */
export function lintAsyncApi(rel, text) {
  const t = String(text || '')
  const out = []
  const ver = /^\s*asyncapi\s*:\s*["']?([0-9][0-9.]*)/m.exec(t) || /"asyncapi"\s*:\s*["']?([0-9][0-9.]*)/.exec(t)
  if (!ver) {
    out.push(finding(rel, 'warn', 'asyncapi-version', '缺少 AsyncAPI 版本号(或版本号格式不对)', '首行写 asyncapi: 3.0.0'))
  }
  if (!hasKeyYamlOrJson(t, 'info')) {
    out.push(finding(rel, 'error', 'asyncapi-info', '缺少 info 小节(title/version 是必需的)', '补 info: { title, version, description }'))
  } else {
    if (!hasInfoField(t, 'title')) {
      out.push(finding(rel, 'error', 'asyncapi-info-title', 'info 里缺少 title —— AsyncAPI 要求 info.title 必填', '补 info.title(服务/事件域名称)'))
    }
    if (!hasInfoField(t, 'version')) {
      out.push(finding(rel, 'error', 'asyncapi-info-version', 'info 里缺少 version —— AsyncAPI 要求 info.version 必填', '补 info.version,如 1.0.0'))
    }
  }
  if (!hasKeyYamlOrJson(t, 'channels')) {
    out.push(finding(rel, 'warn', 'asyncapi-channels', '缺少 channels 小节(消息通道没声明)', '补 channels: 声明发布/订阅的话题与消息'))
  }
  return out
}

export function lintGraphql(rel, text) {
  const t = String(text || '')
  const out = []
  if (!hasGraphqlQueryRoot(t)) {
    out.push(finding(rel, 'error', 'graphql-query', '缺少 type Query(schema 没有入口)', '补 type Query,或用 schema { query: RootQuery }'))
  }
  if (/type\s+\w*Connection\b/.test(t) && !/^\s*type\s+PageInfo\b/m.test(t)) {
    out.push(finding(rel, 'warn', 'graphql-pageinfo', '有 Connection 类型但缺 PageInfo(Relay 分页不完整)', '补 type PageInfo { hasNextPage hasPreviousPage startCursor endCursor }'))
  }
  if (/^\s*type\s+Mutation\b/m.test(t) && !/errors\s*:\s*\[/.test(t)) {
    out.push(finding(rel, 'warn', 'graphql-mutation-errors', 'Mutation payload 没有 errors 数组(业务错误没地方放)', 'payload 里加 errors: [UserError!]!'))
  }
  for (const scalar of ['DateTime', 'Date', 'JSON', 'UUID', 'Decimal', 'URL']) {
    const used = new RegExp(`\\b${scalar}\\b`).test(t)
    const declared = new RegExp(`^\\s*scalar\\s+${scalar}\\b`, 'm').test(t)
    if (used && !declared) {
      out.push(finding(rel, 'warn', 'graphql-scalar', `用到 ${scalar} 但没有 scalar 声明`, `补 scalar ${scalar} 并在 resolver 里实现序列化`))
    }
  }
  return out
}

export function lintProto(rel, text) {
  const t = String(text || '')
  const out = []
  if (!/^\s*syntax\s*=\s*["']proto3["']/m.test(t)) {
    out.push(finding(rel, 'warn', 'proto-syntax', '不是 proto3 语法', '首行写 syntax = "proto3";'))
  }
  if (!/^\s*package\s+[\w.]+\s*;/m.test(t)) {
    out.push(finding(rel, 'error', 'proto-package', '缺少 package 定义(类型会撞名)', '补 package com.example.api;'))
  }
  if (!/option\s+go_package/.test(t)) {
    out.push(finding(rel, 'warn', 'proto-go-package', '缺少 option go_package(Go 侧生成路径不定)', '补 option go_package = "example.com/api;api";'))
  }
  const stack = []
  const lines = t.split(/\r?\n/)
  let pending = ''
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\/\/.*$/, '')
    const kw = /(\benum|\bmessage|\bservice|\boneof|\bextend)\s+[\w.]*/.exec(line.trim())
    const isEnumDecl = !!kw && kw[1] === 'enum'
    if (/=\s*0\s*;/.test(line) && stack.indexOf('enum') === -1 && !isEnumDecl && pending !== 'enum') {
      out.push(finding(rel, 'error', 'proto-field-zero', '消息里出现字段号 0(消息字段号必须为正;只有 enum 的第一个值可以是 0)', '把该字段改成 1 起,或确认真的是 enum', i + 1))
    }
    const opens = (line.match(/\{/g) || []).length
    const closes = (line.match(/\}/g) || []).length
    if (opens > 0) {
      for (let k = 0; k < opens; k += 1) stack.push(kw ? kw[1] : (pending || 'other'))
      pending = ''
    } else if (kw) pending = kw[1]
    for (let k = 0; k < closes; k += 1) stack.pop()
  }
  return out
}

export function adjustProtoPackageLevel(findings, protoTexts) {
  const texts = (Array.isArray(protoTexts) ? protoTexts : [])
    .map((x) => String(x === undefined || x === null ? '' : x))
  const seen = new Set()
  let collide = false
  for (const t of texts) {
    if (/^\s*package\s+[\w.]+\s*;/m.test(t)) continue
    const re = /^\s*message\s+([A-Za-z_]\w*)/gm
    let m = re.exec(t)
    while (m !== null) {
      if (seen.has(m[1])) collide = true
      else seen.add(m[1])
      m = re.exec(t)
    }
  }
  const level = collide ? 'error' : 'warn'
  for (const f of (Array.isArray(findings) ? findings : [])) {
    if (f && f.rule === 'proto-package') f.level = level
  }
  return collide
}

export function lintGeneric(rel, text) {
  const out = []
  const base = String(rel || '').split(/[\\/]/).pop()
  if (/(^|[._-])(dev|local|test|example|sample|mock)([._-]|$)/i.test(base)) return out
  const t = String(text || '')
  const m = /(localhost|127\.0\.0\.1|0\.0\.0\.0)/.exec(t)
  if (m) {
    out.push(finding(rel, 'warn', 'hardcoded-host', `出现硬编码主机 ${m[1]}`, '换成环境变量/模板变量,别把本机地址带进契约', lineOf(t, /localhost|127\.0\.0\.1|0\.0\.0\.0/)))
  }
  return out
}

export function lintApiFile(rel, text) {
  const kind = classifySpec(rel, text)
  const syntax = validateSpecSyntax(kind, rel, text)
  if (syntax.length > 0) return syntax
  if (kind === 'openapi') return lintOpenApi(rel, text)
  if (kind === 'asyncapi') return lintAsyncApi(rel, text)
  if (kind === 'graphql') return lintGraphql(rel, text)
  if (kind === 'graphql-op') return []
  if (kind === 'proto') {
    const out = lintProto(rel, text)
    adjustProtoPackageLevel(out, [String(text === undefined || text === null ? '' : text)])
    return out
  }
  if (kind === 'generic') return lintGeneric(rel, text)
  return []
}

export function summarizeLint(findings) {
  let errors = 0
  let warnings = 0
  let infos = 0
  for (const f of (Array.isArray(findings) ? findings : [])) {
    if (f.level === 'error') errors += 1
    else if (f.level === 'warn') warnings += 1
    else infos += 1
  }
  return { errors, warnings, infos, verdict: errors > 0 ? 'fail' : (warnings > 5 ? 'pass_with_warnings' : 'pass') }
}

export function lintApiFiles(entries) {
  const list = Array.isArray(entries) ? entries : []
  const findings = []
  const files = []
  const kinds = {}
  const gqlTexts = []
  const protoTexts = []
  const parseFailed = []
  for (const e of list) {
    const kind = classifySpec(e.rel, e.text)
    // generic(非契约 yaml/json)在 `discoverApiSpecs` 阶段就不会进候选;这里再挡一道:
    // 它们不许进 files / findings / verdict —— 否则一份带 localhost 的 k8s yaml
    // 就能把整个项目的 lint 染成 pass_with_warnings,而指纹却不受影响(P2-10/P2-7)。
    if (kind === 'unknown' || kind === 'generic') continue
    kinds[kind] = (kinds[kind] || 0) + 1
    const text = String(e.text === undefined || e.text === null ? '' : e.text)
    if (kind === 'graphql' || kind === 'graphql-op') gqlTexts.push(text)
    if (kind === 'proto') protoTexts.push(text)
    if (kind !== 'generic') {
      files.push({ rel: String(e.rel), kind, bytes: Buffer.byteLength(text, 'utf8'), sha256: sha256Hex(text) })
    }
    for (const f of templateDumpFindings(e.rel, text)) findings.push(f)
    for (const f of lintApiFile(e.rel, text)) findings.push(f)
    if (validateSpecSyntax(kind, e.rel, text).length > 0) parseFailed.push(String(e.rel))
  }
  if (gqlTexts.some((t) => hasGraphqlAnyRoot(t))) {
    for (let i = findings.length - 1; i >= 0; i -= 1) {
      if (findings[i].rule === 'graphql-query') findings.splice(i, 1)
    }
  }
  adjustProtoPackageLevel(findings, protoTexts)
  const versioned = list.some((e) => /\/v[0-9]+([/"'\s]|$)/m.test(String(e.text)) || /version(ing)?\s*:\s*(header|query|url)/i.test(String(e.text)))
  if (files.length > 0 && !versioned) {
    findings.push(finding(files[0].rel, 'info', 'versioning', '没有检测到版本化策略(/v1/ 或 version: header/query)', '三选一写进 spec:URL / Header / Query'))
  }
  const summary = summarizeLint(findings)
  // `no_specs` 只能覆盖**真的空集**(没有契约文件、也没有任何 finding)。旧实现只要
  // files.length===0 就盖 verdict,会把 generic 候选里的 ERROR 吞成"一个契约文件都
  // 没扫到"(P2-10)。有 finding 却没有契约文件时也绝不能给 `pass`。
  if (files.length === 0 && findings.length === 0) summary.verdict = 'no_specs'
  else if (files.length === 0) summary.verdict = summary.errors > 0 ? 'fail' : 'pass_with_warnings'
  return Object.assign({ files, kinds, findings, digest: specDigest(files), parseFailed }, summary)
}

// ── 结构比对 / 模板归属 ─────────────────────────────────────────────────────

export function specDigest(files) {
  const list = (Array.isArray(files) ? files : [])
    .filter((f) => f && f.rel)
    .map((f) => `${String(f.rel)}:${String(f.sha256 || sha256Hex(''))}`)
    .sort()
  if (list.length === 0) return ''
  return sha256Hex(list.join('\n'))
}

export function templateDumpFindings(rel, text) {
  const out = []
  const refs = referenceTemplates()
  if (refs.length === 0) {
    out.push(finding(
      rel, 'warn', 'vendor-template-uncheckable',
      '插件包内的参考模板读不到,**"照抄模板"这条归属校验没有执行**(不代表这份 spec 没问题)',
      '确认安装时 skills/api-architect/references/ 与 lib/ 一起拷了过去;或手工核对这份 spec 是不是模板原文',
    ))
    return out
  }
  const mine = specLines(text)
  if (mine.length === 0) return out
  const mineSet = new Set(mine)
  for (const t of refs) {
    const theirs = specLines(t.text)
    if (theirs.length === 0) continue
    const theirsSet = new Set(theirs)
    let hit = 0
    for (const l of mineSet) if (theirsSet.has(l)) hit += 1
    const ratioMine = hit / mineSet.size
    const ratioTheirs = hit / theirsSet.size
    if (hit >= 25 && (ratioMine >= 0.85 || ratioTheirs >= 0.85)) {
      out.push(finding(
        rel, 'error', 'vendor-template',
        `这份 spec 与插件包内参考模板 ${t.file} 大面积逐字相同(本 spec ${Math.round(ratioMine * 100)}% 的行来自模板,模板 ${Math.round(ratioTheirs * 100)}% 的行被搬了过来,共 ${hit} 个不同行)—— 它是模板原文/搬运稿,不是本项目的契约`,
        `按 api_contract action=guide 改写:换掉 info.title/servers、把 paths 换成项目真实端点、把 components 换成项目真实模型;改到与参考件不再大面积重合再跑 lint`,
        lineOf(String(text), /^(openapi|swagger|info|title):/),
      ))
      // 口径一(逐行)已判出:直接返回 —— 同一参考件不再跑口径二,消除
      // `vendor-template` / `vendor-template-format` 对同一根因的双报(P2-13)。
      return out
    }
  }
  // 口径二(结构+语义):只在口径一没判出时跑;同样**最多报一条**。
  const specParsed = parseSpecDoc(text)
  if (specParsed !== SPEC_PARSE_FAIL) {
    for (const t of refs) {
      const refParsed = parseSpecDoc(t.text)
      if (refParsed === SPEC_PARSE_FAIL) continue
      const mineLeaves = uniq(specLeaves(specParsed))
      const theirsLeaves = uniq(specLeaves(refParsed))
      if (mineLeaves.length === 0 || theirsLeaves.length === 0) continue
      const leafHit = countOverlap(mineLeaves, theirsLeaves)
      const mineKeys = uniq(specKeyPaths(specParsed))
      const theirsKeys = uniq(specKeyPaths(refParsed))
      const pathHit = countOverlap(mineKeys, theirsKeys)
      const ratioLeafMine = leafHit / mineLeaves.length
      const ratioLeafTheirs = leafHit / theirsLeaves.length
      const ratioPathMine = mineKeys.length > 0 ? pathHit / mineKeys.length : 0
      const ratioPathTheirs = theirsKeys.length > 0 ? pathHit / theirsKeys.length : 0
      if (!((ratioLeafMine >= 0.85 || ratioLeafTheirs >= 0.85 || ratioPathMine >= 0.85 || ratioPathTheirs >= 0.85))) continue
      const mineStrings = new Set(mineLeaves.filter((l) => typeof l === 'string' && l !== ''))
      const distinctiveOf = (leaves) => Array.from(new Set(leaves.filter(
        (l) => typeof l === 'string' && l.length >= 12 && /[A-Z]/.test(l),
      )))
      // 模板特征串只算一次:旧实现把同一份计算又抄给 `semDistinctive`(重复且易分叉)。
      const distinctive = distinctiveOf(theirsLeaves).filter((s) => mineStrings.has(s))
      if (distinctive.length < 3) continue
      const semRatio = mineLeaves.length > 0 ? leafHit / mineLeaves.length : 0
      const semGuard = distinctive.length >= 4 && semRatio >= 0.35
      if (leafHit >= 25 || pathHit >= 40 || semGuard) {
        const semPart = semGuard
          ? `;相对口径:本 spec ${Math.round(semRatio * 100)}% 的叶子值来自这份参考件(重合 ${leafHit} 条,特征串 ${distinctive.length} 条)`
          : ''
        out.push(finding(
          rel, 'error', 'vendor-template-format',
          `这份 spec 与插件包内参考模板 ${t.file} **结构上大面积相同**(叶子值重合 ${leafHit} 条:本 spec ${Math.round(ratioLeafMine * 100)}%、模板 ${Math.round(ratioLeafTheirs * 100)}%;键路径重合 ${pathHit} 条,本 spec ${Math.round(ratioPathMine * 100)}%、模板 ${Math.round(ratioPathTheirs * 100)}%;模板特征串原样出现 ${distinctive.length} 条,如 ${JSON.stringify(distinctive.slice(0, 3))})${semPart}—— 它是模板原文换了序列化格式(JSON/紧凑写法)/只改了部分值的搬运稿,不是本项目的契约`,
          `按 api_contract action=guide 改写:换掉 info.title/servers、把 paths 换成项目真实端点、把 components 换成项目真实模型(改的是**值**,不是把 YAML 改成 JSON);改完再跑 lint`,
          lineOf(String(text), /"?\s*(openapi|swagger|info|title)"?\s*:/),
        ))
        return out
      }
    }
  }
  return out
}

const SPEC_PARSE_FAIL = Symbol('spec-parse-fail')

export function parseJsonMaybe(text) {
  try { return JSON.parse(String(text === undefined || text === null ? '' : text)) } catch { return SPEC_PARSE_FAIL }
}

export function parseSpecDoc(text) {
  const s = String(text === undefined || text === null ? '' : text)
  const j = parseJsonMaybe(s)
  if (j !== SPEC_PARSE_FAIL) return j
  return parseSimpleYaml(s)
}

export function parseSimpleYaml(text) {
  const src = String(text === undefined || text === null ? '' : text)
  if (/^\s*[|>][+-]?\s*$/m.test(src)) return SPEC_PARSE_FAIL
  if (/(^|\s)[&*][A-Za-z0-9_-]+/.test(src)) return SPEC_PARSE_FAIL
  const rows = []
  for (const raw of src.split(/\r?\n/)) {
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue
    if (/^\s*\t/.test(raw)) return SPEC_PARSE_FAIL
    const indent = raw.match(/^ */)[0].length
    rows.push({ indent, text: stripYamlComment(raw.slice(indent).replace(/\s+$/, '')) })
  }
  if (rows.length === 0) return SPEC_PARSE_FAIL
  const pos = { i: 0 }
  try {
    const v = yamlBlock(rows, pos, rows[0].indent)
    return v === undefined ? SPEC_PARSE_FAIL : v
  } catch { return SPEC_PARSE_FAIL }
}

export function yamlBlock(rows, pos, indent) {
  if (pos.i >= rows.length) return null
  return rows[pos.i].text.startsWith('- ') || rows[pos.i].text === '-'
    ? yamlSeq(rows, pos, indent)
    : yamlMap(rows, pos, indent)
}

export function yamlSeq(rows, pos, indent) {
  const out = []
  while (pos.i < rows.length) {
    const r = rows[pos.i]
    if (r.indent !== indent || !r.text.startsWith('-')) break
    const rest = r.text.slice(1).trim()
    pos.i += 1
    if (rest === '') {
      const item = pos.i < rows.length && rows[pos.i].indent > indent
        ? yamlBlock(rows, pos, rows[pos.i].indent)
        : null
      out.push(item)
      continue
    }
    const kv = yamlKeyValue(rest)
    if (!kv) { out.push(yamlScalar(rest)); continue }
    const item = {}
    item[kv.k] = kv.v === '' ? (pos.i < rows.length && rows[pos.i].indent > indent ? yamlBlock(rows, pos, rows[pos.i].indent) : null) : yamlScalar(kv.v)
    while (pos.i < rows.length && rows[pos.i].indent > indent) {
      const inner = rows[pos.i]
      if (inner.text.startsWith('- ')) break
      const kv2 = yamlKeyValue(inner.text)
      if (!kv2) break
      pos.i += 1
      item[kv2.k] = kv2.v !== ''
        ? yamlScalar(kv2.v)
        : (pos.i < rows.length && rows[pos.i].indent > inner.indent ? yamlBlock(rows, pos, rows[pos.i].indent) : null)
    }
    out.push(item)
  }
  return out
}

export function yamlMap(rows, pos, indent) {
  const out = {}
  while (pos.i < rows.length) {
    const r = rows[pos.i]
    if (r.indent !== indent || r.text.startsWith('-')) break
    const kv = yamlKeyValue(r.text)
    if (!kv) return out
    pos.i += 1
    if (kv.v !== '') { out[kv.k] = yamlScalar(kv.v); continue }
    out[kv.k] = pos.i < rows.length && rows[pos.i].indent > indent
      ? yamlBlock(rows, pos, rows[pos.i].indent)
      : null
  }
  return out
}

export function yamlKeyValue(s) {
  const m = /^("([^"]*)"|'([^']*)'|([^:]+?))\s*:(?:\s+(.*))?$/.exec(s)
  if (!m) return null
  const k = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : String(m[4] || '').trim())
  if (k === '') return null
  return { k, v: m[5] === undefined ? '' : String(m[5]).trim() }
}

export function yamlScalar(s) {
  const t = String(s).trim()
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1)
  }
  if (t.startsWith('[') && t.endsWith(']')) {
    return t.slice(1, -1).split(',').map((x) => yamlScalar(x)).filter((x) => x !== '')
  }
  if (t === 'true') return true
  if (t === 'false') return false
  if (t === 'null' || t === '~') return null
  if (/^-?\d+$/.test(t)) return Number(t)
  return t
}

export function specLeaves(node, out, depth) {
  const acc = out || []
  if ((depth || 0) > 40) return acc
  if (Array.isArray(node)) {
    for (const c of node) specLeaves(c, acc, (depth || 0) + 1)
    return acc
  }
  if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) specLeaves(node[k], acc, (depth || 0) + 1)
    return acc
  }
  if (typeof node === 'string' || typeof node === 'number') acc.push(String(node))
  return acc
}

export function specKeyPaths(node, prefix, out, depth) {
  const acc = out || []
  const pre = prefix || ''
  if ((depth || 0) > 40) return acc
  if (Array.isArray(node)) {
    for (const c of node) specKeyPaths(c, `${pre}[]`, acc, (depth || 0) + 1)
    return acc
  }
  if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) specKeyPaths(node[k], `${pre}.${k}`, acc, (depth || 0) + 1)
    return acc
  }
  acc.push(pre)
  return acc
}

export function countOverlap(a, b) {
  const sa = new Set(a)
  const sb = new Set(b)
  let hit = 0
  for (const x of sa) if (sb.has(x)) hit += 1
  return hit
}

export function uniq(xs) {
  return Array.from(new Set(xs))
}

export function specLines(text) {
  return String(text === undefined || text === null ? '' : text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#') && !l.startsWith('//'))
}

export function referenceTemplates() {
  const stamp = referenceStamp()
  if (REFERENCE_CACHE && REFERENCE_CACHE.stamp === stamp) return REFERENCE_CACHE.list
  const out = []
  for (const kind of Object.keys(API_TEMPLATES)) {
    const file = API_TEMPLATES[kind][0]
    try { out.push({ kind, file, text: fs.readFileSync(path.join(API_SKILL_DIR, 'references', file), 'utf8') }) } catch { /* 包内没有就跳过 */ }
  }
  if (out.length === 0) return out
  REFERENCE_CACHE = { stamp, list: out }
  return out
}

export function referenceStamp() {
  const dir = path.join(API_SKILL_DIR, 'references')
  try {
    return fs.readdirSync(dir).sort().map((f) => {
      try {
        const st = fs.statSync(path.join(dir, f))
        return `${f}:${st.mtimeMs}:${st.size}`
      } catch { return `${f}:?` }
    }).join('|')
  } catch { return '' }
}

let REFERENCE_CACHE = null

// ── 契约发现 / 扫描覆盖 ─────────────────────────────────────────────────────

export function readHead(abs, limit) {
  const cap = Number(limit) > 0 ? Number(limit) : API_PROBE_HEAD_BYTES
  let fd = null
  try {
    fd = fs.openSync(abs, 'r')
    const buf = Buffer.alloc(cap)
    const n = fs.readSync(fd, buf, 0, cap, 0)
    return buf.slice(0, n).toString('utf8')
  } catch { return null } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
}

/**
 * 头部**契约形状**判定(发现阶段用来把非契约 yaml/json 挡在候选之外)。
 *
 * 与 `classifySpec` 的判定必须一致:YAML 形态认行首 `openapi:`/`swagger:`/`asyncapi:`;
 * JSON 形态认任意位置的 `"openapi":` —— 压缩成一行的 spec(没有换行可锚)也要认,
 * 否则发现阶段会把它当 generic 丢掉,而 classifySpec 却认为它是契约。
 */
export function looksLikeContract(abs, name) {
  const ext = path.extname(String(name)).toLowerCase()
  if (ext === '.graphql' || ext === '.gql' || ext === '.graphqls' || ext === '.proto') return true
  const head = readHead(abs, API_PROBE_HEAD_BYTES)
  if (head === null) return true
  return /^\s*["']?(openapi|swagger|asyncapi)["']?\s*:/m.test(head)
    || /"(openapi|swagger|asyncapi)"\s*:/.test(head)
}

export function probeContractsUnder(abs, budget) {
  const b = budget && typeof budget === 'object' ? budget : { left: API_PROBE_ENTRIES }
  const stack = [{ dir: abs, depth: 0 }]
  let scanned = 0
  let deepCut = false
  while (stack.length > 0) {
    if (b.left <= 0) return { found: false, scanned, truncated: true }
    const cur = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (b.left <= 0) return { found: false, scanned, truncated: true }
      b.left -= 1
      scanned += 1
      const nm = String(ent.name)
      if (API_SCAN_SKIP.indexOf(nm) !== -1) continue
      const childAbs = path.join(cur.dir, nm)
      if (ent.isDirectory()) {
        if (cur.depth + 1 <= API_PROBE_MAX_DEPTH) stack.push({ dir: childAbs, depth: cur.depth + 1 })
        else deepCut = true
        continue
      }
      if (!ent.isFile()) continue
      if (API_SCAN_EXT.indexOf(path.extname(nm).toLowerCase()) === -1) continue
      if (looksLikeContract(childAbs, nm)) return { found: true, scanned, truncated: false, sample: nm, sampleAbs: childAbs }
    }
  }
  return { found: false, scanned, truncated: deepCut }
}

/**
 * 发现项目里的 API 契约候选并读取正文。
 *
 * 判定/覆盖口径(修复 P2-10/P2-11/P2-12/P2-7):
 *   · **非契约 yaml/json 不占 80 上限、不进结论**:先只读文件头(`looksLikeContract`)
 *     判断它像不像契约;没有 `openapi:`/`swagger:`/`asyncapi:` 根键的 yaml/json
 *     记为 `genericDropped`(仅计数,供回执说明"有多少非契约文件被忽略"),
 *     不占扫描窗口、也不影响 verdict。
 *   · **候选按路径排序后再截断**:readdir 顺序随文件系统变化,不排序会让同一仓库
 *     两次 lint 扫到不同 80 份 → `specDigest` 抖动、`specDrift` 误报。显式 `paths`
 *     的候选排最前(用户点名要纳入的,不能被默认候选挤出窗口)。
 *   · **达到上限必须可见**:被上限挤掉的候选数记进 `capDropped`/`scanTruncated`,
 *     由调用方(api-tool)并入 coverage 并降级;恰好扫满 80 个但没被挤掉时**不算**
 *     截断(旧实现用 `found.length >= MAX` 当判据,满 80 就误报"只覆盖一部分")。
 *   · 跳过明细也排序后再截断,留痕的"前 N 条"因此确定。
 *
 * @param {string} root - 项目根。
 * @param {string[]} [extraPaths] - 追加扫描路径(文件或目录,相对项目根)。
 * @returns {Array} 契约文件列表;数组上挂 `skipped/skippedTotal/benignRegions/
 *   droppedByCoverage/scanTruncated/capDropped/candidateTotal/genericDropped/genericSample`。
 */
export function discoverApiSpecs(root, extraPaths) {
  const rootStr = String(root || '')
  const skipped = []
  const benignRegions = []
  const genericDropped = []
  const probeBudget = { left: API_PROBE_ENTRIES }
  const normRel = (s) => String(s === undefined || s === null ? '' : s).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  const cands = new Map()
  const addCand = (rel, abs, explicit) => {
    const key = path.resolve(abs)
    const prev = cands.get(key)
    if (prev) { if (explicit) prev.explicit = true; return }
    const r = normRel(rel) || normRel(path.relative(rootStr, abs)) || String(abs)
    cands.set(key, { rel: r, abs, explicit: explicit === true })
  }
  const collect = (dir, base, depth, explicit) => {
    if (depth > API_SCAN_MAX_DEPTH) {
      const probe = probeContractsUnder(dir, probeBudget)
      if (probe.found || probe.truncated) {
        skipped.push({
          rel: base || '.', reason: 'depth', limit: API_SCAN_MAX_DEPTH,
          probed: probe.scanned, probeFound: probe.found === true, probeSample: probe.sample || '',
          probeSampleRel: probe.sampleAbs ? path.relative(rootStr, probe.sampleAbs).replace(/\\/g, '/') : '',
        })
      } else {
        benignRegions.push({ rel: base || '.', scanned: probe.scanned })
      }
      return
    }
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const nm = String(ent.name)
      if (API_SCAN_SKIP.indexOf(nm) !== -1) continue
      const abs = path.join(dir, nm)
      const rel = base ? `${base}/${nm}` : nm
      if (ent.isDirectory()) { collect(abs, rel, depth + 1, explicit); continue }
      if (!ent.isFile()) continue
      if (API_SCAN_EXT.indexOf(path.extname(nm).toLowerCase()) === -1) continue
      addCand(rel, abs, explicit)
    }
  }
  for (const rel of API_SCAN_DIRS) {
    const abs = path.join(rootStr, rel)
    try { if (fs.statSync(abs).isDirectory()) collect(abs, rel === '.' ? '' : rel, 0, false) } catch { /* 目录不存在 */ }
  }
  for (const p of (Array.isArray(extraPaths) ? extraPaths : [])) {
    const abs = path.isAbsolute(String(p)) ? String(p) : path.join(rootStr, String(p))
    try {
      const st = fs.statSync(abs)
      if (st.isDirectory()) collect(abs, path.relative(rootStr, abs).replace(/\\/g, '/'), 0, true)
      else addCand(path.relative(rootStr, abs).replace(/\\/g, '/'), abs, true)
    } catch { /* 路径不存在 */ }
  }

  const byRel = (a, b) => (a.rel < b.rel ? -1 : (a.rel > b.rel ? 1 : 0))
  const explicitList = Array.from(cands.values()).filter((c) => c.explicit).sort(byRel)
  const defaultList = Array.from(cands.values()).filter((c) => !c.explicit).sort(byRel)
  const ordered = explicitList.concat(defaultList)

  const found = []
  let scanned = 0
  let capDropped = 0
  for (const c of ordered) {
    if (!looksLikeContract(c.abs, path.basename(c.abs))) { genericDropped.push(c.rel); continue }
    if (scanned >= API_SCAN_MAX_FILES) { capDropped += 1; continue }
    scanned += 1
    try {
      const st = fs.statSync(c.abs)
      if (!st.isFile()) { scanned -= 1; skipped.push({ rel: c.rel, reason: 'other', detail: 'not-a-file' }); continue }
      if (st.size > API_SCAN_MAX_BYTES) { skipped.push({ rel: c.rel, reason: 'oversize', size: st.size, limit: API_SCAN_MAX_BYTES }); continue }
      const text = fs.readFileSync(c.abs, 'utf8')
      const kind = classifySpec(c.rel, text)
      if (kind === 'unknown' || kind === 'generic') { scanned -= 1; genericDropped.push(c.rel); continue }
      found.push({ rel: c.rel, path: c.abs, text, kind, size: st.size })
    } catch (e) { skipped.push({ rel: c.rel, reason: 'unreadable', error: String((e && e.code) || (e && e.message) || e) }) }
  }

  const sortSkip = (a, b) => {
    const ra = normRel(a && a.rel)
    const rb = normRel(b && b.rel)
    if (ra !== rb) return ra < rb ? -1 : 1
    const sa = String((a && a.reason) || '')
    const sb = String((b && b.reason) || '')
    return sa < sb ? -1 : (sa > sb ? 1 : 0)
  }
  skipped.sort(sortSkip)
  benignRegions.sort((a, b) => (normRel(a.rel) < normRel(b.rel) ? -1 : (normRel(a.rel) > normRel(b.rel) ? 1 : 0)))
  const skippedTotal = skipped.length
  const detail = skipped.slice(0, API_SKIP_DETAIL_MAX)
  const coveredRels = found.map((f) => normRel(f.rel))
  const keptSkips = detail.filter((s) => {
    if (String((s && s.reason) || '') !== 'depth') return true
    const base = normRel(s && s.rel)
    if (base === '') return true
    return !coveredRels.some((r) => r.indexOf(`${base}/`) === 0)
  })
  const droppedByCoverage = detail.length - keptSkips.length
  const keptSkippedTotal = Math.max(keptSkips.length, skippedTotal - droppedByCoverage)
  found.skipped = keptSkips
  found.skippedTotal = keptSkippedTotal
  keptSkips.skippedTotal = keptSkippedTotal
  found.benignRegions = benignRegions
  found.droppedByCoverage = droppedByCoverage
  found.scanTruncated = capDropped > 0
  found.capDropped = capDropped
  found.candidateTotal = scanned + capDropped
  found.genericDropped = genericDropped.length
  found.genericSample = genericDropped.slice(0, 5)
  return found
}

/**
 * 把"跳过"明细折算成覆盖面口径。
 *
 * @param {Array} skipped - 跳过明细(depth/oversize/unreadable/other)。
 * @param {number} covered - 已扫描到的候选数。
 * @param {number} [skippedTotal] - 跳过记录总数(明细被截断时大于 `skipped.length`)。
 * @param {{capDropped?:number, scanTruncated?:boolean}} [opts] - 80 文件上限挤掉的候选数;
 *   由 `discoverApiSpecs().capDropped` 传入,参与 `total` 与渲染(不占明细条目)。
 */
export function apiSkipCoverage(skipped, covered, skippedTotal, opts) {
  const normRel = (s) => String(s === undefined || s === null ? '' : s).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  const seen = new Set()
  const list = []
  for (const s of (Array.isArray(skipped) ? skipped : [])) {
    if (!s || typeof s !== 'object') continue
    const key = `${normRel(s.rel)}|${String(s.reason || '')}`
    if (seen.has(key)) continue
    seen.add(key)
    list.push(s)
  }
  const isDepth = (s) => String(s.reason || '') === 'depth'
  const relOf = (s) => normRel(s.rel)
  const depthDirs = list.filter(isDepth).map((s) => relOf(s))
  const kept = list.filter((s) => !isDepth(s) || !depthDirs.some((o) => o !== relOf(s) && o.indexOf(`${relOf(s)}/`) === 0))
  const cnt = (r) => kept.filter((s) => String(s.reason || '') === r).length
  const known = cnt('oversize') + cnt('depth') + cnt('unreadable')
  const regions = cnt('depth')
  const detailCount = Array.isArray(skipped) ? skipped.length : 0
  const totalArg = (skippedTotal === undefined || skippedTotal === null)
    ? (Array.isArray(skipped) ? skipped.skippedTotal : undefined)
    : skippedTotal
  const rawTotal = (totalArg === undefined || totalArg === null || !isFinite(Number(totalArg)))
    ? detailCount
    : Math.max(detailCount, Math.floor(Number(totalArg)))
  const missingDetail = Math.max(0, rawTotal - detailCount)
  const truncated = missingDetail > 0
  const o = opts && typeof opts === 'object' ? opts : {}
  const capDropped = Math.max(0, Math.floor(Number(o.capDropped) || 0))
  const scanLimited = o.scanTruncated === true || capDropped > 0
  const coveredN = Math.max(0, Number(covered) || 0)
  return {
    covered: coveredN,
    skipped: kept.length,
    total: coveredN + kept.length + capDropped,
    files: kept.length - regions,
    regions,
    capDropped,
    scanLimited,
    exactTotal: regions === 0 && !truncated,
    reasons: { oversize: cnt('oversize'), depth: regions, unreadable: cnt('unreadable'), other: kept.length - known },
    entries: kept.map((s) => ({
      rel: String(s.rel === undefined || s.rel === null ? '' : s.rel),
      reason: String(s.reason || 'other'),
      size: typeof s.size === 'number' ? s.size : null,
      limit: typeof s.limit === 'number' ? s.limit : null,
      error: s.error ? String(s.error) : null,
      probed: typeof s.probed === 'number' ? s.probed : null,
      probeFound: s.probeFound === true,
      probeSample: s.probeSample ? String(s.probeSample) : null,
      probeSampleRel: s.probeSampleRel ? String(s.probeSampleRel) : null,
    })),
    detailMax: API_SKIP_DETAIL_MAX,
    detailCount,
    skippedTotal: rawTotal,
    missingDetail,
    truncated,
  }
}

export function apiSkipCountText(cov) {
  const c = cov && typeof cov === 'object' ? cov : {}
  // 「跳过 N 处」里要算上被 80 文件上限挤掉的候选:它们同样是"没进结论"的候选。
  const n = Math.max(0, Number(c.skipped) || 0) + Math.max(0, Number(c.capDropped) || 0)
  return c.truncated ? `≥${n}` : `${n}`
}

export function skipEntryText(s) {
  if (s.reason === 'oversize') return `${s.rel}(${fmtBytes(s.size)} > ${fmtBytes(s.limit)})`
  if (s.reason === 'depth') {
    const base = `${s.rel}(深度 > ${s.limit === null || s.limit === undefined ? API_SCAN_MAX_DEPTH : s.limit}`
    const by = s.probeFound === true
      ? `;已探到 ${String(s.probeSample || '契约形状的文件')}${s.probeSampleRel ? ` —— 直接照做: paths=["${s.probeSampleRel}"]` : ''}`
      : (s.probed ? ';未探完' : '')
    return `${base}${by})`
  }
  if (s.reason === 'unreadable') return `${s.rel}(读失败${s.error ? `:${s.error}` : ''})`
  return `${s.rel}(${s.reason})`
}

export function apiSkipBreakdown(cov) {
  const c = cov && typeof cov === 'object' ? cov : apiSkipCoverage([], 0)
  const files = Math.max(0, Number(c.files) || 0)
  const regions = Math.max(0, Number(c.regions) || 0)
  const capDropped = Math.max(0, Number(c.capDropped) || 0)
  const parts = []
  if (files > 0) parts.push(`${files} 个文件`)
  if (regions > 0) parts.push(`${regions} 棵未展开的子树`)
  if (capDropped > 0) parts.push(`${capDropped} 份候选超出扫描上限`)
  return parts.join(' + ')
}

export function apiCoverageText(cov, short) {
  const c = cov && typeof cov === 'object' ? cov : apiSkipCoverage([], 0)
  const covered = Math.max(0, Number(c.covered) || 0)
  const skipped = Math.max(0, Number(c.skipped) || 0)
  const capDropped = Math.max(0, Number(c.capDropped) || 0)
  const skipCount = skipped + capDropped
  if (c.exactTotal === undefined) return `${covered}/${Math.max(0, Number(c.total) || 0)}`
  if (skipCount === 0) return short ? `${covered}` : `${covered} 个候选(全部已扫描)`
  if (c.exactTotal) {
    const total = Math.max(1, Number(c.total) || 0)
    return short ? `${covered}/${c.total}` : `${covered}/${c.total} 个候选(${Math.round((covered / total) * 100)}%)`
  }
  if (c.truncated) {
    return short
      ? `${covered} 个候选,跳过 ${apiSkipCountText(c)} 处(明细截断)`
      : `${covered} 个已扫到的候选(另有 ${apiSkipCountText(c)} 处未扫到,子树内容未知;跳过记录共 ${c.skippedTotal} 条,其中 ${c.missingDetail} 条没有明细)`
  }
  return short
    ? `${covered} 个候选,跳过 ${skipCount} 处`
    : `${covered} 个已扫到的候选(另有 ${skipCount} 处未扫到,子树内容未知)`
}

export function apiSkipNote(cov, perGroupMax) {
  const c = cov && typeof cov === 'object' ? cov : apiSkipCoverage([], 0)
  const capDropped = Math.max(0, Number(c.capDropped) || 0)
  if (!c.skipped && capDropped === 0) return ''
  const cap = Number(perGroupMax) > 0 ? Number(perGroupMax) : 6
  const lines = []
  if (capDropped > 0) {
    // 80 文件上限是"没扫到",不是"没有":必须单独说清,否则会被读成"候选都扫过了"。
    lines.push(`⚠️ **扫描上限触发**:候选文件共 ${c.total} 个(每次最多扫 ${API_SCAN_MAX_FILES} 个),另有 ${capDropped} 份候选**没扫到** —— 本次结论**不算完整通过**。用 paths 明确指定契约目录/文件,或清空默认候选目录里的干扰文件。`)
  }
  if (c.skipped) {
    lines.push(c.exactTotal
      ? `⚠️ 有 ${c.skipped} 个候选被**跳过**:本次结论只覆盖 ${apiCoverageText(c)} —— **不算完整通过**`
      : (c.truncated
        ? `⚠️ 跳过 ${apiSkipCountText(c)} 处(${apiSkipBreakdown(c)} —— 只按**已留明细**算):本次结论只覆盖 ${apiCoverageText(c)} —— **不算完整通过**`
        : `⚠️ 跳过 ${c.skipped} 处(${apiSkipBreakdown(c)}):本次结论只覆盖 ${apiCoverageText(c)} —— **不算完整通过**`))
  }
  if (c.truncated) {
    lines.push(`  · ⚠️ **明细已截断**:本次共记下 ${c.skippedTotal} 条跳过记录(同一片区域被不同基址的扫描各记一次时会各算一条,所以**记录条数 ≥ 处数**),留痕只保留前 ${c.detailMax} 条明细;另有 ${c.missingDetail} 条**连明细都没有**(数据面 \`scanSkipped\` 是**明细**、同样没有它们 —— 它们只在计数里,别去找"全量")`)
  }
  const group = (reason, head, advice, unit) => {
    const list = c.entries.filter((s) => s.reason === reason)
    if (list.length === 0) return
    lines.push(`  · ${head} ${list.length} ${unit || '个'} —— ${advice}`)
    for (const s of list.slice(0, cap)) lines.push(`      - ${skipEntryText(s)}`)
    if (list.length > cap) lines.push(c.truncated
      ? `      - …另有 ${list.length - cap} 个同类条目(数据面字段 scanSkipped 里有这一批;**它不是全量** —— 见上面的「明细已截断」)`
      : `      - …另有 ${list.length - cap} 个同类条目(数据面字段 scanSkipped 里有全量)`)
  }
  group('oversize', `超过 ${fmtBytes(API_SCAN_MAX_BYTES)} 上限(oversize):`, '**paths 精确指路对它无效**(size 守卫对 paths 同样生效)—— 把文件拆到上限以下,或确认它不属于本项目契约并在「API 契约」小节**显式登记为未校验**')
  group('depth', `超过 ${API_SCAN_MAX_DEPTH} 层目录深度(depth):`, '**用 paths 精确指到"文件"可以把它补进结论** —— 这一条现在真的兑现了(已被 paths 覆盖的子树不再算未知:跳过记录当场消掉、verdict 跟着回升);指到它**附近(不超过 2 层)的目录**同样有效,指到更高的祖先目录仍会因深度被跳过 —— paths 是**追加**到默认候选,不是收窄。组内条目若标着"未探完",说明有界探测没走到底,只能保守留痕', '棵')
  group('unreadable', '读取失败(unreadable):', '确认编码/权限后重试;仍读不到就登记为未校验')
  group('other', '其它原因(other):', '按括号里的原因处理')
  return lines.join('\n')
}

// ── 指南 / 清单 ────────────────────────────────────────────────────────────

export function apiGuide() {
  return [
    '# API 契约:定契约先定这四件事',
    '',
    '1. **范式** —— 一次只选一个主范式:对外增删改查走 REST + OpenAPI;前端要按页面自由取数走 GraphQL;',
    '   内部服务间调用走 gRPC(强类型 + 流式);WebSocket / SSE 只做服务端推送,别拿它承载请求-响应。',
    '   消息/事件契约用 **AsyncAPI**(`asyncapi:` 根键;`api_contract action=lint` 会做结构闸,不再落进 "no_specs")。',
    '2. **信封** —— 全站固定一种成功形态与一种失败形态:成功把资源放 `data`、分页与旁路信息放 `meta`;',
    '   失败用 `application/problem+json` 的字段族(`type` / `title` / `status` / `code` / `detail` / `details`)。',
    '   其中 `code` 是**业务码**:稳定、可枚举、不随文案改动 —— 它是唯一能被 SDK 与告警引用的东西。',
    '3. **版本策略** —— 发第一个版本之前定死并写进文档,三选一不要混用:URL 前缀(`/v1/...`,最直白、最适合对外);',
    '   媒体类型协商(`Accept` 里带版本,最"正确"但最难排查);查询参数(`?version=1`,最省事也最容易被漏掉)。',
    '4. **错误码表** —— HTTP 状态码表达"这一类请求出了什么问题",业务码表达"具体违反哪条规则",两套并存。',
    '   每个业务码都要能回答:调用方看到它该改参数、换凭据、退避重试,还是根本别重试。',
    '',
    '## 接下来',
    '- 取模板:`api_contract action=template kind=openapi|graphql|proto|ratelimit|security`(回全文,由你用 write 落到 ' + API_SPEC_DIR + ')',
    '- 自检:`api_contract action=lint`(ERROR 必须为 0 **且 verdict 必须是 `pass`** 才准写进「API 契约」小节 —— `no_specs` / `pass_with_skips` 都不算通过)',
    '- 核对:`api_contract action=checklist`(④ 质检按它逐条核)',
    '- 规范全文:`skill name=' + API_SKILL_NAME + '`(选型、建模、演进、幂等与并发,以及五份参考件)',
  ].join('\n')
}

export function apiChecklist() {
  return [
    '# API 契约质量清单(逐条给结论,别写"已检查")',
    '',
    '## 判据(四条 —— 缺一条就不算核对过,别用其中一条代替另外三条)',
    '- [ ] ① **结构性自检**:`api_contract action=lint` = ERROR 0 **且** verdict=`pass`(解析 + 严格重复键 + 版本一致性都在这一条里;`pass_with_skips` / `no_specs` 都不算通过)',
    '- [ ] ② **独立解析器复核**(插件之外的第二个解析器跑一遍):如 PyYAML `safe_load` + 自定义 Loader 让**重复映射键抛错** —— 插件自己的解析器与它同源,**不能自己证自己**',
    '- [ ] ③ **示例值对库实跑**:契约里每一个 example / 聚合数字,都要有一条**可复算命令 + 采集时刻**;lint **完全不校验**示例与真实数据的一致性,别把"看起来合理"当已核对',
    '- [ ] ④ **人工审查(语义)**:lint 抓不住的三类 —— 版本号与关键字是否自洽(**3.1 不许用 `nullable:`**)、审批/终态是否写死、写端点是否都有幂等键',
    '',
    '## 契约本身',
    '- [ ] 路径用名词复数,动作交给 HTTP 方法(没有 /getXxx、/createXxx 这类)',
    '- [ ] 状态流转建模成子资源,而不是一个"什么都能改"的通用 PATCH',
    '- [ ] 标识符对外后不复用;命名风格(大小写)在一个契约里统一',
    '- [ ] 成功与失败各一种固定形态(失败用 application/problem+json 字段族)',
    '- [ ] 业务码稳定、可枚举、可进 SDK,且每个都能回答"调用方看到它该做什么"',
    '- [ ] 字段级错误进 details,而不是把原因塞进一句 message',
    '- [ ] 每个列表端点都有分页(默认上限 + 不透明游标 + hasMore / nextPageToken)',
    '- [ ] 鉴权与授权分开写明(谁能调 + 谁能碰哪一条,含对象级校验、越权回 404)',
    '- [ ] 限流档位、取键策略与 X-RateLimit-* / Retry-After 响应头已定义',
    '- [ ] 版本策略三选一写死(URL / 媒体类型 / 查询参数),弃用带 Deprecation 与下线日期',
    '- [ ] CORS 白名单制;带凭据时不允许通配来源',
    '- [ ] 所有非幂等方法都有 Idempotency-Key,且同键异体回 409',
    '- [ ] 并发编辑有乐观锁(版本号回传,不匹配回 409 而不是静默覆盖)',
    '- [ ] 每种请求/响应都有示例(**且示例对库跑过 —— 见判据 ③**)',
    '',
    '## 落地核对(④ 质检)',
    '- [ ] `api_contract action=lint` 结果为 ERROR 0 **且 verdict=`pass`**(覆盖面 `M/M`;`pass_with_skips` = 有候选被跳过,要按留痕逐类处理或显式登记为未校验)',
    '- [ ] 实现与 spec 逐条对齐:路径 / 方法 / 字段名与类型 / 状态码 / 错误码',
    '- [ ] 分页参数与响应结构实现一致(别只在 spec 里好看)',
    '- [ ] 鉴权与限流真的生效(不是只写在文档里)',
    '- [ ] 破坏性变更走版本化 + 弃用头 + 下线期,并登记 contractRevision',
    '- [ ] **每条关键断言都能回答"它在什么条件下会失败"**(答不出来的就是**空真断言":看着很硬,实际恒真,对目标 bug 零鉴别力)',
    '- [ ] **断言锚在口径上,不锚在某个具体数值上**(同值不同因;值对不等于口径对)',
    '- [ ] **涉及"第 N 期 / 第 K 个月"的用例,期号必须由业务基准字段推算**,**禁止**从"历史里有几行 / 排第几 / 实现里怎么算"反推;旧用例与旧实现**朝同一个错误方向写**时,加强断言只会把错误固化得更牢',
    '- [ ] **凡修掉一条被判定为"恒真/弱"的断言,必须同时交一份故障注入自检**(`mock.patch` 注入已知 bug + 断言"坏世界里这条断言确实 FAIL"),否则可能只是把恒真式换了个写法',
  ].join('\n')
}

// ── GraphQL 入口判定(单文件 / 整批) ─────────────────────────────────────────

/**
 * 这份 GraphQL 文本里有没有 Query 入口?
 *
 * 两种合法写法都要认(`lintGraphql` 的 fix 文案同时给出这两条出路):
 *   · `type Query { … }`
 *   · `schema { query: RootQuery }`
 *
 * ⚠️ 与 `hasGraphqlAnyRoot` 的分工:本函数判**单个文件**;`hasGraphqlAnyRoot` 判
 * **整批 GQL 文件**,用于多文件 schema 场景 —— 拆成 `schema.graphql` + `user.graphql`
 * 时,单个文件里没有 `type Query` 是**正常**的,只有整批都没有才该报 `graphql-query`。
 */
export function hasGraphqlQueryRoot(t) {
  const s = String(t === undefined || t === null ? '' : t)
  if (/^\s*type\s+Query\b/m.test(s)) return true
  if (/^\s*schema\s*\{[\s\S]*?\bquery\s*:/m.test(s)) return true
  return false
}

/**
 * 这一批 GQL 文本里,有没有**任何一处**提供 Query 入口?
 * 判据比单文件宽一档:`extend type Query` 也算(多文件 schema 里入口常被 extend 补齐)。
 */
export function hasGraphqlAnyRoot(t) {
  const s = String(t === undefined || t === null ? '' : t)
  if (hasGraphqlQueryRoot(s)) return true
  if (/^\s*extend\s+type\s+Query\b/m.test(s)) return true
  return false
}
