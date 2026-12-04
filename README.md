# dsh-dev-workflow

> 把「多个 AI 角色协作做一个软件项目」从**靠模型自觉转述**变成**由插件保证送达**。

DSH（DeepSeek Harness）插件：**4 个模型工具面 + 24 份随包技能 + 3 份内置角色档案（可自定义扩展）**。现行入口是 `relay`、`relay_spawn`、`workflow_state`、`api_contract`（旧 `workflow_state_*` 别名已在 0.2.0 删除）。
每个角色都在**同一棵 subagent 树**里：主会话是树根（模型侧地址 `lead`），角色是 `subagents.startActivation` 派出的子会话（cwd=项目根，人格随开场指令注入）；互呼经 `subagents.sendMessage` **直投**（发件人=发起角色本人），直投失败才回落**调度者代投**。Agent Teams 在 0.2.2 是**任务板**：派角色时建任务并分配给子会话，角色用 `team_task_update` 收尾——不再有具名成员/mailbox。等待关系、熔断、仲裁、台账、开工记忆全部落盘，跨重启保留。

当前版本 **0.5.0**，只对标 **DSH 0.2.2-rc.5**（≤0.2.1 的宿主上预设判 broken、`startActivation` 契约也不同；升级 DSH 后先跑 `node scripts/check-host-contract.mjs` **再做真实冒烟**，见「谁装得上」）· 仍**不声明 `engines.dsh`** 门禁，npm 未发布 · 状态文档/台账/契约模板/`.active` 由**插件直接落盘**（`sandboxPolicy.resolve({session})` + `fs.writeText`，仅限项目根之内），失败才回全文交会话 `write`。运行时依赖只有 `yaml`（装进 profile 后由宿主解析层提供），其余为 `node:` 内置模块。

## 安装

⛔ npm 上没有可用版本（`0.0.1` 已撤回），从源码本地装。先在包目录装一次运行时依赖 `yaml`：

```powershell
cd dsh-dev-workflow ; npm install
```

**路线一（推荐）：bundle。** 包根 `cordis.patch.yml` 就是唯一组合行（声明预设 `dsh-dev-workflow`，并把 `lib/feature.js` 挂进该预设），bundle 装进来即生效，不需要 `install.mjs`：

```
plugin_manager install_bundle(target = 本包目录)
dsh plugin --profile web add .\dsh-dev-workflow        # 等价终端命令
```

**路线二（pnpm 装不动时兜底）：物化声明。** 旧 pnpm 建的 profile 会以 `ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF` 失败（在 profile 跑一次 `pnpm install` 可修）；此时用 `install.mjs`：复制包到 `<profile>/node_modules/dsh-dev-workflow/`，并把包根 `cordis.patch.yml` 正文逐字夹进 profile 用户补丁层（安装器**先落临时目录、再整体换入**，组合层写失败会回滚旧包；`LICENSE` 随包复制；默认 profile 读 `$DSH_PROFILE`，否则 `web`）：

```powershell
node install.mjs --dry-run          # 先看要写什么
node install.mjs                    # 默认 profile：$DSH_PROFILE，否则 web
node install.mjs --profile web      # 写进 $DSH_HOME/profiles/web
node install.mjs --profile desktop  # 桌面版；裸名 = $DSH_HOME/profiles/desktop
node install.mjs --uninstall        # 只撤受管段（包文件/旧目录留档不动）
```

组合层由 **HMR 生效**（监听 profile manifest 与用户 `cordis.patch.yml`；插件 `lib/` 源码不在默认监听范围，改它要重启）。验证要**三步**：① `node scripts/check-host-contract.mjs` 退出码 0（比对预设行列表、包是否存在，并静态检查 `subagent`/`agentTeams` 的 API 形状）；排障先跑只读自检 `node scripts/doctor.mjs --profile desktop`（profile/包/组合层/state/档案/待处理项）；② 新建会话的预设名册里「工作流模式」那张卡片没有「加载失败」红字；③ **真实冒烟**——在该工作流会话里 `relay action=providers` 应列出 provider，`relay_spawn role=pm` 应回 `status:spawned` / `transport:subagent`（看到 `startActivation ... TypeError` 就是宿主/插件契约漂移，检查器看不出来）。⚠️ `plugin_manager list_plugins` 里 `preset-dsh-dev-workflow` 的 `fiberPhase=active` **不能当验证**——它只说明声明行挂上了，预设内部的挂载失败不会改变它。另：status/spawn 回执带 **lib/ 源码指纹**（`versions.build.changed`），只改 `lib/` 不升 `package.json` 版本时也会提示"源码已变，重启 DSH"。

> ⚠️ 两条路**只走一条**（都做会留两份同 id 声明，后应用的 profile 补丁层会静默覆盖 bundle 层）。已通过 bundle/link 装过时，路线二会以退出码 2 拒绝——先 `dsh plugin remove dsh-dev-workflow`。别在 profile 跑 `npm install`（那是 pnpm 工程），也别往 `cordis.patch.yml` 插**顶层** `- id: dsh-dev-workflow` 行（会挂到每个会话）；正确形状是缩进在预设的 `config.plugins` 里。

## 10 分钟上手

目标：从空工作区走到「需求已确认 → 角色分工 → 静态审查 → 状态/台账落盘」。每步的回执都先报**项目根/门/通道**，别跨项目复用结论。

**1. 开工：默认只叫协调者（@pm）**

```
relay action=kickoff goal="给订单服务加一个取消接口"
# 默认只派协调者;要一次派齐传 roles=["all"],或显式点名:
relay action=kickoff goal="…" roles=["arch","be","fe"]
```

`kickoff` 会确保激活、按档案派角色，并由插件**直写**初始 `docs/workflow/流程状态.md`（失败才回全文交会话 `write`）。不传 `roles` 时按**档案的 `kickoffRoles`** 决定（内置默认 `coordinator`，即只派 @pm；可配 `'all'` 或角色数组），回执 `rolesDefaulted:true` + `kickoffRolesMode`；显式 `roles` 优先，`roles=["all"]` 仍是一次派齐。

**2. 确认需求：登记「用户已确认最终稿」**

```
# 主会话先 ask_user_question 问过用户,再:
workflow_state action=approve note="用户确认了取消接口的验收标准"
# 没问过用户 → evidence_required;确实只能自证时:
workflow_state action=approve note="…" selfCertified=true   # 回执/台账红字
```

需求门按 `docs/workflow/项目经理.md` 的**原始字节 SHA256** 钉指纹，文档改一版自动作废、要重新登记。用户不想登记时可在 `docs/workflow/.active` 写一行 `approval=skip`（用户侧逃生阀）。未确认前 `@be`/`@fe`/`@dba` 的 spawn/send 都会被拦（每轮需求各一次）；`@pm`、只读、`@arch` 照派。

