# worktree 隔离 spike（WP-14 / M-04 / D-12）

> 日期：2026-12-02 · 范围：dsh-dev-workflow 0.2.0
> 结论：**0.2.0 只做 spike 与设计，不落地工作区隔离**；0.2.0 实际交付的是 `blockedBy` 任务依赖与 `writeScopes` 冲突**警告/可选硬拦**（D-11）。本文是若继续做时需要面对的事实与改动清单。

## 1. 目标

回答三个问题：

1. 能不能让每个角色在**独立的 git worktree** 里改代码，互不覆盖？
2. 在 DSH 0.2.2 的 subagent 树 + 文件沙箱 + 任务板约束下，worktree 能提供**真隔离**还是只是“目录分开、权限没分”？
3. 若要落地，插件需要新增/改动哪些接口，风险是什么？

## 2. 宿主约束（按本机 DSH 0.2.2-rc.5 安装目录的 README/服务契约核对）

### 2.1 同一 subagent 树

- 所有角色由 `subagents.startActivation(spec)` 派出，`parent` 都是同一个树根（Team Lead）；`spec.cwd` 可选，子会话把它固化为自己的 `SessionHeader.cwd`。
- 子会话保留父会话的 origin 元数据与权限根；审批被钉成 `never`；父会话的 sandbox 模式覆盖（`sandbox/mode`）会随委托带入，子会话不能再申请提权。
- 结论：**每个角色可以有自己的 cwd**，这是 worktree 隔离唯一可用的宿主抓手。

### 2.2 cwd = 项目根与 sandboxPolicy

- 当前 `relay_spawn` 固定 `cwd: root`（项目根），所以所有角色共享同一个 workspace-write 边界。
- `sandboxPolicy` 的口径：**会话不可变的 cwd 就是 workspace-write 的根**；`additionalWritableRoots` / `registerWritableRoot(session, dir)` 可以按会话补一个额外可写目录，但：
  - 子会话**不继承**注册的额外目录，恢复/重启后要重新注册；
  - Windows 下额外目录只对 `write`/`edit` 等文件工具生效，**沙箱进程（bash/pwsh 里的 git）忽略**；
  - `read-only` 模式永远只读。
- 结论：把子会话的 cwd 指到 worktree，就能把它的写边界收窄到该 checkout；但同一子会话里的 `git add/commit` 要写主仓共享的 `.git/worktrees/<name>`，落在边界之外，**默认会被拒**。

### 2.3 宿主 worktree 能力

- 服务：`ctx.get('worktrees')`（可选），`create(agent, {name?, from?})` 返回 `{path, branch, baseCommit, repositoryRoot}`，并**把调用方会话的 cwd 切到新 checkout**（`workingDirectory.set`）。
  - 由调用方**当前目录**选择源 git 仓；默认池是 `<当前 checkout 根>/.agents/worktrees/<name>`；
  - 只复制已跟踪文件：未提交改动、submodule、`node_modules` 都**不复制**；
  - 创建不扩权：目标目录与共享 Git 管理目录仍受调用方现有文件策略约束；
  - 新分支/同名 checkout 已存在即报错；会话归档时才会尝试回收“干净、无人引用”的 checkout，**不删分支**。
- 工具：`create_worktree({name?, from?})` 是模型可调用的同一能力封装，成功后同样改变**该会话**的 cwd；它依赖 “Change requests & worktrees” 组合，不是所有 profile 都挂载。
- 结论：插件只能通过服务调用（不能调工具），且必须按“可选能力”做存在性探测与降级。

### 2.4 任务板与角色边界

- 任务板按 Team Lead 的会话日志存储，没有 worktree/branch 字段；任务用描述前缀按项目打标。
- 只读角色的工具面是 allow-list，`create_worktree` 不在白名单；worktree 只能由协调者/主会话创建。
- 结论：角色 ↔ worktree ↔ 任务三者需要新的映射字段，不能靠宿主自动关联。

## 3. git worktree 方案（设计草案，不实现）

### 3.1 每角色一个 worktree

