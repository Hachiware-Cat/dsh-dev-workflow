# Changelog

## 0.5.0 (2026-12-04) — 配置面收窄(删除冗余项)

### 破坏性变更

- **删除 `cfg.profiles`(预设内联档案)**:档案只认 `~/.dsh/dsh-dev-workflow/profiles.json`;同名/内联合并逻辑移除。迁移:把原内联 `profiles` 内容搬到 `profiles.json` 顶层。
- **删除 `cfg.apiSkill`**:并入 `enableApi`;`enableApi=false` 时 `api_contract` 与 `api-architect` 技能一起关闭,不再有独立开关。
- **删除 `install.mjs --keep-legacy-dir` / `--skip-copy`**:旧 preset 目录默认改名留档;安装总是铺包(预览用 `--dry-run`);同源复制仍拒绝。

### 保留(不删)

- `.active` 逃生阀(`off`/`stateName=`/`profile=`/`approval=skip`/`writeIsolation=`)、`enableRelay`/`enableApi`/`autoActivatePresets`/`requirementApproval`、`profiles.json` 角色/模型/人格字段、`stateStore:"memory"`(测试/measure 依赖)、engine 控制面、写隔离、需求轮次。
- 运行时行为不变(除上述配置入口);`validateConfig` 不再报 `profiles/apiSkill`。

### 测试与门禁

- 全量 **598/598**;`measure-tokens`:active **8170 B / 8704 B(93.9%)**、技能 5394 B、脚手架 3183 token。
- `preflight`(契约/Token/快照/路线/文档/链接)全绿;本地 commit/tag,未推送。

## 0.4.1 (2026-12-04) — 自动流边界修正

- **`engine on` 解除 halt**:`autoFlow.enabled=true` 时,`engineState=on` 可**不经 `.active engine=on`** 恢复(清 `autoFlow.halted`、engine running、重置预算);`profile.engine=false`/`.active off/unreadable` 仍否决;autoFlow 已 off 时 `on` 仍按原双开关拒绝。回执带 `autoFlowResumed/autoFlowWasHalted`。
- **`done` 自动关闭 autoFlow**:phase=`done` 且无候选 → `autoFlow.enabled=false`(保留 goal/startedAt 审计)、engine idle;回执/状态 `autoFlowFinished`;下一轮需求需新的 `kickoff auto=true`。step 与 tick 两条路径一致。
- **测试**:新增 2 条 relay 用例;全量 **598/598**;token 不变(8170B/8704B、3183 token)。
- 仍不自动 approve/archive;QA 静态、liveness 按需、写隔离档位不变;手动 kickoff/engine 旧语义不变(除上述两个边界)。

## 0.4.0 (2026-12-04) — 阶段 2:批准后自动续跑

### 新能力

- **`autoFlow`(项目级自动流)**:`kickoff auto=true` 有角色成功后 → `slot.autoFlow={enabled:true,goal,goalDigest,startedAt,halted:false}` + `engine.running`(`optIn:'autoFlow'`);**不需要 `.active engine=on`**,仍受 `profile.engine!==false`、`.active off/unreadable`、engine 预算、D-7 硬停约束。
- **批准后自动续跑**:`workflow_state action=approve` 成功后,下一次工具事件 tick 按 phase 自动派下一阶段角色(arch→be/fe、be/fe→qa;qa→done 无候选即停);无需第二条 kickoff。engine tick 允许 `paused_on_requirement_gate` 在批准后重试。
- **控制**:`engine off` 关闭 autoFlow;`engine halt` 停止并置 `autoFlow.halted=true`(粘性,手动 `engine on` 不解除;恢复用新的 `kickoff auto=true`);切档/archive/deactivate 关闭自动流。
- **状态**:`relay status`/`workflow_state status` 显示 `autoFlow:{enabled,halted,goal,budget}` + engine 状态/来源。

### 边界/决策

- 不自动 approve/bypass/interrupt/archive;QA 仍静态;liveness 仍按需;`writeIsolation` 档位不变(建议 enforce)。
- `autoFlow` 到 `done` 后保持 enabled 但 idle,不自动停;需 halt/off/archive 或新 kickoff。
- 跨实例合并:同起跑 `enabled=true` 优先;同轮 `halted` 粘性(安全)。
- 手动 kickoff/手动 `engine on` 旧语义不变。

### 测试与门禁

- 全量 **596/596**;`measure-tokens`:active **8170 B / 8704 B(93.9%)**、技能 5394 B、脚手架 3183 token。
- `preflight`(契约/Token/快照/路线/文档/链接)全绿;本地 commit/tag,未推送。

## 0.3.3 (2026-12-04) — 一句话自动开工(阶段 1)

### 新能力

- **预设约定**:主会话收到开发请求时直接 `relay action=kickoff goal="<用户原话>" auto=true`,不先问档案/引擎/写作用域;`.active` 只在用户明确要 `stateName=`/`profile=`/`off`/`approval=skip`/`writeIsolation=` 时才需要。
- **`kickoff auto=true`**:
  - 自动探测项目类型(启发式:`AGENTS.md`/`README.md`/`package.json`/`pyproject.toml`/`src`/`test`/`docs/workflow` 等;只作提示/回执证据,不是安全边界);
  - 未显式传 `roles` 时:**当前需求轮未批准 → 只派协调者+架构**;**已批准 → 全档角色**(含 qa);显式 `roles` 优先;
  - 回执 `auto/autoMode/autoRoles/projectKind`;kickoffPrompt 加自动开工提示(项目类型/需求确认/架构并行)。
- **阶段 1 不自动续跑**:批准后需主会话再执行同一条 `goal+auto=true`;未动 engine/自动推进。

### 兼容与边界

- **手动 kickoff(无 auto)行为完全不变**(D-6 默认只协调者;hints 不注入)。
- 需求轮次继续生效:新 goal 开新轮 → auto 回到只派 pm/arch,确认后再继续。
- 项目类型识别是启发式;纯数据/文档目录可能判 `new`,只影响提示。
- preset 指令是模型约定;模型仍可能追问设置,插件只保证 `auto=true` 的行为。
- **D-7 不绕过**:auto 在未批准轮不派生产角色;显式 roles 带 gated 角色仍由 spawn 门拦截。

### 测试与门禁

