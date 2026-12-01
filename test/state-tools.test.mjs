/**
 * state-tools.js 回归测试:.active 保留既有键、requirementApproval 参数校验、
 * 写盘失败回执、progress 截断、版本自证、gate 来源、doc_unreadable 文案。
 * 用注入的假工作区/假 store,不触碰真实文件系统与 ~/.dsh。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createGate } from '../lib/gate.js'
import { createStateTools, LIMITS, activeSuggestion } from '../lib/state-tools.js'
import { normalizeSlot } from '../lib/store.js'
import { sha256Hex } from '../lib/utils.js'

const ACTIVE_REL = 'docs/workflow/.active'
const STATE_REL = 'docs/workflow/流程状态.md'
const REQ_REL = 'docs/workflow/项目经理.md'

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
  const store = {
    state: { projects: {}, activeProjects: Object.assign({}, opts.activeProjects || {}), presetSuppressed: {}, activeProfiles: {} },
    health: { error: opts.storeError || '' },
    slotOf(root) { store.state.projects[root] = slot; return slot },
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
    roles: { roleSlotOfAgent: () => null },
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

test('activeSuggestion:保留注释/未知键/profile/approval,清掉 off 与旧 stateName', () => {
  const cur = ['# 这是注释', 'off', 'profile=mini', 'approval=skip', 'stateName=old', 'custom=1'].join('\n')
  const out = activeSuggestion(cur, 'newflow')
  assert.equal(out.split('\n')[0], 'active')
  assert.match(out, /^# 这是注释$/m)
  assert.match(out, /^profile=mini$/m)
  assert.match(out, /^approval=skip$/m)
  assert.match(out, /^custom=1$/m)
  assert.match(out, /^stateName=newflow$/m)
  assert.equal(/stateName=old/.test(out), false)
  assert.equal(/^off$/m.test(out), false)
})

test('workflow_state_use:重写 .active 时保留既有其它行', async () => {
  const { rt } = makeRt({
    files: { [ACTIVE_REL]: '# 注释行\nprofile=mini\napproval=skip\nunknown=1\nstateName=old\n' },
  })
  const { useTool } = createStateTools({ rt })
  const res = await useTool.execute({ root: '/proj', stateName: 'newflow' }, {})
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
  const { saveTool } = createStateTools({ rt })
  const res = await saveTool.execute({ root: '/proj', requirementApproval: {} }, {})
  assert.equal(res.requirementApproval.ok, false)
  assert.equal(res.requirementApproval.reason, 'invalid_param')
  assert.equal(slot.requirement, null)
  assert.equal(store.state.projects['/proj'], slot)
})

test('requirementApproval:正常登记带 docPath;空需求文档被拒', async () => {
  const ok = makeRt({ files: { [REQ_REL]: '需求:登录\n' } })
  const okTools = createStateTools({ rt: ok.rt })
  const res = await okTools.saveTool.execute({ root: '/proj', requirementApproval: { by: 'user', note: '用户确认' } }, {})
  assert.equal(res.requirementApproval.ok, true)
  assert.equal(res.requirementApproval.docPath, REQ_REL)

  const empty = makeRt({ files: { [REQ_REL]: '' } })
  const emptyTools = createStateTools({ rt: empty.rt })
  const res2 = await emptyTools.saveTool.execute({ root: '/proj', requirementApproval: { by: 'user' } }, {})
  assert.equal(res2.requirementApproval.ok, false)
  assert.equal(res2.requirementApproval.reason, 'doc_empty')
})

test('save 失败回执:明说未持久化,render 也可见', async () => {
  const { rt } = makeRt({ files: { [REQ_REL]: '需求:登录\n' }, saveResult: false, storeError: '获取状态锁失败' })
  const tools = createStateTools({ rt })
  const res = await tools.saveTool.execute({ root: '/proj', role: 'pm', nextStep: '继续', requirementApproval: { by: 'user' } }, {})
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
  const res = await tools.statusTool.execute({ root: '/proj' }, {})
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
})

test('status:记住的开工记忆 → gate=remembered;load 同样带 gateSource', async () => {
  const { rt, store, slot } = makeRt({})
  store.state.activeProjects['/proj'] = { at: '2026-01-01 00:00:00', reason: 'kickoff' }
  store.state.projects['/proj'] = slot
  const tools = createStateTools({ rt })
  const st = await tools.statusTool.execute({ root: '/proj' }, {})
  assert.equal(st.gate, 'remembered')
  assert.equal(st.hasState, false)

  const { rt: rt2 } = makeRt({ files: { [STATE_REL]: baseStateDoc } })
  const tools2 = createStateTools({ rt: rt2 })
  const ld = await tools2.loadTool.execute({ root: '/proj' }, {})
  assert.equal(ld.status, 'loaded')
  assert.equal(ld.gate, 'state-doc')
  assert.equal(ld.gateSource, 'state-doc')
  assert.ok(ld.versions)
})

test('status:.active 读取失败 → inactive/unreadable 且如实标注', async () => {
  const { rt } = makeRt({ errors: { [ACTIVE_REL]: 'EACCES: permission denied' } })
  const tools = createStateTools({ rt })
  const res = await tools.statusTool.execute({ root: '/proj' }, {})
  assert.equal(res.status, 'inactive')
  assert.equal(res.gate, 'unreadable')
  assert.match(String(res.note), /读取失败/)
  const sv = await tools.saveTool.execute({ root: '/proj', role: 'pm' }, {})
  assert.equal(sv.status, 'inactive')
  assert.equal(sv.gate, 'unreadable')
})

test('需求文档读取失败:status 文案单列"读不出",不再假装未登记', async () => {
  const { rt } = makeRt({
    files: { [ACTIVE_REL]: 'active\n' },
    errors: { [REQ_REL]: 'EACCES: permission denied' },
  })
  const tools = createStateTools({ rt })
  const res = await tools.statusTool.execute({ root: '/proj' }, {})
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
  const res = await tools.loadTool.execute({ root: '/proj' }, {})
  assert.equal(res.status, 'loaded')
  assert.match(String(res.requirementView), /读不出/)
  assert.match(String(res.requirement), /读取失败/)
  assert.match(String(res.requirement), /按未确认处理/)
})

test('save:自动激活要如实回报(autoActivated + reverseActivated)', async () => {
  const { rt, store } = makeRt({})
  const tools = createStateTools({ rt })
  const res = await tools.saveTool.execute({ root: '/proj', role: 'pm', nextStep: 'x' }, {})
  assert.equal(res.autoActivated, true)
  assert.deepEqual(store.state.activeProjects['/proj'] && store.state.activeProjects['/proj'].reason, 'workflow_state_save')
  assert.equal(res.reverseActivated, 'relay action=deactivate')
})

// ── D1:.active 结构化告警 ────────────────────────────────────────────────────

test('D1: status 回执带 gateWarn,render 出 ⚠️ .active 告警;拼错 off 仍是文件激活', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'offf\n', [STATE_REL]: baseStateDoc } })
  const tools = createStateTools({ rt })
  const res = await tools.statusTool.execute({ root: '/proj' }, {})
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
  const res = await tools.statusTool.execute({ root: '/proj' }, {})
  assert.deepEqual(res.gateWarn, [])
  assert.equal(/\.active 告警/.test(tools.renderState(res)[0].text), false)
})

test('D1: 未激活项目也带 gateWarn(空数组),回执形状稳定', async () => {
  const { rt } = makeRt({})
  const tools = createStateTools({ rt })
  const res = await tools.statusTool.execute({ root: '/proj' }, {})
  assert.equal(res.status, 'inactive')
  assert.deepEqual(res.gateWarn, [])
})

// ── M1:落盘对账 ─────────────────────────────────────────────────────────────

test('M1: save 回执带 documentSha256/bytes(对 documentText 整串),并把引用记进项目槽', async () => {
  const { rt, slot } = makeRt({})
  const tools = createStateTools({ rt })
  const res = await tools.saveTool.execute({ root: '/proj', role: 'arch', nextStep: '④ 质检员' }, {})
  assert.equal(res.status, 'rendered')
  assert.doesNotMatch(String(res.documentText), /BEGIN 流程状态/)
  assert.equal(res.documentSha256, sha256Hex(res.documentText))
  assert.equal(res.bytes, Buffer.byteLength(String(res.documentText), 'utf8'))
  assert.ok(Number(res.bytes) > 0)
  assert.deepEqual(Object.keys(slot.lastSaveDigest).sort(), ['at', 'bytes', 'relPath', 'sha256'])
  assert.equal(slot.lastSaveDigest.sha256, res.documentSha256)
  assert.equal(slot.lastSaveDigest.bytes, res.bytes)
  assert.equal(slot.lastSaveDigest.relPath, STATE_REL)
  assert.match(String(slot.lastSaveDigest.at), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
})

test('M1: status 对账 —— 一致 match=true;被追加 match=false;文件缺失 match=false 且给 reason', async () => {
  const { rt, files } = makeRt({})
  const tools = createStateTools({ rt })
  const save = await tools.saveTool.execute({ root: '/proj', role: 'arch' }, {})

  // ① 会话把回执全文 write 落盘 → 一致
  files[STATE_REL] = save.documentText
  const st = await tools.statusTool.execute({ root: '/proj' }, {})
  const pc = st.persistCheck
  assert.equal(pc.match, true)
  assert.equal(pc.expected, save.documentSha256)
  assert.equal(pc.actual, save.documentSha256)
  assert.equal(pc.relPath, STATE_REL)
  assert.equal(pc.at, rt.store.state.projects['/proj'].lastSaveDigest.at)
  assert.match(tools.renderState(st)[0].text, /落盘对账:✓/)

  // ② 文件被追加 → 漂移
  files[STATE_REL] = `${save.documentText}\n<!-- drift -->\n`
  const st2 = await tools.statusTool.execute({ root: '/proj' }, {})
  assert.equal(st2.persistCheck.match, false)
  assert.equal(st2.persistCheck.expected, save.documentSha256)
  assert.notEqual(st2.persistCheck.actual, save.documentSha256)
  assert.match(String(st2.persistCheck.reason), /不一致/)
  assert.match(tools.renderState(st2)[0].text, /⚠️ 落盘不一致/)

  // ③ 文件缺失(未落盘/被删) → 也不冒充一致
  delete files[STATE_REL]
  const st3 = await tools.statusTool.execute({ root: '/proj' }, {})
  assert.equal(st3.persistCheck.match, false)
  assert.equal(st3.persistCheck.actual, '')
  assert.match(String(st3.persistCheck.reason), /不存在/)
  assert.match(tools.renderState(st3)[0].text, /⚠️ 落盘不一致/)
})

test('M1: status 对账只读 —— 不触发 save()(F-16b 不被破坏)', async () => {
  const { rt, files } = makeRt({})
  const tools = createStateTools({ rt })
  const save = await tools.saveTool.execute({ root: '/proj', role: 'arch' }, {})
  files[STATE_REL] = save.documentText
  let saves = 0
  rt.save = () => { saves += 1; return true }
  await tools.statusTool.execute({ root: '/proj' }, {})
  files[STATE_REL] = `${save.documentText}\ndrift\n`
  await tools.statusTool.execute({ root: '/proj' }, {})
  assert.equal(saves, 0, 'status 对账是只读的,不得写盘')
})

test('M1: 跨重载(save → 新实例 normalizeSlot 重载槽)→ status 仍能对账', async () => {
  const first = makeRt({})
  const tools1 = createStateTools({ rt: first.rt })
  const save = await tools1.saveTool.execute({ root: '/proj', role: 'arch', nextStep: 'x' }, {})
  first.files[STATE_REL] = save.documentText

  // 模拟落盘后重启:槽从 state.json 还原并过 normalizeSlot
  const persisted = JSON.parse(JSON.stringify(first.slot))
  const norm = normalizeSlot(persisted)
  assert.ok(norm.slot)
  assert.equal(norm.slot.lastSaveDigest.sha256, save.documentSha256, '槽字段必须跨重载保留')

  const second = makeRt({
    files: Object.assign({}, first.files),
    slot: norm.slot,
    activeProjects: { '/proj': { at: '2026-01-01 00:00:00', reason: 'kickoff' } },
  })
  const tools2 = createStateTools({ rt: second.rt })
  const st = await tools2.statusTool.execute({ root: '/proj' }, {})
  assert.equal(st.gate, 'remembered')
  assert.equal(st.persistCheck.match, true)
  assert.equal(st.persistCheck.expected, save.documentSha256)
  assert.equal(st.persistCheck.relPath, STATE_REL)
})

test('M1: 没有落盘记录时不冒充结论(match=null + reason)', async () => {
  const { rt } = makeRt({ files: { [ACTIVE_REL]: 'active\n', [STATE_REL]: baseStateDoc } })
  const tools = createStateTools({ rt })
  const st = await tools.statusTool.execute({ root: '/proj' }, {})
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
  const res = await tools.saveTool.execute({ root: '/proj', role: 'arch' }, {})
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
  const res = await tools.useTool.execute({ root: '/proj', stateName: '需求A' }, {})
  assert.equal(res.written, true)
  assert.equal(written[0].rel, ACTIVE_REL)
  assert.match(written[0].text, /stateName=需求A/)
  assert.doesNotMatch(written[0].text, /BEGIN 流程状态/)
})


test('save 两次:正文不带 BEGIN/END,不会把标记套两层', async () => {
  const { rt, files } = makeRt({})
  const tools = createStateTools({ rt })
  const first = await tools.saveTool.execute({ root: '/proj', role: 'arch' }, {})
  assert.doesNotMatch(String(first.documentText), /BEGIN 流程状态/)
  files[STATE_REL] = first.documentText
  const second = await tools.saveTool.execute({ root: '/proj', role: 'be', nextStep: 'qa' }, {})
  assert.doesNotMatch(String(second.documentText), /BEGIN 流程状态/)
  assert.match(String(second.documentText), /已完成:③ 后端开发/)
  assert.equal((String(second.documentText).match(/已完成:/g) || []).length >= 1, true)
})

test('save:台账 md 未导出时,回执同时给出"行已持久化"与导出入口', async () => {
  const { rt, slot } = makeRt({})
  slot.ledger.push({ ts: 'T', from: 'pm', to: 'arch', status: '✅ 已转发', note: '', summary: 'x' })
  const tools = createStateTools({ rt })
  const res = await tools.saveTool.execute({ root: '/proj' }, {})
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
  const res = await tools.saveTool.execute({ root: '/proj' }, {})
  assert.equal(res.todoOpen, 1)
  assert.match(String(res.todoNote), /整段覆盖/)
  assert.match(tools.renderState(res)[0].text, /整段覆盖/)
  const cleared = await tools.saveTool.execute({ root: '/proj', todos: [] }, {})
  assert.equal(cleared.todoOpen, 0)
  assert.equal(cleared.todoNote, undefined)
})
