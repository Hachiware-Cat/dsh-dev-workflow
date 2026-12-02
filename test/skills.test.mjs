// dsh-dev-workflow 技能层测试:双门收窄、状态行份数、invocation、缓存失效、候选归因。
// 运行:node --test test/skills.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createSkills, readSkill } from '../lib/skills.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SKILLS_ROOT = path.join(ROOT, 'skills')

const STANDARD = { roles: [{ id: 'pm' }, { id: 'arch' }, { id: 'be' }, { id: 'fe' }, { id: 'qa' }] }
const LEAN3 = { roles: [{ id: 'pm' }, { id: 'be' }, { id: 'qa' }] }
const REVIEW = { roles: [{ id: 'arch' }, { id: 'qa' }] }

/** fake ctx + 捕获 provider; active/profile 可由测试改,`options.skillsRoot` 可注入临时技能根。 */
function makeHarness(cfg = {}, options = {}) {
  const state = { active: true, profile: STANDARD }
  let provider = null
  const invalidation = { count: 0 }
  const warns = []
  const ctx = {
    logger: { warn(...args) { warns.push(args.map(String).join(' ')) }, debug() {} },
    effect() {},
    get(name) {
      if (name !== 'skills') return undefined
      return {
        registerProvider(create) {
          provider = create({ invalidate() { invalidation.count += 1 } })
          return () => {}
        },
      }
    },
  }
  const skills = createSkills({
    ctx,
    cfg,
    // 只有需要临时技能根的用例才传;undefined 时走随包 `skills/`,与其余用例一致。
    skillsRoot: options.skillsRoot,
    isActiveRoot: (root) => state.active && root === 'P',
    skillRootForCwd: options.skillRootForCwd || ((cwd) => (cwd === 'P' ? { root: 'P', via: 'own' } : { root: '', via: 'none' })),
    profileForRoot: () => state.profile,
    defaultProfile: () => state.defaultProfile || state.profile,
  })
  assert.equal(skills.register(), true)
  return {
    skills,
    state,
    invalidation,
    warns,
    list: (cwd = 'P') => provider.list({ cwd }),
    get: (name, cwd = 'P') => provider.get({ name, locator: { kind: 'test', name } }, { cwd }),
    provider: () => provider,
  }
}

test('双门收窄:active standard/lean3/review 分别 24/21/12 份,未激活 0 份', async () => {
  const h = makeHarness()
  assert.equal((await h.list()).length, 24)
  h.state.profile = LEAN3
  assert.equal((await h.list()).length, 21)
  h.state.profile = REVIEW
  assert.equal((await h.list()).length, 12)
  h.state.active = false
  assert.equal((await h.list()).length, 0)
})

test('状态行份数同口径:active standard 报 24/24,hidden 不低于 0', async () => {
  const h = makeHarness()
  const view = h.skills.roleSkillsView('P')
  assert.match(view.text, /角色技能:24\/24 个已注册/)
  assert.ok(view.hidden >= 0, `hidden=${view.hidden}`)
  assert.equal(view.count, 24)
  h.state.profile = LEAN3
  const lean = h.skills.roleSkillsView('P')
  assert.match(lean.text, /角色技能:21\/21 个已注册/)
  assert.equal(lean.hidden, 3)
})

test('A-07: roleSkills=always 时未激活/未知 cwd 也按默认档案列角色技能,状态面一致', async () => {  const h = makeHarness({ roleSkills: 'always' })
  h.state.active = false
  h.state.profile = LEAN3
  h.state.defaultProfile = STANDARD
  // cwd 反查不到项目根:仍按默认档案(standard 21 份角色技能)可见
  const { names } = h.skills.expectedNamesForCwd('X')
  assert.equal(names.length, 21, `always 下应有 21 份角色技能,实际 ${names.length}`)
  const view = h.skills.roleSkillsView('X')
  assert.match(view.text, /always/)
  assert.equal(view.count, 21, '状态面份数必须与目录一致')
  assert.doesNotMatch(view.text, /隐藏/)

  // 默认 active 档:未激活仍隐藏(行为不变)
  const normal = makeHarness()
  normal.state.active = false
  assert.match(normal.skills.roleSkillsView('P').text, /隐藏/)
  assert.equal(normal.skills.expectedNamesForCwd('P').names.length, 0)
})

