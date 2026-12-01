/**
 * 宿主契约(静态)回归:从本机 app.asar 读 `@deepseek-ai/dsh-subagent` 的类型源,
 * 断言 0.2.2 的 `SubagentStartRequest` 仍是**扁平**形状(`parent`/`prompt` 在顶层)。
 *
 * 这不是“插件调用面”的测试(spawn.test.mjs 覆盖),而是**宿主契约漂移**的早期警报:
 * 上一版 P0 就是宿主从 rc.3 的 `{ request:{…} }` 改成扁平 spec,而单测把旧形状
 * 固化成了断言。没有可读宿主时 skip(CI/无桌面安装)。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { findHostAsar, openAsar, readAsarFile, closeAsar } from '../scripts/asar-read.mjs'

const asarPath = findHostAsar()

test('宿主 subagent 契约:SubagentStartRequest 是扁平形状', { skip: asarPath === '' }, () => {
  const asar = openAsar(asarPath)
  try {
    const text = readAsarFile(asar, 'dsh/node_modules/@deepseek-ai/dsh-subagent/src/types.ts')
    assert.ok(text, '读不到 dsh-subagent/src/types.ts')
    const start = text.slice(text.indexOf('export interface SubagentStartRequest'), text.indexOf('export interface ResolvedSubagentStartRequest'))
    assert.match(start, /readonly parent: Agent/, 'SubagentStartRequest.parent 必须是顶层字段')
    assert.match(start, /readonly prompt: ContentBlock\[\]/, 'SubagentStartRequest.prompt 必须是顶层字段')
    assert.match(start, /readonly agentOptions\?: AgentOptions/, 'SubagentStartRequest.agentOptions 必须是顶层字段')
    const activation = text.slice(text.indexOf('export interface SubagentActivationSpec'), text.indexOf('export interface SubagentActivation '))
    assert.doesNotMatch(activation, /\breadonly request\b/, 'SubagentActivationSpec 不应再有旧 rc.3 的 request 包装')
  } finally {
    closeAsar(asar)
  }
})

test('宿主 agentTeams 契约:0.2.2 是任务板,没有 mailbox 方法', { skip: asarPath === '' }, () => {
  const asar = openAsar(asarPath)
  try {
    const text = readAgentTeamSource(asar)
    assert.ok(text, '读不到 dsh-agent-team 源')
    assert.match(text, /createTask\(/, 'agentTeams 应有 createTask')
    assert.match(text, /updateTask\(/, 'agentTeams 应有 updateTask')
    assert.doesNotMatch(text, /spawnTeammate\(/, 'agentTeams 不应再有旧 mailbox 的 spawnTeammate')
    assert.doesNotMatch(text, /tryMembership\(/, 'agentTeams 不应再有旧 mailbox 的 tryMembership')
  } finally {
    closeAsar(asar)
  }
})

function readAgentTeamSource(asar) {
  return readAsarFile(asar, 'dsh/node_modules/@deepseek-ai/dsh-agent-team/src/index.ts')
}
