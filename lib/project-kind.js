/**
 * dsh-dev-workflow — **项目类型探测(阶段1「一句话开工」的纯读启发式)**。
 *
 * 问题:`relay action=kickoff auto=true` 要在**一条命令**里决定"先派什么角色"。
 * 需求未批准时只派协调者+架构;但新项目与存量项目该给角色的开场提示不同
 * (新项目从零设计/建档;存量项目先读 AGENTS/README/现有代码再给最小改动)。
 * 主会话不该先追问用户"这是新项目还是老项目" —— 这里从磁盘事实直接探测。
 *
 * 口径(阶段1 决策,**启发式,不是权威分类**):
 *   · 项目根下存在下列任一标记 → `existing`:
 *     AGENTS.md / README.md / package.json / pyproject.toml / requirements.txt /
 *     go.mod / pom.xml / Cargo.toml / .git / src / app / test / tests / docs/workflow;
 *   · 一个都没有(含目录不存在/为空) → `new`;
 *   · 某个标记**读失败**(权限/IO/非法路径)按"不存在"处理 —— 探测绝不抛错,
 *     绝不能因为一次 stat 失败把 kickoff 打成异常。
 *
 * 纯读:只 `statSync` 存在性,不读文件内容、不写任何东西、不依赖 Cordis。
 * 探测结果是**提示与回执**用的证据(`evidence` 列出命中的标记名),不是安全边界:
 * 真正的需求门/写隔离仍在各自模块里判。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 命中任意一个即视为"存量项目"(顺序即 `evidence` 的展示顺序,按重要性排)。 */
export const PROJECT_KIND_MARKERS = Object.freeze([
  'AGENTS.md',
  'README.md',
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'pom.xml',
  'Cargo.toml',
  '.git',
  'src',
  'app',
  'test',
  'tests',
  'docs/workflow',
])

/**
 * 探测项目类型。**纯读、不抛错**。
 *
 * @param {string} root - 项目根(绝对路径;空串/未传 → new)。
 * @returns {{kind:'new'|'existing', evidence:string[], root:string}}
 *   · `kind` = 是否命中至少一个标记;
 *   · `evidence` = 命中的标记名(按 `PROJECT_KIND_MARKERS` 顺序;可能为空数组);
 *   · `root` = 原样带回的根文本(不做规范化,回执另有 projectRoot)。
 */
export function detectProjectKind(root) {
  const rootText = String(root === undefined || root === null ? '' : root)
  const out = { kind: 'new', evidence: [], root: rootText }
  if (rootText.trim() === '') return out
  const evidence = []
  for (const marker of PROJECT_KIND_MARKERS) {
    try {
      // 只判存在性:文件或目录都算(如 .git 可能是文件、src 是目录)。
      const st = fs.statSync(path.join(rootText, marker))
      if (st) evidence.push(marker)
    } catch {
      // 读失败(ENOENT/EACCES/非法路径/IO)一律按"不存在" —— 探测绝不抛。
    }
  }
  out.evidence = evidence
  out.kind = evidence.length > 0 ? 'existing' : 'new'
  return out
}
