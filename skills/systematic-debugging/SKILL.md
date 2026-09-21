---
name: systematic-debugging
description: >
  四阶段根因调试:先弄清 bug 再改代码 —— 复现、比对、单变量假设、回归测试。
whenToUse: >
  遇到难缠 bug、测试莫名失败、改了又犯时;禁止先猜后改。
---

# Systematic Debugging

> **随包说明**:本技能随 `dsh-dev-workflow` 一起发布(包内 `skills/systematic-debugging/`),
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

## Overview

Random fixes waste time and create new bugs. Quick patches mask underlying issues.

**Core principle:** ALWAYS find root cause before attempting fixes. Symptom fixes are failure.

**Violating the letter of this process is violating the spirit of debugging.**

## The Iron Law

```
NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST
```

If you haven't completed Phase 1, you cannot propose fixes.

## The Feedback Loop Rule

The feedback loop is the debugging work. Before reading code to build a theory, create or identify a **tight** command that can go red on the user's exact symptom and green when the bug is fixed. A tight loop is fast, deterministic, agent-runnable, and specific enough to catch this bug — not merely "doesn't crash".

When a clean repro is hard, spend disproportionate effort building the loop. Guessing without a red-capable loop is the failure mode this skill exists to prevent.

## When to Use

Use for ANY technical issue:
- Test failures
- Bugs in production
- Unexpected behavior
- Performance problems
- Build failures
- Integration issues

**Use this ESPECIALLY when:**
- Under time pressure (emergencies make guessing tempting)
- "Just one quick fix" seems obvious
- You've already tried multiple fixes
- Previous fix didn't work
- You don't fully understand the issue

**Don't skip when:**
- Issue seems simple (simple bugs have root causes too)
- You're in a hurry (rushing guarantees rework)
- Someone wants it fixed NOW (systematic is faster than thrashing)

## The Four Phases

You MUST complete each phase before proceeding to the next.

---

## Phase 1: Root Cause Investigation

**BEFORE attempting ANY fix:**

### 1. Read Error Messages Carefully

- Don't skip past errors or warnings
- They often contain the exact solution
- Read stack traces completely
- Note line numbers, file paths, error codes

**Action:** Use `read` on the relevant source files. Use `grep` to find the error string in the codebase (narrow the search with `include`, e.g. `include="*.py"`); use `glob` when you first need to locate files by path pattern.

### 2. Build a Tight Feedback Loop

- Can you trigger the user's exact symptom with one command?
- Does the command fail for this bug and only pass once the bug is fixed?
- Is it fast enough to run repeatedly?
- Is it deterministic? For flaky bugs, can you raise the reproduction rate high enough to debug?
- If not reproducible → gather more data, don't guess.

**Ways to construct a loop — try in roughly this order:**

1. **Failing test** at the seam that reaches the bug: unit, integration, or end-to-end.
2. **HTTP script / `curl.exe`** against a running dev server(Windows PowerShell 里 `curl` 是**别名**,真 curl 必须写 `curl.exe`,或改用 `Invoke-RestMethod`)。
3. **CLI invocation** with fixture input, diffing stdout/stderr against expected output.
4. **Headless browser script** (Playwright/Puppeteer) asserting on DOM, console, or network.
5. **Replay a captured trace**: HAR, request payload, event log, queue message, or webhook body.
6. **Throwaway harness** that boots the smallest useful slice of the system and calls the failing path.
7. **Property / fuzz loop** when the bug is intermittent wrong output over a broad input space.
8. **Bisection harness** suitable for `git bisect run` when the bug appeared between two known states.
9. **Differential loop** comparing old vs new version, two configs, two providers, or two datasets.
10. **Human-in-the-loop script** only as a last resort: script the human steps and capture their result so the loop stays structured.

**Tighten the loop once it exists:**

- Make it faster: cache setup, narrow scope, skip unrelated initialization.
- Make the signal sharper: assert the exact symptom, not generic success.
- Make it more deterministic: pin time, seed randomness, isolate filesystem, freeze network.

For non-deterministic bugs, the immediate goal is a higher reproduction rate, not perfection. Run the trigger 100x, parallelize, add stress, narrow timing windows, or inject sleeps. A 50% flake is debuggable; a 1% flake usually is not.

**Action:** Use the `pwsh` tool to run the tight loop. 命令按**项目实际**替换 —— 下面覆盖几种常见形态,**不要照抄其中一个**:

