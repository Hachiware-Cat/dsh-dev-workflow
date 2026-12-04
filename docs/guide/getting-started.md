# 快速上手（装与生效 · 10 分钟上手）

> 本册覆盖：**装与生效**（两条安装路线、文件位置、生效规则、宿主标准预设同步）、**10 分钟上手**、**kickoff/profile/需求门/开工检查** —— 新用户必需的路径。
> 工具/参数/阈值等细节看 [reference.md](./reference.md)；回执报错看 [troubleshooting.md](./troubleshooting.md)；手册总览回 [使用说明.md](../../使用说明.md)。
> 口径速览：4 个工具面（`relay` 15 个 action + `help`，共 16 个 action 枚举；`relay_spawn`、`workflow_state(action=status|load|save|use|approve)`、`api_contract`）+ 24 份随包技能；版本 0.4.1。

## 一、这是什么

插件**无总开关、无宿主平面常驻行**：唯一组合行在包根 `cordis.patch.yml` 的预设（`preset-dsh-dev-workflow` 的 `config.plugins` 末行→`lib/feature.js`）。只有**选中该预设的会话**才看得见 **4 个工具面**与 24 技能；新建会话选别的预设即可（包与运行态不删）。

| 概念 | 关键点 |
|---|---|
| **激活门**（四种来源，优先级见 reference） | 都不满足→状态类工具 `inactive`、24 技能隐身；`relay` 不受限 |
| **需求确认门** | 登记 `requirementApproval` 钉需求文档**原始字节** SHA256；未登记/已漂移→生产角色 spawn/send 被拦（每轮需求）；只收主会话；`.active` 的 `approval=skip` 是用户逃生阀（见 reference 的「需求确认门」） |
| **profile（档案）** | 纯数据（角色集+persona/只读/模型+relay 规则+状态文件路径）；可切、按项目记忆、免重启 |
| **角色会话** | `relay_spawn` 经 `subagents.startActivation` 派进**同一棵 subagent 树**（cwd=项目根；人格随开场指令注入）；Agent Teams 只是任务板 |
| **等待/熔断/仲裁** | 单等待位；每对角色每项目默认 10 分钟 **8 次**（`review` 12 次，可配）；超限/死锁进仲裁队列（节流，不是惩罚） |
| **随包技能** | 24 份=`api-architect`（+5 参考件）+**21 份角色联动**+**2 份引导技能**（`project-archive`/`api-docs`）；角色技能按档案角色集收窄，引导技能不收窄 |

> ⚠️ 门只挡**技能**不挡**工具**：4 个工具面在 apply 时无条件注册，未激活也可见、大多回 `inactive`。

角色：`pm`=① 项目经理=`项目经理.md`；`arch`=② 架构师=`架构师.md`；`be`=③ 后端开发=`开发者-后端.md`；`fe`=③' 前端开发=`开发者-前端.md`；`qa`=④ 质检员=`质检员.md`；`dba`（仅自定义档）无内置标签。

## 二、装与生效

### 2.1 安装

安装 = **包放到位 + 让组合加载它**。Node ESM，仅依赖 `yaml`。

```powershell
# 路线一(推荐):bundle —— 包根 cordis.patch.yml 即唯一组合行,装 bundle 即生效,不用 install.mjs
plugin_manager install_bundle(target = 本包目录)
dsh plugin --profile web add .\dsh-dev-workflow    # 从包目录上一级执行
dsh plugin --profile web remove dsh-dev-workflow   # 卸载

# 路线二(pnpm 装不动时兜底):install.mjs 物化声明
node install.mjs --dry-run          # 只看要写什么
node install.mjs                    # 默认 profile=$DSH_PROFILE,否则 web
node install.mjs --profile web      # 裸名=$DSH_HOME/profiles/web
node install.mjs --profile desktop  # 桌面版=$DSH_HOME/profiles/desktop
node install.mjs --profile <目录>    # 绝对/相对路径亦可
node install.mjs --uninstall        # 只撤受管段(包文件/旧目录留档不动)
node install.mjs --keep-legacy-dir  # 不动 <profile>/agent-presets/ 旧痕迹(默认改名留档)
node install.mjs --skip-copy        # 只写组合层,不重铺包文件
```