**3. 派 arch / be / fe（或一次派齐）**

```
relay action=kickoff roles=["all"]                 # 一次派齐当前档案
# 或逐个:
relay_spawn role=arch prompt="先读需求,产出架构师.md 与 docs/api/ spec"
relay_spawn role=be   prompt="按契约实现取消接口,交自测原始输出"
relay_spawn role=fe   prompt="按契约接取消按钮,必要时先 mock"
```

生产角色在需求未确认时默认回 `bypass_required`；只有主会话可显式 `bypass=true` 放行（回执/台账红字留痕）。`relay_spawn`/`kickoff` 本身只允许协调者或主会话调用；角色缺人先 `relay action=send to=<协调者>`。

**4. QA 静态审查**

```
# @qa 是只读静态审查角色:不能执行测试/命令,只看代码、契约、需求与 @be 交的证据
api_contract action=lint                         # 必须 ERROR 0 且 verdict=pass
api_contract action=checklist brief=false        # 逐条核对时取全文
```

测试证据由 @be 提供「命令 + 采集时刻 + 原始输出/通过率」，@qa 只核格式、覆盖面与可复算性；缺证据的"通过"按 🔴 处理。@qa 不写盘，审查结论回给主会话，由主会话在下一位收口时 `save`。`api_contract` 的 `guide`/`checklist` 默认 `brief=true` 只回目录/关键段，逐条核对时传 `brief=false`。

**5. 收口：状态 + 台账 + 归档**

```
workflow_state action=save role=be phase=be nextStep="qa 复核" outputs=["docs/workflow/开发者-后端.md"]
relay action=ledger                               # 插件直写协作台账
relay action=archive                              # 保留历史、清等待/解绑、写终态台账
```

`save`/`ledger` 由插件直写（回执 `written:true`）；直写失败且正文超过 **8000 字符**时默认只回摘要 + 写盘指令（`ledger` 另附最近 5 行预览），要全文传 `full=true`。

### 一页工具 / action 对照

| 工具面 | action / 关键参数 | 说明 |
|---|---|---|
| `relay` | `send` `ack` `task` `kickoff` `engine` `status` `release` `cleanup` `arbitrate` `profile` `ledger` `providers` `presets` `deactivate` `archive` + **`help`** | **15 个 action**(业务 action)+ `help`,共 **16 个 action**;`help` 给 15 行示例且不解析项目状态 |
| `relay_spawn` | 无 action；`role` / `prompt` / `profile` / `force` / `provider` / `model` / `reasoningEffort` / `writeScopes` | 在同一棵 subagent 树里派角色；仅协调者/主会话 |
| `workflow_state` | `status` / `load` / `save` / `use` / `approve` | 项目面（门/阶段/待办/健康）；`save`/`use`/`approve` 是写类 |
| `api_contract` | `guide` / `template` / `lint` / `checklist` / `status` | 契约设计/校验；`template` 直写且默认拒绝覆盖已有 spec |
| ~~`workflow_state_status`~~ 等 5 个旧名 | —— | **0.2.0 已删除**；旧代码/文档里的旧名需改成 `workflow_state(action=…)` |

`relay action=help` 不依赖激活门/项目状态，任何会话都能先看一页示例；`from`/`to`/`release from` 都接受 `@role` 前缀（只去掉一个行首 `@`）。`from` 与调用者登记身份不符回 `from_spoofed`（主会话可代记账，且不建立被代角色的等待边）；`to=lead` / `to=main` / `to=(主会话)` 等价。

## 0.5.0 变更（配置面收窄:删冗余项）

- **删除 `cfg.profiles`(预设内联档案)**:自定义档案只认 `~/.dsh/dsh-dev-workflow/profiles.json`;内联档案不再合并(避免与包更新/文件版两套来源冲突)。迁移:把原 `profiles` 内容原样搬到 `profiles.json` 顶层。
- **删除 `cfg.apiSkill`**:并入 `enableApi` —— `enableApi=false` 同时关 `api_contract` 与 `api-architect` 技能;`true`/缺省为激活门内可见。
- **删除 `install.mjs --keep-legacy-dir` / `--skip-copy`**:旧 preset 目录默认改名留档;安装总是铺包(预览用 `--dry-run`)。同源复制仍拒绝。
- 不删:`.active` 逃生阀、`enableRelay/enableApi/autoActivatePresets/requirementApproval`、`profiles.json` 的角色/模型/人格字段、`stateStore:"memory"`(测试/measure 依赖)、engine 控制面、写隔离/需求轮次。
- 无运行时行为变化(除上述配置入口);测试 **598/598**。

## 0.4.1 变更（自动流边界修正）

- **`engine on` 解除 halt**:若 `autoFlow.enabled=true`(自动流开过),`engineState=on` 可**不经 `.active engine=on`** 恢复:清 `autoFlow.halted`、engine running、重置预算;`profile.engine=false`/`.active off/unreadable` 仍否决。autoFlow 已 off 时 `on` 仍按原双开关拒绝。
- **`done` 自动关闭 autoFlow**:phase=`done` 且无候选 → `autoFlow.enabled=false`(保留 goal/startedAt 审计)、engine idle,回执 `autoFlowFinished`;下一轮需求需新的 `kickoff auto=true`。
- 仍不自动 approve/archive;QA 静态、liveness 按需、写隔离档位不变。
- 测试 **598/598**;token 不变(8170B/8704B、3183 token)。

## 0.4.0 变更（阶段 2:批准后自动续跑）

- **`kickoff auto=true` 启动项目级自动流(`autoFlow`)**:有角色成功即 `autoFlow.enabled=true` + `engine.running`(来源 `optIn:'autoFlow'`),**无需 `.active engine=on`**;仍受 `profile.engine!==false`、`.active off/unreadable`、engine 预算、D-7 硬停约束。
- **批准后自动续跑**:`workflow_state action=approve` 成功后,下一次工具事件的 tick 会自动按 phase 派下一阶段角色(phase arch→be/fe、be/fe→qa;qa→done 无候选即停);**不需要再执行第二条 kickoff**。
- **自动流控制**:`engine off` 关闭 autoFlow;`engine halt` 置 `autoFlow.halted=true` 并停止;恢复用新的 `kickoff auto=true` 或(0.4.1 起)`engine on` 显式解除 halt。
- **不自动做的事**:approve/bypass、interrupt/archive、`qa→done` 的最终验收;QA 仍静态审查,liveness 仍按需;`writeIsolation` 档位不变(建议 enforce)。
- **边界**:
  - `autoFlow` 到 `done` 后保持 enabled/idle(0.4.1 起自动关闭:enabled=false、engine idle;下一轮需求重新 kickoff);
  - 跨实例合并:同起跑 `enabled=true` 优先,同轮 `halted` 粘性(防"停不下来"被旧实例复活);
  - 手动 kickoff / 手动 `engine on` 的旧语义不变;`engine` tick 支持 `paused_on_requirement_gate` 在批准后重试。