```powershell
# 证据目录:输出一律落盘再 read —— 沙箱禁管道 stdio,别把长输出往管道里塞
New-Item -ItemType Directory -Force .debug | Out-Null

# ① Python / pytest —— 跑单个失败用例(解释器未必装了 pytest:先 `python -m pip install pytest`,或改用 `python -m unittest`)
$env:PYTHONIOENCODING = "utf-8"   # 控制台默认 GBK:不加这行非 ASCII 输出会乱码(GBK 编不出的字符才报 UnicodeEncodeError)
cmd /c "python -m pytest tests/test_module.py::test_name -v > .debug\loop.txt 2> .debug\loop.err.txt"
Get-Content .debug\loop.txt -Tail 40 -Encoding UTF8

# ② Java / Maven(优先用工程自带的 wrapper;没有就先用 `Get-Command mvn` 探路径)
#    注意 JAVA_HOME:工程要 JDK 17+ 而机器默认可能是 1.8 时,先把 JAVA_HOME 指到已装的 17+(探测方式见上)
$env:JAVA_HOME = '<探测到的 JDK 17+ 目录>'
cmd /c ".\mvnw.cmd -q test -Dtest=MyTest > .debug\loop.txt 2> .debug\loop.err.txt"

# ③ Java / Gradle
cmd /c ".\gradlew.bat test --tests MyTest > .debug\loop.txt 2> .debug\loop.err.txt"

# ④ Node / npm(过滤参数按项目测试框架实际写;不要用 node --test —— 它要走管道 stdio,会 EPERM)
cmd /c "npm test -- [按项目的过滤参数] > .debug\loop.txt 2> .debug\loop.err.txt"

# ⑤ 脚本复现
cmd /c "python scripts\repro_bug.py > .debug\repro.txt 2> .debug\repro.err.txt"

# ⑥ 高频 flaky 复现:跑 100 次,第一次非零退出就停(bash 的 `|| break` 与 {1..100} 展开不可用)
foreach ($i in 1..100) {
    cmd /c "python -m pytest tests/test_flake.py::test_name -q > .debug\flake.txt 2> .debug\flake.err.txt"
    if ($LASTEXITCODE -ne 0) { Write-Host "第 $i 次红了"; break }
}
```

> 上面四种语言/构建只是**例子**:把命令换成项目实际的 `<测试命令>` —— 看项目事实基线
> `AGENTS.md`、README 或构建文件(`pom.xml` / `build.gradle` / `pyproject.toml` / `package.json`)。
> **不确定就不要猜一个命令出来**,写清"按项目实际情况替换",并让用户确认。

### 3. Check Recent Changes

- What changed that could cause this?
- Git diff, recent commits
- New dependencies, config changes

**Action:**

```powershell
# Recent commits
git log --oneline -10

# Uncommitted changes
git diff

# Changes in specific file —— 没有 head:长输出用 Select-Object -First 截断
git log -p --follow src/problematic_file.py | Select-Object -First 100

# 要字节级证据(或上面这条被沙箱拒)就落盘再 read:
cmd /c "git log -p --follow src\problematic_file.py > .debug\history.txt 2> .debug\history.err.txt"
```

### 4. Gather Evidence in Multi-Component Systems

**WHEN system has multiple components (API → service → database, CI → build → deploy):**

**BEFORE proposing fixes, add diagnostic instrumentation:**

For EACH component boundary:
- Log what data enters the component
- Log what data exits the component
- Verify environment/config propagation
- Check state at each layer

Run once to gather evidence showing WHERE it breaks.
THEN analyze evidence to identify the failing component.
THEN investigate that specific component.

### 5. Trace Data Flow

**WHEN error is deep in the call stack:**

- Where does the bad value originate?
- What called this function with the bad value?
- Keep tracing upstream until you find the source
- Fix at the source, not at the symptom

**Action:** `grep` 与 `glob` 是**两个独立工具**,各管一段 —— 它们不能合并成一次调用:

- **找调用点**:用 `grep` 搜 `function_name(`,用 `include` 收窄到语言,例如 `include="*.py"`。
- **找赋值点**:用 `grep` 搜正则 `variable_name\s*=`,同样给 `include`。
- **不知道在哪个文件**:先用 `glob` 按路径找,例如 `**/*problematic*.py`;命中后再对这批文件 `grep`。

### Phase 1 Completion Checklist

- [ ] Error messages fully read and understood
- [ ] A tight loop command exists and has been run at least once
- [ ] Loop is red-capable: it asserts the user's exact symptom, not a nearby failure
- [ ] Loop is deterministic, or a flaky bug has a high enough reproduction rate to debug
- [ ] Recent changes identified and reviewed
- [ ] Evidence gathered (logs, state, data flow)
- [ ] Problem isolated to specific component/code
- [ ] Root cause hypotheses can be stated and tested

**STOP:** Do not proceed to Phase 2 until you understand WHY it's happening.

---

## Phase 2: Pattern Analysis

**Find the pattern before fixing:**

### 0. Minimize the Reproduction

