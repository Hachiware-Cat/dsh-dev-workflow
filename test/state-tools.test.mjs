/**
 * state-tools.js 回归测试:.active 保留既有键、requirementApproval 参数校验、
 * 写盘失败回执、progress 截断、版本自证、gate 来源、doc_unreadable 文案。
 * 用注入的假工作区/假 store,不触碰真实文件系统与 ~/.dsh。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createGate } from '../lib/gate.js'
import { createStateTools, LIMITS, activeSuggestion } from '../lib/state-tools.js'
import { normalizeSlot, createStore } from '../lib/store.js'
import { sha256Hex, canonicalRoot } from '../lib/utils.js'

const ACTIVE_REL = 'docs/workflow/.active'
const STATE_REL = 'docs/workflow/流程状态.md'
const REQ_REL = 'docs/workflow/项目经理.md'
/** 假工作区根:工具内部会过 canonicalRoot,断言里也用同一个值,避免依赖当前盘符。 */
const ROOT = canonicalRoot('/proj')

/**
 * 0.2.0 起五个旧名分工具已删除:测试只经唯一入口 `workflow_state(action=...)` 调用。
 * `call(tools, 'save', args, exec)` ≡ `tools.workflowStateTool.execute({action:'save', ...args}, exec)`。
 */
function call(tools, action, args, exec) {
  return tools.workflowStateTool.execute(Object.assign({}, args || {}, { action }), exec)
}

/** 建一套最小 rt(只覆盖 state-tools 会碰的依赖面)。 */
function makeRt(opts = {}) {
  const files = Object.assign({}, opts.files || {})
  const errors = Object.assign({}, opts.errors || {})
  const slot = Object.assign({
    project: '/proj', profile: 'standard', stateName: '',
    roleAgents: {}, subagentNames: {}, enteredRoles: {}, coord: null,
    ledger: [], ledgerSeq: 0, ledgerDropped: 0, arbitration: [], arbitrationDropped: 0,
    requirement: null, requirementHistory: [], contractLint: null, apiLint: null,
    stats: {
      relayCalls: 0, spawns: 0, deliveries: 0, deliveryFailures: 0, duplicates: 0,
      busyMerged: 0, limitTrips: 0, deadlocks: 0, lastError: '',
    },
    createdAt: '2026-01-01 00:00:00', lastSeenAt: '', lastRootOkAt: '',
  }, opts.slot || {})
  const readMaybe = (rel) => {
    const key = String(rel).replace(/\\/g, '/')
    if (errors[key]) return { exists: false, text: null, size: 0, path: key, error: errors[key] }
    if (!(key in files)) return { exists: false, text: null, size: 0, path: key }
    const text = files[key]
    return { exists: true, text, size: Buffer.byteLength(text, 'utf8'), path: key }
  }
  const profile = {
    id: 'standard', coordinator: 'pm',
    roles: [{ id: 'pm' }, { id: 'arch' }, { id: 'be' }, { id: 'qa', readonly: true }],
    state: { file: STATE_REL, ledger: 'docs/workflow/协作台账.md' },
    requirementFile: REQ_REL,
  }
  const activeProjects = {}
  for (const k of Object.keys(opts.activeProjects || {})) activeProjects[canonicalRoot(k)] = opts.activeProjects[k]
  const store = {
    state: { projects: {}, activeProjects, presetSuppressed: {}, activeProfiles: {} },
    health: { error: opts.storeError || '' },
    slotOf(root) { store.state.projects[canonicalRoot(root)] = slot; return slot },
    pushLedger(s, row) {
      s.ledgerSeq = (s.ledgerSeq || 0) + 1
      s.ledger.push(Object.assign({ seq: s.ledgerSeq }, row))
      return s.ledger[s.ledger.length - 1]
    },
  }
  const gate = createGate({
    readMaybe,
    cwdOf: () => '',
    rootOfRoleAgent: () => '',
    workspaceRoot: () => '/proj',
  })
  const rt = {
    name: 'dsh-dev-workflow',
    version: '0.0.3-test',
    gate, store, readMaybe, profile,
    resolveProfile: () => ({ profile, unknown: '' }),
    reqMode: () => ({ mode: 'enforce', raw: '', known: true }),
    save: () => (opts.saveResult === undefined ? true : opts.saveResult),
    bumpStat: () => {},
    activity: {},
    roles: { roleSlotOfAgent: () => null, callerReadonly: () => ({ readonly: false, role: '' }) },
    parentOf: () => null,
    askUserEvidence: () => ({ seen: false, match: '' }),
    presetAutoPayload: () => ({ view: '' }),
    skills: { roleSkillsView: () => ({ text: '' }), apiSkillView: () => ({ text: '' }) },
    versionState: () => ({ loaded: '0.0.3-test', disk: '0.9.9-disk', mismatch: true, unverifiable: false }),
    relayCoordinator: undefined,
  }
  return { rt, files, errors, store, slot, gate, profile }
}

const baseStateDoc = [
  '# 流程状态',
  '',
  '## 当前进度',
  '- 已完成:项目经理 ✅',
  '',
  '## 需求确认',
  '- ⏳ 未登记',
  '',
  '## 待办',
  '- [ ] 做点事',
  '',
].join('\n')

