# 排障与运维（升级 / 重启 / 回滚）

> 本册覆盖：**排障前 10 条 → 全量排障表 → 逃生阀总表 → 升级/重启/回滚**。
> 参数/回执字段的含义看 [reference.md](./reference.md)；安装与预设同步步骤看 [getting-started.md](./getting-started.md)；手册总览回 [使用说明.md](../../使用说明.md)。
> 口径速览：4 个工具面（`relay` 15 个 action + `help`，共 16 个 action 枚举；`relay_spawn`、`workflow_state(action=status|load|save|use|approve)`、`api_contract`）+ 24 份随包技能；版本 0.5.0。

## 一、先跑只读自检

> **先跑一次只读自检**：`node scripts/doctor.mjs --profile <web|desktop>`（profile/包/组合层/state/档案/待处理项 → PASS/WARN/FAIL + 下一步；不修改任何文件）。宿主契约再跑 `node scripts/check-host-contract.mjs --require`（退出码 `0` 一致 / `1` 漂移 / `2` 无法检查）。

排障时先判断**是哪一层**：① 宿主/预设加载（卡片「加载失败」、选预设起不了会话）；② 插件运行时（`inactive`、权限、需求门）；③ 项目文档/落盘（`written:false`、`persistCheck`）；④ 档案/配置（`profiles.json`、组合层 config）；⑤ 平台环境（沙箱、PowerShell/GBK）。

## 二、先看这 10 条（覆盖约 80% 的常见错误）

| 现象 | 原因 / 处理 |
|---|---|
| 预设名册里「工作流模式」显示「**加载失败**」/ 选它建不了会话 | 预设行列表与宿主 standard 漂移：某行的包或子路径被删、配置非法 → `node scripts/check-host-contract.mjs` 看 FAIL 行，按 [getting-started.md](./getting-started.md) 的「与宿主标准预设的同步」删/补该行，再重挂 bundle（`plugin_manager` 关→开）或重启。`fiberPhase=active` 不能当验证 |
| `from_spoofed` | `from` 与调用者登记身份不符（带 `@` 时先归一）。删掉 `from` 让插件推断，或写自己的角色；**只有主会话**可以 `from=<其他角色>` 代记账（不建被代角色的等待边） |
| `bypass_required` | 主会话派了未确认的生产角色。先 `workflow_state action=approve` 登记，或由主会话显式 `bypass=true`（回执/台账红字留痕）；角色子会话没有这条路 |
| `rejected_off` | `.active` 写了 `off`（用户停工）。删掉该行/文件后重开工，或由主会话/协调者显式 `force=true` 解除（回执红字"已解除用户停工"） |
| `archived` / `本项目已归档` | 项目已 `archive` 收口：send/派活都被拒。查历史用 `relay action=ledger` / `status verbose=true`；重开工跑 `relay action=kickoff`（清归档标记） |
| `evidence_required` | `approve` 前 30 分钟内没有 `ask_user_question` 证据。先用 `ask_user_question` 问用户再登记；确需自证传 `selfCertified=true`（红字）；`track` 档无证据放行但标红 |
| `⚠️ profiles.json 解析失败` / `无效字段` | 自定义档案 JSON 写坏或数值字段非法。该文件在 **`~/.dsh` 工作区外**，会话沙箱拒写 → 由**用户在自己的终端**修；插件保留上次成功表，修好后自动生效 |
| `stateName` 被归一/替换 | `stateName` 含非法字符（路径分隔符/`..` 等）被消毒。回执会点名"来源/原值 → 实际值"；**以回执里的实际路径为准**，不要按传入值找文件 |
| `只读收窄:⚠️ 没补上` / `readonlyInstall:"failed"` | 只读加固两层都失败（`restrict` 与 `guard` 全败）：**不记账**，由 `agent/created` 与每次工具执行前持续重试；看回执 `readonlyRetry.attempts/lastError` 与启动日志；必要时重派该只读角色 |
| 沙箱拒写 `~/.dsh`（写 `profiles.json`/`state.json`/用户级配置） | 这些路径在**会话工作区之外**，被沙箱拒绝是预期行为，不是插件 bug。改档案/配置请交给**用户在自己的终端**操作；项目内文档仍由插件直写项目根（失败才回落会话 `write`） |

## 三、全量排障表（按回执/主题）

