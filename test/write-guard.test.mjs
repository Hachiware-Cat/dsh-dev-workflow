/**
 * lib/write-guard.js 单测(0.3.1 / D-26:L1 运行期写守卫 + 单写者租约)。
 *
 * 纯函数,不碰真实工作区/宿主;重点覆盖:
 *   · 例外(docs/workflow/**、AGENTS.md、.active)始终放行;
 *   · scope 前缀重叠口径(相等 / 目录前缀;`src/apix` 不算在 `src/api` 内);
 *   · 空 scope / scope 外 / 租约忙:enforce 拒绝、warn 只告警;
 *   · 无绑定(主会话)不受作用域限制,但越出 root 仍拒;
 *   · 自己持有/过期租约 → 允许并刷新;TTL 可覆盖;
 *   · 拒绝错误带 code=WRITE_SCOPE_DENIED 且消息含允许范围/租约/如何改。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import {
  activeWriteLease,
  DEFAULT_WRITE_LEASE_TTL_MS,
  guardDecision,
  leaseExpiresAtMs,
  normalizeRelPath,
  normalizeScopeList,
  resolveWriteTarget,
  scopeAllows,
  writeGuardError,
  writeGuardException,
  WRITE_LEASE_TTL_MS,
  WRITE_TOOL_NAMES,
} from '../lib/write-guard.js'
import { makeTS } from '../lib/utils.js'

const ROOT = path.resolve('wf-fake-root')
const NOW = new Date('2026-12-02T10:00:00').getTime()
const nowTs = (deltaMs = 0) => makeTS(NOW + deltaMs)

function baseInput(over = {}) {
  return Object.assign({
    mode: 'enforce',
    now: NOW,
    role: 'be',
    agentId: 'agent-be',
    hasRoleBinding: true,
    taskScopes: ['src/be'],
    relPath: 'src/be/index.js',
    outside: false,
    pathKnown: true,
    ttlMs: undefined,
    leaseNow: null,
    toolName: 'write',
    root: ROOT,
  }, over)
}

/* ── 路径 / scope 基础件 ───────────────────────────────────────────────────── */

test('write-guard:只拦 write/edit(工具名常量)', () => {
  assert.deepEqual(WRITE_TOOL_NAMES, ['write', 'edit'])
  assert.equal(DEFAULT_WRITE_LEASE_TTL_MS, 15 * 60 * 1000)
})

test('normalizeRelPath/normalizeScopeList:反斜杠、./、尾斜杠、空项', () => {
  assert.equal(normalizeRelPath('.\\src\\api\\'), 'src/api')
  assert.equal(normalizeRelPath('./src//api///'), 'src/api') // 合并重复分隔符
  assert.deepEqual(normalizeScopeList(['src\\be', './src/be/', '', '.', 'src/be']), ['src/be'])
})

test('resolveWriteTarget:file_path/path 都认;resolve 后越出 root 标 outside', () => {
  const inside = resolveWriteTarget({ toolName: 'write', root: ROOT, args: { file_path: path.join(ROOT, 'src', 'be', 'a.js') } })
  assert.equal(inside.known, true)
  assert.equal(inside.outside, false)
  assert.equal(inside.relPath, 'src/be/a.js')

  const alt = resolveWriteTarget({ toolName: 'edit', root: ROOT, args: { path: 'src/web/b.ts' } })
  assert.equal(alt.relPath, 'src/web/b.ts')
  assert.equal(alt.outside, false)

  const up = resolveWriteTarget({ toolName: 'write', root: ROOT, args: { file_path: '../outside.txt' } })
  assert.equal(up.outside, true)

  const absOut = resolveWriteTarget({ toolName: 'write', root: ROOT, args: { file_path: path.join(ROOT, '..', 'x.txt') } })
  assert.equal(absOut.outside, true)

  // 拿不到路径 / 拿不到 root:known=false,交给 guard 按"无法判定"只告警
  assert.equal(resolveWriteTarget({ toolName: 'write', root: ROOT, args: {} }).known, false)
  assert.equal(resolveWriteTarget({ toolName: 'write', root: '', args: { file_path: 'a.js' } }).noRoot, true)
})

test('scopeAllows:相等或 scope+"/" 前缀;src/apix 不算 src/api;空 scope 不放行', () => {
  assert.equal(scopeAllows(['src/api'], 'src/api'), true)
  assert.equal(scopeAllows(['src/api'], 'src/api/v2/x.js'), true)
  assert.equal(scopeAllows(['src/api'], 'src/apix/x.js'), false)
  assert.equal(scopeAllows([], 'src/api/x.js'), false)
  assert.equal(scopeAllows([''], 'src/api/x.js'), false)
  assert.equal(scopeAllows(['src\\api\\'], 'src/api/x.js'), true)
})

