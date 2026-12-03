import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { RpcClient } from '../src/main/backend/rpc-client.ts'
import { array, byteBoundedArray, record, string } from '../src/shared/validation.ts'

export async function fileSHA256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

const cases = [
  {
    name: 'exec_file_sync',
    body: `assert.equal(cp.execFileSync(process.execPath, ['-e', "process.stdout.write('child-ok')"], {encoding: 'utf8', timeout: 5000, windowsHide: true}), 'child-ok'); done()`,
  },
  {
    name: 'spawn',
    body: `const child = cp.spawn(process.execPath, ['-e', "process.stdout.write('out');process.stderr.write('err')"], {windowsHide: true}); let out = '', err = ''; child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b); child.on('error', e => {throw e}); child.on('close', (code, signal) => {assert.equal(code, 0);assert.equal(signal, null);assert.equal(out, 'out');assert.equal(err, 'err');done()})`,
  },
  {
    name: 'fork',
    body: `let received = false; const child = cp.fork('child.cjs', [], {execArgv: [], stdio: ['ignore','pipe','pipe','ipc'], windowsHide: true}); child.on('error', e => {throw e}); child.on('message', m => {assert.equal(m, 'child-ok');received = true}); child.on('close', (code, signal) => {assert.equal(code, 0);assert.equal(signal, null);assert.equal(received, true);done()})`,
  },
] as const

interface VerifyInput {
  backend: string
  runtimeDirectory: string
  node: string
  report: string
  timeoutMs?: number
}

/** 只处理本工具创建的临时副本，不跟随符号链接，也不改变原资源目录权限。 */
async function writableTemporary(path: string): Promise<void> {
  const info = await lstat(path)
  if (info.isSymbolicLink()) return
  if (info.isDirectory()) {
    await chmod(path, 0o700)
    for (const name of await readdir(path)) await writableTemporary(join(path, name))
  } else if (info.isFile()) {
    await chmod(path, info.mode & 0o111 ? 0o700 : 0o600)
  }
}