- 全量 **573/573**;`measure-tokens`:active **8130 B / 8704 B(93.4%,预算 8→8.5KB)**、技能 5394 B、脚手架 3173 token。
- `check-host-contract`/`check-docs`/`check-roadmap`/`sync-preset`/`preflight` 全绿;本地 commit/tag,未推送。

## 0.3.2 (2026-12-04) — 需求轮次:同一会话每次新需求都重新确认

### 破坏性变更

- **每轮需求(D-27)**:`relay action=kickoff goal=…` 的 goal 指纹(trim + 折叠空白)与当前轮不同 → 新轮(id+1),清空本轮批准;同 goal 重试/补派不新开,空 goal 不新开。`requirementHistory` 保留旧批准。
- **门对 spawn 与 send 都生效**:当前轮未批准时,生产角色(@be/@fe 等)即使以前入场/已绑定也被拦;`enteredRoles/bound` 免检删除。主会话 `bypass=true` 红字放行,角色不可。
- **send 新错误态**:未批准当前轮 → `bypass_required`(主会话)/`requirement_pending`(角色);已批准但绑定属旧轮 → `requirement_stale`(提示先 `relay_spawn` 自动重绑);拦下时不投递/不写台账/不动等待图。
- **旧角色自动重绑**:新轮批准后,`relay_spawn` 发现绑定 `cycleId !== 当前轮` → interrupt 旧会话并按当前轮重派(回执 `cycleRebound/cycleReboundFrom/cycleReboundAgent/cycleInterrupted`),无需 `force`;同轮已批准且存活仍回 `exists`。

### 数据/接口

- 槽新增 `requirementCycle={id,goalDigest,goalText,startedAt,approvedDigest,approvedAt,approvedBy}`;`slot.requirement.cycleId`、`roleAgents[role].cycleId`;旧数据缺省按第 1 轮兼容(旧批准不误作废)。
- `approve`/`save requirementApproval` 回执带 `cycle`;`kickoff` 新轮回执带 `requirementCycle`;`status` 显示需求轮次与批准状态。
- `relay` action 数量不变(15 业务 + help = 16)。

### 测试与门禁

- 全量 **559/559**;`measure-tokens`:active **7911 B / 8192 B(96.6%)**、技能 5394 B、脚手架 3139 token。
- `preflight`(契约/Token/快照/路线/文档/链接)全绿;本地 commit/tag,未推送。
- 行为收紧:同一项目第二次需求未确认前,旧 @be/@fe 不能接新活;确认后自动重绑。

## 0.3.1 (2026-12-02) — 写隔离 L0 + L1 + 单写者租约

### 新能力

- **L0 派活前强拦**:`writeIsolation=enforce` 时 `writeScopes` 与同项目未完成任务重叠默认拒绝(`write_scope_conflict`,显式 `enforce=false` 可降级);`warn`(默认)保持只警告。回执带 `writeIsolationMode`。
- **L1 运行期写守卫**:`write`/`edit` 执行前校验角色绑定的 `writeScopes`;例外 `docs/workflow/**`、`AGENTS.md`、`.active`;主会话不受 scope 限制但不得越出项目根;拒绝抛 `WRITE_SCOPE_DENIED`(reason:outside_root/no_write_scope/write_scope_denied/write_lease_busy)。`warn` 只告警不拦。
- **单写者租约**:槽 `writeLease={role,agentId,at,expiresAt}`;默认 TTL 15 分钟(`profile.writeLeaseTtlMs`),同一项目同时只允许一个写角色;`workflow_state action=save role=X` 成功、archive/deactivate/切档时释放;`status` 显示 `writeIsolation:{mode,lease}`。
- **配置**:档案顶层 `writeIsolation`(`warn` 默认 / `enforce`)、`writeLeaseTtlMs`;`.active` 可写 `writeIsolation=warn|enforce` 按项目覆盖;非法值回落/告警。

### 边界与决策

- **只拦 `write`/`edit`**:`pwsh`/`bash` 仍可绕过;真文件系统隔离需要 worktree(L2,未做)。这是 L1 的明确边界,不是缺陷。
- 默认 `warn`,不改变旧项目行为;要启用:`profile.writeIsolation:"enforce"` 或 `.active writeIsolation=enforce`。
- QA 执行(D-16)与 liveness 按决策**保持现状**,不在本版范围。

### 测试与门禁

- 全量 **536/536**;`measure-tokens`:active **7797 B / 8192 B(95.2%)**、技能 5394 B、脚手架 3124 token。
- 写守卫专项 21 例 + 集成用例;`preflight`(契约/Token/快照/路线/文档/链接)全绿;本地 commit/tag,未推送。

## 0.3.0 (2026-12-02) — 自动引擎骨架(默认关)

### 新能力

- **`relay action=engine engineState=status|on|off|halt|step`**(D-25):`status` 只读(任何角色);`on/off/halt/step` 仅协调者/主会话。action 总数 15→16(业务 15 + help)。
- **双开关(D-22)**:启用需 `.active` 写 `engine=on` **且** 档案顶层 `engine !== false`;不满足回 `engine_not_opted_in`,插件绝不自动改文件。默认关。
- **C 形态(D-20)**:`step` 按 `phase` 自动派下一阶段角色;遇 D-7 需求门(`deferred`/`bypass_required`)置 `paused_on_requirement_gate` 并立即停,回执列 `pausedRoles/pendingRequirement`;用户确认 + `workflow_state action=approve` 后 `step` 重试。**引擎永不调用 approve/bypass/selfCertified**,interrupt/archive/切档不自动。
- **预算(D-24)**:每 step ≤3 动作、≤2 spawn;连续 2 次失败 `halted`;`engine halt` 急停。
- **事件驱动**:`tools/post-execute` 后在 1500ms 节流与 busy 锁内 tick;无后台定时器;重启从 `state.json` 恢复。槽新增 `engine` 状态(旧槽静默归一为 off;跨实例按 `updatedAt` 新者 + 计数 max 合并)。

### 决策记录

- D-19 技能收窄:**按需加载**,不改机制、不扩宿主契约、不做 worktree。
- D-20 引擎目标 **C**(全自动,遇 D-7 硬停);D-21 放核心;D-23 先骨架;D-25 用 `relay action=engine`。

### 测试与门禁

