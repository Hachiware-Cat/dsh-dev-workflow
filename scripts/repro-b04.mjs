#!/usr/bin/env node
/**
 * dsh-dev-workflow — **B-04 独立复现脚本**(WP-00 基线/回归护栏;不纳入正式 CLI)
 *
 * 问题(B-04):回覆者自己也在等别人时,提问方的等待边不闭合。
 *
 *   0.0.5 的回覆判据是 `waiting[to] === from && !waiting[from]`。只要回覆者
 *   (`from`)自己也有一条等待边,这次回覆就被判成“普通互呼”,落进
 *   `RelayCoordinator.tryRelay` 的 busy 分支:正文并线送达,但**提问方的等待边一条
 *   都不释放** → 提问方白等到超时(默认 900s)。
 *
 *   本脚本用真实的 `RelayCoordinator` 构造三角色场景:
 *     fe 问 be → fe 等 be;be 问 qa → be 等 qa;be 回覆 fe(此时 be 仍在等 qa)。
 *   先按 0.0.5 判据复现“不闭合”,再按 WP-07 修复判据(只要求 `waiting[to] === from`)
 *   断言修复后闭合,且回覆者自己的等待边原样保留、等待图无环。
 *
 * 为什么不用 relay-tool 跑:relay-tool 需要宿主 ctx / slot / profile / delivery,
 * 不是无宿主脚本能构造的。这里在 coordinator 层复刻它的回覆判据与闭合顺序:
 *   · 修复判据对应 relay-tool 的 `if (replyClosesWait && coord.waiting[to] === from)`;
 *   · 投递成功后才 `coord.release(to)` 对应 F-03「回复闭合改投递成功后落账」;
 *   · 临时摘边/恢复对应 relay-tool 为了避免死锁检测把本次回覆误判成环而做的
 *     “判定期摘边、finally 原样恢复”(本脚本保留这一步,保证与真实调用顺序一致)。
 *
 * 约束:纯内存;不 import 宿主、不联网、不写文件;`node scripts/repro-b04.mjs` 可直接跑。
 *
 * 退出码:0 = 修复行为成立(且 0.0.5 的 bug 仍能复现);1 = 任一断言失败(打印 FAIL 细节)。
 */
import { RelayCoordinator, findWaitCycles } from '../lib/relay/coordinator.js'

const PROJECT = 'repro-b04'
const LIMIT = 8
const WINDOW_MS = 10 * 60 * 1000

/** 收集所有失败断言;任一非空 → exit 1。 */
const failures = []

function check(ok, label, detail) {
  if (ok) {
    console.log(`  ✓ ${label}`)
    return true
  }
  failures.push({ label, detail: detail === undefined ? '' : String(detail) })
  console.log(`  ✗ ${label}${detail === undefined ? '' : ` —— ${detail}`}`)
  return false
}

/** 三角色公共夹具:真实 coordinator + 记录投递的 deliver 回调(全部成功)。 */
function buildTriad() {
  const coord = new RelayCoordinator(LIMIT, WINDOW_MS)
  const deliveries = []
  const deliver = (target, text, kind) => {
    deliveries.push({ target, text: String(text), kind: kind || 'forward' })
    return true // 模拟投递成功,让“投递成功后闭合”这条路径可判定
  }
  // ① fe 问 be → fe 等 be
  const askFe = coord.tryRelay('fe', 'be', 'fe 问 be:接口什么时候能好?', PROJECT, deliver)
  // ② be 问 qa → be 也在等别人(这就是 B-04 的触发条件)
  const askBe = coord.tryRelay('be', 'qa', 'be 问 qa:回归什么时候跑?', PROJECT, deliver)
  return { coord, deliveries, deliver, askFe, askBe }
}

function dump(label, coord, deliveries) {
  console.log(`\n  FAIL 细节(${label}):`)
  console.log(`    waiting   = ${JSON.stringify(coord.waiting)}`)
  console.log(`    waitMeta  = ${JSON.stringify(coord.waitMeta)}`)
  console.log(`    cycles    = ${JSON.stringify(findWaitCycles(coord.waiting))}`)
  console.log(`    deliveries= ${JSON.stringify(deliveries.map((d) => `${d.kind}→${d.target}`))}`)
}

/**
 * 0.0.5 口径:复现 B-04 —— 回覆者 be 自己也在等 qa,旧判据 `!waiting[be]` 为 false,
 * 这次“回覆”被当作普通互呼,走 coordinator 的 busy 分支。期望看到 fe 的等待边仍在。
 */
function runBeforeFix() {
  console.log('\n[1] 0.0.5 判据:复现 B-04')
  const { coord, deliveries, deliver, askFe, askBe } = buildTriad()
  const start = failures.length

  check(askFe.status === 'done', '前置:fe→be 已转发等待', `status=${askFe.status}`)
  check(askBe.status === 'done', '前置:be→qa 已转发等待', `status=${askBe.status}`)
  check(
    coord.waiting.fe === 'be' && coord.waiting.be === 'qa',
    '前置:等待图 = { fe: "be", be: "qa" }',
    JSON.stringify(coord.waiting),
  )

  // 0.0.5 relay-tool 的 replyWait 条件(原样复刻)
  const oldClosesWait = coord.waiting.fe === 'be' && !Object.prototype.hasOwnProperty.call(coord.waiting, 'be')
  check(oldClosesWait === false, '0.0.5 判据把这次回覆判成“不是回覆”', '`!waiting[be]` 为 false')

  // 旧实现因此走普通互呼路径 → coordinator 的 busy 分支
  const res = coord.tryRelay('be', 'fe', 'be 回 fe:接口明天能好。', PROJECT, deliver)
  check(res.status === 'busy', '0.0.5 路径落进 busy 分支(正文并线送达,等待图不改写)', `status=${res.status}`)
  check(coord.waiting.fe === 'be', 'B-04 复现:回覆后 fe 仍在等 be(提问方白等)', JSON.stringify(coord.waiting))
  check(coord.waiting.be === 'qa', 'B-04 复现:be 自己的等待边原样保留', JSON.stringify(coord.waiting))

  if (failures.length > start) dump('0.0.5 复现', coord, deliveries)
  return { coord, deliveries, res, oldClosesWait }
}

