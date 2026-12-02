# Changelog

## 0.1.0-alpha (2026-12-02) — 流程:独立审批 / 需求门证据 / 机器可读阶段

> 对应修复路线 WP-12 + WP-13(0.1.0-alpha)。D-1/D-6 已在 0.0.7 提前落地,本版补齐独立审批与阶段。

### 新能力

- **`workflow_state_approve`(D-7)**:需求登记的独立入口。默认要求登记前 30 分钟内主会话调用过 `ask_user_question`;没有证据回 `status:'evidence_required'` + 出路;显式 `selfCertified=true` 才登记(回执/台账红字"模型自证");`requirementApproval:"track"` 档无证据放行但标红;`off` 档回 `disabled`。只有主会话能调(子会话 `delegated_caller`)。旧 `save requirementApproval=` 保留兼容。
- **机器可读阶段(F-04/D-7 同批)**:`workflow_state_save phase=pm|arch|be|fe|qa|done` 在状态文档头部写 `<!-- dsh-dev-workflow:phase {...} -->`;`status`/`load` 读回 `phase/phaseAt/phaseNextSuggestion`,render 显示「阶段:X → 建议下一位 @Y」。非法 phase 不覆盖旧 marker,回执 `phaseOk:false` 点名。
- **D-1 显式 bypass**:主会话派未确认生产角色默认 `status:'bypass_required'`(不是失败);`bypass=true` 才放行,回执 `bypassed/bypassNote` + 台账「⚠️ 未确认即派活」红字。
- **D-6 kickoff 默认**:默认只派协调者;`roles=["all"]` 或显式角色列表才一次派齐;回执 `rolesDefaulted:true` 提示。
- **D-2 QA 静态审查**:QA 人设与文档改为「不能执行测试/命令」,测试证据由 @be 提供(命令+时刻+原始输出),删除独立跑测试/通过率/独立复算承诺。

### 测试

- 新增 `state-tools` 用例:approve 有证据/无证据/selfCertified/track/子会话拒绝、phase 写入与读回/非法不覆盖;`feature.test` 工具注册数更新为 8。
- 全量 **374+ 项测试**(state-tools/feature 已单跑绿);发布前跑 `npm test` + `check-host-contract --require`。

## 0.0.7 (2026-12-02) — 协作语义:身份 / 回复闭合 / 等待图 / 根归一 / 档案缓存 / 只读台账

> 对应修复路线 WP-07~WP-11(0.0.7 协作语义批)。**这一版把"会错投/会悬挂/会分裂"的协作语义修对**;流程默认值的变化单列在文末"提前落地"。

### 破坏性变更(行为收紧)

- **主会话身份(B-07/M-02)**:主会话 `send` 省略 `from` 时**一律记 `(主会话)`**,不再按目标猜成协调者。要代某角色记账必须显式 `from=<角色>`,且**不建立被代角色的等待边**(回执 `delegatedByMain/delegatedNote`);`from===to` 仍 `self_send`。
- **回复闭合(B-04/M-01)**:回覆正在等它的角色时,**不再要求回覆者自己没在等别人**;投递成功才闭合,回覆者自己的等待边原样保留。超时释放后的迟到回覆按 `reply` 处理(`replyExpired:true`),不再把回覆变成新等待。台账状态改为 `✅ 回覆` / `⚠️ 回覆失败`。
- **`profile=` 默认单次不落盘(D-3/B-21/B-25)**:`relay_spawn profile=` 只影响本次派活,项目档案不变(回执 `profileApplied:"single"`);要固定传 `setProfile=true`(`profilePersisted:<id>`)。

### 修复