- 全量 **492/492**;`measure-tokens`:active **7710 B / 8192 B(94.1%,预算 7.5→8KB)**、技能 5394 B、脚手架 3109 token;PASS。
- `check-host-contract`、`check-docs`、`check-roadmap`、`sync-preset`、`preflight` 全绿;本地 commit/tag,**未推送**。
- 引擎默认关;开启前建议先完成写隔离/QA 执行/liveness(见 `docs/auto-engine-spike.md` §5.3)。

## 0.2.1 (2026-12-02) — 收尾:任务板联动 / ack overdue / 手册拆册

### 新能力

- **任务完成回写(M-06 / D-14)**:`createTask` 在描述里追加 `[dsh-dev-workflow:role=<role>]`;`workflow_state action=save role=X` 写盘成功后调用 `teamBoard.completeRoleTask` 把同项目、同 role、`in_progress` 的任务标 completed(回执 `taskSync:{ok,taskId,reason}`;失败只警告,不改变 save 结果)。
- **手动任务 action**:`relay action=task taskId=… taskStatus=completed|reopened`(仅协调者/主会话;`completed` 只接受 `in_progress`,pending 不替角色 claim;幂等/错误码 `task_not_found`/`task_not_in_progress`/`task_bad_status`/`task_unavailable`/`task_error`)。relay 业务 action 13→14,枚举共 15。
- **ack overdue(D-15)**:`send expectsAck` 消息超 30 分钟(`profile.relay.ackTtlMs` 可配)未确认,status 标 `overdue` 并提醒;**只提醒、不改状态、不自动重发**;`normalizeProfile` 与数值校验补 `ackTtlMs`。
- **脚本**:新增 `scripts/repro-b04.mjs`(B-04 独立复现:回覆者自己也在等别人时提问方等待边闭合);`check-roadmap.mjs` 增加 §1 逐行 N=实际、全表编号唯一;`check-docs.mjs` 覆盖三册分册并校验相对链接存在。
- **手册拆册**:`使用说明.md` 682→89 行索引;新增 `docs/guide/{getting-started,reference,troubleshooting}.md`(技术细节 597 段代码片段零缺失)。

### 去重/清理

- `team.js` 的 `clip`、`relay/coordinator.js` 的 `markWait` 改用 `text.clipCodePoints`;剩余 6 处语义不同实现保留并在验证记录列出。
- 删除无消费方的 `constants.RELAY_ACTIONS`(死代码);`utils.normalizeProfile` 保留 `relay.ackTtlMs`。

### 测试与门禁

- 全量 **456/456**;`measure-tokens`:active **7418 B / 7680 B(96.6%,预算 7.25→7.5KB)**、技能 5394 B、脚手架 3045 token;全部 PASS。
- `check-host-contract`、`check-docs`(含链接)、`check-roadmap`(逐行)、`sync-preset`、`preflight` 全绿;按 D-9 只跑本地,不推送 origin。
- 0.2.1 的 lib 变更需重启 DSH 后冒烟(save role→任务完成、`relay action=task`、30 分钟 overdue 面板)。

## 0.2.0 (2026-12-02) — 协作增强:ack / 任务依赖 / 切档清场 / 删除旧名

### 破坏性变更

- **删除 5 个 deprecated 旧名**:`workflow_state_status/load/save/use/approve` 不再注册,统一用 `workflow_state(action=status|load|save|use|approve)`。注册工具面 **9 → 4**(relay / relay_spawn / workflow_state / api_contract);`READONLY_ALLOW` 同步只保留 `workflow_state`;lib 内给模型的操作指引、技能文档、README/使用说明同步改口径。
- **`relay action=profile` 清场需确认(D-13)**:存在旧角色/等待/熔断桶时先回 `profile_switch_needs_confirm`;`confirm=true` 才解绑旧角色、释放等待、清熔断桶并 interrupt 旧会话(回执 `cleanup`);不再静默打断正在跑的角色。

### 新能力

- **显式 ack(M-03 / D-10)**:`relay action=send expectsAck=true` 生成 `msgId` 并在投递正文末附确认指引;新增 `relay action=ack msgId=… [state=ack|done]`:
  - 槽新增 `pendingAcks[msgId]={from,to,state:sent|acked|done|delivery_failed,sentAt,ackedAt,doneAt,delivery,summary}`(只存摘要;上限 200 按 sentAt 淘汰并累计 `pendingAcksDropped`);
  - 只有消息目标/协调者/主会话可 ack(代确认 `delegated:true`);只读角色允许 ack(只写私有状态);未知 id `ack_unknown`、越权 `ack_denied`、重复幂等、`done` 不可回退;
  - `status` 显示未确认/已确认/已处理/投递失败;投递失败不伪装已送达;跨实例三向合并按 msgId 并集、状态取更后一档。
- **任务依赖(M-04 / D-11)**:`relay_spawn blockedBy=[…]` 写入任务板;未完成依赖默认**警告**(`blockedByPending`),`enforce=true` 才 `status:'blocked'` 拒绝;任务板不可用降级时不因依赖拒绝。
- **写作用域冲突(M-04 / D-11)**:`writeScopes` 与同项目未完成任务前缀重叠默认**警告**(`writeScopeConflicts`),`enforce=true` 才 `write_scope_conflict`;支持 `src/api` 与 `src/apix` 不算重叠。
- **切档清场(M-09 / D-13)**:见上;清场不动任务板/台账历史(与 archive/deactivate 的收口区分)。
- **角色存活/自动重绑(M-08)**:`relay status` 报 `staleBindings`(只在 agents 服务明确返回空时报);旧绑定失联时重新 `relay_spawn` 自动重绑(回执 `reboundFrom`/`reboundReason`),不再要求先 `force`;live 绑定仍回 `exists`。
- **worktree spike(M-06 / D-12)**:新增 [`docs/worktree-spike.md`](./docs/worktree-spike.md)(宿主约束/方案/风险/结论);0.2.0 **不落地**工作区隔离。

### 测试与门禁

- 全量 **438/438**;`measure-tokens`:active **7168 B / 7424 B(96.6%,0.2.0 新参数使预算从 6.5→7.25 KB)**、技能目录 5394 B、脚手架 2982 token;删除旧名后总注册面 **9727 B → 7168 B(−26%)**。
- `check-host-contract`、`check-docs`、`check-roadmap`、`sync-preset`、`preflight` 全绿;按 D-9 只跑本地 preflight,不推送 origin。
- 真实冒烟:0.2.0 的 lib 变更需重启后验证 ack/依赖/切档/重绑;重启后按 `docs/workflow/重启后冒烟-20261202.md` 增补。

