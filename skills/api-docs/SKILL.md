---
name: api-docs
description: >
  扫代码生成接口文档(markdown),供联调与质检对照实际接口。
  自动扫描覆盖 Java/Spring Boot、Python/Django、Node/前端(路由表与 api 调用点);其它技术栈走人工清单。
  适用场景:有接口的项目要做契约核对、或需要一份接口全貌时。
---

# API Docs — 接口文档生成与维护(与 project-archive 搭配)

> **随包说明**:随 `dsh-dev-workflow` 发布(包内 `skills/api-docs/`),默认只在**已激活**项目出现;本技能不带随包附件(正文提到的 `references/` 等按文中原则自行实现)。
> **工具名**:本文用 DSH 工具名(见宿主工具表);见到 `Read`/`Bash`/`Terminal` 等写法按同名工具理解。环境约束(PowerShell 5.1/编码/沙箱)见系统提示 `ENV_NOTES`。

把项目的接口变成结构化 `接口文档.md`,供开发 / 联调 / 质检读取。**当前自动扫描覆盖**:Java/Spring Boot(Controller/Service)、Python/Django(`urls.py`/`views.py`/DRF serializer/viewset)、Node/前端(路由表与 `src/api` 调用点);Go/Rust/.NET 等其它技术栈走人工清单。**能自动扫描的绝不问用户**,接口语义从代码注释 + 方法签名 + 上下文推断,扫不到的才问。

## 触发词

- 「给 X 生成接口文档」「接口文档」「看下有哪些接口」「生成 API 文档」
- ① 项目经理建档时提示读取或生成(插件本身不检查该文件,DSH 也没有对应的自动检查点)

## 新项目 vs 老项目(⭐ 先判断项目阶段)

| 阶段 | 判定 | 动作 |
|---|---|---|
| **老项目**(已有 Controller) | `glob` 工具 `pattern="**/*Controller.java"` 有结果 | 走下方「扫描全量」流程 |
| **新项目**(Controller 为空) | 没有 Controller 或项目刚初始化 | 走下方「计划接口清单」流程 |

### 新项目 · 计划接口清单(开发契约)

**场景**:代码还没写(或刚开始),没有 Controller 可扫。此时不生成空文档,而是用**需求清单/架构师 API 契约**预生成「计划接口清单」:

```markdown
# 接口文档:<项目名>(计划版)

> 状态:计划接口清单(2026-08 生成,基于需求清单/架构契约)
> 开发完成后用 `--update` 重扫转正式版(`--update` **不是命令行开关**:含义见下方说明)

## 计划接口概览
| # | 方法 | 路径(规划) | 接口名 | 说明 | 状态 |
|---|------|------------|--------|------|------|
| 1 | POST | /api/v1/xxx | xxx | (来自需求) | 📋 待实现 |

## 计划接口详情

### 1. POST /api/v1/xxx
- **接口名**:xxx
- **功能说明**:(来自需求清单/架构契约)
- **入参**:(规划:字段/类型/说明)
- **出参**:(规划)
- **来源**:需求 R1 / 架构契约 §3.2

## 待确认
- (规划接口的歧义点,≤3 问)
```

> 说明:`--update` = 再次加载本技能并声明只做增量重扫;DSH 的 `skill` 工具**只接技能名,没有命令行开关**。

**输入来源(按优先级)**:① 架构师 API 契约(有则直接用)② 需求清单(项目经理产出)③ 用户口头描述(问 ≤3 个关键问题补全)。

**落盘**:项目根 `接口文档.md`,开头标注「计划版」。**用途**:作为开发契约——前端 mock 按它写、后端实现按它做、联调与质检按它核对。

**转正**:开发完成、Controller 实际存在后,`--update` 重扫:计划接口与实现一致的标记 ✅ 已实现;不一致的标注差异(以实际实现为准);新增的补上。计划版标注移除,转正式版。

### 老项目 · 扫描全量(现有流程)

## 流程:扫描 → 填模板 → 只问缺失 → 确认落盘

### Step 1 · 自动扫描(不提问)

**① Java/Spring Boot 项目** —— 扫描 `src/main/java` 下的接口代码:

1. **Controller 层**(`*Controller.java`):
   - 类注解:`@RestController` / `@Controller` / `@RequestMapping("/xxx")` → 基础路径
   - 方法注解:`@GetMapping` / `@PostMapping` / `@PutMapping` / `@DeleteMapping` / `@PatchMapping` / `@RequestMapping` → 完整路径 + HTTP 方法
   - 方法签名:参数(含 `@RequestBody` / `@RequestParam` / `@PathVariable` / `@RequestHeader`)、返回类型
   - 代码注释(类注释/Javadoc/行内注释)→ 接口用途

