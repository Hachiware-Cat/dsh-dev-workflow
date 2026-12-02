# dsh-dev-workflow

> 把「多个 AI 角色协作做一个软件项目」从**靠模型自觉转述**变成**由插件保证送达**。

DSH（DeepSeek Harness）插件：**8 个模型工具 + 24 份随包技能 + 3 份内置角色档案（可自定义扩展）**。
每个角色都在**同一棵 subagent 树**里：主会话是树根（模型侧地址 `lead`），角色是 `subagents.startActivation` 派出的子会话（cwd=项目根，人格随开场指令注入）；互呼经 `subagents.sendMessage` **直投**（发件人=发起角色本人），直投失败才回落**调度者代投**。Agent Teams 在 0.2.2 是**任务板**：派角色时建任务并分配给子会话，角色用 `team_task_update` 收尾——不再有具名成员/mailbox。等待关系、熔断、仲裁、台账、开工记忆全部落盘，跨重启保留。

当前版本 **0.1.0-alpha**，只对标 **DSH 0.2.2-rc.5**（≤0.2.1 的宿主上预设判 broken、`startActivation` 契约也不同；升级 DSH 后先跑 `node scripts/check-host-contract.mjs` **再做真实冒烟**，见「谁装得上」）· 仍**不声明 `engines.dsh`** 门禁，npm 未发布 · 状态文档/台账/契约模板/`.active` 由**插件直接落盘**（`sandboxPolicy.resolve({session})` + `fs.writeText`，仅限项目根之内），失败才回全文交会话 `write`。运行时依赖只有 `yaml`（装进 profile 后由宿主解析层提供），其余为 `node:` 内置模块。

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

**路线二（pnpm 装不动时兜底）：物化声明。** 旧 pnpm 建的 profile 会以 `ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF` 失败（在 profile 跑一次 `pnpm install` 可修）；此时用 `install.mjs`：复制包到 `<profile>/node_modules/dsh-dev-workflow/`，并把包根 `cordis.patch.yml` 正文逐字夹进 profile 用户补丁层：

```powershell
node install.mjs --dry-run          # 先看要写什么
node install.mjs --profile web      # 写进 $DSH_HOME/profiles/web
node install.mjs --profile desktop  # 桌面版；裸名 = $DSH_HOME/profiles/desktop
node install.mjs --uninstall        # 改走路线一后撤掉受管段
```

组合层由 **HMR 生效**（监听 profile manifest 与用户 `cordis.patch.yml`；插件 `lib/` 源码不在默认监听范围，改它要重启）。验证要**三步**：① `node scripts/check-host-contract.mjs` 退出码 0（比对预设行列表、包是否存在，并静态检查 `subagent`/`agentTeams` 的 API 形状）；② 新建会话的预设名册里「工作流模式」那张卡片没有「加载失败」红字；③ **真实冒烟**——在该工作流会话里 `relay action=providers` 应列出 provider，`relay_spawn role=pm` 应回 `status:spawned` / `transport:subagent`（看到 `startActivation ... TypeError` 就是宿主/插件契约漂移，检查器看不出来）。⚠️ `plugin_manager list_plugins` 里 `preset-dsh-dev-workflow` 的 `fiberPhase=active` **不能当验证**——它只说明声明行挂上了，预设内部的挂载失败不会改变它。另：status/spawn 回执带 **lib/ 源码指纹**（`versions.build.changed`），只改 `lib/` 不升 `package.json` 版本时也会提示"源码已变，重启 DSH"。

> ⚠️ 两条路**只走一条**（都做会留两份同 id 声明，后应用的 profile 补丁层会静默覆盖 bundle 层）。已通过 bundle/link 装过时，路线二会以退出码 2 拒绝——先 `dsh plugin remove dsh-dev-workflow`。别在 profile 跑 `npm install`（那是 pnpm 工程），也别往 `cordis.patch.yml` 插**顶层** `- id: dsh-dev-workflow` 行（会挂到每个会话）；正确形状是缩进在预设的 `config.plugins` 里。

## 一分钟上手

