---
name: spike
description: >
  一次性原型验证:用一个丢弃实验回答「这方案行不行」,验证完就丢,不污染正式代码。
whenToUse: >
  需求不确定性高、技术选型没底、动手前想先探路时。
---

# Spike

> **随包说明**:本技能随 `dsh-dev-workflow` 一起发布(包内 `skills/spike/`),
> 只在**已激活**的 dsh-dev-workflow 项目里出现在 DSH 技能目录中。用 `skill` 工具加载它时给出的
> "Base directory for this skill" 就是它的根目录 —— 本技能**不带随包附件**(没有 `references/`、
> `scripts/`、`templates/`、`assets/`)。正文若提到这些路径,按文中的原则自行实现,不要到别处去找。
>
> **工具名**:本文一律用 **DSH 的工具名** —— `read` / `write` / `edit` / `glob` / `grep` / `pwsh` /
> `todo_write` / `subagent` / `web_fetch` / `skill`。若在别处见过 `Read`、`Bash`、`Terminal`、
> `search_files`、`Task` 这类写法,按上面这些名字理解即可 —— 照抄它们调用会失败。
> ⚠️ **`pwsh` 只是工具名:DSH 的 `pwsh` 底层是 Windows PowerShell 5.1(没有 PowerShell 7)** —— `&&` / `||` /
> `??` / 三元运算符不可用,`grep` / `tail` / `which` / `head` / `sed` / `awk` 这些 POSIX 程序也
> 不存在:改用 `Select-String` / `Select-Object -Last` / `Get-Command`。沙箱另禁管道 stdio(`EPERM`)。

Use this skill when the user wants to **feel out an idea** before committing to a real build — validating feasibility, comparing approaches, or surfacing unknowns that no amount of research will answer. Spikes are disposable by design. Throw them away once they've paid their debt.

Load this when the user says things like "let me try this", "I want to see if X works", "spike this out", "before I commit to Y", "quick prototype of Z", "is this even possible?", or "compare A vs B".

## When NOT to use this

- The answer is knowable from docs or reading code — just do research, don't build
- The work is production path — use DSH 的 plan mode instead(用 `exit_plan_mode` 提交计划待确认)
- The idea is already validated — jump straight to implementation

## Core method

Regardless of scale, every spike follows this loop:

```
decompose  →  research  →  build  →  verdict
   ↑__________________________________________↓
                  iterate on findings
```

### 1. Decompose

Break the user's idea into **2-5 independent feasibility questions**. Each question is one spike. Present them as a table with Given/When/Then framing:

| # | Spike | Validates (Given/When/Then) | Risk |
|---|-------|----------------------------|------|
| 001 | websocket-streaming | Given a WS connection, when LLM streams tokens, then client receives chunks < 100ms | High |
| 002a | pdf-parse-pdfjs | Given a multi-page PDF, when parsed with pdfjs, then structured text is extractable | Medium |
| 002b | pdf-parse-camelot | Given a multi-page PDF, when parsed with camelot, then structured text is extractable | Medium |

**Spike types:**
- **standard** — one approach answering one question
- **comparison** — same question, different approaches (shared number, letter suffix `a`/`b`/`c`)

**Good spike questions:** specific feasibility with observable output.
**Bad spike questions:** too broad, no observable output, or just "read the docs about X".

**Order by risk.** The spike most likely to kill the idea runs first. No point prototyping the easy parts if the hard part doesn't work.

**Skip decomposition** only if the user already knows exactly what they want to spike and says so. Then take their idea as a single spike.

### 2. Align (for multi-spike ideas)

Present the spike table. Ask: "Build all in this order, or adjust?" Let the user drop, reorder, or re-frame before you write any code.

### 3. Research (per spike, before building)

Spikes are not research-free — you research enough to pick the right approach, then you build. Per spike:

1. **Brief it.** 2-3 sentences: what this spike is, why it matters, key risk.
2. **Surface competing approaches** if there's real choice:

   | Approach | Tool/Library | Pros | Cons | Status |
   |----------|-------------|------|------|--------|
   | ... | ... | ... | ... | maintained / abandoned / beta |

3. **Pick one.** State why. If 2+ are credible, build quick variants within the spike.
4. **Skip research** for pure logic with no external dependencies.

研究阶段用这些 DSH 工具:

- `web_search` —— 传 **`queries`**(字符串数组,1–4 条)找候选,如 `queries: ["python websocket streaming libraries 2025"]`
- `web_fetch` —— 传**单个** `url`(注意:**没有** `urls` 参数)读实际文档,返回 markdown,如 `url: "https://websockets.readthedocs.io/..."`
- 查项目 venv 里装了什么版本 —— 用 `pwsh` 跑(没有 `grep`,要筛就用 `Select-String`):

  ```powershell
  python -m pip show websockets
  # 只要版本行:
  python -m pip show websockets | Select-String -Pattern '^Version:'
  ```

  (裸 `pip` 在不少机器上不在 PATH,会报「不是内部或外部命令」;一律写成 `python -m pip`。)