## 0.1.2 (2026-12-02) — 收尾:去重 / kickoffRoles / 技能文档 / 安装器 E2E / 路线校验

### 新能力

- **`profile.kickoffRoles`(§5.2 兼容开关)**:`'coordinator'`(内置默认)/`'all'`/角色数组;`kickoff` 未传 `roles` 时按档案决定派谁,显式 `roles` 与 `roles=["all"]` 仍优先。回执 `rolesDefaulted`/`kickoffRolesMode`,非法值回落 coordinator 并给 `kickoffRolesInvalid` 告警。
- **`scripts/check-roadmap.mjs`**:只读核对「分析报告编号 → 修复路线」覆盖与 §1 映射表 98 项合计;缺文档显式 SKIPPED(`--strict` 下 exit 2);已接入 `preflight`。
- **安装器 CLI 端到端可测化**:`main()` 抽成导出 `runInstall({argv, env, log, cwd}) -> Promise<number>`(不再 `process.exit`),新增 5 条进程内 E2E(缺 profile/dry-run 不写/真装/卸载/重装幂等)。**安装语义、文案、退出码不变**。

### 修复/去重

- **Q-03 版本告警去重**:新增 `text.versionWarnLines(versions, opts)`;6 处渲染改用它,历史文案逐字保留(磁盘来源/rebuild 文案/内联格式通过 options 区分)。
- **Q-03 码点截断去重**:新增 `text.clipCodePoints(text, max, opts)`;替换 relay 只读/台账/仲裁等 5 处同语义截断,保留 8 处语义不同实现并记录。
- **陈旧注释**:`roles.js` 两处「spawn 契约没有 cwd」改为真实口径(子会话 cwd=项目根);`store.js` 脏标记 API 注释改为"外部显式标记/逃生入口"(无代码删除)。
- **技能文档(Q-05)**:5 份 `SKILL.md` 修正过期的工具名/只读白名单/`template` 直写口径(旧名保留但标注 0.2.0 删);`check-docs` 新增 24 份技能文档的旧工具数量扫描。
- **使用说明漂移**:修正版本示例、`api_contract template` 直写与覆盖规则、旧入口行内注。

### 测试与门禁

- 全量测试 **412/412**(新增 install E2E 5 项、kickoffRoles/helper 用例;`utils-split` 导出面登记 5 个新 helper)。
- `preflight`:Token(工具 6582B/6656B)、预设快照、路线覆盖 35+98、文档一致性、宿主契约全部通过;**按 D-9 只跑本地 preflight,不推送 origin**。

## 0.1.1 (2026-12-02) — 工程化收口:doctor / 去重 / CI 门禁

> 对应修复路线 WP-20 ~ WP-23 的收口部分(WP-20 拆分与 WP-21/22/23 主体已在 0.1.0 提前落地,见 0.1.0 条目)。

### 新能力

- **`scripts/doctor.mjs`(E-08)**:只读自检入口。检查 profile / 插件包 / 组合层声明(bundle 与物化两条路都认)/ `state.json`(schema/migrations/锁/仲裁/归档)/ `profiles.json`(工作区外、沙箱拒写)/ 源码与安装版本差异;输出 PASS/WARN/FAIL + 下一步,`--json` 机器可读。`npm run doctor` / `node scripts/doctor.mjs --profile desktop`。
- **README/使用说明**:排障入口与文档同步(doctor、preflight、`$DSH_PROFILE`、`--uninstall` 准确文案)。

### 修复/去重

- **Q-03 `ROOT_PROP` ×4 去重**:四个工具 schema 的 `root` 参数合并到 `lib/text.js` 单一实现;旧 `utils.js` 导出面保持兼容(仅新增 `ROOT_PROP` 转发,拆分测试已登记)。
- 死代码清理延续:`DOC_BEGIN/END`、`LEDGER_BEGIN/END`、`persistIfChanged`、`undoWindowStamp` 已删除(0.1.0 提交)。

### 测试与门禁

- 全量 **402/402** 通过;`measure-tokens` 三项 PASS(工具定义 6554B/6656B、技能目录 5394B/5734B、脚手架 2852.6/3800 token);`check-host-contract --require` 0 告警;`check-docs`、`sync-preset --check`、`preflight` 全绿。
- CI:`.github/workflows/preflight.yml`(Node 22/24;无宿主时契约显式标黄,不冒充绿)。

## 0.1.0 (2026-12-02) — 产品化:工具面合并 / Token 预算 / 技能可见性 / 可观测性

> 对应修复路线 WP-16 ~ WP-19(0.1.0 产品化批),并**提前落地**原计划 0.1.1 的 WP-20/21/22 与 WP-23 文档同步(见文末)。工具面从"七/八个工具"收敛为 **4 个工具面 + 5 个 deprecated 旧名**。

### 工具面合并(破坏性变更入口)

- **4 个工具面**:`relay` / `relay_spawn` / `workflow_state` / `api_contract`。
- **`workflow_state(action=status|load|save|use|approve)` 成为唯一入口**(WP-16):参数是旧五个工具的并集,每个调用只用一个 action;写类 action(`save`/`use`/`approve`)在合并入口的执行期再做只读判定,白名单不能借合并名把写带过去。
- **旧五个名字保留 thin wrapper**:`workflow_state_status` / `_load` / `_save` / `_use` / `_approve` 描述以 `[deprecated] 用 workflow_state(action=…)` 开头,参数与合并入口相同,**0.2.0 删除**。
- **`relay action=help`**:一页 12 个业务 action 各一行示例,不解析项目根/档案/激活门;`relay` 的工具枚举共 **13 个 action**(12 业务 + help)。`from`/`to`/`release from` 接受行首 `@` 并归一;`from` 与调用者登记身份不符回 `from_spoofed`(只有主会话可代他人记账,且不建被代角色的等待边)。
- **status 分工写清**:`relay action=status` 是协调面(通道/等待/台账),`workflow_state action=status` 是项目面(门/阶段/待办/健康);后者不再自称"开工第一步",开工入口统一为 `relay action=kickoff`。

### Token 预算(WP-17)