```
relay action=kickoff goal="给订单服务加一个取消接口"   # 默认只派协调者 @pm;要一次派齐传 roles=["all"]（插件直写初始状态文档）
workflow_state_status                                  # 门 / 档案 / 待办 / 需求确认门 / 落盘对账
relay action=status                                    # 通道 / subagent 树 / 任务板 / 等待图 / 熔断 / 台账
relay action=ledger                                    # 台账全文：插件直接写盘，失败才回全文交会话 write
relay action=ledger sinceSeq=0                         # 增量视图：只显示 seq>0 的行（落盘仍是全量）
relay action=arbitrate                                 # 仲裁队列默认 peek 只读；drain=true 才取（limit 默认 20，1–100）
relay action=archive                                   # 收口：保留历史、清等待/解绑、interrupt 绑定子会话、只删**本项目**任务、写终态台账（并清 enteredRoles）
```

开工**不需要先建文件**：`.active`、插件记忆、已有状态文档、「选中 dsh-dev-workflow 预设」任一即可。关闭**自动激活**：`.active` 写 `off`（压过四种激活来源；状态类工具与技能随之隐身，但 `relay_spawn`/`send` 不是激活来源、仍可用）；`relay action=deactivate` 撤销开工记忆并抑制预设自动激活（跨重启生效，下次显式开工解除）。要连 `relay` 也停，得删 `.active`/状态文档或让会话离开该预设。

## 0.1.0-alpha 变更（流程/需求门/阶段）

- **独立审批工具 `workflow_state_approve`（D-7）**：登记「用户已确认需求最终稿」不再只是 `save` 的旁参数。默认要求登记前 30 分钟内主会话调用过 `ask_user_question`；没有证据回 `evidence_required`，确需自证要显式 `selfCertified=true`（回执/台账红字）；`track` 档无证据放行但标红。只有主会话能调。
- **机器可读阶段（F-04）**：`workflow_state_save phase=pm|arch|be|fe|qa|done` 在状态文档头部写 `dsh-dev-workflow:phase` marker；`status`/`load` 读回 `phase/phaseAt/phaseNext`，render 显示「阶段:arch → 建议下一位 @be」。非法 phase 不覆盖旧 marker，只回执点名。
- **D-1/D-6 正式生效**：`kickoff` 默认只派协调者（`roles=["all"]` 才全派）；主会话派未确认生产角色默认 `bypass_required`，显式 `bypass=true` 才放行（回执/台账红字）。
- **QA 静态审查（D-2）**：QA 人设/文档不再承诺「独立跑测试/通过率/独立复算」；测试证据由 @be 交原始输出。

## 0.0.7 变更（协作语义批次）

- **主会话身份**：主会话发消息省略 `from` **一律记 `(主会话)`**，不再冒充协调者；显式 `from=<角色>` 才是代记账，且**不建立被代角色的等待边**（回执 `delegatedByMain`）。
- **回复闭合**：回覆正在等它的角色时**即使自己也在等别人**也会闭合对方等待（投递成功才闭合）；超时后的迟到回覆按 `reply` 处理，不新建等待。
- **`profile=` 默认单次**：不落盘改项目档案；要固定传 `setProfile=true`。
- **等待图健壮性**：干跑零副作用；旧边 hydrate 补 `since` 并标 `legacy`；status 只读扫描等待环（`waitCycles/suspectedDeadlock`）；跨进程合并后协调器重新 hydrate；投递按 `forward/notice/escalate` 分类，通知不再冒充送达。
- **存储**：Windows `renameSync` 对 EPERM/EBUSY 重试 3 次；崩溃残留锁临时文件开机 + 运行期周期清理；仲裁截断记 `originalBytes/truncated`，回执明说"原文已截断"。
- **根/stateName 归一**：`canonicalRoot` 贯穿所有 key；`state.json` 加载即迁移旧键（先备份 `state.json.bak-<ts>`，幂等，失败不写盘）；`stateName` 单一消毒器，回执显示实际路径并点名替换。
- **档案/技能**：`profiles.json` 每次重读、解析失败保留上次成功表并点名、数值字段非负校验；技能缓存随 `use/save 切名/deactivate/archive` 主动失效；`roleSkills:"always"` 与 ambiguous 在状态面如实生效。
- **只读台账**：只读角色只拿行数 + 最近 5 行摘要，不回 30KB 全文。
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

## 八个工具