- **B-15 干跑零副作用**:`noDeliver`/`autoDeliver=false` 不再释放超时等待、不写台账、不 sync/落盘。
- **B-16 仲裁截断可审计**:`pushArbitration` 记 `originalBytes/truncated`;peek/drain 与渲染明确"原文已截断,共 N 字节",不再拿截断长度冒充全文。
- **B-17 旧等待边**:hydrate 对缺 `since`/`since<=0` 的边补 `since=now` 并标 `legacy`;cleanup 对 `since<=0` fail-safe 释放。
- **B-18 投递种类**:投递带 `kind=forward|notice|escalate`;`main`/`mainDelivered`/统计/去重回滚只认正文 forward,死锁拆环通知不再被当成 `delivery.ok`。
- **B-19 根归一**:`canonicalRoot`(resolve + 盘符小写 + `/` + 去尾斜杠)贯穿 gate/store/relay/roles;`state.json` 加载时迁移旧键(先备份 `state.json.bak-<ts>`,冲突保留最新/内容多者,写 `migrations/schemaVersion=2/migratedAt`;幂等,失败不写盘)。
- **B-20 stateName 归一**:`sanitizeStateName` 成为唯一实现(`{name,changed,ok,raw}`),`.active` 与工具参数同源;回执显示**实际** `targetPath` 并点名"已替换/已忽略";`a..b` 与 `a.b` 不再撞文件。
- **B-22 技能缓存**:`use`/`save 切 stateName`/`deactivate`/`archive` 后主动 `invalidateSkills`;`profiles.json` 每次调用重读,解析失败保留上次成功的表并点名;数值字段(limit/windowMs/waitTimeoutMs)非负校验并逐条告警。
- **B-28 只读台账**:只读角色 `ledger` 只回行数 + 最近 5 行摘要(`preview`),**不回全文**、不指示 write;落盘交主会话/协调者。
- **B-27 存储健壮性**:`renameSync` 对 EPERM/EBUSY 重试 3 次(指数退避);锁释放先校验 nonce;`.stale-*/.release-*` 开机 + 运行期周期清理(`health.sweptLockTemps`)。
- **A-01/M-07/A-02/M-10**:`status` 只读全图扫描等待环(`waitCycles/suspectedDeadlock`,不自动释放);协调器按"上次 sync 快照"比对槽,跨进程合并后重新 hydrate;熔断阈值默认 **8 次/10 分钟**(review **12**,可配),文案明确"节流不是惩罚"。
- **A-03 投递抛错**:`deliver` 抛错不再冒异常;失败释放等待、回滚去重与**熔断窗口戳**。
- **WP-13(提前)**:QA 人设为**静态审查**——不能执行测试/命令,测试证据由 @be 提供(命令+时刻+原始输出),删除"独立跑测试/通过率/独立复算"承诺。

### 提前落地的 D-1/D-6(原计划 0.1.0-alpha)

- **D-6**:`kickoff` 默认**只派协调者**;要一次派齐显式 `roles=["all"]`(回执 `rolesDefaulted:true`)。
- **D-1**:主会话派未确认生产角色默认 `bypass_required`;显式 `bypass=true` 才放行(回执/台账红字)。
- 说明:这两项与 WP-07/权限层同文件、共享同一批回归,单批发布更易测;0.1.0-alpha 只再补独立 `approve` 与 phase。

### 测试

- 新增/更新:`relay`(B-04 三角色、B-07 主会话身份/代记账、A-03 抛错、B-15~B-18、A-01/A-02/M-10、B-28、D-6)、`utils`(canonicalRoot/stateName/等待图/hydrate/kind)、`store`(根迁移幂等/备份/失败不写、rename 重试、仲裁截断)、`state-tools`(E-03 点名、a..b 不撞、旧 key 迁移)、`feature`(档案消毒/单次 profile)、`skills`(ambiguous/always)、`team`(健康)、`lint`(verdict 分离)、`spawn`(D-1、setProfile、归档、任务标签)、`acceptance`/`merge-delete`(假根改 canonical)。
- 全量 **374 项测试通过**(0 fail / 0 skip);`check-host-contract` 待发布前复跑。

## 0.0.6 (2026-12-02) — 止血:数据安全 / 只读 fail-closed / 归档 / 检查器

> 对应修复路线 WP-00~WP-06(0.0.6 止血批)。**这一版只修"会丢数据/会被绕过/会误导人",不改流程默认值。**

### 破坏性变更(行为收紧)