test('apiSkillView 未激活时如实报「已注册但隐藏」,旧调用无参保持兼容', () => {
  const h = makeHarness()
  assert.match(h.skills.apiSkillView(true).text, /已注册\(active\)/)
  assert.match(h.skills.apiSkillView(false).text, /已注册但隐藏\(项目未激活/)
  assert.match(h.skills.apiSkillView(undefined).text, /已注册\(active\)/)
})

test('createSkills 暴露 invalidate():转调注册表 control,未注册时安静返回 false', async () => {
  const h = makeHarness()
  assert.equal(typeof h.skills.invalidate, 'function')
  const before = h.invalidation.count
  assert.equal(h.skills.invalidate(), true)
  assert.equal(h.invalidation.count, before + 1, 'invalidate() 必须调用 control.invalidate()')
  // 能力本身不改变 list/get 行为(伪 control 只计数,不真的清注册表)
  assert.equal((await h.list()).length, 24)
  assert.ok(await h.get('ponytail'))

  // 注册表不在位(register 失败)→ 不抛异常,返回 false
  const bare = createSkills({
    ctx: { logger: { warn() {} }, effect() {}, get: () => undefined },
    cfg: {},
    isActiveRoot: () => false,
    skillRootForCwd: () => ({ root: '', via: 'none' }),
    profileForRoot: () => null,
  })
  assert.equal(bare.register(), false)
  assert.equal(bare.invalidate(), false, '拿不到 control 时缓存失效是尽力而为,不能抛')
})

test('候选的 source 归因为 bundled(不是宿主保留的 runtime)', async () => {
  const h = makeHarness()
  const list = await h.list()
  assert.ok(list.length > 0)
  for (const candidate of list) assert.equal(candidate.source, 'bundled')
})

test('frontmatter invocation 两键真正生效;非法值才回报 unsupported', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-'))
  try {
    const write = (name, front) => {
      const sub = path.join(dir, name)
      fs.mkdirSync(sub, { recursive: true })
      fs.writeFileSync(path.join(sub, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n${front}---\n\nbody\n`, 'utf8')
      return sub
    }
    const hidden = readSkill(write('hidden-one', 'disable-model-invocation: true\nuser-invocable: false\n'))
    assert.equal(hidden.skill.invocation.modelInvocable, false)
    assert.equal(hidden.skill.invocation.userInvocable, false)
    assert.equal(hidden.unsupported, '')

    const normal = readSkill(write('normal-one', ''))
    assert.equal(normal.skill.invocation.modelInvocable, true)
    assert.equal(normal.skill.invocation.userInvocable, true)

    const bad = readSkill(write('bad-one', 'user-invocable: maybe\n'))
    assert.match(bad.unsupported, /user-invocable/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('frontmatter 不转发/未知键:E17 只告警一次、不改变加载行为', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-warn-'))
  try {
    const write = (name, front) => {
      const sub = path.join(dir, name)
      fs.mkdirSync(sub, { recursive: true })
      fs.writeFileSync(path.join(sub, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n${front}---\n\nbody\n`, 'utf8')
      return sub
    }
    // 1) readSkill:不转发键与未知键进 warnings,技能本身照常读出(加载行为不变)
    const r = readSkill(write('warned-one', 'whenToUse: 什么时候用\nfoo: bar\nmetadata:\n  origin: x\n'))
    assert.ok(r.skill, '有未知键不得导致技能被丢')
    assert.equal(r.skill.description, 'test skill')
    assert.equal(r.skill.invocation.modelInvocable, true, 'invocation 默认值不受影响')
    assert.equal('whenToUse' in r.skill, false, 'whenToUse 不得被转发进技能对象')
    assert.ok(r.warnings.some((w) => w.includes('whenToUse')), `warnings=${JSON.stringify(r.warnings)}`)
    assert.ok(r.warnings.some((w) => w.includes('"foo"')), '未知键必须点名')
    assert.ok(r.warnings.some((w) => w.includes('metadata')), 'metadata 不转发必须点名')
    // 合法键不产生额外噪音
    const ok = readSkill(write('clean-one', ''))
    assert.deepEqual(ok.warnings, [])

    // 2) createSkills:logger.warn 报一次(重复读不刷屏),且技能仍可被读到
    //
    // 夹具落在**注入的技能根**(临时目录)里,不写包内 `skills/`:只读工作区(沙箱)
    // 对仓库写会 EPERM,而临时根可写、不污染仓库、并发互不影响。名字加随机后缀,
    // 避免中断残留互撞(P3-11b)。
    const fixtureName = `tmp-frontmatter-warn-skills-${Math.random().toString(36).slice(2, 8)}`
    const extraName = `dsh-${fixtureName}`
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-root-'))
    const extraDir = path.join(tmpRoot, extraName)
    // try 从 mkdir 之前开始:mkdir 成功、writeFileSync 失败时 finally 仍会清掉临时根。
    try {
      fs.mkdirSync(extraDir, { recursive: true })
      fs.writeFileSync(path.join(extraDir, 'SKILL.md'),
        `---\nname: ${fixtureName}\ndescription: tmp warn fixture\nwhenToUse: 不该生效\nbogus-key: 1\n---\n\nbody\n`, 'utf8')
      const h = makeHarness({}, { skillsRoot: tmpRoot })
      const skill = h.skills.readRoleSkill(extraName)
      assert.ok(skill, '带未知键的技能仍必须能加载')
      assert.equal(skill.name, fixtureName)
      const first = h.warns.filter((w) => w.includes('frontmatter'))
      assert.ok(first.length >= 2, `应至少对 whenToUse 与未知键各告警一次,实际 ${JSON.stringify(h.warns)}`)
      h.skills.readRoleSkill(extraName)
      h.skills.readRoleSkill(extraName)
      assert.equal(h.warns.filter((w) => w.includes('frontmatter')).length, first.length, '同一原因只告警一次')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('缓存失效:SKILL.md mtime 变化会触发 control.invalidate()', async () => {
  // 夹具用**注入的临时技能根**:沙箱禁止 utime 仓库文件(EPERM),但允许临时目录 ——
  // 这样只读工作区里也能把「mtime 变 → invalidate」这条真正跑完,而不是 skip。
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-stamp-'))
  try {
    fs.mkdirSync(path.join(tmpRoot, 'ponytail'), { recursive: true })
    fs.copyFileSync(path.join(SKILLS_ROOT, 'ponytail', 'SKILL.md'), path.join(tmpRoot, 'ponytail', 'SKILL.md'))
    const h = makeHarness({}, { skillsRoot: tmpRoot })
    await h.list()
    await h.list()
    assert.equal(h.invalidation.count, 0)
    const target = path.join(tmpRoot, 'ponytail', 'SKILL.md')
    const before = fs.statSync(target)
    fs.utimesSync(target, new Date(), new Date(before.mtimeMs + 5000))
    await h.list()
    assert.ok(h.invalidation.count >= 1, 'mtime 变化后应 invalidate')
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('get() 与 list() 同源:未激活时旧引用加载不到', async () => {
  const h = makeHarness()
  assert.ok(await h.get('ponytail'))
  h.state.active = false
  assert.equal(await h.get('ponytail'), undefined)
})

test('A-08: cwd 对应多个活跃项目(ambiguous)→ 技能隐藏并给 cd/root= 出路', async () => {
  const h = makeHarness({}, {
    skillRootForCwd: () => ({ root: 'P', via: 'other-project', ambiguous: true }),
  })
  const view = h.skills.visibilityForCwd('P')
  assert.equal(view.ambiguous, true)
  assert.equal(view.root, '', 'ambiguous 不得静默取最新一条项目')
  assert.equal((await h.list('P')).length, 0)
  const text = h.skills.roleSkillsView('P').text
  assert.match(text, /多个活跃项目/)
  assert.match(text, /cd 到具体项目根|root=/)
  assert.match(h.skills.roleSkillsView('P').text, /ambiguous|同时对应/)
})
