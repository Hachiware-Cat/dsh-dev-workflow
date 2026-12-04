# 工具参考与约束（dsh-dev-workflow 0.5.0）

> 本册是完整手册的「参考」分册：**4 个工具面的 action/参数/回执与错误码、随包技能与激活门、档案自定义、阈值与约束、Token 实测、已知边界**。
> 第一次装、第一次跑看 [getting-started.md](./getting-started.md)；回执报错先看 [troubleshooting.md](./troubleshooting.md)；手册总览回 [使用说明.md](../../使用说明.md)。
> 版本口径以 `package.json` 与 `lib/constants.js` 的 `VERSION` 为准（当前 **0.5.0**）；旧 `workflow_state_*` 别名已在 0.2.0 删除。

## 一、工具面总览（4 个）

| 工具面 | 作用 |
|---|---|
| `relay` | 互呼编排：**15 个业务 action + `help`**（工具枚举共 16 个 action）。含 `ack`、`kickoff`、`ledger`、`arbitrate`、`archive`、`cleanup`；`from`/`to` 接受 `@role` 归一，`to=lead` 是主会话；`action=help` 不解析项目状态 |
| `relay_spawn` | 派角色：同一棵 subagent 树里建子会话（cwd=项目根；有 Team 任务板时建任务并分配）；只读角色不许派；**仅协调者/主会话**；`profile=` 默认单次不落盘；归档项目回 `status:'archived'` |
| `workflow_state(action=status\|load\|save\|use\|approve)` | 状态文档的**唯一入口**：`status` 是项目面；`load` 默认只回小节；`save` 渲染并**插件直写**（`documentSha256`/`bytes`，`phase=` 写机器可读阶段）；`use` 切多流程并直写 `.active`；`approve` 独立审批（仅主会话 + `ask_user_question` 证据，或 `selfCertified=true` 红字） |
| `api_contract` | 契约 `guide`/`template`/`lint`/`checklist`/`status`；`guide`/`checklist` 默认 **`brief=true`**；`template` 由插件直写但**目标已存在默认拒绝**（`force=true` 先备份再覆盖；只读角色不代写） |
| ~~`workflow_state_status` / `_load` / `_save` / `_use` / `_approve`~~ | **0.2.0 已删除**：统一用 `workflow_state(action=status\|load\|save\|use\|approve)` |

## 二、`relay` —— 互呼编排（15 个 action + `help`，共 16 个 action）

### 2.1 action 全表

| action | 作用 |
|---|---|
| `send`（默认） | 发起互呼并**自动投递**（`subagents.sendMessage` 同树直投，发件人=角色本人，回执 `投递:✓ subagent-direct`；直投失败回落调度者代投，回执 `fallbackFromDirect`）。`expectsAck=true` 生成 `msgId` 并在正文末附确认指引 |
| `ack` | **确认收到/处理完成（D-10）**：`msgId=<id>`（必填）、`state=ack`（默认）或 `done`、`note` 可选；目标本人或协调者/主会话（代确认 `delegated:true`）可调，只读角色也可 ack；未知 id `ack_unknown`，越权 `ack_denied`；重复 ack 幂等 `already:true`，`done` 不可回退；`state=sent` 超 30 分钟（`profile.relay.ackTtlMs` 可配）在 status 标 `overdue`，只提醒不改状态 |
| `task` | **任务板完成/重开（D-14）**：`taskId=<id>`、`taskStatus=completed|reopened`、`note` 可选；仅协调者/主会话。`completed` 只接受 `in_progress`（pending 不替角色 claim，回 `task_not_in_progress`）；`completed` 再 complete 幂等；`reopened` 只接受 `completed`；不写台账 |
| `engine` | **自动引擎(默认关)**：`engineState=status`(只读)/`on`(启用,需 `.active engine=on` 且档案 `engine!==false`)/`off`/`halt`(急停)/`step`(推进一轮)。on/off/halt/step 仅协调者/主会话;遇 D-7 需求门置 `paused_on_requirement_gate` 并停,等待用户确认 + `workflow_state action=approve` 后再 `step`;引擎永不调用 approve/bypass;每 step ≤3 动作、≤2 spawn,连续 2 次失败 halt |
| **`kickoff`** | 一句话开工：确保激活→按档案 `kickoffRoles`（默认只协调者）→插件直写初始 `流程状态.md`（失败才回全文）；`roles=["all"]` 或显式列表才一次派齐 |
| `help` | **一页示例**：15 个业务 action 各一行，不解析项目根/档案/激活门；任何状态可用 |
| `status` | **只读**看通道、subagent 树、任务板、等待图（含 `expired`）、绑定（含悬空绑定 `staleBindings`）、未确认消息 `pendingAcks`、熔断、投递/活动统计、激活来源、私有状态健康度（`health:store/profiles/team/skills`）、写隔离 `writeIsolation:{mode,lease}`、需求轮次 `requirementCycle`、自动流 `autoFlow`；不释放/不落盘；`verbose=true` 出全量 |
| `profile` | 查当前档案+可用；带 `profile=<id>` 则切换。**有旧角色/等待/熔断桶时必须 `confirm=true` 才执行**（解绑旧角色、释放等待、清熔断桶、interrupt 旧会话；不回退）；切档后主动失效技能目录缓存 |
| `ledger` | **插件直写**台账全文（失败才回全文；传 `sinceSeq` 的增量视图落盘失败时**不回**全文）；带 `sinceSeq=<上次 lastSeq>` 只是**增量显示**，落盘仍全量 |
| `release` | 释放某角色等待（`from=<角色>`，可带 `@`） |
| `cleanup` | **仅协调者/主会话**：释放已超时（`waitTimeoutMs`）的等待并落盘；不按 inactive 释放 |
| `deactivate` | **撤销开工记忆**：interrupt 绑定子会话、只删**本项目**任务、解绑全部角色、清空等待图、清 `enteredRoles`；`.active` 与已有状态文档仍可激活。⚠️ 不可撤销；抑制落盘跨重启，只有显式开工解除 |
| `arbitrate` | 查/取仲裁队列（**仅协调者/主会话**）：默认 `peek` 只回摘要不清空；`drain=true` 按 `limit`（默认 20、1–100）取出，不再一次清空（唯一副本，不可逆） |
| `archive` | 收口：标 `archivedAt`、interrupt 绑定子会话、只删**本项目**任务、清等待/解绑、写终态台账、清 `enteredRoles`；不删槽与历史；之后 send 回 `archived`，kickoff 清标记 |
| `providers` | 列出可用 subagent provider（回执带 `service`/`via`/`listMethods` 探测现场） |
| `presets` | 查人工入口预设（`wf-*`）装没装（可选） |

> **`@role` 归一与身份**：`from`/`to`/`release from` 只去掉**一个行首 `@`**，再按角色 id 匹配；`to=lead|main|(主会话)` 是主会话地址。主会话省略 `from` 一律记 `(主会话)`；只有主会话可以显式 `from=<角色>` 代记账（且不建被代角色的等待边）。角色子会话的 `from` 与登记身份不符 → `from_spoofed`。不确定 action 用法先 `relay action=help`；台账/状态**失败回落 > 8000 字符**时默认摘要，`full=true` 才回全文。
>
> **确认（D-10）**：`send expectsAck=true` → 回执带 `msgId`，槽里记 `pendingAcks[msgId]={from,to,state:sent|acked|done|delivery_failed,sentAt,ackedAt,doneAt,delivery,summary}`（只存摘要，上限 200 按 sentAt 淘汰）；目标用 `relay action=ack msgId=…` 确认、`state=done` 表示处理完；`status` 显示未确认/已确认/已处理与投递失败；投递失败不伪装已送达。跨实例合并按 msgId 并集、状态取更后一档。**超 30 分钟未 ack 标 `overdue`（D-15）**：只提醒、不改状态、不自动重发；`profile.relay.ackTtlMs` 可调。
>
> **任务回写（D-14）**：`workflow_state action=save role=X` 写盘成功后，把同项目、同 role 标签、`in_progress` 的任务标 completed（回执 `taskSync`；失败只警告）。`createTask` 描述带 `[dsh-dev-workflow:role=X]` 标签；pending 任务不替角色 claim。手动用 `relay action=task taskId=… taskStatus=completed|reopened`（仅协调者/主会话）。

### 2.2 `kickoff` 语义

```
relay action=kickoff goal="做一个任务清单 API"        # 默认只派协调者 @pm（要全派传 roles=["all"]）
relay action=kickoff goal="…" profile=lean3           # 精简档案（3）
relay action=kickoff goal="…" roles=["all"]           # 一次派齐当前档案全部角色（显式选择）
relay action=kickoff goal="…" roles=["be","qa"]       # 只派这些；协调者（@pm）不在列表自动补上
relay action=kickoff goal="…" force=true              # 已登记也重派（仅协调者/主会话；换人前先 interrupt 旧会话）
relay action=kickoff goal="…" roles=["all"] bypass=true  # 需求未确认时显式放行生产角色（三处红字留痕）
```