## 0.3.3 变更（一句话自动开工(阶段 1)）

- **预设约定**:主会话收到开发请求时直接 `relay action=kickoff goal="<用户原话>" auto=true`,不再先问档案/引擎/写作用域;`.active` 只在用户明确要 `stateName=`/`profile=`/`off`/`approval=skip`/`writeIsolation=` 时才需要。
- **`kickoff auto=true`**:
  - 自动探测项目类型(启发式:`AGENTS.md`/`README.md`/`package.json`/`pyproject.toml`/`src`/`test`/`docs/workflow` 等,只作提示与回执证据);
  - **当前需求轮未批准** → 只派 `@pm + @arch`(不含生产角色,需求门不绕过);**当前轮已批准** → 派全档角色(含 `@be/@fe/@qa`);
  - 显式 `roles` 优先于 auto;auto 只负责默认角色、提示词与回执字段 `auto/autoMode/autoRoles/projectKind`;
  - **阶段 1 不自动续跑**(0.4.0 起已改为批准后自动续跑,见上)。
- **边界/冲突**:
  - 手动 `kickoff`(无 `auto`)行为完全不变(D-6 默认只协调者);
  - 新旧项目识别是启发式,判错只影响提示,不影响门/工具;
  - preset 指令是"模型约定",插件只保证 `auto=true` 的行为;模型仍可能追问,用户可直接说"按工作流开工";
  - 需求轮次 + 自动开工:第二个需求换 goal 会开新轮,auto 回到只派 pm/arch,确认后再继续。

## 0.3.2 变更（需求轮次:同一会话每次新需求都重新确认）

- **每轮需求(D-27)**:`relay action=kickoff goal="…"` 的 goal 指纹(trim+折叠空白)与当前轮不同即开新轮;**同 goal 重试/补派不新开**;空 goal 不新开。新轮清空本轮批准,旧批准只留在 `requirementHistory`。
- **门对 spawn 与 send 都生效**:当前轮未批准时,@be/@fe 等生产角色即使**以前入场/已绑定**也会被拦;主会话可 `bypass=true` 红字放行,角色不可。`relay send` 新增 `requirement_pending`/`bypass_required`;已批准但绑定属旧轮 → `requirement_stale`。
- **批准按轮**:`workflow_state action=approve` 记录当前轮 + 文档指纹;文档改版或换 goal 即失效。
- **旧角色自动重绑**:新轮批准后,下一次 `relay_spawn` 发现绑定属旧轮 → interrupt 旧会话并按新轮重派(回执 `cycleRebound/cycleReboundFrom/cycleReboundAgent`),无需 `force`。
- `status`/`workflow_state status` 显示需求轮次与是否批准;`relay help`/schema 的 `bypass` 说明覆盖 kickoff/spawn/send。
- **升级注意**:这是行为收紧——同一项目第二次需求未确认前,旧 @be/@fe 不能接新活;需要重派/重绑。

## 0.3.1 变更（写隔离 L0+L1+单写者租约）

- **L0 派活前强拦**:`writeIsolation=enforce` 时 `writeScopes` 重叠默认拒绝(`write_scope_conflict`,显式 `enforce=false` 可降级);`warn`(默认)保持只警告。
- **L1 运行期守卫**:`writeIsolation=enforce` 时拦截 `write`/`edit`:路径必须在角色绑定的 `writeScopes` 内;例外放行 `docs/workflow/**`、`AGENTS.md`、`.active`;主会话不受 scope 限制但不得越出项目根。拒绝码 `WRITE_SCOPE_DENIED`。
- **单写者租约**:同项目同时只允许一个写角色;租约默认 15 分钟(`writeLeaseTtlMs`),`workflow_state action=save role=X` 成功、archive/deactivate/切档时释放;`status` 显示 `writeIsolation:{mode,lease}`。
- **默认 `warn`**:不改变旧项目行为;要启用写隔离:档案 `writeIsolation:"enforce"` 或 `.active` 写 `writeIsolation=enforce`。**已知边界**:`pwsh`/`bash` 不受 L1 拦截(真隔离仍需 worktree,L2 未做)。
- QA 执行与 liveness:**保持现状**(按决策不做)。

## 0.3.0 变更（自动引擎骨架，默认关）

- **`relay action=engine engineState=status|on|off|halt|step`**（仅协调者/主会话；status 只读）：双开关 `.active engine=on` + 档案 `engine !== false` 才允许 `on`;启用不自动 step。
- **C 形态(D-20)**:step 自动派下一阶段角色;遇 **D-7 需求门**置 `paused_on_requirement_gate` 并停,等你确认 + `workflow_state action=approve` 后重试;**引擎永不调用 approve/bypass/selfCertified**;interrupt/archive/切档不自动。
- **预算(D-24)**:每 step ≤3 动作、≤2 spawn;连续 2 次失败 `halted`;`engine halt` 急停。事件驱动(1500ms 节流、无后台定时器、重启从 `state.json` 恢复)。
- **默认关**:未 opt-in 时 `engine` 只回 `engine_not_opted_in`;开启前建议先完成写隔离/QA 执行/liveness(见 spike)。
- 技能收窄**按需加载**(D-19,不改机制);引擎设计/边界见 [`docs/auto-engine-spike.md`](./docs/auto-engine-spike.md)。

## 0.2.1 变更（收尾：任务联动 / ack overdue / 手册拆册）

- **任务完成回写（M-06 / D-14）**：`workflow_state action=save role=X` 写盘成功后，自动把同项目、同 role 标签、`in_progress` 的任务标 completed（回执 `taskSync`；失败只警告）；任务描述带 `[dsh-dev-workflow:role=X]`。新增 `relay action=task taskId=… taskStatus=completed|reopened`（仅协调者/主会话；pending 不替角色 claim）。
- **ack overdue（D-15）**：`expectsAck` 消息超过 30 分钟（`profile.relay.ackTtlMs` 可配）未确认时，`status`/`pendingAcks` 标 `overdue` 并提醒；**只提醒，不改状态、不自动重发**。
- **工具/脚本**：新增 `scripts/repro-b04.mjs`（B-04 独立复现）；`check-roadmap.mjs` 增强为 §1 逐行 N=实际、全表编号唯一；`check-docs.mjs` 覆盖三册分册 + 链接存在性。
- **手册拆册**：[使用说明.md](./使用说明.md) 变索引（≤120 行），拆成 [快速上手](./docs/guide/getting-started.md)、[参考](./docs/guide/reference.md)、[排障](./docs/guide/troubleshooting.md) 三册。
- 未做（按决策）：worktree 隔离仅 spike、QA 执行验证推迟 0.3、后台心跳保持按需、英文只保留摘要。

