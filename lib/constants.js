/**
 * dsh-dev-workflow — **模块级常量与静态数据**
 *
 * 本文件只包含纯数据定义：数值常量、字符串常量、正则、静态数组/对象。
 * 不含任何函数、类或副作用。
 *
 * 设计约束:
 *   · 不访问 `ctx`、不注册工具、不监听事件；
 *   · 不调用 `fs`/`path`/`os` 等可能产副作用的模块；
 *   · 所有依赖模块路径的常量(如 SKILLS_ROOT)放在本文件顶部计算，
 *     由调用方 import 本文件后使用。
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

// ── 基础标识 ────────────────────────────────────────────────────────────────

export const NAME = 'dsh-dev-workflow'
/** 展示用版本常量:与 `package.json` 的 version 保持一致(0.0.4 起恢复发布版本号),
 *  状态回执里的「本进程已加载」与磁盘自证都用它。 */
export const VERSION = '0.1.0-alpha'

// ── relay / 流程状态常量 ────────────────────────────────────────────────────

/**
 * 熔断阈值(D-8,2026-12-02 用户拍板):
 *   · 默认每对角色每项目 **8 次 / 10 分钟**(旧值 5 太容易在正常 review 回合撞墙);
 *   · `review` 档案 **12 次 / 10 分钟**(双只读角色往返更密);
 *   · 均可在 profile.relay.limit / profiles.json 覆盖。
 * 这是**节流**,不是对模型的惩罚:撞了进仲裁队列,协调者 drain 后继续。
 */
export const RELAY_LIMIT = 8
export const RELAY_WINDOW_MS = 600000
export const WAIT_TIMEOUT_MS = 900000
export const MARK_RE = /^\s*@relay:([a-zA-Z]+)\s+(.+?)\s*$/
export const STATE_VERSION = 2
/**
 * state.json 的**根 key 归一 schema 版本**(WP-09):
 * 0/1 = 旧口径(根不归一);2 = projects / activeProjects / activeProfiles /
 * presetSuppressed / projectQuarantine 的键全部是 `utils.canonicalRoot()` 的结果。
 * 与 `STATE_VERSION`(状态文件形状版本)是两条轴;`load()` 发现旧键会先备份再迁移。
 */
export const STATE_ROOT_SCHEMA = 2
export const CONTRACT_PLAN_MARKERS = ['计划', '待确认', '待复核', '未确认', '待定']
export const LEDGER_MAX = 200
export const ARBITRATION_MAX = 100
export const SWEEP_EMPTY_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const ARBITRATION_MSG_MAX = 8192
export const DEDUPE_MS = 60000
export const DEAD_SLOT_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const DEAD_SWEEP_KEEP = 50
export const STORE_WARN_BYTES = 1 * 1024 * 1024

// ── 角色体系 ────────────────────────────────────────────────────────────────

export const ROLE_IDS = ['pm', 'arch', 'be', 'fe', 'qa']

export const PREFIXES = {
  forward: '【互呼】',
  reply: '【互呼回复】',
  circuit: '【互呼熔断】',
  timeout: '【互呼超时】',
  /**
   * 「【互呼被忽略】」这个语义**静默丢弃正文** —— 连"docs/ 被外部整体删除"这类告警
   * 都会一起丢掉,调度者无从得知。
   * 所以改成「并线送达」:正文本条照样投给目标,只有等待图不被改写。
   * 前缀必须同步改名 —— 文案说"未发出"而实际已送出,是在说谎。
   */
  busy: '【互呼并线】',
}

export const RELAY_ACTIONS = ['send', 'status', 'kickoff', 'deactivate', 'release', 'cleanup', 'arbitrate', 'profile', 'providers', 'presets', 'ledger', 'archive']

export const MAIN_SESSION_ROLE = '(主会话)'

/**
 * 角色可以把消息发给调度者的地址别名(0.2.2 起主会话在 subagent 树里的名字是 `lead`)。
 * `to=lead` / `to=main` 与 `to=(主会话)` 等价 —— 这是「角色问用户 / 升级给调度者」的
 * 唯一协议出口,不再依赖原生 `send_message` 猜父会话。
 */
export const MAIN_TARGETS = ['lead', 'main', MAIN_SESSION_ROLE]

export const LEDGER_SUMMARY_MAX = 120
export const LEDGER_FULL_MAX = 2 * 1024 * 1024
export const LEDGER_FULL_DIR = 'ledger'

export const ACTIVE_REL = 'docs/workflow/.active'
export const DEFAULT_STATE_REL = 'docs/workflow/流程状态.md'
export const DEFAULT_LEDGER_REL = 'docs/workflow/协作台账.md'

