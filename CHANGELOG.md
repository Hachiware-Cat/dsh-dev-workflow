# Changelog

> 只保留当前仍有效的口径与最近三个次要版本的变更；更早的历史见 git 提交记录。

## 0.5.0 (2026-12-04) — 配置面收窄 + 文档收敛

### 破坏性变更

- **删除预设内联档案 `cfg.profiles`**：自定义档案只认 `~/.dsh/dsh-dev-workflow/profiles.json`（迁移：把原内联内容原样搬到该文件顶层）。
- **删除 `cfg.apiSkill`**：并入 `enableApi`——`enableApi=false` 同时关掉 `api_contract` 与 `api-architect` 技能。
- **删除 `install.mjs --keep-legacy-dir` / `--skip-copy`**：旧 preset 目录默认改名留档，安装总是铺包（预览用 `--dry-run`）。

### 保留

- `.active` 逃生阀（`off`/`stateName=`/`profile=`/`approval=skip`/`writeIsolation=`）、`enableRelay`/`enableApi`/`roleSkills`/`requirementApproval`/`autoActivatePresets`、`profiles.json` 的角色/模型/人格字段、`stateStore:"memory"`、engine 控制面、写隔离、需求轮次。

### 工程化

- **移除 CI 门禁链**：`preflight` / `check-docs` / `check-roadmap` / `sync-preset` / `check-host-contract` / `measure-tokens` / `doctor` 七个脚本，以及依赖它们的 `checker-args` / `host-contract` 两个测试；`.github/workflows/preflight.yml` 从提交历史移除。
- **验证改为两层**：预设卡片无「加载失败」红字 + 真实冒烟（`relay action=providers`、`relay_spawn role=pm`）；宿主升级后的预设对照改为人工逐行比对（不再有静态检查器）。

### 文档

- 删除开发过程文档：引擎/技能收窄/worktree 三份设计稿、`preset-notes.md`（宿主预设注释存档）、`preset-rows.snapshot.txt`、`使用说明.md`（与 README/三册重复的索引层）。
- 三册手册扁平化到 `docs/` 并**随包发布**（`package.json.files` 与 `install.mjs` 的复制清单都补了 `docs`），README 不再链到不存在的文件。
- README 收敛为当前口径；CHANGELOG 收敛为最近版本 + 一行历史。

## 0.4.1 — 自动流边界修正

- `engine on` 在 `autoFlow.enabled=true` 时可**不经 `.active engine=on`** 解除 halt（清 `halted`、重置预算）；`profile.engine=false` / `.active off` 仍否决。
- `phase=done` 自动关闭 autoFlow（`autoFlowFinished`、engine idle），下一轮需求需新的 `kickoff auto=true`。
- 仍不自动 approve / archive；QA 静态、liveness 按需、写隔离档位不变。

## 0.4.0 — 批准后自动续跑

- `kickoff auto=true` 有角色成功后启动项目级 `autoFlow` + engine（无需 `.active engine=on`），仍受 `profile.engine!==false`、`.active off`、engine 预算约束。
- `workflow_state action=approve` 成功后，下一次工具事件 tick 按 phase 自动派下一阶段角色（arch→be/fe、be/fe→qa；qa→done 无候选即停）。
- `engine off` 关闭自动流；`engine halt` 急停且粘性。不自动 approve / bypass / interrupt / archive。

## 0.3.x — 自动开工 / 需求轮次 / 写隔离 / 引擎骨架

- **0.3.3** `kickoff auto=true`：自动探测项目类型；当前需求轮未批准只派 `@pm + @arch`，已批准派全档；显式 `roles` 优先。
- **0.3.2** 每轮需求：`kickoff goal=` 变化即新轮并清空本轮批准；生产角色的 **spawn 与 send** 都按当前轮次拦；批准后旧绑定自动重绑。
- **0.3.1** 写隔离：L0 派活前拦 `writeScopes` 重叠、L1 拦 `write`/`edit` 越界（`WRITE_SCOPE_DENIED`）、单写者租约 15 分钟；默认 `warn`，`enforce` 才硬拦。
- **0.3.0** 自动引擎骨架（默认关）：`relay action=engine status|on|off|halt|step`，双开关 + 每 step ≤3 动作 / ≤2 spawn；遇需求门停为 `paused_on_requirement_gate`，引擎永不 approve/bypass。

## 0.2.x 及更早

- 协作语义（ack / 任务依赖 / 去重 / 熔断 / 仲裁队列 / 等待图闭合）、需求确认门与阶段 marker、工具面合并（4 个工具面，旧 `workflow_state_*` 别名已删除）、插件直接落盘（失败回落会话 `write`）、只读三层 allow-list。
