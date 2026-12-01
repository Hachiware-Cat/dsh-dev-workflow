#!/usr/bin/env node
/**
 * 测试入口：**进程内**依序 import 所有 test/*.test.mjs，再交给 node:test harness 统一报告。
 *
 * 为什么不直接 `node --test test/`：某些运行环境（Windows 沙箱 / 禁管道 stdio 的宿主）
 * 下，node:test 的默认多进程 runner 会以 `spawn EPERM` 失败 —— 测试本身没问题，是
 * 派生子进程被环境禁止。这里改为单进程加载：行为等价（同一套 node:test 断言），
 * 且退出码仍然由 harness 在失败时置为 1。
 *
 * 用法：
 *   node scripts/run-tests.mjs            # 全量
 *   node scripts/run-tests.mjs relay      # 只跑文件名包含 relay 的（调试用）
 */

import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const testDir = path.join(here, '..', 'test')
const filter = String(process.argv[2] || '').trim()

if (!fs.existsSync(testDir)) {
  console.error(`[run-tests] 测试目录不存在:${testDir}`)
  process.exit(2)
}

const files = fs.readdirSync(testDir)
  .filter((f) => f.endsWith('.test.mjs'))
  .filter((f) => filter === '' || f.includes(filter))
  .sort()

if (files.length === 0) {
  console.error(`[run-tests] 没有匹配的测试文件(filter=${filter || '(空)'})`)
  process.exit(2)
}

console.log(`[run-tests] 加载 ${files.length} 个测试文件：${files.join(', ')}`)
for (const file of files) {
  await import(pathToFileURL(path.join(testDir, file)).href)
}
// node:test harness 在事件循环清空后统一执行并汇报；失败时会把 process.exitCode 置 1。
