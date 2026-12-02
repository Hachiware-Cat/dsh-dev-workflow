# Spike：按单角色收窄技能目录

- 状态:**已决策(2026-12-02)** —— 按需加载，不做机制改动
- 对应路线:§0.3「不做」项;分析 A-08 / U-12 相关;WP-18 的已知限制
- 结论:**保持现有 union 目录 + "按需加载"提示**;不扩宿主 `SkillProvider` 契约、不做 worktree/cwd 隔离。理由:收益约 200–400 token/子会话,而 worktree 路线的合并/路径/sandbox 成本远大于收益(详见文末决策)。

## 决策(2026-12-02)

| 编号 | 决策 | 结果 |
|---|---|---|
| D-19 | 技能收窄 | **按需加载**:不扩宿主契约、不按 cwd/worktree 区分;保持 union,靠人格/文档/status 提示"只加载本角色相关的 1–2 个" |
| D-19a | 宿主契约提案 | 不提(本项关闭) |
| D-19b | `read` 收窄 | 不做 |
| D-19c | 未知角色/主会话 | 现状 union(不做特殊处理) |
| D-19d | 临时借用 | 不需要(目录本就是全量) |

**落地方式(已存在,无需新代码)**:角色人格里已有"联动技能(按需加载):…"清单(`lib/constants.js` 的 `PERSONAS`);`workflow_state action=status` / `relay action=status` 的「角色技能」提示已写"11 份栈专属技能无法按项目栈过滤,按需加载即可";本 spike 只作为决策记录与未来 revisit 依据。

## 1. 现状(为什么插件自己做不到)

- 宿主 `SkillProvider.list` / `read` 只拿到 **`cwd`**,拿不到"当前提问的是哪个 agent/角色"。
- 所有角色都由 `subagents.startActivation` 派成同一棵树的子会话,`cwd` 都是项目根 → 插件无法区分 @be / @qa / @pm。
- 插件只能按**当前档案的角色集做并集**返回。实测目录(0.2.1,`skills/*/SKILL.md` description 字节):

| 档案 | 会出现的技能数 | 目录 description 字节 |
|---|---:|---:|
| `standard` | 24 | 5,394 B(measure-tokens 口径;按 frontmatter 原始 description 计 5,418 B) |
| `lean3` | 21 | — |
| `review` | 12 | — |

- 角色→技能映射其实已经存在:`lib/constants.js` 的 `ROLE_SKILLS`(`{name, roles:[…]}`)+ `BOOTSTRAP_SKILLS`(2 份)+ `api-architect`。**缺的只是"调用者是哪个角色"这个运行时输入。**

## 2. 如果按角色收窄,理论收益(按现有映射测算)

只算"引导 2 份 + 本角色技能(+ arch 的 api-architect)",不含"临时借用":

| 角色 | 技能数 | 目录字节 | 相对 union(5,418 B) |
|---|---:|---:|---:|
| `pm` | 4 | 1,348 B | **−75%** |
| `arch` | 7 | 2,368 B | **−56%** |
| `be` | 16 | 3,355 B | **−38%** |
| `fe` | 5 | 1,414 B | **−74%** |
| `qa` | 7 | 1,930 B | **−64%** |

- 每个子会话固定脚手架(0.2.1 实测 3,045 token)里,技能目录约占 **~500 token**;收窄后多数角色可省 **200–400 token/子会话**,并减少"加载了无关技能"的误导。
- `be` 省得最少(16 份,Spring/Django 两栈并存);要再省需要"按项目技术栈"第二维过滤,而宿主只给 cwd,同样做不到。

## 3. 方案对比

### 方案 A(推荐):扩展宿主 `SkillProvider` 契约

**提议形状**(向上游提 issue/PR,不是本插件能单方面实现):

```ts
// 现在(0.2.2-rc.5 形态,近似)
list(cwd: string): SkillEntry[]
read(cwd: string, name: string): SkillContent | undefined

// 提议:context 作为**可选第二参**(或首参改为对象,保留字符串兼容)
interface SkillContext {
  cwd: string
  agentId?: string
  agentName?: string
  sessionId?: string
  role?: string            // 由宿主从 agent 身份/预设带出
  profileId?: string
  scope?: 'agent' | 'cwd'  // 能力自证:host 知道该不该按 agent 过滤
}
list(cwd: string, context?: SkillContext): SkillEntry[]
read(cwd: string, name: string, context?: SkillContext): SkillContent | undefined
```

