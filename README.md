# dsh-dev-workflow

> 把「多个 AI 角色协作做一个软件项目」从**靠模型自觉转述**变成**由插件保证送达**。

DSH（DeepSeek Harness）插件：**七个模型工具 + 25 份随包技能 + 四份角色档案**。
每个角色是一个独立会话（带自己的角色人格）：装了 Agent Teams 的部署上，角色是 Team 的**具名成员**，
互呼由 mailbox **直达队友**（发件人就是发起角色本人）；没有它的部署原样回落旧通道（子会话 + 调度者代投）。
等待关系、熔断窗口、仲裁队列、台账、开工记忆全部落盘，跨重启保留。

**版本 0.0.3** · 运行时依赖只有一个：`yaml`（解析技能 frontmatter，与 DSH 自带的
`dsh-skill-filesystem` 用同一份；装进 profile 后由宿主的模块解析层提供），其余一律 `node:` 内置模块。

---

## 安装

⛔ **npm 上当前没有可用版本**（唯一发布过的 `0.0.1` 已于 2026-09-16 撤回，注册表 `/latest` 返回 404），所以从 npm 装这条暂时走不通。**从仓库拿到源码后，先在包目录里装一次依赖**（唯一的运行时依赖 `yaml`），再按下面任一条装进 profile：

```powershell
cd dsh-dev-workflow ; npm install        # 本地安装前先在包目录装一次依赖
```

**路线一（官方，推荐）：装成 bundle。** 包根 `cordis.patch.yml` 就是本插件唯一那一行组合行 ——
声明预设 `dsh-dev-workflow`，它的 `config.plugins` 最后一行把自己（`lib/feature.js`）挂进该预设的
standing scope。bundle 装进来，这一行随包生效，**不需要再跑 `install.mjs`**：

```
plugin_manager install_bundle(target = 本包目录)
dsh plugin --profile web add .\dsh-dev-workflow               # 等价的终端命令
```

**路线二（pnpm 装不动时的兜底）：物化声明。** 若 profile 的 `node_modules` 是**旧 pnpm** 建的，
`plugin_manager` / `dsh plugin` 都会以 `ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF` 失败
（在 profile 目录跑一次 `pnpm install` 重建 modules 目录即可修好）。这时用 `install.mjs`：
它把包复制进 `<profile>/node_modules/dsh-dev-workflow/`（预设里那行 `name: dsh-dev-workflow` 要靠它解析到），
并把包根 `cordis.patch.yml` 的正文**逐字**夹进 profile 的用户补丁层 `<profile>/cordis.patch.yml`（同时清理目录式 preset 留下的旧痕迹）：

```powershell
node install.mjs --dry-run        # 先看要写什么，不动文件
node install.mjs --profile web    # 写进 $DSH_HOME/profiles/web
node install.mjs --uninstall      # 改走路线一之后，撤掉这段受管段
```

`patchReload: 'live'` 的 profile（如 web）改完**由 HMR 就地生效**，名册里立刻出现「工作流模式」；
`startup` 的才需要重启 DSH。验证：`plugin_manager list_plugins` 里 `preset-dsh-dev-workflow` 的
`fiberPhase` 是 `active`。

> ⚠️ 两条路**只需走一条** —— 都做会得到两份同 id 的声明。
> 也别在 profile 目录里跑 `npm install`（那是个 pnpm 工程），更**别**自己往 `cordis.patch.yml`
> 插**顶层**的 `- id: dsh-dev-workflow` 行：那是宿主平面的行，会把七个工具挂到**每一个**会话上。
> 正确的形状是它缩进在预设的 `config.plugins` 里（包根 `cordis.patch.yml` 已经写好了）。

## 一分钟上手

```
relay action=kickoff goal="给订单服务加一个取消接口"   # 一次派齐当前档案的角色并投递开场指令
workflow_state_status                                  # 激活门 / 档案 / 待办 / 需求确认门
relay action=status                                    # 通道(team/legacy) / Team 名册 / 等待图 / 熔断 / 台账
```

**开工不需要先建任何文件**：`.active` 文件、插件记忆、项目里已有的状态文档、「进入 dsh-dev-workflow 预设」四条来源任一即可。
想关掉：`.active` 里写 `off`（压过一切），或 `relay action=deactivate`（抑制落盘、跨重启生效，下次显式开工才解除）。