- **默认派谁（0.1.2 起可配）**：不传 `roles` 时按**档案的 `kickoffRoles`** 决定 —— 内置默认 `'coordinator'`（只派 `@pm`，不会再把 @be/@fe 在需求/架构之前放出来）；可配 `'all'`（一次派齐）或角色数组（如 `["pm","be"]`，只保留本档真实角色）；显式 `roles` 优先，`roles=["all"]` 语义不变。回执 `rolesDefaulted:true` + `kickoffRolesMode`；非法值回落 `coordinator` 并回 `kickoffRolesInvalid` 告警。
- **`auto=true`（0.3.3 一句话开工,0.4.0 起自动续跑）**：自动探测项目类型(启发式,仅提示/回执);未显式传 `roles` 时:**当前需求轮未批准 → 只派协调者+架构**,已批准 → 全档角色;显式 `roles` 优先;回执 `auto/autoMode/autoRoles/projectKind`。**成功后有角色成功即启动 `autoFlow`(项目级自动流)**:不经 `.active engine=on` 也允许 engine tick;`approve` 后自动按 phase 派下一阶段角色(arch→be/fe、be/fe→qa;qa→done 无候选即停)。`engine off` 关闭;`engine halt` 急停,0.4.1 起 `engineState=on` 可显式解除 halt(autoFlow 已 off 则仍按双开关);phase=`done` 自动关闭 autoFlow(`autoFlowFinished`),下一轮需求需新 `kickoff auto`;**不自动 approve/archive**,QA 仍静态;手动 kickoff 不变。
- **幂等**：已登记跳过（`skipped`）；回执列 `spawned/skipped/failed/deferred`；**协调者必派**，自动补上 `coordinatorAdded=true`。**没有任何角色成功**（全失败 `failed` / 全被门拦 `deferred`）时顶层 `status=failed|deferred`，且**不激活、不清归档、不写初始文档、不落盘**。
- **D-1 未确认即派活必须显式放行**:每轮需求未批准时,主会话派生产角色默认回 `bypass_required`;传 `bypass=true` 才派,并在回执 `bypassed/bypassNote`、台账「⚠️ 未确认即派活」两处红字留痕;角色子会话发起仍被门拦(`deferred`/`requirement_pending`)。
- **`deferred` 不是失败**:受约束=非协调者、非只读、非 `@arch`;档案 `awaitRequirement: true|false` 逐角色覆盖;**不再有"已入场免检"**,以当前需求轮次是否批准为准。
- **权限**：`kickoff`/`relay_spawn` 本身仅协调者/主会话可调；普通角色缺人先 `relay action=send to=<协调者>`（否则 `kickoff_denied`/`spawn_denied`）。
- `force=true` 对已登记角色是**真换人**：先 `interrupt` 旧会话再派（`forceInterrupted`）；`force`/`profile` 仅**协调者/主会话**，否则 `force_denied`/`profile_denied`。kickoff 只透传 `force`/`provider`；`persona`/`model`/`readonly` 走档案。已有 `流程状态.md` 不覆盖（回 `existingState`）；`.active` 写 `off` 时拒绝（`status: inactive`）；项目根与调度者 cwd 不同时开场白补「【项目根】…带 `root=`」。

### 2.3 `relay` 参数

| 参数 | 说明 |
|---|---|
| `from` | 发起角色；省略按调用者登记身份推断；**主会话省略一律记 `(主会话)`**（要代某角色记账必须显式 `from=<角色>`，且不建立被代角色的等待边） |
| `to` | 目标角色；`lead`/`main`/`(主会话)` 都指调度者（主会话）。或由 `answer` 最后一个非空行解析 |
| `msg` | 互呼正文 |
| `answer` | 角色回答原文：只认**最后一个非空行**，且只认该行**行首**的第一个 `@relay:` 标记（正文里的不算） |
| `targetAgentId` | 直接指定目标 durable id，跳过角色登记表 |
| `project` | **真实分桶标签**：拼进熔断窗口/去重的桶键（`profile@项目根#标签`），隔离同名项目的互呼计数 |
| `root` | 项目根；不传按 角色绑定→agent cwd→进程 cwd（不再读 shell cwd；推断时回执 `rootInferred` 告警） |
| `profile` | 本次调用用哪个档案（**默认不改项目记忆**，单次生效；仅协调者/主会话） |
| `setProfile` | 仅 `relay_spawn`：`true`=把项目档案切到 `profile` 并落盘（默认 false：单次生效，回执 `profileApplied:"single"`） |
| `release` | `true`=send 成功后立即释放发起方等待 |
| `noDeliver` | `true`=只做编排判定、不投递（干跑；不写等待图/窗口/仲裁） |
| `skipDedupe` | `true`=跳过去重（60 秒内强制重发同句）；同 tick 并行重发也生效，第二次拿 `duplicate` |
| `goal` | 仅 `kickoff`：一句话需求，写进开场白与初始状态文档 |
| `roles` | 仅 `kickoff`：只派这些；协调者不在列表自动补上 |
| `force` | 仅 `kickoff`/`relay_spawn`：已登记也重派；仅协调者/主会话（`force_denied`），换人前会先 `interrupt` 旧会话 |
| `drain` | 仅 `arbitrate`：`true` 才取出（默认 peek 只回摘要不清空；每次最多 `limit` 条，剩余保留） |
| `limit` | 仅 `arbitrate`：分页上限，默认 20，范围 1–100 |
| `sinceSeq` | 仅 `ledger`：只**显示** `seq > sinceSeq` 的增量行（插件仍写全量台账）；不传=全量 |
| `verbose` | 仅 `status`：`true` 出全量面板（默认"结论+告警+摘要+nextActions"） |

## 三、`relay_spawn` —— 派角色（subagent 树里的会话）

### 3.1 参数

