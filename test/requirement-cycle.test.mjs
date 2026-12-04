/**
 * requirement-cycle.js 单测:**需求轮次**纯函数。
 *
 * 覆盖 0.3.2 的破坏性口径:
 *   · 同一个 goal(重试/补派)不新开轮次;新 goal 才新开并**清空旧批准**;
 *   · 空 goal 不新开;旧槽(没有 requirementCycle)按第 1 轮兼容;
 *   · 批准只认当前轮;第 2 轮起不能靠状态文档的旧机读标记恢复;
 *   · store 合并用:id 大者胜出,同 id 取更新/信息更全者。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  normalizeGoalText,
  goalDigest,
  cycleOf,
  ensureRequirementCycle,
  approvalMatchesCycle,
  approvalCoversCycle,
  bindingCycleId,
  cycleLabel,
  cycleChangedText,
  defaultRequirementCycle,
  normalizeRequirementCycle,
  mergeRequirementCycle,
} from '../lib/requirement-cycle.js'

test('normalizeGoalText/goalDigest:去首尾 + 折叠空白;空 goal 指纹为空串', () => {
  assert.equal(normalizeGoalText('  做 一个\t登录页 \n'), '做 一个 登录页')
  assert.equal(normalizeGoalText(''), '')
  assert.equal(normalizeGoalText(null), '')
  // 空白差异不算新 goal(折叠后同一个词序列)
  assert.equal(goalDigest('做 登录页'), goalDigest('  做\n登录页  '))
  assert.notEqual(goalDigest('做 登录页'), goalDigest('做 注册页'))
  assert.notEqual(goalDigest('做 登录页'), goalDigest('做登录页'), '空白折叠不是删空白')
  assert.equal(goalDigest(''), '')
  assert.match(goalDigest('x'), /^[0-9a-f]{64}$/)
})

test('cycleOf:没有 requirementCycle 的旧槽 = 第 1 轮;旧 requirement 按 legacy 填 approved*', () => {
  const fresh = cycleOf({})
  assert.equal(fresh.id, 1)
  assert.equal(fresh.goalDigest, '')
  assert.equal(fresh.approvedDigest, '')

  const legacy = cycleOf({ requirement: { digest: 'abc', at: 'T1', by: 'user' } })
  assert.equal(legacy.id, 1)
  assert.equal(legacy.approvedDigest, 'abc')
  assert.equal(legacy.approvedAt, 'T1')
  assert.equal(legacy.approvedBy, 'user')

  // 旧批准带 cycleId=1 也兼容;cycleId=2 不会被塞进第 1 轮
  assert.equal(cycleOf({ requirement: { digest: 'x', cycleId: 1 } }).approvedDigest, 'x')
  assert.equal(cycleOf({ requirement: { digest: 'x', cycleId: 2 } }).approvedDigest, '')
})

test('ensureRequirementCycle:同一 goal 不新开(重试/补派不打断);新 goal 开新轮并清批准', () => {
  const slot = { requirement: { digest: 'old', at: 'T0', by: 'user', cycleId: 1 }, requirementHistory: [{ digest: 'old', at: 'T0' }] }
  const first = ensureRequirementCycle(slot, '需求A', 'T1')
  assert.equal(first.changed, true)
  assert.equal(first.id, 1)
  assert.equal(first.goalDigest, goalDigest('需求A'))
  assert.equal(slot.requirement.digest, 'old', '建第 1 轮不丢旧批准(升级兼容)')
  assert.equal(slot.requirementCycle.approvedDigest, 'old')

  // 同一个 goal(哪怕空白写法不同)→ 不新开,批准保留
  const retry = ensureRequirementCycle(slot, '  需求A ', 'T2')
  assert.equal(retry.changed, false)
  assert.equal(retry.id, 1)
  assert.equal(slot.requirement.digest, 'old')

  // 新 goal → 第 2 轮;批准被清空,历史保留
  const next = ensureRequirementCycle(slot, '需求B', 'T3')
  assert.equal(next.changed, true)
  assert.equal(next.id, 2)
  assert.equal(slot.requirement, null, '新轮必须清空旧批准')
  assert.equal(slot.requirementCycle.id, 2)
  assert.equal(slot.requirementCycle.goalText, '需求B')
  assert.equal(slot.requirementCycle.startedAt, 'T3')
  assert.equal(slot.requirementCycle.approvedDigest, '')
  assert.equal(slot.requirementHistory.length, 1, '历史保留供审计')

  // 再来一次同一个新 goal → 不新开
  assert.equal(ensureRequirementCycle(slot, '需求B').changed, false)
})

test('ensureRequirementCycle:空 goal 不新开轮次', () => {
  const slot = {}
  const made = ensureRequirementCycle(slot, '', 'T1')
  assert.equal(made.changed, true, '无轮次时建立第 1 轮(但 goal 为空)')
  assert.equal(made.id, 1)
  assert.equal(slot.requirementCycle.goalDigest, '')
  const again = ensureRequirementCycle(slot, '   ', 'T2')
  assert.equal(again.changed, false)
  assert.equal(slot.requirementCycle.startedAt, 'T1', '空 goal 不动 startedAt')
})

test('approvalMatchesCycle / approvalCoversCycle:批准只认当前轮;恢复标记只认第 1 轮', () => {
  const slot = { requirement: { digest: 'x', cycleId: 2 }, requirementCycle: { id: 2 } }
  assert.equal(approvalMatchesCycle(slot, 2), true)
  assert.equal(approvalMatchesCycle(slot, 1), false)

  // 没有插件侧记录 → 恢复标记只在第 1 轮被接受(否则旧标记会复活旧批准)
  assert.equal(approvalCoversCycle({}, 1, { restored: true }), true)
  assert.equal(approvalCoversCycle({}, 2, { restored: true }), false)
  assert.equal(approvalCoversCycle({}, 1, { restored: false }), false)
  // 有插件侧记录时必须以 cycleId 为准(哪怕门是恢复来的)
  assert.equal(approvalCoversCycle({ requirement: { digest: 'x', cycleId: 1 } }, 2, { restored: true }), false)
})

test('bindingCycleId / cycleLabel:旧绑定缺省第 1 轮;标签形如 第N轮', () => {
  assert.equal(bindingCycleId(null), 1)
  assert.equal(bindingCycleId({}), 1)
  assert.equal(bindingCycleId({ cycleId: 2 }), 2)
  assert.equal(bindingCycleId({ cycleId: '3' }), 3)
  assert.equal(cycleLabel(1), '第1轮')
  assert.equal(cycleLabel({ id: 2 }), '第2轮')
  assert.equal(cycleLabel({ requirementCycle: { id: 3 } }), '第3轮')
  assert.match(cycleChangedText({ cycleId: 2, digestWas: 'aaa', digestNow: 'bbb' }), /批准属于上一轮.*第 2 轮/)
})

test('mergeRequirementCycle:id 大者胜出;同 id 取更新/信息更全者;同 id 不同批准标冲突', () => {
  const older = { id: 1, goalDigest: 'g1', goalText: 'A', startedAt: 'T1', approvedDigest: 'ap1', approvedAt: 'T2', approvedBy: 'user' }
  const newer = { id: 2, goalDigest: 'g2', goalText: 'B', startedAt: 'T3', approvedDigest: '', approvedAt: '', approvedBy: '' }
  const m1 = mergeRequirementCycle(older, newer)
  assert.equal(m1.record.id, 2)
  assert.equal(m1.record.approvedDigest, '')
  assert.equal(m1.conflict, false)

  // 同 id:一侧已批准、一侧没有 → 选已批准的(同轮内信息互补)
  const blank = { id: 2, goalDigest: 'g2', goalText: 'B', startedAt: 'T3', approvedDigest: '', approvedAt: '', approvedBy: '' }
  const approved = { id: 2, goalDigest: 'g2', goalText: 'B', startedAt: 'T3', approvedDigest: 'x', approvedAt: 'T4', approvedBy: 'user' }
  const m2 = mergeRequirementCycle(blank, approved)
  assert.equal(m2.record.approvedDigest, 'x')
  assert.equal(m2.conflict, false)

  // 同 id 不同批准 → 保留判定胜者 + conflict=true(不静默丢)
  const apA = { id: 2, goalDigest: 'g2', approvedDigest: 'aaa', approvedAt: '2026-01-01 00:00:04' }
  const apB = { id: 2, goalDigest: 'g2', approvedDigest: 'bbb', approvedAt: '2026-01-01 00:00:05' }
  const m3 = mergeRequirementCycle(apA, apB)
  assert.equal(m3.record.approvedDigest, 'bbb', 'approvedAt 较新者胜出')
  assert.equal(m3.conflict, true)
})

test('normalizeRequirementCycle:缺省/坏形状归一幂等', () => {
  assert.deepEqual(normalizeRequirementCycle(null), defaultRequirementCycle())
  const once = normalizeRequirementCycle({ id: '3', goalText: '  需 求 ', approvedBy: 'user' })
  assert.equal(once.id, 3)
  assert.equal(once.goalText, '需 求')
  assert.equal(once.goalDigest, '', '没有 goalDigest 就是空(不能凭 goalText 猜)')
  assert.deepEqual(normalizeRequirementCycle(once), once)
})