## 七个工具

| 工具 | 作用 |
|---|---|
| `relay` | 互呼编排：10 个 action，含一句话开工 `kickoff`、台账 `ledger`、仲裁 `arbitrate` |
| `relay_spawn` | 派角色（有 Agent Teams = 注册成具名成员，否则派子会话）；**只读角色自己不允许派角色** |
| `workflow_state_status` | 读流程状态：激活门 / 档案 / 待办 / 契约 / 需求确认门 |
| `workflow_state_load` | 读状态文档全文（跨会话续跑） |
| `workflow_state_save` | 渲染状态文档全文并回传，由主会话落盘（插件自身无工作区写权限） |
| `workflow_state_use` | 多流程并行：切到 `流程状态-<需求名>.md` |
| `api_contract` | 契约 `guide` / `template` / `lint` / `checklist` / `status` |

## 四份档案

| 档案 | 角色 | 适用 |
|---|---|---|
| `standard` | pm / arch / be / fe / qa（协调者 pm） | 完整流程 |
| `lean3` | pm / be / qa | 小需求或原型期 |
| `review` | arch / qa（都是只读） | 只做评审与质检，不产出代码 |
| `platform6` | pm / arch / be / fe / dba / qa | 大项目 |

> 前三份**内置**；`platform6` 是**本机自定义档**，来自 `${DSH_HOME:-~/.dsh}/dsh-dev-workflow/profiles.json`。
> 没有这个文件的机器上指定它会**回落到 standard**（回执里会点名 `unknownProfile`）；要复现请把 `profiles.json` 一起带过去。
> 自定义档的 JSON 形状与逐角色字段见 [`使用说明.md`](./使用说明.md)。

## 角色间直连

- **有 Agent Teams 的部署**：`relay_spawn` / `kickoff` 把每个角色注册成 Team 的**具名成员**，`relay action=send` 经 mailbox 直达 —— **发件人就是发起角色本人**，回执写 `投递:✓ team-mailbox`（目标离线时是 `📥 已入队(待冷恢复)`：消息已安全落盘，**不要重发**）。角色自己也会拿到 Team 的原生工具，可以直接 `send_message` 队友（主会话是 `lead`）。
- **成员名不一定是角色 id**：Team 的成员名在**一个会话内全局唯一**，而角色 id 是档案固定的 —— 所以同一个会话里做**第二个及以后的项目**时，该项目的成员名会带**项目后缀**（`pm-3f2a1bce`），插件把「本项目角色 → 成员名」记在项目槽里，投递只认这份映射（`relay action=status` 的「本项目角色名」行）。**relay 的 `to=` 一律写角色 id**，换算由插件做；只有原生 `send_message` 的 target 要写成员名（会在角色的开场指令里告诉它）。
- **回落**：部署里没有 `agentTeams`、角色 id 不是合法成员名（`^[a-z0-9]+(?:-[a-z0-9]+)*$`）、或调用者本人不是该 Team 的成员时，原样走旧通道（continuable 子会话 + 调度者代投，回执多一个 `transport: "legacy"` 字段）。`relay action=status` 的 `通道:` 行与宿主日志的 `通道=` 报当前走哪条（`通道=` 是 apply 时刻的采样，运行时以 status 行/回执为准）。
- **三项代价（插件如实回报，不静默降级）**：① 人格改随**开场指令（首条消息）**注入，不再是 per-child 系统人格；② `toolFilter` 不可用 —— 旧通道那张 **allow 白名单不下发**，只读边界改由「插件在子会话作用域上补一次 `restrict({deny: 写授权})`」+ agent 级闸门 + 执行期校验三层承担（两层加固各自在回执里自证）；③ 每角色 `model` / `reasoningEffort` **不生效**（Team 的 spawn 不透传 agentOptions），角色继承调度者档位（回执打一行 `⚠️ 档位**未生效**`）。
- **成员名一次性、永不复用**：对已存在的成员 `relay_spawn force=true` 回 `team_name_taken`（**不会**换人）—— 直接投递即可，要全新实例只能**新开会话**；名册里若是**别人的** `failed` 记录，本项目会给它换一个没用过的别名照常派出，若是**本项目自己记下的**那个名字失败了，才回 `team_member_failed`（不静默换身份）；连别名都占满时回 `team_name_unavailable`。

