# preset 注释与快照说明(P-03)

> 本文件收纳从包根 `cordis.patch.yml` 外移的**纯注释**。`cordis.patch.yml` 现在只保留一行文件头说明与有效 YAML;YAML 的行列表、缩进、取值**一字未改**,由 `node scripts/check-host-contract.mjs --require` 逐行对照宿主 standard 预设。
>
> 为什么外移:组合层注释会随 `install.mjs` 一起被逐字物化进 profile 的 `cordis.patch.yml`,两处都长注释会制造双份漂移源;而且 bundle 声明只需要行列表,注释对加载器没有意义。

## 一、为什么这些行是快照

`config.plugins` 的**绝大多数行**是宿主「标准模式」预设(`@deepseek-ai/dsh-web-app/presets/standard.patch.yml`)的一份**快照**,不是引用;唯一允许不同的是 **`persona` 段落**与**最后一行 `dsh-dev-workflow`**。

- **快照会随 DSH 升级漂移**:宿主改 standard 预设,本文件不会自动跟;某一行引用的包/子路径被删,或配置键被 schema 判非法,导入就会 failed。
- **一行失败 = 整条预设 broken**:`@deepseek-ai/dsh-agent-preset` 挂载预设时对失败行零容忍;设置/新建会话里那张卡片会打「加载失败」,选中它起不了会话。历史上 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 子路径被删就曾导致整条 broken。
- **升级后的固定动作**:① 跑 `node scripts/check-host-contract.mjs`(或 `--app=<app.asar>`);② 按 FAIL 行改**包根** `cordis.patch.yml`;③ 物化路线重跑 `install.mjs`,bundle 路线把 bundle 关→开或重启;④ 真实冒烟 `relay action=providers` + `relay_spawn role=pm`。
- ⚠️ 不要往 profile 的 `cordis.patch.yml` 插**顶层** `- id: dsh-dev-workflow` 行(那会把工具挂到每个会话);正确形状是缩进在预设的 `config.plugins` 里。

本次同步基准是 **DSH 0.2.2-rc.5**。相对上一份 0.2.1 快照,rc.5 的变化点(有效 YAML 已全部落地):

| 变化点 | 0.2.2-rc.5 的写法 | 旧快照为什么会坏 |
|---|---|---|
| `tool-subagent-list-agents` | **删除**:`list_agents` / `wait_agent` 由 `tool-subagent-control` 主入口无条件注册 | 子路径 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 被删 → 导入失败 → 整条 preset broken |
| `tool-subagent` | `modelSelection: true` + `modelDiscovery: true` | 旧键 `modelSelectionSettings` 被 schemastery 当未知键静默吞掉 → 子 Agent 的 `provider`/`model`/`reasoningEffort` 与 `list_subagent_models` 静默消失 |
| `tool-office` | 新增一行 | 少这行不报错,只是预设缺 office 工具 |
| `skill-filesystem` | `customSkillDirs` 指向 `dsh-agent-preset/skills` | 少它则宿主随包技能(如 `dsh-doc`)不在本预设技能目录里 |
| `tool-fs` | `applyPatch: false` | 缺省会多暴露 `apply_patch` |
| `tool-subagent-control` | `interrupt: false` | 缺省会多出 `interrupt_agent` |
| `tool-plugin-manager` | `disabled: !!js "!ctx.get('profileContext')"` | 写死 `disabled: true` 与标准模式的开关不一致 |
| 提示词变量 | **不再注册 `{{cwd}}`**;当前目录由 `working-directory:current` + 全局 `working_directory` 工具负责 | persona 后缀引用 `{{cwd}}` 会在装配时抛 `unknown prompt variable` |

## 二、原文件头注释(外移存档)

> 下列内容原在 `cordis.patch.yml` 顶部(2026-12-02 外移)。其中工具/技能数字已按 0.1.0 口径校准;**YAML 本身未改**。