test('activeSuggestion:保留注释/未知键/profile/approval,换掉旧 stateName', () => {
  const cur = ['# 这是注释', 'profile=mini', 'approval=skip', 'stateName=old', 'custom=1'].join('\n')
  const out = activeSuggestion(cur, 'newflow')
  assert.equal(out.split('\n')[0], 'active')
  assert.match(out, /^# 这是注释$/m)
  assert.match(out, /^profile=mini$/m)
  assert.match(out, /^approval=skip$/m)
  assert.match(out, /^custom=1$/m)
  assert.match(out, /^stateName=newflow$/m)
  assert.equal(/stateName=old/.test(out), false)
})

test('B-02: activeSuggestion 遇到 off 保留 off,绝不静默改成 active', () => {
  const out = activeSuggestion('off\nprofile=mini\nstateName=old\n', 'newflow')
  assert.match(out, /^off$/m)
  assert.equal(/^active$/m.test(out), false)
  assert.match(out, /^profile=mini$/m)
  assert.match(out, /^stateName=newflow$/m)
  // 显式解除(仅 use force 走这里)才换成 active
  const forced = activeSuggestion('off\nprofile=mini\n', 'newflow', { clearOff: true })
  assert.match(forced, /^active$/m)
  assert.equal(/^off$/m.test(forced), false)
})

test('workflow_state action=use:重写 .active 时保留既有其它行', async () => {
  const { rt } = makeRt({
    files: { [ACTIVE_REL]: '# 注释行\nprofile=mini\napproval=skip\nunknown=1\nstateName=old\n' },
  })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'use', { root: '/proj', stateName: 'newflow' }, {})
  const body = String(res.documentText).split('\n').filter((l) => !/^-----(BEGIN|END)/.test(l)).join('\n')
  assert.equal(res.writeTo, ACTIVE_REL)
  assert.match(body, /^# 注释行$/m)
  assert.match(body, /^profile=mini$/m)
  assert.match(body, /^approval=skip$/m)
  assert.match(body, /^unknown=1$/m)
  assert.match(body, /^stateName=newflow$/m)
  assert.equal(/stateName=old/.test(body), false)
  assert.ok(res.versions && res.versions.mismatch === true)
})

test('requirementApproval:{} 视为无效参数,不登记', async () => {
  const { rt, store, slot } = makeRt({ files: { [REQ_REL]: '需求:登录\n' } })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', requirementApproval: {} }, {})
  assert.equal(res.requirementApproval.ok, false)
  assert.equal(res.requirementApproval.reason, 'invalid_param')
  assert.equal(slot.requirement, null)
  assert.equal(store.state.projects[ROOT], slot)
})

test('requirementApproval:正常登记带 docPath;空需求文档被拒', async () => {
  const ok = makeRt({ files: { [REQ_REL]: '需求:登录\n' } })
  const okTools = createStateTools({ rt: ok.rt })
  const res = await call(okTools, 'save', { root: '/proj', requirementApproval: { by: 'user', note: '用户确认' } }, {})
  assert.equal(res.requirementApproval.ok, true)
  assert.equal(res.requirementApproval.docPath, REQ_REL)

  const empty = makeRt({ files: { [REQ_REL]: '' } })
  const emptyTools = createStateTools({ rt: empty.rt })
  const res2 = await call(emptyTools, 'save', { root: '/proj', requirementApproval: { by: 'user' } }, {})
  assert.equal(res2.requirementApproval.ok, false)
  assert.equal(res2.requirementApproval.reason, 'doc_empty')
})

test('save 失败回执:明说未持久化,render 也可见', async () => {
  const { rt } = makeRt({ files: { [REQ_REL]: '需求:登录\n' }, saveResult: false, storeError: '获取状态锁失败' })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', role: 'pm', nextStep: '继续', requirementApproval: { by: 'user' } }, {})
  assert.equal(res.storePersist, 'failed')
  assert.match(String(res.note), /未持久化/)
  assert.equal(res.requirementApproval.ok, true)
  assert.equal(res.requirementApproval.persisted, false)
  assert.match(String(res.requirementApproval.note), /未持久化/)
  const text = tools.renderState(res)[0].text
  assert.match(text, /私有状态:未持久化/)
})

test('status:progress 走 LIMITS 截断,gate 保留真实来源', async () => {
  const longProgress = 'A'.repeat(2000)
  const doc = `# 流程状态\n\n## 当前进度\n${longProgress}\n\n## 待办\n- [ ] x\n`
  const { rt } = makeRt({ files: { [STATE_REL]: doc } })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(res.status, 'active')
  assert.equal(res.gate, 'state-doc')
  assert.equal(res.gateSource, 'state-doc')
  assert.equal(res.progressClipped, true)
  assert.equal([...res.progress].length, LIMITS.sectionChars)
  assert.equal(res.progressTotal, 2000)
  assert.equal(res.version, '0.0.3-test')
  assert.equal(res.versions.mismatch, true)
  const text = tools.renderState(res)[0].text
  assert.match(text, /激活门:state-doc/)
  assert.match(text, /版本不一致/)
  // WP-21/Q-03:去重后必须仍用 workflow_state 的历史文案「磁盘 v…」(不点名 package.json)
  assert.match(text, /⚠️ 版本不一致:进程内 v0\.0\.3-test ≠ 磁盘 v0\.9\.9-disk —— 部署后没重启/)
})

test('status:记住的开工记忆 → gate=remembered;load 同样带 gateSource', async () => {
  const { rt, store, slot } = makeRt({})
  store.state.activeProjects[ROOT] = { at: '2026-01-01 00:00:00', reason: 'kickoff' }
  store.state.projects[ROOT] = slot
  const tools = createStateTools({ rt })
  const st = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(st.gate, 'remembered')
  assert.equal(st.hasState, false)

  const { rt: rt2 } = makeRt({ files: { [STATE_REL]: baseStateDoc } })
  const tools2 = createStateTools({ rt: rt2 })
  const ld = await call(tools2, 'load', { root: '/proj' }, {})
  assert.equal(ld.status, 'loaded')
  assert.equal(ld.gate, 'state-doc')
  assert.equal(ld.gateSource, 'state-doc')
  assert.ok(ld.versions)
})

test('status:.active 读取失败 → inactive/unreadable 且如实标注', async () => {
  const { rt } = makeRt({ errors: { [ACTIVE_REL]: 'EACCES: permission denied' } })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(res.status, 'inactive')
  assert.equal(res.gate, 'unreadable')
  assert.match(String(res.note), /读取失败/)
  const sv = await call(tools, 'save', { root: '/proj', role: 'pm' }, {})
  assert.equal(sv.status, 'inactive')
  assert.equal(sv.gate, 'unreadable')
})

test('需求文档读取失败:status 文案单列"读不出",不再假装未登记', async () => {
  const { rt } = makeRt({
    files: { [ACTIVE_REL]: 'active\n' },
    errors: { [REQ_REL]: 'EACCES: permission denied' },
  })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  assert.match(String(res.requirementView), /读不出/)
  assert.match(String(res.requirementView), /EACCES|读取失败/)
})

test('load:requirement 小节对 doc_unreadable 带裁定说明', async () => {
  const doc = `# 流程状态\n\n## 需求确认\n- ✅ 已登记:by=user\n\n## 当前进度\n- x\n`
  const { rt } = makeRt({
    files: { [STATE_REL]: doc, [ACTIVE_REL]: 'active\n' },
    errors: { [REQ_REL]: 'EACCES: permission denied' },
  })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'load', { root: '/proj' }, {})
  assert.equal(res.status, 'loaded')
  assert.match(String(res.requirementView), /读不出/)
  assert.match(String(res.requirement), /读取失败/)
  assert.match(String(res.requirement), /按未确认处理/)
})

test('save:自动激活要如实回报(autoActivated + reverseActivated)', async () => {
  const { rt, store } = makeRt({})
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', role: 'pm', nextStep: 'x' }, {})
  assert.equal(res.autoActivated, true)
  assert.deepEqual(store.state.activeProjects[ROOT] && store.state.activeProjects[ROOT].reason, 'workflow_state:save')
  assert.equal(res.reverseActivated, 'relay action=deactivate')
})

// ── D1:.active 结构化告警 ────────────────────────────────────────────────────

test('D1: status 回执带 gateWarn,render 出 ⚠️ .active 告警;拼错 off 仍是文件激活', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'offf\n', [STATE_REL]: baseStateDoc } })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(res.status, 'active')
  assert.equal(res.gate, 'file', '拼错 off 不得静默关停项目(行为不变)')
  assert.ok(Array.isArray(res.gateWarn))
  assert.equal(res.gateWarn.length, 1)
  assert.match(res.gateWarn[0], /无法识别/)
  assert.match(res.gateWarn[0], /offf/)
  assert.match(res.gateWarn[0], /是否想写 off/)
  const text = tools.renderState(res)[0].text
  assert.match(text, /⚠️ \.active 告警:/)
  assert.match(text, /无法识别/)
})

test('D1: 正常 .active → gateWarn 为空数组,render 不出现告警行', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\nprofile=mini\n', [STATE_REL]: baseStateDoc } })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  assert.deepEqual(res.gateWarn, [])
  assert.equal(/\.active 告警/.test(tools.renderState(res)[0].text), false)
})