## 0.2.0 变更（协作增强：ack / 任务依赖 / 切档清场）

- **显式确认（M-03 / D-10）**：`relay action=send expectsAck=true` 生成 `msgId` 并在正文末附确认指引；目标用 `relay action=ack msgId=…` 确认、`state=done` 表示处理完；`status.pendingAcks` 显示未确认/已确认/已处理/投递失败。只有目标/协调者/主会话可 ack；旧状态无损加载（槽新增 `pendingAcks/pendingAcksDropped`，跨实例合并按 msgId 并集、状态取更后一档）。
- **任务依赖 / 写作用域（M-04 / D-11）**：`relay_spawn` 新增 `blockedBy`、`enforce`；`writeScopes` 与同项目未完成任务重叠时**默认警告**，`enforce=true` 才硬拦（`blocked` / `write_scope_conflict`）。任务板建任务时写入 `blockedBy`。
- **worktree 仅 spike（M-06 / D-12）**：见 [`docs/worktree-spike.md`](./docs/worktree-spike.md)；0.2.0 不落地工作区隔离。
- **切档清场（M-09 / D-13）**：`relay action=profile` 在存在旧角色/等待/熔断桶时先回 `profile_switch_needs_confirm`；`confirm=true` 才解绑旧角色、释放等待、清熔断桶并 interrupt 旧会话（回执 `cleanup`）。
- **角色存活（M-08）**：`relay status` 报悬空绑定 `staleBindings`；重新 `relay_spawn` 会自动重绑（回执 `reboundFrom`），不再要求先 `force`。

## 0.1.2 变更（收尾：去重 / kickoffRoles / 技能文档 / 安装器 E2E / 路线校验）

- `profile.kickoffRoles`（`'coordinator'` 默认 / `'all'` / 角色数组）；`relay ack` 与 `send expectsAck` 之外的版本/截断去重、技能文档校准、`check-roadmap`、安装器 `runInstall` 进程内 E2E。详见 `CHANGELOG.md`。

## 0.1.0 变更（产品化：工具面合并 / Token 预算 / 技能可见性 / 可观测性）

- **4 个工具面 + 5 个 deprecated 旧名**：`workflow_state(action=status|load|save|use|approve)` 合并原五个状态工具；旧名保留薄包装（描述以 `[deprecated]` 开头），**0.2.0 删除**。`relay` 增加 `action=help`（13 个业务 action 各一行示例，`help` 自身不计），`from`/`to` 接受 `@role` 归一。
- **`workflow_state_load` 默认只回小节**：不再同时回「小节 + 全文摘要」；要全文摘要传 `full=true`（回执 `summary`/`summaryElided`/`summaryTotal` 只在 full 下出现）。
- **`save`/`ledger` 回落全文有了逃生阀**：直写失败且正文 > **8000 字符**时默认回摘要 + 写盘指令（台账另附最近 5 行预览）；确需全文传 `full=true`。两个工具共用同一阈值，避免口径漂移。
- **`api_contract` 的 `guide`/`checklist` 默认 `brief=true`**：只回目录/关键段；`brief=false` 才回全文。`template` 仍插件直写，目标已存在默认拒绝、`force=true` 先备份。
- **`status` 增加 `health` 段**（store / profiles / team / skills，与 `relay action=status` 同源字段），失败面不再显示成"正常/0 条"；技能目录给提示：24 份中 **11 份栈专属技能**无法按项目栈过滤（宿主 `SkillProvider.list` 只收 cwd），按需加载即可。
- **令牌预算有实测基线**：`scripts/measure-tokens.mjs` 锁三项阈值（工具定义 active ≤ 7.5 KB、技能目录 ≤ 5.6 KB、每子会话固定脚手架 ≤ 3.8k token），实测见「Token 预算」。
- **提前落地（原计划 0.1.1）**：`utils.js` 拆分（约 3005 → 220 行，4 个子模块 + 兼容 re-export）；安装器事务化 + 复制 LICENSE + 默认 profile 读 `$DSH_PROFILE`；`preflight` / CI / `check-docs` 就位。

## 0.1.0-alpha 变更（流程/需求门/阶段）

- **独立审批工具 `workflow_state_approve`（D-7）**：登记「用户已确认需求最终稿」不再只是 `save` 的旁参数。默认要求登记前 30 分钟内主会话调用过 `ask_user_question`；没有证据回 `evidence_required`，确需自证要显式 `selfCertified=true`（回执/台账红字）；`track` 档无证据放行但标红。只有主会话能调。
- **机器可读阶段（F-04）**：`workflow_state_save phase=pm|arch|be|fe|qa|done` 在状态文档头部写 `dsh-dev-workflow:phase` marker；`status`/`load` 读回 `phase/phaseAt/phaseNext`，render 显示「阶段:arch → 建议下一位 @be」。非法 phase 不覆盖旧 marker，只回执点名。
- **D-1/D-6 正式生效**：`kickoff` 默认按档案 `kickoffRoles` 派（内置 `coordinator`，回执 `rolesDefaulted:true`；`roles=["all"]` 全派）；主会话派未确认生产角色默认 `bypass_required`，显式 `bypass=true` 才放行（回执/台账红字）。
- **QA 静态审查（D-2）**：QA 人设/文档不再承诺「独立跑测试/通过率/独立复算」；测试证据由 @be 交原始输出。

## 0.0.7 变更（协作语义批次）

- **主会话身份**：主会话发消息省略 `from` **一律记 `(主会话)`**，不再冒充协调者；显式 `from=<角色>` 才是代记账，且**不建立被代角色的等待边**（回执 `delegatedByMain`）。
- **回复闭合**：回覆正在等它的角色时**即使自己也在等别人**也会闭合对方等待（投递成功才闭合）；超时后的迟到回覆按 `reply` 处理，不新建等待。
- **`profile=` 默认单次**：不落盘改项目档案；要固定传 `setProfile=true`。
- **等待图健壮性**：干跑零副作用；旧边 hydrate 补 `since` 并标 `legacy`；status 只读扫描等待环（`waitCycles/suspectedDeadlock`）；跨进程合并后协调器重新 hydrate；投递按 `forward/notice/escalate` 分类，通知不再冒充送达。
- **存储**：Windows `renameSync` 对 EPERM/EBUSY 重试 3 次；崩溃残留锁临时文件开机 + 运行期周期清理；仲裁截断记 `originalBytes/truncated`，回执明说"原文已截断"。
- **根/stateName 归一**：`canonicalRoot` 贯穿所有 key；`state.json` 加载即迁移旧键（先备份 `state.json.bak-<ts>`，幂等，失败不写盘）；`stateName` 单一消毒器，回执显示实际路径并点名替换。
- **档案/技能**：`profiles.json` 每次重读、解析失败保留上次成功表并点名、数值字段非负校验；技能缓存随 `use/save 切名/deactivate/archive` 主动失效；`roleSkills:"always"` 与 ambiguous 在状态面如实生效。
- **只读台账**：只读角色只拿行数 + 最近 5 行摘要，不回约 27 KB 全文。
- **提前落地的 D-1/D-6**：`kickoff` 默认只派协调者（`roles=["all"]` 才全派）；主会话派未确认生产角色默认 `bypass_required`，显式 `bypass=true` 才放行。

