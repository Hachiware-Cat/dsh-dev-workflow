---
name: api-architect
description: >
  接口契约的设计规范:REST / GraphQL / gRPC / WebSocket 的选型、资源建模、版本演进、
  幂等与并发、错误模型、分页、限流、鉴权。涉及 OpenAPI / Swagger、GraphQL SDL、
  Protocol Buffers、OAuth 2.0 / JWT、API 网关与 SDK 生成时加载。随 dsh-dev-workflow 一起发布,
  并由插件工具 api_contract 提供模板、lint 与质量清单。
  适用场景:当任务涉及接口契约(端点、请求/响应结构、错误码、版本策略、分页、限流、鉴权)时加载。
  dsh-dev-workflow 流程中由 ② 架构师在产出「API 契约」小节前加载;③ 开发按它实现;④ 质检按它核对。
---

# API Architect(随 dsh-dev-workflow 发布)

> **随包说明**:随 `dsh-dev-workflow` 发布(包内 `skills/api-architect/`),默认只在**已激活**项目出现;随包附件(`references/`)相对本技能目录解析。
> **工具名**:本文用 DSH 工具名(见宿主工具表);见到 `Read`/`Bash`/`Terminal` 等写法按同名工具理解。环境约束(PowerShell 5.1/编码/沙箱)见系统提示 `ENV_NOTES`。
> 契约模板/lint 由插件工具 `api_contract` 提供(见工具表);本技能只负责规范与参考件。

## 一、在 dsh-dev-workflow 里怎么用(四步)

| 步骤 | 谁 | 动作 |
|---|---|---|
| 1. 选范式 | ② 架构师 | `api_contract action=guide` —— REST 做 CRUD、GraphQL 做灵活查询、gRPC 做内部服务 |
| 2. 取模板 | ② 架构师 | `api_contract action=template kind=openapi\|graphql\|proto\|ratelimit\|security` → 插件**直写** `docs/api/`;已存在默认拒覆盖,显式 `force=true` 先备份再覆盖;直写失败才回全文交会话 `write` |
| 3. 自检 | ② 架构师 | `api_contract action=lint` → **verdict 必须是 `pass` 才准写「API 契约」小节**:`no_specs` = spec 没落地;`pass_with_skips` = 有候选被跳过、这条结论只覆盖**已扫到的**候选(跳过按"处"算:一处 = 一个文件或一棵未展开的子树,有子树时连分母都无法确定;跳过**记录**多到明细放不下时会写成 `≥N 处`,见下)—— 两种都不是通过 |
| 4. 登记 | ② 架构师 | spec 路径 + 版本策略 + lint 结论(**含覆盖面**)写进 `架构师.md` 的「API 契约」;契约变更走 `workflow_state(action=save, contractRevision=…)`(旧名 `workflow_state_save`;新入口 `workflow_state(action=save)`,0.2.0 删) |

> **候选被跳过时怎么办**:lint 会按原因分组留痕,照它的分支处理 ——
> `depth`(超过 2 层)用 `paths` **精确指到文件**可以补进结论(指到它 2 层内的目录同样有效;
> 指到更高的祖先目录仍会因深度被跳过);`oversize`(超过 512 KB)
> **精确指路无效**(size 守卫对 `paths` 同样生效),只能拆到上限以下,或确认它不属于本项目契约
> 并在「API 契约」小节**显式登记为未校验 + 原因**。`paths` 的语义是**追加**(默认候选目录 ∪ paths),
> 不是"只扫这里"。
>
> **看到「明细已截断」时**:留痕里的 `跳过 N 处` 会写成 `≥N 处`,并且紧跟一行
> 「本次共记下 M 条跳过记录,留痕只保留前 20 条明细;另有 K 条连明细都没有」。这是**如实交代**,
> 不是让你去找全量 —— **没有**这样的字段(`payload.scanSkipped` 就是那批明细,同样没有它们)。
> 这时要做的是:按已列出的那些先处理(depth 补进结论 / oversize 拆小或登记未校验),
> 并把「跳过记录还有 K 条没有明细」**如实登记**在「API 契约」小节旁边 —— 别写"已全部覆盖"。

下游:③ 开发**按 spec 实现**(字段名/状态码/错误结构逐一对齐,不自行发明接口);
④ 质检**核对实现与 spec**(路径/方法/字段/状态码/错误结构),口径是 `api_contract action=checklist`。

> 契约优先(API-first):`写契约 → 生成桩 → 实现 → 对着 spec 测`。spec 是唯一基准,代码不是。

## 二、定契约先定这四件事

**① 范式。** 一次只选一个主范式,不要"REST 打底再随手加几个 GraphQL 端点"。