- **只读角色改 allow-list(fail-closed)**:只保留 `READONLY_ALLOW` 白名单内的只读工具;白名单外(含宿主未来新增的 `schedule_*`、`team_task_*`、`univer_*`、`terminal_*` 等)一律拒绝。逃生口 `readonlyUnsafeAllow`(插件配置或 `~/.dsh/dsh-dev-workflow/profiles.json` 顶层)默认空,启用时启动告警并在回执标注"用户显式承担风险"。
- **`.active off` 不再能被 `workflow_state_use` 静默抹掉**:off 时 `use` 回 `rejected_off`;只有主会话/协调者显式 `force=true` 才解除(回执红字"已解除用户停工",非协调者回 `rejected_force`)。`activeSuggestion` 生成建议时保留 off。
- **`api_contract action=template` 不再无条件覆盖**:目标已存在时默认回 `status:'exists'` + 出路;`force=true` 先备份到 `docs/api/.backup/<name>.<时间戳>`,备份失败则 `backup_failed` 且不覆盖。只读调用者不代写。
- **归档项目拒绝 `relay_spawn`**:回 `status:'archived'`,不派活/不绑定/不建任务;重开必须走 `kickoff`。
- **`kickoff` 全失败不改状态**:没有任何角色成功(派活失败或被需求门全拦)时回 `failed`/`deferred`,不再清归档标记、不再 `markActive`、不再写初始状态文档、不再落盘。
- **任务板按项目打标**:建任务时把 `project=<项目根>` 写进 description 开头;`archive`/`deactivate` 只删**本项目**的任务,其它项目跳过,旧任务没有标签时保守不删并告警(`tasksKeptUntagged`/`tasksKeptOtherProject`)。

### 修复

- **B-01 状态文档读失败不得覆盖**:`workflow_state_save` 先判读失败(`unreadable`),直接回 `status:'unreadable'` + `writeError`,不 build 默认模板、不写盘、不记摘要;同一次调用里的 `requirementApproval` 也明确拒绝(`state_unreadable`),不留半截凭据。
- **B-12 摘要只在写盘成功后落库**:`lastSaveDigest` 从"写盘前"移到 `writeWorkspace.ok === true` 之后;写失败不再污染 status 的落盘对账。
- **B-13 需求 marker 不丢**:需求文档被挪走/读不出时,「需求确认」小节保留 `<!-- dsh-dev-workflow:req-approval … -->` 机读 marker,文案改为"登记仍在/登记未变",不再抹掉可自愈凭据。
- **B-14 load 读失败不再冒充 absent**:回 `status:'unreadable'`,避免调用方用默认模板重建。
- **B-26 save 回执 progress 截断**:按 `LIMITS.sectionChars`(1200 码点)截断并标注总量。
- **B-03 只读加固失败不记账**:只有 `restrict.ok || guard.ok` 才进 `readonlyApplied`;两层都失败时 `logger.error` + 回执 `readonlyInstall:'failed'`,保留重试窗口(agent/created、每次 tools/execute 前重试,成功才移除;失败累计 attempts/lastError)。
- **A-05 api_contract 只读判定 fail-closed**:`callerReadonly` 抛错按只读处理,不再继续写模板。
- **B-30 文案**:`use` 回执把 `activate` 改为 `active`。
- **B-11/P-01 宿主检查器**:`--app <path>` 与 `--app=<path>` 都支持(缺值 exit 2,不吞下一参数);`--require` 下缺 asar/宿主源/预设 exit 2(不再 `[SKIP]`+0);补宿主 `exports` 子路径检查(含 `list-agents` 历史事故点);`import('yaml')` 失败给修复提示而非裸栈。

### 测试

- 新增回归:`state-tools`(B-01/B-12/B-13/B-14/B-26/B-02/B-30)、`api-template`(B-06/A-05,新建)、`relay`(B-09 kickoff 失败/全 defer、B-10 跨项目任务)、`spawn`(B-05 归档、B-10 项目标签)、`team`(项目标签)、`constants`/`readonly`(allow-list、失败重试、例外逃生口)、`checker-args`(参数/退出码/子路径,新建)。
- 全量 **326 项测试通过**(0 fail / 0 skip);`node scripts/check-host-contract.mjs` 与 `--require` 均 `结果: OK(0 项告警)`、exit 0。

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