test('D1: 未激活项目也带 gateWarn(空数组),回执形状稳定', async () => {
  const { rt } = makeRt({})
  const tools = createStateTools({ rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(res.status, 'inactive')
  assert.deepEqual(res.gateWarn, [])
})

// ── M1:落盘对账 ─────────────────────────────────────────────────────────────

test('M1: save 成功写盘后才把摘要记进项目槽(写失败不记 —— B-12)', async () => {
  const { rt, slot } = makeRt({})
  let writtenText = ''
  rt.writeWorkspace = async (root, rel, text) => { writtenText = text; return { ok: true, bytes: Buffer.byteLength(text) } }
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', role: 'arch', nextStep: '④ 质检员' }, {})
  assert.equal(res.status, 'written')
  assert.doesNotMatch(writtenText, /BEGIN 流程状态/)
  assert.equal(res.documentSha256, sha256Hex(writtenText))
  assert.equal(res.bytes, Buffer.byteLength(writtenText, 'utf8'))
  assert.ok(Number(res.bytes) > 0)
  assert.deepEqual(Object.keys(slot.lastSaveDigest).sort(), ['at', 'bytes', 'relPath', 'sha256'])
  assert.equal(slot.lastSaveDigest.sha256, res.documentSha256)
  assert.equal(slot.lastSaveDigest.bytes, res.bytes)
  assert.equal(slot.lastSaveDigest.relPath, STATE_REL)
  assert.match(String(slot.lastSaveDigest.at), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

  // 同一个槽上的写失败不得覆盖已经记录的成功摘要
  const before = JSON.stringify(slot.lastSaveDigest)
  rt.writeWorkspace = async () => ({ ok: false, code: 'EPERM', reason: 'denied' })
  const failed = await call(tools, 'save', { root: '/proj', role: 'be' }, {})
  assert.equal(failed.written, false)
  assert.equal(JSON.stringify(slot.lastSaveDigest), before)
})

test('M1: status 对账 —— 一致 match=true;被追加 match=false;文件缺失 match=false 且给 reason', async () => {
  const { rt, files } = makeRt({})
  let savedText = ''
  rt.writeWorkspace = async (root, rel, text) => { savedText = text; return { ok: true, bytes: Buffer.byteLength(text) } }
  const tools = createStateTools({ rt })
  const save = await call(tools, 'save', { root: '/proj', role: 'arch' }, {})
  assert.equal(save.written, true)

  // ① 插件写盘成功且磁盘内容就是它写的那份 → 一致
  files[STATE_REL] = savedText
  const st = await call(tools, 'status', { root: '/proj' }, {})
  const pc = st.persistCheck
  assert.equal(pc.match, true)
  assert.equal(pc.expected, save.documentSha256)
  assert.equal(pc.actual, save.documentSha256)
  assert.equal(pc.relPath, STATE_REL)
  assert.equal(pc.at, rt.store.state.projects[ROOT].lastSaveDigest.at)
  assert.match(tools.renderState(st)[0].text, /落盘对账:✓/)

  // ② 文件被追加 → 漂移
  files[STATE_REL] = `${savedText}\n<!-- drift -->\n`
  const st2 = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(st2.persistCheck.match, false)
  assert.equal(st2.persistCheck.expected, save.documentSha256)
  assert.notEqual(st2.persistCheck.actual, save.documentSha256)
  assert.match(String(st2.persistCheck.reason), /不一致/)
  assert.match(tools.renderState(st2)[0].text, /⚠️ 落盘不一致/)

  // ③ 文件缺失(未落盘/被删) → 也不冒充一致
  delete files[STATE_REL]
  const st3 = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(st3.persistCheck.match, false)
  assert.equal(st3.persistCheck.actual, '')
  assert.match(String(st3.persistCheck.reason), /不存在/)
  assert.match(tools.renderState(st3)[0].text, /⚠️ 落盘不一致/)
})

test('M1: status 对账只读 —— 不触发 save()(F-16b 不被破坏)', async () => {
  const { rt, files } = makeRt({})
  let savedText = ''
  rt.writeWorkspace = async (root, rel, text) => { savedText = text; return { ok: true } }
  const tools = createStateTools({ rt })
  const save = await call(tools, 'save', { root: '/proj', role: 'arch' }, {})
  files[STATE_REL] = savedText
  let saves = 0
  rt.save = () => { saves += 1; return true }
  await call(tools, 'status', { root: '/proj' }, {})
  files[STATE_REL] = `${savedText}\ndrift\n`
  await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(saves, 0, 'status 对账是只读的,不得写盘')
})

test('M1: 跨重载(save → 新实例 normalizeSlot 重载槽)→ status 仍能对账', async () => {
  const first = makeRt({})
  let savedText = ''
  first.rt.writeWorkspace = async (root, rel, text) => { savedText = text; return { ok: true } }
  const tools1 = createStateTools({ rt: first.rt })
  const save = await call(tools1, 'save', { root: '/proj', role: 'arch', nextStep: 'x' }, {})
  first.files[STATE_REL] = savedText

  // 模拟落盘后重启:槽从 state.json 还原并过 normalizeSlot
  const persisted = JSON.parse(JSON.stringify(first.slot))
  const norm = normalizeSlot(persisted)
  assert.ok(norm.slot)
  assert.equal(norm.slot.lastSaveDigest.sha256, save.documentSha256, '槽字段必须跨重载保留')

  const second = makeRt({
    files: Object.assign({}, first.files),
    slot: norm.slot,
    activeProjects: { [ROOT]: { at: '2026-01-01 00:00:00', reason: 'kickoff' } },
  })
  const tools2 = createStateTools({ rt: second.rt })
  const st = await call(tools2, 'status', { root: '/proj' }, {})
  assert.equal(st.gate, 'remembered')
  assert.equal(st.persistCheck.match, true)
  assert.equal(st.persistCheck.expected, save.documentSha256)
  assert.equal(st.persistCheck.relPath, STATE_REL)
})

test('M1: 没有落盘记录时不冒充结论(match=null + reason)', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  const tools = createStateTools({ rt })
  const st = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(st.persistCheck.match, null)
  assert.equal(st.persistCheck.expected, '')
  assert.match(String(st.persistCheck.reason), /没有.*落盘记录/)
  assert.match(tools.renderState(st)[0].text, /落盘对账:—/)
})

test('save: writer 成功 → 短回执(written),不再回全文/落盘指引', async () => {
  const { rt, files } = makeRt({})
  const written = []
  rt.writeWorkspace = async (root, rel, text) => { written.push({ root, rel, text }); return { ok: true, bytes: Buffer.byteLength(text) } }
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', role: 'arch' }, {})
  assert.equal(res.written, true)
  assert.equal(res.status, 'written')
  assert.equal(res.documentText, undefined)
  assert.equal(res.writeTo, undefined)
  assert.equal(written.length, 1)
  assert.equal(written[0].rel, STATE_REL)
  assert.doesNotMatch(written[0].text, /BEGIN 流程状态/)
  assert.match(tools.renderState(res)[0].text, /已由插件写入/)
})

test('use: writer 成功 → 写 .active 正文(不带 BEGIN/END 标记)', async () => {
  const { rt } = makeRt({})
  const written = []
  rt.writeWorkspace = async (root, rel, text) => { written.push({ rel, text }); return { ok: true, bytes: text.length } }
  const tools = createStateTools({ rt })
  const res = await call(tools, 'use', { root: '/proj', stateName: '需求A' }, {})
  assert.equal(res.written, true)
  assert.equal(written[0].rel, ACTIVE_REL)
  assert.match(written[0].text, /stateName=需求A/)
  assert.doesNotMatch(written[0].text, /BEGIN 流程状态/)
})


test('save 两次:正文不带 BEGIN/END,不会把标记套两层', async () => {
  const { rt, files } = makeRt({})
  const tools = createStateTools({ rt })
  const first = await call(tools, 'save', { root: '/proj', role: 'arch' }, {})
  assert.doesNotMatch(String(first.documentText), /BEGIN 流程状态/)
  files[STATE_REL] = first.documentText
  const second = await call(tools, 'save', { root: '/proj', role: 'be', nextStep: 'qa' }, {})
  assert.doesNotMatch(String(second.documentText), /BEGIN 流程状态/)
  assert.match(String(second.documentText), /已完成:③ 后端开发/)
  assert.equal((String(second.documentText).match(/已完成:/g) || []).length >= 1, true)
})

test('save:台账 md 未导出时,回执同时给出"行已持久化"与导出入口', async () => {
  const { rt, slot } = makeRt({})
  slot.ledger.push({ ts: 'T', from: 'pm', to: 'arch', status: '✅ 已转发', note: '', summary: 'x' })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj' }, {})
  assert.equal(res.ledgerPending, 1)
  assert.equal(res.ledgerFileExists, false)
  assert.equal(res.ledgerTarget, 'docs/workflow/协作台账.md')
  const text = tools.renderState(res)[0].text
  assert.match(text, /尚未导出/)
  assert.match(text, /不是数据丢失/)
})

test('save:默认模板待办未覆盖时提示 todos 是整段覆盖;传空数组可清空', async () => {
  const { rt } = makeRt({})
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj' }, {})
  assert.equal(res.todoOpen, 1)
  assert.match(String(res.todoNote), /整段覆盖/)
  assert.match(tools.renderState(res)[0].text, /整段覆盖/)
  const cleared = await call(tools, 'save', { root: '/proj', todos: [] }, {})
  assert.equal(cleared.todoOpen, 0)
  assert.equal(cleared.todoNote, undefined)
})

// ── WP-01 状态落盘安全(B-01 / B-12 / B-13 / B-14 / B-26) ───────────────────

test('B-01: 状态文档读不出 → save 拒绝覆盖(不建默认模板、不写盘、不记摘要)', async () => {
  const { rt, slot } = makeRt({
    files: { [ACTIVE_REL]: 'active\n' },
    errors: { [STATE_REL]: 'EBUSY: resource busy' },
  })
  const writes = []
  rt.writeWorkspace = async (root, rel, text) => { writes.push({ rel, text }); return { ok: true } }
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', {
    root: '/proj', role: 'pm', nextStep: 'x', requirementApproval: { by: 'user', note: '用户确认' },
  }, {})
  assert.equal(res.status, 'unreadable')
  assert.equal(res.written, false)
  assert.equal(res.documentText, undefined, '读不出时不得回默认模板让会话去覆盖')
  assert.match(String(res.note), /读不出|读取失败/)
  assert.equal(writes.length, 0, '读不出时不得写盘')
  assert.equal(slot.lastSaveDigest, undefined, '读不出时不得记摘要')
  assert.equal(res.requirementApproval.ok, false)
  assert.equal(res.requirementApproval.reason, 'state_unreadable')
})

test('B-14: load 状态文档读不出 → status=unreadable(不冒充 absent)', async () => {
  const { rt } = makeRt({
    files: { [ACTIVE_REL]: 'active\n' },
    errors: { [STATE_REL]: 'EACCES: permission denied' },
  })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'load', { root: '/proj' }, {})
  assert.equal(res.status, 'unreadable')
  assert.match(String(res.note), /读不出|读取失败/)
  assert.equal(res.progress, undefined)
})