| 参数 | 说明 |
|---|---|
| `role` | 必填，匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`，且必须在档案角色集里（否则 `role_not_in_profile`） |
| `prompt` | 初始指令（随开场指令一起下发） |
| `provider` | subagent provider；默认挑含 `spawn` 的；读不到时回执给探测现场 |
| `readonly` | 只读工具集；默认取档案/绑定。**只有主会话**可用它覆盖（角色子会话传了会被忽略，回执 `readonlyOverride`） |
| `force` | 已登记强制重派；**仅协调者/主会话**；换人前先 `interrupt` 旧会话（回执 `forceInterrupted`） |
| `root`/`profile` | 同 `relay`；显式 `profile=` 仅协调者/主会话（否则 `profile_denied`） |
| `persona` | 覆盖档案人格（随开场指令注入） |
| `model` | 覆盖模型 id，**透传到 `startActivation` 顶层 `agentOptions`**（provider 支持时生效） |
| `reasoningEffort` | 覆盖 reasoning effort（`low`/`medium`/`high`/`max`）；不传取档案，再继承父会话。同样透传 `agentOptions` |
| `writeScopes` | 任务板写作用域（工作区相对路径前缀）；与**同项目未完成任务**重叠时默认**警告**（`writeScopeConflicts`），`enforce=true` 才硬拦；当生效档位 `writeIsolation=enforce` 时默认硬拦（显式 `enforce=false` 可降级） |
| `blockedBy` | 任务依赖 id；未完成时默认**警告**（`blockedByPending`），`enforce=true` 才硬拦（`status:'blocked'`）；建任务时原样写入任务板 |
| `enforce` | `blockedBy`/`writeScopes` 命中时是否硬拦（默认 `false`=只警告；`writeIsolation=enforce` 时默认 `true`） |
| `setProfile` | `profile=` 是否落盘改项目档案（默认单次；`true` 才固定） |

> 🚫 **只有协调者/主会话能调本工具**；普通角色（包括只读）一律拒绝（只读 `readonly_denied`，其他角色 `spawn_denied`+出路）。缺人先 `relay action=send to=<协调者>`。
> ⚠️ 档案不存在（如无 `profiles.json` 却写 `profile=platform6`）→**静默回落 standard**，回执带 `unknownProfile`+⚠️ 点名。`role` 不在当前档但别的档有 → 回执点名「含 @role 的档」并给 `relay action=profile` 出路。

### 3.2 回执

成功回执：`status:"spawned"`、`transport:"subagent"`、`agentId`、`subagentName`、`parentId`、`taskBoard{enabled,taskId,assigned,error}`、`personaMode`/`envNotesMode:"prompt"`、`readonlyBasis`、`nameFallback`（名字被占时的回退）、`forceInterrupted`、`agentOptionsApplied`/`agentOptionsUnsupported`；`preflight{blockedByPending,writeScopeConflicts,blockedByUnavailable,writeScopeUnavailable}`、`reboundFrom`（旧绑定失联自动重绑）、`cycleRebound/cycleReboundFrom/cycleReboundAgent`（需求新轮自动重绑）按需出现；只读角色另有 `readonlyRestriction`/`readonlyDenied`/`readonlySpawnDenied`/`derivedGuard`/`readonlyInstall`（=`immediate`/`deferred`）。F-02：主会话派未确认生产角色→`bypassed: true`+`bypassNote`；其他角色无此出路（`deferred`/`spawn_denied`）。

非成功态：`role_not_in_profile`、`readonly_denied`、`spawn_denied`、`profile_denied`、`force_denied`、`deferred`（需求门，**不是失败**）、`blocked`/`write_scope_conflict`（依赖/写作用域，`enforce=true` 才出现）、`exists`（已登记且 agent 仍存活；要重派传 `force=true`）、`unavailable`（缺 `startActivation`/provider）、`error`（派出失败，带 `tried` 名字尝试记录）。**任务板建任务/分配失败只记 `taskBoard.error`，不影响派角色**；Team 未启用时 `taskBoard.enabled:false` 并给原因（插件不替你开启）。

## 四、`workflow_state` —— 状态文档（5 个 action）

### 4.1 action 全表

| action | 作用 |
|---|---|
| `status` | **项目面**（不再是"开工第一步"）：是否激活、profile、阶段 marker、进度、未完成待办、台账行数、需求轮次；带 `persistCheck` 对账、`gateWarn` 告警、`health{store,profiles,team,skills}` 健康段与「角色技能」提示 |
| `load` | 跨会话续跑：读回进度/产出/待办/契约台账/遗留风险。**默认只回小节**；`full=true` 才回全文摘要 `summary`（`summaryElided`/`summaryTotal` 同出） |
| `save` | 渲染新全文（增量合并）并**插件直写**（`status: written`/`written:true`）；失败才回正文 `documentText` + `writeError` 交会话 `write`；回执带 `documentSha256`/`bytes`；`phase=pm\|arch\|be\|fe\|qa\|done` 写机器可读阶段。失败回落正文 > **8000 字符**时默认只回摘要 + 写盘指令，`full=true` 才回全文 |
| `approve` | **独立审批入口（D-7）**：登记「用户已确认需求最终稿」。默认要求 `ask_user_question` 证据；无证据回 `evidence_required`，确需自证传 `selfCertified=true`（红字）；`track` 档无证据放行但标红；只有主会话能调 |
| `use` | 多流程并行：切到 `流程状态-<需求名>.md`，并**直写** `.active`（active+stateName，不带 BEGIN/END；失败才回文本） |

> **旧名已删除（0.2.0）**：`workflow_state_status` / `_load` / `_save` / `_use` / `_approve` 不再注册。旧代码/旧文档里的调用要改成 `workflow_state(action=status|load|save|use|approve)`；调用旧名会直接得到未知工具。

**M1 落盘对账**：`save` 带 `documentSha256`（对**正文，不含 BEGIN/END** 的 SHA256）与 `bytes`（UTF-8 字节数），指纹记进项目槽；`status` 带 `persistCheck:{match,expected,actual,relPath,at,reason?}`（一致 `match:true`；漂移/缺失 `match:false`+`reason`+「⚠️ 落盘不一致」；无记录 `match:null`）。`status` 只读，对账不写盘。插件直写成功时回执**不再回全文**（省掉双付费）；`.active` 的写入不带状态文档标记。

**D1 `.active` 告警**：无法识别非空行（如 `offf`）与 `approval=` 未知值：`relay action=status` 带 `gateWarnings`、`workflow_state action=status` 带 `gateWarn`（「⚠️ .active 告警」）；行为不变（拼错行仍按"文件存在"算激活）。

**health（WP-19）**：`status` 回执给 `health:{store:{ok,blocked,error,bytes,warn},profiles:{ok,error,invalid},team:{ok,enabled,error,listFailures},skills:{ok,registered,error}}`，健康时一行 `健康检查:✓ store/profiles/team/skills 均正常`；任一失败点名原因，不再"0 条/正常"。

**技能提示（WP-18）**：「角色技能」行给可见份数；24 份中 **11 份栈专属技能**无法按项目栈过滤（宿主只给 cwd），`status` 提示"按需加载即可（与本项目无关的忽略）"。

**状态文件落点**：① 显式 `stateName=<需求名>`→`流程状态-<需求名>.md`；② 否则读 `.active` 的 `stateName=`（`workflow_state action=use` 会把 `stateName=` 直写进 `.active`，保留其它行）；③ 都没有→主 `流程状态.md`。

`save` 增量合并项：`role`/`nextStep`/`projectName`/`outputs`/`apiSpecs`/`todos`/`risks`/`contractRevision{content,affected,confirmedBy}`/**`requirementApproval{by,note}`**/`currentText`/`stateName`。其中 `todos` 是**整段覆盖**：传 `[]` 清空，不传则保留旧文档/默认模板里的待办（回执会提示）。

### 4.2 `requirementApproval` —— 登记"用户已确认需求最终稿"

```
workflow_state action=approve note="用户看了需求清单,说可以"       # 推荐入口
workflow_state action=save requirementApproval={by:"user", note:"…"}  # 兼容旧入口
```

- **只有主会话能调**；角色子会话→`rejected/delegated_caller`。登记前读需求文档（默认 `docs/workflow/项目经理.md`，档案 `requirementFile` 可覆盖）：读不到就拒（`doc_missing`），存在但读不出单列 `doc_unreadable`，空文件拒 `doc_empty`。
- 结果=该文档**原始字节**归一后的 SHA256 指纹+时间+登记人+证据；状态文档「需求确认」整段随状态文档由插件直写（失败才回全文），台账记一笔。**文档改一版自动作废**（指纹漂移，GBK 文档改内容也会变）。`action=approve` 默认要求登记前 30 分钟内本会话调用过 `ask_user_question`；没有证据回 `evidence_required`，确需自证传 `selfCertified=true`（红字）。
- `archive`/`deactivate` 会清 `enteredRoles`（`unbindAll`）：重开项目时生产角色**重新受需求确认门约束**，不会以"已入场过"绕门。
- `contractRevision.confirmedBy` 反查：被点名角色若不在绑定表/台账/等待图→照写台账但标 `⚠️ 未验证:@qa(…)`，回执给 `unverified`+补救；带 `计划`/`待确认`/`待复核`/`未确认`/`待定` 之一即不反查（只标注不拒绝）。

## 五、`api_contract` —— API 契约

### 5.1 action 全表

| action | 作用 |
|---|---|
| `guide`（默认） | 选范式（REST/GraphQL/gRPC/WS）、响应信封、版本化三选一、错误码表；默认 **`brief=true`** 只回目录/关键段，`brief=false` 回全文 |
| `template` | 取模板并**插件直写**到 `docs/api/<默认文件名>`（`written`；只读调用者不代写、失败才回 `documentText`+`writeError`）：`kind=openapi(OpenAPI 3.1)\|graphql\|proto\|ratelimit\|security` |
| `lint` | 递归扫描契约文件校验（见「契约 lint 判定」），结果连同**契约指纹**与**覆盖面**记进插件状态 |
| `checklist` | 契约侧+落地侧两份核对表（④ 质检逐条核）；默认 **`brief=true`**，逐条核对传 `brief=false` |
| `status` | 项目有哪些 spec、上次 lint 结论、**指纹是否漂移**、技能是否可见 |

### 5.2 参数与扫描口径

参数：`action`/`kind`/`paths`（**追加**到默认候选之外；绝对路径与越界 `../` 一律拒；**只接受项目根内相对路径**；>512 KB 文件即便精确指到也跳过）/`root`/`profile`/`brief`（guide/checklist：默认 `true`，只回目录/关键段；`false`=全文）/`full`（lint 内联全部 findings）。

**lint 扫哪里**：根下 `api/`、`openapi/`、`docs/`、`docs/api/`、`docs/apis/`、`proto/`、`graphql/`、`schema/`、`spec/`、`specs/`、`contracts/` 与根目录（深度 ≤2，跳过 `node_modules`/`.git`/`dist`/`build` 等；最多 **80 个文件**、单文件 ≤**512 KB**，超限跳过并留痕），认 `*.yaml|*.yml|*.json(仅契约)|*.graphql|*.gql|*.graphqls|*.proto`。**ERROR>0→FAIL；WARN>5→通过但有告警**。

**depth 跳过出口**：超深子树先**有界探测**（每棵 ≤**4000** 条目、深度 ≤**6 层**、只看头部 **8 KB**）：无"像契约"文件→不计跳过；探到有→记 depth 跳过并降级；预算用尽→按"可能有"保守记跳过。出口：① `depth` 类可用 `paths` 精确指到文件；② `oversize` 类只能拆到 512 KB 以下，或在「API 契约」小节**显式登记未校验+原因**。

**典型链路（② 架构师）**：`skill name=api-architect` → `api_contract action=guide` 选范式 → `action=template kind=openapi`（插件直写到 `docs/api/openapi.yaml`；失败才由主会话 `write`；模板原文会被 lint 判 ERROR，须按项目改写）→ `action=lint` 必须 ERROR 0 → `workflow_state action=save role=arch apiSpecs=[...]`。

## 六、随包技能（24 份）

`skill name=<技能名>` 加载；正文里 `references/`/`templates/`/`scripts/` 相对 **"Base directory for this skill"**。

| 角色 | 联动技能（按需加载） |
|---|---|
| **全员（引导）** | `project-archive`（产出项目根 `AGENTS.md`，DSH 自动注入）、`api-docs`（产出项目根 `接口文档.md`）——不归任何角色，全角色可见，开工先读其产物 |
| ① `pm` | `grill-me`（需求澄清 2-3 问，问完即走）、`ponytail`（YAGNI：先问"这需求要不要存在"，能一行不写五十行） |
| ② `arch` | `architecture-diagram`、`ponytail`（方案最小化）、`spike`（一次性原型验证"这方案到底行不行"）、`grill-me` |
| ③ `be` | `ponytail`、`systematic-debugging`、`test-driven-development`、`spike`；**按技术栈挑一路**——Java/Spring：`spring-boot-project-creator`/`spring-boot-crud-patterns`/`spring-boot-rest-api-standards`/`spring-boot-test-patterns`；Python/Django：`django-patterns`/`django-security`/`django-tdd`/`python-project-structure`/`python-error-handling`/`python-testing-patterns` |
| ③' `fe` | `frontend-design`、`impeccable`、`ui-ux-pro-max`（挑 1-2 个） |
| ④ `qa` | `requesting-code-review`、`testing-strategy`、`spring-boot-test-patterns`/`python-testing-patterns`（按技术栈）、`ui-ux-pro-max`（前端验收：含交互与可访问性准则） |
| **`api-architect`（独立）** | 接口契约设计规范；激活门内对全角色可见，不按档案角色集收窄，由 `enableApi` 控制（false 时工具与技能一起关） |

> **归属纪律**：① 实现型产出技能不给只读角色（`frontend-design`/`impeccable` 不给 `qa` 及 `review` 档 `arch`）；引导与 `architecture-diagram` 只读可加载但产物交调度者落盘。② 同族技能两侧同给——测试写法技能必须 `be+qa`（否则按技术栈写测试的 @be 拿不到）。

四条规矩：

1. **跟激活门**——未激活项目 24 份不出现；激活/切档/显式 `profile=` 派角色时插件**主动让技能目录缓存失效**（`skills.invalidate()`），不再出现"已激活但目录仍是旧空集"；`cfg.roleSkills:"always"` 让角色技能对所有项目现身，`"off"` 整批不注册（`cfg.bootstrapSkills` 另一档、只管两份引导，默认 `"active"`，与 `roleSkills` 互不影响）。
2. **按当前档案角色集收窄**——`lean3` 无 @arch 就不进 `architecture-diagram`；切档案当场生效；前端三件套含 `qa` 归属，故 `lean3` 里 `ui-ux-pro-max` 仍在；**例外：两份引导只看激活门**。
3. **改名/改正文约 2 秒内生效**（正文读文件；`description`/`name` 按 mtime 指纹刷缓存）。
4. **"谁能看见"按 `cwd` 现算**——该 cwd 激活就用它，否则反查该 cwd 有无活跃项目的角色子会话；来路在「角色技能」行写明，反查不到报「隐藏（本 root 未激活…）」。行里份数==目录真有的份数（active standard 报 `24/24`，api 独立一行）。**份数速查**：`standard` **24**/`lean3` **21**/`review` **12**，未激活 0。24 份技能**不带**版本号；status 首屏 `插件:dsh-dev-workflow v0.3.0(本进程已加载)` 里的版本来自 `lib/constants.js` 的 `VERSION`（与 `package.json` 一致），不是技能版本。

**已知限制（宿主契约，不是配置项）**：`SkillProvider.list` 只接收 `cwd`，插件只能按**当前档案角色集**做并集，做不到"@be 只看 be 的技能"；`standard` 里每个角色都会看到 24 份。另外 24 份里有 **11 份栈专属技能**无法按项目栈过滤；`workflow_state action=status` / `relay action=status` 会提示"按需加载即可（与本项目无关的忽略）"。请按需加载 1–2 个，不要一次全挂。

**产物纪律**（写进 `ENV_NOTES`，全角色生效）：开工先读 `AGENTS.md`+`接口文档.md`；改事实类信息（接口/模块/依赖/命令/端口）**当轮** `--update` 增量重扫两份并写明同步情况；只读角色交回调度者代落盘；冲突以 `docs/api/*.yaml` 为准。

## 七、档案与自定义

### 7.1 内置三档案

| id | 标签 | 角色集 | 协调者 | 熔断 |
|---|---|---|---|---|
| `standard` | 标准五角色 | pm/arch/be/fe/qa | pm | 8 次/10 分钟 |
| `lean3` | 精简三角色 | pm/be/qa | pm | 8 次/10 分钟 |
| `review` | 评审双角色（只读） | arch/qa（都只读） | arch | **12 次/10 分钟** |

> **`platform6`**（pm/arch/be/fe/**dba**/qa）**不是内置档**，是自定义档示例，来源 `${DSH_HOME:-~/.dsh}/dsh-dev-workflow/profiles.json`，样例 [`examples/profiles.platform6.json`](../../examples/profiles.platform6.json)。后果：① 别的机器指定它**静默回落 standard**（回执点名 `unknownProfile`）；② `dba` 无内置标签、无随包技能归属；③ 每个角色都要写全 `persona`。

