/**
 * dsh-dev-workflow — **角色绑定层**:谁是谁、在哪个项目里。
 *
 * 这套流程里最容易出错的一件事,是"**同名角色不是同一个人**" ——
 * 三个项目里可能各有一个 `@fe`(ENV_NOTES 里那条纪律,依据是实测发生过两次的跨项目串簿记)。
 * 所以绑定必须**按项目分槽**存,而且反查(agent → 角色)要能从 agent 一路回到"哪个项目的哪个角色"。
 *
 * 0.2.2 的绑定语义:角色是同一棵 subagent 树里的会话(手册 §6.3「地址表」):
 *   · 槽里的 `roleAgents` 是“本项目角色 → 子会话 id/名字”的当前绑定;
 *   · `identity` 是进程内身份表:槽被 deactivate/archive 清空后,旧会话仍能保持只读身份,
 *     不会 fail-open。
 */

import path from 'node:path'

import { canonicalRoot } from './utils.js'

/**
 * 从 agent 取它的**会话头**。这才是唯一真实的来源:
 * 活 agent 是 `ReactLoopAgent`,公开面只有 `id` / `options` / `session` / `inbox` /
 * `status` / `ctx`(`core/agent-loop/src/agent.ts`),**没有 `agent.header`**;
 * 而 `Session.header` 才是那份落盘头(`core/session/src/index.ts`),`header.cwd`
 * 就是本会话的工作区根,同时被 `sandbox-policy` 当作 workspace-write 边界。
 *
 * ⚠️ 历史坑:`agent.header` 与 `agent.session.cwd` **两个形状都不存在**。
 * 它们曾经在 `lib/` 里各写了一份(本文档旧版甚至把错形状记成了契约),
 * 结果是 cwd 恒为空 → 项目根解析掉到宿主进程 cwd → 预设自动激活 100% 判定
 * "根未就绪"、忘带 `root=` 时把无关目录记成已开工项目。**只认这一条路。**
 *
 * @returns {object|null} `session.header`,读不到返回 null
 */
export function headerOf(agent) {
  try {
    return agent && agent.session && agent.session.header ? agent.session.header : null
  } catch { return null }
}

/**
 * 从 agent 取它的 cwd。**角色子会话的 cwd 由 `relay_spawn` 显式设为项目根**
 * (`spawnRole` 里的 `cwd: root`);个别 provider/旧绑定仍可能继承父会话 cwd,
 * 所以这里只做"尽力而为"的读取,读不到就返回空串 —— 调用方按"根未就绪"处理。
 *
 * 读取顺序:`session.header.cwd`(权威) → `agent.cwd`(少数 provider 直接挂)。
 * 判定一律以 `header.cwd` 为准,不要拿 spawn 入参反推。
 * **不要再加 `agent.ctx.get('shell').cwd`**:`ShellExecutor` 根本没有 `cwd`,
 * workdir 是按 `ShellExecRequest.workdir` 逐次传的,那条路永远读不到东西。
 */
export function cwdOf(agent) {
  const h = headerOf(agent)
  if (h && h.cwd) return String(h.cwd)
  try {
    if (typeof agent.cwd === 'string' && agent.cwd) return String(agent.cwd)
  } catch { /* ignore */ }
  return ''
}

/**
 * 建绑定层。
 *
 * @param {object} deps
 * @param {(root:string, profileId?:string) => object} deps.slotOf - 取/建项目槽。
 * @param {(root:string) => object} deps.profileForRoot - 该根当前生效的档案。
 */