- **`workflow_state_load` 默认只回小节**:不再同时回"小节 + 全文摘要";`full=true` 才回 `summary`(`summaryElided`/`summaryTotal` 同出),消掉"算了不渲染"的浪费。
- **`save` / `ledger` 回落有 `full` 逃生阀**:插件直写失败且正文 > **8000 字符**时默认只回摘要 + 写盘指令(台账另附最近 5 行摘要预览);要全文传 `full=true`。两处共用 `FALLBACK_FULL_CHARS=8000`,避免口径漂移。
- **`api_contract` 的 `guide`/`checklist` 默认 `brief=true`**:只回目录/关键段;逐条核对传 `brief=false` 回全文。只压缩展示,不改 lint 判定与模板写入。
- **新增 `scripts/measure-tokens.mjs`**(WP-17/T-01/T-02/T-03):统计工具定义/schema、技能目录、每角色固定文本、回执样本,三项阈值任一不满足 exit 1;可进 CI。实测:工具定义 active **6500 B** / 阈值 6.5 KB,技能目录 **5394 B** / 阈值 5.6 KB,最重子会话固定脚手架 **2848 token** / 阈值 3.8k —— **三项 PASS**。

### 技能可见性与可观测性(WP-18 / WP-19)

- **`status` 增加 `health` 段**:`store`(可写/锁存/错误/字节)、`profiles`(解析失败/无效字段数)、`team`(任务板错误/失败次数)、`skills`(随包技能是否注册/原因);与 `relay action=status` 同源。健康时一行 `健康检查:✓`,任一失败点名,不再"0 条/正常"。
- **技能提示**:24 份中 **11 份栈专属技能**无法按项目栈过滤(宿主 `SkillProvider.list` 只收 cwd);`status` 提示"按需加载即可(与本项目无关的忽略)"。`ambiguous`/`roleSkills:"always"` 在状态面如实生效。
- **`profiles.json` 诊断**:每次调用重读,解析失败保留上次成功表并点名;`limit`/`windowMs`/`waitTimeoutMs` 非负校验,无效字段逐条上报。
- **`api_contract status` 与 `verdict` 分离**;`save` 的 `written` 与 `status` 分离,回执首行明确"成功/失败/仅渲染"。

### 提前落地(原计划 0.1.1)

> 本批与工具面改动同文件、共享同一组回归,单批发布更易验证;因此把 WP-20/21/22/23 中不改变语义的部分提前到 0.1.0。

- **WP-20 架构拆分**:`utils.js` 约 **3005 行 → 220 行**,拆成 4 个子模块——`lib/text.js`(文本/路径/码点截断)、`lib/relay/coordinator.js`(等待图/熔断/去重纯逻辑)、`lib/state/doc.js`(状态文档解析/渲染/需求 marker)、`lib/api/lint.js`(契约扫描/lint/覆盖面);`utils.js` 保留**兼容 re-export**,既有 import 不破。
- **WP-22 安装/CI**:安装器**事务化**(先落临时目录、校验后整体换入;组合层写失败回滚旧包)、`LICENSE` 随包复制、默认 profile 读 **`$DSH_PROFILE`**(空值回落 `web`);新增 `scripts/preflight.mjs`(单测 + 宿主契约 + Token + 文档一致性)与 `.github/workflows/preflight.yml`(无宿主的机器显式跳过并标黄,不冒充绿),新增 `scripts/check-docs.mjs` 防计数漂移。
- **WP-23 文档**:README 增加「10 分钟上手」与一页工具/action 对照、Token 实测表、English summary;使用说明拆「快速上手 / 参考 / 排障」三层并把 10 条常见错误置顶;明确 `profiles.json` 在工作区外/沙箱拒写/需用户终端操作、改 `lib/` 必须重启 DSH。
- **WP-21/P-03 注释瘦身**:`cordis.patch.yml` 的纯注释外移到 `docs/preset-notes.md`(含原文件头、分段注释、快照同步纪律);组合层只留一行文件头 + 有效 YAML,**行列表/缩进/内容一字未改**,`check-host-contract --require` 仍 OK。

### 文档与验证

- `README.md` / `使用说明.md` 顶部版本、工具计数、Token 数字、`--app <path>`/`--require` 写法、熔断 8/12 口径全部对齐代码;`docs/preset-notes.md` 新建。
- 全量 **402/402 测试通过**(0 fail / 0 skip);`node scripts/measure-tokens.mjs` 三项阈值 PASS;`node scripts/check-host-contract.mjs --require` 结果 **OK(0 项告警)**。

## 0.1.0-alpha (2026-12-02) — 流程:独立审批 / 需求门证据 / 机器可读阶段

> 对应修复路线 WP-12 + WP-13(0.1.0-alpha)。D-1/D-6 已在 0.0.7 提前落地,本版补齐独立审批与阶段。

### 新能力

- **`workflow_state_approve`(D-7)**:需求登记的独立入口。默认要求登记前 30 分钟内主会话调用过 `ask_user_question`;没有证据回 `status:'evidence_required'` + 出路;显式 `selfCertified=true` 才登记(回执/台账红字"模型自证");`requirementApproval:"track"` 档无证据放行但标红;`off` 档回 `disabled`。只有主会话能调(子会话 `delegated_caller`)。旧 `save requirementApproval=` 保留兼容。
- **机器可读阶段(F-04/D-7 同批)**:`workflow_state_save phase=pm|arch|be|fe|qa|done` 在状态文档头部写 `<!-- dsh-dev-workflow:phase {...} -->`;`status`/`load` 读回 `phase/phaseAt/phaseNextSuggestion`,render 显示「阶段:X → 建议下一位 @Y」。非法 phase 不覆盖旧 marker,回执 `phaseOk:false` 点名。
- **D-1 显式 bypass**:主会话派未确认生产角色默认 `status:'bypass_required'`(不是失败);`bypass=true` 才放行,回执 `bypassed/bypassNote` + 台账「⚠️ 未确认即派活」红字。
- **D-6 kickoff 默认**:默认只派协调者;`roles=["all"]` 或显式角色列表才一次派齐;回执 `rolesDefaulted:true` 提示。
- **D-2 QA 静态审查**:QA 人设与文档改为「不能执行测试/命令」,测试证据由 @be 提供(命令+时刻+原始输出),删除独立跑测试/通过率/独立复算承诺。

### 测试

- 新增 `state-tools` 用例:approve 有证据/无证据/selfCertified/track/子会话拒绝、phase 写入与读回/非法不覆盖;`feature.test` 工具注册数更新为 8。
- 全量 **374+ 项测试**(state-tools/feature 已单跑绿);发布前跑 `npm test` + `check-host-contract --require`。