## 需要知道的边界

- **插件写不了你的工作区**：状态文档 / 台账 / 契约模板一律「插件回全文 → 会话 `write` 落盘」。台账没落盘时 `status` 会提示「已有 N 行，但 `协作台账.md` **还不存在**」。
- **需求确认门**：`kickoff` 与 `relay_spawn` 在「生产角色**首次**入场」处拦下，判据是需求文档（默认 `docs/workflow/项目经理.md`）的 **SHA256 指纹** —— 文档一改，上次那句「用户已确认」自动作废。登记只收**主会话**（`workflow_state_save requirementApproval={by:"user"}`）；角色子会话问不到用户（`DELEGATED_CALLER`）。被拦下的角色在回执里是 `deferred`，**不是失败**。四条出路：主会话登记 / `.active` 写 `approval=skip` / 配置 `requirementApproval: "track"|"off"` / 档案里给角色写 `awaitRequirement: false`。
- **只读角色是「不直接持有写工具」，不是沙箱**：白名单之外还有 agent 级闸门，且**只读角色不允许 `relay_spawn`**（否则它能造一个可写的角色出来，回 `readonly_denied`）。⚠️ **Team 通道下 allow 白名单不下发**（`toolFilter` 不可用）—— 插件改为在子会话作用域上补一次 `restrict({deny: …})` 收走写授权（`write`/`edit`/`pwsh`/`bash` 等，回执 `只读收窄:✓` 或 `⚠️ 没补上(原因)`），闸门与执行期校验照旧。
- **通道由部署决定，没有手动切换的配置项**：装了 Agent Teams 就走 Team 直连，没装就回落旧通道。命令面看 `relay action=status` 的 `通道:` 行。
- **单等待位**：一个角色同时只等一个人。已在等别人时发出的互呼**只送达、不进等待图** —— `status` 会单列一栏「并线送达、但未被等待图追踪的互呼」，别与等待图混看。
- **契约 lint**：`ERROR>0` 即 FAIL；`no_specs`（一个都没扫到）与 `pass_with_skips`（有候选被跳过）**都不算通过**。
- **25 份技能**按**激活门 + 当前档案的角色集**双重收窄后才进技能目录；角色人设说的「联动技能按需加载」指**挑 1-2 个**，别一次全挂。
- **`.active` 是可选的**：只有要固定 `stateName=` / `profile=`、写 `off`、或写 `approval=skip` 时才需要它。
- **共享服务由调度者托管（角色会话不许当宿主）**：数据库 / 后端 / 前端 dev server 这类长驻进程只能挂在**调度者（主会话）**名下，并且要能自愈（守护循环）；角色会话随时会结束，它名下的长驻进程会跟着一起被杀。这条纪律随「环境约束」一起注入**每个角色**（细则见 [`使用说明.md`](./使用说明.md) §6.8/§6.9），`kickoff` 回执里也会再点一次。参考实现是一个守护循环脚本（探测端口 → 掉了就拉起 → 落日志，带自检开关），**不属于本插件**（插件本身不 spawn 任何进程）。

## 谁装得上：预设即加载点

本插件**没有总开关，也没有宿主平面的常驻行**。唯一的组合行写在包根 `cordis.patch.yml` 声明的那个预设里
（`preset-dsh-dev-workflow` 的 `config.plugins`，最后一行 = `name: dsh-dev-workflow` → `lib/feature.js`），所以：

- 只有**装了本插件**的 profile 才列得出这个预设（DSH 0.1.7 起 preset 是**声明式**的：一行
  `@deepseek-ai/dsh-agent-preset`）；
- 只有**选中该预设**的会话才装得上那七个工具与 25 份技能，其它预设一个字节都不装；
- 不用了就在新建会话时选别的预设 —— 插件包与运行态（`~/.dsh/dsh-dev-workflow/`）都留在磁盘上。

## 文档

- [`使用说明.md`](./使用说明.md) —— 完整手册：上手步骤、工具与参数参考、阈值与约束、自定义档案、排障表、安装与生效规则

---

## 许可证

[MIT](./LICENSE) © 2026 Hachiware-Cat

可自由使用、修改、再分发（含商用），保留版权声明即可。本软件按「原样」提供，不含任何担保。
