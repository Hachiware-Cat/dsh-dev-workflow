/**
 * project-kind.js 单测:纯读启发式,不连宿主。
 *
 * 口径(0.3.3 阶段1「一句话开工」):
 *   · 空目录/目录不存在/读失败 → new(evidence 空,绝不抛);
 *   · 命中任一标记(AGENTS.md / README.md / src / .git / docs/workflow …)→ existing,
 *     evidence 按固定顺序列出命中的标记名。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { detectProjectKind, PROJECT_KIND_MARKERS } from '../lib/project-kind.js'

/** 建一个临时目录,跑完删掉。 */
function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshwf-kind-'))
  try {
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('detectProjectKind:空目录 → new,evidence 空,root 原样带回', () => {
  withTempDir((dir) => {
    const r = detectProjectKind(dir)
    assert.equal(r.kind, 'new')
    assert.deepEqual(r.evidence, [])
    assert.equal(r.root, dir)
  })
})

test('detectProjectKind:目录不存在 / 空串 / null → new,不抛', () => {
  withTempDir((dir) => {
    for (const root of [path.join(dir, 'missing'), '', null, undefined]) {
      const r = detectProjectKind(root)
      assert.equal(r.kind, 'new')
      assert.deepEqual(r.evidence, [])
    }
  })
})

test('detectProjectKind:每个标记命中都判 existing(文件与目录两种形态)', () => {
  for (const marker of PROJECT_KIND_MARKERS) {
    withTempDir((dir) => {
      const target = path.join(dir, marker)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      // .git 也允许是文件;这里统一建目录,再单独验证文件形态(README/AGENTS)。
      fs.mkdirSync(target, { recursive: true })
      const r = detectProjectKind(dir)
      assert.equal(r.kind, 'existing', `标记 ${marker} 应判 existing`)
      assert.ok(r.evidence.includes(marker), `evidence 应包含 ${marker}`)
    })
  }
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# x', 'utf8')
    fs.writeFileSync(path.join(dir, 'README.md'), '# y', 'utf8')
    const r = detectProjectKind(dir)
    assert.equal(r.kind, 'existing')
    assert.deepEqual(r.evidence, ['AGENTS.md', 'README.md'], 'evidence 按固定顺序、不重复')
  })
})

test('detectProjectKind:普通文件/无关文件不算标记 → new', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'hello', 'utf8')
    fs.mkdirSync(path.join(dir, 'components'))
    const r = detectProjectKind(dir)
    assert.equal(r.kind, 'new')
    assert.deepEqual(r.evidence, [])
  })
})

test('detectProjectKind:读失败(非法路径 / 根是文件)→ new,绝不抛', () => {
  // 含 NUL 的路径在 statSync 上必抛(Windows/POSIX 一致);探测必须吞掉并按"不存在"。
  assert.doesNotThrow(() => detectProjectKind('F:/fake/\u0000bad'))
  const r = detectProjectKind('F:/fake/\u0000bad')
  assert.equal(r.kind, 'new')
  assert.deepEqual(r.evidence, [])

  withTempDir((dir) => {
    const file = path.join(dir, 'a-file')
    fs.writeFileSync(file, 'x', 'utf8')
    // 根是文件:拼接出来的子路径 statSync 抛 ENOTDIR → 按不存在处理。
    assert.doesNotThrow(() => detectProjectKind(file))
    assert.equal(detectProjectKind(file).kind, 'new')
  })
})

test('detectProjectKind:docs/workflow 深层目录也能识别', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'docs', 'workflow'), { recursive: true })
    const r = detectProjectKind(dir)
    assert.equal(r.kind, 'existing')
    assert.deepEqual(r.evidence, ['docs/workflow'])
  })
})
