# Spike：自动流程引擎(建议型 → 半自动 → 全自动)

- 状态:**已决策(2026-12-02)** —— 目标形态 **C(全自动,遇 D-7 硬停)**
- 对应路线:§0.3「不做」项;WP-14/15 的延伸;D-7(需求确认门)/D-14(任务回写)/D-15(ack overdue)之后的自然下一步
- 结论:**目标 = C**,但按"先骨架、默认关、达到启用门槛再开"落地;`approve`/`bypass` 对引擎**永久禁止**,D-7 门是硬停点。

## 决策(2026-12-02)

| 编号 | 决策 | 结果 |
|---|---|---|
| D-20 | 引擎目标形态 | **C(激进)**:自动派活、自动完成任务/推进 phase;遇 D-7 需求门**停下等用户确认** |
| D-20a | 推进节奏 | 先实现引擎骨架(默认关),达到启用门槛后开启 C;不先只做建议型 |
| D-20b | 人工确认边界 | 见下表 C 列:spawn/完成/推进自动;approve/bypass 永久禁止;interrupt/archive/删任务/切档必须 confirm |
| D-20c | 交付形态 | 引擎放核心(可选启用)还是独立子插件,待定(见末节) |
| D-20d | 默认开关 | **默认关**;项目级 opt-in;`engine.halt` 急停 |
| D-20e | 触发方式 | 事件驱动(工具调用后)为主,不依赖后台定时器;重启从 `state.json` 恢复 |

**D-7 硬停语义**:`requirement` 未确认且下一步会触达生产角色时,引擎输出 `paused_on_requirement_gate`,列出"待确认的需求指纹 + 将派角色";**必须由用户确认、主会话 `workflow_state action=approve` 后才恢复**。引擎不得调用 `approve`、不得 `bypass=true`、不得伪造 `selfCertified`;违反视为代码缺陷(要有测试断言)。

## 1. 当前已有的"引擎零件"

| 零件 | 现状 | 能否被引擎复用 |
|---|---|---|
| 阶段 | `workflow_state save phase=pm\|arch\|be\|fe\|qa\|done` 写 marker;`status` 读回 `phase/phaseNext` | ✅ 机器可读,是状态机的输入 |
| 下一步建议 | `phaseNextSuggestion()` 只给"建议下一位",不执行 | ✅ 建议型的基础 |
| 任务板 | createTask + `blockedBy` + `writeScopes` + `completeRoleTask` + `relay action=task`;`enforce` 可选硬拦 | ✅ 可判断 ready/blocked/completed |
| 消息确认 | `send expectsAck` / `ack`;`pendingAcks` + 30 分钟 `overdue` | ✅ 可判断"谁在等谁/有没有人没确认" |
| 角色存活 | status `staleBindings`;重派自动重绑 | ⚠️ 仅按需检测,无心跳 |
| 需求门 | `workflow_state action=approve`(D-7,用户证据)+ `bypass` 红字 | ⚠️ 引擎**不得**代替用户确认 |
| 等待/熔断/仲裁 | 等待图、超时、cleanup、arbitrate | ✅ 可作为阻塞/异常输入 |
| 调度触发 | 只有工具调用(无后台定时器) | ⚠️ 重启丢定时器,只能事件驱动 |

**缺口**:持久化调度器/定时器、写隔离(worktree)、QA 可执行验证、主动心跳、意图/阶段自动判定、成本预算、策略/审批引擎、多项目并发控制。

## 2. 三种形态与影响

### 形态 1:建议型(推荐 0.3 首批)

**做什么**:纯计算,不改任何状态。把现有零件汇总成"下一步 + 阻塞原因"。

```text
engineNext({ root, profile }) → {
  phase, blocked: [{taskId, blockedBy}], ready: [{taskId, role}],
  ackOverdue, staleBindings, waiting,
  suggestions: [{ priority: 1, action: 'relay_spawn', role: 'be', reason: '任务 ready 且 phase=be' }],
  forbidden: [{ action: 'approve', reason: '必须用户确认' }]
}
```

- 出口:合并进 `workflow_state action=status` / `relay action=status` 的"下一步"段;可选 `relay action=auto` 的 `plan` 模式**只回计划**。
- 收益:把"漏步骤/卡住原因"显式化;零副作用、零新权限、可回滚、测试简单(纯函数)。
- 代价:没有自动化;模型仍可能不照做。**这是当前性价比最高的一步。**

### 形态 2:半自动(必须 `confirm=true`)

**做什么**:`relay action=auto` 计算动作 → 回执列出计划 → `confirm=true` 才执行**有限动作**。

**建议的执行边界**:

