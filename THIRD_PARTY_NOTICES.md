# 第三方来源与许可声明（THIRD_PARTY_NOTICES）

本文件列出 `dsh-dev-workflow` 随包技能（`skills/`）中可识别的第三方来源与许可。
本仓库整体以 [MIT](./LICENSE) 发布（© 2026 Hachiware-Cat），但**不影响**下列内容各自的许可。

## 已确认来源（保留上游署名）

| 技能 | 来源 | 许可 | 说明 |
|---|---|---|---|
| `architecture-diagram` | [Cocoon AI · architecture-diagram-generator](https://github.com/Cocoon-AI/architecture-diagram-generator) | MIT | 模板与图例思路改编；正文已注明来源（`skills/architecture-diagram/SKILL.md` 第 41 行） |

## 未声明上游归属（发布前需补齐 SOURCE）

以下 23 份技能为作者整理/改写，**仓库内未保留上游版权声明**：

- 角色联动（21 份）：`grill-me`、`ponytail`、`spike`、`systematic-debugging`、
  `test-driven-development`、`requesting-code-review`、`testing-strategy`、
  `spring-boot-project-creator`、`spring-boot-crud-patterns`、
  `spring-boot-rest-api-standards`、`spring-boot-test-patterns`、
  `django-patterns`、`django-security`、`django-tdd`、`python-project-structure`、
  `python-error-handling`、`python-testing-patterns`、`frontend-design`、`impeccable`、
  `ui-ux-pro-max`。
- 引导技能（2 份）：`project-archive`、`api-docs`。
- 工具技能（1 份）：`api-architect`。

其中若干名称与公开社区技能同名（外部检索线索：`grill-me`、`ponytail`、`impeccable`、
`ui-ux-pro-max` 等）。**发布（尤其 npm）前必须逐份核对上游许可**，建议为每份补
`skills/<name>/SOURCE.md`（记录仓库 URL、commit、许可、改动摘要），或重写为原创文本。
在补齐之前，本仓库不对这些技能的上游合规性作出陈述。