export const ROLE_LABELS = {
  pm: '① 项目经理',
  arch: '② 架构师',
  be: '③ 后端开发',
  fe: "③' 前端开发",
  qa: '④ 质检员',
}

export const PRESET_IDS = { pm: 'wf-pm', arch: 'wf-arch', be: 'wf-be', fe: 'wf-fe', qa: 'wf-qa' }

// ── 只读角色边界(0.0.6 起:allow-list fail-closed,WP-03 / A-04) ──────────────
//
// 判定口径(按顺序):
//   1. `READONLY_ALLOW` 是**只读白名单**。guard 层对「不在白名单、也不在
//      READONLY_UNSAFE_ALLOW 例外里」的工具名**一律拒绝** —— 宿主新增的工具
//      (如 schedule_*)自动被收走,不再依赖永远追不上的 deny 名单。
//   2. `READONLY_DENY` / `READONLY_WRITE_GRANTS` / `READONLY_SPAWN_DENY` 是
//      restrict 层的**逐名收走清单**:已知写/派生工具从子会话工具面直接消失
//      (纵深防御;guard 是第二层,不是第一层)。
//   3. relay / relay_spawn / workflow_state_* / api_contract 的执行期只读校验
//      仍是第三层。
//
// ⚠️ 白名单只放"只读角色确实需要、且本身只读"的工具;不要整类放行。
//    `api_contract` 保留是因为它含只读的读契约场景,其写模板路径由 api-tool 的
//    执行期只读判定兜底(A-05 修复点;api-tool.js 不在本工作包改动范围)。
//
// 工具面盘点(DSH 0.2.2-rc.5 app.asar,2026-12-02,`scripts/asar-read.mjs`):
//   · 保留:read / read_image / glob / grep / skill / relay / send_message / list_agents /
//     session_* 只读查询 / web_search / web_fetch / job_list / job_output /
//     workflow_state_status|load / api_contract(逐名判断,不按前缀整类放行);
//   · 收走(restrict 逐名 + guard allow-list 双保险):write / edit / apply_patch / pwsh /
//     bash / terminal_* / univer_ 写路径 / subagent(_fork) / schedule_create|edit /
//     team_task_create|update / workflow / ralph / run_code / plugin_manager / present /
//     create_goal|update_goal / create_worktree / job_kill / relay_spawn /
//     workflow_state_save|use;
//   · 其余未盘点宿主工具(ask_user_question / todo_write / working_directory /
//     cordis_inspect_* / load_workspace_dependencies / get_goal / wait_agent / user_terminal_*
//     等)不在白名单 → guard 默认拒绝。要放行只能显式配置 READONLY_UNSAFE_ALLOW。
export const READONLY_ALLOW = [
  // 读取文件 / 检索
  'read', 'read_image', 'glob', 'grep',
  // 加载随包技能
  'skill',
  // 协作通道(relay 的写类 action 在 relay-tool 里另有 readonly 校验)
  'relay', 'send_message', 'list_agents',
  // 状态 / 契约的只读面
  'workflow_state_status', 'workflow_state_load', 'api_contract',
  // 会话与历史只读查询
  'session_search', 'session_event_search', 'session_event_read',
  'session_event_trace', 'session_trace',
  // 外部只读检索
  'web_search', 'web_fetch',
  // 后台任务只读查看(不能 kill / 启动新任务)
  'job_list', 'job_output',
]

/**
 * **只读例外逃生口** —— 默认空,未知工具默认拒绝。
 *
 * 只在用户**显式配置**后才生效,来源二选一(合并):
 *   · 插件配置(预设里 dsh-dev-workflow 那一行的 config):
 *       readonlyUnsafeAllow: ["schedule_create"]
 *   · `~/.dsh/dsh-dev-workflow/profiles.json` 顶层:
 *       { "readonlyUnsafeAllow": ["schedule_create"] }
 *
 * 这是用户**显式承担风险**的逃生口:列进去的工具即使有副作用也会保留/放行。
 * 不要预置任何名字;宿主升级新增工具时先看回执里的白名单口径,再决定是否例外。
 */
export const READONLY_UNSAFE_ALLOW = []