- 路线二做的事：包复制进 `<profile>/node_modules/dsh-dev-workflow/`，包根 `cordis.patch.yml` **逐字**夹进 `<profile>/cordis.patch.yml`；旧 pnpm 模块下路线一会报 `ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF`（profile 目录跑 `pnpm install` 即修）。裸装路线（`npm pack`→解包→`Copy-Item`）用安装器补：`node node_modules\dsh-dev-workflow\install.mjs --profile <profile 目录>`。
- 安装器**幂等**；`--uninstall` 清回 `[]`。profile 已 bundle/link 装过本包时，物化安装返回 退出码 **2** 拒绝，先 `dsh plugin remove dsh-dev-workflow`。
- ⛔ **npm 走不通**（`0.0.1` 已于 2026-09-16 撤回，`0.0.5` 也未发布、`/latest` 404）。⚠️ **两条路只走一条**（都做会两份同 id 声明，后应用的 profile 补丁层**静默覆盖** bundle 层）。
- 组合层改完由 **HMR 监听生效**（监听 profile manifest 与用户 `cordis.patch.yml`；插件源码 `lib/` 不在监听范围，改它需重启）。
- 装成确认：`plugin_manager` 里出现 `include:preset-dsh-dev-workflow`，新建会话的预设名册里「工作流模式」没有「加载失败」红字；再跑 `node scripts/check-host-contract.mjs` 退出码 0（见 2.4），**并做真实冒烟**：`relay action=providers` 能列出 provider、`relay_spawn role=pm` 回 `status:spawned`/`transport:subagent`；若报 `startActivation ... TypeError` 就是宿主/插件契约漂移（检查器看不出）。⚠️ 只看 `fiberPhase=active` 不够——它只说明声明行挂上了。

三条禁令：① profile 目录别跑 `npm install`（pnpm 工程；包管理器走 `dsh plugin`/`plugin_manager`）。② 别往 profile 的 `cordis.patch.yml` 插顶层 `- id: dsh-dev-workflow` 行（那是**宿主平面**行，会把 4 个工具面与 24 技能挂到**每个**会话；正确形状是**缩进**在预设 `config.plugins` 里）。③ 改 preset 只改**包根**；profile 那份由 `install.mjs` 逐字物化。组合层注释见 [`docs/preset-notes.md`](../preset-notes.md)。

### 2.2 文件位置

| 项 | 位置 |
|---|---|
| 插件/技能 | `<profile>/node_modules/dsh-dev-workflow/`；`skills/` 24 份（6 份带附件） |
| 组合补丁段 | 物化路线：`<profile>/cordis.patch.yml` 受管段；bundle 路线无 |
| 宿主契约检查 | 包内 `scripts/check-host-contract.mjs`（只读；`scripts/asar-read.mjs` 是它与宿主版本自检共用的 asar 读取器） |
| 插件私有状态 | `${DSH_HOME:-~/.dsh}/dsh-dev-workflow/state.json`（等待图/熔断/绑定/台账/仲裁/计数/最近 lint/开工记忆），在插件侧、不落工作区 |
| 自定义档案 | `${DSH_HOME:-~/.dsh}/dsh-dev-workflow/profiles.json`（可选）。⚠️ **在会话工作区之外**：沙箱拒写，插件不代改；需要用户在自己的终端编辑（或用户批准） |
| 人工入口预设 | **默认不装**；要人工以角色身份开会话自建 preset，角色表见 reference 的「档案与自定义」 |
| 项目侧 | `AGENTS.md`（项目根，DSH 自动注入；`project-archive`）、`接口文档.md`（`api-docs`）、`流程状态.md`、`协作台账.md`、各角色产出、`docs/api/`；`docs/workflow/.active` 可选 |

**插件会直接写工作区**（0.0.5）：状态文档/台账/契约模板/`.active`/初始状态文档由插件按 `sandboxPolicy.resolve({session})` + `fs.writeText` 落盘（仅限项目根之内）；失败才回落「插件回全文 → 会话 `write`」（口径见 reference 的「落盘铁律」）。

### 2.3 生效规则

