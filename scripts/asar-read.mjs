#!/usr/bin/env node
/**
 * dsh-dev-workflow — **最小 asar 只读读取器**(零第三方依赖)。
 *
 * 为什么自己实现:官方 `@electron/asar` 是宿主安装目录里的包,不能作为本插件的依赖
 * (不引新依赖);而 `check-host-contract` 从第一轮起就已经内联过一份等价实现,这里
 * 把它抽成共享模块,给 `check-host-contract`、`test/host-contract.test.mjs` 与
 * `install.mjs` 的宿主版本自检(engines.dsh)**同一套事实来源**。
 *
 * 只读、无副作用;只支持普通(unpacked=false)条目。
 *
 * asar 文件格式(最小知识):
 *   [uint32 = 4][uint32 headerPickleSize][header pickle: uint32 payload 长][uint32 JSON 长][JSON][padding]
 * 文件数据从 `8 + headerPickleSize` 开始,每个条目的 `offset` 相对该起点。
 */

import fs from 'node:fs'
import path from 'node:path'

/**
 * 打开一个 asar 文件并读出目录表。
 * @param {string} asarPath - app.asar 路径。
 * @returns {{fd:number, dataStart:number, files:Map<string,{offset:number,size:number,unpacked:boolean}>, header:object}}
 *   目录表 key 统一为正斜杠相对路径(不带开头的 `/`)。
 * @throws {Error} 头部尺寸异常 / 不是合法 asar 时抛错。
 */
export function openAsar(asarPath) {
  const fd = fs.openSync(String(asarPath), 'r')
  try {
    const head = Buffer.alloc(8)
    fs.readSync(fd, head, 0, 8, 0)
    if (head.readUInt32LE(0) !== 4) throw new Error('不是 asar 文件(头部 magic 不是 4)')
    const headerPickleSize = head.readUInt32LE(4)
    if (!headerPickleSize || headerPickleSize > 128 * 1024 * 1024) throw new Error(`asar 头部尺寸异常: ${headerPickleSize}`)
    const headerBuf = Buffer.alloc(headerPickleSize)
    fs.readSync(fd, headerBuf, 0, headerPickleSize, 8)
    const jsonLen = headerBuf.readUInt32LE(4)
    if (jsonLen <= 0 || jsonLen > headerPickleSize) throw new Error(`asar 目录表长度异常: ${jsonLen}`)
    const header = JSON.parse(headerBuf.subarray(8, 8 + jsonLen).toString('utf8'))
    const dataStart = 8 + headerPickleSize
    const files = new Map()
    const walk = (node, prefix) => {
      const children = (node && node.files) || {}
      for (const [name, info] of Object.entries(children)) {
        if (!info || typeof info !== 'object') continue
        const full = prefix === '' ? name : `${prefix}/${name}`
        if (info.files) { walk(info, full); continue }
        files.set(full, {
          offset: Number(info.offset),
          size: Number(info.size),
          unpacked: info.unpacked === true,
        })
      }
    }
    walk(header, '')
    return { fd, dataStart, files, header }
  } catch (error) {
    try { fs.closeSync(fd) } catch { /* ignore */ }
    throw error
  }
}

/**
 * 读 asar 里的一个文本条目(大小写/斜杠差异有兜底)。
 * @param {object} asar - `openAsar()` 的返回值。
 * @param {string} innerPath - asar 内相对路径。
 * @returns {string|undefined} 条目内容;不存在或 unpacked 时 undefined。
 */
export function readAsarFile(asar, innerPath) {
  const key = String(innerPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!asar || !(asar.files instanceof Map)) return undefined
  let info = asar.files.get(key)
  if (!info) {
    const lower = key.toLowerCase()
    for (const k of asar.files.keys()) {
      if (k.toLowerCase() === lower) { info = asar.files.get(k); break }
    }
  }
  if (!info) return undefined
  if (info.unpacked) throw new Error(`文件是 unpacked 条目,本读取器不处理: ${key}`)
  const buf = Buffer.alloc(info.size)
  fs.readSync(asar.fd, buf, 0, info.size, asar.dataStart + info.offset)
  return buf.toString('utf8')
}

/** 关闭 asar 句柄(幂等;失败不抛)。 */
export function closeAsar(asar) {
  if (!asar || typeof asar.fd !== 'number') return
  try { fs.closeSync(asar.fd) } catch { /* ignore */ }
}

/** 一个路径看起来像 asar 文件(存在且以 .asar 结尾;不解析内容)。 */
export function looksLikeAsarFile(candidate) {
  try {
    if (!fs.statSync(candidate).isFile()) return false
    return /\.asar$/i.test(String(candidate))
  } catch { return false }
}

/**
 * 当前进程所在宿主的 app.asar:`DSH_INSTALL_DIR` 形如 `<app>/resources/app.asar/dsh/node_modules/<pkg>`。
 * 这是**正在运行**的那一份;开发构建(如 `F:/AI/dsh/dsh-desktop`)可能比它旧,拿旧构建做契约
 * 对比会给出假 OK,所以运行中宿主排在开发构建之前。
 * @param {object} environment - 环境变量对象。
 * @returns {string} 推出的 asar 路径;推不出返回 `''`(存在性由调用方判断)。
 */
export function runningHostAsar(environment) {
  const dir = String((environment || process.env).DSH_INSTALL_DIR || '').replace(/\\/g, '/')
  const index = dir.indexOf('/resources/app.asar')
  return index < 0 ? '' : `${dir.slice(0, index)}/resources/app.asar`
}

/**
 * 找宿主 app.asar:**`--app` 显式值 / `DSH_APP_ASAR` 环境变量优先**,再退回本机候选路径
 * (运行中宿主 → 安装目录 → 开发构建)。
 * @param {string} [explicit] - 显式传入的 asar 路径(最高优先)。
 * @param {object} [env] - 环境变量对象(默认 `process.env`,便于测试注入)。
 * @returns {string} 存在的 asar 路径;找不到返回 `''`。
 */
export function findHostAsar(explicit, env) {
  const environment = env || process.env
  const candidates = [
    String(explicit || ''),
    String(environment.DSH_APP_ASAR || ''),
    runningHostAsar(environment),
    path.join(environment.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'),
    path.join(environment.PROGRAMFILES || '', 'DeepSeek Harness', 'resources', 'app.asar'),
    path.join(environment['PROGRAMFILES(X86)'] || '', 'DeepSeek Harness', 'resources', 'app.asar'),
    'F:/AI/dsh/dsh-desktop/resources/app.asar',
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    if (fs.existsSync(candidate)) return candidate
  }
  return ''
}
