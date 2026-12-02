/**
 * 宿主契约(静态)回归:从本机 app.asar 读 `@deepseek-ai/dsh-subagent` 的类型源,
 * 断言 0.2.2 的 `SubagentStartRequest` 仍是**扁平**形状(`parent`/`prompt` 在顶层);
 * 并核对“包存在 = package.json + exports 子路径可解析”,而不只是文件存在。
 *
 * 这不是“插件调用面”的测试(spawn.test.mjs 覆盖),而是**宿主契约漂移**的早期警报:
 * 上一版 P0 就是宿主从 rc.3 的 `{ request:{…} }` 改成扁平 spec,而单测把旧形状
 * 固化成了断言。没有可读宿主时**显式 skip 并写明原因**(跳过 ≠ 通过);
 * 不需要真实宿主的解析逻辑在 checker-args.test.mjs 里用合成 asar 覆盖。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { findHostAsar, openAsar, readAsarFile, closeAsar } from '../scripts/asar-read.mjs'
import { EXIT, asarReader, inspectHistoricalSubpaths, resolveExportTarget, runCli } from '../scripts/check-host-contract.mjs'

const asarPath = findHostAsar()
const NO_HOST_SKIP = asarPath === ''
  ? '需要本机 DSH 安装的 app.asar;该环境没有宿主,显式跳过(跳过 ≠ 通过)'
  : false

test('宿主 subagent 契约:SubagentStartRequest 是扁平形状', { skip: NO_HOST_SKIP }, () => {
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

test('宿主 agentTeams 契约:0.2.2 是任务板,没有 mailbox 方法', { skip: NO_HOST_SKIP }, () => {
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

test('当前宿主:导出子路径按 package.json exports 判定(list-agents 已移除,源文件仍在)', { skip: NO_HOST_SKIP }, () => {
  const asar = openAsar(asarPath)
  try {
    // 历史事故点:0.2.2-rc.5 删掉 `.../list-agents` 子路径,但 src 文件还在;
    // 只检查“文件存在”会漏掉它,必须查 exports。
    const controlPkg = JSON.parse(readAsarFile(asar, 'dsh/node_modules/@deepseek-ai/dsh-tool-subagent-control/package.json'))
    assert.equal(resolveExportTarget(controlPkg, 'list-agents').missing, true, 'list-agents 不应再被 exports 导出')
    assert.ok(asar.files.has('dsh/node_modules/@deepseek-ai/dsh-tool-subagent-control/src/list-agents.ts'), '源文件仍在,恰好说明不能拿文件存在当导出子路径可用')

    const [probe] = inspectHistoricalSubpaths(asarReader(asar))
    assert.equal(probe.status, 'removed')
    assert.match(probe.message, /list-agents/)
    assert.match(probe.message, /exports 已不再导出/)

    // 反例:当前快照实际引用的子路径必须能解析到 asar 里的文件。
    const managerPkg = JSON.parse(readAsarFile(asar, 'dsh/node_modules/@deepseek-ai/dsh-plugin-manager/package.json'))
    const tools = resolveExportTarget(managerPkg, 'tools')
    assert.ok(tools.target, '@deepseek-ai/dsh-plugin-manager/tools 应被 exports 导出')
    const toolsRel = `dsh/node_modules/@deepseek-ai/dsh-plugin-manager/${tools.target.replace(/^\.\//, '')}`
    assert.ok(asar.files.has(toolsRel), `exports 目标不在 asar: ${toolsRel}`)
  } finally {
    closeAsar(asar)
  }
})

test('检查器 --require 在真实宿主上 exit 0(需要本机 DSH 安装;无宿主显式跳过)', { skip: NO_HOST_SKIP }, async () => {
  const lines = []
  const errors = []
  const code = await runCli(['--require'], {
    candidates: [asarPath],
    log: (line) => lines.push(String(line)),
    logError: (line) => errors.push(String(line)),
  })
  assert.equal(code, EXIT.OK, [...errors, ...lines].join('\n'))
  assert.match(lines.join('\n'), /结果: OK\(0 项告警\)/)
  assert.match(lines.join('\n'), /\[OK\] 快照引用包与子路径检查:/)
})

function readAgentTeamSource(asar) {
  return readAsarFile(asar, 'dsh/node_modules/@deepseek-ai/dsh-agent-team/src/index.ts')
}
