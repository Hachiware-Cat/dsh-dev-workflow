---
name: ui-ux-pro-max
description: >
  UI/UX 规则库:风格、配色、字体搭配、交互与可访问性准则(随包两份参考件即全文)。
whenToUse: >
  做页面结构、视觉与交互决策时;纯后端工作不加载。
---

# UI/UX Pro Max —— 设计规则库

> **随包说明**:本技能随 `dsh-dev-workflow` 一起发布(包内 `skills/ui-ux-pro-max/`),
> 只在**已激活**的 dsh-dev-workflow 项目里出现在 DSH 技能目录中。用 `skill` 工具加载它时给出的
> "Base directory for this skill" 就是它的根目录,本技能的随包附件(`references/`)都相对那里解析。
>
> **工具名**:本文一律用 **DSH 的工具名** —— `read` / `write` / `edit` / `glob` / `grep` / `pwsh` /
> `todo_write` / `subagent` / `web_fetch` / `skill`。若在别处见过 `Read`、`Bash`、`Terminal`、
> `search_files`、`Task` 这类写法,按上面这些名字理解即可 —— 照抄它们调用会失败。
> ⚠️ **`pwsh` 只是工具名:DSH 的 `pwsh` 底层是 Windows PowerShell 5.1(没有 PowerShell 7)** —— `&&` / `||` /
> `??` / 三元运算符不可用,`grep` / `tail` / `which` / `head` / `sed` / `awk` 这些 POSIX 程序也
> 不存在:改用 `Select-String` / `Select-Object -Last` / `Get-Command`。沙箱另禁管道 stdio(`EPERM`)。

**规则全文就在随包的两份参考件里 —— 用 `read` 直接读,不要去找检索脚本**(本技能不带脚本、不带数据库):

| 参考件 | 内容 |
|---|---|
| `references/quick-reference.md` | **全部 10 类规则**(§1–§10,与下面的优先级表一一对应):可访问性、触控与交互、性能、风格选择、布局与响应式、排版与配色、动效、表单与反馈、导航、图表 |
| `references/pro-rules.md` | 应用界面的通用打磨规则(图标与视觉元素 / 交互反馈 / 明暗对比 / 布局与间距)+ **唯一的交付前检查清单** |

## 一、什么时候用

**用**:涉及 **UI 结构、视觉决策、交互模式、体验质量**的任务 —— 设计新页面、新建或重构 UI 组件、定色彩/字体/间距/布局体系、评审可访问性与一致性、实现导航/动效/响应式、提升观感。

**不用**:纯后端逻辑、API/数据库设计、与视觉无关的性能工作、基础设施/运维、纯脚本 —— 除非它改变了"**看起来、感觉起来、动起来或被操作的方式**"。

## 二、按优先级选类别

先按 **1→10** 决定这一轮盯哪一类,再读 `references/quick-reference.md` 里对应 § 的全文。

| 优先级 | 类别 | 影响 | 必做 | 反模式 |
|---|---|---|---|---|
| 1 | 可访问性 | **CRITICAL** | 对比度 4.5:1、alt 文本、键盘可达、aria 标签 | 去掉 focus 环、纯图标按钮无标签 |
| 2 | 触控与交互 | **CRITICAL** | 最小 44×44px、间距 8px+、加载有反馈 | 只靠 hover、状态瞬时切换(0ms) |
| 3 | 性能 | HIGH | WebP/AVIF、懒加载、预留空间(CLS < 0.1) | 布局抖动、累积布局偏移 |
| 4 | 风格选择 | HIGH | 与产品类型匹配、一致、用 SVG 图标 | 随机混搭扁平与拟物、用 emoji 当图标 |
| 5 | 布局与响应式 | HIGH | 移动优先断点、viewport meta、无横向滚动 | 横向滚动、固定 px 容器宽、禁用缩放 |
| 6 | 排版与配色 | MEDIUM | 正文 16px、行高 1.5、语义化颜色 token | 正文 < 12px、灰底灰字、组件里写死 hex |
| 7 | 动效 | MEDIUM | 时长 150–300ms、动效传达含义、空间连续 | 纯装饰动画、动 width/height、不理会 reduced-motion |
| 8 | 表单与反馈 | MEDIUM | 可见标签、错误就近显示、辅助文本、渐进披露 | 只用 placeholder 当标签、错误只在顶部汇总、一上来就全量展示 |
| 9 | 导航 | HIGH | 可预测的返回、底部导航 ≤5 项、深链接 | 导航过载、返回行为破损、没有深链接 |
| 10 | 图表与数据 | LOW | 图例、tooltip、可访问的配色 | 只靠颜色传达含义 |