### 7.2 自定义档案

写 `~/.dsh/dsh-dev-workflow/profiles.json`（**每次调用重读，免重启**）；字段全可选，缺的从内置 `standard` 继承，`roles` 只写 `{"id":"pm"}` 自动带内置人格。合并语义：**同名整档替换**（0.5.0 起不再有预设内联 `profiles`；配置只认这个文件）；自定义 id 与内置同名时以内置档为继承基线；新建档默认继承 `standard` 只读位（`qa` 只读），要可写显式 `"readonly": false`。

> ⚠️ **路径在会话工作区之外**：`~/.dsh/dsh-dev-workflow/profiles.json`（同目录的 `state.json` 也一样）由宿主按用户级配置管理，会话沙箱**拒写**，插件也不代写。要让 agent 改它会被拒绝；正确做法是由**用户在自己的终端**里编辑（或对具体写入显式批准）。写坏 JSON 不会让流程崩：插件保留上次成功加载的档案表，并在 `status`/`relay action=status` 里点名 `profiles.json 解析失败`，修好后自动生效。

```json
{ "mini": { "label": "迷你双角色", "coordinator": "pm",
  "roles": [ { "id": "pm", "label": "① 项目经理" },
             { "id": "qa", "readonly": true, "persona": "你是本项目独立质检:只出问题清单与补丁,不改代码。" } ],
  "relay": { "limit": 3, "windowMs": 600000, "waitTimeoutMs": 300000, "autoDeliver": true },
  "state": { "file": "docs/workflow/流程状态.md", "ledger": "docs/workflow/协作台账.md" } } }
```

| 角色字段 | 作用 |
|---|---|
| `persona` | 真正生效人格，唯一事实来源；随开场指令注入（`startActivation` 没有 persona 字段） |
| `preset` | 只给人工入口预设留的标签；子会话拿不到，没装也不影响 |
| `readonly` | `true`→工具集按只读处理：逐名 `restrict({deny})` 收走写/派生工具 + agent 级闸门 + 执行期校验；默认档 `standard`/`lean3` 只读 @qa、`review` 双只读；`false` 显式可写 |
| `awaitRequirement` | `false`→不受需求门约束；`true`→强制受约束。不写按内置：协调者/只读/`@arch` 豁免，其余（含自定义如 `dba`）受约束 |
| `model`/`provider` | 透传 `startActivation` 顶层 `agentOptions.model`/provider（留空继承父会话）；**provider 支持就生效**，不支持回 `agentOptionsUnsupported` |

**`relay` 块**（档案里）：`limit`（熔断次数）/`windowMs`（窗口毫秒）/`waitTimeoutMs`（等待超时，缺省 15 分钟）/`autoDeliver`（是否自动投递）/`replyClosesWait: false`（关"回复自动闭合等待"）。**顶层 `kickoffRoles`**：`'coordinator'`（默认）/`'all'`/角色数组，决定 `kickoff` 未传 `roles` 时派谁。**顶层 `writeIsolation`**：`warn`（默认）/`enforce`；`writeLeaseTtlMs`（默认 900000 = 15 分钟）。`.active` 可用 `writeIsolation=` 按项目覆盖档案。

### 7.3 组合级配置

写在**预设那一行**的 `config` 下（包根 `cordis.patch.yml` 的 `preset-dsh-dev-workflow`→`config.plugins` 中 `id: dsh-dev-workflow` 的 `config`；⚠️ 不是顶层行，也不是 profile 的 `cordis.patch.yml`）：`enableRelay`/`enableApi`/`roleSkills`/**`bootstrapSkills`**/`requirementApproval`/`stateStore`/`defaultProfile`/`autoActivatePresets`。**0.5.0 起移除 `apiSkill`（并入 `enableApi`）与内联 `profiles`（只用 profiles.json）**。取值见「逃生阀总表」（[troubleshooting.md](./troubleshooting.md)）；改完只改包根，再重跑 `install.mjs`（或改用 bundle）。

## 八、约束与阈值

### 8.1 激活门：四种来源与优先级

| 来源 | 何时生效 | 备注 |
|---|---|---|
| `.active` 文件 | 存在且内容不是 `off` | 显式、可提交、可带 `stateName=`/`profile=` |
| **插件记忆** | 首次 `relay_spawn` 成功、`kickoff`、或 `workflow_state action=save` | 落 `activeProjects`，不需用户做事 |
| 项目已有 `流程状态.md` | 前两者不满足时兜底 | 跨机器/跨克隆自愈 |
| **会话预设** | 运行时 preset 命中 `autoActivatePresets`（缺省 `['dsh-dev-workflow']`） | 进预设记一笔；`deactivate` 后不被顶回去（抑制落盘跨重启），解除=显式开工；status 打 `🔒 本项目被用户显式关闭过…` |

**优先级：`off` > 文件 > 记忆 > 状态文档 > 未激活。** `.active` 写 `off`（或 `inactive`/`false`/`0`）一票否决，唯一压得住预设。两开关分工：

