/**
 * delivery.js 单测(0.2.2:subagent 树直投)。
 *
 * 旧 Team mailbox(`spawnTeammate/sendMessage/listMembers/tryMembership`)在 0.2.2
 * 已不存在;这里断言的是新协议:
 *   · `subagents.sendMessage(sender, targetId, ContentBlock[], {signal})`;
 *   · 发件人就是调用者(角色/主会话);
 *   · 失败时把 code/reason 原样回传,由 relay 决定是否用 root 代投。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createDelivery,
  allocateSubagentName,
  normalizeRootKey,
  rootTagFor,
  SUBAGENT_NAME_RE,
} from '../lib/delivery.js'

const ROOT = 'F:/fake/project'

function makeCtx(over = {}) {
  const calls = { sendMessage: [] }
  const modes = { send: 'ok' }
  const sub = {
    async startActivation() { return { childId: 'child-1', messageId: 'm-1' } },
    async sendMessage(sender, targetId, content, options) {
      calls.sendMessage.push({ sender, targetId, content, options })
      if (modes.send === 'throw') {
        const e = new Error('UNAUTHORIZED: outside tree')
        e.code = 'UNAUTHORIZED'
        throw e
      }
      return 'msg-1'
    },
    ...(over.sub || {}),
  }
  const services = new Map([['subagents', sub]])
  const ctx = {
    get: (n) => services.get(n) || null,
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    logger: { warn() {} },
  }
  return { ctx, calls, modes, sub }
}

test('subagentsAvailable/channelFor:有 startActivation+sendMessage 即直投;缺失如实不可用', () => {
  const { ctx } = makeCtx()
  const d = createDelivery({ ctx, name: 'test' })
  assert.equal(d.subagentsAvailable(), true)
  assert.equal(d.channelFor().channel, 'direct')
  const empty = createDelivery({ ctx: { get: () => null }, name: 'test' })
  assert.equal(empty.subagentsAvailable(), false)
  assert.equal(empty.channelFor().channel, 'none')
})

test('deliver:sendMessage(sender,targetId,content,{signal}) 形状正确,发件人传调用者本人', async () => {
  const { ctx, calls } = makeCtx()
  const d = createDelivery({ ctx, name: 'test' })
  const sender = { id: 'agent-be' }
  const plan = d.planDirect({ sender, targetId: 'agent-arch', role: 'arch', text: '契约请确认' })
  const res = await d.deliver(plan)
  assert.equal(res.ok, true)
  assert.equal(res.via, 'subagent-direct')
  assert.equal(res.messageId, 'msg-1')
  assert.equal(calls.sendMessage.length, 1)
  assert.equal(calls.sendMessage[0].sender.id, 'agent-be')
  assert.equal(calls.sendMessage[0].targetId, 'agent-arch')
  assert.deepEqual(calls.sendMessage[0].content, [{ type: 'text', text: '契约请确认' }])
  assert.ok(calls.sendMessage[0].options.signal && typeof calls.sendMessage[0].options.signal.aborted === 'boolean')
})

test('deliver:失败回传 code/reason,不谎报成功', async () => {
  const { ctx, modes } = makeCtx()
  const d = createDelivery({ ctx, name: 'test' })
  modes.send = 'throw'
  const res = await d.deliver(d.planDirect({ sender: { id: 'a' }, targetId: 'b', role: 'b', text: 'x' }))
  assert.equal(res.ok, false)
  assert.equal(res.code, 'UNAUTHORIZED')
  assert.match(res.reason, /outside tree/)
})

test('planProxy:发件人是调度者(root),用于直投失败后的同树代投', () => {
  const { ctx } = makeCtx()
  const d = createDelivery({ ctx, name: 'test' })
  const plan = d.planProxy({ sender: { id: 'main' }, targetId: 'agent-arch', role: 'arch', text: 'x' })
  assert.equal(plan.channel, 'proxy')
  assert.equal(plan.via, 'scheduler-proxy')
  assert.equal(plan.sender.id, 'main')
})

test('lifetimeSignal:插件卸载时 abort 在飞投递', () => {
  const { ctx } = makeCtx()
  let dispose = null
  ctx.effect = (fn) => { dispose = fn(); return () => {} }
  const d = createDelivery({ ctx, name: 'test' })
  assert.equal(d.lifetimeSignal.aborted, false)
  dispose()
  assert.equal(d.lifetimeSignal.aborted, true)
})

test('allocateSubagentName:记录优先 / 裸名 / 保留 lead / 非法名走项目后缀 / 32 字符内', () => {
  assert.equal(allocateSubagentName('arch', ROOT, {}).name, 'arch')
  assert.equal(allocateSubagentName('arch', ROOT, { subagentNames: { arch: 'arch-abc12345' } }).name, 'arch-abc12345')
  assert.equal(allocateSubagentName('lead', ROOT, {}).name, `lead-${rootTagFor(ROOT)}`)
  assert.equal(allocateSubagentName('bad_name', ROOT, {}).name, `role-${rootTagFor(ROOT)}`)
  assert.ok(allocateSubagentName('x'.repeat(40), ROOT, {}).name.length <= 32)
  assert.equal(SUBAGENT_NAME_RE.test('arch-abc12345'), true)
  assert.equal(SUBAGENT_NAME_RE.test('lead'), true)
  assert.equal(SUBAGENT_NAME_RE.test('bad_name'), false)
})

test('normalizeRootKey/rootTagFor:同目录不同写法同 tag', () => {
  assert.equal(normalizeRootKey('C:\\Proj\\'), 'c:/Proj')
  assert.equal(rootTagFor('C:\\Proj\\'), rootTagFor('c:/Proj'))
})