/** 使用临时副本及受控模型走 Callum 工具链，不读取日常会话或保存 API Key。 */
export async function verifyNodeAppContainer(input: VerifyInput): Promise<void> {
  if (!['win32', 'darwin'].includes(process.platform)) throw new Error('验证只支持 Windows/macOS')
  for (const path of [input.backend, input.runtimeDirectory, input.node, input.report]) {
    if (!isAbsolute(path)) throw new Error('验证路径必须是绝对路径')
  }
  try {
    await lstat(input.report)
    throw new Error('报告已存在，请使用新的输出路径')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  const timeoutMs = input.timeoutMs ?? 60_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000)
    throw new Error('验证超时应在 1～120000 毫秒之间')
  const nodeHash = await fileSHA256(input.node)
  const backendHash = await fileSHA256(input.backend)
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'callum-node-probe-')))
  let client: RpcClient | undefined
  let activeRun: string | undefined
  let server: ReturnType<typeof createServer> | undefined
  let originalError: unknown
  let reportData: Record<string, unknown> | undefined
  const failures: unknown[] = []
  let retainTemporary = false
  let submitted = false
  let disconnected: Error | undefined
  const runs = new Map<string, Record<string, unknown>>()
  try {
    const runtime = join(temporary, 'runtimes')
    const manifestPath = join(runtime, 'manifest.json')
    const manifest = record(
      JSON.parse(await readFile(join(input.runtimeDirectory, 'manifest.json'), 'utf8')),
    )
    assert.equal(manifest.format_version, 3)
    assert.equal(manifest.platform, process.platform === 'win32' ? 'windows' : 'darwin')
    assert.equal(manifest.arch, process.arch === 'x64' ? 'amd64' : process.arch)
    const nodePath = string(record(manifest.node).path)
    if (isAbsolute(nodePath) || nodePath.split('/').includes('..') || /[\\:]/.test(nodePath))
      throw new Error('运行时 Node 路径无效')
    await cp(input.runtimeDirectory, runtime, { recursive: true, verbatimSymlinks: true })
    await writableTemporary(runtime)
    const installedNode = join(runtime, nodePath)
    await copyFile(input.node, installedNode)
    assert.equal(await fileSHA256(installedNode), nodeHash, '复制时 Node 内容发生变化')
    let replaced = false
    const files = byteBoundedArray(manifest.files, record, 8 * 1024 * 1024)
    assert.ok(files.length <= 30_000, '运行时文件数超过 Go 清单边界')
    for (const item of files) {
      if (item.path === nodePath) {
        item.sha256 = nodeHash
        item.size = (await lstat(installedNode)).size
        replaced = true
      }
    }
    assert.ok(replaced, '清单未登记 Node 文件')
    await writeFile(manifestPath, JSON.stringify(manifest))
    const workspace = join(temporary, 'workspace')
    await mkdir(workspace)
    await writeFile(join(workspace, 'child.cjs'), "process.send('child-ok');process.disconnect()")
    const observed = new Map<string, Record<string, unknown>>()
    let serverFailure: Error | undefined
    server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of request) {
          bytes += Buffer.byteLength(chunk)
          if (bytes > 2 * 1024 * 1024) throw new Error('受控模型请求超出验证预算')
          chunks.push(Buffer.from(chunk))
        }
        const wire = record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        const messages = array(wire.messages, record)
        let message: Record<string, unknown> = { role: 'assistant', content: '验证' }
        let reason = 'stop'
        if (Array.isArray(wire.tools) && wire.tools.length > 0) {
          const current = cases.find((item) =>
            messages.some(
              (entry) => entry.role === 'user' && entry.content === `node-probe:${item.name}`,
            ),
          )
          assert.ok(current, '未知验证问题')
          const last = messages.at(-1)
          if (last?.role === 'tool') {
            const envelope = record(JSON.parse(string(last.content)))
            if (envelope.result === null || typeof envelope.result !== 'object')
              retainTemporary = true
            const result = record(envelope.result)
            if (result.cleanup_complete !== true) retainTemporary = true
            assert.equal(envelope.error, undefined, 'Callum 返回工具错误')
            assert.equal(result.exit_code, 0, 'Node 子进程失败')
            assert.equal(result.cleanup_complete, true, 'Callum 未完整回收进程')
            assert.equal(record(result.execution_boundary).sandboxed, true, '验证未进入系统沙箱')
            assert.equal(record(result.execution_boundary).escalated, false)
            const stdout = string(record(result.stdout).data)
            const marker = stdout.split(/\r?\n/).find((line) => line.startsWith('node-probe-ok '))
            assert.ok(marker, '子进程或 IPC 未完成')
            observed.set(current.name, record(JSON.parse(marker.slice('node-probe-ok '.length))))
            message.content = 'node-probe-completed'
          } else {
            const code = `const assert=require('node:assert/strict');const cp=require('node:child_process');const done=()=>console.log('node-probe-ok '+JSON.stringify({node:process.version,uv:process.versions.uv}));${current.body}`
            message = {
              role: 'assistant',
              tool_calls: [
                {
                  id: `probe-${current.name}`,
                  type: 'function',
                  function: {
                    name: 'run_command',
                    arguments: JSON.stringify({ command: ['node', '-e', code], cwd: workspace }),
                  },
                },
              ],
            }
            reason = 'tool_calls'
          }
        }
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: reason }] }))
      })().catch((error: unknown) => {
        serverFailure = error instanceof Error ? error : new Error(String(error))
        if (!response.headersSent) response.writeHead(500)
        if (!response.destroyed)
          response.end(JSON.stringify({ error: { message: '验证断言失败' } }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject)
      server!.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    client = new RpcClient(
      input.backend,
      ['--data-dir', join(temporary, 'data'), '--runtime-dir', runtime],
      (method, value) => {
        if (method === 'approval.requested')
          serverFailure = new Error('验证命令需要审批，未自动扩大权限')
        if (method === 'run.completed' || method === 'run.failed' || method === 'run.cancelled') {
          const event = record(value)
          runs.set(string(event.run_id), record(event.run))
        }
      },
      (error) => {
        disconnected = error
      },
      process.platform === 'win32' ? 135_000 : 45_000,
    )
    await client.ready
    const provider = record(
      await client.request('provider.create', {
        name: 'Node 本地验证',
        protocol: 'chatcompletions',
        base_url: `http://127.0.0.1:${address.port}/v1`,
      }),
    )
    const model = record(
      await client.request('model.create', {
        provider_id: provider.id,
        display_name: 'Node 验证模型',
        remote_model_id: 'controlled',
        enabled: true,
        model_type: ['text'],
        context_window: 1_000_000,
      }),
    )
    for (const item of cases) {
      submitted = true
      const accepted = record(
        await client.request('conversation.send', {
          model_id: model.id,
          stream: false,
          content: [{ type: 'text', text: `node-probe:${item.name}` }],
        }),
      )
      activeRun = string(accepted.run_id)
      const deadline = Date.now() + timeoutMs
      while (!runs.has(activeRun)) {
        if (serverFailure) throw serverFailure
        if (disconnected) throw disconnected
        if (Date.now() >= deadline) throw new Error(`Node ${item.name} 超时，未生成通过报告`)
        await delay(50)
      }
      assert.equal(runs.get(activeRun)?.status, 'completed', `Node ${item.name} 执行未完成`)
      assert.ok(observed.has(item.name), `Node ${item.name} 未返回工具结果`)
      activeRun = undefined
      console.log(`通过 ${item.name}`)
    }
    assert.equal(await fileSHA256(installedNode), nodeHash, '验证期间 Node 内容发生变化')
    assert.equal(await fileSHA256(input.backend), backendHash, '验证期间后端内容发生变化')
    reportData = {
      format_version: 1,
      platform: process.platform,
      arch: process.arch,
      node_sha256: nodeHash,
      backend_sha256: backendHash,
      runtime_manifest_sha256: await fileSHA256(manifestPath),
      verified_at: new Date().toISOString(),
      node_version: observed.get('spawn')?.node,
      libuv_version: observed.get('spawn')?.uv,
      tests: cases.map((item) => ({ name: item.name, status: 'passed', sandboxed: true })),
    }
  } catch (error) {
    originalError = error
    // 已提交执行的失败保留本次数据与恢复记录，不用删除临时目录掩盖未知清理状态。
    retainTemporary = retainTemporary || submitted
  } finally {
    if (client && activeRun) {
      try {
        await client.request('run.cancel', { run_id: activeRun })
        const deadline = Date.now() + 45_000
        while (!runs.has(activeRun)) {
          if (disconnected || Date.now() >= deadline) {
            retainTemporary = true
            failures.push(new Error('取消后未确认运行终态'))
            break
          }
          await delay(50)
        }
      } catch (error) {
        retainTemporary = true
        failures.push(error)
      }
    }
    try {
      await client?.close()
    } catch (error) {
      retainTemporary = true
      failures.push(error)
    }
    try {
      if (server?.listening) {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve())),
        )
      }
    } catch (error) {
      failures.push(error)
    }
    if (retainTemporary) {
      failures.push(new Error(`验证临时目录保留用于恢复：${temporary}`))
    } else {
      try {
        await writableTemporary(temporary)
        await rm(temporary, { recursive: true, force: true })
      } catch (error) {
        failures.push(error)
      }
    }
  }
  if (originalError || failures.length)
    throw new AggregateError([originalError, ...failures].filter(Boolean), 'Node 沙箱验证失败')
  assert.ok(reportData)
  await mkdir(dirname(input.report), { recursive: true })
  await writeFile(input.report, JSON.stringify(reportData, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const values = new Map<string, string>()
    for (let i = 2; i < process.argv.length; i += 2) {
      const key = process.argv[i],
        value = process.argv[i + 1]
      if (
        !key ||
        !['--backend', '--runtime-dir', '--node', '--report', '--timeout-ms'].includes(key) ||
        !value ||
        values.has(key)
      )
        throw new Error('参数应为 --backend、--runtime-dir、--node、--report 及可选 --timeout-ms')
      values.set(key, value)
    }
    await verifyNodeAppContainer({
      backend: values.get('--backend') ?? '',
      runtimeDirectory: values.get('--runtime-dir') ?? '',
      node: values.get('--node') ?? '',
      report: values.get('--report') ?? '',
      ...(values.has('--timeout-ms') ? { timeoutMs: Number(values.get('--timeout-ms')) } : {}),
    })
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}