| 改了什么 | 何时生效 |
|---|---|
| 插件包本体（`lib/`） | **要重启 DSH**。HMR 只监听组合层（profile manifest、用户 `cordis.patch.yml`）；只改 `lib/` 不重启时进程内仍是旧代码，回执 `versions.build.changed` 会提示 |
| 组合层（profile `cordis.patch.yml`）、预设组合级配置 | **就地生效**（HMR）；bundle 层 preset 行改动要 `plugin_manager` 把该 bundle 关→开一次，或重启 |
| `profiles.json` | 立刻（每次调用重读） |
| `.active`、项目文档、`SKILL.md` 正文 | 立刻（正文读文件） |
| `SKILL.md` 的 `description`/`name` | 约 2 秒内（mtime 指纹刷缓存） |

**确认装成**：status 首屏 `插件:dsh-dev-workflow v0.4.1(本进程已加载)`——版本来自源码常量（`lib/constants.js` 的 `VERSION` 与 `package.json` 一致），只证明**本进程**加载过这个包；磁盘 `package.json` 版本不一致时回执告警 `versions.mismatch`，换过 `lib/` 代码后要自己重启确认（另带 `versions.build.changed`：只改 `lib/` 不升版本也会提示"源码已变，重启 DSH"）。同屏 `通道:subagent 树(…直投…失败回落调度者代投)`、`subagent 树:N 个成员`、`任务板:`；`verbose=true` 另有「本项目子会话名」。宿主 ready 日志同样只有 `通道=subagent-direct(同树直投;失败回落调度者代投)` 或 `unavailable(subagents 服务缺失)`（apply 时刻采样）。

### 2.4 与宿主标准预设的同步（DSH 升级后必做）

包根 `cordis.patch.yml` 的 `config.plugins` 是**宿主「标准模式」预设的一份快照** + 末行 `dsh-dev-workflow`；只允许 `persona` 段落与末行跟标准预设不同。DSH 升级会改标准预设的行，所以升级后跑一次：

```powershell
node scripts/check-host-contract.mjs                    # 默认取**运行中**的宿主(由 DSH_INSTALL_DIR 推导),其次安装目录
node scripts/check-host-contract.mjs --app <app.asar>   # 显式指定宿主(也支持 --app=…;--require 为门禁模式)
node scripts/check-host-contract.mjs --require          # 找不到宿主按失败算(CI 用,退出码 2)
```

退出码：`0` 一致 / `1` 漂移 / `2` 无法检查。它做四件事：逐行比对宿主内置 `@deepseek-ai/dsh-web-app/presets/standard.patch.yml`（行 id/name/disabled/isolate/config；行顺序不比较）、检查快照引用的包在宿主 asar 里是否存在、从宿主源静态核对 `SubagentStartRequest` 是否仍把 `parent`/`prompt` 放顶层、核对 `agentTeams` 是否仍是任务板（不是旧 mailbox）；包声明了 `engines.dsh` 时再核对宿主版本（本包已不声明，故跳过）。

**它的覆盖面有边界**：不运行真实会话，也不校验工具的**运行时返回值**；签名/实现漂移仍可能只在冒烟里暴露。所以升级/换包后必须**真实冒烟**：

```powershell
# 新建一个选中「工作流模式」预设的会话,然后:
relay action=providers          # 应列出 provider,并显示探测来源 via
relay_spawn role=pm             # 期望 status:spawned、transport:subagent、agentId 非空
```

看到 `startActivation`/`spec.parent` 一类 `TypeError`，就是**宿主/插件契约漂移**（预设卡片可能仍是绿的）：按宿主版本对齐 `lib/spawn-tool.js` 的 spec 形状，或把宿主退回 0.2.2-rc.5。

**为什么一行都不能错**：`@deepseek-ai/dsh-agent-preset` 挂载预设时对 failed 行零容忍——任何一行导入失败或激活抛错，整条预设判 broken：设置/新建会话里那张卡片打「**加载失败**」并附原因，选中它也进不了会话。⚠️ 这时 `plugin_manager list_plugins` 里 `include:preset-dsh-dev-workflow` 仍是 `fiberPhase=active`（它只说明**声明行**挂上了，预设内部的挂载失败不改变它），别拿它当验证。

当前基线（0.2.2-rc.5）相对上一份 0.2.1 快照的差异：