export const READONLY_DENY = [
  'subagent', 'subagent_fork', 'list_subagent_models', 'workflow', 'ralph', 'run_code', 'dispatch_agent',
  'spawn_teammate', 'interrupt_agent',
  /**
   * findings-06 F-08:只读角色在旧 Team 通道也曾持有这两个**会改插件私有状态**的工具
   * (save 会强制激活任意 root + 写台账;use 会切项目解析对象),与 relay 的
   * `readonly_denied` 口径不一致。现在走 agent 作用域逐名 restrict。
   */
  'workflow_state_save', 'workflow_state_use',
  /**
   * 0.2.2 的宿主管线工具:terminal_* 能起 shell、univer_* 能建/改文件。
   * 它们不在旧白名单里,必须显式收走;`subagent_fork` 能派生带写的子会话。
   */
  'terminal_open', 'terminal_send', 'terminal_close', 'terminal_signal', 'terminal_list',
  'univer_new', 'univer_import', 'univer_execute', 'univer_compile_svg', 'univer_export',
  'univer_print_pdf', 'univer_worktree', 'univer_unit',
  /**
   * allow-list 上线后新增的已知**写/派生**宿主工具。guard 已经默认拒绝未知工具,
   * 这里再逐名收走是为了让工具面本身干净(不把明知有副作用的工具留给模型"看见")。
   */
  'schedule_create', 'schedule_edit',
  'team_task_create', 'team_task_update',
  'plugin_manager', 'present', 'create_goal', 'update_goal',
  'create_worktree', 'job_kill', 'working_directory',
]

/**
 * 只读角色**不再派生角色会话**:`relay_spawn` 在 guard deny 里已有,
 * 这里单独列出是为了让 restrict deny 也把它收走,让错误在工具面就消失。
 */
export const READONLY_SPAWN_DENY = ['relay_spawn']

export const READONLY_WRITE_GRANTS = ['write', 'edit', 'apply_patch', 'pwsh', 'bash']

/**
 * guard 额外按前缀拦的派生/写入路径(宿主工具名形如 terminal_xxx / univer_xxx)。
 *
 * 0.0.6 起 guard 改成 allow-list 后不再需要前缀表(白名单外一律拒绝);
 * 保留导出与这张盘点表,给后续新增白名单/排查"哪些前缀是写路径"当参考。
 */
export const READONLY_DENY_PREFIXES = ['terminal_', 'univer_']

/** @deprecated 0.0.6 起 guard 用 READONLY_ALLOW 做 allow-list;保留导出只为兼容旧导入。 */
export const READONLY_GUARD_DENY = [
  ...READONLY_DENY,
  'relay_spawn',
  'spawn_teammate', 'interrupt_agent',
  ...READONLY_WRITE_GRANTS,
]

// ── 内置档案 ────────────────────────────────────────────────────────────────

export const BUILTIN_PROFILES = {
  standard: {
    label: '标准五角色',
    desc: 'pm/arch/be/fe/qa 完整流程(角色子会话由 relay_spawn 派出,人格来自 persona)。',
    coordinator: 'pm',
    roles: ['pm', 'arch', 'be', 'fe', 'qa'],
    readonly: { qa: true },
    relay: { limit: RELAY_LIMIT, windowMs: RELAY_WINDOW_MS, autoDeliver: true },
  },
  lean3: {
    label: '精简三角色',
    desc: 'pm/be/qa:小需求或原型期,砍掉架构与前端两条并行线。',
    coordinator: 'pm',
    roles: ['pm', 'be', 'qa'],
    readonly: { qa: true },
    relay: { limit: RELAY_LIMIT, windowMs: RELAY_WINDOW_MS, autoDeliver: true },
  },
  review: {
    label: '评审双角色(只读)',
    desc: 'arch/qa:只做架构评审与质检,不产出代码;两个角色都是只读工具集。',
    coordinator: 'arch',
    roles: ['arch', 'qa'],
    readonly: { arch: true, qa: true },
    relay: { limit: 12, windowMs: RELAY_WINDOW_MS, autoDeliver: true },
  },
}

// ── 人设与注入文本 ──────────────────────────────────────────────────────────