## 0.0.7 (2026-12-02) — 协作语义:身份 / 回复闭合 / 等待图 / 根归一 / 档案缓存 / 只读台账

> 对应修复路线 WP-07~WP-11(0.0.7 协作语义批)。**这一版把"会错投/会悬挂/会分裂"的协作语义修对**;流程默认值的变化单列在文末"提前落地"。

### 破坏性变更(行为收紧)

- **主会话身份(B-07/M-02)**:主会话 `send` 省略 `from` 时**一律记 `(主会话)`**,不再按目标猜成协调者。要代某角色记账必须显式 `from=<角色>`,且**不建立被代角色的等待边**(回执 `delegatedByMain/delegatedNote`);`from===to` 仍 `self_send`。
- **回复闭合(B-04/M-01)**:回覆正在等它的角色时,**不再要求回覆者自己没在等别人**;投递成功才闭合,回覆者自己的等待边原样保留。超时释放后的迟到回覆按 `reply` 处理(`replyExpired:true`),不再把回覆变成新等待。台账状态改为 `✅ 回覆` / `⚠️ 回覆失败`。
- **`profile=` 默认单次不落盘(D-3/B-21/B-25)**:`relay_spawn profile=` 只影响本次派活,项目档案不变(回执 `profileApplied:"single"`);要固定传 `setProfile=true`(`profilePersisted:<id>`)。

### 修复

- **B-15 干跑零副作用**:`noDeliver`/`autoDeliver=false` 不再释放超时等待、不写台账、不 sync/落盘。
- **B-16 仲裁截断可审计**:`pushArbitration` 记 `originalBytes/truncated`;peek/drain 与渲染明确"原文已截断,共 N 字节",不再拿截断长度冒充全文。
- **B-17 旧等待边**:hydrate 对缺 `since`/`since<=0` 的边补 `since=now` 并标 `legacy`;cleanup 对 `since<=0` fail-safe 释放。
- **B-18 投递种类**:投递带 `kind=forward|notice|escalate`;`main`/`mainDelivered`/统计/去重回滚只认正文 forward,死锁拆环通知不再被当成 `delivery.ok`。
- **B-19 根归一**:`canonicalRoot`(resolve + 盘符小写 + `/` + 去尾斜杠)贯穿 gate/store/relay/roles;`state.json` 加载时迁移旧键(先备份 `state.json.bak-<ts>`,冲突保留最新/内容多者,写 `migrations/schemaVersion=2/migratedAt`;幂等,失败不写盘)。
- **B-20 stateName 归一**:`sanitizeStateName` 成为唯一实现(`{name,changed,ok,raw}`),`.active` 与工具参数同源;回执显示**实际** `targetPath` 并点名"已替换/已忽略";`a..b` 与 `a.b` 不再撞文件。
- **B-22 技能缓存**:`use`/`save 切 stateName`/`deactivate`/`archive` 后主动 `invalidateSkills`;`profiles.json` 每次调用重读,解析失败保留上次成功的表并点名;数值字段(limit/windowMs/waitTimeoutMs)非负校验并逐条告警。
- **B-28 只读台账**:只读角色 `ledger` 只回行数 + 最近 5 行摘要(`preview`),**不回全文**、不指示 write;落盘交主会话/协调者。
- **B-27 存储健壮性**:`renameSync` 对 EPERM/EBUSY 重试 3 次(指数退避);锁释放先校验 nonce;`.stale-*/.release-*` 开机 + 运行期周期清理(`health.sweptLockTemps`)。
- **A-01/M-07/A-02/M-10**:`status` 只读全图扫描等待环(`waitCycles/suspectedDeadlock`,不自动释放);协调器按"上次 sync 快照"比对槽,跨进程合并后重新 hydrate;熔断阈值默认 **8 次/10 分钟**(review **12**,可配),文案明确"节流不是惩罚"。
- **A-03 投递抛错**:`deliver` 抛错不再冒异常;失败释放等待、回滚去重与**熔断窗口戳**。
- **WP-13(提前)**:QA 人设为**静态审查**——不能执行测试/命令,测试证据由 @be 提供(命令+时刻+原始输出),删除"独立跑测试/通过率/独立复算"承诺。

### 提前落地的 D-1/D-6(原计划 0.1.0-alpha)

- **D-6**:`kickoff` 默认**只派协调者**;要一次派齐显式 `roles=["all"]`(回执 `rolesDefaulted:true`)。
- **D-1**:主会话派未确认生产角色默认 `bypass_required`;显式 `bypass=true` 才放行(回执/台账红字)。
- 说明:这两项与 WP-07/权限层同文件、共享同一批回归,单批发布更易测;0.1.0-alpha 只再补独立 `approve` 与 phase。

### 测试

- 新增/更新:`relay`(B-04 三角色、B-07 主会话身份/代记账、A-03 抛错、B-15~B-18、A-01/A-02/M-10、B-28、D-6)、`utils`(canonicalRoot/stateName/等待图/hydrate/kind)、`store`(根迁移幂等/备份/失败不写、rename 重试、仲裁截断)、`state-tools`(E-03 点名、a..b 不撞、旧 key 迁移)、`feature`(档案消毒/单次 profile)、`skills`(ambiguous/always)、`team`(健康)、`lint`(verdict 分离)、`spawn`(D-1、setProfile、归档、任务标签)、`acceptance`/`merge-delete`(假根改 canonical)。
- 全量 **374 项测试通过**(0 fail / 0 skip);`check-host-contract` 待发布前复跑。

## 0.0.6 (2026-12-02) — 止血:数据安全 / 只读 fail-closed / 归档 / 检查器

> 对应修复路线 WP-00~WP-06(0.0.6 止血批)。**这一版只修"会丢数据/会被绕过/会误导人",不改流程默认值。**

### 破坏性变更(行为收紧)