| 工具 | 作用 |
|---|---|
| `relay` | 互呼编排：12 个 action，含 `kickoff`、`ledger`（`sinceSeq` 仅增量显示，落盘始终全量）、`arbitrate`（默认 `peek`；`drain=true` 按 `limit` 取，默认 20/上限 100）、`archive`、`cleanup` |
| `relay_spawn` | 派角色：同一棵 subagent 树里建子会话（cwd=项目根；有 Team 任务板时建任务并分配）；只读角色不许派；**所有 `relay_spawn` 仅协调者/主会话**；`force` 仅协调者/主会话；`profile=` **默认单次不落盘**（要固定传 `setProfile=true`）；归档项目回 `status:'archived'` |
| `workflow_state_status` | 激活门/档案/待办/契约/需求门；带 `persistCheck` 落盘对账与 `.active` 告警 |
| `workflow_state_load` | 读回状态文档（分节解析 + 头尾各 1024 字摘要，`summaryElided`/`summaryTotal`） |
| `workflow_state_save` | 渲染状态文档并**插件直写**（`written:true`；失败才回 `documentText`+`writeError`），回执带 `documentSha256`/`bytes`；`phase=` 写机器可读阶段 |
| `workflow_state_approve` | **独立审批入口**：登记「用户已确认需求最终稿」；默认要求 `ask_user_question` 证据，无证据须显式 `selfCertified=true`（红字）；钉需求文档字节指纹 |
| `workflow_state_use` | 多流程并行：切到 `流程状态-<需求名>.md`，并直写 `.active`（不带 BEGIN/END 标记） |
| `api_contract` | 契约 `guide`/`template`/`lint`/`checklist`/`status`；`template` 由插件直写但**目标已存在默认拒绝**（`force=true` 先备份到 `docs/api/.backup/` 再覆盖；只读角色不代写） |

## 档案（3 份内置 + 自定义）

| 档案 | 角色 | 适用 |
|---|---|---|
| `standard` | pm / arch / be / fe / qa（协调者 pm） | 完整流程 |
| `lean3` | pm / be / qa | 小需求/原型期 |
| `review` | arch / qa（均只读） | 只做评审与质检，不产出代码 |
| `platform6`（示例，非内置） | pm / arch / be / fe / dba / qa | 大项目 |

> `platform6` 来自 `${DSH_HOME:-~/.dsh}/dsh-dev-workflow/profiles.json`，样例见 [`examples/profiles.platform6.json`](./examples/profiles.platform6.json)；没有该文件时指定它会回落 `standard`（回执点名 `unknownProfile`）。自定义档字段与合并语义见 [`使用说明.md`](./使用说明.md) §五。

## 角色间直连（同一棵 subagent 树）

- **通道**：`relay action=send` 用 `subagents.sendMessage(sender=发起角色本人, targetId=绑定的子会话 id)` **直投**（回执 `投递:✓ subagent-direct → agent=<id>`）。直投抛 `UNAUTHORIZED`/目标不在树里时**只回落一次**「调度者(root)代投」（`via=scheduler-proxy`），回执带 `fallbackFromDirect`/`directError`；命令面看 `relay action=status` 的 `通道:` 行。**没有** Team mailbox / 具名成员。
- **主会话地址**：`to=lead` / `to=main` / `to=(主会话)` 等价——角色要问用户/要调度者拍板都走这条（`status` 回执里是 `mainAddress:"lead"`），主会话找角色写角色 id。主会话**省略 `from` 时一律记 `(主会话)`**，不再按目标猜协调者；要代某角色记账必须显式 `from=<角色>`，且**不建立被代角色的等待边**（回执 `delegatedByMain`）。`from===to` 会被拒绝（`self_send`），主会话也不会在等待图里留下自己的边。
- **子会话名**：宿主分配的模型侧名字（1–32 个小写字母/数字/连字符，字母开头，不能是 `lead`）。插件按「槽里记的名字 → 裸角色名 → `<role>-<项目短哈希>` → 自动名」依次试，被占/非法就回退并在回执标 `nameFallback`；`status verbose=true` 的「本项目子会话名」可查。
- **Agent Teams = 任务板**：`relay_spawn`/`kickoff` 派角色前建一条任务，派出后 reassign 给子会话（回执 `taskBoard:{enabled,taskId,assigned,error}`）；角色用 `team_task_list` 看板、`team_task_update action=complete` 收尾。Team 未启用则跳过（`taskBoard.enabled:false` + 原因），插件**不替你开启**。
- **人格/环境约束/档位**：人格与环境约束随**开场指令**注入（`startActivation` 没有 persona 字段；回执 `personaMode/envNotesMode:"prompt"`）；`model`/`reasoningEffort` 透传到顶层 `agentOptions`，**provider 支持就生效**（`agentOptionsApplied`），不支持时回 `agentOptionsUnsupported` 并继承父会话档位。
- **权限**：`relay_spawn` 与 `kickoff` 本身只有**协调者或主会话**能调；`force=true`（换人前先 interrupt 旧会话，回执 `forceInterrupted`）与显式 `profile=` 仍仅协调者/主会话，否则 `spawn_denied`/`kickoff_denied`/`force_denied`/`profile_denied`。

