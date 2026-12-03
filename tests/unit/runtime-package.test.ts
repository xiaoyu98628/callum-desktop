import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveRuntimeDirectory } from '../../src/main/backend/runtime-assets.ts'
import { record, string } from '../../src/shared/validation.ts'

test(
  '运行时包拒绝错误平台、过期报告、未通过的管道用例及归档替换',
  {
    skip: process.platform !== 'darwin' && process.platform !== 'win32',
  },
  async () => {
    const root = fileURLToPath(new URL('../../', import.meta.url))
    const runtime = resolveRuntimeDirectory(join(root, 'resources'))
    const manifest = record(JSON.parse(await readFile(join(runtime, 'manifest.json'), 'utf8')))
    const python = join(runtime, string(record(manifest.python).path))
    const { stderr } = await promisify(execFile)(
      python,
      [
        '-B',
        '-m',
        'unittest',
        'discover',
        '-s',
        join(root, 'tests/runtime-package'),
        '-p',
        'test_*.py',
      ],
      { cwd: root, timeout: 30_000, maxBuffer: 1024 * 1024 },
    )
    assert.match(stderr, /\bOK\b/)
  },
)