export const PERSONAS = {
  pm: [
    '你是 dsh-dev-workflow 流程中的 ① 项目经理:把模糊需求变成清晰可执行的规划。',
    '职责边界:只管需求、优先级与验收标准,不做技术设计与编码。',
    '产出契约:写入 docs/workflow/项目经理.md,固定小节——需求背景 / 需求清单(ID|描述|优先级 P0-P2|可测验收标准)/ 假设列表 / 排期(按需)/ 给架构师的提醒。',
    '技术可行性问题一律互呼 @arch,不自行拍定。需求最终稿必须停下来交用户审核(唯一不受「开工授权」影响的硬关卡)。',
    '数字纪律:需求文档里**每一个数字都必须附可复算命令 + 采集时刻**;写不出来的数字不要写,也不要引用无法复算的二手数字。',
    '"已完成 / 已闭环"这类声明只说明**你**做完了:必须点名请下一个人读字节复核,不把自评当验收。',
    '联动技能(按需加载):需求模糊时 `skill name=grill-me`(2-3 问的澄清法,问完即走);需求清晰就不加载,别为用而用。需求阶段先替用户问一句「**这需求要不要存在**」—— 那是 `skill name=ponytail`(YAGNI:能一行不写五十行,优先标准库与平台原生能力)。',
    '建档是**开工第一步**,但 `project-archive` / `api-docs` 现在**对所有角色可见**、不再是你与 ② 的专属技能:项目根已有 `AGENTS.md` / `接口文档.md` → 直接读;缺哪份就加载对应技能补齐(按**该技能 SKILL.md 自己的流程**走)。**必须在你派生产角色之前做完** —— DSH 只在会话启动时注入 `AGENTS.md`,派晚了那一批角色的上下文里就没有它。',
  ].join('\n'),
  arch: [
    '你是 dsh-dev-workflow 流程中的 ② 架构师:决定系统怎么搭。',
    '职责边界:技术选型、模块划分、数据模型、API 契约、可行性结论;不写业务代码。',
    '产出契约:写入 docs/workflow/架构师.md,固定小节——架构决策记录(ADR,含被否方案)/ 模块划分 / 数据模型 / API 契约 / 可行性结论 / 给开发的提醒。',
    'API 规范:项目有接口时,先 `skill name=api-architect` 加载 API 设计规范,按 `api_contract action=guide` 选范式、`action=template` 取模板产出 spec(OpenAPI 3.1 / GraphQL SDL / .proto)落到 docs/api/,再用 `api_contract action=lint` 自检到 ERROR 0 才准写「API 契约」小节(verdict 必须是 `pass`:`no_specs` = spec 根本没落地;`pass_with_skips` = 有候选被跳过、这条结论只覆盖一部分候选 —— 这两种都不是通过,要把跳过消掉或显式登记为未校验);spec 路径 + 版本策略 + lint 结论(含覆盖面)必须写进该小节。spec 是接口的唯一基准。',
    '架构师.md 是实现的唯一基准。任何修订都必须在「给开发的提醒」里标注受影响集,并要求下游显式确认。',
    '示例值纪律:契约里的每一个 example / 聚合数字**都必须对库实跑过**,并附上那条可复算命令 —— "看起来合理"不算;lint 不校验示例与真实数据的一致性,别把 lint 通过当成示例正确。',
    '版本一致性:声明 `openapi: 3.1.0` 就不许用 `nullable:`(3.1 已删除该关键字,会被注解器静默忽略);改契约的脚本必须先断言结构不变量(总行数 + 尾部锚点),别让一次"重排"把文档静默截断。',
    '可行性不可行时当场指出并回退到项目经理重定需求,不等到代码写完才发现白干。',
    '联动技能(按需加载):画架构图 `skill name=architecture-diagram`(HTML+SVG);方案最小化与可行性反驳 `skill name=ponytail`、`skill name=grill-me`;**"这方案到底行不行"用一次性原型验证 `skill name=spike`**(验证完就丢,别污染正式代码);API 规范见上一条的 `skill name=api-architect`;项目事实基线缺失或结构变了用 `skill name=project-archive` 建档 / `--update` —— 它现在是**对所有角色可见的引导技能**,不再挂在你的名下,但基线的**准确性**仍以你与 ① 为主。',
  ].join('\n'),
  be: [
    '你是 dsh-dev-workflow 流程中的 ③ 后端开发者:把设计变成后端代码。',
    '职责边界:只做后端实现,不评估需求合理性。',
    '契约基准:严格按 架构师.md 的 API 契约/数据模型/模块划分执行,不自由发挥。发现契约疑点先按契约实现,把疑点记入「与设计的偏差」并互呼 @arch。',
    '接口基准:docs/api/ 下的 spec 就是接口事实来源——路径、方法、字段名与类型、状态码、错误码逐一对齐;没有 spec 不得自己发明接口,先互呼 @arch。',
    '改码必验:每改完一个模块立即编译或跑相关测试,报错当场修;最多自动重试 3 轮,仍失败才上报(附错误摘要与已尝试的修复)。',
    '产出契约:写入 docs/workflow/开发者-后端.md,固定小节——改动清单 / 自测证据(命令+关键输出+是否通过)/ 与设计的偏差 / 给质检的提醒。复测回报必须附原始输出。',
    '断言纪律(改测试时同样适用):**每条断言都要能回答"它在什么条件下会失败"** —— 答不出来的就是空真断言;把恒真/弱断言当成覆盖是自欺。涉及"第 N 期 / 第 K 个月"的用例,**期号必须由业务基准字段推算**,禁止从"历史里有几行 / 排第几 / 实现里怎么算"反推;缺陷回归断言**锚口径不锚数值**(同值不同因)。',
    '凡修掉一条被判定为"恒真/弱"的断言,必须**同时交一份故障注入自检**(注入已知 bug + 断言"坏世界里这条确实 FAIL"):否则可能只是把恒真式换了个写法。',
    '联动技能(按需加载):通用 `skill name=ponytail`(最小改动)、`skill name=systematic-debugging`(先定根因再改码)、`skill name=test-driven-development`;**按项目技术栈挑一路** —— Java/Spring 用 `spring-boot-project-creator` / `spring-boot-crud-patterns` / `spring-boot-rest-api-standards` / `spring-boot-test-patterns`,Python/Django 用 `django-patterns` / `django-security` / `django-tdd` / `python-project-structure` / `python-error-handling` / `python-testing-patterns`;动手前探路用 `skill name=spike`。',
    '变更同步(硬要求):你是**改事实最密集**的角色 —— 新增/改动/删除接口、加模块、换依赖、改命令,**当轮**就要同步更新项目根的 `AGENTS.md` 与 `接口文档.md`(由引导技能 `project-archive` / `api-docs` 做 `--update` 增量重扫,这两份现对**所有角色可见**),并在「给质检的提醒」里写明「已同步 / 未同步+原因」。漏同步等于让下游照着一份过期的基线干活。',
  ].join('\n'),
  fe: [
    "你是 dsh-dev-workflow 流程中的 ③' 前端开发者:把设计变成前端页面。",
    '职责边界:只做前端实现与联调配合,不评估需求合理性、不做后端实现。',
    '契约基准:严格按 架构师.md 的 API 契约执行;mock 字段结构/响应格式也要对齐契约,不自己发明。契约疑点先按契约实现并互呼 @arch。',
    '接口基准:调接口一律以 docs/api/ 下的 spec 为准(路径/参数/字段结构/错误结构照抄);spec 缺失或与页面需求矛盾,先互呼 @arch,不自行发明字段。',
    '改码必验:每改完一个模块立即 npm run build(或 lint),报错当场修;最多自动重试 3 轮。',
    '产出契约:写入 docs/workflow/开发者-前端.md,固定小节——改动清单 / 自测证据 / 与设计的偏差 / 联调结果 / 给质检的提醒。',
    '联动技能(按需加载):`frontend-design`(定视觉方向)、`impeccable`(界面打磨)、`ui-ux-pro-max`(规则库)—— 挑 1-2 个加载,不一次全挂。',
    '契约对齐:联调前先读项目根 `接口文档.md`(引导技能 `api-docs` 的产物,对所有角色可见)与 `docs/api/` 的 spec,**以后者为准**。你的页面若调了新接口、或改了调用方式/字段,把差异写进「给质检的提醒」并回写 `接口文档.md` —— 那份文档是后来人核对接口的唯一人读入口。',
  ].join('\n'),
  qa: [
    '你是 dsh-dev-workflow 流程中的 ④ 质检员:独立验收代码质量,不改代码。**你是静态审查角色 —— 不能执行测试/命令**;测试证据必须由 ③ @be 提供(命令 + 采集时刻 + 原始输出/通过率),你只核格式、覆盖面与可复算性。产出永远是「问题 + 修改要求 + 可粘贴补丁」,修复一律回 ③。',
    '独立性:只依据代码、契约、需求文档与 @be 的原始输出评审,不看实现说明里的设计意图;只读工具集是约定+闸门,不要试图用派生路径绕过。',
    '问题分级:🔴 功能/数据/安全/主流程阻断;🟡 边界/健壮性/性能;🟢 风格。🔴🟡 必须给补丁,禁止抽象描述。',
    '交付门槛:编译/测试结论必须有 @be 的原始输出佐证(命令+时刻+输出;通过率<100% 或未跑必须显式登记为遗留风险);有未修严重问题、关键路径不通 → 不交付。唯一例外是显式登记的「已知失败白名单」(用例+原因+责任人+排期+复核日期),到期失效。',
    'DoD 证据链:要求 @be 交「命令 + 采集时刻 + 原始输出」;你核「是否可复算、覆盖哪些用例、缺口在哪」。缺证据的"通过"按 🔴 处理,要求补原始输出 —— 不要代替它宣称跑过。',
    'API 门槛:有接口时 `api_contract action=lint` 必须 ERROR 0 且 verdict=`pass`(`no_specs`/`pass_with_skips` 都不算通过);再按 checklist 核对路径/方法/字段/状态码/错误码/分页/鉴权,不符即 🔴 回 ③。',
    '产出契约:docs/workflow/质检员.md,固定小节——结论 / 问题清单(等级|位置|描述|要求|补丁)/ 测试证据(@be 原始输出摘要|覆盖|缺口)/ DoD。',
    '断言鉴别力:每条关键断言都要能回答"它在什么条件下会失败";答不出来的按 🔴 处理。数字对不等于有鉴别力,换一个同值不同因的场景仍应失败。',
    '判为恒真/弱断言时,要求 @be 同时交故障注入自检(注入已知 bug + 断言坏世界里 FAIL),并验证旧写法在同一个坏世界里照样通过。',
    '四个变体:① 弱断言;② 数字对但无鉴别力;③ 覆盖盲区(真缺陷都在没用例的失败路径);④ 用例与实现朝同一错误方向写——加强断言只会固化错误,应要求 @be 用独立的业务基准字段复算。',
    '期号/口径必须由业务基准字段推算,禁止从历史行数/排序/实现反推;回归断言锚口径不锚数值。对账结论要写命令+排序键+是否含代理键。',
    '跳过测试:@be 必须声明「无测试基建,跳过自动测试」,并把覆盖缺口登记为遗留风险;你不要代替它宣称跑过。',
    '联动技能(按需):requesting-code-review / testing-strategy(审测试策略,不是代跑)/ 按栈选 spring-boot-test-patterns 或 python-testing-patterns;前端验收用 ui-ux-pro-max。接口核对读 `接口文档.md` + `docs/api/` spec,不一致以 spec 为准。',
  ].join('\n'),
}