## 0.0.6 变更（止血批次）

- **状态文档读失败不再被覆盖**：`save` 读不出状态文档时回 `status:'unreadable'`，**不 build 默认模板、不写盘、不记摘要**，并拒绝同一次调用里的需求登记；`load` 读失败回 `unreadable`（不再冒充 `absent`）。摘要只在**写盘成功**后落库（写失败不再误报落盘不一致）。
- **`.active off` 不可被静默解除**：`workflow_state_use` 在 off 时回 `rejected_off`；只有主会话/协调者显式 `force=true` 才解除（非协调者回 `rejected_force`）。`activeSuggestion` 保留 off。
- **只读角色改 allow-list（fail-closed）**：白名单外（含宿主未来新增的 `schedule_*`/`team_task_*`/`univer_*`/`terminal_*`）一律拒绝；加固两层都失败时**不记账**、回执 `readonlyInstall:'failed'`，并在 `agent/created` 与每次工具执行前重试。例外逃生口 `readonlyUnsafeAllow`（插件配置或 `profiles.json` 顶层）默认空，启用时有告警。
- **`api_contract template` 不再覆盖手写 spec**：目标已存在回 `status:'exists'`；`force=true` 先备份到 `docs/api/.backup/<name>.<ts>` 再覆盖，备份失败则 `backup_failed` 不覆盖。只读判定抛错按只读处理。
- **归档后不能派活**：`relay_spawn` 回 `status:'archived'`（不派活/不绑定/不建任务），重开必须 `kickoff`。
- **kickoff 全失败不改状态**：没有任何角色成功（`failed` 或全 `deferred`）时回 `failed`/`deferred`，不清归档标记、不激活、不写初始状态文档、不落盘。
- **任务板按项目隔离**：建任务把 `project=<项目根>` 写进描述开头；`archive`/`deactivate` 只删本项目任务，别的项目跳过，无标签旧任务保守不删并告警（`tasksKeptUntagged`/`tasksKeptOtherProject`）。
- **需求 marker 不丢**：需求文档被挪走/读不出时保留 `req-approval` 机读标记（登记未变），不再抹掉可自愈凭据。
- **宿主检查器**：支持 `--app <path>` / `--app=<path>`（缺值 exit 2）、`--require`（缺 asar/宿主源/预设 exit 2，不再 `[SKIP]`+0），补 `exports` 子路径检查（含 `list-agents` 历史事故点），`yaml` 缺依赖给修复提示。

## 0.0.5 变更

- **status 真正只读**：不再在 `relay action=status` 里释放超时/按 `activity:'inactive'` 释放等待，也不写台账/落盘；`inactive` 不是下线。超时等待可立即用新增的 `relay action=cleanup`（仅协调者/主会话）清理；后台 15 分钟清扫仍兜底。
- **收口动作**：`archive`/`deactivate` 会 interrupt 绑定子会话并删除任务板上未删除的任务，回执 `stoppedSessions`/`tasksDeleted`/`stopErrors`/`taskErrors`。
- **派角色权限收紧**：`relay_spawn` 与 `kickoff` 仅协调者/主会话；普通角色缺人先 `relay action=send to=<协调者>`。新增 `spawn_denied`/`kickoff_denied`。
- **token 精简**：压缩 `relay`/`workflow_state_save` 描述与 QA 人设；行为语义不变。
- **只对标 DSH 0.2.2-rc.5**：旧 Team mailbox（`spawnTeammate/sendMessage/listMembers/tryMembership`）已被宿主删除，本包对应分支一并移除；≤0.2.1 的宿主上预设会被判 broken。
- **角色 = 同一棵 subagent 树里的会话**：`relay_spawn` 改用 `subagents.startActivation` 的**扁平 spec**（`parent`/`prompt`/`cwd`/`agentOptions` 在顶层，旧实现的 `request` 包装在 0.2.2 上直接 `TypeError`）；子会话 cwd 显式设为项目根。
- **投递只有一条协议**：`subagents.sendMessage(sender=发起角色本人, targetId, …)` 同树直投；失败才回落调度者代投。回执 `fallbackFromTeam/teamError` → **`fallbackFromDirect/directError`**；`to=lead`（别名 `main`/`(主会话)`）是主会话地址。
- **插件直接落盘**：`workflow_state_save` / `relay action=ledger` / `workflow_state_use` / `api_contract template` / `kickoff` 按 `sandboxPolicy.resolve({session})` + `fs.writeText` 写入项目根之内；失败才回全文交会话 `write`。回执新增 `written` / `writeError`。
- **Agent Teams = 任务板**：派角色前建任务、成功后 reassign 给子会话（回执 `taskBoard`）；`status` 展示任务板计数/ready；Team 未启用则跳过，插件**不替你开启**。
- **只读三层**：逐名 `restrict({deny})` + agent 级 `guard` + 执行期校验；补 `subagent_fork`/`terminal_*`/`univer_*`；身份表与可清绑定分离（解绑后不 fail-open），`startActivation` 返回时子会话未上线则由 `agent/created` 补装。
- **relay**：`arbitrate` 支持 `limit`（默认 20，1–100）分页，不再一次清空唯一副本；`ledger` 传 `sinceSeq` 只缩短**显示**，插件仍写全量；`status` 增加 subagent 树/任务板/`enteredRoles`。
- **需求门**：指纹按**原始字节**归一（GBK 文档改内容也漂移），读不出单列 `doc_unreadable`；`archive`/`deactivate` 清 `enteredRoles`，重开时生产角色重新受门约束。
- **技能**：24 份；激活/切档/显式 profile 派角色时主动让技能目录缓存失效，不再出现「已激活但目录还是旧空集」。
- **安装验证**：`check-host-contract` 查预设行、包存在与 `subagent`/`agentTeams` 的 API 形状，但**不跑真实会话**——升级 DSH 后仍必须做真实冒烟（`providers` + `relay_spawn role=pm`）。

