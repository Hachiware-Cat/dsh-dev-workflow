/**
 * constants 基线:人格去项目化、环境事实分平台。
 *
 * 这些是“每个角色每轮都会付 token”的注入文本,回归时最容易被重新塞回项目专属细节。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PERSONAS,
  ENV_NOTES,
  ENV_NOTES_BY_PLATFORM,
  READONLY_ALLOW,
  READONLY_DENY,
  READONLY_SPAWN_DENY,
  READONLY_WRITE_GRANTS,
  READONLY_UNSAFE_ALLOW,
} from '../lib/constants.js'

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

/* ── 只读边界:allow-list 口径(WP-03 / A-04) ─────────────────────────────── */

test('READONLY_ALLOW:只读角色确实需要的工具在名单里', () => {
  for (const name of [
    'read', 'read_image', 'glob', 'grep', 'skill', 'relay', 'send_message', 'list_agents',
    'session_search', 'session_event_search', 'session_event_read', 'session_event_trace', 'session_trace',
    'web_search', 'web_fetch', 'job_list', 'job_output',
    'workflow_state_status', 'workflow_state_load', 'api_contract',
  ]) {
    assert.ok(READONLY_ALLOW.includes(name), `只读白名单缺少 ${name}`)
  }
})

test('READONLY_ALLOW:写/派生/未知副作用工具不能混进白名单', () => {
  for (const name of [
    'write', 'edit', 'apply_patch', 'pwsh', 'bash',
    'relay_spawn', 'subagent', 'subagent_fork', 'workflow', 'ralph', 'run_code',
    'terminal_open', 'terminal_send', 'univer_execute', 'univer_import', 'univer_new',
    'schedule_create', 'schedule_edit', 'team_task_create', 'team_task_update',
    'plugin_manager', 'present', 'create_goal', 'update_goal',
    'create_worktree', 'job_kill', 'ask_user_question', 'todo_write',
  ]) {
    assert.ok(!READONLY_ALLOW.includes(name), `只读白名单不应保留 ${name}`)
  }
})

test('READONLY_ALLOW:名字唯一、形状合法,且与显式收走名单不重叠', () => {
  assert.equal(new Set(READONLY_ALLOW).size, READONLY_ALLOW.length, '白名单不能有重复名')
  for (const name of READONLY_ALLOW) {
    assert.equal(typeof name, 'string')
    assert.match(name, /^[a-z][a-z0-9_]*$/, `工具名形状不对: ${name}`)
  }
  const denied = new Set([...READONLY_DENY, ...READONLY_WRITE_GRANTS, ...READONLY_SPAWN_DENY])
  for (const name of READONLY_ALLOW) {
    assert.ok(!denied.has(name), `同一条规则既保留又收走: ${name}`)
  }
})

test('READONLY_UNSAFE_ALLOW:默认空,例外必须是用户显式配置', () => {
  assert.ok(Array.isArray(READONLY_UNSAFE_ALLOW))
  assert.deepEqual(READONLY_UNSAFE_ALLOW, [], '未知工具默认拒绝,不能预置例外')
})