| 现象 | 原因 / 处理 |
|---|---|
| 预设名册里「工作流模式」显示「**加载失败**」/ 选它建不了会话 | 预设行列表与宿主 standard 漂移：某行的包或子路径被删、配置非法 → `node scripts/check-host-contract.mjs` 看 FAIL 行，按 [getting-started.md](./getting-started.md) 的 2.4 删/补该行，再重挂 bundle（`plugin_manager` 关→开）或重启 |
| 升级 DSH 后预设突然 broken | 同上：行列表是快照不是引用 → 按 getting-started 的 2.4 差异表对齐包根 `cordis.patch.yml` |
| `fiberPhase=active` 但预设仍不可用 | 正常：`active` 只说明**声明行**挂上了，预设内部挂载失败不改变它 → 以预设卡片红字/检查器为准 |
| 回执 `⚠️ 版本不一致:进程内 v… ≠ 磁盘 package.json v…` | 换过 `lib/` 但没重启 → 重启 DSH；预设行对齐本身不受影响 |
| `status: inactive` | 未开工 → `kickoff goal="…"` 或 `relay_spawn role=pm` 激活 |
| `requirement_pending`/`deferred(N)` | 需求门拦生产角色 → 四条出路（reference 的「需求确认门」） |
| "**已漂移**" | 登记后需求文档被改 → 用户重看后主会话重登记 |
| `rejected: delegated_caller` | 角色子会话调 → 交主会话登记，或 `.active` 写 `approval=skip` |
| `rejected: doc_missing` | 需求文档未产出/路径错 → 先产出 `项目经理.md`，或档案加 `requirementFile` |
| `rejected: doc_unreadable` | 需求文档存在但读不出（权限/编码）→ 修好可读性后重登记（读不出不会被当作已确认） |
| "配置值未识别,按 enforce" | `requirementApproval` 打错字 → 改 `enforce`/`track`/`off`（需重启） |
| 台账「⚠️ 未确认即派活」 | 主会话亲手派未确认生产角色 → 正常；不想出现就先登记 |
| `status: inactive` 且 `gate=off` | `.active` 写了 `off` → 删该行（或文件） |
| `🔒 本项目被**用户显式关闭**过…` | 此前提过 `deactivate` → `kickoff`/`relay_spawn` 解除；要脱钩则改 `.active` 写 `off`/删文件 |
| 项目被**误激活** | 调过 `relay_spawn`/`kickoff`/`workflow_state_save` → `deactivate`；有 `流程状态.md` 也算来源，得删文件 |
| 角色子会话跑**别的目录** | 子会话 cwd 已显式设为项目根（`startActivation` 的 `cwd`）；仍不对→检查 `root=`/角色绑定是否旧数据，重派即可 |
| `busy` | 已在等别人 → 等回覆或 `release from=<角色>`；正文已送达但不进等待图，回覆不解除"忙" |
| 「⚠️ 并线送达、但不被等待图追踪」 | 单等待位缺口（reference 的「等待关系」）；status 只给 `busyMerged` → 正常；收口 `release` 或等超时 |
| `no_reply` | 目标无已登记 agent 会话 → `relay_spawn role=<角色>` |
| `UNAUTHORIZED` / 目标不在树里 | 直投失败 → 已自动回落调度者代投；仍失败看 `fallbackFromDirect`/`directError` 与 `status` 的 subagent 树 → 重派角色/重开工作流会话 |
| 目标子会话冷恢复不了 | 角色会话已结束且宿主无法恢复 → `relay_spawn role=<角色> force=true` 重派后重发 |
| 「↩ 回覆投递失败…等待关系**已保留**」/`replyWaitPreserved` | **F-03**：投递成功才释放，失败原边保留 → 重发回复或 `release` |
| 「⚠️ 落盘不一致」/`persistCheck.match=false` | **M1**：磁盘与回执指纹不一致 → 重新 save；核对 `relPath`/`expected`/`actual` |
| `save` 回执 `written:false` | 插件直写失败 → 按 `writeError` 处理，把 `documentText`（正文）write 到 `writeTo`；之后 status 的 `persistCheck` 会对上 |
| 「⚠️ .active 告警:…」 | **D1**：无法识别非空行/`approval=` 未知值 → 按告警改行（行为不变） |
| 回执 `bypassed`/台账「⚠️ 未确认即派活」 | **F-02**：主会话亲手派未确认生产角色（留痕）→ 正常；先登记或改子会话派 |
| 状态 `archivedAt`/「本项目已归档」 | 已 `archive`（send 被拒、绑定已清）→ 查历史 `ledger`/`status verbose=true`；再开工 `kickoff` |
| `nameFallback`（名字被占） | 插件按「槽里的名字→裸角色名→`<role>-<项目短哈希>`→自动名」依次回退，回执标 `nameFallback` → 正常；要固定名先清旧会话 |
| `forceInterrupted`（`force=true`） | 换人前已 interrupt 旧会话再派新会话 → 正常，不留孤儿 |
| `force_denied` / `profile_denied` | `force`/显式 `profile=` 只有协调者或主会话能用 → 让协调者/主会话执行，或去掉参数 |
| `taskBoard.enabled=false` / `taskBoard.error` | Team 未启用（插件不替用户开启），或建任务/分配失败 → **不影响派角色**；要任务板就在设置里开 Agent Teams |
| `agentOptionsUnsupported` | provider 不支持子会话 `agentOptions` → 已按继承档位派出；要逐角色档位就换支持 `agentOptions` 的 provider |
| 回执 `fallbackFromDirect` | 直投失败，已用调度者身份代投 → 看 `directError` 与 `通道:`；反复出现说明目标不在同一棵树 → 重派 |
| 顶层 `status=delivery_failed` | 真实投递失败；台账「⚠️ 投递失败」、已释放等待并回滚去重 → 按 `nextActions` |
| 顶层 `status=dry_run` | `noDeliver=true` 或档案 `autoDeliver:false` 的干跑 → 正常；不写台账不占去重 |
| `arbitrate` 被拒（非协调者/非主会话） | 整条 action 同一权限（peek 也要求协调者/主会话）→ 让协调者/主会话取；`drain=true` 可 `limit` 分页，不会一次清空 |
| 传了 `force=true` 却没换人 | 看回执：`force_denied`=权限不足（仅协调者/主会话）；`error`/`unavailable`=派出失败（带 `tried`）；成功应有 `forceInterrupted` |
| 角色说"想直接 `send_message` 队友但被拒" | 目标不在同一棵 subagent 树，或 target 写成角色 id 而非子会话名 → 改用 `relay action=send to=<角色>`（最稳），或 `send_message` 时 target 写子会话模型侧名字 |
| `role_not_in_profile` | 当前档案没该角色 → `relay action=profile` 切换，或换角色 |
| `⚠️ 你请求的 profile「X」不存在 → 按 standard 执行` | 档案本机不存在 → 用内置档，或把 `profiles.json` 带过来 |
| `readonly_denied`（角色子会话调 `relay_spawn`） | 只读角色不许派角色 → 由调度者（主会话）派 |
| `只读收窄:⚠️ 没补上` / `readonlyInstall:"deferred"` | 子会话还没上线（`agent/created` 会补装，5 分钟窗口）或工具面未就绪 → 下一轮复查回执；这是如实自证，不是静默失败 |
| `relay duplicate` | 60 秒内同一互呼 → 改措辞/等 60 秒/`skipDedupe`/`noDeliver` |
| `invalid_action` | action 拼错（不碰状态、不静默降级成 send）→ 按回执清单重发 |
| `no_mark` | `answer` 的最后一个非空行行首没有合法 `@relay:<角色> <问题>` → 补标记或改用 `to=`+`msg=` |
| `limit`（熔断） | 该对角色 10 分钟内超 **8 次**（`review` 12 次，可配）→ 收敛需求；`arbitrate` 取事件 |
| `deadlock` | 真互等成环 → 等待图已拆；`arbitrate` 裁决 |
| `插件私有状态:不可写` | `~/.dsh/dsh-dev-workflow/` 不可写 → 已降级内存态（重启清空） |
| 台账写不进项目（`written:false` / `writeError`） | 插件直写失败（路径越界/无 actor/沙箱拒绝）→ 看 `writeError`，把回执 `documentText` 整段 `write` 到 `writeTo`；只读调用者不代写 |
| `⚠️ 台账已有 N 行,但 …/协作台账.md 还不存在` | 还没跑过 `relay action=ledger` → 现在它会直接写；仍不存在就看 `writeError` |
| 技能目录没 `api-architect`（或 `ponytail`） | 项目未激活 → 建 `.active`；`api-architect` 随 `enableApi=false` 一起关；`ponytail` 可用 `roleSkills:"always"` |
| 角色技能少几份（如 lean3 无 `architecture-diagram`） | 归属角色不在档案角色集 → 正常；要全量 `roleSkills:"always"` 或换 `standard` |
| 说要加载某联动技能但目录没有 | 不随包或项目未激活 → 看「角色技能」行可见数 |
| 「角色技能」行报 `隐藏(本 root 未激活…)` | 本 root 未激活且 cwd 无活跃项目角色子会话 → 建 `.active` 或先 `relay_spawn` |
| 行写 `本 root 未激活;此 cwd 与活跃项目 X 的角色子会话同址` | 你在调度者 cwd 上调 status → 正常；要本项目口径传 `root=<项目根>` |
| `api_contract template` 报 `missing_asset` | 漏装 `skills/` → 重装整个包目录（不止 `lib/`） |
| `api_contract lint` 扫到 0 个契约 | spec 不在候选目录 → 放 `docs/api/`，或 `paths=[...]` |
| lint WARN 太多 | 看 `fix` 逐条改；ERROR 必须清零，WARN 可留但状态文档说明 |
| 联调中途「**服务刚才还在,现在没了**」 | 共享服务被角色会话托管（reference 的「共享服务」）→ 调度者重新托管（守护循环）；证据补**采集时刻** |
| `relay action=providers` 报无 provider 但能派 | 探测读空 → 回执打印探测现场；急救：显式传 `provider=spawn` |