test('B-13: 需求文档被挪走 → 已登记小节保留机读 marker(登记未变)', async () => {
  const digest = 'b'.repeat(64)
  const marker = `<!-- dsh-dev-workflow:req-approval {"digest":"${digest}","by":"user","at":"2026-01-01 00:00:00"} -->`
  const doc = `# 流程状态\n\n## 需求确认\n- ✅ 已登记:by=user\n${marker}\n\n## 当前进度\n- x\n`
  const { rt, slot } = makeRt({ files: { [STATE_REL]: doc, [ACTIVE_REL]: 'active\n' } })
  slot.requirement = { digest, by: 'user', at: '2026-01-01 00:00:00', docPath: REQ_REL, note: '用户确认' }
  const written = []
  rt.writeWorkspace = async (root, rel, text) => { written.push({ rel, text }); return { ok: true } }
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', role: 'pm' }, {})
  assert.equal(res.written, true)
  const text = written.find((w) => w.rel === STATE_REL).text
  assert.match(text, /req-approval/, '机读 marker 必须保留(否则换机/丢槽后无法自愈)')
  assert.match(text, /登记未变|读不到/)
  assert.match(String(res.requirementView), /文档读不到|登记/)
})

test('B-26: save 回执 progress 按 LIMITS.sectionChars 截断', async () => {
  const long = 'C'.repeat(2000)
  const doc = `# 流程状态\n\n## 当前进度\n${long}\n\n## 待办\n- [ ] x\n`
  const { rt } = makeRt({ files: { [STATE_REL]: doc, [ACTIVE_REL]: 'active\n' } })
  rt.writeWorkspace = async () => ({ ok: true })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj' }, {})
  assert.equal(res.progressClipped, true)
  assert.equal([...res.progress].length, LIMITS.sectionChars)
  assert.equal(res.progressTotal, 2000)
  assert.match(tools.renderState(res)[0].text, /已截断/)
})

// ── WP-02 .active 优先级(B-02 / B-30) ──────────────────────────────────────

test('B-02: `.active` off 时 use 拒绝(不写盘);force 才解除并红字说明', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'off\nprofile=mini\nstateName=old\n' } })
  const writes = []
  rt.writeWorkspace = async (root, rel, text) => { writes.push({ rel, text }); return { ok: true } }
  const tools = createStateTools({ rt })
  const res = await call(tools, 'use', { root: '/proj', stateName: 'A' }, {})
  assert.equal(res.status, 'rejected_off')
  assert.equal(res.written, false)
  assert.equal(writes.length, 0)
  assert.match(String(res.note), /kickoff|force/)

  const forced = await call(tools, 'use', { root: '/proj', stateName: 'A', force: true }, {})
  assert.equal(forced.status, 'ok')
  assert.equal(forced.written, true)
  assert.match(String(forced.note), /已解除用户停工/)
  const t = writes[0].text
  assert.doesNotMatch(t, /^off$/m)
  assert.match(t, /^active$/m)
  assert.match(t, /^profile=mini$/m)
  assert.match(t, /^stateName=A$/m)
  assert.doesNotMatch(String(forced.note), /activate \+/)
})

test('B-02: force 只有主会话/协调者能用,普通角色子会话被拒', async () => {
  const off = { files: { [ACTIVE_REL]: 'off\n' } }
  const asChild = (role) => {
    const { rt } = makeRt(off)
    rt.roles.roleSlotOfAgent = () => ({ role, root: '/proj' })
    rt.parentOf = () => 'parent'
    const writes = []
    rt.writeWorkspace = async () => { writes.push(1); return { ok: true } }
    return { rt, writes }
  }
  const be = asChild('be')
  const denied = await call(createStateTools({ rt: be.rt }), 'use', { root: '/proj', stateName: 'A', force: true }, {})
  assert.equal(denied.status, 'rejected_force')
  assert.equal(be.writes.length, 0)

  const pm = asChild('pm')
  const allowed = await call(createStateTools({ rt: pm.rt }), 'use', { root: '/proj', stateName: 'A', force: true }, {})
  assert.equal(allowed.status, 'ok')
  assert.equal(pm.writes.length, 1)
})

test('B-30: use 成功文案写的是 active(不是 activate)', async () => {
  const { rt } = makeRt({})
  rt.writeWorkspace = async () => ({ ok: true })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'use', { root: '/proj', stateName: 'A' }, {})
  assert.match(String(res.note), /active \+ stateName/)
  assert.doesNotMatch(String(res.note), /activate/)
})

// ── WP-10 档案/技能一致性(B-22 / B-24 / A-06) ──────────────────────────────

test('B-24/A-06: status 回执带 profiles 健康,解析失败与非法字段可见', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  rt.profileDiagnostics = () => ({
    path: '~/.dsh/dsh-dev-workflow/profiles.json',
    ok: false,
    error: 'profiles.json:Unexpected token } in JSON',
    invalid: [{ id: 'bad', field: 'relay.limit', value: '-1', reason: '必须是非负有限数字(已忽略并回落默认)' }],
    ids: ['standard'],
  })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  const text = tools.renderState(res)[0].text
  assert.match(text, /profiles\.json 解析失败/)
  assert.match(text, /relay\.limit=-1/)
})

test('B-22: use 写 .active 成功才让技能缓存失效', async () => {
  const { rt } = makeRt({})
  let n = 0
  rt.invalidateSkills = () => { n += 1 }
  rt.writeWorkspace = async () => ({ ok: true })
  const tools = createStateTools({ rt })
  await call(tools, 'use', { root: '/proj', stateName: 'A' }, {})
  assert.equal(n, 1)
  rt.writeWorkspace = async () => ({ ok: false, code: 'EPERM', reason: 'denied' })
  await call(tools, 'use', { root: '/proj', stateName: 'B' }, {})
  assert.equal(n, 1, '写失败没有改 .active,不应失效缓存')
})

test('B-22: save 切 stateName 写 .active 成功 → 技能缓存失效', async () => {
  const { rt, files } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  let n = 0
  rt.invalidateSkills = () => { n += 1 }
  rt.writeWorkspace = async (root, rel, text) => { files[rel] = text; return { ok: true } }
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', stateName: 'A' }, {})
  assert.equal(res.activeWritten, true)
  assert.equal(n, 1)
})

// ── WP-12 独立审批 + phase(D-7 / F-04) ─────────────────────────────────────

test('D-7 approve:有证据登记成功;无证据默认 evidence_required,selfCertified 红字放行', async () => {
  const saved = []
  const mk = (evidence) => {
    const h = makeRt({ files: { [REQ_REL]: '需求:登录\n', [ACTIVE_REL]: 'active\n' } })
    h.rt.askUserEvidence = () => evidence
    h.rt.writeWorkspace = async (root, rel, text) => { saved.push({ rel, text }); return { ok: true } }
    return h
  }
  const withEvidence = mk({ seen: true, match: 'cwd' })
  const tools = createStateTools({ rt: withEvidence.rt })
  const ok = await call(tools, 'approve', { root: '/proj', note: '用户确认' }, {})
  assert.equal(ok.status, 'approved')
  assert.match(String(ok.evidence), /ask_user_question/)
  assert.ok(withEvidence.slot.requirement && withEvidence.slot.requirement.digest)
  assert.match(tools.renderState(ok)[0].text, /需求审批:✓/)

  const noEvidence = mk({ seen: false, match: '' })
  const tools2 = createStateTools({ rt: noEvidence.rt })
  const denied = await call(tools2, 'approve', { root: '/proj' }, {})
  assert.equal(denied.status, 'evidence_required')
  assert.equal(noEvidence.slot.requirement, null)
  const selfCert = await call(tools2, 'approve', { root: '/proj', selfCertified: true }, {})
  assert.equal(selfCert.status, 'approved')
  assert.equal(selfCert.selfCertified, true)
  assert.match(String(selfCert.note), /自证/)
  assert.match(tools2.renderState(selfCert)[0].text, /模型自证/)
})

test('D-7 approve:子会话被拒;track 档无证据也登记(红字)', async () => {
  const child = makeRt({ files: { [REQ_REL]: '需求\n' } })
  child.rt.parentOf = () => 'parent'
  const tools = createStateTools({ rt: child.rt })
  const rejected = await call(tools, 'approve', { root: '/proj' }, { agent: { id: 'child' } })
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.reason, 'delegated_caller')

  const track = makeRt({ files: { [REQ_REL]: '需求\n' } })
  track.rt.reqMode = () => ({ mode: 'track', raw: 'track', known: true })
  const tools2 = createStateTools({ rt: track.rt })
  const ok = await call(tools2, 'approve', { root: '/proj' }, {})
  assert.equal(ok.status, 'approved')
  assert.equal(ok.trackMode, true)
  assert.match(String(ok.note), /track 档/)
})