```text
dsh-dev-workflow 的 bundle 层:**声明本插件自带的那一个 agent preset**。

⚠️ 本文件曾是一个**空数组**。那是「目录式 preset」时代的写法:preset 本体是
   `<profile>/agent-presets/dsh-dev-workflow/{preset.yml,agent.cordis.yml}`,由 install.mjs
   铺进去,再按 id 覆盖名册行 `agent-presets` 的 `config.roots` 把 profile 私有根挂上。
   那时这里插任何行都等于把工具挂给**每个**会话,所以刻意留空。

   DSH 0.1.7-alpha.1 起,preset 改为**声明式**:
     · 名册行是 `agent-preset-registry`,config 只收 `default` / `selectedDefault` /
       `modeSelectionEnabled` —— **没有 `roots`**;registry 既不扫目录、也不接受 preset 路径;
     · 一个 preset = 一行 `@deepseek-ai/dsh-agent-preset`,`config.plugins` 就是它的行列表。
   旧目录与旧 roots 段因此**全部作废**,没有兼容层,也没有自动迁移 —— 必须搬到这里。

于是「本插件唯一的组合行」从 preset 目录搬到了这里:
  `config.plugins` 的最后一行把自己(main = lib/feature.js)挂进该 preset 的 standing scope,
  注册进**那个预设的层** —— 只有选中 dsh-dev-workflow 的会话才装得上本插件
  (4 个工具面 + 5 个 deprecated 旧名)与 24 份随包技能,别的预设的会话一个字节都不装,
  从没开过该预设的宿主进程根本不会 import lib/feature.js。宿主平面**没有**常驻行,
  设置里也**没有**总开关。

行列表的**绝大多数行** = 随包 standard 预设的快照(它随 DSH 版本变,同步纪律见
`plugins:` 段首的注释);只有 persona 段落与最后一行的 dsh-dev-workflow 是本预设
自己的写法。下面保留旧 agent.cordis.yml 的文件头 —— 那个 realm 规则仍然成立。

This file is an AGENT-PLANE composition. The roster mounts it ONCE under a
standing scope; every session naming it joins by scope parentage, so the
tools and prompt sections registered here cover each joined agent while a
session's own state stays keyed per Session/Agent inside the plugins. The
host composition (`base.cordis.yml` + `web.cordis.yml`) keeps everything a
preset must not own: the registries themselves, the sandbox and approval
stack, persistence, and the model route.

A service row here MUST sit inside a group carrying an `isolate` realm.
Without one it publishes into the root realm, where it is process-global —
another preset publishing the same name collides, and a host reader would
resolve one preset's instance for every session; `dsh-agent-presets` rejects
that at mount. `true` means an entry-local realm: this standing mount's own
private instance, apart from every other preset's. (A shared label does NOT
pool instances — `provide()` throws on the second registration under the
same realm symbol; labels join REALMS, and are not what this file needs.)
```

## 三、`plugins:` 段首:快照同步纪律

```text
⚠️ 下面的行列表 = **当前宿主「标准模式」预设的一份快照** + 最后一行 dsh-dev-workflow
   (persona 段落是本预设自己的写法)。DSH 升级会改标准预设的行:曾因宿主升到
   0.2.1-rc.2 而本文件仍停在旧快照,persona 后缀里的 `{{cwd}}` 在旧运行时有、
   新运行时没有,于是进入工作流模式直接抛
   `unknown prompt variable "{{cwd}}" in section "deployment:persona-suffix"`。
   所以升级 DSH 后要重新对一遍 `@deepseek-ai/dsh-web-app/presets/standard.patch.yml`:
   只允许 persona 段落与最后一行 dsh-dev-workflow 和标准预设不同。

本次同步基准: @deepseek-ai/dsh-web-app@0.2.2-rc.5(本机 DSH 桌面版内置的
  presets/standard.patch.yml;行 id/disabled/config 已逐行核对,比较工具就是本仓库的
  `node scripts/check-host-contract.mjs --app=<app.asar>`)。相对上一份 rc.3 快照,
  rc.5 改了这些点(下面都已落地):
  · `@deepseek-ai/dsh-tool-subagent-control/list-agents` 子路径被删除 ——
    `list_agents` / `wait_agent` 并回主入口无条件注册。旧快照里那一行是本预设
    **判 broken 的直接原因**:preset 只要一行 failed 就整条挂不上,UI 显示
    「加载失败」(mountPreset 对 audit.failed 零容忍),所以已删;
  · `tool-subagent` 的 `modelSelectionSettings` 拆成 `modelSelection` +
    `modelDiscovery`(旧键会被 schemastery 当未知键静默吞掉,能力静默消失);
  · 新增 `tool-office` 行;
  · `skill-filesystem` 新增 `customSkillDirs`(指向 dsh-agent-preset/skills 的
    宿主随包技能目录);
  · `tool-fs` 加 `applyPatch: false`(edit 是唯一写入口);
  · `tool-subagent-control` 加 `interrupt: false`(不注册 interrupt_agent);
  · `tool-plugin-manager` 的 disabled 由写死 true 改为
    `!!js "!ctx.get('profileContext')"`(与标准模式同一个开关)。
  · 运行时不再注册 `cwd` 提示词变量(当前目录由 `working-directory:current`
    runtime context + 全局 `working_directory` 工具负责),本预设的后缀不许引用它。
  更老的宿主(≤0.2.1)没有 tool-office 行、且仍带 list-agents 行;本预设现在按
  0.2.2-rc.5 声明,在更老宿主上会因包解析不到而判 broken。
  升级 DSH 的固定动作:重新对一遍 `@deepseek-ai/dsh-web-app/presets/standard.patch.yml`
  (或直接跑 scripts/check-host-contract.mjs),只允许 persona 段落与最后一行
  dsh-dev-workflow 和标准预设不同。
```