| | `.active` 写 `off` | `relay action=deactivate` |
|---|---|---|
| 本质 | 一个**来源**：最高优先档 | 一个**动作**：只改插件记忆 |
| 撤销范围 | 一切（文件门/记忆/预设自动激活/状态文档） | 只撤销"插件记忆"；文件与状态文档来源照旧 |
| 持久性 | 持久（文件在就一直在） | 一次性，但"别再自动开"抑制**持久**（落盘跨重启，显式开工才解除） |
| 顺带做 | 无 | 解绑全部角色+清空等待图+清 `enteredRoles` |

### 8.2 需求确认门

- 配置 `requirementApproval: "enforce"（缺省）|"track"|"off"`；认不出的值按 `enforce` 并在状态面点名。
- **指纹漂移即作废**：需求文档改一版，上一句"用户已确认"自动失效，门重关。指纹按**原始字节**归一（GBK 文档改内容也会漂移；读不出单列 `doc_unreadable`，不当作已确认）。
- **每轮需求(D-27)**：`kickoff goal=` 指纹(trim+折叠空白)变化 → 新一轮(id+1)，清空本轮批准；同 goal 重试/补派不新开，空 goal 不新开。`slot.requirementCycle` 记 id/goal/批准；`slot.requirement.cycleId`、`roleAgents[role].cycleId` 绑定轮次。旧数据缺省按第 1 轮兼容。
- **钥匙只在人手里**：只收主会话；角色子会话→`rejected/delegated_caller`。主会话亲手派/发未确认生产角色=放行+回执一行+台账一笔「未确认即派活」。
- **不拦的情形**：① 门没锁（当前轮已登记且文档未漂移 / `.active` 放 `skip` / `track`|`off`）；② 角色不受约束（协调者/只读/`@arch`）；③ 主会话显式 `bypass=true`（放行但留痕）。**不再有"已入场过/已绑定免检"**；当前轮未批准时,生产角色的 spawn 与 send 都拦。

**四条出路**（拦下时逐条写进 `nextActions`）：

```
① 主会话:ask_user_question 问过用户后 → workflow_state action=approve note="…"(无证据要显式 selfCertified=true,红字)
② 用户(不经模型):docs/workflow/.active 写一行 approval=skip(可接受 skip|off|none|bypass)
③ 配置:预设里 dsh-dev-workflow 那行加 requirementApproval: "track"(只记账)/"off"(都不做)
④ 逐角色:档案里给该角色写 awaitRequirement: false
```

**登记记录**：登记记录写在状态文档「需求确认」小节（含 64 位 sha256 字节指纹）并带 `cycleId`；插件槽丢失时回退读它（仅第 1 轮自愈；第 2 轮起不接受旧 marker），指纹不符照样判 `**已漂移**`；**撤销批准=删该标记**；标记与 `approval=skip` 同属协作性记录，不是安全边界（只读不是沙箱，见 8.4）。`archive`/`deactivate` 会清 `enteredRoles`：重开项目时生产角色重新受门约束。

**批准后旧角色**：新轮批准后再次 `relay_spawn`，绑定 `cycleId !== 当前轮` → 自动 interrupt 旧会话并按新轮重派（`cycleRebound/cycleReboundFrom`）；直接 `relay send` 旧绑定会回 `requirement_stale`，提示先重绑。

**登记之后**：补派 `relay_spawn role=be`/`role=fe`（或再 kickoff）；pm 互呼 arch 确认→arch 出 `架构师.md`（契约变登记 `contractRevision`）→be/fe 实现并写自测证据→qa 只读复检、不合格回 be→`relay action=ledger`（插件直写台账；失败才回全文）。

### 8.3 等待关系、去重与熔断

| 等待释放路径 | 规则 |
|---|---|
| 回复闭合（F-03） | B 回覆正在等它的 A（**即使 B 自己也在等别人**）→**投递成功后**才释放 A 等待、不判死锁，也不新建 B 的等待边；**投递失败/熔断则原等待边（含 since）原样保留**，回执带 `replyWaitPreserved`+`nextActions`（不会"台账说失败、等待图以为已回复"） |
| 超时释放 | 超 **15 分钟**（档案 `waitTimeoutMs` 可调）→自动释放并记台账 `⏱ 超时释放` |
| 显式释放 | `relay action=release from=<角色>` |

- 真死锁（互等）仍会抓并熔断升级仲裁；关"回复闭合"用档案 `"replyClosesWait": false`。
- **去重**：同 `profile+项目+from+to+内容` 在 **60 秒**内只投一次，重复回 `relay duplicate`（`skipDedupe`/`noDeliver` 可绕）。**熔断（节流，不是惩罚）**：每对 `from→to` 每项目 **10 分钟内默认 8 次**（`review` 档 **12 次**，档案 `relay.limit` 可配），超限不投递，事件进仲裁队列；协调者 `arbitrate drain=true` 取回后继续。
- **忙等（busy）**：同一角色已在等某人时再发不丢正文（正文照投、等待图不改写）；`status` 只给 **`busyMerged` 计数**，收口用 `release from=<角色>` 或超时释放；熔断/忙等通知"不自投"。**统计两套口径**：`活动统计:进程累计（全部项目）`=进程内所有会话调用，`最后错误` 全局；`本项目统计（profile@根）` 按项目分桶。
- **投递通道（0.2.2 只有一条）**：`subagents.sendMessage` 同一棵 subagent 树内直投（发件人=角色本人，`via=subagent-direct`）；直投失败（目标不在树里/`UNAUTHORIZED`）只回落一次**调度者代投**（`via=scheduler-proxy`，回执 `fallbackFromDirect`/`directError`）。没有 Team mailbox、没有 `fallbackFromTeam`/`teamSendCapability`；`send_message` 不再是"邻接转投"关系，能发谁由宿主树的成员关系决定。
- **去重桶与熔断桶**：桶键=`profile@项目根#project`（`project` 参数是真标签，不是纯注释）；同一 profile+root 下不同 `project=` 各自计数。

### 8.4 只读边界（如实告知）

0.2.2 **没有** per-child 的 allow/`toolFilter` 白名单可下发（旧版按 allow 白名单收窄的说法作废）。0.0.6 起只读边界是 **allow-list** 三层，每层都在派出回执里自证：

1. **逐名 `restrict({deny})`**（`readonlyRestriction`/`readonlyDenied`）：对子会话工具面里的已知写/派生工具逐名收走（写授权、派生路径、改插件私有状态、`terminal_*`/`univer_*`、`relay_spawn` 等）；名字不存在只跳过该名。
2. **agent 级闸门 `tools.guard()`**（`derivedGuard`）是 **allow-list**：不在 `READONLY_ALLOW`、也不在用户显式例外 `readonlyUnsafeAllow` 里的工具名**一律拒绝**（宿主未来新增的 `schedule_*`/`team_task_*` 等自动被拒）；`resolvedGuard:false` 时回执会点名原因。
3. **执行期硬校验**：`relay_spawn` 按调用者反查，只读一律 `readonly_denied`；`relay` 的破坏性 action 在执行期拒绝，只放行 `send`/`status`/`release`/`ledger`/`providers`/`presets`；加固两层都失败时该会话的写/派生工具由 `tools/execute` 前置闸门拒绝（`READONLY_NOT_READY`）。`review` 档协调者的 `arbitrate` 有终审特判。

- **安装时序**：`startActivation` 返回时子 agent 可能还没上线 → `readonlyInstall:"deferred"`；两层都失败 → `readonlyInstall:"failed"`、**不记账**，由 `agent/created` 与每次工具执行前持续重试（`readonlyRetry` 累计 attempts/lastError）。
- **例外逃生口**：`readonlyUnsafeAllow`（插件配置或 `profiles.json` 顶层）默认空；启用时启动 `logger.warn`、回执 `readonlyUnsafeAllow` + ⚠️ 行，明确"用户显式承担风险"。
- **身份表独立于绑定**：清空/解绑角色绑定不清身份表（`identity`），旧角色会话仍在跑时反查不会 fail-open；重新绑定是显式动作。
- ⚠️ 只读**不是沙箱**：语义是"**这个角色不直接持有写工具**"；`review` 档或 `readonly=true` 都不构成隔离边界。
- **QA 是静态审查（D-2）**：@qa **不能执行测试/命令**；测试证据必须由 @be 提供（命令 + 采集时刻 + 原始输出/通过率），@qa 只核格式、覆盖面与可复算性，缺证据的"通过"按 🔴 处理 —— 不再宣称"独立跑测试/独立复算"。

### 8.5 落盘铁律

**插件会直接写工作区**（0.0.5）。适用：状态文档（`workflow_state action=save`）、台账（`relay action=ledger`）、契约模板（`api_contract action=template`）、`.active`（`workflow_state action=use`，以及 `save` 切 `stateName` 时）、kickoff 初始状态文档。写入按调用者 Session 解析 `sandboxPolicy`、走 `fs/write-intent` 瀑布，并由 `containedPath` 限定在**项目根之内**；失败**一律回落**「插件回全文 → 会话 `write`」，不把失败当成功。