## 四、逃生阀总表

| 想关掉 / 改掉什么 | 怎么写 | 效果与生效 |
|---|---|---|
| 整个项目的自动开工 | `.active` 写 `off`（也认 `inactive`/`false`/`0`/`disabled`） | 最高优先一票否决四种来源；立刻 |
| 需求确认门（用户侧） | `.active` 写 `approval=skip`（认 `skip`/`off`/`none`/`bypass`） | 放行但不冒充"用户已确认"；立刻 |
| 需求确认门整档 | 预设那行 `requirementApproval:"track"`（只记账）/`"off"`（都不做）；缺省 `enforce` | 组合配置 HMR 就地生效（profile 补丁层）；bundle 层需重装/重启 |
| 需求确认门（逐角色） | 档案里给该角色 `awaitRequirement: false` | 立刻（profile 每次重读） |
| `relay` 两个工具面（`relay` + `relay_spawn`）与 `workflow_state`（5 个 action） | 预设那行 `enableRelay: false` | `api_contract` 不受影响 |
| `api_contract` | 预设那行 `enableApi: false` | 同时停 `api-architect` 技能，不动角色技能 |
| api/角色技能现身条件 | `enableApi`（true=api 技能随激活门；false=工具与技能都关）；`roleSkills:"active"(默认)\|"always"\|"off"` | 默认仅激活项目；`roleSkills` 再按档案角色集收窄；`always` 对所有项目放开，`off` 整批不注册 |
| 预设自动激活 | `autoActivatePresets` 收字符串或数组；`false`/空串/空数组=整个关掉（缺省 `['dsh-dev-workflow']`） | 立刻 |
| 插件私有状态落盘 | `stateStore:"memory"` | 纯内存；重启清空 |
| 默认档案/需求文档路径 | `defaultProfile`/档案里的 `requirementFile` | 立刻 |
| 逐角色等待超时/回复闭合/只读/模型 | 档案写 `waitTimeoutMs`/`replyClosesWait:false`/`readonly`/`model`/`provider` | 立刻；只读形状见 reference 的「只读边界」；`model` 透传 `agentOptions`（provider 支持时生效） |
| 角色间直连通道 | **没有配置项** —— 角色就是同一棵 subagent 树的子会话，直投失败自动回落调度者代投 | 确认看 status `通道:` 与 `subagent 树:` 行 |
| 一次互呼的投递/去重/释放 | 参数 `noDeliver`/`skipDedupe`/`release`/`force`（⚠️ `force` 仅协调者/主会话，会 interrupt 旧会话） | 单次调用生效 |
| 契约扫描范围 | `api_contract` 的 `paths`（追加到默认候选之外；只接受项目根内相对路径） | 单次调用生效 |
| 撤销开工记忆（并解绑全部角色、清空等待图与 `enteredRoles`） | `relay action=deactivate` | 抑制落盘跨重启；只有显式开工（`kickoff`/`relay_spawn`/`workflow_state_save`）解除 |
| 完成并保留历史地收口项目 | `relay action=archive` | 标 `archivedAt`、interrupt 子会话、删任务、清等待/解绑、清 `enteredRoles` 并写终态台账；槽与历史保留（send 回 `archived`）；重新开工 `kickoff` |
| 查看/取回仲裁队列 | `relay action=arbitrate`（默认 `peek` 只读不清空）/`drain=true`（按 `limit` 取，默认 20、1–100，不可逆） | 仅协调者/主会话；队列唯一副本 |
| 卸载受管段 | `node install.mjs --uninstall`（包文件不动） | 立刻 |
| 不装某个能力到别的会话 | 新建会话时选别的预设 | 插件包与运行态一个都不删 |

