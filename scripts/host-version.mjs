#!/usr/bin/env node
/**
 * dsh-dev-workflow — **宿主版本探测 + engines.dsh 简单 semver 比较**(只读,零依赖)。
 *
 * 用途:
 *   · `install.mjs` 安装前自检(F-14):读宿主版本,与 `package.json.engines.dsh` 比较,
 *     不满足时给清晰提示(安装器**只做**安装前预检;bundle 路线由宿主在加载时拒绝,
 *     物化路线由宿主在预设挂载时把不兼容行 disabled —— 见 README/使用说明);
 *   · `check-host-contract.mjs` 的版本比较同源(公开 `compareVersions`)。
 *
 * 宿主版本的来源(按优先级):
 *   1. `DSH_APP_ASAR` 指向的 **app.asar** → 读 asar 内的 package.json(桌面版根包
 *      与 `dsh/package.json` 的 version 都是宿主版本);
 *   2. `DSH_APP_ASAR` 指向一个**目录**(解包后的宿主 / CI 夹具)→ 读目录下
 *      `package.json` 或 `dsh/package.json`;
 *   3. 本机候选路径(与 `check-host-contract` 的候选一致)。
 * 读不到 → 返回 `{version:'', reason}`(调用方 warn,不阻断)。
 */

import fs from 'node:fs'
import path from 'node:path'

import { closeAsar, findHostAsar, looksLikeAsarFile, openAsar, readAsarFile } from './asar-read.mjs'

/** asar 内可能放宿主版本号的 package.json(按优先级)。 */
const HOST_PACKAGE_JSON_ENTRIES = [
  'package.json',
  'dsh/package.json',
  'dsh/node_modules/@deepseek-ai/dsh/package.json',
  'dsh/node_modules/@deepseek-ai/dsh-desktop-runtime/package.json',
]

/**
 * 解析版本号为 `{nums:[major,minor,patch], pre}`;不认识的输入返回 null。
 * 预发布后缀(如 `-rc.3`)按字符串保留,由 `compareVersions` 决定次序。
 * @param {string} value - 版本字符串。
 * @returns {{nums:number[], pre:string}|null} 解析结果。
 */
export function parseVersion(value) {
  const match = String(value || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?/)
  if (!match) return null
  return { nums: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] || '' }
}

/**
 * 极简 semver 比较(支持 `a.b.c` 与 `-rc.N` 等预发布后缀)。
 * @returns {-1|0|1} a<b / a==b / a>b;任一无法解析时返回 0(视为相等,调用方应自己 warn)。
 */
export function compareVersions(a, b) {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return 0
  for (let i = 0; i < 3; i += 1) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1
  if (x.pre === y.pre) return 0
  if (x.pre === '') return 1 // 正式版 > 预发布
  if (y.pre === '') return -1
  const preCmp = (pre) => {
    const match = pre.match(/^([a-zA-Z]+)\.?(\d+)?$/)
    return match ? { tag: match[1], n: Number(match[2] || 0) } : { tag: pre, n: 0 }
  }
  const px = preCmp(x.pre)
  const py = preCmp(y.pre)
  if (px.tag !== py.tag) return px.tag < py.tag ? -1 : 1
  if (px.n !== py.n) return px.n < py.n ? -1 : 1
  return 0
}

/**
 * 判断版本是否满足一个简单范围(空格分隔的比较器:>=、>、<=、<、= 与裸版本)。
 * 例:`satisfiesRange('0.2.1-rc.3', '>=0.2.1-rc.2 <0.3.0') === true`。
 * 不支持 `||`、`^`、`~` 等 npm 语法 —— `engines.dsh` 目前只用最简单的两段式。
 * @param {string} version - 宿主版本。
 * @param {string} range - engines.dsh 范围。
 * @returns {boolean} 是否满足;范围为空/无法解析时返回 true(不阻断)。
 */
