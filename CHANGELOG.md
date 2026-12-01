# Changelog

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
