#!/usr/bin/env node
/**
 * dsh-dev-workflow — **发布前一条命令**(WP-22 / Q-08)。
 *
 * 依次跑:
 *   1. `node scripts/run-tests.mjs`(全量单测)
 *   2. `node scripts/check-host-contract.mjs --require`(宿主契约;无宿主的机器显式标黄跳过)
 *   3. `node scripts/measure-tokens.mjs`(若存在;Token 基线/阈值)
 *   4. `node scripts/sync-preset.mjs --check`(若存在;预设行快照漂移)
 *   5. `node scripts/check-docs.mjs`(若存在;文档/计数漂移)
 *
 * 设计口径(与修复路线 §4.1 一致):
 *   · **跳过 ≠ 通过**:无宿主时打印 `⚠️ SKIPPED` 且退出码仍为 0(本地开发机),
 *     但加 `--strict` 后跳过也算失败(CI/发布机);
 *   · 任何一步非 0 → 立刻停并返回该退出码;
 *   · 子进程用 `stdio: 'inherit'`(DSH 沙箱禁管道 stdio;继承输出不受影响)。
 *
 * 用法:
 *   node scripts/preflight.mjs                 # 本地开发(缺宿主标黄)
 *   node scripts/preflight.mjs --strict        # 发布/CI(缺宿主=失败)
 *   node scripts/preflight.mjs --skip-tests    # 只跑契约/Token/文档(调试用)
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const argv = process.argv.slice(2)
const strict = argv.includes('--strict')
const skipTests = argv.includes('--skip-tests')

function run(script, args, options = {}) {
  const file = path.join(ROOT, 'scripts', script)
  if (!fs.existsSync(file)) {
    if (options.optional === true) {
      console.log(`⚠️ SKIPPED(可选):scripts/${script} 不存在(尚未落地该工作包)`)
      return { code: 0, skipped: true }
    }
    console.error(`✗ 缺少 scripts/${script}`)
    return { code: 1, skipped: false }
  }
  console.log(`\n▶ node scripts/${script}${args.length > 0 ? ` ${args.join(' ')}` : ''}`)
  const res = spawnSync(process.execPath, [file, ...args], { cwd: ROOT, stdio: 'inherit' })
  return { code: typeof res.status === 'number' ? res.status : 1, skipped: false }
}

const steps = []
if (!skipTests) steps.push({ name: '单元测试', script: 'run-tests.mjs', args: [], optional: false })
steps.push({ name: '宿主契约', script: 'check-host-contract.mjs', args: ['--require'], optional: false, allowNoHost: true })
steps.push({ name: 'Token 基线', script: 'measure-tokens.mjs', args: [], optional: true })
steps.push({ name: '预设行快照', script: 'sync-preset.mjs', args: ['--check'], optional: true })
steps.push({ name: '路线覆盖', script: 'check-roadmap.mjs', args: [], optional: true })
steps.push({ name: '文档一致性', script: 'check-docs.mjs', args: [], optional: true })

let failed = 0
const skipped = []
for (const step of steps) {
  const out = run(step.script, step.args, step)
  if (out.skipped) { skipped.push(step.name); continue }
  if (out.code !== 0) {
    // 无宿主:check-host-contract --require 会 exit 2。本地允许标黄跳过,strict 下失败。
    if (step.allowNoHost === true && out.code === 2) {
      skipped.push(`${step.name}(无宿主/契约缺失)`)
      console.log('⚠️ SKIPPED:宿主契约未检查(本机没有可用的 DSH 安装)。这**不是通过**:发布/CI 请用 --strict。')
      if (strict) { failed = 2; break }
      continue
    }
    failed = out.code
    break
  }
}

console.log('\n──────────────── 预检结果 ────────────────')
console.log(failed === 0 ? '✅ 预检通过' : `✗ 预检失败(退出码 ${failed})`)
if (skipped.length > 0) {
  console.log(`⚠️ 跳过 ${skipped.length} 项(跳过 ≠ 通过):${skipped.join('、')}`)
  if (strict) {
    console.log('✗ --strict:不允许跳过')
    if (failed === 0) failed = 2
  }
}
process.exit(failed)