| 场景 | 选它 | 理由 |
|---|---|---|
| 对外公开、资源增删改查 | REST + OpenAPI | 可缓存、可被任何客户端消费、工具链最全 |
| 前端要按页面自由取数、字段组合多变 | GraphQL | 一次请求拿够,省掉 BFF 的手工聚合 |
| 内部服务间调用、强类型、要流式 | gRPC + proto | 契约进代码生成,二元解析比 JSON 省 |
| 只做服务端推送 | WebSocket / SSE | 别拿它承载请求-响应,会自己造一套超时与重试 |

**② 信封。** 全站固定一种成功形态与一种失败形态,别一处一个样。
成功把资源放在 `data`、把分页与旁路信息放在 `meta`;失败用 `application/problem+json` 的字段族
(`type` / `title` / `status` / `code` / `detail` / `details`)。**业务码字段 `code` 必须稳定、可枚举、
不随文案改动** —— 它是唯一能被 SDK 与告警引用的东西。

**③ 版本策略。** 发第一个版本之前就定死,并且写进文档:URL 前缀(`/v1/...`)最直白、最适合对外;
媒体类型协商(`Accept: application/vnd.<产品>.v1+json`)最"正确"但最难排查;
查询参数(`?version=1`)最省事也最容易被漏掉。**三选一,不要混用**。

**④ 错误码表。** HTTP 状态码表达"这一类请求出了什么问题",业务码表达"具体是哪一条规则"。
两套并存,不要用状态码硬扛业务语义(把五种失败都塞进 400 的那种)。每个业务码要能回答:
调用方看到它应该做什么 —— 改参数、换凭据、退避重试,还是别重试。

## 三、资源与命名

- 路径用**名词复数**,动作交给 HTTP 方法:`POST /orders` 而不是 `POST /createOrder`。
- 状态流转这类"不是增删改查"的操作,建模成**子资源**:`POST /orders/{id}/cancellations`
  而不是给订单加一个 `status=cancelled` 的万能 PATCH —— 后者无法表达"谁在什么时候申请的取消"。
- 标识符一旦对外就**不许复用**。订单号被退回后不能发给下一单,否则日志与对账永远说不清。
- 不要在路径里放动词、也不要在查询串里放身份:`?userId=42` 迟早变成越权入口。
- 命名风格在一个契约里统一(全 `snake_case` 或全 `camelCase`),别一半一半。

## 四、什么算破坏性变更

**破坏性**(必须走新版本或加兼容层):删字段、改字段类型、收紧校验(原本能过的值现在被拒)、
改默认值、改错误码含义、把可选字段改成必填、改分页游标的语义。

**非破坏性**(可以直接发):加可选字段、加新端点、加新的枚举分支
(**前提**:消费方按"未知即忽略"实现 —— 这一条要写进契约,否则加枚举同样是破坏性的)。

弃用要三件套:**弃用头**(`Deprecation` / `Sunset`)、**文档标注**、**下线日期**,
并把这个日期写进「API 契约」小节。没有下线日期的"已弃用"等于没弃用。

## 五、幂等与并发

- **每一个非幂等方法的端点都要有幂等键**(`Idempotency-Key`)。语义是:
  同键 + 同请求体 → 复用首次结果;同键 + 不同请求体 → 409,不要"以最后一次为准"。
- **乐观锁**用于并发编辑:响应回版本号,更新时回传,不匹配回 409 而不是静默覆盖。
- **重放保护**:带时间戳的请求要有接受窗口;超出窗口的旧请求直接拒,别让它和当前状态打架。
- 分布式事务不要假装存在。跨服务的"要么全成要么全不成"要么用补偿(记账 + 可重放),
  要么在设计上避免 —— 这一点必须在契约小节里写清楚,它是后续所有故障的根源。

## 六、参考件(相对本技能根目录)

| 文件 | 内容 |
|------|------|
| `references/openapi-spec.yaml` | OpenAPI 3.1 契约骨架:分页、幂等键、problem+json 错误、共享响应 |
| `references/graphql-schema.graphql` | GraphQL SDL:Relay 连接、payload + userErrors、订阅 |
| `references/grpc-service.proto` | proto3:四种流式模式、字段掩码、错误明细 |
| `references/rate-limiting.yaml` | 限流:取键策略、突发与日均算法、档位、端点收紧、429 响应 |
| `references/api-security.yaml` | 安全:凭据校验、对象级授权、传输与响应头、输入、密钥、审计门禁 |

> 这五份都是**骨架**。取模板不要直接读文件:**用 `api_contract action=template kind=<openapi\|graphql\|proto\|ratelimit\|security>`**
> —— 它返回的就是上面这几份的全文,省掉一次路径猜测。
> **原样落盘会被 lint 判为 `vendor-template`**(与参考件大面积重合),那是有意设计的归属校验:
> 模板不是你的契约,改到与参考件不再重合才算数。

## 七、校验是怎么做的