## 四、其余分段注释(按原位置)

### identity

```text
The preset's own persona, shadowing the deployment default for this agent.
`{{model}}` resolves from the agent's own route. Do NOT add `{{cwd}}`: the
current runtime does not register that variable, and assembly/render is strict.

Current time in the runtime context (standard-preset row).
```

### shell

```text
`shell-env` stays in the HOST composition: `apps/cli/src/web.ts` injects it to
publish `DSH_WEB_URL`/`DSH_WEB_MODE`, and a host row that injects a service is
the criterion for host-plane ownership — injection resolves before any session
exists, so there is no agent to key by. Behind a preset realm those variables
never reached the model's shell at all. Both shell tools consume the host
registry from here; their executors (`bash-sandbox`/`pwsh-sandbox`) are
host-plane too.
```

### filesystem

```text
Both register into the host `tools` registry and provide nothing, so
they need no realm. The `fs` service and its policy stay in the host.

与标准预设一致:本预设不挂 apply_patch,`edit` 是唯一的补丁式写入口。
```

### background jobs

```text
Only the model-facing controls. The task REGISTRY stays on the host plane:
its producers sit outside any realm this file could put it in — `tool-bash`
above resolves it with `ctx.get`, and an entry-local realm here is invisible
to every sibling row, so `run_in_background` would answer "background jobs
unavailable" while these controls sat in the catalog. The registry is keyed by
owning agent anyway, so one host instance serves every session. What a preset
chooses is whether its agent can collect and stop background work at all.

Reminder tools owned by the preset layer (standard-preset row). The
tool itself refuses delegated children, so role subagents cannot
schedule work even though the row is mounted here.
```

### skills

```text
The skill REGISTRY lives in the host composition and is layered per scope:
these rows register into THIS preset's layer of it, so they need no realm.
`skill-filesystem` contributes local-root discovery for agents on this preset, and
`tool-skill` gives them the catalog and loader; the merged catalog also
carries whatever the deployment registered globally (repository plugins).

与标准预设一致:把宿主随包技能(`@deepseek-ai/dsh-agent-preset/skills`,
如 dsh-doc)所在目录也注册进来。表达式逐字节照抄宿主 standard.patch.yml,
其中 `baseUrl` 由 loader 注入,不要改写。
```

### goals / plan mode

```text
The goal service and session driver stay on the host plane, where the Gateway
can resolve them. The human command and model-facing tool register into this
preset's scoped layers.

Plan state is per-agent by nature, so an entry-local realm is not a
workaround here — it is the correct lifetime.
```

### compaction

```text
`compaction-basic` reads `toolResultPrune` through `ctx.get`, so the pruner must
share this realm rather than sit outside it.

`tokenMeter` is deliberately NOT in this realm: the meter stays on the HOST
plane, and the rows here resolve that one instance. It takes no configuration,
keys every fold by Session, and owns the context-meter projection units the
browser reads for every session — behind a realm those units would come and go
with whichever presets happen to be mounted. What a preset chooses is whether
its agent compacts at all, which is `compaction-basic` below.
```

### delegation and workflows