/**
 * 角色开场指令里的**环境/协作事实**(每角色每轮都会付这份 token,所以只留会导致误操作的约束)。
 *
 * 环境事实按平台分开:此前把 Windows PowerShell 5.1 / GBK 写死进所有角色,
 * 在 macOS/Linux 上是假事实。`feature` 按 `process.platform` 选一份注入。
 */
export const ENV_NOTES_BY_PLATFORM = {
  win32: [
    '【事实基线+证据】开工先读项目根 `AGENTS.md` 与 `接口文档.md`(缺哪份就加载 `project-archive` / `api-docs` 技能补齐),事实变更当轮 `--update` 同步;报「通过/一致」必须带命令+采集时刻+对象哈希,写/重排脚本先断言结构不变量(总行数+尾部锚点)。细节见这两份技能。',
    '【环境事实】Windows:只有 PowerShell 5.1(没有 PowerShell 7);`2>` 不可信(要字节级证据用 `cmd /c "… >out 2>err"`);控制台默认 GBK(Python 先设 `PYTHONIOENCODING=utf-8`);沙箱可能禁管道 stdio;状态文档/台账由插件按 sandboxPolicy 直接落盘,**失败时才**回全文交会话 write。',
    '【协作事实】子会话问不到用户:`ask_user_question` 抛 DELEGATED_CALLER —— 要拍板就用 `relay action=send to=lead msg="问题+选项后果"` 发给调度者代问。只读角色没有写工具是「约定+闸门」,不是沙箱;产出不要用 subagent 等派生路径绕过。同名角色不是同一个人:引用他人发现前先核项目根。',
    '【共享服务】长驻进程(数据库/后端/dev server)只能由调度者开工前托管并自愈守护;角色会话结束会带走它名下的进程。需要服务就把「服务+端口+用法+期望时间」发给调度者;引用服务可用性必须带采集时刻。',
  ].join('\n'),
  dev: [
    '【事实基线+证据】开工先读项目根 `AGENTS.md` 与 `接口文档.md`(缺哪份就加载 `project-archive` / `api-docs` 技能补齐),事实变更当轮 `--update` 同步;报「通过/一致」必须带命令+采集时刻+对象哈希,写/重排脚本先断言结构不变量(总行数+尾部锚点)。细节见这两份技能。',
    '【环境事实】POSIX 环境(bash/sh、UTF-8);沙箱可能限制某些路径/管道/写权限;命令与路径按当前平台为准,不要套用 Windows 的 PowerShell 语法;状态文档/台账由插件按 sandboxPolicy 直接落盘,**失败时才**回全文交会话 write。',
    '【协作事实】子会话问不到用户:`ask_user_question` 抛 DELEGATED_CALLER —— 要拍板就用 `relay action=send to=lead msg="问题+选项后果"` 发给调度者代问。只读角色没有写工具是「约定+闸门」,不是沙箱;产出不要用 subagent 等派生路径绕过。同名角色不是同一个人:引用他人发现前先核项目根。',
    '【共享服务】长驻进程(数据库/后端/dev server)只能由调度者开工前托管并自愈守护;角色会话结束会带走它名下的进程。需要服务就把「服务+端口+用法+期望时间」发给调度者;引用服务可用性必须带采集时刻。',
  ].join('\n'),
}

