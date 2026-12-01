/**
 * dsh-dev-workflow — **工作区落盘**(0.2.2 起)。
 *
 * 历史结论「插件无权写工作区」来自一个没有把 `sandboxPolicy` 交给 fs 后端的调用:
 * 宿主 `ctx.fs.writeText(target, content, intent, signal, sandboxPolicy)` 的最后一个参数
 * 才是沙箱边界,而 `dsh-tool-fs` 的 write 正是「`sandboxPolicy.resolve({session})` +
 * `fs/write-intent` 瀑布 + `writeText`」这三步。本模块按同一条路径落盘:
 *
 *   1. 只允许写**项目根之内**的路径(解析后前缀校验,realpath 兜底);
 *   2. 按调用者 Session 解析 sandbox policy(`resolve({session})`);
 *   3. 走 `fs/write-intent` 瀑布(审批/权限决定在这里,actor 就是本次工具执行);
 *   4. 失败一律回落「插件回全文 → 会话 write」,不把失败当成功。
 *
 * 由此 `workflow_state_save` / `relay action=ledger` / `workflow_state_use` /
 * `api_contract template` 不再需要模型把整份文档抄一遍。回执仍保留 `documentText`
 * 作为**兜底**;成功落盘时只回短回执 + 指纹。
 */

import path from 'node:path'

/** 允许的写路径:必须在 root 之内;相对路径按 root 解析。 */
export function containedPath(root, rel) {
  const rootAbs = path.resolve(String(root || '.'))
  const abs = path.resolve(rootAbs, String(rel || ''))
  if (abs === rootAbs) return { ok: false, reason: '目标就是项目根,不是文件' }
  const prefix = rootAbs.endsWith(path.sep) ? rootAbs : `${rootAbs}${path.sep}`
  if (!abs.startsWith(prefix)) return { ok: false, reason: `路径越出项目根:${abs}` }
  return { ok: true, rootAbs, abs }
}

/**
 * 建工作区写入口。
 *
 * @param {object} deps - `{ ctx }`。
 * @returns {(root:string, rel:string, text:string, exec:object) => Promise<{ok:boolean, path?:string, bytes?:number, code?:string, reason?:string}>}
 */
export function createWorkspaceWriter(deps) {
  const ctx = deps.ctx
  /**
   * @param {string} root - 项目根。
   * @param {string} rel - 相对项目根的路径。
   * @param {string} text - 全文。
   * @param {object} exec - 工具执行上下文(`{ agent, signal }`)。
   */
  return async function writeWorkspace(root, rel, text, exec) {
    const c = containedPath(root, rel)
    if (!c.ok) return { ok: false, code: 'OUTSIDE_ROOT', reason: c.reason }
    let fsSvc = null
    let policySvc = null
    try { fsSvc = ctx.get('fs') || null } catch { fsSvc = null }
    try { policySvc = ctx.get('sandboxPolicy') || null } catch { policySvc = null }
    if (!fsSvc || typeof fsSvc.resolve !== 'function' || typeof fsSvc.writeText !== 'function') {
      return { ok: false, code: 'FS_UNAVAILABLE', reason: '宿主 fs 服务不可用(回落会话 write)' }
    }
    const agent = exec && exec.agent
    if (!agent) {
      // 没有 actor 的调用不能替会话写盘:审批/sandbox 都以 actor 为准。
      return { ok: false, code: 'NO_ACTOR', reason: '没有工具执行上下文(回落会话 write)' }
    }
    try {
      const signal = exec && exec.signal
      const target = await fsSvc.resolve(c.abs, { cwd: c.rootAbs, signal })
      let policy
      if (policySvc && typeof policySvc.resolve === 'function') {
        policy = policySvc.resolve({ session: agent.session })
      }
      let intent
      if (typeof ctx.waterfall === 'function') {
        intent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined)
      }
      const outcome = await fsSvc.writeText(target, String(text), intent, signal, policy)
      return {
        ok: true,
        path: c.abs,
        bytes: Buffer.byteLength(String(text), 'utf8'),
        version: outcome && outcome.version ? String(outcome.version) : '',
      }
    } catch (e) {
      const code = String((e && e.code) || '')
      const reason = String((e && e.message) || e)
      return { ok: false, code: code || 'WRITE_FAILED', reason }
    }
  }
}