test('writeGuardException:docs/workflow/**、AGENTS.md、.active', () => {
  assert.equal(writeGuardException('docs/workflow/.active'), 'docs/workflow/**')
  assert.equal(writeGuardException('docs/workflow/流程状态.md'), 'docs/workflow/**')
  assert.equal(writeGuardException('AGENTS.md'), 'AGENTS.md')
  assert.equal(writeGuardException('.active'), '.active')
  assert.equal(writeGuardException('src/AGENTS.md'), '')
  assert.equal(writeGuardException('src/x.js'), '')
})

/* ── 例外 / 越界 / 主会话 ──────────────────────────────────────────────────── */

test('例外始终放行:enforce + 空 scope + 忙租约也不拦(状态文档/台账必须能写)', () => {
  for (const relPath of ['docs/workflow/流程状态.md', 'docs/workflow/.active', 'AGENTS.md', '.active']) {
    const d = guardDecision(baseInput({
      relPath,
      taskScopes: [],
      leaseNow: { role: 'fe', agentId: 'x', at: nowTs(-1000), expiresAt: nowTs(60000) },
    }))
    assert.equal(d.allow, true, relPath)
    assert.equal(d.reason, 'exception', relPath)
    assert.ok(d.exception !== '', relPath)
    assert.equal(d.leaseAction, 'none', '例外不参与单写者竞争')
  }
})

test('越出项目根:即使 warn / 无绑定也拒绝(outside_root,code=WRITE_SCOPE_DENIED)', () => {
  for (const input of [
    baseInput({ mode: 'warn', relPath: '../evil.js', outside: true }),
    baseInput({ mode: 'enforce', role: '', hasRoleBinding: false, relPath: '../evil.js', outside: true }),
  ]) {
    const d = guardDecision(input)
    assert.equal(d.allow, false)
    assert.equal(d.reason, 'outside_root')
    assert.equal(d.code, 'WRITE_SCOPE_DENIED')
    assert.match(d.message, /越出了项目根/)
  }
})

test('无角色绑定(主会话):不受 scope/租约限制,不取租约', () => {
  const d = guardDecision(baseInput({
    role: '', hasRoleBinding: false, taskScopes: [], relPath: 'src/anything.js',
    leaseNow: { role: 'fe', agentId: 'x', at: nowTs(-1000), expiresAt: nowTs(60000) },
  }))
  assert.equal(d.allow, true)
  assert.equal(d.reason, 'main_session')
  assert.equal(d.leaseAction, 'none')
})

/* ── scope 判定:enforce vs warn ──────────────────────────────────────────── */

test('enforce:空 writeScopes → 拒绝 no_write_scope;消息含"如何改/租约"', () => {
  const d = guardDecision(baseInput({ mode: 'enforce', taskScopes: [] }))
  assert.equal(d.allow, false)
  assert.equal(d.reason, 'no_write_scope')
  assert.equal(d.code, 'WRITE_SCOPE_DENIED')
  assert.match(d.message, /没有 writeScopes/)
  assert.match(d.message, /当前租约/)
  assert.match(d.message, /如何改/)
  assert.match(d.message, /writeScopes=/)
})

test('warn:空 writeScopes → 放行但带 warning(不拒绝)', () => {
  const d = guardDecision(baseInput({ mode: 'warn', taskScopes: [] }))
  assert.equal(d.allow, true)
  assert.equal(d.reason, 'no_write_scope')
  assert.match(d.warning, /没有 writeScopes/)
  assert.match(d.warning, /warn/)
  assert.equal(d.code, '')
})

test('enforce:路径不在 scope → 拒绝 write_scope_denied;消息给允许范围', () => {
  const d = guardDecision(baseInput({ mode: 'enforce', taskScopes: ['src/be'], relPath: 'src/web/x.js' }))
  assert.equal(d.allow, false)
  assert.equal(d.reason, 'write_scope_denied')
  assert.equal(d.code, 'WRITE_SCOPE_DENIED')
  assert.match(d.message, /\[src\/be\]/)
  assert.match(d.message, /src\/web\/x\.js/)
})

test('warn:路径不在 scope → 放行但带 warning', () => {
  const d = guardDecision(baseInput({ mode: 'warn', taskScopes: ['src/be'], relPath: 'src/web/x.js' }))
  assert.equal(d.allow, true)
  assert.equal(d.reason, 'write_scope_denied')
  assert.match(d.warning, /不在 writeScopes/)
  assert.equal(d.code, '')
})