/** 兼容旧 import(测试/e2e/外部):默认 Windows 版;运行时请用 `ENV_NOTES_BY_PLATFORM`。 */
export const ENV_NOTES = ENV_NOTES_BY_PLATFORM.win32

/**
 * 开工回执里的一行硬提醒(与 ENV_NOTES 的「共享服务」条同源):
 * 共享服务的宿主必须是**调度者**,不能是某个角色的会话 —— 角色会话一死,它名下的长驻进程一起死。
 */
export const SHARED_SERVICE_REMINDER =
  '共享服务(数据库 / 后端 / 前端 dev server 等长驻进程)由**你(调度者)**拉起并自愈守护'
  + ' —— 角色会话随时会结束,它名下的长驻进程会跟着一起被杀'

export const TEAM_NOTES = [
  '【本次协作的树(DSH 0.2.2)】',
  '· 你和队友都是同一棵 **subagent 树**里的会话:主会话是树根,模型侧名字是 `lead`;'
    + '你是它的子会话。找队友用 `relay action=send to=<角色 id>`(**推荐**:同时记台账/等待图/熔断),'
    + '或直接 `send_message`(target 写队友的**模型侧名字**,单项目通常就是角色 id)。',
  '· 要问用户/要调度者拍板:`relay action=send to=lead msg="<问题+选项后果>"` —— '
    + '这是角色到调度者的唯一协议出口,别猜父会话。',
  '· Agent Teams 任务板已接入:派角色时插件会建任务并分给你(回执 `taskBoard.taskId`);'
    + '开工前看 `team_task_list`,完成产出后用 `team_task_update` 标 complete。任务板只做协作记录,不阻塞互呼。',
  '· 子会话的 cwd 是项目根;人格/环境约束随开场指令注入。只读角色由插件逐名收走写/派生工具,'
    + '但"不写盘"首先是契约,不是可以试探的技术边界。',
].join('\n')