| 行 | 0.2.2-rc.5 的写法 | 旧快照为什么会坏 |
|---|---|---|
| ~~`tool-subagent-list-agents`~~ | **删除**：`list_agents` / `wait_agent` 由 `tool-subagent-control` 主入口无条件注册 | 子路径 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 被删 → 导入失败 → **整条 broken**（宿主升到 0.2.2 后预设显示「加载失败」正是它） |
| `tool-subagent` | `modelSelection: true` + `modelDiscovery: true` | 旧键 `modelSelectionSettings` 被 schemastery 当未知键静默吞掉 → 子 Agent 的 `provider`/`model`/`reasoningEffort` 与 `list_subagent_models` 静默消失（不报错，更难发现） |
| `tool-office` | 新增一行 | 少这行不报错，只是预设缺 office 工具 |
| `skill-filesystem` | 加 `customSkillDirs`（指向 `dsh-agent-preset/skills`） | 少它则宿主随包技能（如 `dsh-doc`）不在本预设的技能目录里 |
| `tool-fs` | `applyPatch: false` | 缺省会多暴露 `apply_patch` |
| `tool-subagent-control` | `interrupt: false` | 缺省会多出 `interrupt_agent` |
| `tool-plugin-manager` | `disabled: !!js "!ctx.get('profileContext')"` | 写死 `disabled: true` 会与标准模式的开关不一致 |

升级后的固定动作：① 跑检查器；② 按 FAIL 行改**包根** `cordis.patch.yml`（物化路线再重跑 `install.mjs`）；③ 重挂 bundle（`plugin_manager` 关→开）或重启，确认预设卡片没有红字；④ **真实冒烟**（`relay action=providers` + `relay_spawn role=pm`）。

## 三、10 分钟上手

目标：空工作区 → 需求确认 → 角色分工 → 静态审查 → 状态/台账落盘。所有回执先报**项目根/门/通道**，别跨项目复用结论。

**1 开工（默认只叫协调者）** `relay action=kickoff goal="做一个任务清单 API"`：确保激活→**默认只派 @pm**→插件直写初始 `流程状态.md`（失败才回全文交你 `write`）。要一次派齐显式 `relay action=kickoff roles=["all"]`（不传 `roles` 时回执 `rolesDefaulted:true`）。也可用 `relay_spawn role=pm` 逐个开工（首条成功即激活）。
> ⚠️ 需求终稿确认前 `@be`/`@fe`/`@dba` 进 `deferred`（不是失败）；`@pm`、只读、`@arch` 照派（四条出路见 reference 的「需求确认门」）。

**2 确认需求（需求门）** 主会话先 `ask_user_question` 问用户，再 `workflow_state action=approve note="用户确认了验收标准"`；没有证据回 `evidence_required`，确需自证传 `selfCertified=true`（红字留痕）。用户侧逃生：`docs/workflow/.active` 写 `approval=skip`。需求文档改一版，指纹自动作废、要重新登记。旧入口 `workflow_state_save requirementApproval={by:"user"}` 仍兼容。

**3 开工检查/选档案** `workflow_state action=status`（未激活会直接告诉你零设置怎么办：回执 `inactive | 激活门:inactive(未激活)` +"直接 kickoff 或 relay_spawn,首用即自动开工"）。`relay action=profile` 看当前+可用；`relay action=profile profile=lean3` 切换（写插件状态，按项目记住；有旧角色/等待时需 `confirm=true` 清场）。

**4 派角色（kickoff 已代劳则跳过）**

```
relay action=kickoff roles=["all"]        # 一次派齐当前档案
relay_spawn role=arch prompt="等 pm 的需求,先读 docs/workflow/项目经理.md"
relay_spawn role=be   prompt="按契约实现,交自测原始输出"
relay_spawn role=fe   prompt="按契约接前端,必要时先 mock"
```

回执首屏报通道（`通道:subagent 树(直投/代投同树)`）与 `transport:subagent`，再是角色标签、`provider=spawn`、`agentId`、`subagentName`、`profile=standard`、`personaMode:"prompt"`、`taskBoard`（启用时）。生产角色未确认时回 `bypass_required`；**只有主会话**可 `bypass=true` 放行（回执/台账红字）。

**5 互呼（自动投递，无需再调 `send_message`）**

```
relay action=send from=pm to=arch msg="表结构请确认"
→ coordination=proceed | 投递:✓ subagent-direct → agent=<id>
→ 回覆: relay action=send from=arch to=pm msg=<回覆>,自动闭合等待
```