## 需要知道的边界

- **环境事实按平台注入**：`ENV_NOTES` 分 win32/posix 两套，`feature` 按 `process.platform` 选；Windows 的 PowerShell 5.1/GBK 事实不会注入到 macOS/Linux 角色。
- **插件会直接写工作区**：状态文档/台账/契约模板/`.active`/kickoff 初始状态文档都由插件按 `sandboxPolicy.resolve({session})` + `fs.writeText` 落盘（仅限项目根之内）；失败才回落「插件回全文 → 会话 `write`」，回执带 `written:false`/`writeError`/`documentText`，只读角色调用不代写（`READONLY_CALLER`）。
- **需求确认门**：`kickoff`/`relay_spawn` 在生产角色**首次入场**处按需求文档（默认 `docs/workflow/项目经理.md`）**原始字节** SHA256 拦截（GBK 文档改内容也会漂移；读不出单列 `doc_unreadable`）；文档一改，「用户已确认」自动作废。登记只收主会话（`workflow_state_save requirementApproval={by:"user"}`）；被拦是 `deferred` 不是失败。四条出路：主会话登记 / `.active` 写 `approval=skip` / `requirementApproval:"track"|"off"` / 角色档案 `awaitRequirement:false`。`archive`/`deactivate` 清 `enteredRoles`，重开时生产角色重新受约束。
- **只读角色**是「allow-list + 不直接持有写工具」而非沙箱：先在子 agent 作用域逐名 `restrict({deny})` 收走已知写/派生工具，再挂 **agent 级 `guard`**（白名单外的任何工具名一律拒绝，含宿主未来新增工具），最后执行期校验（`readonly_denied`/`READONLY_NOT_READY`）——三层各自在回执自证；加固两层都失败不记账并持续重试。逃生口 `readonlyUnsafeAllow` 默认空、需用户显式配置。身份表独立于可清绑定，解绑后不 fail-open。
- **单等待位**：一个角色同时只等一个人；已在等时互呼只送达不进等待图（`busyMerged` 计数），用 `relay action=release from=<角色>` 或超时释放。
- **回复投递失败不丢等待边（F-03）**：只有投递成功才闭合等待；失败/熔断时原边保留，回执带 `replyWaitPreserved` 与 `nextActions`。
- **落盘对账（M1）**：`save` 回执带**正文**指纹（不含 BEGIN/END），`status` 回执 `persistCheck:{match,expected,actual,...}` 对账——一致 `true`、漂移 `false`、无记录 `null`（不冒充一致）；`status` 只读不写盘；超时等待也可用 `relay action=cleanup` 显式释放，`inactive` 不自动释放。`.active` 无法识别的行给 `gateWarnings`/`gateWarn` 告警（拼错仍按"文件存在"计）。
- **未确认即派活留痕（F-02）**：主会话放行但回执带 `bypassed`、台账记一笔；角色子会话没有这条路（被拦）。
- **契约 lint**：`ERROR>0` 即 FAIL；`no_specs`（空集）与 `pass_with_skips`（覆盖面不足）**都不算通过**；findings 内联 40 条（`full=true` 取全量），跳过明细只留 20 条。
- **技能门**：24 份技能 = 21 角色 + 2 引导 + `api-architect`；角色技能按「激活门 + 当前档案角色集」收窄（standard 24 / lean3 21 / review 12）；`api-architect` 由 `apiSkill`/`enableApi` 单独控制；两份引导技能只看激活门。激活/切档/显式 profile 派角色会主动让技能目录缓存失效。按需**挑 1–2 个**加载。⚠️ 已知限制：宿主 `SkillProvider.list` 只接收 cwd，插件只能按**档案**取角色集并集，**做不到按单个角色收窄**（`@be` 也会看到 qa/fe 的技能）——这是宿主契约限制，不是配置项。
- **`.active` 可选**：只有固定 `stateName=`/`profile=`、写 `off`、写 `approval=skip` 时才需要。
- **共享服务由调度者托管**：数据库/后端/dev server 等长驻进程只挂在主会话名下并自愈守护（角色会话结束会带走其进程），细则见 [`使用说明.md`](./使用说明.md) §6.8/§6.9。