**关键点**:
1. **必须同时覆盖 `list` 与 `read`**(以及 `skill` 工具加载路径)。只改 `list` 是"目录隐藏",若 `read` 仍能按名加载,收窄只是减 token,不是权限边界;若 `read` 也拒绝,必须给"临时借用/显式授予"的逃生阀。
2. **能力自证**:宿主提供 `context.scope === 'agent'`(或 `skills.supportsAgentScope === true`)。插件不靠版本号嗅探,嗅探不到就回落 union。
3. **旧宿主回落**:拿不到 context/role → 返回当前 union(行为与 0.2.1 完全一致),不因升级失败把技能藏没。
4. **角色来源**:优先 `context.role`;拿不到 role 但拿到 `agentId` 时,插件用 `roles.roleSlotOfAgent()` 反查;反查不到按"主会话/未知"返回 union(保守,不藏)。
5. **主会话**:主会话不属于任何角色 → 返回 union(协调者需要看全量;也可按档案协调者角色收窄,建议 union 更安全)。
6. **临时借用**:`skill` 工具显式 `name=` 加载白名单外的技能时,建议宿主放行(目录隐藏 ≠ 禁用),或提供 `scope=all` 的会话级开关。

**收益/代价**:
- 收益:真省 token、减少误用;映射数据已存在(`ROLE_SKILLS.roles`),插件侧改动小。
- 代价:需要上游发版;插件要维护"新/旧契约"两条路径与测试矩阵;**发布节奏受宿主约束**;`read` 是否也收窄涉及行为破坏性,要单独拍板。
- 工作量(插件侧):契约探测 + 按 role 过滤 + 回落 + 测试,约 1–2 天;宿主侧另计。

### 方案 B:按 cwd/worktree 区分

- 每角色一个 worktree/项目根,插件按 cwd 返回该角色技能。
- 代价:等于把 worktree 隔离当前置(路线 §0.3 的 git 相关项,当前决策只做 spike);共享项目根的文件协作、`docs/workflow` 路径、任务板项目标签、合并策略都会变复杂;性能/磁盘/清理成本高。
- 结论:**不推荐**;除非未来 worktree 隔离本身立项,技能收窄顺带做,不作为独立目标。

### 方案 C:保持 union + 提示(现状)

- 在人格/README/status 里说"按需加载,与本项目无关的忽略";不省 token、不真隐藏。
- 成本最低、零风险;0.2.x 继续这样,**作为方案 A 的回落路径**。

## 4. 失败模式与测试

| 风险 | 表现 | 处置 |
|---|---|---|
| 宿主不支持 context | 技能目录变空/变少 | 回落 union;`doctor`/status 显示 `skillScope:'union'` |
| role 反查失败 | 子会话只看到引导技能 | 回落 union,并在 `status` 提示 "role 未知" |
| 自定义档案新增角色 | 没有该角色的技能映射 | 只返回引导 + api(或 union 回落);文档要求 `ROLE_SKILLS` 补 roles |
| 跨角色借用 | @qa 要用 `ui-ux-pro-max` 之外的设计技能 | 显式 `skill name=` 放行或会话级开关;回执提示"未在目录中,按名加载" |
| 隐藏了仍被 SKILL 正文引用 | 技能里写"加载 XXX 技能"但目录没有 | 文档/技能 lint:引用的技能必须在同角色集合内或标注"临时借用" |
| 缓存 | 切档/激活后目录不刷新 | 沿用现有 `skills.invalidate()`;context 变化时按 agent+role 做 key |

测试建议(插件侧):context 有/无、role 有/无、自定义档案、主会话、切档后失效、`read` 放行/拒绝两种策略、旧宿主回落。

## 5. 决策后的边界(不再实施)

以下为**未采纳**的方案,保留作将来 revisit 记录:

- 方案 A(宿主契约扩展):关闭,除非宿主主动提供 agent 上下文且成本可控。
- 方案 B(cwd/worktree):关闭;worktree 只为写隔离立项时才顺带评估技能收窄。
- 方案 C(union + 按需加载):**采纳**;后续若状态提示不够,只改文案/人格,不改机制。

触发 revisit 的条件:① worktree 写隔离落地(顺带成本近零);② 宿主新增 agent/session 上下文;③ 实测证明误加载造成显著 token/错误率。三者任一出现再重开本 spike。

## 6. 旧版建议(保留)

原建议路线曾为"方案 A + 旧宿主 union 回落",已按 D-19 否决,仅保留分析过程。