| 动作 | 自动? | 理由 |
|---|---|---|
| 完成任务/推进 phase | 可自动(已有 D-14 save 回写) | 可逆、有台账 |
| 发送提醒/建议 | 可自动(只是消息) | 不改变角色状态 |
| `relay_spawn` / 重派 / force | **必须 confirm** | 花钱、产生副作用、可能打断旧角色 |
| `approve` 需求 | **禁止引擎执行** | D-7 要求用户确认,引擎代确认等于绕过门 |
| `bypass=true` | **禁止** | 红字留痕是给人看的,不是给引擎开的口子 |
| `interrupt` / 删除任务 / archive | **必须 confirm** | 破坏性 |
| 切档案 | 必须 confirm(已有 D-13) | 会清场 |

**机制要求**:幂等键(同计划不重复执行)、`dryRun`、单次最多 N 步、每步台账、失败即停、`engine.halt` 急停、不注册后台定时器(按需调用)。收益:少人工、可审计;代价:要维护策略矩阵与计划失效(状态变了计划要作废)。

### 形态 3:全自动(不建议进核心)

**做什么**:事件驱动自动 kickoff/派活/推进/重试/收口,人只在审批点出现。

**为什么危险**:

1. **失控面**:错误规则可能连环 spawn、烧 token、阻塞会话;需要 token/agent 预算、冷却、熔断、人工急停。
2. **与 D-7 冲突**:需求未确认时自动放行生产角色 = 绕过用户门;不放行则频繁卡在"等确认",自动化收益打折。
3. **没有隔离**:@be/@fe 共享 cwd,自动并行写同一文件会互相覆盖;必须等 worktree/写锁先落地。
4. **没有可靠完成判定**:QA 还不能执行验证;自动引擎会把"模型说完成"当完成。
5. **重启/持久化**:DSH 重启丢定时器与内存调度;状态机必须全进 `state.json`,还要处理崩溃恢复、并发锁、多项目隔离。
6. **测试成本**:状态机 × 失败路径 × 重启恢复,远超声当前 456 用例;排障从"看回执"变成"看调度日志"。
7. **产品定位**:不想自动化的用户会被绑上;更适合独立 bundle/子插件。

**必要前置(全自动的门槛)**:worktree/写隔离、QA 执行验证、主动 liveness、写作用域 `enforce` 默认开启、预算/急停、独立调度器。

## 3. 风险矩阵(即使只做半自动)

| 风险 | 触发 | 缓解 |
|---|---|---|
| 计划过期 | 计算后用户隔很久才 confirm | 计划带 revision/时间戳,状态变了拒绝执行 |
| 重复执行 | 重试/并发 confirm | 幂等键 + 单飞锁 |
| 误完成 | 角色没 save 就结束 | 只对 `in_progress`、有 role 标签的任务完成;pending 不 claim |
| 绕过需求门 | 引擎调用 approve/bypass | 代码级禁止 + 测试断言 |
| token 燃烧 | 自动 spawn | 单轮上限、预算、冷却 |
| 重启丢状态 | 定时器 | 不用定时器;事件驱动 + 持久化计划 |
| 多项目串扰 | 同一主会话多项目 | 计划按 canonical root + profile 隔离 |

## 4. C 形态的执行边界(已决策)

| 动作 | C 形态 | 说明 |
|---|---|---|
| 计算下一步/阻塞 | **自动** | 只读,无副作用 |
| `workflow_state save` / 完成当前任务 / 推进 phase | **自动** | 可逆 + 台账;失败即停 |
| 发送提醒/建议消息 | **自动** | 不改变角色状态 |
| `relay_spawn` / 重派 / `force` | **自动**(受预算/冷却/单轮上限约束) | 派活前先过 D-7;这是 C 与 B 的核心区别 |
| 遇 D-7(需求未确认且要触达生产角色) | **硬停 `paused_on_requirement_gate`** | 只列出待确认需求指纹与将派角色;等用户确认 + 主会话 `approve` 后恢复 |
| `approve` | **永久禁止** | 引擎不得代用户确认;违反=缺陷 |
| `bypass=true` / `selfCertified` | **永久禁止** | 红字留痕是给人的,不是给引擎的 |
| `interrupt` / 删除任务 / `archive` / 切档 | **必须 confirm** | 破坏性;C 也不例外 |

## 5. C 的架构与安全设计

### 5.1 状态机与触发

```text
off ──enable──> running ──(无下一步/到达 done)──> idle
                  │  ├──(D-7 门)──> paused_on_requirement_gate ──approve 后──> running
                  │  ├──(需 confirm 的破坏性动作)──> awaiting_confirm
                  │  ├──(预算/错误/急停)──> halted ──engine halt=false 且人工确认──> running
```