```text
The `subagents` registry and its spawn/fork backends live in the HOST
composition: the registry is a process singleton whose cross-session queries
the api-proxy serves to the browser, and a provider name may only be
registered once. This preset contributes the delegation TOOLS, which resolve
that host registry.

`workflows` is different — nothing outside an agent reads it — so every row
that reaches it shares one entry-local realm here, and a consumer left
outside would resolve a host registry this preset does not populate.

与标准预设一致:`interrupt: false` 不注册 interrupt_agent(中断仍走
subagent 面板与服务 API)。

`list_agents` / `wait_agent` 自 0.2.2-rc.5 起由上面这一行(主入口)无条件
注册,`@deepseek-ai/dsh-tool-subagent-control/list-agents` 子路径已被删除。
旧快照里的那一行会让本行 import 失败,而 preset 只要有一行 failed 就整条
判 broken(UI 显示「加载失败」)—— 所以这里只留主入口。

0.2.2 起 `modelSelectionSettings` 拆成 modelSelection + modelDiscovery;
旧键会被 schemastery 当未知键静默吞掉,于是子 Agent 的
provider/model/reasoning_effort 参数与 list_subagent_models 一并消失。

Fork omits model selection so provider/model stay equal to the parent and
the inherited history remains eligible for KV Cache reuse; parent and child
inherit the same messaging tool, while the parent id and return guidance
follow the inherited history.

⚠️ 这一行的 **id 与包名都必须与宿主平面声明的那个一致**。

机制:`dsh-web-app` 的 patch 在宿主平面把 `workflow-ptc` 置 `disabled: true`
(preset-plane 门只读**声明的 row id**,不看 disabled),预设平面再按**同名 id**
把它打开 —— 于是这个后端只对本预设的会话生效。id 写错的名字不在宿主声明里,
既不接管宿主那一行,也会因为包名解析不到而让**整条预设**被判 `broken`。

本行原为 `workflow-worker-thread` / `@deepseek-ai/dsh-workflow-worker-thread`,
那是**另一个 harness 版本**的命名;本部署对应的是 `workflow-ptc`。

`ralph` is NOT a preset row anymore (0.2.1-rc.2 standard preset removed it):
the host-plane `dsh-experimental-ralph-bundle` mounts it globally when the
deployment enables that bundle. Keeping a second copy here would let one
preset shadow the deployment's own ralph switch.
```

### remaining model-facing rows

```text
The `web` service and its search provider stay in the host composition; only
the model-facing tool is per-session.

0.2.2-rc.5 标准预设新增:Office 工具(Univer 文档/表格/幻灯片)。

与标准预设一致:插件管理工具只在本部署带 `profileContext` 时开启(行本身保留,
保存过的预设编辑仍可按 id 覆盖)。旧快照写死 `disabled: true`,与标准模式有差。
```

### 最后一行:本插件唯一的组合行

```text
The 4 tool faces (`relay`, `relay_spawn`, `workflow_state`, `api_contract`),
their 5 deprecated aliases, and the 24 bundled skills enter the process through
THIS row and no other. It sits in the preset rather than the host composition
on purpose: the standing mount this file composes is the registration scope,
so `ctx.tools.register()` and the bundled `ctx.skills` provider land in THIS
preset's layer. A session on any other preset never sees those schemas, and a
host that never opens a dsh-dev-workflow session never imports the module at
all — there is no settings switch and no resident host row left to mount it
globally.

The row publishes no service (feature.js calls no `provide()`), so it needs no
`isolate` realm; it only CONSUMES host-plane services (`tools`, `skills`,
`agents`, `subagents`), which a realm would wall off.

The package itself must be resolvable from the profile: either installed as a
bundle (`plugin_manager install_bundle` / `dsh plugin add`), or copied into
`<profile>/node_modules/dsh-dev-workflow/` by `install.mjs` on the fallback
route. That is what keeps "the preset exists only where the plugin is
installed" true: no package, no row, no module.
```

## 五、维护约定

1. **新注释写这里,不要回填 `cordis.patch.yml`**;组合层只保留一行文件头说明。`install.mjs` 逐字物化包根正文,回填会造成包内/profile 两份注释漂移。
2. `cordis.patch.yml` 第一行必须保留 `# dsh-dev-workflow 的 bundle 层` 前缀:`test/install.test.mjs` 用它断言"包根正文顶层注释只出现一次"。
3. 改行列表后固定跑:`node scripts/check-host-contract.mjs --require`、`node --test test/checker-args.test.mjs test/install.test.mjs`(或 `npm test`)。
4. 已知残留:`persona.suffix` 内仍写着"本插件七个工具"——那是**有效 YAML 行**,本次 P-03 只外移注释、未改内容;下次修改 persona 时同步改成"4 个工具面 + 5 个 deprecated 旧名"。