1. 协调者/主会话在派活前（`relay_spawn`）解析项目 → 定位真正的 git 仓根（项目根可能只是仓的父目录，本工作区就是这种情况）。
2. 调 `worktrees.create` 建 checkout（`from` = 当前基线，默认 HEAD），立刻把协调者 cwd 切回项目根，避免破坏后续状态文档/台账写入。
3. 以 `cwd = worktree.path` 派出角色；角色只在 checkout 内用 `write/edit` 改文件。
4. 记录映射：`role → {path, branch, baseCommit, repositoryRoot, taskId}`，写进项目槽与任务描述；`relay_spawn` 回执、`status`、`ledger` 可见。
5. 角色退出/被 force 重派/项目归档时按策略保留或清理。

**工作流约定（关键）**：子会话里不跑 `git add/commit/merge`（Windows 沙箱进程不认额外可写根），提交与合并统一由**协调者/主会话在项目根**执行。角色交付 = checkout 里的文件改动 + 回执里的路径/分支。

### 3.2 分支命名

- 优先让宿主生成名（`dsh-<uuid8>-<rand4>`），插件只记录返回值，最稳。
- 若需可读名：`wf/<rootSha8>/<role>/<taskId8>`，由插件校验 `git check-ref-format`，冲突时退回宿主生成名；同一任务重派必须先复用已有 checkout（`worktrees.restore`）或显式清理，不能重复 create。

### 3.3 合并与冲突

- 每个角色固定一个基线 commit；角色分支之间不互相 rebase。
- 合并由协调者按任务依赖顺序执行：合并前先 rebase 到最新基线，冲突在角色 checkout 或协调者临时 checkout 解决，插件不自动合并、不自动解决冲突。
- 插件只提供**提示与留痕**：`writeScopes` 继续做跨角色重叠警告；worktree 只是把“改同一个工作区”降为“改同一个文件/同一行”，冲突最终仍由 git/人决定。
- worktree 之间共享同一 Git 对象库，分支和提交天然可见；任务完成状态不等同于合并完成，需要单独的合并记录（台账/任务描述）。

### 3.4 无 git 项目 / 能力不可用降级

- 项目根不是 git 仓、找不到仓根、宿主没有 `worktrees` 服务、或 create 失败：**不拒绝派活**，回执标 `worktree: {requested: true, status: 'unavailable', reason}`。
- 降级行为 = 当前实现：`cwd = 项目根` + `writeScopes` 冲突警告（默认）/`enforce=true` 硬拦。
- 降级必须显式说明，不能让使用者误以为已有隔离。

## 4. 风险

| 风险 | 说明 |
|---|---|
| Git 写权限 | 子会话 cwd 在 worktree 时，`git add/commit` 写共享 `.git/worktrees/<name>` 会被沙箱拒；Windows 额外可写根对沙箱进程无效 → 只能“角色改文件、协调者提交” |
| 依赖缺失 | checkout 不复制 `node_modules`/构建产物；角色跑 `npm test` 需要重新安装，慢且占磁盘；若安装到 worktree 又会污染 git 状态 |
| 性能/磁盘 | 每次 create 是完整 checkout + 新分支；大仓慢；worktree 归档回收条件苛刻（干净、无会话引用），headless/non-Workspace 环境可能不回收 → 磁盘泄漏；Windows 长路径 |
| 合并策略 | 多角色长期分支会漂移；lockfile/生成文件/迁移文件冲突多；插件不自动合并，仍需协调者串行处理 |
| 生命周期 | force 重派、子会话重启/恢复、项目归档、worktree 被手工删除等场景需要 restore/清理；宿主 `worktrees` 是实验性可选能力，不同 profile 可能没有 |
| 权限/边界 | 只读角色不能建 worktree；`registerWritableRoot` 不持久、子会话不继承；`read-only` 下 worktree 不可写；台账/状态文档仍只能由 cwd=项目根的协调者写 |
| 语义漂移 | `writeScopes` 目前相对项目根；引入 worktree 后要区分“项目根”与“git 仓根”，否则冲突判定与路径提示会错位 |