## 工具面（4 个）

| 工具面 | 作用 |
|---|---|
| `relay` | 互呼编排：**15 个业务 action + `help`**（工具枚举共 16 个 action）。含 `ack`（确认/处理完成）、`task`（任务板完成/重开）、`engine`（自动引擎控制：status/on/off/halt/step）、`kickoff`、`ledger`（`sinceSeq` 仅增量显示，落盘始终全量）、`arbitrate`（默认 `peek`；`drain=true` 按 `limit` 取，默认 20/上限 100）、`archive`、`cleanup`。`from`/`to` 接受 `@role` 归一；`to=lead` 是主会话；`from` 与调用者身份不符回 `from_spoofed`；`action=help` 不解析项目状态 |
| `relay_spawn` | 派角色：同一棵 subagent 树里建子会话（cwd=项目根；有 Team 任务板时建任务并分配）；只读角色不许派；**所有 `relay_spawn` 仅协调者/主会话**；`force` 仅协调者/主会话；`profile=` **默认单次不落盘**（要固定传 `setProfile=true`）；归档项目回 `status:'archived'` |
| `workflow_state(action=status\|load\|save\|use\|approve)` | 状态文档的**唯一入口**。`status` 是项目面（门/阶段/待办/健康检查）；`load` 读回小节（默认**只回小节**，`full=true` 才回全文摘要）；`save` 渲染并**插件直写**（回执带 `documentSha256`/`bytes`，`phase=` 写机器可读阶段）；`use` 切多流程并直写 `.active`；`approve` 独立审批（仅主会话 + `ask_user_question` 证据，或 `selfCertified=true` 红字） |
| `api_contract` | 契约 `guide`/`template`/`lint`/`checklist`/`status`；`guide`/`checklist` 默认 **`brief=true`**（目录/关键段），`brief=false` 回全文；`template` 由插件直写但**目标已存在默认拒绝**（`force=true` 先备份到 `docs/api/.backup/` 再覆盖；只读角色不代写） |
| ~~`workflow_state_status` / `_load` / `_save` / `_use` / `_approve`~~ | **0.2.0 已删除**：统一用 `workflow_state(action=status|load|save|use|approve)` |

补充口径：

- **`load` 的默认省**：只回进度/产出/待办/契约/风险等小节，不再同时算全文摘要；`full=true` 时回 `summary` + `summaryElided`/`summaryTotal`。
- **`save` / `ledger` 的 `full` 逃生阀**：插件直写失败且正文超过 **8000 字符**时，默认只回摘要 + 写盘指令；台账另附最近 5 行摘要预览。确需全文传 `full=true`（台账传 `action=ledger full=true`）。
- **status 的 `health` 段**：`store`（可写/锁存/错误/字节）、`profiles`（解析失败/无效字段）、`team`（任务板错误/失败次数）、`skills`（随包技能未注册原因）。健康时一行 `健康检查:✓`，任一失败点名；`relay action=status` 用同源字段。
- **技能提示**：`status` 的「角色技能」行给可见份数（active standard 报 24/24）；24 份里有 **11 份栈专属技能**无法按项目栈过滤（宿主只给 cwd），提示"按需加载即可"。

## 档案（3 份内置 + 自定义）

| 档案 | 角色 | 适用 |
|---|---|---|
| `standard` | pm / arch / be / fe / qa（协调者 pm） | 完整流程 |
| `lean3` | pm / be / qa | 小需求/原型期 |
| `review` | arch / qa（均只读） | 只做评审与质检，不产出代码 |
| `platform6`（示例，非内置） | pm / arch / be / fe / dba / qa | 大项目 |

> `platform6` 来自 `${DSH_HOME:-~/.dsh}/dsh-dev-workflow/profiles.json`，样例见 [`examples/profiles.platform6.json`](./examples/profiles.platform6.json)；没有该文件时指定它会回落 `standard`（回执点名 `unknownProfile`）。自定义档字段与合并语义见 [`docs/guide/reference.md`](./docs/guide/reference.md) 的「档案与自定义」。⚠️ `profiles.json` 与 `state.json` 在 **`~/.dsh` 工作区外**，会话沙箱**拒写**：需要改档案就在**用户自己的终端**里编辑（或由用户批准），不要指望角色子会话能写进去。

## 角色间直连（同一棵 subagent 树）

- **通道**：`relay action=send` 用 `subagents.sendMessage(sender=发起角色本人, targetId=绑定的子会话 id)` **直投**（回执 `投递:✓ subagent-direct → agent=<id>`）。直投抛 `UNAUTHORIZED`/目标不在树里时**只回落一次**「调度者(root)代投」（`via=scheduler-proxy`），回执带 `fallbackFromDirect`/`directError`；命令面看 `relay action=status` 的 `通道:` 行。**没有** Team mailbox / 具名成员。
- **主会话地址**：`to=lead` / `to=main` / `to=(主会话)` 等价——角色要问用户/要调度者拍板都走这条（`status` 回执里是 `mainAddress:"lead"`），主会话找角色写角色 id。主会话**省略 `from` 时一律记 `(主会话)`**，不再按目标猜协调者；要代某角色记账必须显式 `from=<角色>`，且**不建立被代角色的等待边**（回执 `delegatedByMain`）。`from===to` 会被拒绝（`self_send`），主会话也不会在等待图里留下自己的边。
- **`@role` 归一**：`from` / `to` / `release from` 接受一个行首 `@`，插件归一后按角色 id 匹配；原始值带 `@` 时回执点名归一结果。`from` 与调用者登记身份不符会回 `from_spoofed`（只有主会话可代他人记账）。
- **子会话名**：宿主分配的模型侧名字（1–32 个小写字母/数字/连字符，字母开头，不能是 `lead`）。插件按「槽里记的名字 → 裸角色名 → `<role>-<项目短哈希>` → 自动名」依次试，被占/非法就回退并在回执标 `nameFallback`；`status verbose=true` 的「本项目子会话名」可查。
- **Agent Teams = 任务板**：`relay_spawn`/`kickoff` 派角色前建一条任务，派出后 reassign 给子会话（回执 `taskBoard:{enabled,taskId,assigned,error}`）；角色用 `team_task_list` 看板、`team_task_update action=complete` 收尾。Team 未启用则跳过（`taskBoard.enabled:false` + 原因），插件**不替你开启**。
- **人格/环境约束/档位**：人格与环境约束随**开场指令**注入（`startActivation` 没有 persona 字段；回执 `personaMode/envNotesMode:"prompt"`）；`model`/`reasoningEffort` 透传到顶层 `agentOptions`，**provider 支持就生效**（`agentOptionsApplied`），不支持时回 `agentOptionsUnsupported` 并继承父会话档位。
- **权限**：`relay_spawn` 与 `kickoff` 本身只有**协调者或主会话**能调；`force=true`（换人前先 interrupt 旧会话，回执 `forceInterrupted`）与显式 `profile=` 仍仅协调者/主会话，否则 `spawn_denied`/`kickoff_denied`/`force_denied`/`profile_denied`。