Once the loop is red, shrink the repro to the smallest scenario that still goes red. Cut inputs, callers, config, data, and steps **one at a time**, re-running the loop after each cut. Keep only what is load-bearing for the failure.

Done when removing any remaining element makes the loop go green. A minimal repro narrows the hypothesis space and often becomes the cleanest regression test.

### 1. Find Working Examples

- Locate similar working code in the same codebase
- What works that's similar to what's broken?

**Action:** 用 `grep` 找可比模式,用 `glob` 先圈定候选文件:

- 按特征串搜:`grep` 搜 `similar_pattern`,用 `include` 收窄(例如 `include="*.py"`)。
- 按文件形状搜:先 `glob` `**/*service*.py`,再对命中的文件 `grep` 关键词。

### 2. Compare Against References

- If implementing a pattern, read the reference implementation COMPLETELY
- Don't skim — read every line
- Understand the pattern fully before applying

### 3. Identify Differences

- What's different between working and broken?
- List every difference, however small
- Don't assume "that can't matter"

### 4. Understand Dependencies

- What other components does this need?
- What settings, config, environment?
- What assumptions does it make?

---

## Phase 3: Hypothesis and Testing

**Scientific method:**

### 1. Form Ranked Falsifiable Hypotheses

- Generate 3–5 plausible hypotheses before testing any single one.
- Rank them by likelihood and cheapness to falsify.
- State the prediction each hypothesis makes: "If X is the cause, then changing or observing Y should make Z happen."
- Discard or sharpen any hypothesis that does not make a testable prediction.

If the user is present, show the ranked list before testing. They may have domain knowledge that instantly re-ranks it. If the user is AFK, proceed with your ranking.

### 2. Test Minimally

- Test the highest-ranked hypothesis with the smallest possible probe.
- Change one variable at a time.
- Don't fix multiple things at once.
- Prefer debugger/REPL inspection when available; one breakpoint beats ten logs.
- If you add logs, tag every temporary line with a unique prefix such as `[DEBUG-a4f2]` so cleanup is a single search.

### 3. Verify Before Continuing

- Did it work? → Phase 4
- Didn't work? → Form NEW hypothesis
- DON'T add more fixes on top

### 4. When You Don't Know

- Say "I don't understand X"
- Don't pretend to know
- Ask the user for help —— ⚠️ 若**你本身是角色子会话**,`ask_user_question` 对"归属于另一个活动 agent 的子级"会直接抛 `DELEGATED_CALLER`:把要问的问题与每个选项的后果写进你的**最终结果**,由**主会话**(人所在的那个会话)代问
- Research more

---

## Phase 4: Implementation

**Fix the root cause, not the symptom:**

### 1. Create Failing Test Case

- Simplest possible reproduction
- Automated test if possible
- MUST have before fixing
- Use the `test-driven-development` skill

### 2. Implement Single Fix

- Address the root cause identified
- ONE change at a time
- No "while I'm here" improvements
- No bundled refactoring

### 3. Verify Fix

`<测试命令>` 按项目实际替换(`.\mvnw.cmd` / `.\gradlew.bat` / `python -m pytest` / `npm test` …):

```powershell
# 跑那个具体的回归用例
cmd /c "python -m pytest tests/test_module.py::test_regression -v > .debug\regress.txt 2> .debug\regress.err.txt"
Get-Content .debug\regress.txt -Tail 40

# 跑全量套件 —— 不允许有回归
cmd /c "python -m pytest tests -q > .debug\full.txt 2> .debug\full.err.txt"
Get-Content .debug\full.txt -Tail 40
```

> 全量套件跑得久:用 `pwsh(run_in_background: true)` 起成后台作业,并行的其它排查继续做,
> 再用 `job_output` 取结果、`job_kill` 收掉,不要把当前回合堵在等待里。

### 4. If Fix Doesn't Work — The Rule of Three

- **STOP.**
- Count: How many fixes have you tried?
- If < 3: Return to Phase 1, re-analyze with new information
- **If ≥ 3: STOP and question the architecture (step 5 below)**
- DON'T attempt Fix #4 without architectural discussion

### 5. If 3+ Fixes Failed: Question Architecture

**Pattern indicating an architectural problem:**
- Each fix reveals new shared state/coupling in a different place
- Fixes require "massive refactoring" to implement
- Each fix creates new symptoms elsewhere

**STOP and question fundamentals:**
- Is this pattern fundamentally sound?
- Are we "sticking with it through sheer inertia"?
- Should we refactor the architecture vs. continue fixing symptoms?

**Discuss with the user before attempting more fixes.**

This is NOT a failed hypothesis — this is a wrong architecture.

---

## Red Flags — STOP and Follow Process

