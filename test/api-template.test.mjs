/**
 * WP-04 / WP-03(A-05):api_contract action=template 的写覆盖保护与只读 fail-closed。
 *
 * 修复口径(B-06):
 *   · 目标已存在 → 默认**拒绝**(status='exists'),不覆盖手写 spec;
 *   · force=true → 先把旧文件备份到 docs/api/.backup/<name>.<ts> 再覆盖,回执给 backupPath;
 *   · 只读调用者 / 只读判定抛错 → 一律不代写(fail-closed)。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createApiTool } from '../lib/api-tool.js'

function tmpRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wf-api-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 只实现 api-tool 模板分支用到的 rt 面;readMaybe/writeWorkspace 落真实临时目录。 */
function fakeRt(root, overrides = {}) {
  const writes = []
  const slot = { apiLint: null, stats: {}, ledger: [] }
  const rt = {
    name: 'dsh-dev-workflow',
    version: '0.0.0-test',
    versionState: () => ({ mismatch: false, unverifiable: false }),
    gate: { resolveRoot: () => root, gateStateOf: () => 'file' },
    resolveProfile: () => ({ profile: { id: 'standard' }, unknown: '', ids: ['standard'] }),
    skills: {
      readApiSkill: () => ({ file: 'x' }),
      visibilityForCwd: () => ({ apiVisible: true, active: true }),
      apiSkillView: () => ({ text: '' }),
      modes: { api: { mode: 'on' } },
    },
    store: { slotOf: () => slot, save: () => true },
    save: () => true,
    bumpStat: () => {},
    roles: { callerReadonly: () => ({ readonly: false }) },
    readMaybe: (rel) => {
      const p = path.join(root, rel)
      try {
        const buf = fs.readFileSync(p)
        return { exists: true, text: buf.toString('utf8'), size: buf.length, path: p, error: '', missing: false, unreadable: false }
      } catch (e) {
        const missing = e && e.code === 'ENOENT'
        return { exists: false, text: null, size: 0, path: p, error: missing ? '' : 'EACCES', missing, unreadable: !missing }
      }
    },
    writeWorkspace: async (r, rel, text) => {
      writes.push({ root: r, rel, text })
      const p = path.join(r, rel)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, text)
      return { ok: true, bytes: Buffer.byteLength(text) }
    },
  }
  return { rt: Object.assign(rt, overrides), writes, slot }
}

const SPEC_REL = path.join('docs', 'api', 'openapi.yaml')

test('B-06: 目标已存在 → 默认拒绝,不覆盖手写 spec', async (t) => {
  const root = tmpRoot(t)
  const specPath = path.join(root, SPEC_REL)
  fs.mkdirSync(path.dirname(specPath), { recursive: true })
  fs.writeFileSync(specPath, 'openapi: 3.1.0\n# 手写契约,别动\n')
  const { rt, writes } = fakeRt(root)
  const api = createApiTool({ rt })

  const res = await api.tool.execute({ action: 'template', kind: 'openapi' })
  assert.equal(res.status, 'exists')
  assert.equal(res.written, false)
  assert.equal(writes.length, 0, '默认不得写盘')
  assert.equal(fs.readFileSync(specPath, 'utf8'), 'openapi: 3.1.0\n# 手写契约,别动\n')
  assert.match(String(res.note), /已存在|不覆盖/)
  assert.ok(Array.isArray(res.nextActions) && res.nextActions.length > 0, '必须给出可执行的出路')
  assert.match(String(api.renderApi(res)[0].text), /已存在/)
})

test('B-06: force=true → 先备份旧文件再覆盖,回执带 backupPath', async (t) => {
  const root = tmpRoot(t)
  const specPath = path.join(root, SPEC_REL)
  fs.mkdirSync(path.dirname(specPath), { recursive: true })
  const oldText = 'openapi: 3.1.0\n# 手写契约,别动\n'
  fs.writeFileSync(specPath, oldText)
  const { rt, writes } = fakeRt(root)
  const api = createApiTool({ rt })

  const res = await api.tool.execute({ action: 'template', kind: 'openapi', force: true })
  assert.equal(res.status, 'ok')
  assert.equal(res.written, true)
  assert.ok(res.backupPath, 'force 覆盖必须回 backupPath')
  assert.match(String(res.backupPath), /\.backup/)
  assert.equal(fs.readFileSync(res.backupPath, 'utf8'), oldText, '备份内容必须是旧文件原文')

  const nowText = fs.readFileSync(specPath, 'utf8')
  assert.notEqual(nowText, oldText, '目标已被新模板覆盖')
  assert.match(nowText, /openapi/)
  assert.equal(writes.filter((w) => /\.backup/.test(w.rel)).length, 1)
})

test('B-06: 目标不存在 → 正常写盘(不回退全文)', async (t) => {
  const root = tmpRoot(t)
  const { rt, writes } = fakeRt(root)
  const api = createApiTool({ rt })
  const res = await api.tool.execute({ action: 'template', kind: 'openapi' })
  assert.equal(res.status, 'ok')
  assert.equal(res.written, true)
  assert.equal(res.documentText, undefined)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].rel, 'docs/api/openapi.yaml')
  assert.ok(fs.existsSync(path.join(root, SPEC_REL)))
})

test('A-05: callerReadonly 抛错 → 按只读处理(fail-closed),不写盘', async (t) => {
  const root = tmpRoot(t)
  const { rt, writes } = fakeRt(root, {
    roles: { callerReadonly: () => { throw new Error('lstat failed') } },
  })
  const api = createApiTool({ rt })
  const res = await api.tool.execute({ action: 'template', kind: 'openapi' })
  assert.equal(res.written, false)
  assert.equal(writes.length, 0, '无法确定调用者权限时绝不代写')
  assert.match(String(res.writeError), /READONLY_CALLER|只读/)
})

test('B-06: 只读调用者 + 目标已存在 → 拒绝覆盖,也不回全文兜底', async (t) => {
  const root = tmpRoot(t)
  const specPath = path.join(root, SPEC_REL)
  fs.mkdirSync(path.dirname(specPath), { recursive: true })
  fs.writeFileSync(specPath, 'openapi: 3.1.0\n# 手写契约\n')
  const { rt, writes } = fakeRt(root, { roles: { callerReadonly: () => ({ readonly: true }) } })
  const api = createApiTool({ rt })
  const res = await api.tool.execute({ action: 'template', kind: 'openapi' })
  assert.equal(res.status, 'exists')
  assert.equal(res.written, false)
  assert.equal(writes.length, 0)
  assert.equal(fs.readFileSync(specPath, 'utf8'), 'openapi: 3.1.0\n# 手写契约\n')
})
