/**
 * dsh-dev-workflow — **角色绑定层**:谁是谁、在哪个项目里。
 *
 * 这套流程里最容易出错的一件事,是"**同名角色不是同一个人**" ——
 * 三个项目里可能各有一个 `@fe`(ENV_NOTES 里那条纪律,依据是实测发生过两次的跨项目串簿记)。
 * 所以绑定必须**按项目分槽**存,而且反查(agent → 角色)要能从 agent 一路回到"哪个项目的哪个角色"。
 *
 * 两种通道下绑定的语义**不同**,这是 v0.0.2 的关键差异(手册 §6.3「地址表」):
 *   · **旧通道**:绑定绑在**父会话**上 —— 换会话(或重启后新开会话)再投递会得到
 *     `UNAUTHORIZED(belongs to another parent session)`,必须重派。
 *   · **Team 通道**:Team **名册才是权威地址表**。绑定与名册不一致时以名册为准,
 *     插件顺手把绑定修回来。投递用「本项目角色 → 成员名」这份映射,不按映射走就会
 *     把正文送进**另一个项目的同名角色**。
 */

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
 * 从 agent 取它的 cwd。spawn 契约里没有 cwd 字段(子会话**继承父会话 cwd**),
 * 所以这里只做"尽力而为"的读取,读不到就返回空串 —— 调用方按"根未就绪"处理。
 *
 * 读取顺序:`session.header.cwd`(权威) → `agent.cwd`(少数 provider 直接挂)。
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

  /** 登记一个角色 → agent/成员 的绑定。 */
  function bind(root, role, info) {
    const slot = slotOf(root)
    if (!slot) return null
    const rec = {
      role: String(role),
      agentId: String((info && info.agentId) || ''),
      memberName: String((info && info.memberName) || ''),
      channel: String((info && info.channel) || 'legacy'),
      at: String((info && info.at) || ''),
      label: String((info && info.label) || ''),
      readonly: (info && info.readonly) === true,
      parentSession: String((info && info.parentSession) || ''),
      /**
       * 角色会话的 cwd。子会话**继承父会话 cwd**(spawn 契约里没有 cwd 字段),
       * 所以它与项目根常常不同 —— 技能可见性那条链(§4.5 规矩④)要靠它反查
       * "这个 cwd 上有没有活跃项目的角色子会话"。
       */
      cwd: String((info && info.cwd) || ''),
    }
    slot.roleAgents[rec.role] = rec
    if (rec.channel === 'team' && rec.memberName !== '') {
      if (!slot.teamNames) slot.teamNames = {}
      slot.teamNames[rec.role] = rec.memberName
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

  /** 解绑一个项目的**全部**角色(`deactivate` 会做这件事)。 */
  function unbindAll(root) {
    const slot = slotOf(root, undefined)
    if (!slot) return []
    const roles = Object.keys(slot.roleAgents || {})
    slot.roleAgents = {}
    slot.teamNames = {}
    return roles
  }

  /**
   * 反查:**这个 agent 是哪个项目的哪个角色?**
   * 返回 `{ root, role, rec }`;不是任何已登记的角色会话则返回 `null`。
   */
  function roleSlotOfAgent(store, agent) {
    if (!agent || !agent.id) return null
    const id = String(agent.id)
    const projects = (store && store.state && store.state.projects) || {}
    for (const root of Object.keys(projects)) {
      const slot = projects[root]
      const table = (slot && slot.roleAgents) || {}
      for (const role of Object.keys(table)) {
        const rec = table[role]
        if (rec && String(rec.agentId) === id) return { root, role, rec, slot }
      }
    }
    return null
  }

  /**
   * 反查:**这个 cwd 是不是某个活跃项目的角色子会话的 cwd?**
   *
   * 用途是技能可见性(手册 §4.5 规矩④):调度者 cwd 与项目根不同时,角色子会话
   * **继承的就是调度者的 cwd**,于是"在这个 cwd 上看技能"要能落到那个活跃项目上。
   */
  function rootOfRoleAgent(store, agent) {
    const hit = roleSlotOfAgent(store, agent)
    return hit ? hit.root : ''
  }

  /** 按 cwd 反查活跃项目根(给技能层的 `skillRootForCwd` 用)。 */
  function projectRootForCwd(store, cwd, isActive) {
    const key = String(cwd || '')
    if (key === '') return { root: '', via: 'none', project: '' }
    if (isActive(key)) return { root: key, via: 'own', project: key }
    // 反查:哪个已登记的角色会话,其 cwd 就是这个 key?
    const projects = (store && store.state && store.state.projects) || {}
    for (const root of Object.keys(projects)) {
      if (!isActive(root)) continue
      const slot = projects[root] || {}
      const table = slot.roleAgents || {}
      for (const role of Object.keys(table)) {
        const rec = table[role]
        if (!rec || !rec.agentId) continue
        const agentCwd = rec.cwd ? String(rec.cwd) : ''
        if (agentCwd !== '' && agentCwd === key) return { root, via: 'other-project', project: root }
      }
    }
    return { root: '', via: 'none', project: '' }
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
   */
  function callerReadonly(store, agent) {
    const hit = roleSlotOfAgent(store, agent)
    if (!hit) return { readonly: false, role: '', root: '' }
    const def = roleDef(hit.root, hit.role)
    const readonly = def ? def.readonly === true : hit.rec.readonly === true
    return { readonly, role: hit.role, root: hit.root }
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