## 三、先探技术栈(不要假设)

从项目里**实际探测**,别用默认值:**Never assume a stack** —— 写死一个默认值会让后面每一条建议都走错路。

| 看到什么 | 结论 |
|---|---|
| `package.json` 的依赖里有 react / next / vue / svelte / nuxt / @angular | 对应框架 |
| `pubspec.yaml` | Flutter |
| `*.xcodeproj` / `Package.swift` | SwiftUI |
| `composer.json` | Laravel |
| `app.json` + `react-native` 依赖 | React Native |
| 都没有 | 问用户,或按 `html-tailwind` 处理并**说明这是默认假设** |

## 四、把设计系统落成文件(跨会话可复用)

新页面/新项目**先定设计系统再写代码**,并把它写成文件 —— 这样下一个会话、下一个人拿得到同一套决定:

```
design-system/<project-slug>/MASTER.md          # 全局唯一事实来源
design-system/<project-slug>/pages/<page>.md    # 单页覆盖(有则优先于 MASTER)
```

`MASTER.md` 至少写清:风格取向、配色(含明暗两套与对比度核对)、字体与字号阶梯、间距刻度、圆角与阴影、动效时长与缓动、以及**要避开哪些反模式**(照 §二 表里对应的那一行写)。

三个可调的旋钮(1–10,写进 `MASTER.md` 而不是当命令行参数用):

| 旋钮 | 低(1–3) | 中(4–7) | 高(8–10) |
|---|---|---|---|
| 变化度 | 居中 / 极简 | 均衡 / 现代 | 大胆 / 不对称(粗野主义、Bento 网格) |
| 动效 | 细微微交互 | 常规滚动 / 交错 | 复杂编排(固定、翻转、逐字) |
| 密度 | 宽松(24–96px 间距刻度) | 标准(16–64px) | 密集 / 仪表盘(8–32px) |

**不要静默覆盖已有的 `MASTER.md`**:先 `read` 一遍确认它存在与否 —— 它可能记着用户或同事此前的决定。要改就明确说改了什么、为什么。

**做某个具体页面时**:① 读 `MASTER.md`;② 看有没有 `pages/<page>.md`,有则它的规则**覆盖** MASTER;③ 都没有就只用 MASTER。

## 五、按需深查

参考件的章节号与 §二 的优先级号一致,直接读对应 §:

| 要解决 | 读哪里 |
|---|---|
| 明暗模式对比度问题 | `quick-reference.md` **§6**(Typography & Color) + `pro-rules.md`(Light/Dark Mode Contrast) |
| 动效不自然 | `quick-reference.md` **§7**(Animation) |
| 表单体验差 | `quick-reference.md` **§8**(Forms & Feedback) |
| 导航让人迷惑 | `quick-reference.md` **§9**(Navigation Patterns) |
| 小屏布局崩 | `quick-reference.md` **§5**(Layout & Responsive) |
| 卡顿 / 掉帧 | `quick-reference.md` **§3**(Performance) |
| 图表不可读 | `quick-reference.md` **§10**(Charts & Data) |
| 触控与点击热区 | `quick-reference.md` **§2**(Touch & Interaction) |
| 可访问性兜底 | `quick-reference.md` **§1**(Accessibility) |

## 六、交付前

1. 读 `references/pro-rules.md`,**逐条过它的 Pre-Delivery Checklist**(图标与视觉元素纪律、交互反馈、明暗对比、安全区布局、可访问性 —— 面向应用/移动端界面)。
2. 报告时**如实标注依据**:哪几条来自参考件的哪一节、哪些是你自己的判断。参考件没覆盖的,就直说"这一条没有规则依据",**不要编造规则编号或数值**。
3. 量具要可信:报"通过 / 达标"这类结论要带**命令 + 采集时刻 + 对象哈希**(详见流程环境约束),别用"看起来对"代替证据。

## 七、几条可复用的做法

- **关键词要多维**:产品类型 + 行业 + 语气 + 密度一起说清楚("娱乐社交、鲜艳、内容密集"),比只说"做个 App"得到的方向准得多。
- **同一个需求换个说法再想一遍**:"俏皮霓虹" → "鲜艳暗色" → "内容优先的极简",往往第二种才是真的想要。
- **不确定性留给用户**:风格/配色定不下来时,把 2–3 个候选方向连同各自的后果摆出来让他挑,而不是替他拍。