- **事件驱动**:在 `tools/post-execute`(已有 hook)与 relay 关键动作后触发一次"step";**不用后台定时器**,重启后从 `state.json` 恢复 `phase/plan/paused`。
- 单次 step 的**最大动作数**(如 3)与**最大 spawn 数**(如 2),超出即停并回执;同一计划用幂等键(role+task+phase+requirementDigest)防重复 spawn。
- 每步写台账(`engine:…`),`status` 显示 `engine:{state,stepCount,lastAction,pausedReason,budgetUsed}`。

### 5.2 控制面(建议)

```text
relay action=engine state=on|off|halt|status   # 开启/关闭/急停/查看
workflow_state action=save ...                  # 引擎可在内部调用,但回执要标注 engine=true
```

- 默认 `off`;项目级 opt-in(`profile.engine="c"` 或 `.active engine=on`,二选一,待定 D-22)。
- `halt` 立即停止后续 step;不清任务/不回滚已发消息。
- `confirm` 类动作(interrupt/archive/切档)挂起为 `awaiting_confirm`,回执给主会话,人工 `confirm=true` 后继续。

### 5.3 启用门槛(不满足则 C 只能默认关)

1. **写隔离/文件锁**:0.3.1 已落地 **L0 派活强拦 + L1 `write`/`edit` 守卫 + 单写者租约**(默认 `warn`;开启 C 前建议 `writeIsolation=enforce`)。`pwsh`/`bash` 仍可绕过;真隔离(worktree)未做。
2. **QA 可执行验证(D-16)**:**按决策暂不做**,QA 仍静态审查;C 的 qa→done 建议保留人工确认。
3. **liveness**:**按决策保持按需检测**(status/派活时查 agents 服务 + 自动重绑),无后台心跳。
4. **预算/急停/可观测**:已落地(每 step ≤3 动作、≤2 spawn、连续 2 失败 halt、`engine halt`、台账)。

> **0.4.0 已实现阶段 2**:`kickoff auto=true` 启动项目级 `autoFlow` + engine(无需 `.active engine=on`),approve 后自动续跑;仍不自动 approve/archive,QA/liveness 未变。见 CHANGELOG 0.4.0 与验证记录。

## 6. 工作包(建议 0.3)

| WP | 内容 | 依赖 |
|---|---|---|
| WP-24 | `engine` 模块:planner + policy + state machine + 持久化 + 幂等 + 预算;`relay action=engine` 控制面;默认关 | 无(可先骨架) |
| WP-25 | D-7 硬停 + approve/bypass 代码级禁止 + `awaiting_confirm` 队列 + 台账/观测 | WP-24 |
| WP-26 | 启用门槛:写隔离(`writeScopes enforce`/worktree)、QA 执行(D-16)、liveness | 0.3 并行 |
| WP-27 | 端到端测试:自动 step、D-7 停/恢复、预算耗尽、急停、重启恢复、并发计划 | WP-24/25 |

**建议**:WP-24/25 先落地但默认 `off`;WP-26 完成前不打开 C。这样引擎代码可测、可审计,又不会在写隔离/QA 缺失时自动跑生产角色。

## 7. 待拍板(实现前)

1. **D-20c 交付形态**:引擎放核心(可选启用,推荐,复用 relay/state 能力)还是独立子插件?
2. **D-21 启用开关**:`profile.engine="c"`(档案级)还是 `.active engine=on`(项目级)还是两者?
3. **D-22 前置顺序**:先做 WP-24/25(引擎骨架,默认关)再做写隔离/QA/liveness,还是先把 WP-26 做完再动引擎?
4. **D-23 预算默认值**:每 step 最多 3 个动作 / 每轮最多 2 次 spawn / 连续失败 2 次停,是否接受?
5. **D-24 控制面命名**:`relay action=engine state=on|off|halt|status` 是否合适,还是单独 `workflow_engine` 工具?

## 8. 工作量估算

| 阶段 | 插件侧 | 风险 |
|---|---|---|
| WP-24 引擎骨架(默认关) | 3–5 天 | 中 |
| WP-25 D-7/确认/观测 | 2–3 天 | 中 |
| WP-26 启用门槛(写隔离/QA/liveness) | 1–2 周(其中 QA 执行单独立项) | 高 |
| 开启 C + 端到端 | 3–5 天 | 高 |
| 合计 | 约 3–4 周 | 不建议与 0.3 其它项抢同一批 |

## 9. 与其它 spike 的关系

- 技能收窄:**已决策为"按需加载"**(不改机制),见 [`skill-scope-spike.md`](./skill-scope-spike.md)。
- 写隔离:[`worktree-spike.md`](./worktree-spike.md)(C 的启用门槛之一;若只做 `writeScopes enforce` 可暂不 worktree)。
- QA 执行:0.3 单独立项(D-16)。