test('F-04 phase:save 写机器可读 marker,status 读回 phase/phaseNext;非法值不覆盖', async () => {
  const { rt, files } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  const written = []
  rt.writeWorkspace = async (root, rel, text) => { files[rel] = text; written.push({ rel, text }); return { ok: true } }
  const tools = createStateTools({ rt })
  const save = await call(tools, 'save', { root: '/proj', phase: 'arch' }, {})
  assert.equal(save.phase, 'arch')
  assert.match(String(files[STATE_REL]), /dsh-dev-workflow:phase/)
  const st = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(st.phase, 'arch')
  assert.equal(st.phaseNext, 'be/fe')
  assert.match(tools.renderState(st)[0].text, /阶段:arch → 建议下一位 @be/)

  const bad = await call(tools, 'save', { root: '/proj', phase: 'nope' }, {})
  assert.equal(bad.phaseOk, false)
  assert.equal(bad.phase, 'arch', '非法 phase 不得覆盖旧 marker')
  assert.match(String(bad.phaseNote), /phase 只能是/)
})

// ── WP-09 stateName 唯一消毒 + E-03 静默回落点名 ─────────────────────────────

test('E-03: save 传非法 stateName → 回执点名"已忽略",targetPath 是实际落点', async () => {
  const { rt } = makeRt({})
  const writes = []
  rt.writeWorkspace = async (root, rel, text) => { writes.push({ root, rel }); return { ok: true } }
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', stateName: '../evil/x', role: 'pm' }, {})
  assert.equal(res.stateNameRaw, '../evil/x')
  assert.equal(res.stateNameIgnored, '../evil/x')
  assert.equal(res.stateNameApplied, '')
  assert.equal(res.stateNameSource, 'default')
  assert.equal(res.stateNameChanged, true)
  assert.equal(res.stateNameOk, false)
  assert.equal(res.targetPath, STATE_REL, '回执必须给实际落点,不是调用方传的名字')
  assert.equal(writes[0].rel, STATE_REL, '实际写盘路径必须等于 targetPath')
  assert.match(String(res.note), /已忽略/)
  const text = tools.renderState(res)[0].text
  assert.match(text, /已忽略/)
  assert.match(text, /状态文件:docs\/workflow\/流程状态\.md/)
})

test('E-03: save 传可替换的 stateName → 点名"已替换",targetPath=替换后的实际文件', async () => {
  const { rt } = makeRt({})
  rt.writeWorkspace = async () => ({ ok: true })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', stateName: 'a?b', role: 'pm' }, {})
  assert.equal(res.stateNameRaw, 'a?b')
  assert.equal(res.stateNameApplied, 'a-b')
  assert.equal(res.stateNameChanged, true)
  assert.equal(res.stateNameOk, false)
  assert.equal(res.targetPath, 'docs/workflow/流程状态-a-b.md')
  assert.match(String(res.note), /已替换为 "a-b"/)
})

test('E-03: .active 里的 stateName 非法 → status 回执点名且 targetPath=默认文件', async () => {
  const { rt } = makeRt({
    files: { [ACTIVE_REL]: 'active\nstateName=../bad\n', [STATE_REL]: baseStateDoc },
  })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(res.status, 'active')
  assert.equal(res.targetPath, STATE_REL)
  assert.equal(res.stateNameRaw, '../bad')
  assert.equal(res.stateNameApplied, '')
  assert.equal(res.stateNameSource, 'default')
  assert.equal(res.stateNameChanged, true)
  assert.match(String(res.stateNameNote), /已忽略/)
  assert.match(tools.renderState(res)[0].text, /\.active 的 stateName/)
})

test('E-03: load 的非法 stateName 参数 → 回执带 Raw/Applied/Changed,读的是实际文件', async () => {
  const { rt } = makeRt({ files: { [STATE_REL]: baseStateDoc } })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'load', { root: '/proj', stateName: 'x/y' }, {})
  assert.equal(res.status, 'loaded')
  assert.equal(res.targetPath, STATE_REL)
  assert.equal(res.stateNameRaw, 'x/y')
  assert.equal(res.stateNameIgnored, 'x/y')
  assert.equal(res.stateNameChanged, true)
  assert.equal(res.stateNameApplied, '')
})

test('WP-09: use 的 a..b 与 a.b 落在两个不同文件(不撞)', async () => {
  const { rt } = makeRt({})
  rt.writeWorkspace = async () => ({ ok: true })
  const tools = createStateTools({ rt })
  const a = await call(tools, 'use', { root: '/proj', stateName: 'a..b' }, {})
  const b = await call(tools, 'use', { root: '/proj', stateName: 'a.b' }, {})
  assert.equal(a.targetPath, 'docs/workflow/流程状态-a..b.md')
  assert.equal(b.targetPath, 'docs/workflow/流程状态-a.b.md')
  assert.notEqual(a.targetPath, b.targetPath)
  // save 复用同一落点
  const s = await call(tools, 'save', { root: '/proj', stateName: 'a..b' }, {})
  assert.equal(s.targetPath, 'docs/workflow/流程状态-a..b.md')
  assert.equal(s.stateNameApplied, 'a..b')
})

// ── WP-16 工具面合并(D-5) ──────────────────────────────────────────────────

test('WP-16/0.2.0: workflow_state 是唯一入口 —— action 转发正常,旧名工具彻底消失', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  const tools = createStateTools({ rt })
  const viaUnified = await tools.workflowStateTool.execute({ action: 'load', root: '/proj' }, {})
  assert.equal(viaUnified.status, 'loaded')
  // 注册面只有一个名字:旧名不是"保留空壳",而是根本不存在
  assert.deepEqual(tools.tools.map((t) => t.name), ['workflow_state'])
  assert.equal(tools.tools.length, 1, '注册面 = 统一入口一个工具')
  assert.equal(tools.workflowStateTool.name, 'workflow_state')
  // 旧的 thin wrapper 导出已删除
  for (const n of ['statusAlias', 'loadAlias', 'saveAlias', 'useAlias', 'approveAlias']) {
    assert.equal(tools[n], undefined, `createStateTools 不得再返回 ${n}`)
  }
  // 内部实现只保留 execute,不再携带任何旧工具名/描述
  for (const internal of [tools.statusTool, tools.loadTool, tools.saveTool, tools.useTool, tools.approveTool]) {
    assert.equal(typeof internal.execute, 'function', '内部 action 实现仍可用')
    assert.equal(internal.name, undefined, '内部实现不得再带旧工具名')
    assert.equal(internal.description, undefined)
    assert.equal(internal.parameters, undefined)
  }
  // action 参数真的被转发到对应实现(不是空壳)
  const byAction = await tools.workflowStateTool.execute({ action: 'load', root: '/proj', stateName: 'A' }, {})
  assert.equal(byAction.status, 'absent')
  assert.equal(byAction.targetPath, 'docs/workflow/流程状态-A.md')
  const bad = await tools.workflowStateTool.execute({ action: 'nope', root: '/proj' }, {})
  assert.equal(bad.status, 'invalid_action')
  assert.deepEqual(bad.available, ['status', 'load', 'save', 'use', 'approve'])
})

test('WP-16: 只读角色可以走统一入口读状态,但 save/use/approve 在执行期被拒', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  rt.roles.callerReadonly = () => ({ readonly: true, role: 'qa' })
  const tools = createStateTools({ rt })
  const st = await tools.workflowStateTool.execute({ action: 'status', root: '/proj' }, {})
  assert.equal(st.status, 'active')
  for (const action of ['save', 'use', 'approve']) {
    const denied = await tools.workflowStateTool.execute({ action, root: '/proj', stateName: 'A' }, {})
    assert.equal(denied.status, 'readonly_denied', `${action} 必须只读拒绝`)
  }

  // WP-03 fail-closed:只读判定本身抛错时,合并入口的写类 action 不能 fail-open。
  const broken = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  broken.rt.roles.callerReadonly = () => { throw new Error('roles service boom') }
  const deniedByError = await createStateTools({ rt: broken.rt }).workflowStateTool
    .execute({ action: 'save', root: '/proj' }, {})
  assert.equal(deniedByError.status, 'readonly_denied', '判定失败按只读处理(WP-03 fail-closed)')
})

// ── WP-17 token 预算(load/save) ───────────────────────────────────────────

test('WP-17: load 默认只回小节,不再计算/返回 summary;full=true 才回全文摘要', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  const tools = createStateTools({ rt })
  const brief = await call(tools, 'load', { root: '/proj' }, {})
  assert.equal(brief.status, 'loaded')
  assert.equal(brief.summary, undefined, '默认不返回 summary')
  assert.equal(brief.summaryElided, undefined)
  assert.match(String(brief.note), /full=true/)
  assert.doesNotMatch(tools.renderState(brief)[0].text, /状态文档.*全文摘要已包含/)
  const full = await call(tools, 'load', { root: '/proj', full: true }, {})
  assert.ok(typeof full.summary === 'string' && full.summary.length > 0)
  assert.equal(full.summaryTotal, [...baseStateDoc].length)
})