If you catch yourself thinking:
- "Quick fix for now, investigate later"
- "Just try changing X and see if it works"
- "Add multiple changes, run tests"
- "Skip the test, I'll manually verify"
- "It's probably X, let me fix that"
- "I don't fully understand but this might work"
- "Pattern says X but I'll adapt it differently"
- "Here are the main problems: [lists fixes without investigation]"
- Proposing solutions before tracing data flow
- **"One more fix attempt" (when already tried 2+)**
- **Each fix reveals a new problem in a different place**

**ALL of these mean: STOP. Return to Phase 1.**

**If 3+ fixes failed:** Question the architecture (Phase 4 step 5).

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "Issue is simple, don't need process" | Simple issues have root causes too. Process is fast for simple bugs. |
| "Emergency, no time for process" | Systematic debugging is FASTER than guess-and-check thrashing. |
| "Just try this first, then investigate" | First fix sets the pattern. Do it right from the start. |
| "I'll write test after confirming fix works" | Untested fixes don't stick. Test first proves it. |
| "Multiple fixes at once saves time" | Can't isolate what worked. Causes new bugs. |
| "Reference too long, I'll adapt the pattern" | Partial understanding guarantees bugs. Read it completely. |
| "I see the problem, let me fix it" | Seeing symptoms ≠ understanding root cause. |
| "One more fix attempt" (after 2+ failures) | 3+ failures = architectural problem. Question the pattern, don't fix again. |

## Quick Reference

| Phase | Key Activities | Success Criteria |
|-------|---------------|------------------|
| **1. Root Cause** | Read errors, reproduce, check changes, gather evidence, trace data flow | Understand WHAT and WHY |
| **2. Pattern** | Find working examples, compare, identify differences | Know what's different |
| **3. Hypothesis** | Form theory, test minimally, one variable at a time | Confirmed or new hypothesis |
| **4. Implementation** | Create regression test, fix root cause, verify | Bug resolved, all tests pass |

## 在 DSH 里用哪些工具

### Investigation Tools

Phase 1(定位根因)用这些 DSH 工具:

- **`grep`** — Find error strings, trace function calls, locate patterns(`include` 收窄文件类型)
- **`glob`** — 按路径找文件:还不知道 bug 在哪几个文件时先圈范围
- **`read`** — Read source code with line numbers for precise analysis
- **`pwsh`** — Run tests, check git history, reproduce bugs(命令按 Windows PowerShell 5.1 写)
- **`web_search`/`web_fetch`** — Research error messages, library docs

⚠️ **跑循环、改代码的是 ③ 开发者或主会话,不是 ④ 质检**:标准档案里 ④ 质检是**只读角色**,
工具白名单里**没有 `write` / `edit` / `pwsh`** —— 只读白名单是 `read` / `glob` / `grep` / `skill` / `relay` / `send_message` / `list_agents` / `workflow_state_status` / `workflow_state_load` / `api_contract`(所以它能跑 `api_contract` 核对表、也能回消息,但读不了图、更不能落盘);
只读角色的派生路径被两条不同的机制拦下:**`relay_spawn`** 由插件按调用者角色直接拒(回 `readonly_denied`,附出路);**`subagent` 这类派生工具**由挂在它自己作用域上的 agent 级闸门拦下(宿主白名单挡不住它们 —— 闸门挂没挂上在派出回执里自证)。两条都别试。

### With subagent

For complex multi-component debugging, dispatch investigation subagents:

```
subagent(
    description = "Investigate failing test root cause",
    prompt = """Follow systematic-debugging skill:
1. Read the error message carefully
2. Reproduce the issue
3. Trace the data flow to find root cause
4. Report findings — do NOT fix yet

Error: [paste full error]
File: [path to failing code]
Test command: [exact command, Windows PowerShell 5.1 syntax]"""
)
```

参数就两个:**`description`**(短标签,给人看)+ **`prompt`**(完整指令 —— 子代理**看不到你的会话**,
所以必须自包含:错误全文、文件路径、复现命令都要写进 `prompt`)。可选 `provider` / `model` /
`reasoning_effort` 用来换模型。**没有** `goal` / `context` / `toolsets` / `tasks` 这些参数,写了会失败。

要多派人手时由**调度者(主会话)**派:`relay_spawn role=<角色>` —— 只读角色自己调会被拒(`readonly_denied`)。

### With test-driven-development

When fixing bugs:
1. Write a test that reproduces the bug (RED)
2. Debug systematically to find root cause
3. Fix the root cause (GREEN)
4. The test proves the fix and prevents regression

## Real-World Impact

From debugging sessions:
- Systematic approach: 15-30 minutes to fix
- Random fixes approach: 2-3 hours of thrashing
- First-time fix rate: 95% vs 40%
- New bugs introduced: Near zero vs common

**No shortcuts. No guessing. Systematic always wins.**