For libraries without docs pages, clone and read their `README.md` / `examples/` via `read`. Context7 MCP 也可以 —— 但**仅当部署里确实挂了这套 MCP**时才有 `mcp_*_resolve-library-id` / `mcp_*_query-docs` 这类工具(它们不由 DSH 提供,DSH 的工具清单里没有);没挂就用 `web_fetch` 抓官方文档。

### 4. Build

One directory per spike. Keep it standalone.

```
spikes/
├── 001-websocket-streaming/
│   ├── README.md
│   └── main.py
├── 002a-pdf-parse-pdfjs/
│   ├── README.md
│   └── parse.js
└── 002b-pdf-parse-camelot/
    ├── README.md
    └── parse.py
```

**Bias toward something the user can interact with.** Spikes fail when the only output is a log line that says "it works." The user wants to *feel* the spike working. Default choices, in order of preference:

1. A runnable CLI that takes input and prints observable output
2. A minimal HTML page that demonstrates the behavior
3. A small web server with one endpoint
4. A unit test that exercises the question with recognizable assertions

**Depth over speed.** Never declare "it works" after one happy-path run. Test edge cases. Follow surprising findings. The verdict is only trustworthy when the investigation was honest.

**Avoid** unless the spike specifically requires it: complex package management, build tools/bundlers, Docker, env files, config systems. Hardcode everything — it's a spike.

**Building one spike** — a typical tool sequence(工具不是函数,按 DSH 的实际参数调用):

1. 建目录 —— 用 `pwsh` 跑:
   `New-Item -ItemType Directory -Force -Path spikes\001-websocket-streaming`
2. `write` 两个文件:`spikes/001-websocket-streaming/README.md` 与 `spikes/001-websocket-streaming/main.py`
3. 跑它 —— 用 `pwsh` 工具,把 **`workdir` 参数**设成 `spikes\001-websocket-streaming`,命令写 `python main.py`
   (DSH 每次 `pwsh` 调用都是新进程、不保留 cwd,所以别靠 `cd` 切目录,直接用 `workdir` 参数;`python3` 只是 Microsoft Store 的别名存根 —— 真正的解释器并不存在(exit 9009、无任何输出),要用 `python`)
4. 观察输出,继续迭代。

**Parallel comparison spikes (002a / 002b) — delegate.** When two approaches can run in parallel and both need real engineering (not 10-line prototypes), fan out with `subagent` —— **一个 spike 一次调用**(没有批量 `tasks` 参数):

```text
subagent(
    description="Build 002a-pdf-parse-pdfjs",
    prompt="构建 spikes/002a-pdf-parse-pdfjs:...(目标、验收口径、verdict 格式都写在 prompt 里)"
)

subagent(
    description="Build 002b-pdf-parse-camelot",
    prompt="构建 spikes/002b-pdf-parse-camelot:..."
)
```

`subagent` 的真实参数只有 `description` 与 `prompt`(可选 `provider` / `model` / `reasoning_effort` / `run_in_background`,后者默认 `true`,即默认后台运行)——
没有 `goal` / `toolsets` / `tasks`:目标与上下文都写进 `prompt`;两次调用可同时发起,各自返回 verdict。

Each subagent returns its own verdict; you write the head-to-head.

### 5. Verdict

Each spike's `README.md` closes with:

```markdown
## Verdict: VALIDATED | PARTIAL | INVALIDATED

### What worked
- ...

### What didn't
- ...

### Surprises
- ...

### Recommendation for the real build
- ...
```

**VALIDATED** = the core question was answered yes, with evidence.
**PARTIAL** = it works under constraints X, Y, Z — document them.
**INVALIDATED** = doesn't work, for this reason. This is a successful spike.

## Comparison spikes

When two approaches answer the same question (002a / 002b), build them **back to back**, then do a head-to-head comparison at the end:

```markdown
## Head-to-head: pdfjs vs camelot

| Dimension | pdfjs (002a) | camelot (002b) |
|-----------|--------------|----------------|
| Extraction quality | 9/10 structured | 7/10 table-only |
| Setup complexity | npm install, 1 line | pip + ghostscript |
| Perf on 100-page PDF | 3s | 18s |
| Handles rotated text | no | yes |

**Winner:** pdfjs for our use case. Camelot if we need table-first extraction later.
```

## Frontier mode (picking what to spike next)

If spikes already exist and the user says "what should I spike next?", walk the existing directories and look for:

- **Integration risks** — two validated spikes that touch the same resource but were tested independently
- **Data handoffs** — spike A's output was assumed compatible with spike B's input; never proven
- **Gaps in the vision** — capabilities assumed but unproven
- **Alternative approaches** — different angles for PARTIAL or INVALIDATED spikes

Propose 2-4 candidates as Given/When/Then. Let the user pick.

## Output

- Create `spikes/` in the repo root
- One dir per spike: `NNN-descriptive-name/`
- `README.md` per spike captures question, approach, results, verdict
- Keep the code throwaway — a spike that takes 2 days to "clean up for production" was a bad spike