## 五、升级 / 重启 / 回滚

### 5.1 生效规则速查

| 改了什么 | 何时生效 |
|---|---|
| 插件包本体（`lib/`） | **要重启 DSH**（HMR 不监听源码；回执 `versions.build.changed` 提示"源码已变"） |
| 组合层（profile `cordis.patch.yml` / 用户补丁层）、预设组合级配置 | HMR 就地生效；bundle 层 preset 行改动要 `plugin_manager` 关→开一次，或重启 |
| `profiles.json`、`.active`、项目文档、`SKILL.md` 正文 | 立刻 |
| `SKILL.md` 的 `description`/`name` | 约 2 秒内（mtime 指纹刷缓存） |

### 5.2 升级 DSH（宿主）

1. 升级前后都跑 `node scripts/check-host-contract.mjs`（CI/发布用 `--require`；`--app <app.asar>` 显式指宿主）。
2. 按 FAIL 行改**包根** `cordis.patch.yml`（只允许 `persona` 段落与末行 `dsh-dev-workflow` 跟标准预设不同）——差异点参考 [getting-started.md](./getting-started.md) 的 2.4。
3. 按安装路线落位：bundle 路线重挂 bundle（`plugin_manager` 关→开）；物化路线重跑 `node install.mjs`（`--dry-run` 先看）。
4. 重启 DSH，确认预设卡片无「加载失败」红字。
5. **真实冒烟**：`relay action=providers` + `relay_spawn role=pm`，期望 `status:spawned` / `transport:subagent`。