test('WP-17: save 直写失败且正文超阈值 → 默认只回摘要+写盘指令;full=true 才回全文', async () => {
  const longText = 'A'.repeat(9000)
  const longDoc = `# 流程状态\n\n## 当前进度\n长文\n\n## 待办\n- [ ] x\n`
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: longDoc } })
  const tools = createStateTools({ rt })
  // 用 outputs 把渲染后的正文推到阈值以上(role/nextStep 会覆盖磁盘里的长进度,不能用它造长文)
  const args = { root: '/proj', role: 'pm', outputs: [longText] }
  const res = await call(tools, 'save', args, {})
  assert.equal(res.written, false)
  assert.equal(res.ok, false)
  assert.equal(res.renderOnly, true)
  assert.equal(res.documentText, undefined, '超阈值默认不贴全文')
  assert.equal(res.documentTextOmitted, true)
  assert.ok(res.documentChars > 8000)
  assert.match(String(res.note), /full=true/)
  assert.doesNotMatch(tools.renderState(res)[0].text, /A{1000}/)
  const full = await call(tools, 'save', Object.assign({}, args, { full: true }), {})
  assert.equal(full.documentTextOmitted, undefined)
  assert.ok(String(full.documentText).includes(longText))
})

test('WP-17: save 成功直写 → ok=true;小正文回落仍回全文(兼容旧回执字段)', async () => {
  const { rt } = makeRt({})
  rt.writeWorkspace = async () => ({ ok: true })
  const tools = createStateTools({ rt })
  const ok = await call(tools, 'save', { root: '/proj', role: 'pm' }, {})
  assert.equal(ok.ok, true)
  assert.equal(ok.renderOnly, undefined)
  assert.match(tools.renderState(ok)[0].text, /save written \| ok=true/)

  const { rt: rt2 } = makeRt({})
  const tools2 = createStateTools({ rt: rt2 })
  const rendered = await call(tools2, 'save', { root: '/proj', role: 'pm' }, {})
  assert.equal(rendered.ok, false)
  assert.ok(String(rendered.documentText).length > 0, '小正文回落仍回 documentText')
})

// ── WP-18/WP-19 技能提示 + health 段 ───────────────────────────────────────

test('WP-18: 技能可见时 roleSkills 行后给"栈专属技能无法按项目过滤"提示;隐藏时不给', async () => {
  const visible = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  visible.rt.skills = {
    roleSkillsView: () => ({ text: '角色技能:23/23 个已注册(本 root 已激活)', count: 23 }),
    apiSkillView: () => ({ text: 'skill api-architect=已注册' }),
  }
  const tools = createStateTools({ rt: visible.rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  assert.match(String(res.roleSkillsHint), /11 份栈专属技能/)
  assert.match(String(res.roleSkillsHint), /cwd/)
  const text = tools.renderState(res)[0].text
  assert.match(text, /角色技能:23\/23/)
  const posRole = text.indexOf('角色技能:')
  const posHint = text.indexOf('11 份栈专属技能')
  assert.ok(posHint > posRole, '提示必须在 roleSkills 行之后')

  const hidden = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  hidden.rt.skills = {
    roleSkillsView: () => ({ text: '角色技能:隐藏(本 cwd 未激活)', count: 0 }),
    apiSkillView: () => ({ text: 'skill api-architect=已注册但隐藏' }),
  }
  const hiddenRes = await call(createStateTools({ rt: hidden.rt }), 'status', { root: '/proj' }, {})
  assert.equal(hiddenRes.roleSkillsHint, undefined)
})

test('WP-19: workflow_state action=status 带 health(store/profiles/team/skills),失败可渲染', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  rt.store.health = { ok: false, blocked: true, error: 'ELOCK: 锁存', lastWriteBytes: 0 }
  rt.store.warnBytes = 1024
  rt.profileDiagnostics = () => ({ ok: false, error: 'profiles.json:bad json', invalid: [{ id: 'bad', field: 'x', value: 'y', reason: 'z' }] })
  rt.teamBoard = { health: () => ({ enabled: true, lastError: 'TEAM_TASKS_UNAVAILABLE', listFailures: 2 }) }
  rt.skillsRegistered = () => false
  const tools = createStateTools({ rt })
  const res = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(res.health.store.ok, false)
  assert.equal(res.health.profiles.ok, false)
  assert.equal(res.health.team.error, 'TEAM_TASKS_UNAVAILABLE')
  assert.equal(res.health.skills.ok, false)
  const text = tools.renderState(res)[0].text
  assert.match(text, /⚠️ 健康检查:/)
  assert.match(text, /store:/)
  assert.match(text, /profiles:/)
  assert.match(text, /team:/)
  assert.match(text, /skills:/)
})

test('WP-19/0.2.0: 健康时渲染"健康检查:✓";workflow_state 描述不再自称"开工第一步"/deprecated', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  rt.store.health = { ok: true, blocked: false, error: '', lastWriteBytes: 128 }
  rt.store.warnBytes = 1024 * 1024
  rt.skillsRegistered = () => true
  rt.teamBoard = { health: () => ({ enabled: false, lastError: '' }) }
  const tools = createStateTools({ rt })
  const desc = String(tools.workflowStateTool.description)
  assert.doesNotMatch(desc, /开工第一步/)
  assert.match(desc, /relay action=kickoff/)
  assert.doesNotMatch(desc, /deprecated|旧名/i, '唯一入口不得再自称 deprecated')
  const text = tools.renderState(await call(tools, 'status', { root: '/proj' }, {}))[0].text
  assert.match(text, /健康检查:✓/)
})