/**
 * WP-07 修复口径:回覆判据只要求 `waiting[to] === from`(去掉 `!waiting[from]`)。
 * 回覆不判 busy / 不判死锁 / 不新建等待边;投递成功后 `release(to)` 正式闭合。
 * 期望:fe 的等待边被清除、be→qa 保留、等待图无环。
 */
function runAfterFix() {
  console.log('\n[2] WP-07 修复判据:回覆者自己也在等别人,提问方等待边仍闭合')
  const { coord, deliveries, deliver } = buildTriad()
  const start = failures.length

  // 修复判据(对应 relay-tool:replyClosesWait && coord.waiting[to] === from)
  const replyFrom = 'be'
  const replyTo = 'fe'
  const closesWait = coord.waiting[replyTo] === replyFrom
  check(closesWait === true, '修复判据:waiting.fe === "be" 即按回覆处理(不再要求 !waiting.be)', JSON.stringify(coord.waiting))

  // relay-tool 的“判定期摘边 + finally 原样恢复”:只影响死锁检测,不影响最终闭合落账。
  const savedMeta = Object.assign({}, coord.waitMeta[replyTo] || {})
  delete coord.waiting[replyTo]
  delete coord.waitMeta[replyTo]
  let res
  try {
    res = coord.tryRelay(replyFrom, replyTo, 'be 回 fe:接口明天能好。', PROJECT, deliver, { reply: closesWait })
  } finally {
    coord.waiting[replyTo] = replyFrom
    coord.waitMeta[replyTo] = savedMeta
  }

  const delivered = res.status === 'done' && res.reply === true
  check(delivered, '回覆按 reply 模式投递成功(status=done, reply=true)', `status=${res.status}`)
  // F-03:投递成功后正式闭合提问方的等待边
  if (delivered && closesWait) coord.release(replyTo)

  check(
    !Object.prototype.hasOwnProperty.call(coord.waiting, 'fe'),
    '提问方等待边已清除(waiting.fe === undefined)',
    JSON.stringify(coord.waiting),
  )
  check(
    coord.waiting.be === 'qa' && coord.waitMeta.be !== undefined && coord.waitMeta.be.to === 'qa',
    '回覆者自己的等待边保留(waiting.be === "qa";waitMeta.be.to === "qa")',
    JSON.stringify({ waiting: coord.waiting, waitMeta: coord.waitMeta.be }),
  )
  const cycles = findWaitCycles(coord.waiting)
  check(cycles.length === 0, '等待图无环(findWaitCycles(waiting) === [])', JSON.stringify(cycles))
  check(
    deliveries.some((d) => d.target === 'fe' && d.kind === 'forward' && d.text.includes('回覆你')),
    '回覆正文以回覆口径投给 fe(而不是 busy 并线)',
    JSON.stringify(deliveries.map((d) => `${d.kind}→${d.target}`)),
  )

  if (failures.length > start) dump('修复后', coord, deliveries)
  return { coord, res }
}

function main() {
  console.log('════════════ B-04 独立复现(WP-00)════════════')
  console.log('场景:fe 等 be;be 等 qa;be 回覆 fe(be 仍在等 qa)')
  console.log(`coordinator:RelayCoordinator(limit=${LIMIT}, windowMs=${WINDOW_MS})`)

  const before = runBeforeFix()
  const after = runAfterFix()

  if (failures.length > 0) {
    console.log('\n──────────────── FAIL ────────────────')
    for (const f of failures) console.log(`✗ ${f.label}${f.detail === '' ? '' : `:${f.detail}`}`)
    console.log(`\n✗ FAIL:B-04 复现脚本断言失败(${failures.length} 项)`)
    return 1
  }

  console.log('\n──────────────── 修复前后对照 ────────────────')
  console.log('0.0.5(有 B-04):')
  console.log(`  判据 waiting.fe===be && !waiting.be → false;回覆被当成普通互呼,status=${before.res.status}`)
  console.log(`  等待图 ${JSON.stringify(before.coord.waiting)}:fe 的边不释放,白等到超时(默认 900s)`)
  console.log('修复后(当前 HEAD,WP-07):')
  console.log('  判据只要求 waiting.fe===be;tryRelay(reply:true) 不判 busy/死锁、不新建/不改写等待边')
  console.log(`  投递成功后 release(fe) → 等待图 ${JSON.stringify(after.coord.waiting)},findWaitCycles=[]`)
  console.log('\n✅ PASS:B-04 已闭合(提问方释放;回覆者 @be 等 @qa 保留;等待图无环)')
  return 0
}

process.exitCode = main()