export function satisfiesRange(version, range) {
  const wanted = String(range || '').trim()
  if (wanted === '') return true
  const have = parseVersion(version)
  if (!have) return true
  for (const token of wanted.split(/\s+/)) {
    const match = token.match(/^(>=|<=|>|<|=)?(.+)$/)
    if (!match) continue
    const op = match[1] || '='
    const target = parseVersion(match[2])
    if (!target) continue
    const cmp = compareVersions(version, match[2])
    if (op === '>=' && !(cmp >= 0)) return false
    if (op === '>' && !(cmp > 0)) return false
    if (op === '<=' && !(cmp <= 0)) return false
    if (op === '<' && !(cmp < 0)) return false
    if (op === '=' && cmp !== 0) return false
  }
  return true
}

/** 从一个 package.json 对象里取宿主版本(version 或 dsh.version 都认)。 */
function versionOfPackageJson(pkg) {
  if (!pkg || typeof pkg !== 'object') return ''
  if (typeof pkg.version === 'string' && pkg.version !== '') return pkg.version
  const dsh = pkg.dsh
  if (dsh && typeof dsh === 'object' && typeof dsh.version === 'string') return dsh.version
  if (typeof dsh === 'string' && parseVersion(dsh)) return dsh
  return ''
}

/** 读 asar 里的宿主版本;失败返回 `''`。 */
function hostVersionFromAsar(asarPath) {
  let asar = null
  try {
    asar = openAsar(asarPath)
    for (const entry of HOST_PACKAGE_JSON_ENTRIES) {
      const text = readAsarFile(asar, entry)
      if (!text) continue
      let pkg = null
      try { pkg = JSON.parse(text) } catch { continue }
      const version = versionOfPackageJson(pkg)
      if (version !== '') return version
    }
    return ''
  } catch {
    return ''
  } finally {
    closeAsar(asar)
  }
}

/** 读一个目录布局下的宿主版本(DSH_APP_ASAR 可以指向解包后的宿主根)。 */
function hostVersionFromDir(dir) {
  for (const rel of ['package.json', 'dsh/package.json']) {
    const file = path.join(dir, rel)
    try {
      const version = versionOfPackageJson(JSON.parse(fs.readFileSync(file, 'utf8')))
      if (version !== '') return version
    } catch { /* try next */ }
  }
  return ''
}

/**
 * 探测宿主版本。
 * @param {object} [env] - 环境变量对象(默认 `process.env`;测试注入用)。
 * @returns {{version:string, path:string, source:string, reason:string}} 探测结果;
 *   `version === ''` 表示读不到(`reason` 给原因)。
 */
export function detectHostVersion(env) {
  const environment = env || process.env
  const explicit = String(environment.DSH_APP_ASAR || '')
  if (explicit !== '') {
    let stat = null
    try { stat = fs.statSync(explicit) } catch { stat = null }
    if (stat && stat.isDirectory()) {
      const version = hostVersionFromDir(explicit)
      return { version, path: explicit, source: 'DSH_APP_ASAR(目录)', reason: version === '' ? `目录里没有可读的 package.json(宿主版本):${explicit}` : '' }
    }
    if (looksLikeAsarFile(explicit)) {
      const version = hostVersionFromAsar(explicit)
      return { version, path: explicit, source: 'DSH_APP_ASAR(app.asar)', reason: version === '' ? `无法从 asar 读出宿主版本:${explicit}` : '' }
    }
    return { version: '', path: explicit, source: 'DSH_APP_ASAR', reason: `DSH_APP_ASAR 指向的路径既不是目录也不是 .asar 文件:${explicit}` }
  }
  const asarPath = findHostAsar('', environment)
  if (asarPath === '') {
    return { version: '', path: '', source: '', reason: '找不到宿主 app.asar(可用 DSH_APP_ASAR 指定)' }
  }
  const version = hostVersionFromAsar(asarPath)
  return {
    version,
    path: asarPath,
    source: '本机候选路径',
    reason: version === '' ? `无法从 asar 读出宿主版本:${asarPath}` : '',
  }
}