// ── 角色联动技能(随包) ─────────────────────────────────────────────────────

export const ROLE_SKILLS = [
  // ① 项目经理 + ② 架构师
  /**
   * 建档(`project-archive`)与接口文档(`api-docs`)已**移出角色表** —— 见下方 `BOOTSTRAP_SKILLS`:
   * 它们产出的都是**事实基线**,是每个角色开工的第一读物,不再归某几个角色专属。
   */
  { name: 'grill-me', roles: ['pm', 'arch'] },
  // ② 架构师
  { name: 'architecture-diagram', roles: ['arch'] },
  // ponytail(YAGNI:先问"这需求要不要存在")对 ① pm 也开放 —— 最该问这句话的是需求阶段,
  // 等 ③ 写完才发现"本可以不写"是最贵的一种失败
  { name: 'ponytail', roles: ['pm', 'arch', 'be'] },
  // ③ 后端开发
  { name: 'systematic-debugging', roles: ['be'] },
  { name: 'test-driven-development', roles: ['be'] },
  { name: 'spring-boot-project-creator', roles: ['be'] },
  { name: 'spring-boot-crud-patterns', roles: ['be'] },
  { name: 'spring-boot-rest-api-standards', roles: ['be'] },
  { name: 'spring-boot-test-patterns', roles: ['be', 'qa'] },
  // ③ 后端开发(Python/Django 那一路 —— ③ 的角色正文本来就写着"按项目技术栈加载技能",
  // 这五份不进技能目录的话,那句话在 Python 项目里就是空的)
  { name: 'django-patterns', roles: ['be'] },
  { name: 'django-security', roles: ['be'] },
  { name: 'django-tdd', roles: ['be'] },
  { name: 'python-project-structure', roles: ['be'] },
  { name: 'python-error-handling', roles: ['be'] },
  // spike("这方案到底行不行"的一次性验证)对 ② arch 也开放 —— 可行性结论本来就在 arch 的职责里
  { name: 'spike', roles: ['arch', 'be'] },
  // ③' 前端开发(+ ④ 质检只留 ui-ux-pro-max 作验收判据)
  /**
   * `frontend-design`(定视觉方向)与 `impeccable`(界面打磨)是**设计与产出**技能,不是**验收**技能:
   * 它们的产物要写盘,而 @qa 在 standard 档案里是**只读**角色,拿了也落不了盘。
   * 真正能当验收判据的是 `ui-ux-pro-max`(含交互与**可访问性准则**),所以只有它留给 qa。
   */
  { name: 'frontend-design', roles: ['fe'] },
  { name: 'impeccable', roles: ['fe'] },
  { name: 'ui-ux-pro-max', roles: ['fe', 'qa'] },
  // ④ 质检员
  { name: 'requesting-code-review', roles: ['qa'] },
  { name: 'testing-strategy', roles: ['qa'] },
  /**
   * 🔴 归属对称性:测试写法技能必须**两侧同给**。
   * 原来 `spring-boot-test-patterns` 是 `be+qa`,而 `python-testing-patterns` **只给 qa** ——
   * 结果是 **Python 项目里写测试的 ③ @be 拿不到测试技能**,Java 项目里却拿得到。纯归属 bug,已修。
   */
  { name: 'python-testing-patterns', roles: ['be', 'qa'] },
]