export function createRoles(deps) {
  const slotOf = deps.slotOf
  const profileForRoot = deps.profileForRoot
  /** 可选:清理跨项目残留绑定要用(不传时退化为"只登记不清理")。 */
  const store = deps.store || null
  /**
   * 进程内的**角色身份表**(agentId → 角色事实)。
   *
   * 绑定表(`slot.roleAgents`)会被 `deactivate`/`archive` 清空,而旧会话仍在跑;
   * 只读/身份如果只从绑定表反查,清表后就会 fail-open(只读角色变可写、子会话被当主会话)。
   * 这里把身份与"项目槽里的当前绑定"分开:槽可以清,身份留到插件卸载。
   */
  const identity = new Map()

  /** 所有已登记项目根(读不到就空数组)。 */
  function projectRoots() {
    try { return Object.keys((store && store.state && store.state.projects) || {}) } catch { return [] }
  }

  /**
   * 登记一个角色 → agent/成员 的绑定。
   *
   * task-9(跨项目串账修复)绑定记录现在**固化 root 与 readonlyBasis**:
   *   · `root` = 绑定所属项目根。legacy 子会话的 cwd 是**父会话 cwd**,不等于项目根 ——
   *     靠 cwd 反推项目会串账,所以绑定自己记 root(反查先按 root 命中)。
   *   · `readonlyBasis` = 这次只读判定来自 `binding`(重派沿用旧绑定)还是 `profile`(首次按档)。
   * 同一个 agentId 只属于一个项目:登记前把其它 root 槽里同 agentId 的旧记录清掉,
   * 否则反查会跨项目命中,把消息投进另一个项目的同名角色。
   *
   * @returns {object|null} 绑定记录
   */
  function bind(root, role, info) {
    const slot = slotOf(root)
    if (!slot) return null
    const agentId = String((info && info.agentId) || '')
    const ownerRoot = canonicalRoot(root)
    let cleared = []
    if (store && agentId !== '') {
      for (const otherRoot of projectRoots()) {
        if (otherRoot === ownerRoot) continue
        const otherSlot = store.state.projects[otherRoot]
        const table = (otherSlot && otherSlot.roleAgents) || {}
        let hit = false
        for (const otherRole of Object.keys(table)) {
          const rec = table[otherRole]
          if (rec && String(rec.agentId) === agentId) {
            delete table[otherRole]
            hit = true
            cleared.push(`${otherRoot}:${otherRole}`)
          }
        }
        if (hit) { try { store.save() } catch { /* 落盘失败不影响本次登记 */ } }
      }
    }
    const rec = {
      role: String(role),
      agentId,
      root: ownerRoot,
      memberName: String((info && info.memberName) || ''),
      channel: String((info && info.channel) || 'legacy'),
      at: String((info && info.at) || ''),
      label: String((info && info.label) || ''),
      readonly: (info && info.readonly) === true,
      readonlyBasis: String((info && info.readonlyBasis) || ''),
      parentSession: String((info && info.parentSession) || ''),
      /**
       * 角色会话的 cwd。新派角色由 `relay_spawn` 显式设为**项目根**(`cwd: root`);
       * 个别 provider/旧绑定可能仍继承父会话 cwd,所以这里原样记录传入值,读取时
       * **以 `header.cwd` 为准**。技能可见性那条链(§4.5 规矩④)要靠它反查
       * "这个 cwd 上有没有活跃项目的角色子会话"。
       */
      cwd: String((info && info.cwd) || ''),
      /** 本次登记时从其它项目根清掉的同 agentId 旧绑定(自证跨项目清理,不是死变量)。 */
      clearedOtherRoots: cleared,
    }
    slot.roleAgents[rec.role] = rec
    if (agentId !== '') identity.set(agentId, rec)
    if (rec.memberName !== '') {
      if (!slot.subagentNames) slot.subagentNames = {}
      slot.subagentNames[rec.role] = rec.memberName
    }
    return rec
  }

  function lookup(root, role) {
    const slot = slotOf(root, undefined)
    if (!slot) return null
    const rec = slot.roleAgents[String(role)]
    return rec && typeof rec === 'object' ? rec : null
  }

  function unbind(root, role) {
    const slot = slotOf(root, undefined)
    if (!slot) return false
    const had = !!slot.roleAgents[String(role)]
    delete slot.roleAgents[String(role)]
    return had
  }

  /** 解绑一个项目的**全部**角色(`deactivate`/`archive` 会做这件事)。 */
  function unbindAll(root) {
    const slot = slotOf(root, undefined)
    if (!slot) return []
    const roles = Object.keys(slot.roleAgents || {})
    slot.roleAgents = {}
    slot.subagentNames = {}
    if (slot.enteredRoles) slot.enteredRoles = {}
    return roles
  }

  /**
   * 反查:**这个 agent 是哪个项目的哪个角色?**
   * 返回 `{ root, role, rec, slot }`;不是任何已登记的角色会话则返回 `null`。
   *
   * task-9:`preferredRoot` 给出时**先在该 root 内找**(调用方通常已知调用者 cwd/项目,
   * 这样同名角色在两个项目里都有绑定时不会先命中别的项目);找不到再退回全项目扫描。
   * 全项目扫描只匹配 agentId —— agent id 是会话级唯一值,不会真的同名;这里防的是
   * **历史残留**(同一 agent 的旧绑定残留到另一个 root 槽),配合 `bind` 的清理双保险。
   */
  function roleSlotOfAgent(storeOrAgent, agentOrRoot, maybePreferredRoot) {
    // 兼容旧调用 (store, agent):新签名 (store, agent, preferredRoot)。
    const store = storeOrAgent
    const agent = agentOrRoot
    const preferredRoot = maybePreferredRoot
    if (!agent || !agent.id) return null
    const id = String(agent.id)
    const projects = (store && store.state && store.state.projects) || {}
    const matchIn = (root) => {
      const slot = projects[root]
      const table = (slot && slot.roleAgents) || {}
      for (const role of Object.keys(table)) {
        const rec = table[role]
        if (rec && String(rec.agentId) === id) return { root, role, rec, slot }
      }
      return null
    }
    const wanted = canonicalRoot(preferredRoot || '')
    if (wanted !== '') {
      const hit = matchIn(wanted)
      if (hit) return hit
    }
    for (const root of Object.keys(projects)) {
      const hit = matchIn(root)
      if (hit) return hit
    }
    // 绑定表已清:用身份表保留"这个 agent 是哪个项目的哪个角色"。
    const rec = identity.get(id)
    if (rec) {
      const root = canonicalRoot(rec.root || '')
      if (wanted !== '' && root !== wanted) return null
      return { root, role: String(rec.role || ''), rec, slot: projects[root] || null }
    }
    return null
  }

  /**
   * 反查:**这个 cwd 是不是某个活跃项目的角色子会话的 cwd?**
   *
   * 用途是技能可见性(手册 §4.5 规矩④):调度者 cwd 与项目根不同时,角色子会话
   * **继承的就是调度者的 cwd**,于是"在这个 cwd 上看技能"要能落到那个活跃项目上。
   * task-9:`preferredRoot` 透传给 roleSlotOfAgent(先本 root 再全局)。
   */
  function rootOfRoleAgent(store, agent, preferredRoot) {
    const hit = roleSlotOfAgent(store, agent, preferredRoot)
    return hit ? hit.root : ''
  }

  /** 按 cwd 反查活跃项目根(给技能层的 `skillRootForCwd` 用)。 */
  function projectRootForCwd(store, cwd, isActive) {
    // WP-09:键统一 canonicalRoot;否则宿主原生 `F:\…` 与 store 里的 `f:/…` 永不相等。
    const key = canonicalRoot(cwd)
    if (key === '') return { root: '', via: 'none', project: '' }
    if (isActive(key)) return { root: key, via: 'own', project: key }
    // E-04:从**子目录**启动时逐级向上找已激活的项目根(最多 8 级);找不到再按角色 cwd 反查。
    let parent = path.dirname(key)
    for (let i = 0; i < 8; i += 1) {
      const up = canonicalRoot(parent)
      if (up === '' || up === key) break
      if (isActive(up)) return { root: up, via: 'ancestor', project: up }
      const next = path.dirname(up)
      if (next === up) break
      parent = next
    }
    // 反查:哪个已登记的角色会话,其 cwd 就是这个 key?
    // task-9:多个项目都可能登记"继承同一父 cwd"的角色子会话(legacy cwd=父会话 cwd),
    // 命中最新的那条(rec.at 字典序即时间戳),而不是按 Object.keys 顺序撞运气;
    // 命中多条不同项目时标记 ambiguous,调用方(技能门)按"读不到"处理,宁缺不串。
    const projects = (store && store.state && store.state.projects) || {}
    const matches = []
    for (const root of Object.keys(projects)) {
      if (!isActive(root)) continue
      const slot = projects[root] || {}
      const table = slot.roleAgents || {}
      for (const role of Object.keys(table)) {
        const rec = table[role]
        if (!rec || !rec.agentId) continue
        const agentCwd = rec.cwd ? canonicalRoot(rec.cwd) : ''
        if (agentCwd !== '' && agentCwd === key) matches.push({ root, role, at: String(rec.at || '') })
      }
    }
    if (matches.length === 0) return { root: '', via: 'none', project: '' }
    matches.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    const best = matches[0]
    const ambiguous = matches.some((m) => m.root !== best.root)
    return { root: best.root, via: 'other-project', project: best.root, ambiguous }
  }

  /** 某个角色的 definition(用于标签、只读、persona)。 */
  function roleDef(root, role) {
    const profile = profileForRoot(root)
    if (!profile) return null
    for (const r of profile.roles) if (r.id === String(role)) return r
    return null
  }

  /** 这个角色在当前档案里是不是只读。 */
  function isReadonlyRole(root, role) {
    const def = roleDef(root, role)
    if (def) return def.readonly === true
    const rec = lookup(root, role)
    return !!(rec && rec.readonly === true)
  }

  /**
   * **执行期硬校验**:调用者本身是不是只读角色?
   * `relay_spawn` 在派活前用它反查 —— 只读角色一律拒(`readonly_denied`)。
   * 这是只读三层的**第三层**,闸门挂不上时它仍然在(手册 §6.4)。
   *
   * task-9(只读口径):**绑定记录优先**(spawn 时固化的 `rec.readonly`),当前档案只作后备。
   * 旧实现先看 `roleDef`(当前档案),切档会让已派出角色的只读性漂移(绑定 @qa 是只读,
   * 项目档一切到 qa 非只读的自定义档,@qa 立刻能 relay_spawn)。回执用 `readonlyBasis`
   * 自证判定来源(binding/profile),切档导致的降级不再静默。
   */
  function callerReadonly(store, agent) {
    const hit = roleSlotOfAgent(store, agent)
    if (!hit) return { readonly: false, role: '', root: '', readonlyBasis: 'none' }
    const def = roleDef(hit.root, hit.role)
    const profileReadonly = def ? def.readonly === true : undefined
    const bindingReadonly = hit.rec && typeof hit.rec.readonly === 'boolean' ? hit.rec.readonly : undefined
    const readonly = bindingReadonly !== undefined ? bindingReadonly : (profileReadonly === true)
    const readonlyBasis = bindingReadonly !== undefined
      ? 'binding'
      : (profileReadonly !== undefined ? 'profile' : 'none')
    return { readonly, role: hit.role, root: hit.root, readonlyBasis, bindingReadonly, profileReadonly }
  }

  return {
    bind,
    lookup,
    unbind,
    unbindAll,
    roleSlotOfAgent,
    rootOfRoleAgent,
    projectRootForCwd,
    roleDef,
    isReadonlyRole,
    callerReadonly,
    cwdOf,
  }
}