## Token 预算（实测，`node scripts/measure-tokens.mjs`）

口径：工具定义对模型可见的 `{name,description,parameters}` JSON UTF-8 字节；技能目录 = 24 份 `SKILL.md` frontmatter description 之和；脚手架 = active 工具定义 + 技能目录 + 最重角色（persona + ENV + TEAM）字符数，按 `chars/3.5` 估 token。0.2.0 起旧名 wrapper 已删除，**只算 4 个工具面**。

| 指标 | 实测 | 阈值 |
|---|---|---|
| 工具定义（4 个工具面 active） | **8170 B**（≈2.4k token） | ≤ 8.5 KB（8704 B） |
| 技能目录（24 份） | **5394 B** | ≤ 5.6 KB（5734 B） |
| 每子会话固定脚手架（最重角色 = `be`） | **3183 token** | ≤ 3.8k token |
| ~~旧名 wrapper（5 个）~~ | ~~2279 B~~ → **0 B** | 0.2.0 已删除 |
| 回执样本：`status` / `load` | 784 B / 653 B | — |
| 回执样本：台账满 200 行 / 回落摘要 | 26,959 B / 1208 B | 回落默认不贴全文 |

命令本身可进 CI；三项任一超阈值 exit 1。完整数字与逐工具明细直接跑 `node scripts/measure-tokens.mjs`。

## 需要知道的边界

- **环境事实按平台注入**：`ENV_NOTES` 分 win32/posix 两套，`feature` 按 `process.platform` 选；Windows 的 PowerShell 5.1/GBK 事实不会注入到 macOS/Linux 角色。
- **插件会直接写工作区**：状态文档/台账/契约模板/`.active`/kickoff 初始状态文档都由插件按 `sandboxPolicy.resolve({session})` + `fs.writeText` 落盘（仅限项目根之内）；失败才回落「插件回全文 → 会话 `write`」，回执带 `written:false`/`writeError`/`documentText`，只读角色调用不代写（`READONLY_CALLER`）。
- **需求确认门**：`kickoff`/`relay_spawn` 在生产角色的 **spawn/send** 处按**当前需求轮次**检查文档（默认 `docs/workflow/项目经理.md`）**原始字节** SHA256 拦截（GBK 文档改内容也会漂移；读不出单列 `doc_unreadable`）；文档一改，「用户已确认」自动作废。登记只收主会话（`workflow_state action=approve`，或旧入口 `save requirementApproval={by:"user"}`）；被拦是 `deferred` 不是失败。四条出路：主会话登记 / `.active` 写 `approval=skip` / `requirementApproval:"track"|"off"` / 角色档案 `awaitRequirement:false`。`archive`/`deactivate` 清 `enteredRoles`；换 kickoff goal 即新轮，旧批准作废。
- **只读角色**是「allow-list + 不直接持有写工具」而非沙箱：先在子 agent 作用域逐名 `restrict({deny})` 收走已知写/派生工具，再挂 **agent 级 `guard`**（白名单外的任何工具名一律拒绝，含宿主未来新增工具），最后执行期校验（`readonly_denied`/`READONLY_NOT_READY`）——三层各自在回执自证；加固两层都失败不记账并持续重试。逃生口 `readonlyUnsafeAllow` 默认空、需用户显式配置。身份表独立于可清绑定，解绑后不 fail-open。
- **单等待位**：一个角色同时只等一个人；已在等时互呼只送达不进等待图（`busyMerged` 计数），用 `relay action=release from=<角色>` 或超时释放。
- **回复投递失败不丢等待边（F-03）**：只有投递成功才闭合等待；失败/熔断时原边保留，回执带 `replyWaitPreserved` 与 `nextActions`。
- **落盘对账（M1）**：`save` 回执带**正文**指纹（不含 BEGIN/END），`status` 回执 `persistCheck:{match,expected,actual,...}` 对账——一致 `true`、漂移 `false`、无记录 `null`（不冒充一致）；`status` 只读不写盘；超时等待也可用 `relay action=cleanup` 显式释放，`inactive` 不自动释放。`.active` 无法识别的行给 `gateWarnings`/`gateWarn` 告警（拼错仍按"文件存在"计）。
- **未确认即派活留痕（F-02）**：主会话放行但回执带 `bypassed`、台账记一笔；角色子会话没有这条路（被拦）。
- **契约 lint**：`ERROR>0` 即 FAIL；`no_specs`（空集）与 `pass_with_skips`（覆盖面不足）**都不算通过**；findings 内联 40 条（`full=true` 取全量），跳过明细只留 20 条。
- **技能门**：24 份技能 = 21 角色 + 2 引导 + `api-architect`；角色技能按「激活门 + 当前档案角色集」收窄（standard 24 / lean3 21 / review 12）；`api-architect` 与 `api_contract` 一起由 `enableApi` 控制（0.5.0 起不再有独立 `apiSkill`）；两份引导技能只看激活门。激活/切档/显式 profile 派角色会主动让技能目录缓存失效。按需**挑 1–2 个**加载。⚠️ 已知限制：宿主 `SkillProvider.list` 只接收 cwd，插件只能按**档案**取角色集并集，**做不到按单个角色收窄**（`@be` 也会看到 qa/fe 的技能）；24 份里 11 份栈专属技能无法按项目栈过滤——`status` 会提示，与本项目无关的忽略即可。这是宿主契约限制，不是配置项。
- **`.active` 可选**：只有固定 `stateName=`/`profile=`、写 `off`、写 `approval=skip` 时才需要。
- **共享服务由调度者托管**：数据库/后端/dev server 等长驻进程只挂在主会话名下并自愈守护（角色会话结束会带走其进程），细则见 [`docs/guide/reference.md`](./docs/guide/reference.md) 的「环境约束」与「共享服务」。

## 谁装得上：预设即加载点

本插件**没有总开关，也没有宿主平面常驻行**：唯一组合行在包根 `cordis.patch.yml` 声明的预设里（`config.plugins` 最后一行 → `lib/feature.js`）。只有装了插件的 profile 列得出该预设（DSH 0.1.7 起 preset 声明式）；只有**选中该预设**的会话才装得上 4 个工具面与 24 份技能；不用时新建会话选别的预设即可，插件包与运行态都留在磁盘上。