发件人=角色本人（`subagents.sendMessage` 同树直投）；直投失败自动回落**调度者代投**（回执 `fallbackFromDirect`/`directError`，`via=scheduler-proxy`）。`from`/`to` 可写 `@arch` 这种带 `@` 的形式（插件归一）；`from` 与调用者登记身份不符回 `from_spoofed`。角色也可直接 `send_message`（target 写子会话的模型侧名字，单项目通常就是角色 id）；要问用户/找调度者用 `to=lead`（`main`/`(主会话)` 等价）；**主会话省略 `from` 时一律记 `(主会话)`**（不再冒充协调者；要代某角色记账必须显式 `from=<角色>`，且**不建立被代角色的等待边**，回执带 `delegatedByMain`）。`from===to` 回 `self_send`，主会话不持有等待边。旧 Team mailbox 的 `fallbackFromTeam`/`teamSendCapability` 已不存在。

**6 QA 静态审查** @qa 是**只读静态审查**角色：不能执行测试/命令，只核代码、契约、需求与 @be 交的证据（命令+采集时刻+原始输出/通过率）。`api_contract action=lint` 必须 ERROR 0 且 `verdict=pass`（`no_specs`/`pass_with_skips` 不算通过）；逐条核对用 `api_contract action=checklist brief=false`（默认 `brief=true` 只回关键段）。

**7 落状态文档** `workflow_state action=save role=arch phase=arch nextStep="④ 质检员" outputs=["架构:docs/workflow/架构师.md"]`：回执 `written:true` 即插件已写 `docs/workflow/流程状态.md`；失败才回正文 `documentText` + `writeError`，由你 `write`。直写失败且正文 > **8000 字符**时默认只回摘要 + 写盘指令；要全文传 `full=true`。

**8 台账投影（需要时）** `relay action=ledger`：插件直写 `docs/workflow/协作台账.md`（失败才回全文）；直写失败且台账 > **8000 字符**时默认只回摘要 + 最近 5 行预览，要全文传 `action=ledger full=true`。`sinceSeq=<上次 lastSeq>` 只让**显示**变增量（落盘仍是全量，别拿增量覆盖）。

**9 异常时** `relay action=status` / `relay action=release from=be` / `relay action=arbitrate`（默认 peek 只看摘要不清空）/ `relay action=arbitrate drain=true`（按 `limit` 取，默认 20、上限 100，不再一次清空；唯一副本不可逆）。不确定某个 action 怎么用，先 `relay action=help`。

**10 收口** `relay action=archive`：标归档、interrupt 绑定子会话、只删**本项目**任务、清等待/解绑、写终态台账、清 `enteredRoles`，保留槽与台账历史；之后 `send` 回 `archived`，重新开工 `kickoff`（清归档标记）。

`.active` 仍支持但**降级可选**：`active`（显式激活）/`stateName=需求名`（多流程，切到 `流程状态-<需求名>.md`）/`profile=lean3`（固定档案）/`off`（显式关闭）。未激活项目状态类工具一律 `inactive`、不生成文档，24 技能不出现；`relay` 不受限。

## 四、开工检查清单

新会话/换机器/升级 DSH 后，按这个顺序确认（都不修改文件，除 `kickoff`/`relay_spawn` 是真实开工动作）：

1. **只读自检**：`node scripts/doctor.mjs --profile <web|desktop>` —— profile/包/组合层/state/档案/待处理项，PASS/WARN/FAIL + 下一步。
2. **宿主契约**：`node scripts/check-host-contract.mjs --require` 退出码 0（2.4）。
3. **预设卡片**：新建会话的预设名册里「工作流模式」无「加载失败」红字。
4. **真实冒烟**：`relay action=providers` 列出 provider；`relay_spawn role=pm` 回 `status:spawned`/`transport:subagent`。
5. **项目面**：`workflow_state action=status`（未激活看 `inactive` 提示）；`relay action=profile` 看当前档案；`docs/workflow/.active` 只在需要固定 `stateName=`/`profile=`/`off`/`approval=skip` 时才写。
6. **再开工**：`relay action=kickoff goal="…"`（或 `relay_spawn role=pm`）。

## 五、下一步

- 要查某个 action/参数/回执字段、阈值、档案字段、技能归属 → [reference.md](./reference.md)。
- 回执报错、门拦人、安装/预设异常 → [troubleshooting.md](./troubleshooting.md)。
- 只想知道手册怎么分册 → [使用说明.md](../../使用说明.md)（索引）。
