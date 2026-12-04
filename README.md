# dsh-dev-workflow

> 把「多个 AI 角色协作做一个软件项目」从**靠模型自觉转述**变成**由插件保证送达**的 DSH 插件。

**4 个工具面**（`relay` / `relay_spawn` / `workflow_state` / `api_contract`）+ **24 份随包技能** + **3 份内置角色档案**（可自定义）。
主会话是 subagent 树的根（模型侧名 `lead`），角色是 `subagents.startActivation` 派出的子会话（cwd=项目根，人格随开场指令注入），互呼经 `subagents.sendMessage` **直投**，失败才回落调度者代投。等待关系、熔断、仲裁、台账、开工记忆全部落盘，跨重启保留。

- 版本 **0.5.0**，只对标 **DSH 0.2.2-rc.5**（更老宿主上预设会被判 broken）；不声明 `engines.dsh`，npm 未发布。
- 运行时依赖只有 `yaml`。状态文档 / 台账 / 契约模板 / `.active` 由插件**直接落盘**（仅限项目根之内），失败才回落会话 `write`。

## 安装

⛔ npm 上没有可用版本，从源码本地装。先在包目录装一次运行时依赖：

```powershell
cd dsh-dev-workflow ; npm install
```

**路线一（推荐）bundle** —— 包根 `cordis.patch.yml` 就是唯一组合行，装进来即生效：

```
plugin_manager install_bundle(target = 本包目录)
dsh plugin --profile web add .\dsh-dev-workflow    # 等价终端命令
```

**路线二（pnpm 装不动时兜底）物化声明** —— 复制包到 `<profile>/node_modules/dsh-dev-workflow/`，并把包根 `cordis.patch.yml` 正文逐字夹进 profile 用户补丁层：

```powershell
node install.mjs --dry-run           # 先看要写什么
node install.mjs                     # 默认 $DSH_PROFILE，否则 web
node install.mjs --profile desktop   # 裸名 = $DSH_HOME/profiles/desktop
node install.mjs --uninstall         # 只撤受管段（包文件留档不动）
```

> ⚠️ 两条路**只走一条**（都做会留两份同 id 声明，后应用的补丁层静默覆盖 bundle 层）。别在 profile 跑 `npm install`（那是 pnpm 工程），也别往 profile 的 `cordis.patch.yml` 插**顶层** `- id: dsh-dev-workflow` 行（那会把工具挂到每个会话）。

**验证两步**：① 新建会话的预设名册里「工作流模式」没有「加载失败」红字；② 在该会话里 `relay action=providers` 能列出 provider、`relay_spawn role=pm` 回 `status:spawned` / `transport:subagent`。
⚠️ `plugin_manager list_plugins` 的 `fiberPhase=active` 不能当验证——它只说明声明行挂上了，预设内部挂载失败不会改变它。

## 快速开始

```
relay action=kickoff goal="给订单服务加一个取消接口"      # 开工：确保激活，默认只派协调者 @pm
relay action=kickoff roles=["all"]                       # 或一次派齐当前档案
relay_spawn role=be prompt="按契约实现取消接口，交自测原始输出"
workflow_state action=approve note="用户确认了验收标准"    # 需求门登记（仅主会话）
api_contract action=lint                                 # 必须 ERROR 0 且 verdict=pass
workflow_state action=save role=qa phase=done nextStep="收口"
relay action=ledger                                      # 插件直写协作台账
relay action=archive                                     # 收口：解绑、清等待、写终态台账
```

- 需求终稿确认前，`@be`/`@fe`/`@dba` 的 spawn/send 会被需求门拦成 `deferred`（**不是失败**）；`@pm`、只读、`@arch` 照派。
- `approve` 要求登记前 30 分钟内本会话问过用户（`ask_user_question`），否则回 `evidence_required`；确需自证传 `selfCertified=true`（红字留痕）。
- 不确定 action 用法先 `relay action=help`——它不解析项目状态，任何会话都能用。
- 安装细节、宿主预设同步、完整 10 分钟上手见 [快速上手](docs/getting-started.md)。

## 工具面