- 回执口径：成功 `written:true`（状态文档另回 `status:"written"`），成功时**不再回整份全文**（省掉双付费）；失败 `written:false` + `writeError` + `documentText`/`writeTo`，由会话落盘；回落正文 > **8000 字符**时默认只给摘要，`full=true` 才回全文。只读角色调用**不代写**（`READONLY_CALLER`），交有写权限的一方。
- `.active` 写入**不带** BEGIN/END 标记（它是激活文件，不是状态文档）；`activeSuggestion` 会保留原有 `approval=skip`/`profile=`/未知键，只替换 `stateName=` 行。
- 台账这一跳不再只能靠人：status 在"台账已有 N 行、但文件不存在"时仍打 `⚠️ …**还不存在**…`（提示 `relay action=ledger` 会尝试直写）；看到就先跑 `relay action=ledger`，只有 `writeError` 才需要会话 `write`。
- **增量台账例外**：传 `sinceSeq` 时只回增量行；若插件落盘失败，**不会**回全文（`writeError` 会说明），因为增量结果不能用来覆盖落盘——要重写全文请不传 `sinceSeq` 再跑一次。
- `noDeliver`/档案 `autoDeliver:false` 只做编排判定：回执 `status=dry_run`+`投递:— 仅判定（未投递）`，不写「已转发」台账、不占去重额度。

### 8.6 体积与截断："角色到底会看到多少字"的全部口径

以下上限都是硬口径，不是建议值：

| 对象 | 上限 / 口径 |
|---|---|
| 台账**入库**单行摘要 | **120 字**（超出正文转 `ledger/*.jsonl` 边车，行内标 `summaryTruncated`） |
| 台账**全文边车** | 单文件 **2 MB**→自动转一代 `.1`（只留两代） |
| 台账投影行数 | 每槽最近 **200 行**（超出滚动） |
| 仲裁队列 | 每条正文 **8192 字节（8 KB）**（按字节截，不切断多字节字符）；队列 **100 条**；溢出淘汰最早+台账「⚠️ 仲裁溢出-已淘汰」，status 报累计淘汰数 |
| 仲裁取出时正文展示 | 每条最多 **4000 字**（超出标"全文共 N 字,此处截断"） |
| `workflow_state` 的 `load` 小节 | 每节 **1200 字**，超出截断并标"共 N 字" |
| `workflow_state` 的 `load` 待办 | 只列**未完成**的**前 20** 条，每条 **300 字** |
| `workflow_state` 的 `load` 全文摘要 | **默认不返回**；仅 `full=true` 且文档 > **2048** 字时给**前后各 1024 字**（中间省略，回执 `summaryElided`/`summaryTotal`） |
| `save` / `ledger` 回落正文 | 插件直写失败且正文 > **8000 字符**：默认只回摘要 + 写盘指令；`ledger` 另附**最近 5 行**摘要预览；`full=true` 才回全文 |
| api lint 明细 | 跳过**明细**只留 **20 条**（计数不封顶）；findings 内联 **40 条** |
| 契约扫描预算 | ≤ **80** 文件、单文件 ≤ **512 KB**、深度 ≤ **2**；有界探测 ≤ **4000** 条目/深度 ≤ **6 层**/头部 **8 KB** |
| 插件私有 `state.json` | 超 **1 MB** 在 status 报警；**每 25 次工具调用整份重写一次** |
| 槽回收 | 空槽 **7 天**、死槽（目录已删）**30 天** |
| 随包技能正文 | 24 份 `SKILL.md` 合计约 **260 KiB**（全量含附件约 **512 KiB**；SI 口径 266 KB/525 KB）⇒"联动技能按需加载"=挑 1–2 个，不要一次全挂 |

**Token 实测基线（`node scripts/measure-tokens.mjs`，三项阈值均 PASS）**：

| 指标 | 实测 | 阈值 |
|---|---|---|
| 工具定义（4 个工具面 active） | **8170 B**（≈2.4k token） | ≤ 8.5 KB（8704 B；0.4 autoFlow） |
| 技能目录（24 份 description） | **5394 B** | ≤ 5.6 KB（5734 B） |
| 每子会话固定脚手架（最重角色 `be`） | **3183 token** | ≤ 3.8k token |
| 旧名 wrapper（5 个） | **0 B**（0.2.0 已删除） | 不计 |
| 回执样本 `status` / `load` | 784 B / 653 B | — |
| 台账满 200 行 / 回落摘要 | 26,959 B / 1208 B | 回落默认不贴全文 |
| 注册工具面（删除旧名后） | 9 → **4** 个 | 旧名已删 |

> 注：以上为 0.3.0 实测；`node scripts/measure-tokens.mjs` 的阈值与逐工具明细是可执行基线，引用数字时连同版本/时点一起写。

**仍会重复付费的路径**（设如此）：`workflow_state action=save` **只在回落时**回新全文让会话再 `write`（同一文档两遍；正文 > **8000 字**时默认只回摘要，传 `full=true` 才贴全文）；`relay action=ledger` 满 200 行实测 **26,959 B / 18,475 字**（约 5.3k token），回落时默认只给摘要 + 最近 5 行，`full=true` 才回全文；`sinceSeq` 只省**显示**、落盘仍是全量；`relay action=arbitrate` 队列是正文全文唯一副本，默认 `peek` 每条只回 120 字摘要，`drain=true` 按 `limit` 取（默认 20，可 1–100，仅协调者/主会话）。

### 8.7 契约 lint 判定