test('enforce:scope 内 → 允许并刷新租约 {role,agentId,at,expiresAt}', () => {
  const d = guardDecision(baseInput({ mode: 'enforce', taskScopes: ['src/be'], relPath: 'src/be/a.js' }))
  assert.equal(d.allow, true)
  assert.equal(d.reason, 'allowed')
  assert.equal(d.leaseAction, 'refresh')
  assert.equal(d.lease.role, 'be')
  assert.equal(d.lease.agentId, 'agent-be')
  assert.equal(d.lease.at, makeTS(NOW))
  assert.equal(leaseExpiresAtMs(d.lease), NOW + DEFAULT_WRITE_LEASE_TTL_MS)
})

test('TTL 可覆盖:ttlMs=60000 → 60 秒后过期', () => {
  const d = guardDecision(baseInput({ taskScopes: ['src/be'], ttlMs: 60000 }))
  assert.equal(leaseExpiresAtMs(d.lease), NOW + 60000)
})

/* ── 租约:自己持有 / 忙 / 过期 ───────────────────────────────────────────── */

test('自己持有租约 → 允许并刷新;agentId 会更新', () => {
  const d = guardDecision(baseInput({
    taskScopes: ['src/be'],
    leaseNow: { role: 'be', agentId: 'old-agent', at: nowTs(-60000), expiresAt: nowTs(30000) },
  }))
  assert.equal(d.allow, true)
  assert.equal(d.leaseAction, 'refresh')
  assert.equal(d.lease.agentId, 'agent-be')
  assert.equal(leaseExpiresAtMs(d.lease), NOW + DEFAULT_WRITE_LEASE_TTL_MS)
})

test('enforce:租约被别的角色持有且未过期 → 拒绝 write_lease_busy(不抢租约)', () => {
  const busy = { role: 'fe', agentId: 'agent-fe', at: nowTs(-1000), expiresAt: nowTs(60000) }
  const d = guardDecision(baseInput({ taskScopes: ['src/be'], leaseNow: busy }))
  assert.equal(d.allow, false)
  assert.equal(d.reason, 'write_lease_busy')
  assert.equal(d.code, 'WRITE_SCOPE_DENIED')
  assert.match(d.message, /@fe/)
  assert.match(d.message, /单写者租约/)
  assert.equal(d.lease.role, 'fe', '拒绝时回执里保留当前租约,便于复核')
})

test('warn:租约忙 → 放行但不改租约(leaseAction=none,owner 不变)', () => {
  const busy = { role: 'fe', agentId: 'agent-fe', at: nowTs(-1000), expiresAt: nowTs(60000) }
  const d = guardDecision(baseInput({ mode: 'warn', taskScopes: ['src/be'], leaseNow: busy }))
  assert.equal(d.allow, true)
  assert.equal(d.reason, 'write_lease_busy')
  assert.match(d.warning, /@fe/)
  assert.equal(d.leaseAction, 'none')
  assert.equal(d.lease.role, 'fe')
})

test('过期租约视为无租约:允许并刷新', () => {
  const expired = { role: 'fe', agentId: 'agent-fe', at: nowTs(-120000), expiresAt: nowTs(-1) }
  assert.equal(activeWriteLease(expired, NOW), null)
  const d = guardDecision(baseInput({ taskScopes: ['src/be'], leaseNow: expired }))
  assert.equal(d.allow, true)
  assert.equal(d.leaseAction, 'refresh')
  assert.equal(d.lease.role, 'be')
})

test('activeWriteLease:坏形状/无 role/无 expiresAt → null;数字 expiresAt 兼容', () => {
  assert.equal(activeWriteLease(null, NOW), null)
  assert.equal(activeWriteLease({}, NOW), null)
  assert.equal(activeWriteLease({ role: 'be' }, NOW), null)
  assert.equal(activeWriteLease({ role: '', expiresAt: nowTs(60000) }, NOW), null)
  assert.equal(activeWriteLease({ role: 'be', expiresAt: NOW + 60000 }, NOW).role, 'be')
})

/* ── 路径未知 / 错误对象 ───────────────────────────────────────────────────── */

test('路径未知:只告警放行,不凭未知路径拒绝', () => {
  const d = guardDecision(baseInput({ mode: 'enforce', pathKnown: false, relPath: '' }))
  assert.equal(d.allow, true)
  assert.equal(d.reason, 'path_unknown')
  assert.match(d.warning, /无法.*确定目标路径/)
})

test('writeGuardError:code=WRITE_SCOPE_DENIED,writeGuard 带现场(候选租约/范围)', () => {
  const d = guardDecision(baseInput({ mode: 'enforce', taskScopes: [], relPath: 'src/x.js' }))
  const err = writeGuardError(d)
  assert.equal(err.code, 'WRITE_SCOPE_DENIED')
  assert.match(String(err.message), /写作用域拒绝/)
  assert.equal(err.writeGuard.reason, 'no_write_scope')
  assert.deepEqual(err.writeGuard.scopes, [])
  assert.equal(err.writeGuard.relPath, 'src/x.js')
})