1. **不依赖 bash**:校验是纯 JS(`api_contract action=lint`),递归扫描项目根下的候选目录
   (`api/`、`openapi/`、`docs/api/`、`docs/apis/`、`docs/`、`proto/`、`graphql/`、`schema/`、
   `spec/`、`specs/`、`contracts/` 与根目录 —— 权威来源是 `api_contract action=lint` 回执里打印的
   「候选目录」),
   并把结论写进插件状态,`relay action=status` 与流程状态文档都能读到。
2. **判定口径**:ERROR / WARN 两级 + `ERROR>0 → FAIL`、`WARN>5 → 通过但有告警`;
   verdict 的完整取值是 `fail` / `pass_with_warnings`(WARN>5,回执里显示「⚠️ 通过但有告警」)/
   `pass` / `pass_with_skips`(有候选被跳过、判定降级,只覆盖已扫到的部分)/ `no_specs`(一个契约都
   没扫到)—— 写进「API 契约」小节里的**必须是 `pass`**,其余四种都不算过门槛。
3. **lint 只覆盖结构规则**(解析、严格重复键、版本号与关键字自洽、命名与 4xx 声明),
   **不等于契约正确**。语义、示例值、以及"实现是否真的照做"要按 `action=checklist` 另行核对。
4. **边界**(仅作分工提示):数据模型归 ② 架构师在「数据模型」小节,前端消费归 ③′ 前端,
   部署另有其人 —— 本技能只负责接口契约。

## 八、常见返工点

按"返工发生在哪一层"分组,不是按严重度 —— 前两组是设计期就能避免的,后面两组只能在实现与验收期暴露。

**建模层**

- 用动作命名路径(`/getOrder`、`/order/create`),后期每加一个操作就多一个动词。
- 把状态机摊平成通用 PATCH:任何状态都能改成任何状态,审计无从下手。
- 列表端点没有默认上限,数据长起来那天直接把服务打挂。

**契约层**

- 错误体只有一句 `message`,调用方只能靠字符串匹配判断失败原因。
- 分页游标是明文偏移量(`offset=20000`),翻到深处性能塌方,且并发写入时会漏数据。
- 契约里写 `nullable` 却声明 OpenAPI 3.1(3.1 已删除该关键字,注解器会**静默忽略**,
  字段被当成不可为 null);3.1 的写法是 `type: [string, "null"]`。
- 示例值随手编。lint **完全不校验**示例与真实数据是否一致,所以必须自己可复算。

**实现层**

- 幂等键收了但没用:重复提交照样建两条记录。
- 限流只写在文档里没生效;或者只按 IP 取键,一个 NAT 出口把整栋楼的配额吃光。
- 越权返回 403 而不是 404,等于告诉对方"这个 id 是存在的"。

**验收层**

- 只跑通了 happy path,失败路径一条用例都没有 —— 而缺陷恰好都在没被覆盖的分支上。
- 断言写得无法失败(恒真),或锚在某个具体数值而不是口径上,合法变更就把它打红。
- 文档归文档、代码归代码:spec 改了实现没跟上,或实现改了没回写 spec。

> 逐条的质量清单以 **`api_contract action=checklist` 为准**(它由插件生成,随插件版本演进),
> 本文不抄第二份 —— 两处各写一份,迟早对不上。

## 九、工具(DSH 名称)

- `read` / `write` / `edit` —— `read` 读 spec;`write` / `edit` 手写或修改 spec。`api_contract action=template` 由插件按 sandboxPolicy **直写** `docs/api/`(已存在默认拒覆盖,`force=true` 先备份再覆盖);直写失败时才把模板全文交回会话,由会话 `write` 落盘。
- `api_contract` —— `guide` 选范式 / `template` 取模板 / `lint` 校验 / `checklist` 核对 / `status` 看现状。
- `pwsh` —— **优先只用插件 `api_contract action=lint`**(它就是权威结论);`pwsh` 只用于跑**第二个解析器**做独立复核(`checklist` 判据② 就是这一条),且按下面的护栏执行。可用的路子:
  · **JSON 契约不用装任何东西**:`python -c` 配 `json.load(..., object_pairs_hook=<重复键即抛错>)` 即可;
  · YAML/OpenAPI 契约:若 PyYAML 未安装(先 `python -c "import yaml"` 探测),**先征得用户同意并说明影响**(装包会改环境、`npx` 需联网拉包);同意后再 `python -m pip install pyyaml`,并 `safe_load` + 让重复
    映射键抛错,或 `npx @redocly/cli lint`。
  命中沙箱限制(管道 stdio 会 `EPERM`)就改成写临时文件再解析。**离线 / 装包被拒 / 用户不同意时:跳过额外校验**,按
  `checklist` 的说明把「未复核」如实登记** —— 不要拿插件自己的 lint 结论冒充复核(它和自己同源),也**不要假装装包成功**。