- 回执 `verdict` 五值：`pass` / `pass_with_warnings` / `fail` / `no_specs` / `pass_with_skips`。`ERROR>0`→**FAIL**；`WARN>5`→通过但有告警。**空集不算通过**：一个契约都没扫到→`no_specs`。**覆盖面不足不算通过**：有候选被跳过（超 512 KB/超 2 层/读失败/**达到 80 文件上限**）→`pass_with_skips`，结论行/扫描行/状态面板/指纹旁一律带**覆盖面**；达到上限时 `capDropped`/`scanTruncated` 参与覆盖口径与 `degraded`，候选按路径排序截断以保证 `specDigest` 确定性。
- **计数口径**：跳过按"**处**"算（一处=一个文件或一棵未展开子树，同一片子树多次记到只算一处）。只有分母精确才给分数：跳过全是文件→`M/N(P%)`；有子树→不给分数，说"已扫到 M 个候选（另有 S 处未扫到,子树内容未知）"，数字加 ≥ 写成下界。只有"本来通过"的两种判定会降级；`fail`/`no_specs` 保持原判。
- **跳过明细只留前 20 条，计数不封顶**；明细被截断时留痕紧跟总述「**明细已截断**…」。⚠️ `payload.scanSkipped` 是明细（≤20 条），不是全量。
- **归属校验**：包内参考件原文照抄到 `docs/api/` 不再无条件 PASS——与参考件逐行重合 ≥85% 且重合行 ≥25 判 `vendor-template` ERROR。
- **契约指纹**：每条 lint 记录存每个 spec 的 SHA256 与整批指纹；`action=status` 用磁盘当前内容重算对账，不一致报 `specDrift: true` 并说明"上次结论已作废,请重跑 lint"。
- `api_contract` 的 `guide`/`lint`/`status`/`checklist` 全程**只读**（lint 只读文件）；`template` 由插件按 sandboxPolicy **直写**（目标已存在默认拒覆盖；`force=true` 先备份到 `docs/api/.backup/` 再覆盖；只读调用者不代写、失败才回全文）。0.0.4 起 `paths` 只接受项目根内相对路径，YAML spec 还会做真解析（重复键/缩进错误直接报）。

### 8.8 环境约束（角色会自动收到，不必自己再验一遍）

四条+「共享服务」纪律随**开场指令**注入（`startActivation` 没有 persona/env 字段；回执 `envNotesMode:"prompt"`，`envNotesInjected: true`）。**环境事实按平台选择**：`feature` 用 `process.platform` 选 win32/posix 两套；下表是 Windows 事实，只注入 Windows 角色，macOS/Linux 走 POSIX 版（不会收到 PowerShell 5.1/GBK 这些错误事实）。

| 约束 | 事实 | 后果 |
|---|---|---|
| **没有 PowerShell 7** | 只有 Windows PowerShell 5.1 | `pwsh -File …` 照抄必败→用 `powershell -File …` |
| **PS 5.1 的 `2>` 不可信** | 抓到 ErrorRecord 包装文本，不是程序 stderr | 字节级证据必须 `cmd /c "… > out.txt 2> err.txt"` |
| **控制台默认 GBK** | Python 打印 `↔` 之类直接 `UnicodeEncodeError` | 先 `$env:PYTHONIOENCODING="utf-8"` |
| **沙箱禁管道 stdio** | `spawnSync` 默认 `stdio:'pipe'`→`EPERM` | 默认多进程 `node --test` 必失败=**环境阻断**（登记"环境失败、通过率无法计算"，别写成代码失败）；单进程入口（`--experimental-test-isolation=none` / `scripts/run-tests.mjs`）可跑绿 |

**记账**：报通过率必须带三元组（命令+采集时刻+工作树哈希）。另注入**通道说明**：队友都在同一棵 subagent 树、`lead`=主会话、找队友推荐 `relay action=send`（或原生 `send_message`,target 写子会话模型侧名字）、任务板用 `team_task_list`/`team_task_update`；被派为只读角色时另注入"你**不直接写盘**，全文贴回调度者代落盘"的契约。

### 8.9 共享服务：只有**调度者**能托管长驻进程

与 8.8 同一注入口。**为什么**：角色会话名下的长驻进程是子进程，会话一失败就一起被杀——数据库/后端同时断连，联调整批失败；根因是**宿主选错**。

| 角色要知道的 | 调度者要做到的 |
|---|---|
| 共享服务=活过一次任务、被别人依赖的长驻进程（数据库/后端/前端 dev server/mock） | **开工前先托管，再派角色**——顺序反了就是拿角色寿命赌服务寿命 |
| **不要在自己会话里拉起共享服务**：名下的长驻进程会跟会话一起死 | 托管方式要能在角色会话死亡后存活：**守护循环/独立进程**，不许拿某角色会话当宿主 |
| 需要服务→把「哪个服务+端口+怎么用+什么时候要」发给调度者，由它拉起 | 角色报"服务没了"时，先看托管进程还在不在，再谈代码 |
| 引用服务可用性的证据必须带**采集时刻**（"服务是活的"有时效） | 服务恢复/重启都要留痕（时刻+pid），否则"它一直是好的"无法复核 |

参考实现=守护循环脚本（探测端口→掉了拉起→落日志，带自检开关）+服务表（机器相关：mysqld/jar 路径、端口）。**不属于本插件**（插件不 spawn 进程），需要时按四条纪律在项目侧实现。

## 九、错误码与回执字段速查

> 只列本手册出现过的状态码/字段；完整上下文见对应章节或 [troubleshooting.md](./troubleshooting.md)。

| 码 / 字段 | 含义 |
|---|---|
| `from_spoofed` | 显式 `from` 与调用者登记身份不符（只有主会话可代他人记账） |
| `self_send` | `from===to`，被拒绝；主会话不在等待图里留边 |
| `bypass_required` | 主会话派/发未确认生产角色；显式 `bypass=true` 才放行（红字留痕） |
| `requirement_pending` / `requirement_stale` | 角色被需求门拦；或目标绑定属旧需求轮，需先 `relay_spawn` 自动重绑 |
| `deferred` | 被需求确认门拦下（**不是失败**） |
| `evidence_required` | `approve` 缺 `ask_user_question` 证据；或显式 `selfCertified=true` 自证 |
| `rejected` / `delegated_caller` | 角色子会话调 `approve`；交主会话登记 |
| `doc_missing` / `doc_unreadable` / `doc_empty` | 需求文档不存在 / 存在但读不出 / 空文件 |
| `rejected_off` / `rejected_force` | `.active` 为 `off`；或非协调者试图 `force` 解除 |
| `archived` | 项目已归档；`send`/派活被拒，`kickoff` 重开 |
| `profile_switch_needs_confirm` | 切档时有旧角色/等待/熔断桶；`confirm=true` 才清场 |
| `spawn_denied` / `kickoff_denied` / `force_denied` / `profile_denied` | 调用者不是协调者/主会话 |
| `role_not_in_profile` | 当前档案没有该角色 |
| `unknownProfile` | 指定档案不存在，静默回落 `standard` |
| `exists` | `relay_spawn` 已登记且 agent 存活；重派传 `force=true` |
| `unavailable` / `error` | 缺 `startActivation`/provider；派出失败带 `tried` |
| `blocked` / `write_scope_conflict` | `blockedBy`/`writeScopes` 命中且 `enforce=true`(或 `writeIsolation=enforce` 默认) |
| `WRITE_SCOPE_DENIED` | L1 写隔离拒绝:`outside_root` / `no_write_scope` / `write_scope_denied` / `write_lease_busy`(`writeIsolation=enforce` 时;`warn` 只告警) |
| `readonly_denied` / `READONLY_NOT_READY` / `READONLY_CALLER` | 只读角色试图写/派生；加固未就绪；只读调用者不代写 |
| `nameFallback` / `forceInterrupted` / `reboundFrom` | 子会话名回退 / 换人先 interrupt / 旧绑定失联自动重绑 |
| `agentOptionsUnsupported` | provider 不支持子会话 `agentOptions`，按继承档位派出 |
| `taskBoard.enabled=false` / `taskBoard.error` | Team 未启用 / 建任务或分配失败（不影响派角色） |
| `ack_unknown` / `ack_denied` / `already:true` | 未知 msgId / 越权 ack / 重复 ack 幂等 |
| `no_reply` / `duplicate` / `invalid_action` / `no_mark` / `limit` / `deadlock` | 无登记会话 / 60 秒去重 / action 拼错 / answer 无标记 / 熔断 / 真互等 |
| `busy` / `busyMerged` | 单等待位已被占用；只计数，正文照投 |
| `delivery_failed` / `dry_run` / `replyWaitPreserved` | 真实投递失败 / 干跑 / 回覆失败保留等待边 |
| `persistCheck.match=false` / `written:false` / `gateWarn` | 落盘对账漂移 / 直写失败 / `.active` 告警 |
| `specDrift` / `no_specs` / `pass_with_skips` / `vendor-template` / `missing_asset` | 契约指纹漂移 / 空集 / 覆盖面不足 / 照抄参考件 / 漏装 `skills/` |
| `profiles.json 解析失败` | 自定义档案 JSON 坏；插件保留上次成功表 |
| `versions.mismatch` / `versions.build.changed` / `unreadable` | 进程内版本≠磁盘 / 只改 `lib/` 未重启 / 状态文档读不出 |
| `staleBindings` | `status` 报的悬空绑定；重新 `relay_spawn` 自动重绑（`reboundFrom`） |

## 十、已知边界

- **环境事实按平台注入**：`ENV_NOTES` 分 win32/posix 两套，`feature` 按 `process.platform` 选；Windows 的 PowerShell 5.1/GBK 事实不会注入到 macOS/Linux 角色。
- **插件会直接写工作区**：状态文档/台账/契约模板/`.active`/kickoff 初始状态文档都由插件按 `sandboxPolicy.resolve({session})` + `fs.writeText` 落盘（仅限项目根之内）；失败才回落「插件回全文 → 会话 `write`」，回执带 `written:false`/`writeError`/`documentText`，只读角色调用不代写。
- **需求确认门**：生产角色的 **spawn/send** 按**当前需求轮次**检查需求文档**原始字节** SHA256；文档一改或 kickoff 换 goal 即新轮/旧批准作废；读不出单列 `doc_unreadable`；被拦不是失败。`archive`/`deactivate` 清 `enteredRoles`。
- **只读角色**是 allow-list 三层（`restrict` + agent 级 `guard` + 执行期校验），**不是沙箱**；加固失败不记账并持续重试。身份表独立于可清绑定。
- **单等待位**：一个角色同时只等一个人；已在等时互呼只送达不进等待图（`busyMerged`）。
- **回复投递失败不丢等待边（F-03）**：只有投递成功才闭合等待；失败回执带 `replyWaitPreserved` 与 `nextActions`。
- **落盘对账（M1）**：`save` 回执带正文指纹；`status` 的 `persistCheck` 一致 `true`、漂移 `false`、无记录 `null`（不冒充一致）；`status` 只读不写盘。
- **未确认即派活留痕（F-02）**：主会话放行但回执带 `bypassed`、台账记一笔；角色子会话没有这条路。
- **契约 lint**：`ERROR>0` 即 FAIL；`no_specs`/`pass_with_skips` 都不算通过；findings 内联 40 条，跳过明细只留 20 条。
- **技能门**：24 份技能 = 21 角色 + 2 引导 + `api-architect`；角色技能按「激活门 + 当前档案角色集」收窄（standard 24 / lean3 21 / review 12）；`api-architect` 与 `api_contract` 一起由 `enableApi` 控制（0.5.0 起无独立 `apiSkill`）。⚠️ 宿主 `SkillProvider.list` 只接收 cwd，插件只能按**档案**取角色集并集，**做不到按单个角色收窄**；24 份里 11 份栈专属技能无法按项目栈过滤——`status` 会提示。这是宿主契约限制，不是配置项。
- **`.active` 可选**：只有固定 `stateName=`/`profile=`、写 `off`、写 `approval=skip`、写 `writeIsolation=warn|enforce` 时才需要。
- **共享服务由调度者托管**：数据库/后端/dev server 等长驻进程只挂在主会话名下并自愈守护（角色会话结束会带走其进程），纪律见 8.9。
- **worktree 隔离未落地**：只做 spike 与设计；0.3.1 起已交付 **L0 派活前强拦 + L1 `write`/`edit` 运行期守卫 + 单写者租约**（`writeIsolation=enforce` 时生效；默认 `warn`）。`pwsh`/`bash` 仍可绕过，这是 L1 的已知边界，不是 bug；真文件系统隔离见 [`docs/worktree-spike.md`](../worktree-spike.md)。
- **按单角色收窄技能**：受宿主 `SkillProvider.list(cwd)` 契约限制，当前只能按档案并集；路线与决策见 [`docs/skill-scope-spike.md`](../skill-scope-spike.md)。
- **自动流程引擎**：当前只有阶段/任务/ack 等"零件"，没有自动调度；建议型/半自动/全自动的分界与风险见 [`docs/auto-engine-spike.md`](../auto-engine-spike.md)。

## 十一、附录：旧版差异（0.1.0-alpha → 0.0.5）

> 0.2.0 差异见 [使用说明.md](../../使用说明.md) 与 [CHANGELOG.md](../../CHANGELOG.md)；以下按原手册保留历史批次的技术口径。

### 11.1 0.1.0 与 0.1.0-alpha（产品化批次）

- **工具面合并（WP-16）**：`workflow_state(action=status|load|save|use|approve)` 是唯一入口；旧五个 `workflow_state_*` 薄包装**已在 0.2.0 删除**。工具叙事从"七/八个工具"改为 **4 个工具面**。
- **`relay action=help`**：一页 action 示例，不解析项目根/档案/激活门；`from`/`to`/`release from` 接受 `@role` 归一。
- **`workflow_state_load` 默认只回小节**：`full=true` 才回 `summary`（`summaryElided`/`summaryTotal` 同出）。
- **`save` / `ledger` 回落有 `full` 逃生阀**：插件直写失败且正文 > **8000 字符**时默认回摘要 + 写盘指令（台账另附最近 5 行预览）；要全文传 `full=true`。
- **`api_contract guide/checklist` 默认 `brief=true`**：只回目录/关键段；逐条核对传 `brief=false`。
- **`status` 增加 `health` 段**：store / profiles / team / skills，与 `relay action=status` 同源；技能目录给提示（24 份中 11 份栈专属技能无法按项目栈过滤）。
- **Token 实测基线**：`scripts/measure-tokens.mjs` —— 工具定义 active **6500 B**、技能目录 **5394 B**、最重子会话固定脚手架 **2848 token**，三项阈值 PASS（新版数字见 8.6）。
- **提前落地（原计划 0.1.1）**：`utils.js` 约 3005 → 220 行（4 个子模块 + 兼容 re-export）；安装器事务化 + LICENSE + `$DSH_PROFILE`；`preflight`/CI/`check-docs` 就位。

### 11.2 0.1.0-alpha 与 0.0.7（流程/需求门/阶段）

- **独立审批 `workflow_state_approve`**：默认要求 `ask_user_question` 证据；无证据 `evidence_required`；`selfCertified=true` 才自证登记（红字）；`track` 档无证据放行但标红；只有主会话能调。
- **机器可读阶段**：`workflow_state_save phase=...` 写文档头 marker；`status`/`load` 读回 `phase/phaseNext`；非法值不覆盖旧 marker，只回执点名。
- **D-1/D-6 正式生效**：kickoff 默认只协调者、主会话派未确认生产角色默认 `bypass_required`。

### 11.3 0.0.7 与 0.0.6（协作语义批次）

- **主会话身份**：省略 `from` 一律记 `(主会话)`；显式 `from=<角色>` 才代记账且不建被代角色的等待边（`delegatedByMain`）。
- **回复闭合**：回覆者自己也在等别人时仍闭合提问方等待（投递成功才闭合）；超时后的迟到回覆按 reply 处理（`replyExpired`）。
- **`profile=` 单次**：默认不改项目档案；`setProfile=true` 才落盘。
- **等待图/存储**：干跑零副作用；旧边补 `since`/`legacy`；status 只读扫环（`waitCycles/suspectedDeadlock`）；投递分类 `forward/notice/escalate`；rename 重试、锁残留清理、仲裁截断可审计。
- **根/stateName 归一**：`canonicalRoot` 统一 key；`state.json` 加载即迁移（备份 + 幂等）；`stateName` 回执显示实际路径并点名替换。
- **档案/技能/台账**：`profiles.json` 每次重读 + 解析失败保留上次表 + 数值校验；技能缓存主动失效；只读角色台账只回摘要。
- **D-1/D-6 提前落地**：`kickoff` 默认只派协调者；主会话派未确认生产角色默认 `bypass_required`，`bypass=true` 才放行。

### 11.4 0.0.6 与 0.0.5（止血批次）

- **状态文档读失败不覆盖**：`workflow_state_save` 读不出状态文档时回 `status:'unreadable'`，不生成默认模板、不写盘、不记摘要，并拒绝同一次调用的需求登记；`workflow_state_load` 读失败回 `unreadable`（不再冒充 `absent`）。落盘摘要只在**写盘成功**后记录。
- **`.active off` 不可静默解除**：`workflow_state_use` 在 off 时回 `rejected_off`；只有主会话/协调者显式 `force=true` 才解除（非协调者 `rejected_force`），回执红字"已解除用户停工"。
- **只读角色改 allow-list**：白名单外（含宿主新增的 `schedule_*`/`team_task_*`/`univer_*`/`terminal_*` 等）一律拒绝；加固失败不记账、回执 `readonlyInstall:'failed'`，并在 `agent/created`/每次工具执行前重试。逃生口 `readonlyUnsafeAllow`（插件配置或 `profiles.json` 顶层）默认空，启用有告警。
- **`api_contract template` 不覆盖已有 spec**：目标存在回 `status:'exists'`；`force=true` 先备份到 `docs/api/.backup/<name>.<ts>` 再覆盖，备份失败不覆盖。只读判定抛错按只读处理。
- **归档后不能派活**：归档项目 `relay_spawn` 回 `status:'archived'`（不派活/不绑定/不建任务），重开走 `kickoff`。
- **kickoff 全失败不改状态**：没有任何角色成功（失败或全被门拦）时回 `failed`/`deferred`，不清归档、不激活、不写初始状态文档、不落盘。
- **任务板按项目隔离**：任务描述开头带 `project=<项目根>`；`archive`/`deactivate` 只删本项目任务，别的项目跳过，旧任务无标签时保守不删并回执 `tasksKeptUntagged`/`tasksKeptOtherProject`。
- **需求 marker 不丢**：需求文档被挪走/读不出时保留 `req-approval` 机读标记，文案标"登记未变"。
- **检查器**：`--app <path>`/`--app=<path>` 都支持（缺值 exit 2）；`--require` 缺 asar/宿主源/预设 exit 2；补 `exports` 子路径检查；`yaml` 缺依赖给修复提示。

### 11.5 0.0.5 与旧版

- **status 只读**：不再在 status 里按 `activity:'inactive'`/超时释放等待，也不写台账；`inactive` 不是下线。超时仍由后台清扫按 15 分钟兜底，`relay action=cleanup` 可立即清理（仅协调者/主会话）。
- **收口**：`archive`/`deactivate` 会 interrupt 绑定子会话、删除任务板任务，回执 `stoppedSessions/tasksDeleted/stopErrors/taskErrors`。
- **派角色权限**：`relay_spawn`/`kickoff` 仅协调者/主会话；普通角色缺人先 `relay action=send to=<协调者>`；新增 `spawn_denied`/`kickoff_denied`。
- **token**：压缩 `relay`/`workflow_state_save` 描述与 QA 人设，语义不变。
- **宿主契约**：只对标 DSH 0.2.2-rc.5；旧 Team mailbox（`spawnTeammate/sendMessage/listMembers/tryMembership`）已被宿主删除，本包对应分支与旧 `transport:"legacy"` 一并移除。
- **角色 = 同一棵 subagent 树里的会话**：`relay_spawn` 改用 `subagents.startActivation` 的**扁平 spec**（`parent`/`prompt`/`cwd`/`agentOptions` 在顶层，不再套 `request`）；子会话 cwd 显式设为项目根。
- **投递**：`subagents.sendMessage(sender=发起角色本人, targetId)` 同树直投；失败只回落一次调度者代投。`fallbackFromTeam`/`teamError`/`teamSendCapability` 全部删除，改为 **`fallbackFromDirect`/`directError`**；`to=lead|main|(主会话)` 是主会话地址。
- **Agent Teams = 任务板**：派角色前建任务、成功后 reassign 给子会话（回执 `taskBoard`）；`status` 显示任务板计数/ready；Team 未启用就跳过，插件不替用户开启。
- **插件直接落盘**：`workflow_state_save`/`relay action=ledger`/`workflow_state_use`/`api_contract template`/`kickoff` 按 `sandboxPolicy.resolve({session})` + `fs.writeText` 写入项目根之内；失败才回全文交会话 `write`。回执带 `written`/`writeError`。
- **relay**：`arbitrate` 默认 `peek`，`drain=true` 支持 `limit`（默认 20，1–100），不再一次清空唯一副本；`ledger` 的 `sinceSeq` 只做**增量显示**，落盘始终是全量；`status` 增加 subagent 树/任务板/`enteredRoles`；`project` 是真实分桶标签。
- **relay_spawn**：新字段 `taskBoard`/`nameFallback`/`forceInterrupted`/`writeScopes`；`force`/`profile` 仅协调者/主会话（`force_denied`/`profile_denied`）；`model`/`reasoningEffort` 透传到顶层 `agentOptions`，**provider 支持就生效**（不再有"Team 下不生效"）。
- **只读三层**：不再下发 allow/`toolFilter`；改为逐名 `restrict({deny})` + agent 级 `guard` + 执行期校验，并补上 `subagent_fork`/`terminal_*`/`univer_*`；身份表独立于可清绑定。
- **需求门**：指纹按**原始字节**归一（GBK 文档改内容也漂移），`doc_unreadable` 单列；`archive`/`deactivate` 清 `enteredRoles`。
- **技能**：24 份；激活/切档/显式 `profile=` 派角色时主动失效技能目录缓存。
- **安装验证**：`check-host-contract` 查预设行、包存在与两类静态 API 形状（不跑真实会话）；升级宿主后必须真实冒烟（见 [getting-started.md](./getting-started.md) 的「与宿主标准预设的同步」）。
