/**
 * write.js 单测:工作区直写的**边界与回落**。
 *
 * 关键约束:
 *   · 只允许写项目根之内(`../` / 绝对路径越界都拒绝);
 *   · 没有 fs/sandboxPolicy/actor 时**不冒充成功**,返回可读 code 让调用方回全文;
 *   · 有 fs 时按 `resolve → (write-intent) → writeText(policy)` 走,policy 由 session 解析。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { containedPath, createWorkspaceWriter } from '../lib/write.js'

test('containedPath:根内通过,越界拒绝', () => {
  assert.equal(containedPath('F:/proj', 'docs/workflow/流程状态.md').ok, true)
  assert.equal(containedPath('F:/proj', '../secret.md').ok, false)
  assert.equal(containedPath('F:/proj', 'docs/../../secret.md').ok, false)
  assert.equal(containedPath('F:/proj', 'C:/Windows/win.ini').ok, false)
  assert.equal(containedPath('F:/proj', '').ok, false)
})

test('writer:没有 fs 服务 → FS_UNAVAILABLE,不谎报成功', async () => {
  const w = createWorkspaceWriter({ ctx: { get: () => null } })
  const res = await w('F:/proj', 'docs/workflow/流程状态.md', 'x', { agent: { id: 'a', session: {} } })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'FS_UNAVAILABLE')
})

test('writer:没有 actor → NO_ACTOR(审批/sandbox 需要 actor)', async () => {
  const w = createWorkspaceWriter({
    ctx: {
      get: (n) => (n === 'fs' ? { resolve: async () => ({}), writeText: async () => ({}) } : null),
    },
  })
  const res = await w('F:/proj', 'docs/workflow/流程状态.md', 'x', {})
  assert.equal(res.ok, false)
  assert.equal(res.code, 'NO_ACTOR')
})

test('writer:走 resolve → writeText 并带上 session 解析的 sandboxPolicy', async () => {
  const calls = { resolve: [], writeText: [], policy: 0, intent: 0 }
  const target = { targetKey: 't1' }
  const session = { header: { cwd: 'F:/proj' } }
  const ctx = {
    get: (n) => {
      if (n === 'fs') {
        return {
          async resolve(p, opts) { calls.resolve.push({ p, opts }); return target },
          async writeText(t, text, intent, signal, policy) {
            calls.writeText.push({ t, text, intent, signal, policy })
            return { version: 'v1' }
          },
        }
      }
      if (n === 'sandboxPolicy') {
        return { resolve(req) { calls.policy += 1; return { mode: 'workspace-write', session: req.session } } }
      }
      return null
    },
    waterfall: async (name, t, actor, next) => { calls.intent += 1; return next() },
  }
  const w = createWorkspaceWriter({ ctx })
  const res = await w('F:/proj', 'docs/workflow/流程状态.md', '# 状态', { agent: { id: 'a', session }, signal: new AbortController().signal })
  assert.equal(res.ok, true)
  assert.equal(calls.resolve.length, 1)
  assert.equal(calls.writeText.length, 1)
  assert.equal(calls.writeText[0].text, '# 状态')
  assert.equal(calls.writeText[0].policy.mode, 'workspace-write')
  assert.equal(calls.intent, 1)
  assert.equal(calls.policy, 1)
})