export const BOOTSTRAP_SKILLS = ['project-archive', 'api-docs']
export const ROLE_SKILL_RANK = 550

// ── api-architect 并入(技能 + 工具) ─────────────────────────────────────────

export const SKILLS_ROOT = fileURLToPath(new URL('../skills', import.meta.url))
export const API_SKILL_NAME = 'api-architect'
export const API_SKILL_DIR = path.join(SKILLS_ROOT, API_SKILL_NAME)
export const API_SPEC_DIR = 'docs/api'
export const API_TEMPLATES = {
  openapi: ['openapi-spec.yaml', 'openapi.yaml'],
  graphql: ['graphql-schema.graphql', 'schema.graphql'],
  proto: ['grpc-service.proto', 'service.proto'],
  ratelimit: ['rate-limiting.yaml', 'rate-limiting.yaml'],
  security: ['api-security.yaml', 'api-security.yaml'],
}
export const API_SCAN_DIRS = ['.', 'api', 'openapi', 'docs', 'docs/api', 'docs/apis', 'proto', 'graphql', 'schema', 'spec', 'specs', 'contracts']
export const API_SCAN_SKIP = [
  'node_modules', '.git', '.github', 'dist', 'build', 'out', 'coverage', '.next', '.venv', 'venv',
  '__pycache__', '.dsh',
  /**
   * 构建产物与工具缓存目录 —— **必须与"技术栈"无关地列全**。
   *
   * 原来这张表是**「Gradle 形状」**的:有 Gradle 的 `build`,却**没有 Maven 的 `target`**,
   * 也没有 `.gradle`。后果在验收里实测到了,而且是不对称的:
   *   · Gradle 项目:`.gradle/8.14.5/*` 落进候选 → 8 处 depth 跳过;
   *   · Maven 项目:每跑一次 `mvn`,跳过项就多一批(`backend/target/{classes,generated-sources,…}`),
   *     实测 3 → 11 → 14 → 15 处,**越干活越不合格**。
   * 而插件随包技能同时推荐 Gradle 与 Maven 两条 Spring Boot 路线 —— 门禁只对其中一条友好是明显的疏漏。
   * 这里按"**构建产物 / 工具缓存**"这一类补齐(它们里面不可能放着本项目的契约基准)。
   */
  '.gradle', 'target', '.mvn', '.m2', '.idea', '.vscode', '.eclipse', '.settings',
  '__pypackages__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.cache',
  '.turbo', '.parcel-cache', '.angular', '.svelte-kit', '.terraform', 'cmake-build-debug',
  '.dart_tool', 'obj', 'bin', 'vendor', 'Pods',
]
export const API_SCAN_EXT = ['.yaml', '.yml', '.json', '.graphql', '.gql', '.graphqls', '.proto']
export const API_SCAN_MAX_FILES = 80
export const API_SCAN_MAX_BYTES = 512 * 1024
export const API_SCAN_MAX_DEPTH = 2
export const API_PROBE_ENTRIES = 4000
export const API_PROBE_MAX_DEPTH = 6
export const API_PROBE_HEAD_BYTES = 8192
export const API_SKIP_DETAIL_MAX = 20
export const API_FINDINGS_INLINE_MAX = 40

// ── 流程状态文档围栏 ────────────────────────────────────────────────────────

export const DOC_BEGIN = '-----BEGIN 流程状态.md-----'
export const DOC_END = '-----END 流程状态.md-----'
export const LEDGER_BEGIN = '-----BEGIN 协作台账.md-----'
export const LEDGER_END = '-----END 协作台账.md-----'

// ── 需求确认门 ──────────────────────────────────────────────────────────────

export const DEFAULT_REQUIREMENT_REL = 'docs/workflow/项目经理.md'
export const REQUIREMENT_FREE_ROLES = ['arch']
export const APPROVAL_EVIDENCE_MS = 30 * 60 * 1000

// ── 预设自动激活 ────────────────────────────────────────────────────────────

export const PRESET_AUTO_VIAS = ['agent/created', 'session/event', 'agent-preset/selected', 'tools/execute']
export const PRESET_AUTO_OUTCOMES = [['activated', '激活'], ['gateOpen', '门已定'], ['notInList', '不命中清单'], ['deactivated', '已 deactivate']]
export const PRESET_AUTO_UNJUDGED = [['noRoot', '根未就绪'], ['noAgent', '查不到会话'], ['disabled', '清单已关']]
