# 第三方来源与许可声明（THIRD_PARTY_NOTICES）

本文件列出 `dsh-dev-workflow` 随包技能（`skills/`）中可识别的第三方来源与许可。
本仓库整体以 [MIT](./LICENSE) 发布（© 2026 Hachiware-Cat），但**不影响**下列内容各自的许可。

> 审计过程、证据与置信度见 [`docs/skills-upstream-audit.md`](./docs/skills-upstream-audit.md)。

## 已确认来源（保留上游署名）

| 技能 | 来源 | 许可 | 说明 |
|---|---|---|---|
| `architecture-diagram` | [Cocoon AI · architecture-diagram-generator](https://github.com/Cocoon-AI/architecture-diagram-generator) | MIT | 模板与图例思路改编；正文已注明来源 |
| `frontend-design` | [anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official) | **Apache-2.0** | 附 `LICENSE.apache-2.0` + `NOTICE` + `SOURCE.md` |
| `impeccable` | [pbakaus/impeccable](https://github.com/pbakaus/impeccable) | **Apache-2.0** | 附 `LICENSE.apache-2.0` + `NOTICE` + `SOURCE.md`；上游 NOTICE 原文待替换 |
| `ui-ux-pro-max` | [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) | MIT | 规则件改编，见 `SOURCE.md` |
| `systematic-debugging` | [obra/superpowers](https://github.com/obra/superpowers) | MIT | 正文英文原文，见 `SOURCE.md` |
| `test-driven-development` | [obra/superpowers](https://github.com/obra/superpowers) | MIT | 正文英文原文，见 `SOURCE.md` |
| `requesting-code-review` | [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) | MIT | 上游注明改编自 obra/superpowers + MorAlekss |
| `ponytail` | [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) | MIT | 上游注明 adapted from community |
| `spike` | [rodh/agent-skills](https://github.com/rodh/agent-skills) | MIT | 正文英文原文，见 `SOURCE.md` |
| `grill-me` | [RobMitt/grill-me-skill](https://github.com/RobMitt/grill-me-skill) | MIT | 已改写为「只问 2-3 个」，见 `SOURCE.md` |
| `django-patterns` | [affaan-m/ECC](https://github.com/affaan-m/ECC) | MIT | 正文英文原文，见 `SOURCE.md` |
| `django-security` | [affaan-m/ECC](https://github.com/affaan-m/ECC) | MIT | 正文英文原文，见 `SOURCE.md` |
| `django-tdd` | [affaan-m/ECC](https://github.com/affaan-m/ECC) | MIT | 正文英文原文，见 `SOURCE.md` |
| `python-error-handling` | [wshobson/agents](https://github.com/wshobson/agents) | MIT | 正文英文原文，见 `SOURCE.md` |
| `python-project-structure` | [wshobson/agents](https://github.com/wshobson/agents) | MIT | 正文英文原文，见 `SOURCE.md` |
| `python-testing-patterns` | [wshobson/agents](https://github.com/wshobson/agents) | MIT | 正文英文原文，见 `SOURCE.md` |
| `spring-boot-project-creator` | [giuseppe-trisciuoglio/developer-kit](https://github.com/giuseppe-trisciuoglio/developer-kit) | MIT | 正文英文原文，见 `SOURCE.md` |
| `spring-boot-crud-patterns` | [giuseppe-trisciuoglio/developer-kit](https://github.com/giuseppe-trisciuoglio/developer-kit) | MIT | 正文英文原文，见 `SOURCE.md` |
| `spring-boot-rest-api-standards` | [giuseppe-trisciuoglio/developer-kit](https://github.com/giuseppe-trisciuoglio/developer-kit) | MIT | 正文英文原文，见 `SOURCE.md` |
| `spring-boot-test-patterns` | [giuseppe-trisciuoglio/developer-kit](https://github.com/giuseppe-trisciuoglio/developer-kit) | MIT | 正文英文原文，见 `SOURCE.md` |

每份技能目录下的 `SOURCE.md` 记录：上游仓库与路径、许可证、改动摘要。

## 原创（无上游）

以下技能正文为本仓库原创，未使用上游文本：

- `api-architect` —— 中文撰写，绑定本插件的 `api_contract` 工具（模板 / lint / 质量清单）。
- `api-docs` —— 中文撰写，围绕本插件的接口文档约定。
- `project-archive` —— 中文撰写，围绕 `AGENTS.md` 建档与增量刷新流程。

## 待确认（发布前必须处理）

| 技能 | 疑似上游 | 状态 |
|---|---|---|
| `testing-strategy` | [nicholasgriffintn/claude-code](https://github.com/nicholasgriffintn/claude-code) | 该仓库**未检出 LICENSE 文件**；本仓库正文为中文重写。若上游确无许可证，应视为不可再分发，需重写或取得作者许可 |

## Apache-2.0 特别说明

`frontend-design` 与 `impeccable` 使用 Apache-2.0，比 MIT 多两条硬要求：

1. 分发时随附许可证全文 —— 已附 `LICENSE.apache-2.0`；
2. 若上游提供 `NOTICE`，必须保留其署名 —— 已附 `NOTICE`，但 `impeccable` 的上游 NOTICE 原文因网络受限尚未取得，**发布前必须替换**。

## 遗留事项

- 本审计基于公开索引中的正文比对，未做逐字全文 `diff`；「高」置信度项建议发布前再核对一遍原文。
- `ponytail`、`requesting-code-review` 的上游自身也是"改编自社区"，更早的作者无法追溯。
- `testing-strategy` 的许可证是唯一未解决项。