- **只读角色改 allow-list(fail-closed)**:只保留 `READONLY_ALLOW` 白名单内的只读工具;白名单外(含宿主未来新增的 `schedule_*`、`team_task_*`、`univer_*`、`terminal_*` 等)一律拒绝。逃生口 `readonlyUnsafeAllow`(插件配置或 `~/.dsh/dsh-dev-workflow/profiles.json` 顶层)默认空,启用时启动告警并在回执标注"用户显式承担风险"。
- **`.active off` 不再能被 `workflow_state_use` 静默抹掉**:off 时 `use` 回 `rejected_off`;只有主会话/协调者显式 `force=true` 才解除(回执红字"已解除用户停工",非协调者回 `rejected_force`)。`activeSuggestion` 生成建议时保留 off。
- **`api_contract action=template` 不再无条件覆盖**:目标已存在时默认回 `status:'exists'` + 出路;`force=true` 先备份到 `docs/api/.backup/<name>.<时间戳>`,备份失败则 `backup_failed` 且不覆盖。只读调用者不代写。
- **归档项目拒绝 `relay_spawn`**:回 `status:'archived'`,不派活/不绑定/不建任务;重开必须走 `kickoff`。
- **`kickoff` 全失败不改状态**:没有任何角色成功(派活失败或被需求门全拦)时回 `failed`/`deferred`,不再清归档标记、不再 `markActive`、不再写初始状态文档、不再落盘。
- **任务板按项目打标**:建任务时把 `project=<项目根>` 写进 description 开头;`archive`/`deactivate` 只删**本项目**的任务,其它项目跳过,旧任务没有标签时保守不删并告警(`tasksKeptUntagged`/`tasksKeptOtherProject`)。

### 修复

- **B-01 状态文档读失败不得覆盖**:`workflow_state_save` 先判读失败(`unreadable`),直接回 `status:'unreadable'` + `writeError`,不 build 默认模板、不写盘、不记摘要;同一次调用里的 `requirementApproval` 也明确拒绝(`state_unreadable`),不留半截凭据。
- **B-12 摘要只在写盘成功后落库**:`lastSaveDigest` 从"写盘前"移到 `writeWorkspace.ok === true` 之后;写失败不再污染 status 的落盘对账。
- **B-13 需求 marker 不丢**:需求文档被挪走/读不出时,「需求确认」小节保留 `<!-- dsh-dev-workflow:req-approval … -->` 机读 marker,文案改为"登记仍在/登记未变",不再抹掉可自愈凭据。
- **B-14 load 读失败不再冒充 absent**:回 `status:'unreadable'`,避免调用方用默认模板重建。
- **B-26 save 回执 progress 截断**:按 `LIMITS.sectionChars`(1200 码点)截断并标注总量。
- **B-03 只读加固失败不记账**:只有 `restrict.ok || guard.ok` 才进 `readonlyApplied`;两层都失败时 `logger.error` + 回执 `readonlyInstall:'failed'`,保留重试窗口(agent/created、每次 tools/execute 前重试,成功才移除;失败累计 attempts/lastError)。
- **A-05 api_contract 只读判定 fail-closed**:`callerReadonly` 抛错按只读处理,不再继续写模板。
- **B-30 文案**:`use` 回执把 `activate` 改为 `active`。
- **B-11/P-01 宿主检查器**:`--app <path>` 与 `--app=<path>` 都支持(缺值 exit 2,不吞下一参数);`--require` 下缺 asar/宿主源/预设 exit 2(不再 `[SKIP]`+0);补宿主 `exports` 子路径检查(含 `list-agents` 历史事故点);`import('yaml')` 失败给修复提示而非裸栈。

### 测试

- 新增回归:`state-tools`(B-01/B-12/B-13/B-14/B-26/B-02/B-30)、`api-template`(B-06/A-05,新建)、`relay`(B-09 kickoff 失败/全 defer、B-10 跨项目任务)、`spawn`(B-05 归档、B-10 项目标签)、`team`(项目标签)、`constants`/`readonly`(allow-list、失败重试、例外逃生口)、`checker-args`(参数/退出码/子路径,新建)。
- 全量 **326 项测试通过**(0 fail / 0 skip);`node scripts/check-host-contract.mjs` 与 `--require` 均 `结果: OK(0 项告警)`、exit 0。

## 0.0.5 (2026-12-01) — 协作收口、只读 status 与权限收紧

### 修复

- **status 真正只读**:不再在 `relay action=status` 里释放超时/按 `activity:'inactive'` 释放等待、不再 sync/persist/写台账。宿主明确 `activity` 不编码 durable outcome,inactive 是等待者本轮的常态,不是下线。
- **新增 `relay action=cleanup`**:只释放**已超时**(`waitTimeoutMs`)的等待,仅协调者/主会话可调;status 回执用 `expired` 提示,不自动改。
- **archive/deactivate 收口**:对项目绑定子会话发 `interrupt`,并删除任务板上未删除的任务;回执带 `stoppedSessions/stopErrors/tasksDeleted/taskErrors`,不再让归档后旧会话继续跑。
- **派角色权限收紧**:`relay_spawn` 与 `kickoff` 仅协调者/主会话可调;普通角色缺人先 `relay action=send to=<协调者>`。新错误态 `spawn_denied`/`kickoff_denied`。
- **工具描述/人格压缩**:relay+save 描述去掉重复解释,QA 人设从 1713 字压到 1000 字;行为语义不变。
- **文档口径**:修正 CHANGELOG 里 0.0.4 的 `BEGIN/END` 旧说法;README 的 status 只读、`使用说明` 的 cleanup/归档/权限同步更新。

### 其他修复

- **主会话发起的互呼身份**(P1):主会话 `relay action=send` 省略 `from` 时,若目标是协调者、或目标正在等主会话,按 `(主会话)` 记账;修复台账 `@pm → @pm` 自指、等待边不闭合、`activeProjects.reason=relay_send:pm`、去重/窗口键写成 `pm|pm`,以及同根因的 `@pm 在等 @pm` 自环风险。`from===to` 现在直接回 `self_send`;主会话不再在等待图里持有等待边(`utils.tryRelay` 对 `(主会话)` 跳过 `markWait`)。
- **升级/改 `lib/` 未重启的诊断**:`relay_spawn` 失败回执在版本不一致或 lib 源码变化时明说"改过 lib/ 需重启 DSH";每条 `relay_spawn` 回执带进程内版本。
- **lib/ 源码指纹**:`versionState()` 除 `package.json` 版本外,新增 `build.loaded/disk/changed`(按 `lib/*.js` 内容哈希,16 hex);`relay action=status`、`workflow_state_*`、`api_contract`、`relay_spawn` 在"只改 lib 未 bump 版本"时提示重启。
- **台账导出文案**(P3):`协作台账.md` 未生成时,`relay action=status` / `workflow_state_save` 都改为"行已持久化于插件状态;md 尚未导出,不是数据丢失",并让 save 回执补 `ledgerFileExists/ledgerTarget`。
- **项目统计 `spawns`**(P3):`relay_spawn` 成功后递增项目槽 `stats.spawns`(此前只有 lifetime/activity 计数,项目级恒 0)。
- **状态文档待办**(P3):`workflow_state_save` 在未传 `todos` 且仍有未完成项时提示"`todos` 是整段覆盖,空数组=清空",避免默认模板的 `① 项目经理 理需求` 残留被忽略。