2. **Service 层**(`*Service*.java`,可选):
   - 接口方法签名 + 注释 → 补全业务语义(Controller 薄,业务在 Service)

3. **DTO/入参出参**(可选):
   - `@RequestBody` 引用的 DTO 类字段 → 入参结构

**提取方法**:用 `glob`(`pattern="**/*Controller.java"`)定位文件,用 `grep` 抓注解行,`read` 读关键文件(类头注释 + 方法注释)。

**② Python / Django 项目**(项目根有 `manage.py`,或 `pyproject.toml`/`requirements.txt` 里含 `django`/`djangorestframework`):

1. **路由**:`urls.py` 的 `urlpatterns`(含 `include()` 逐层展开、`path()`/`re_path()` 参数名);DRF `router.register()`(按 `DefaultRouter`/`SimpleRouter` 展开为 list/detail 两条)。
2. **视图**:`views.py`/`viewsets.py` 中的 `APIView`/`ViewSet`/`@api_view`/函数视图 → 视图类型、`serializer_class`、分页与权限类。
3. **入参/出参**:`serializers.py` 的字段(类型/是否必填/校验)→ 请求体与响应结构;`models.py` 仅用于字段类型参考。
4. **FastAPI/Flask**(`main.py`/`app.py` + `fastapi`/`flask` 依赖):`@app.get`/`@router.post`/`@bp.route` + Pydantic 模型。
5. **提取方法**:`glob`(`**/urls.py`、`**/views*.py`、`**/serializers*.py`)+ `grep`(`urlpatterns|@api_view|ViewSet|serializer_class|@app\.(get|post)`) + `read` 关键文件。

**③ Node / 前端项目**(`package.json` 存在且没有 Java/Python 服务入口):

1. **路由表**:`src/router/*.ts|js`、`routes.*`、`app.routes.*`(Angular)、`pages`/`app` 目录约定(Next/Nuxt)。
2. **接口调用点**:`src/api/*`、`services/*`、`request.*`/`http.*`,以及 `fetch(`/`axios.`/`$fetch`/`useFetch`/`rpc` 调用 → 方法 + 路径 + 参数。
3. **BFF/Node 服务**:Nest `@Controller`/`@Get`、Express/Koa `router.get(`/`app.post(`。
4. 以调用点为准;推断不出的字段/错误结构留给 Step 3 追问。

**④ 其它技术栈**(Go/Rust/.NET 等):**不做自动扫描**,直接到 Step 3 只问缺失项;把「未自动扫描的原因」写进文档 `## 待确认` 小节。

### Step 2 · 填模板生成草稿

```markdown
# 接口文档:<项目名>

## 接口概览
| # | 方法 | 路径 | 接口名 | 说明 | 状态 |
|---|------|------|--------|------|------|
| 1 | POST | /cicd_agent/xxx | xxx | xxx | ✅ 已实现 |

## 详细接口

### 1. POST /cicd_agent/xxx
- **接口名**:xxx
- **功能说明**:(来自代码注释/签名推断)
- **入参**:
  - header:xxx
  - query/param:xxx
  - body(DTO):字段名/类型/说明
- **出参**:xxx
- **异常**:xxx(如有 @ExceptionHandler/业务异常)
- **权限**:xxx(如有鉴权注解/JWT 校验)
- **源码位置**:src/main/java/com/.../XxxController.java:行号

## 未实现/待确认
- (扫描到 TODO/未映射的路径,或语义不明的接口)
```

### Step 3 · 只问缺失项(≤3 个问题)

**只问代码里推不出来的**:
1. 有没有接口是**内部调用**不用写文档的?(过滤清单)
2. 接口的**业务语义**明显有歧义的(注释缺失且签名看不出用途)——挑关键的 1-2 个问,别每个都问
3. 文档要给谁看?(开发联调用 / 测试用 / 交付客户用 → 影响详略)

**规则**:注释和签名能推断的**不重复问**;语义不明的接口先写「推断:xxx」标注,用户没意见就保留。

### Step 4 · 确认落盘