## 5. 结论

- **0.2.0 不落地 worktree 隔离**（D-12）：宿主能力是实验性可选组合，且存在“git 写权限 / 依赖缺失 / 回收策略”三个未验证的硬约束。
- 0.2.0 的写隔离只做到 D-11：`writeScopes` 冲突检测（默认警告，`enforce=true` 才拦）+ 任务依赖 `blockedBy`。这两项不依赖宿主实验能力，可回滚。
- 建议后续按 spike 验证清单手工跑一轮，再决定是否在 0.3.0 提供 `worktree=auto`（默认 off、显式 opt-in）。

## 6. 若要做：需要新增/改动的接口清单

| 层 | 改动 |
|---|---|
| `lib/feature.js` | 以 `ctx.get('worktrees')` / `ctx.get('workingDirectory')` 暴露可选服务与 health；新增配置：`worktree.enabled`（默认 false）、`worktree.repoRoot`（可选，缺省按项目根探测）、`worktree.namePrefix`、`worktree.keepOnArchive` |
| `lib/spawn-tool.js` | `relay_spawn` 新增 `worktree?: boolean \| 'auto'`、`worktreeFrom?: string`；派活前 create/restore checkout、切回协调者 cwd、以 `cwd=worktree.path` 调 `startActivation`；回执新增 `worktree:{status,path,branch,baseCommit,repositoryRoot,reason}`；force 重派时的复用/清理；失败回滚不绑角色 |
| `lib/team.js` | 任务描述增加 worktree/branch 标签（宿主无原生字段）；完成/取消时与合并记录对齐；`blockedBy` 语义不变 |
| `lib/store.js` / state | 项目槽新增 `worktrees: { [role]: {path,branch,baseCommit,repositoryRoot,taskId,at} }`，含迁移与清理；状态文档明确“状态文档永远写项目根，不写 worktree” |
| `lib/relay-tool.js` / status / ledger | 展示角色 worktree、分支、基线；合并/冲突提示；不把 worktree 路径当成新的项目根 |
| `lib/state-tools.js` | 不感知 worktree（继续按 root 定位），但要拒绝把 worktree 当项目根写状态 |
| 文档/人格 | 角色契约“只改文件、不跑 git 写命令”；协调者提交/合并 runbook；无 git 项目与 Windows 权限限制说明；README/CHANGELOG 标可选实验 |
| 测试 | 注入假 `worktrees` 服务：创建成功/失败、cwd 传递、非 git 降级、force 复用、归档清理、只读角色不建 worktree；不依赖真实 git |
| 版本/发布 | 作为 0.3.0 可选能力默认关闭；0.2.0 仅保留本文与 D-11 实现 |

## 7. spike 手工验证清单（下一步，不写代码）

1. 在临时 git 仓手工 `git worktree add` 两个 checkout，分别用 `subagents.startActivation({cwd})` 派两个子会话。
2. 验证：A 写自己 checkout 成功、写 B 的 checkout 被拒；A 的 `git commit` 是否被拒（Windows 重点）。
3. 验证协调者 cwd 切回项目根后仍能按时写状态文档/台账，并能对两个 checkout 提交、合并。
4. 测量 create 耗时、checkout 体积、无 `node_modules` 时 `npm test` 的失败方式与安装成本。
5. 归档/删除会话后检查 worktree 是否按宿主规则回收；不回收时记录残留路径。
6. 对非 git 项目根、未挂载 `worktrees` 服务的 profile 各跑一次降级路径，确认回执可读。

## 8. 0.2.0 已交付的替代能力（本文之外）

- `relay_spawn blockedBy`：任务板依赖写入任务；未完成默认警告，`enforce=true` 才拒绝派活；任务板不可用时不误拦。
- `relay_spawn writeScopes`：与同项目未完成任务前缀比对；默认警告，`enforce=true` 才 `write_scope_conflict`。
- 两者都属于“提示 + 可选硬拦”，不是文件系统隔离；worktree 是后续独立课题。