### 测试

- 新增 `relay.test.mjs`:主会话省略 `from` 的回覆闭合/台账归属、主会话给空闲协调者发消息不产生自环、`self_send` 硬拦、status 只读、cleanup 超时释放、inactive 不自动释放。
- 新增 `spawn.test.mjs`:版本不一致失败回执提示重启、`spawns` 项目统计递增、派角色权限收紧。
- 新增 `state-tools.test.mjs`:台账 md 未导出文案、默认待办整段覆盖提示。
- 新增 `feature.test.mjs`:`libDigestFor` 内容变化改指纹、读不到返回空串。
- 新增 `utils.test.mjs`:`RelayCoordinator` 对主会话发送不建等待边、preview 不预告等待、链尾到主会话不算死锁环。
- 全量 266 项测试通过;`check-host-contract.mjs` 0 告警。

## 0.0.4 (2026-11-27) — DSH 0.2.2 契约修复

### 破坏性变更

- **只对标 DSH 0.2.2-rc.5**。旧 Team mailbox(`agentTeams.spawnTeammate/sendMessage/listMembers/tryMembership`)已从宿主删除;本包移除对应分支与测试。
- `relay_spawn` 改用 `subagents.startActivation` 的**扁平 spec**(`parent`/`prompt`/`cwd`/`agentOptions` 在顶层),不再套 `request`。旧实现在 0.2.2 上派角色会因 `spec.parent` 为空抛 `TypeError`。
- 角色投递改为 `subagents.sendMessage(sender, targetId, …)` 同树直投;失败才回落调度者代投。回执字段 `fallbackFromTeam/teamError` 改为 `fallbackFromDirect/directError`。
- `to=lead` / `to=main` / `to=(主会话)` 成为主会话地址;角色可以把需要用户拍板的问题通过 relay 送到调度者。

### 新能力

- **插件直接落盘**:`workflow_state_save` / `relay action=ledger` / `workflow_state_use` / `api_contract action=template` / `kickoff` 按 `sandboxPolicy.resolve({session})` + `fs/writeText` 写入项目根之内;失败才回全文交会话 `write`。回执新增 `written` / `writeError`。
- **Agent Teams 任务板接入**:派角色前建任务,派成功后 reassign 给子会话;`relay action=status` 展示任务板计数/ready;角色完成时用 `team_task_update` 标 complete。Team 未启用则跳过,不替用户开启。
- 只读加固改为**逐名 restrict + guard + 执行期**;补 `subagent_fork` / `terminal_*` / `univer_*`;身份表与可清绑定分离,清表后不 fail-open。
- `relay action=arbitrate` 支持 `limit`(默认 20,1–100)分页,不再一次清空唯一副本。
- `relay action=ledger` 即使传 `sinceSeq` 也由插件写**全量**台账;回落路径不再把增量当全文。
- 激活/切档/撤销时主动让技能目录缓存失效(`skills.invalidate()`),不再出现“已激活但技能目录是旧的空集”。
- `archive`/`deactivate` 清 `enteredRoles`,重开时生产角色重新受需求确认门约束。
- 需求文档指纹改为**原始字节**归一(GBK 文档改内容会漂移),并区分 `doc_unreadable`。
- `api_contract paths` 收敛到项目根之内;YAML spec 增加真解析(重复键/缩进错误)。
- `workflow_state_save` 的落盘指令与指纹口径统一:**文件正文不带 BEGIN/END**,`documentSha256` 对正文计算;`.active` 也不再带状态文档标记。

### 修复

- store:瞬时读失败后 `blocked` 不再永久锁死;锁接管/释放改 rename,消除 `stat→unlink` TOCTOU;写盘加 fsync;`pushLedger` 的 `note` 截断;边车文件名用 16 hex;空槽 TTL 用 `emptySince`。
- `answer` 只认末行行首第一个 `@relay:`;正文里的 `@relay:` 不再改写投递目标。
- `limit:0`/`windowMs:0` 显式生效;`markWait` 按码点截断。
- `feature.js`:宿主契约探测改为 0.2.2 方法(`subagents.startActivation/sendMessage/getProvider`,不再要求 `subagents.list`/`agents.roots`);主会话判定用 `subagents.rootOf`。
- 包恢复 `version: 0.0.4`(此前无 version,`npm pack` 直接失败);`files` 不再打包 `test/`。
- **人格去项目化**:删除 `PERSONAS` 中某个资产/折旧项目的专属事故数字、表名、期号与字段名,只保留角色职责、产出契约与硬纪律;跨项目可用,不再向每个角色泄漏原项目细节。
- **环境事实按平台**:`ENV_NOTES_BY_PLATFORM` 分 win32/posix;`feature` 按 `process.platform` 注入,Windows 的 PowerShell 5.1/GBK 事实不再注入 macOS/Linux。
- **`teamNames` 改名 `subagentNames`**:新槽写新名;旧 state 在 `normalizeSlot` 自动迁移并删除旧键;读写代码保留旧键兜底。
- **技能限制如实写**:宿主 `SkillProvider.list` 只收 cwd,技能只能按档案角色集取并集,做不到按单角色收窄——README/使用说明已写清。
- **删除与插件无关的测试**:移除依赖外部 `wf-tests` 三项目的 `scripts/e2e-wf-tests.mjs`,以及旧 Team mailbox 的 6 个 skip 用例;测试套件不再有 skip。

### 测试

- 新增 `test/write.test.mjs`、`test/team.test.mjs`、`test/host-contract.test.mjs`;重写 `test/delivery.test.mjs` / `test/spawn.test.mjs`。
- 旧 Team mailbox 用例删除(能力在 0.2.2 已不存在);`team-chain` 测试删除。