- 保存位置:项目根目录 `接口文档.md`(优先),与项目档案 `AGENTS.md` 并列;或 `docs/接口文档.md`
- ⚠️ **不要**把文件名写成 `AGENTS.md` —— 那是项目档案,DSH 会自动注入它;两份内容混写会让"技术栈 / 目录 / 命令"这些事实基线被接口细节淹掉
- 展示概览表 + 关键接口示例,用户确认后落盘
- **自动记忆/增量更新**:项目接口变化时(新增 Controller/方法/路径),用 `--update` 模式重新扫描,只补新增/变更的接口,保留已确认的语义描述

## 自动记忆机制(与 project-archive 同一套)

接口文档也是**活文档**——执行中学到的信息自动沉淀:

### 触发时机 1:用户纠正(最高优先级)
- 用户说「这个接口其实是查列表不是详情」「路径改成了 /v2/xxx」→ **立即** patch 对应接口条目

### 触发时机 2:开发/测试中发现新接口
- 角色执行中发现新增的 Controller/方法/路径 → 记入「待补接口」清单,角色结束时统一追加

### 触发时机 3:接口变更
- dsh-dev-workflow 角色完成后,重新扫描对比,差异自动更新(新增的补上,删除的标「已下线」不直接删)

### 防失控规则
1. **只更新事实类**(路径/方法/入参/出参/状态);**业务语义确认类改动问用户**
2. 更新前备份(`接口文档.md.bak`)+ 展示 diff
3. **批量更新**:攒到角色结束统一写,不逐条打扰
4. 已确认的语义描述(用户改过的)在重扫时**保留**,不覆盖用户的人工修正——重扫只动结构变化

### 自动记忆执行检查
- [ ] 只改了接口事实?没覆盖用户人工修正的语义?
- [ ] 没写密码/密钥/内网敏感地址?
- [ ] 备份 + diff 了?
- [ ] 批量写入而非逐条打扰?

## 与 dsh-dev-workflow / project-archive 衔接

- **开工顺序**:`project-archive` 先建档(产出**项目根 `AGENTS.md`**,DSH 会自动把它注入后续每个会话的启动上下文)→ 本技能再产出 `接口文档.md`。两个都在,任何角色开工就有「项目背景 + 接口全貌」
- **档案联动**:接口文档生成后,在 `AGENTS.md` 的「目录结构」里补一行(如 `接口文档.md —— 接口全貌,由 api-docs 维护`);接口文档里发现的框架 / 依赖新事实,回写 `AGENTS.md`
- **谁加载它**:**所有角色**。本技能与 `project-archive` 一样,已从角色归属表移出,成为**全员引导技能**(不按档案的角色集收窄,只看激活门)—— 因为这两份产物是所有角色开工的第一读物,而**改代码最多的是 ③/③'**,它们必须有能力自己刷新文档。⚠️ 写盘能力仍是前提:**只读角色**(④ 质检,以及 `review` 档案下的两个角色)不做写入,把差异清单交回调度者代落盘。

**与 `docs/api/` 契约的分工** —— 两份东西,别混成一份:

| 产物 | 是什么 | 谁把关 |
|---|---|---|
| `docs/api/*.yaml`(OpenAPI / GraphQL / proto) | **契约基准**:接口事实来源,机器可校验 | `api_contract action=lint`(ERROR 0 且 verdict=`pass` 才算过),由 `api-architect` 技能 + ② 架构师产出 |
| `接口文档.md`(本技能产出) | **人读的接口全貌**:扫代码反推,带源码位置,便于联调、交接与质检对照 | 没有 lint;靠 `--update` 重扫 + 人工确认 |

两者不一致时**以 `docs/api/` 的 spec 为准**,并把差异登记出来(写进 `AGENTS.md` 的「已知约束」或流程状态文档的待办)—— 不要让它们各说各话。

## Pitfalls

- **自动扫描范围**:仅 Java/Spring Boot、Python/Django、Node/前端;其它技术栈(Go/Rust/.NET 等)直接走人工清单,问用户是否需要手写接口清单,并在文档里写明「未自动扫描」的原因
- **路径拼接**:类级 `@RequestMapping` + 方法级映射要正确拼接,别漏类级前缀
- **GET 查询参数**:`@RequestParam` 的 query 参数要列全,别只记 body
- **RESTful 风格项目**:方法名可能不直观,以注解路径为准,不要用方法名猜路径
- **大项目**:Controller 超过 20 个时,先问用户「全部生成还是只生成核心模块」,别一口气扫完烧 token
- **不写敏感信息**:接口文档不记录密码、token、内网完整地址(脱敏为主机名)