| 工具面 | 作用 |
|---|---|
| `relay` | 互呼编排：**15 个业务 action + `help`**。`kickoff` 开工、`send` 直投、`status` 只读面板、`ledger` 直写台账、`release`/`cleanup`/`arbitrate` 异常处理、`engine` 自动流控制、`archive` 收口 |
| `relay_spawn` | 派角色：同一棵 subagent 树里建子会话（cwd=项目根；有 Team 任务板时建任务并分配）。仅协调者/主会话可调 |
| `workflow_state` | 状态文档唯一入口：`status`/`load`/`save`/`use`/`approve`。`save` 插件直写并回 `documentSha256` |
| `api_contract` | 契约 `guide`/`template`/`lint`/`checklist`/`status`。`template` 直写，默认拒绝覆盖已有 spec |

action / 参数 / 回执 / 错误码全表见 [参考](docs/reference.md)。

## 档案

| 档案 | 角色 | 适用 |
|---|---|---|
| `standard` | pm / arch / be / fe / qa（协调者 pm） | 完整流程 |
| `lean3` | pm / be / qa | 小需求 / 原型期 |
| `review` | arch / qa（均只读） | 只做评审与质检 |

`platform6` 是自定义档示例（[examples/profiles.platform6.json](examples/profiles.platform6.json)）。自定义档案写在 `${DSH_HOME:-~/.dsh}/dsh-dev-workflow/profiles.json`。
⚠️ 该路径在会话工作区**之外**，沙箱拒写——要改档案请用户在自己的终端编辑（或显式批准）。

## 关键边界

- **需求确认门**：按 `docs/workflow/项目经理.md` 的**原始字节** SHA256 钉指纹，文档改一版即作废；`kickoff goal=` 变化即新需求轮。四条出路：主会话 `approve` / `.active` 写 `approval=skip` / 预设行 `requirementApproval:"track"|"off"` / 档案 `awaitRequirement:false`。
- **只读不是沙箱**：只读角色是「不直接持有写工具」的三层 allow-list（逐名 `restrict` + agent 级 `guard` + 执行期校验）；`pwsh`/`bash` 不受写隔离 L1 拦截，真隔离（worktree）未做。
- **插件直接写工作区**：状态文档 / 台账 / 契约模板 / `.active` / 初始状态文档都限定在项目根内；失败时回全文交会话 `write`，正文 > **8000 字符**默认只回摘要（`full=true` 取全文）。
- **单等待位**：一个角色同时只等一个人；已在等时互呼只送达、不进等待图（`busyMerged`），用 `relay action=release` 或超时释放。
- **生效规则**：改 `lib/` 必须重启 DSH；组合层 `cordis.patch.yml`、`profiles.json`、项目文档分别走 HMR / 每次重读 / 实时读文件。
- **`.active` 可选**：只有固定 `stateName=` / `profile=`、写 `off`、写 `approval=skip` 时才需要。

升级 DSH 后必须重新对照宿主标准预设并做真实冒烟，步骤见 [快速上手 · 与宿主标准预设的同步](docs/getting-started.md)。

## 文档

- [快速上手](docs/getting-started.md) —— 装与生效、宿主预设同步、10 分钟上手、开工检查清单
- [参考](docs/reference.md) —— 工具面全表、技能与激活门、档案字段、约束与阈值、错误码、已知边界
- [排障](docs/troubleshooting.md) —— 前 10 条 + 全量排障表、逃生阀总表、升级/重启/回滚
- [CHANGELOG.md](CHANGELOG.md) —— 版本变更
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) —— 随包技能第三方来源与许可

## English summary

`dsh-dev-workflow` makes multi-agent software work *delivered by the plugin* instead of relayed by the model: the main session is the root of one subagent tree (`lead`), roles are child sessions spawned with `subagents.startActivation`, and messages go direct via `subagents.sendMessage` with a single scheduler-proxy fallback. Waiting edges, circuit-breaker windows, arbitration, ledger and activation memory are persisted across restarts.

Current surface: 4 tool faces (`relay`, `relay_spawn`, `workflow_state`, `api_contract`) + 24 bundled skills + 3 built-in profiles. Docs are Chinese-first; this is a summary, not a full translation.

## 许可证

[MIT](LICENSE) © 2026 Hachiware-Cat · 随包技能的第三方来源见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
