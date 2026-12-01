/**
 * constants 基线:人格去项目化、环境事实分平台。
 *
 * 这些是“每个角色每轮都会付 token”的注入文本,回归时最容易被重新塞回项目专属细节。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { PERSONAS, ENV_NOTES, ENV_NOTES_BY_PLATFORM } from '../lib/constants.js'

test('PERSONAS:五个内置角色齐全,且不再包含项目专属事故数字/表名', () => {
  assert.deepEqual(Object.keys(PERSONAS).sort(), ['arch', 'be', 'fe', 'pm', 'qa'])
  const text = Object.values(PERSONAS).join('\n')
  // 这些是旧版从某个资产/折旧项目带进来的真实细节,不允许再出现。
  assert.doesNotMatch(text, /17220|48816|202608|cat_code|dep_amount|net_value|accum_dep|purchase_date|第\s*36\s*期|第\s*52\s*期/)
  assert.doesNotMatch(text, /资产\s*553|折旧算得对不对/)
  // 纪律本身还在。
  assert.match(String(PERSONAS.qa), /它在什么条件下会失败/)
  assert.match(String(PERSONAS.pm), /可复算命令/)
})

test('环境事实按平台分开:Windows 的 PowerShell/GBK 不注入 POSIX', () => {
  assert.match(ENV_NOTES_BY_PLATFORM.win32, /PowerShell 5\.1/)
  assert.match(ENV_NOTES_BY_PLATFORM.win32, /GBK/)
  assert.doesNotMatch(ENV_NOTES_BY_PLATFORM.dev, /PowerShell 5\.1|GBK/)
  assert.match(ENV_NOTES_BY_PLATFORM.dev, /POSIX/)
  assert.equal(ENV_NOTES, ENV_NOTES_BY_PLATFORM.win32)
})