test('WP-09: 旧 key 迁移后 status/load/save 落在同一份 canonical 文档', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-wp09-tools-'))
  try {
    const raw = JSON.stringify({
      version: 1,
      boot: 'OLD',
      projects: {
        'R:/Proj': {
          project: 'R:/Proj', profile: 'standard', createdAt: '2020-01-01 00:00:00',
          ledger: [{ ts: 'T', from: 'pm', to: 'be', status: 'ok', summary: 'old-row' }],
        },
        'r:/Proj': {
          project: 'r:/Proj', profile: 'standard', createdAt: '2026-01-01 00:00:00',
          ledger: [{ ts: 'T', from: 'pm', to: 'arch', status: 'ok', summary: 'new-row' }],
        },
      },
      activeProjects: {
        'R:/Proj': { at: '2020-01-01 00:00:00', reason: 'kickoff' },
        'r:/Proj/': { at: '2026-01-01 00:00:00', reason: 'kickoff' },
      },
      activeProfiles: { 'R:/Proj': 'standard' },
      presetSuppressed: {},
      dedupe: {},
    }, null, 1)
    fs.writeFileSync(path.join(dir, 'state.json'), raw)
    const store = createStore({ dir, bootId: 'T' })
    const loaded = store.load()
    assert.equal(loaded.migration, 'ok')

    const files = {}
    const readMaybe = (rel) => {
      const key = String(rel).replace(/\\/g, '/')
      if (!(key in files)) return { exists: false, text: null, size: 0, path: key }
      return { exists: true, text: files[key], size: Buffer.byteLength(files[key], 'utf8'), path: key }
    }
    const profile = {
      id: 'standard', coordinator: 'pm',
      roles: [{ id: 'pm' }, { id: 'arch' }, { id: 'be' }],
      state: { file: STATE_REL, ledger: 'docs/workflow/协作台账.md' },
      requirementFile: REQ_REL,
    }
    const gate = createGate({ readMaybe, cwdOf: () => '', rootOfRoleAgent: () => '', workspaceRoot: () => '/proj' })
    const writes = []
    const rt = {
      name: 'dsh-dev-workflow',
      version: '0.0.7-test',
      gate,
      store,
      readMaybe,
      resolveProfile: () => ({ profile, unknown: '' }),
      reqMode: () => ({ mode: 'enforce', raw: '', known: true }),
      save: () => true,
      bumpStat: () => {},
      activity: {},
      roles: { roleSlotOfAgent: () => null, callerReadonly: () => ({ readonly: false, role: '' }) },
      parentOf: () => null,
      askUserEvidence: () => ({ seen: false, match: '' }),
      presetAutoPayload: () => ({ view: '' }),
      skills: { roleSkillsView: () => ({ text: '' }), apiSkillView: () => ({ text: '' }) },
      versionState: () => ({ loaded: '0.0.7-test', disk: '0.0.7-test', mismatch: false, unverifiable: false }),
      writeWorkspace: async (root, rel, text) => { writes.push({ root, rel }); files[rel] = text; return { ok: true } },
    }
    const tools = createStateTools({ rt })
    const status = await call(tools, 'status', { root: 'r:/Proj/' }, {})
    const load = await call(tools, 'load', { root: 'R:\\Proj' }, {})
    const save = await call(tools, 'save', { root: 'R:/Proj' }, {})
    assert.equal(status.gate, 'remembered')
    assert.equal(status.targetPath, STATE_REL)
    assert.equal(load.targetPath, STATE_REL)
    assert.equal(save.targetPath, STATE_REL)
    assert.equal(save.written, true)
    // 迁移后只有一个 canonical 槽;最新 at 的槽(2026)胜出
    assert.deepEqual(Object.keys(store.state.projects), ['r:/Proj'])
    assert.equal(store.state.projects['r:/Proj'].ledger[0].summary, 'new-row')
    assert.equal(store.state.projects['R:/Proj'], undefined)
    // status/load/save 用的是同一个根
    assert.equal(save.root, canonicalRoot('R:/Proj'))
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

// ── M-06 / D-14:save 成功后按角色回写任务板(completeRoleTask) ────────────────

/** 任务板桩:记录 completeRoleTask 调用;可注入失败/抛错。 */
function makeBoardStub(opts = {}) {
  const calls = { completeRoleTask: [], health: 0 }
  const board = {
    enabled: () => opts.enabled !== false,
    health: () => { calls.health += 1; return { enabled: opts.enabled !== false, lastError: '', listFailures: 0 } },
    async completeRoleTask(rootAgent, spec) {
      calls.completeRoleTask.push({ rootAgent, spec })
      if (opts.throws) throw new Error(opts.throws)
      return opts.result || { ok: true, taskId: 'task-1' }
    },
  }
  return { board, calls }
}

/** save 真的写盘的 rt:注入 writeWorkspace + 任务板桩。 */
function makeWrittenRt(opts = {}) {
  const h = makeRt(opts.rtOpts || {})
  const { board, calls } = makeBoardStub(opts.board || {})
  h.rt.writeWorkspace = async (root, rel, text) => {
    h.rt.filesWritten = h.rt.filesWritten || []
    h.rt.filesWritten.push(rel)
    return { ok: true }
  }
  h.rt.teamBoard = board
  h.rt.rootAgentOf = (ag) => ({ id: `root:${ag && ag.id}` })
  return { ...h, board, boardCalls: calls }
}

test('M-06:save 写盘成功 + role → completeRoleTask(根 Agent, {root, role}),回执带 taskSync', async () => {
  const h = makeWrittenRt({ board: { result: { ok: true, taskId: 'task-9' } } })
  const tools = createStateTools({ rt: h.rt })
  const res = await call(tools, 'save', { root: '/proj', role: 'be', nextStep: '下一步' }, { agent: { id: 'child-1' } })
  assert.equal(res.written, true)
  assert.equal(res.taskSync.ok, true)
  assert.equal(res.taskSync.taskId, 'task-9')
  assert.equal(h.boardCalls.completeRoleTask.length, 1)
  assert.deepEqual(h.boardCalls.completeRoleTask[0].spec, { root: ROOT, role: 'be' })
  assert.deepEqual(h.boardCalls.completeRoleTask[0].rootAgent, { id: 'root:child-1' })
  const text = tools.renderState(res)[0].text
  assert.match(text, /任务回写/)
  assert.match(text, /task-9/)
})

test('M-06:回写失败只警告,不改变 save 结果(pending → not_in_progress)', async () => {
  const h = makeWrittenRt({ board: { result: { ok: false, reason: 'not_in_progress', taskId: 'task-2' } } })
  const tools = createStateTools({ rt: h.rt })
  const res = await call(tools, 'save', { root: '/proj', role: 'be' }, { agent: { id: 'child-1' } })
  assert.equal(res.status, 'written')
  assert.equal(res.written, true, '任务回写失败不得改变 save 结果')
  assert.equal(res.ok, true)
  assert.equal(res.taskSync.ok, false)
  assert.equal(res.taskSync.reason, 'not_in_progress')
  assert.equal(res.taskSync.taskId, 'task-2')
  const text = tools.renderState(res)[0].text
  assert.match(text, /⚠️ 任务回写/)
  assert.match(text, /not_in_progress/)
})

test('M-06:回写抛错也只警告;任务板缺失 → taskSync.reason=unavailable', async () => {
  const h = makeWrittenRt({ board: { throws: 'TEAM_TASK_UNAUTHORIZED' } })
  const tools = createStateTools({ rt: h.rt })
  const res = await call(tools, 'save', { root: '/proj', role: 'be' }, { agent: { id: 'child-1' } })
  assert.equal(res.written, true)
  assert.equal(res.taskSync.ok, false)
  assert.equal(res.taskSync.reason, 'error')
  assert.match(String(res.taskSync.error), /TEAM_TASK_UNAUTHORIZED/)

  const noBoard = makeRt({})
  noBoard.rt.writeWorkspace = async () => ({ ok: true })
  const tools2 = createStateTools({ rt: noBoard.rt })
  const res2 = await call(tools2, 'save', { root: '/proj', role: 'be' }, { agent: { id: 'child-1' } })
  assert.equal(res2.written, true)
  assert.equal(res2.taskSync.ok, false)
  assert.equal(res2.taskSync.reason, 'unavailable')
})

test('M-06:renderOnly / dryRun / 无 role 都不回写;dryRun 只影响回写不影响写盘判定', async () => {
  // ① 写盘失败(回落渲染)→ 不调用
  const renderOnly = makeRt({})
  const roBoard = makeBoardStub({})
  renderOnly.rt.teamBoard = roBoard.board
  renderOnly.rt.rootAgentOf = () => ({ id: 'root:x' })
  const tools1 = createStateTools({ rt: renderOnly.rt })
  const res1 = await call(tools1, 'save', { root: '/proj', role: 'be' }, { agent: { id: 'child-1' } })
  assert.equal(res1.written, false)
  assert.equal(res1.taskSync, undefined, 'renderOnly 不得回写任务')
  assert.equal(roBoard.calls.completeRoleTask.length, 0)

  // ② 写盘成功但 dryRun=true → 不调用
  const dry = makeWrittenRt({})
  const tools2 = createStateTools({ rt: dry.rt })
  const res2 = await call(tools2, 'save', { root: '/proj', role: 'be', dryRun: true }, { agent: { id: 'child-1' } })
  assert.equal(res2.written, true)
  assert.equal(res2.taskSync, undefined, 'dryRun 不得回写任务')
  assert.equal(dry.boardCalls.completeRoleTask.length, 0)

  // ③ 没有 role → 不调用、也没有 taskSync 字段
  const noRole = makeWrittenRt({})
  const tools3 = createStateTools({ rt: noRole.rt })
  const res3 = await call(tools3, 'save', { root: '/proj', nextStep: 'x' }, { agent: { id: 'child-1' } })
  assert.equal(res3.written, true)
  assert.equal(res3.taskSync, undefined)
  assert.equal(noRole.boardCalls.completeRoleTask.length, 0)
})

// ── 0.3.1 / D-26:save 成功交还单写者租约 ─────────────────────────────────────

const LEASE_BE = {
  role: 'be', agentId: 'agent-be', at: '2026-12-02 10:00:00', expiresAt: '2026-12-02 10:15:00',
}

test('0.3.1 save role=be 写盘成功 → 清掉 be 持有的租约,回执/渲染留痕', async () => {
  const h = makeWrittenRt({})
  h.slot.writeLease = { ...LEASE_BE }
  const tools = createStateTools({ rt: h.rt })
  const res = await call(tools, 'save', { root: '/proj', role: 'be' }, { agent: { id: 'child-1' } })
  assert.equal(res.written, true)
  assert.equal(h.slot.writeLease, null, '交还后 slot.writeLease 必须为 null')
  assert.deepEqual(res.writeLeaseReleased, { role: 'be', expiresAt: '2026-12-02 10:15:00' })
  const text = tools.renderState(res)[0].text
  assert.match(text, /写租约:✓ 已交还 @be/)
})

test('0.3.1 save 不误清:租约属于别的角色 / 没传 role / dryRun / 写盘失败 都保留', async () => {
  // ① 租约是 arch,be 保存不释放
  const other = makeWrittenRt({})
  other.slot.writeLease = { ...LEASE_BE, role: 'arch' }
  const t1 = createStateTools({ rt: other.rt })
  const r1 = await call(t1, 'save', { root: '/proj', role: 'be' }, { agent: { id: 'child-1' } })
  assert.equal(r1.writeLeaseReleased, undefined)
  assert.equal(other.slot.writeLease.role, 'arch')

  // ② 没传 role → 不动
  const noRole = makeWrittenRt({})
  noRole.slot.writeLease = { ...LEASE_BE }
  const t2 = createStateTools({ rt: noRole.rt })
  const r2 = await call(t2, 'save', { root: '/proj' }, { agent: { id: 'child-1' } })
  assert.equal(r2.writeLeaseReleased, undefined)
  assert.equal(noRole.slot.writeLease.role, 'be')

  // ③ dryRun → 不动(dryRun 不产生任何状态回写)
  const dry = makeWrittenRt({})
  dry.slot.writeLease = { ...LEASE_BE }
  const t3 = createStateTools({ rt: dry.rt })
  const r3 = await call(t3, 'save', { root: '/proj', role: 'be', dryRun: true }, { agent: { id: 'child-1' } })
  assert.equal(r3.writeLeaseReleased, undefined)
  assert.equal(dry.slot.writeLease.role, 'be')

  // ④ 写盘失败(renderOnly)→ 不动
  const renderOnly = makeRt({})
  renderOnly.slot.writeLease = { ...LEASE_BE }
  const t4 = createStateTools({ rt: renderOnly.rt })
  const r4 = await call(t4, 'save', { root: '/proj', role: 'be' }, { agent: { id: 'child-1' } })
  assert.equal(r4.written, false)
  assert.equal(r4.writeLeaseReleased, undefined)
  assert.equal(renderOnly.slot.writeLease.role, 'be')
})

// ── 0.3.2 需求轮次:approve 钉当前轮 / status 显示轮次 / save 登记写 cycleId ──

test('0.3.2 approve:登记写入 cycleId,同步 requirementCycle.approved*;status 显示轮次', async () => {
  const { rt, slot } = makeRt({ files: { [REQ_REL]: '需求:登录\n', [ACTIVE_REL]: 'active\n' } })
  rt.askUserEvidence = () => ({ seen: true, match: 'cwd' })
  rt.writeWorkspace = async () => ({ ok: true })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'approve', { root: '/proj', note: '用户确认' }, {})
  assert.equal(res.status, 'approved')
  assert.equal(res.cycle, 1)
  assert.equal(res.cycleLabel, '第1轮')
  assert.equal(slot.requirement.cycleId, 1, '批准记录必须带 cycleId(门按它判轮次)')
  assert.equal(slot.requirementCycle.id, 1)
  assert.equal(slot.requirementCycle.approvedDigest, res.digest)
  assert.ok(slot.requirementCycle.approvedAt, 'approvedAt 必须写入')
  assert.equal(slot.requirementCycle.approvedBy, 'user')

  const st = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(st.requirementCycle.id, 1)
  assert.equal(st.requirementCycle.approved, true)
  assert.equal(st.requirementCycle.approvedDigest, res.digest)
  const text = tools.renderState(st)[0].text
  assert.match(text, /需求轮次:第 1 轮\(已批准/)
  assert.match(String(st.requirementView), /第1轮/)
})

test('0.3.2 save requirementApproval:旧登记路径同样写 cycleId(兼容)', async () => {
  const { rt, slot } = makeRt({ files: { [REQ_REL]: '需求:登录\n', [ACTIVE_REL]: 'active\n' } })
  rt.writeWorkspace = async () => ({ ok: true })
  const tools = createStateTools({ rt })
  const res = await call(tools, 'save', { root: '/proj', requirementApproval: { by: 'user', note: '确认' } }, {})
  assert.equal(res.requirementApproval.ok, true)
  assert.equal(res.requirementApproval.cycle, 1)
  assert.equal(slot.requirement.cycleId, 1)
  assert.equal(slot.requirementCycle.id, 1)
  assert.equal(slot.requirementCycle.approvedDigest, res.requirementApproval.digest)
})

test('0.3.2 status:批准属于旧轮 → approved=false 且文案点明"批准属于上一轮"', async () => {
  const docText = '需求:登录\n'
  const digest = sha256Hex(docText)
  const { rt, slot } = makeRt({
    files: { [REQ_REL]: docText, [ACTIVE_REL]: 'active\n' },
    slot: {
      requirementCycle: { id: 2, goalDigest: 'g2', goalText: '需求B', startedAt: '2026-01-01 00:00:00' },
      requirement: { digest, at: '2026-01-01 00:00:00', by: 'user', cycleId: 1, docPath: REQ_REL },
    },
  })
  const tools = createStateTools({ rt })
  const st = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(st.requirementCycle.id, 2)
  assert.equal(st.requirementCycle.approved, false, '旧轮批准不能算当前轮已批准')
  assert.equal(st.requirementCycle.approvedDigest, '')
  assert.match(String(st.requirementView), /批准属于上一轮/)
  assert.match(String(st.requirementView), /第 2 轮|第2轮/)
})

test('0.3.2 status:第 2 轮起,状态文档里的旧机读标记不能复活旧批准', async () => {
  const docText = '需求:登录\n'
  const digest = sha256Hex(docText)
  const marker = `<!-- dsh-dev-workflow:req-approval ${JSON.stringify({ digest, by: 'user', at: '2026-01-01 00:00:00' })} -->`
  const stateDoc = `# 流程状态\n\n## 需求确认\n- ✅ 已登记:by=user\n${marker}\n\n## 当前进度\n- x\n`
  const { rt, slot } = makeRt({
    files: { [REQ_REL]: docText, [ACTIVE_REL]: 'active\n', [STATE_REL]: stateDoc },
    slot: {
      requirementCycle: { id: 2, goalDigest: 'g2', goalText: '需求B', startedAt: '2026-01-01 00:00:00' },
      requirement: null,
    },
  })
  const tools = createStateTools({ rt })
  const st = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(slot.requirement, null, 'status 只读,不写批准')
  assert.equal(st.requirementCycle.id, 2)
  assert.equal(st.requirementCycle.approved, false, '恢复标记只对第 1 轮有效')
  assert.match(String(st.requirementView), /批准属于上一轮/)
})

// ── 0.4.0 / 阶段2:status 呈现自动续跑(autoFlow) ────────────────────────────

test('0.4.0 status:带 autoFlow 摘要(enabled/halted/goal/budget),不需要 .active engine=on;渲染不刷屏', async () => {
  const { rt, slot } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  slot.autoFlow = {
    enabled: true, goal: '做记账应用', goalDigest: 'd1', startedAt: '2026-12-04 10:00:00',
    halted: false, lastTickAt: '2026-12-04 10:01:00', lastError: '',
  }
  const tools = createStateTools({ rt })
  const st = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(st.autoFlow.enabled, true)
  assert.equal(st.autoFlow.halted, false)
  assert.equal(st.autoFlow.goal, '做记账应用')
  assert.equal(st.autoFlow.budget.maxSpawnsPerStep, 2)
  assert.equal(st.autoFlow.budget.maxActionsPerStep, 3)
  assert.equal(st.autoFlow.optIn.ok, true, '.active 没有 engine=on,autoFlow 仍放行')
  const text = tools.renderState(st)[0].text
  assert.match(text, /自动续跑:✓ 开启/)
  assert.match(text, /做记账应用/)
  assert.match(text, /最近 tick=2026-12-04 10:01:00/)
  // halted:保留 enabled,渲染"已停(halted)"
  slot.autoFlow = Object.assign({}, slot.autoFlow, { halted: true })
  const stHalted = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(stHalted.autoFlow.halted, true)
  assert.equal(stHalted.autoFlow.enabled, true)
  assert.match(tools.renderState(stHalted)[0].text, /自动续跑:⏸ 已停\(halted\)/)
  // engine off 后:enabled=false,goal 仍留作审计,渲染 ✗ 关 + 原因
  slot.autoFlow = Object.assign({}, slot.autoFlow, { halted: false, enabled: false })
  const stOff = await call(tools, 'status', { root: '/proj' }, {})
  assert.equal(stOff.autoFlow.enabled, false)
  const offText = tools.renderState(stOff)[0].text
  assert.match(offText, /自动续跑:✗ 关/)
  assert.match(offText, /autoflow_off/)
})

test('0.4.0 status:未激活分支也带 autoFlow 默认摘要;旧槽(没有 autoFlow)安全', async () => {
  // 未激活(没有 .active / 状态文档):status 仍回结构化 autoFlow
  const env = makeRt({})
  env.slot.autoFlow = {
    enabled: true, goal: 'g', goalDigest: 'd', startedAt: '2026-12-04 10:00:00',
    halted: false, lastTickAt: '', lastError: '',
  }
  const st = await call(createStateTools({ rt: env.rt }), 'status', { root: '/proj' }, {})
  assert.equal(st.status, 'inactive')
  assert.equal(st.autoFlow.enabled, true)
  assert.equal(st.autoFlow.goal, 'g')
  // 旧槽(没有 autoFlow):默认关 + 预算字段齐全,且不抛
  const fresh = makeRt({})
  const st2 = await call(createStateTools({ rt: fresh.rt }), 'status', { root: '/proj' }, {})
  assert.equal(st2.autoFlow.enabled, false)
  assert.equal(st2.autoFlow.halted, false)
  assert.equal(st2.autoFlow.goal, '')
  assert.equal(st2.autoFlow.budget.failuresBeforeHalt, 2)
})