## 谁装得上：预设即加载点

本插件**没有总开关，也没有宿主平面常驻行**：唯一组合行在包根 `cordis.patch.yml` 声明的预设里（`config.plugins` 最后一行 → `lib/feature.js`）。只有装了插件的 profile 列得出该预设（DSH 0.1.7 起 preset 声明式）；只有**选中该预设**的会话才装得上 8 个工具与 24 份技能；不用时新建会话选别的预设即可，插件包与运行态都留在磁盘上。

**行列表是快照，不是引用。** `config.plugins` = 宿主当前「标准模式」预设的行列表 + 末行 `dsh-dev-workflow`（只允许 `persona` 段落与末行不同）。DSH 升级会改标准预设，所以升级后要重新对一遍：

```powershell
node scripts/check-host-contract.mjs                 # 默认取运行中的宿主（由 DSH_INSTALL_DIR 推导），其次安装目录
node scripts/check-host-contract.mjs --app <asar>    # 或显式指定宿主 app.asar（也支持 --app=<asar>）
node scripts/check-host-contract.mjs --require       # 门禁模式：缺 asar/宿主源/预设 → exit 2（CI/发布用）
```

它会逐行比对宿主内置的 `@deepseek-ai/dsh-web-app/presets/standard.patch.yml`、检查快照引用的包在宿主里是否都存在；并从宿主源里静态核对 `@deepseek-ai/dsh-subagent` 的 `SubagentStartRequest` 是否仍把 `parent`/`prompt` 放顶层、`@deepseek-ai/dsh-agent-team` 是否仍是任务板（不是旧 mailbox）。包声明了 `engines.dsh` 时还会核对宿主版本（本包已不声明，故跳过）。**任何一行导入失败都会让整条预设判 broken**：设置/新建会话里那张卡片会打「加载失败」并显示原因，选中它也起不了会话。上一版快照（按 0.2.1-rc.3 对齐）的「加载失败」就是 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 这个子路径在 0.2.2 被删除导致的。

⚠️ 检查器会静态核对**行列表、包存在与两类 API 形状**（`SubagentStartRequest` 顶层字段、`agentTeams` 任务板方法），但它**不运行真实会话**，不能替代端到端验证。升级宿主后固定做：`relay action=providers` → `relay_spawn role=pm`，期望 `status:spawned` / `transport:subagent`；出现 `startActivation ... TypeError` 就是契约漂移。

对齐 0.2.2-rc.5 之后，本预设与标准模式的差异只剩 persona 段落与末行插件；随之而来的用户可见变化：`subagent`/`subagent_fork` 重新带 `provider`/`model`/`reasoningEffort` 参数并多一个 `list_subagent_models`（`modelSelection` + `modelDiscovery`）、随包多一行 `tool-office`、不再暴露 `apply_patch` 与 `interrupt_agent`。本包**只对标 0.2.2-rc.5**；更老的宿主上没有可用的兼容路径。

## 文档

- [`使用说明.md`](./使用说明.md) —— 完整手册：上手、工具/参数参考、阈值与约束、自定义档案、排障表、安装与生效规则、宿主标准预设同步（§2.4）

## 许可证

[MIT](./LICENSE) © 2026 Hachiware-Cat · 随包技能第三方来源见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)（其余为作者整理/改写，发布前需补齐上游归属）；本软件按「原样」提供，不含任何担保。