**行列表是快照，不是引用。** `config.plugins` = 宿主当前「标准模式」预设的行列表 + 末行 `dsh-dev-workflow`（只允许 `persona` 段落与末行不同）。DSH 升级会改标准预设，所以升级后要重新对一遍：

```powershell
node scripts/check-host-contract.mjs                 # 默认取运行中的宿主（由 DSH_INSTALL_DIR 推导），其次安装目录
node scripts/check-host-contract.mjs --app <path>    # 或显式指定宿主 app.asar（也支持 --app=<asar>）
node scripts/check-host-contract.mjs --require       # 门禁模式：缺 asar/宿主源/预设 → exit 2（CI/发布用）
node scripts/doctor.mjs --profile desktop            # 只读自检：profile/包/组合层/state/档案/待处理项
node scripts/preflight.mjs                           # 发布前一条命令：测试 + 契约(缺宿主标黄) + Token + 快照 + 文档
```

它会逐行比对宿主内置的 `@deepseek-ai/dsh-web-app/presets/standard.patch.yml`、检查快照引用的包在宿主里是否都存在；并从宿主源里静态核对 `@deepseek-ai/dsh-subagent` 的 `SubagentStartRequest` 是否仍把 `parent`/`prompt` 放顶层、`@deepseek-ai/dsh-agent-team` 是否仍是任务板（不是旧 mailbox）。包声明了 `engines.dsh` 时还会核对宿主版本（本包已不声明，故跳过）。**任何一行导入失败都会让整条预设判 broken**：设置/新建会话里那张卡片会打「加载失败」并显示原因，选中它也起不了会话。上一版快照（按 0.2.1-rc.3 对齐）的「加载失败」就是 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 这个子路径在 0.2.2 被删除导致的。组合层注释与快照同步纪律已外移到 [`docs/preset-notes.md`](./docs/preset-notes.md)。

⚠️ 检查器会静态核对**行列表、包存在与两类 API 形状**（`SubagentStartRequest` 顶层字段、`agentTeams` 任务板方法），但它**不运行真实会话**，不能替代端到端验证。升级宿主后固定做：`relay action=providers` → `relay_spawn role=pm`，期望 `status:spawned` / `transport:subagent`；出现 `startActivation ... TypeError` 就是契约漂移。

对齐 0.2.2-rc.5 之后，本预设与标准模式的差异只剩 persona 段落与末行插件；随之而来的用户可见变化：`subagent`/`subagent_fork` 重新带 `provider`/`model`/`reasoningEffort` 参数并多一个 `list_subagent_models`（`modelSelection` + `modelDiscovery`）、随包多一行 `tool-office`、不再暴露 `apply_patch` 与 `interrupt_agent`。本包**只对标 0.2.2-rc.5**；更老的宿主上没有可用的兼容路径。

## 文档

- [`使用说明.md`](./使用说明.md) —— 完整手册索引（快速上手/参考/排障三册）：先看 10 分钟上手与三册导航
- [`docs/guide/getting-started.md`](./docs/guide/getting-started.md) —— 快速上手：安装与生效、宿主预设同步、10 分钟上手、开工检查清单
- [`docs/guide/reference.md`](./docs/guide/reference.md) —— 参考：4 个工具面 action/参数/回执/错误码、技能与激活门、档案自定义、阈值与约束、Token 实测、已知边界
- [`docs/guide/troubleshooting.md`](./docs/guide/troubleshooting.md) —— 排障：前 10 条 + 全量排障表、逃生阀总表、升级/重启/回滚
- [`docs/preset-notes.md`](./docs/preset-notes.md) —— `cordis.patch.yml` 的原注释、快照同步纪律与维护约定
- [`CHANGELOG.md`](./CHANGELOG.md) —— 0.1.0 产品化批次与历史版本

## English summary

`dsh-dev-workflow` is a DeepSeek Harness (DSH) plugin that makes multi-agent software work *delivered by the plugin* instead of relayed by the model. Main session is the root of one subagent tree (`lead`); roles (`pm`, `arch`, `be`, `fe`, `qa`) are child sessions spawned with `subagents.startActivation`, and messages go direct via `subagents.sendMessage` with a single scheduler-proxy fallback. Waiting edges, circuit-breaker windows, arbitration queue, ledger and activation memory are persisted. The current surface is **4 tool faces** (`relay`, `relay_spawn`, `workflow_state`, `api_contract`); the old `workflow_state_*` aliases were **removed in 0.2.0**. Docs are Chinese-first; this is a summary, not a full translation.

| 中文（文档） | English |
|---|---|
| 互呼编排 | `relay` — agent-to-agent messaging |
| 派角色 | `relay_spawn` — spawn a role session |
| 流程状态 / 状态文档 | `workflow_state` — workflow state (project-side) |
| API 契约 | `api_contract` — API contract design/lint |
| 台账 | collaboration ledger |
| 熔断 | circuit breaker (throttle, not punishment) |
| 仲裁队列 | arbitration queue |
| 需求确认门 | requirement approval gate |
| 只读角色 | read-only role |
| 技能目录 / 随包技能 | skill catalog / bundled skills |
| 插件直写 / 回落会话 write | plugin persists directly / fallback to session `write` |
| 激活门 | activation gate |
| 开工 | kickoff |
| 收口 | archive / close out |

| Error / status code | Meaning |
|---|---|
| `from_spoofed` | explicit `from` does not match the caller's registered role (only the main session may act for others) |
| `bypass_required` | main session tried to spawn an unapproved production role; pass `bypass=true` to log a red-flagged bypass |
| `evidence_required` | requirement approval needs recent `ask_user_question` evidence, or explicit `selfCertified=true` |
| `rejected_off` | `.active` says `off`; user stopped this project |
| `archived` | project was archived; `kickoff` reopens it |
| `deferred` | blocked by the requirement gate (not a failure) |
| `readonly_denied` / `READONLY_NOT_READY` | read-only role attempted a write/spawn path |
| `spawn_denied` / `kickoff_denied` / `force_denied` / `profile_denied` | caller is not coordinator/main session |
| `nameFallback` | requested subagent name was taken/invalid; plugin picked a fallback |
| `persistCheck.match=false` | saved document digest differs from disk |
| `written:false` | direct write failed; write `documentText` yourself or retry with `full=true` |
| `readonlyInstall:"failed"` | read-only hardening failed both layers; not recorded as applied and retried |
| `profiles.json 解析失败` | custom profile file is invalid; the plugin keeps the last good table |
| `health` (`store/profiles/team/skills`) | per-subsystem health block in `status`; a failure is named, never reported as "0/normal" |

## 许可证

[MIT](./LICENSE) © 2026 Hachiware-Cat · 随包技能第三方来源见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)（其余为作者整理/改写，发布前需补齐上游归属）；本软件按「原样」提供，不含任何担保。
