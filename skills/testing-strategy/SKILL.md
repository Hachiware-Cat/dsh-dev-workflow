---
name: testing-strategy
description: >
  测试策略设计:测试金字塔、覆盖取舍,该写哪些测试与不该写哪些。
whenToUse: >
  评审测试设计、判断覆盖够不够、定测试计划时。
---

# Testing Strategy

> **随包说明**:本技能随 `dsh-dev-workflow` 一起发布(包内 `skills/testing-strategy/`),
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

Design effective testing strategies balancing coverage, speed, and maintenance.

## Testing Pyramid

```
        /  E2E  \         Few, slow, high confidence
       / Integration \     Some, medium speed
      /    Unit Tests  \   Many, fast, focused
```

## Strategy by Component Type

- **API endpoints**: Unit tests for business logic, integration tests for HTTP layer, contract tests for consumers
- **Data pipelines**: Input validation, transformation correctness, idempotency tests
- **Frontend**: Component tests, interaction tests, visual regression, accessibility
- **Infrastructure**: Smoke tests, chaos engineering, load tests

## What to Cover

Focus on: business-critical paths, error handling, edge cases, security boundaries, data integrity.

Skip: trivial getters/setters, framework code, one-off scripts.

## Output

Produce a test plan with: what to test, test type for each area, coverage targets, and example test cases. Identify gaps in existing coverage.