⚠️ 检查器只做静态比对（行列表、包存在、`SubagentStartRequest` 顶层字段、`agentTeams` 任务板方法），**不运行真实会话**；`startActivation ... TypeError` 这类契约漂移只能在冒烟里发现。

### 5.3 重启（什么时候必须重启）

- 改 `lib/` 源码、换包后**必须重启 DSH**；只重启工作流会话不够（进程内仍是旧模块）。
- 回执 `⚠️ 版本不一致:进程内 v… ≠ 磁盘 package.json v…` / `versions.build.changed` 就是"改了源码没重启"的信号。
- `plugin_manager list_plugins` 的 `fiberPhase=active` **不能**证明预设内部挂载成功；重启后以预设卡片和冒烟为准。

### 5.4 回滚 / 卸载

- **回滚插件包**：用上一版包目录覆盖安装（bundle 路线重新 `install_bundle`；物化路线重跑 `node install.mjs`）→ 重启 DSH → 跑 `check-host-contract.mjs` + 真实冒烟。
- **卸载**：
  - 物化路线：`node install.mjs --uninstall` —— 只撤 `<profile>/cordis.patch.yml` 受管段，包文件/旧目录留档不动。
  - bundle 路线：`dsh plugin --profile <profile> remove dsh-dev-workflow`。
- **回滚 DSH 宿主**：契约漂移（`startActivation` 形状不符）且暂不改插件时，把宿主退回 **0.2.2-rc.5**（本包唯一对标基线），再跑检查器 + 冒烟。
- **状态文件**：`state.json` 加载即迁移旧键（先备份 `state.json.bak-<ts>`，幂等，失败不写盘）；`profiles.json`/`state.json` 都在 `~/.dsh` 工作区外，回滚/换包前由**用户**自行备份 `${DSH_HOME:-~/.dsh}/dsh-dev-workflow/`。
- 不要在两个安装路线之间来回切换（会留两份同 id 声明，后应用的补丁层静默覆盖）。

### 5.5 提交问题前先收集

1. `node scripts/doctor.mjs --profile <profile>` 全文（PASS/WARN/FAIL + 下一步）。
2. `node scripts/check-host-contract.mjs --require` 的退出码与 FAIL 行。
3. `relay action=status verbose=true` 的通道 / subagent 树 / 等待图 / 健康段。
4. 出错回执原文（保留 `status`、错误码、`nextActions`、`written`/`writeError`、`fallbackFromDirect` 等字段）。
5. 复现的环境：宿主版本、安装路线、DSH_HOME/profile、Windows/POSIX、是否改过 `lib/` 未重启。
