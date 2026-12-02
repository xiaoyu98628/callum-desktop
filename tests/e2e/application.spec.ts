import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { cleanupTestCredentials } from '../helpers/backend.ts'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test as base, expect } from '@playwright/test'
import type { ElectronApplication, Locator, Page } from '@playwright/test'
import { findTestBackend, resourceRoot, seedModel, supportedBackend } from '../helpers/backend'
import { startModelServer } from '../helpers/model-server'
import { createOfficeFixtures } from '../helpers/office-fixtures'
import { ChatService } from '../../src/main/backend/chat-service'
import {
  MARKDOWN_CODE,
  MARKDOWN_CODE_START,
  MARKDOWN_DENSE_PATH,
  MARKDOWN_END,
  MARKDOWN_START,
  MARKDOWN_UNSAFE,
} from '../helpers/markdown-fixture'
import { IPC_CHANNELS } from '../../src/shared/ipc-channels'
import type { ChatResult, SendMessageInput, SendMessageResult } from '../../src/shared/chat'
import type { ServiceState } from '../../src/shared/desktop-api'

// Windows 的应用参数不能保留被批处理或启动器误解释的末尾反斜杠。
const projectRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)))
const startupFixtureTimeoutMs = process.platform === 'win32' ? 300_000 : 90_000
const startupReadyTimeoutMs = process.platform === 'win32' ? 275_000 : 60_000

async function interruptTestBackend(desktop: ElectronApplication): Promise<void> {
  const main = await desktop.evaluate(({ app }) => ({
    pid: process.pid,
    profile: app.getPath('userData'),
  }))
  process.kill(await findTestBackend(main.pid, main.profile), 'SIGKILL')
}

const test = base.extend<{
  desktop: ElectronApplication
  profile: string
  withModel: boolean
  withEndpoint: boolean
  imageInput: boolean
  blockServiceStartup: boolean
  startupBlocker: ChatService | null
  approvalPolicy: 'on-request' | 'always'
  modelEndpoint: Awaited<ReturnType<typeof startModelServer>> | null
}>({
  withModel: [false, { option: true }],
  withEndpoint: [false, { option: true }],
  imageInput: [false, { option: true }],
  blockServiceStartup: [false, { option: true }],
  approvalPolicy: ['on-request', { option: true }],
  profile: async ({ playwright }, use) => {
    void playwright
    const profile = await mkdtemp(join(tmpdir(), 'callum-desktop-e2e-'))
    try {
      await use(profile)
    } finally {
      await cleanupTestCredentials(profile)
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  },
  modelEndpoint: async ({ withModel, withEndpoint, profile, approvalPolicy, imageInput }, use) => {
    if (!withModel && !withEndpoint) {
      await use(null)
      return
    }
    const file = join(profile, 'fixture.txt')
    await writeFile(file, 'controlled-file', { mode: 0o600 })
    const endpoint = await startModelServer(file, 'fixture-ui-key')
    try {
      if (withModel) await seedModel(profile, endpoint.baseUrl, approvalPolicy, imageInput)
      await use(endpoint)
    } finally {
      await endpoint.close()
    }
  },
  startupBlocker: [
    async ({ blockServiceStartup, profile, modelEndpoint }, use) => {
      void modelEndpoint
      if (!blockServiceStartup) {
        await use(null)
        return
      }
      const service = new ChatService(join(profile, 'backend'), resourceRoot)
      try {
        await service.overview(0)
        await use(service)
      } finally {
        await service.close()
      }
    },
    { timeout: startupFixtureTimeoutMs },
  ],
  desktop: [
    async ({ playwright, profile, modelEndpoint, startupBlocker }, use) => {
      void modelEndpoint
      void startupBlocker
      let application: ElectronApplication | undefined
      let closed = false
      try {
        application = await playwright._electron.launch({
          args: [projectRoot],
          env: {
            ...process.env,
            CALLUM_USER_DATA_DIR: profile,
            CALLUM_TEST_BACKGROUND: '1',
            // 桌面回归必须启动仓库中的随附程序，即使开发者设置了联调覆盖路径。
            CALLUM_BACKEND_EXECUTABLE: '',
          },
        })
        application.on('close', () => {
          closed = true
        })
        // 元素获得 DOM 焦点不应激活原生窗口；后台回归保持窗口隐藏。
        await expect
          .poll(() =>
            application!.evaluate(({ BrowserWindow }) =>
              BrowserWindow.getAllWindows().some(
                (window) => window.isVisible() || window.isFocused(),
              ),
            ),
          )
          .toBe(false)
        // 首次隔离配置需要安装完整随附资源，先等待真实启动结束，再验证业务页面。
        // 启动失败测试保留失败状态，仍由用例检查原因与重试行为。
        await waitForCallumReady(await application.firstWindow(), true)
        await use(application)
      } finally {
        if (!closed) await application?.close()
      }
    },
    { timeout: startupFixtureTimeoutMs },
  ],
})

// 在声明阶段跳过非目标平台，避免为跳过的用例创建无须运行的应用资源。
const testOnMacOS = process.platform === 'darwin' ? test : test.skip
const testOnWindows = process.platform === 'win32' ? test : test.skip

/** 首次安装使用独立的就绪预算，服务结束启动后再执行界面断言。 */
async function waitForCallumReady(page: Page, allowStartupFailure = false): Promise<void> {
  let state: ServiceState | undefined
  await expect
    .poll(
      async () => {
        state = await page.evaluate(() => window.callum?.getServiceState())
        return state?.status ?? 'starting'
      },
      { message: '等待 Callum 服务结束启动', timeout: startupReadyTimeoutMs },
    )
    .not.toBe('starting')
  if (state?.status === 'ready' || (allowStartupFailure && state?.status === 'startup-failed'))
    return
  if (state && 'error' in state) throw new Error(state.error)
  throw new Error('Callum 在服务就绪前开始关闭。')
}

async function prepareManualCompaction(page: Page, title: string, turns = 6) {
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled()
  const overview = await page.evaluate(() => window.callum.getChatOverview(0))
  if (!overview.ok || !overview.value.models[0]) throw new Error('压缩测试模型不存在')
  const modelId = overview.value.models[0].id
  let conversationId: string | null = null
  for (let index = 0; index < turns; index++) {
    const accepted: ChatResult<SendMessageResult> = await page.evaluate(
      (input: SendMessageInput) => window.callum.sendMessage(input),
      {
        conversationId,
        modelId,
        text: `历史第 ${index} 轮 ` + '保留已经确认的事实、约束与决定。'.repeat(120),
      },
    )
    if (!accepted.ok) throw new Error(accepted.error)
    conversationId = accepted.value.conversationId
    await expect
      .poll(async () => {
        const detail = await page.evaluate(
          (id) => window.callum.getConversation(id),
          accepted.value.conversationId,
        )
        return detail.ok && detail.value.runs.find((run) => run.id === accepted.value.runId)?.status
      })
      .toBe('completed')
  }
  if (!conversationId) throw new Error('未创建压缩测试对话')
  await page.evaluate(
    ({ conversationId, title }) => window.callum.renameConversation(conversationId, title),
    { conversationId, title },
  )
  await page
    .getByRole('region', { name: '最近', exact: true })
    .getByRole('button', { name: title, exact: true })
    .click()
  await expect(page.getByRole('article', { name: '你的消息', exact: true })).toHaveCount(turns)
  return { conversationId, modelId }
}

test('发布页面通过受限桥接读取真实应用信息', async ({ desktop }) => {
  test.setTimeout(75_000)
  const page = await desktop.firstWindow()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await expect(page.getByRole('heading', { name: '开始一段新对话', exact: true })).toBeVisible({
    timeout: 50_000,
  })
  await expect(page.getByText('v0.1.0', { exact: true })).toBeVisible()
  expect(page.url()).toBe('callum://app/')
  const bridge = await page.evaluate(async () => ({
    hasNode: 'process' in window || 'require' in window,
    methods: Object.keys(window.callum),
    info: await window.callum.getAppInfo(),
  }))
  expect(bridge.hasNode).toBe(false)
  expect(bridge.methods).toEqual([
    'getAppInfo',
    'getServiceState',
    'retryServiceStart',
    'onServiceState',
    'copyCode',
    'copyMessage',
    'openWebLink',
    'getModelCatalog',
    'mcp',
    'getGeneralSettings',
    'updateGeneralSettings',
    'getExecutionSettings',
    'updateExecutionSettings',
    'saveModelProvider',
    'deleteModelProvider',
    'saveModel',
    'setModelEnabled',
    'deleteModel',
    'getChatOverview',
    'getContextUsage',
    'listSkills',
    'getConversation',
    'chooseWorkspaceDirectories',
    'discardWorkspaceDirectories',
    'listWorkspaces',
    'getWorkspaceConversations',
    'createWorkspace',
    'updateWorkspace',
    'deleteWorkspace',
    'setWorkspacePinned',
    'setWorkspaceArchived',
    'listArchivedWorkspaces',
    'renameConversation',
    'moveConversation',
    'deleteConversation',
    'setConversationPinned',
    'setConversationArchived',
    'listArchivedConversations',
    'getConversationHistory',
    'listRunSteps',
    'getStepPreview',
    'getStepDetails',
    'getStepReasoning',
    'previewAttachment',
    'saveAttachment',
    'previewDraftAttachment',
    'listFollowUps',
    'addFollowUp',
    'changeFollowUp',
    'startFollowUp',
    'sendMessage',
    'continueConversation',
    'compactConversation',
    'resendMessage',
    'cancelRun',
    'submitUserInput',
    'decideApproval',
    'listDirectoryGrants',
    'revokeDirectoryGrant',
    'onChatEvent',
  ])
  expect(bridge.info.name).toBe('Callum')
  expect(bridge.info.version).toBe('0.1.0')
  expect(bridge.info.homeDirectory).toBe(await desktop.evaluate(({ app }) => app.getPath('home')))
  expect(await page.evaluate(() => window.callum.getServiceState())).toEqual({ status: 'ready' })
  expect(await desktop.evaluate(({ app }) => app.getPath('userData'))).toContain(
    'callum-desktop-e2e-',
  )
  // 显式隔离配置必须同时约束 Go 服务，不能因默认目录变更访问真实 ~/.callum。
  const catalog = await page.evaluate(() => window.callum.getModelCatalog())
  expect(catalog.ok).toBe(true)
  const main = await desktop.evaluate(({ app }) => ({
    pid: process.pid,
    profile: app.getPath('userData'),
  }))
  expect(await findTestBackend(main.pid, main.profile)).toBeGreaterThan(0)
  expect(errors).toEqual([])
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).not.toHaveClass(/dark/)
  await page.screenshot({ path: '.artifacts/screenshots/conversation.png' })
})

test.describe('服务生命周期页面', () => {
  test.use({ withModel: true })

  test('启动等待显示整页 loading，就绪后自动进入对话并保留状态', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled()
    // 替代生命周期快照，业务查询仍通过实际 IPC 和 Go 服务。
    await desktop.evaluate(({ ipcMain }, channel) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => ({ status: 'starting' }))
    }, IPC_CHANNELS.getServiceState)
    await page.reload()
    await expect(page.getByRole('heading', { name: '正在加载 Callum…', exact: true })).toBeVisible()
    await expect(page.getByRole('status')).toContainText('正在准备你的工作空间')
    await expect(page.locator('#app-sidebar')).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveCount(0)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await page.screenshot({ path: '.artifacts/screenshots/app-loading-light.png' })
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
    await desktop.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(900, 640)
    })
    await expect(page.locator('html')).toHaveClass(/dark/)
    const spinner = page.getByRole('status').locator('svg').last()
    expect(await spinner.evaluate((element) => getComputedStyle(element).animationName)).toBe(
      'none',
    )
    await page.screenshot({ path: '.artifacts/screenshots/app-loading-dark-compact.png' })
    await desktop.evaluate(({ BrowserWindow }, channel) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send(channel, { status: 'ready' })
    }, IPC_CHANNELS.serviceState)
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('切换页面保留的草稿')
    await desktop.evaluate(({ BrowserWindow }, channel) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send(channel, { status: 'closing' })
    }, IPC_CHANNELS.serviceState)
    await expect(page.getByRole('heading', { name: '正在关闭…', exact: true })).toBeVisible()
    await expect(input).toHaveCount(0)
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button')).toHaveCount(0)
    await desktop.evaluate(({ BrowserWindow }, channel) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send(channel, { status: 'ready' })
    }, IPC_CHANNELS.serviceState)
    await expect(input).toHaveValue('切换页面保留的草稿')
  })

  test('迟到的启动快照不能覆盖较新的关闭通知', async ({ desktop }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    await waitForCallumReady(page)
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled()
    await desktop.evaluate(({ ipcMain }, channel) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(
        channel,
        () =>
          new Promise((resolve) => {
            Reflect.set(globalThis, 'releaseServiceState', () => resolve({ status: 'starting' }))
          }),
      )
    }, IPC_CHANNELS.getServiceState)
    await page.reload()
    await expect
      .poll(() => desktop.evaluate(() => typeof Reflect.get(globalThis, 'releaseServiceState')))
      .toBe('function')
    await desktop.evaluate(({ BrowserWindow }, channel) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send(channel, { status: 'closing' })
    }, IPC_CHANNELS.serviceState)
    await expect(page.getByRole('heading', { name: '正在关闭…', exact: true })).toBeVisible()
    await desktop.evaluate(() => Reflect.get(globalThis, 'releaseServiceState')())
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }),
    )
    await expect
      .poll(() => page.evaluate(() => document.querySelector('h1')?.textContent?.trim()))
      .toBe('正在关闭…')
    await expect(page.locator('#app-sidebar')).toHaveCount(0)
  })

  test('实际退出服务时以整页 loading 替换主界面', async ({ desktop }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    await waitForCallumReady(page)
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await desktop.evaluate(({ app }) => {
      // 保留窗口以观察实际关闭流程结束后的界面，不替代服务关闭逻辑。
      const holdQuit = (event: { preventDefault(): void }): void => event.preventDefault()
      app.on('before-quit', holdQuit)
      Reflect.set(globalThis, 'releaseLoadingQuit', () =>
        app.removeListener('before-quit', holdQuit),
      )
      app.quit()
    })
    try {
      await expect(page.getByRole('heading', { name: '正在关闭…', exact: true })).toBeVisible()
      await expect(page.locator('#app-sidebar')).toHaveCount(0)
      await expect(page.getByRole('heading', { name: '设置', exact: true })).toHaveCount(0)
      await expect(page.getByRole('alert')).toHaveCount(0)
      expect(await page.evaluate(() => window.callum.getServiceState())).toEqual({
        status: 'closing',
      })
      await page.screenshot({ path: '.artifacts/screenshots/app-closing.png' })
    } finally {
      await desktop.evaluate(() => Reflect.get(globalThis, 'releaseLoadingQuit')())
    }
  })
})

test.describe('启动失败页面与重试', () => {
  test.use({ withModel: true, blockServiceStartup: true })

  test('真实启动失败显示原因，重试再次失败后可恢复，初始数据重新加载', async ({
    desktop,
    startupBlocker,
    modelEndpoint,
  }) => {
    const page = await desktop.firstWindow()
    if (!startupBlocker) throw new Error('启动占用服务不存在')
    await startupBlocker.createWorkspace({ name: '重试后读取的项目', rootPath: '' })
    const heading = page.getByRole('heading', { name: 'Callum 启动失败', exact: true })
    const retry = page.getByRole('button', { name: '重试启动', exact: true })
    await expect(heading).toBeVisible()
    await test.step(
      '启动等待立即报告数据目录占用',
      async () => {
        await expect(waitForCallumReady(page)).rejects.toThrow('该数据目录已有运行中的 Callum 服务')
      },
      { timeout: 2_000 },
    )
    await expect(page.getByRole('alert')).toContainText('该数据目录已有运行中的 Callum 服务')
    await expect(retry).toBeFocused()
    await expect(page.locator('#app-sidebar')).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '设置', exact: true })).toHaveCount(0)
    await page.screenshot({ path: '.artifacts/screenshots/app-startup-failure-light.png' })
    await page.evaluate(() => {
      const states: string[] = []
      Reflect.set(window, 'startupStates', states)
      window.callum.onServiceState((state) => states.push(state.status))
    })
    await retry.press('Enter')
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, 'startupStates')))
      .toEqual(['starting', 'startup-failed'])
    await expect(heading).toBeVisible()
    await expect(retry).toBeFocused()
    await expect(page.getByRole('alert')).toContainText('该数据目录已有运行中的 Callum 服务')
    expect(modelEndpoint?.requests).toHaveLength(0)
    await page.emulateMedia({ colorScheme: 'dark' })
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(900, 640),
    )
    await page.screenshot({ path: '.artifacts/screenshots/app-startup-failure-dark-compact.png' })
    await startupBlocker.close()
    await retry.press('Enter')
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await expect(page.getByRole('button', { name: '重试后读取的项目', exact: true })).toBeVisible()
    const settings = await page.evaluate(() => window.callum.getExecutionSettings())
    expect(settings.ok).toBe(true)
    await input.fill('启动重试成功')
    await input.press('Enter')
    await expect(page.getByText('你好，这是受控回答。', { exact: true })).toBeVisible()
  })

  test('重复点击只提交一次，重试期间显示 loading，再次失败支持长原因和键盘', async ({
    desktop,
  }) => {
    const page = await desktop.firstWindow()
    const retry = page.getByRole('button', { name: '重试启动', exact: true })
    await expect(retry).toBeFocused()
    await desktop.evaluate(
      ({ ipcMain, BrowserWindow }, channels) => {
        Reflect.set(globalThis, 'startupRetryCalls', 0)
        ipcMain.removeHandler(channels.retryServiceStart)
        ipcMain.handle(channels.retryServiceStart, () => {
          Reflect.set(
            globalThis,
            'startupRetryCalls',
            Number(Reflect.get(globalThis, 'startupRetryCalls')) + 1,
          )
          BrowserWindow.getAllWindows()[0]?.webContents.send(channels.serviceState, {
            status: 'starting',
          })
          return new Promise((resolve) => {
            Reflect.set(globalThis, 'releaseStartupRetry', () => {
              const state = {
                status: 'startup-failed',
                error:
                  '服务启动失败的详细原因。'.repeat(150) +
                  '<script>window.unsafeStartup = true</script>',
              }
              BrowserWindow.getAllWindows()[0]?.webContents.send(channels.serviceState, state)
              resolve({ ok: true, value: state })
            })
          })
        })
      },
      {
        retryServiceStart: IPC_CHANNELS.retryServiceStart,
        serviceState: IPC_CHANNELS.serviceState,
      },
    )
    await retry.evaluate((element) => {
      if (element instanceof HTMLButtonElement) {
        element.click()
        element.click()
      }
    })
    await expect(page.getByRole('heading', { name: '正在加载 Callum…', exact: true })).toBeVisible()
    await expect(page.getByRole('button')).toHaveCount(0)
    expect(await desktop.evaluate(() => Reflect.get(globalThis, 'startupRetryCalls'))).toBe(1)
    await desktop.evaluate(() => Reflect.get(globalThis, 'releaseStartupRetry')())
    await expect(retry).toBeFocused()
    await expect(page.getByRole('alert')).toContainText(
      '<script>window.unsafeStartup = true</script>',
    )
    expect(await page.evaluate(() => Reflect.get(window, 'unsafeStartup'))).toBeUndefined()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(900, 640),
    )
    expect(
      await page.locator('main').evaluate((element) => element.scrollHeight > element.clientHeight),
    ).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
})

test('外观支持持久化及跟随系统，侧栏可收起', async ({ desktop }) => {
  const page = await desktop.firstWindow()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await expect(page.getByRole('heading', { name: '设置', level: 1, exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '外观', level: 2, exact: true })).toBeVisible()
  await page.getByText('深色', { exact: true }).click()
  await expect(page.getByRole('radio', { name: '深色', exact: false })).toBeChecked()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.reload()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.screenshot({ path: '.artifacts/screenshots/settings-dark.png' })
  await page.getByText('跟随系统', { exact: true }).click()
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).not.toHaveClass(/dark/)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.getByRole('button', { name: '收起侧栏' }).click()
  await expect(page.getByRole('button', { name: '展开侧栏' })).toHaveAttribute(
    'aria-expanded',
    'false',
  )
  await page.getByRole('button', { name: '新对话', exact: true }).click()
  await expect(page.getByRole('heading', { name: '开始一段新对话' })).toBeVisible()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await expect(page.getByRole('heading', { name: '设置', level: 1, exact: true })).toBeVisible()
})

test('工作内容为空时不创建记录，设置支持键盘操作和小窗口布局', async ({ desktop }) => {
  const page = await desktop.firstWindow()
  const workspace = page.getByRole('region', { name: '项目', exact: true })
  const conversations = page.getByRole('region', { name: '最近', exact: true })
  await expect(workspace.getByText('暂无项目', { exact: true })).toBeVisible()
  await expect(conversations.getByText('暂无对话', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '添加项目' })).toBeEnabled()
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: '发送消息' })).toBeDisabled()
  await expect(page.getByText('尚未配置可用模型，配置完成后即可开始对话。')).toBeVisible()

  await page.getByRole('button', { name: '设置', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: '设置', level: 1, exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '外观', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await page.getByRole('radio', { name: '跟随系统', exact: false }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('radio', { name: '浅色', exact: false })).toBeChecked()
  await expect(page.locator('html')).not.toHaveClass(/dark/)

  await desktop.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) throw new Error('窗口不存在')
    window.setSize(860, 620)
  })
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(860)
  await expect
    .poll(() =>
      page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
  await expect(page.getByRole('heading', { name: '设置', level: 1, exact: true })).toBeVisible()
  await page.screenshot({ path: '.artifacts/screenshots/settings-compact.png' })
  await page.getByRole('button', { name: '新对话', exact: true }).click()
  await expect(page.getByRole('heading', { name: '开始一段新对话' })).toBeVisible()
  await expect(workspace.getByText('暂无项目', { exact: true })).toBeVisible()
  await expect(conversations.getByText('暂无对话', { exact: true })).toBeVisible()
})

test('发布环境保持隔离、沙箱、CSP 和新窗口限制', async ({ desktop }) => {
  const page = await desktop.firstWindow()
  await expect(page.getByText('v0.1.0', { exact: true })).toBeVisible()
  const sandboxed = await desktop.evaluate(({ app, BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) throw new Error('窗口不存在')
    const pid = window.webContents.getOSProcessId()
    return app.getAppMetrics().find((metric) => metric.pid === pid)?.sandboxed
  })
  // Electron 的 OS 级沙箱指标只在 macOS 和 Windows 提供。
  if (process.platform !== 'linux') expect(sandboxed).toBe(true)
  const policy = await desktop.evaluate(async ({ net }) => {
    const response = await net.fetch('callum://app/')
    return response.headers.get('content-security-policy')
  })
  expect(policy).toContain("connect-src 'none'")
  expect(policy).toContain("worker-src 'self'")
  expect(policy).not.toContain('unsafe-eval')
  await page.evaluate(() => {
    window.open('https://example.com')
  })
  expect(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(
    1,
  )
})

testOnMacOS('macOS 关闭窗口后激活可重新打开，IPC 仍然有效', async ({ desktop }) => {
  const page = await desktop.firstWindow()
  await expect(page.getByText('v0.1.0', { exact: true })).toBeVisible()
  await page.close()
  const nextWindow = desktop.waitForEvent('window')
  await desktop.evaluate(({ app }) => {
    app.emit('activate')
  })
  const reopened = await nextWindow
  await expect(reopened.getByText('v0.1.0', { exact: true })).toBeVisible()
})

test.describe('后续消息', () => {
  test.describe.configure({ timeout: 90_000 })
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的原生服务')

  test('排队、单条引导和自动续发使用实际 Go 服务', async ({ desktop, modelEndpoint }, testInfo) => {
    if (!modelEndpoint) throw new Error('缺少模型模拟端点')
    const page = await desktop.firstWindow()
    async function openGeneral(): Promise<void> {
      await page.getByRole('button', { name: '设置', exact: true }).click({ timeout: 50_000 })
      await page.getByRole('button', { name: '常规', exact: true }).click()
    }
    const readSettings = () => page.evaluate(() => window.callum.getGeneralSettings())
    const legacy = 'callum:follow-up-mode'
    const queueSetting = page.getByRole('radio', { name: '排队', exact: true })
    const steerSetting = page.getByRole('radio', { name: '引导', exact: true })
    await openGeneral()
    await expect(queueSetting).toBeChecked()
    expect(await readSettings()).toEqual({
      ok: true,
      value: { revision: 1, followUpMode: 'queue' },
    })
    await page.evaluate((key) => localStorage.setItem(key, 'steer'), legacy)
    await page.reload()
    await openGeneral()
    await expect(steerSetting).toBeChecked()
    expect(await readSettings()).toEqual({
      ok: true,
      value: { revision: 2, followUpMode: 'steer' },
    })
    expect(await page.evaluate((key) => localStorage.getItem(key), legacy)).toBeNull()

    await page.getByText('排队', { exact: true }).click()
    await expect(queueSetting).toBeChecked()
    expect(await readSettings()).toEqual({
      ok: true,
      value: { revision: 3, followUpMode: 'queue' },
    })
    await page.evaluate((key) => localStorage.setItem(key, 'steer'), legacy)
    await page.reload()
    await openGeneral()
    await expect(queueSetting).toBeChecked()
    expect(await readSettings()).toEqual({
      ok: true,
      value: { revision: 3, followUpMode: 'queue' },
    })
    expect(await page.evaluate((key) => localStorage.getItem(key), legacy)).toBeNull()

    await queueSetting.press('ArrowRight')
    await expect(steerSetting).toBeChecked()
    expect(await readSettings()).toEqual({
      ok: true,
      value: { revision: 4, followUpMode: 'steer' },
    })
    await page.getByRole('button', { name: '新对话', exact: true }).click()

    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await input.fill('详细分析原始问题')
    await input.press('Enter')
    const stop = page.getByRole('button', { name: '停止生成', exact: true })
    await expect(stop).toBeEnabled()
    const overview = page.getByRole('region', { name: '过程概述', exact: true }).first()
    const oldReasoning = '按原要求分析，已收到第一段资料。'
    const oldDraft = '这是切换前已输出的草稿。'
    await expect(overview.getByText(oldReasoning, { exact: true })).toBeVisible()
    await expect(page.getByText(oldDraft, { exact: true })).toBeVisible()
    await expect
      .poll(() =>
        modelEndpoint.requests.some((item) => item.stream && item.text === '详细分析原始问题'),
      )
      .toBe(true)

    const alternate = process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter'
    for (const message of ['把回答改成三条风险', '任务完成后发送', '应从队列删除']) {
      await input.fill(message)
      await input.press(alternate)
      await expect(input).toHaveValue('')
    }
    const openLatest = async (): Promise<void> => {
      const recent = page.getByRole('region', { name: '最近', exact: true })
      await recent.getByRole('button', { name: '详细分析原始问题', exact: true }).click()
    }
    const frame = page.locator('[data-composer-frame]')
    const queue = frame.getByRole('list', { name: '后续消息队列' })
    const first = queue.getByRole('listitem').filter({ hasText: '把回答改成三条风险' })
    await expect(queue.getByRole('listitem')).toHaveCount(3)
    const button = first.getByRole('button', { name: '排队消息操作' })
    await button.press('Enter')
    await expect(page.getByRole('menuitem', { name: '编辑' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toHaveCount(0)
    await queue
      .getByRole('listitem')
      .filter({ hasText: '应从队列删除' })
      .getByRole('button', { name: '删除排队消息' })
      .click()
    await expect(queue.getByRole('listitem')).toHaveCount(2)
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    const position = await frame.boundingBox()
    const controls = await first.getByRole('button', { name: '排队消息操作' }).boundingBox()
    expect(position).not.toBeNull()
    expect(controls).not.toBeNull()
    expect(controls!.x + controls!.width).toBeLessThanOrEqual(position!.x + position!.width)
    await frame.screenshot({ path: testInfo.outputPath('queue-tray.png') })

    await first.getByRole('button', { name: '引导', exact: true }).click()
    const bubble = overview
      .locator('[data-steering-message]')
      .filter({ hasText: '把回答改成三条风险' })
    await expect(first).toHaveCount(0)
    await expect(bubble.locator('[data-user-message-text]')).toHaveText('把回答改成三条风险')
    await expect(bubble.getByRole('status')).toHaveCount(0)
    await bubble.screenshot({ path: testInfo.outputPath('steering-bubble.png') })
    await expect.poll(() => modelEndpoint.cancelled).toBe(1)
    await expect.poll(() => modelEndpoint.requests.filter((item) => item.stream).length).toBe(2)
    await expect(stop).toBeEnabled()
    await expect(overview.getByRole('button', { name: '思考过程', exact: true })).toHaveText(
      '已按引导切换',
    )
    const resumedReasoning = overview.getByText('收到引导，正在核对三条风险。', { exact: true })
    await expect(resumedReasoning).toBeVisible()
    await expect(page.getByText(oldDraft, { exact: true })).toHaveCount(0)
    const oldStep = overview.locator('[data-step-id]').filter({
      has: page.getByRole('button', { name: '思考过程', exact: true }),
    })
    expect(
      await oldStep.evaluate((node) => {
        const bubble = node.parentElement?.querySelector('[data-steering-message]')
        const newReasoning = bubble?.nextElementSibling
        return !!(
          bubble &&
          newReasoning?.textContent?.includes('收到引导，正在核对三条风险。') &&
          node.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING
        )
      }),
    ).toBe(true)
    await overview.getByRole('button', { name: '思考过程', exact: true }).click()
    await expect(overview.getByText(oldReasoning, { exact: true })).toBeVisible()
    await expect(overview.getByText(/执行未完成/)).toHaveCount(0)
    await overview.screenshot({ path: testInfo.outputPath('steering-in-timeline.png') })
    expect(modelEndpoint.requests.filter((item) => item.stream)[1]?.text).toContain(
      '把回答改成三条风险',
    )
    await expect(queue.getByText('任务完成后发送')).toBeVisible()

    await page.reload()
    await openLatest()
    await expect(bubble).toHaveCount(1)
    await expect(bubble.getByRole('status')).toHaveCount(0)
    modelEndpoint.finishSteeredAnswer()
    await expect(
      page.getByText('按引导调整为三条风险：范围、成本、交付。', { exact: true }),
    ).toBeVisible()
    const originalAnswer = page
      .getByRole('article', { name: 'Callum 的回答', exact: true })
      .filter({
        hasText: '按引导调整为三条风险：范围、成本、交付。',
      })
    const toggle = originalAnswer.getByRole('button', { name: '调用过程', exact: true })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(originalAnswer.locator('[data-steering-message]')).toHaveCount(0)
    await toggle.click()
    await expect(originalAnswer.locator('[data-steering-message]')).toHaveCount(1)
    await expect(originalAnswer.locator('[data-steering-message]').getByRole('status')).toHaveCount(
      0,
    )
    await toggle.click()
    await expect(originalAnswer.locator('[data-steering-message]')).toHaveCount(0)
    await expect
      .poll(() => modelEndpoint.requests.filter((item) => item.stream).at(-1)?.text)
      .toBe('任务完成后发送')
    await expect(queue).toHaveCount(0)
    await page.reload()
    await openLatest()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect(originalAnswer.locator('[data-steering-message]')).toHaveCount(1)
    await expect(
      page.getByText('按引导调整为三条风险：范围、成本、交付。', { exact: true }),
    ).toBeVisible()
  })

  test('命令期间发送的引导排在对应回复之前，展开和刷新后顺序一致', async ({
    desktop,
    profile,
  }, testInfo) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const question = '核对目录后告诉我结果'
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await input.fill('边运行命令边接收引导')
    await input.press('Enter')
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    const overview = answer.getByRole('region', { name: '过程概述', exact: true })
    await expect(
      overview.getByRole('button', { name: /工具详情：(正在运行|命令已运行)/ }),
    ).toBeVisible()

    await input.fill(question)
    await input.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
    const bubble = overview.locator('[data-steering-message]')
    await expect(bubble.locator('[data-user-message-text]')).toHaveText(question)
    await expect(bubble.getByRole('status')).toHaveCount(0)
    await writeFile(join(profile, 'release-steering-command'), 'release')

    const result = answer.getByText('按新问题核对完毕，目录可以访问。', { exact: true })
    await expect(result).toBeVisible()
    const toggle = answer.getByRole('button', { name: '调用过程', exact: true })
    const verifyOrder = async (): Promise<void> => {
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await toggle.click()
      await expect(bubble.locator('[data-user-message-text]')).toHaveText(question)
      await expect(bubble.getByRole('status')).toHaveCount(0)
      await expect(overview.getByText('收到问题，我先查看目录。', { exact: true })).toBeVisible()
      await expect(overview.getByRole('button', { name: /工具详情：已查看目录/ })).toBeVisible()
      expect(
        await overview.evaluate((section) => {
          const rows = [...section.querySelectorAll('.activity-rows > *')]
          const before = rows.findIndex((row) =>
            row.querySelector('[aria-label^="工具详情：已在 "], [aria-label^="工具详情：已运行"]'),
          )
          const questionRow = rows.findIndex((row) => row.matches('[data-steering-message]'))
          const skipped = rows.findIndex((row) => row.textContent?.includes('读取文件失败'))
          const commentary = rows.findIndex((row) =>
            row.textContent?.includes('收到问题，我先查看目录。'),
          )
          const directory = rows.findIndex((row) =>
            row.querySelector('[aria-label^="工具详情：已查看目录"]'),
          )
          return (
            before >= 0 &&
            before < questionRow &&
            questionRow < skipped &&
            skipped < commentary &&
            commentary < directory
          )
        }),
      ).toBe(true)
      expect(
        await result.evaluate((message) => {
          const question = message.closest('article')?.querySelector('[data-steering-message]')
          return (
            !!question &&
            !!(question.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING)
          )
        }),
      ).toBe(true)
    }
    await verifyOrder()
    await answer.screenshot({
      path: testInfo.outputPath('question-before-reply.png'),
      animations: 'disabled',
    })
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '边运行命令边接收引导', exact: true })
      .click()
    await expect(result).toBeVisible()
    await verifyOrder()
    const stepId = await overview
      .locator('[data-step-id]')
      .filter({ hasText: '收到问题，我先查看目录。' })
      .getAttribute('data-step-id')
    if (!stepId) throw new Error('缺少过程说明步骤')
    const { preview, wrongRun } = await page.evaluate(async (id) => {
      const listing = await window.callum.getChatOverview(0)
      if (!listing.ok) throw new Error(listing.error)
      const conversationId = listing.value.conversations[0]!.id
      const detail = await window.callum.getConversation(conversationId)
      if (!detail.ok) throw new Error(detail.error)
      const runId = detail.value.runs.at(-1)!.id
      return {
        preview: await window.callum.getStepPreview(conversationId, runId, id),
        wrongRun: await window.callum.getStepPreview(conversationId, id, id),
      }
    }, stepId)
    expect(preview).toMatchObject({ ok: true, value: { text: '收到问题，我先查看目录。' } })
    expect(wrongRun.ok).toBe(false)
  })

  test('模型无法处理引导时提示并退回待发区', async ({ desktop, modelEndpoint }) => {
    if (!modelEndpoint) throw new Error('缺少模型模拟端点')
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '常规', exact: true }).click()
    const steer = page.getByRole('radio', { name: '引导', exact: true })
    await page.getByText('引导', { exact: true }).click()
    await expect(steer).toBeChecked()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('详细分析原始问题')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeEnabled()
    await expect.poll(() => modelEndpoint.requests.some((item) => item.stream)).toBe(true)

    await input.fill('引导失败后保留这条消息')
    const primary = page.locator('[data-composer-primary]')
    await expect(primary).toHaveAccessibleName('引导当前任务')
    await expect(primary.locator('svg.lucide-arrow-up')).toHaveCount(1)
    await primary.click()
    const tray = page.getByRole('region', { name: '后续消息', exact: true })
    await expect(tray.getByRole('alert')).toContainText('消息已退回待发区')
    await expect(tray.getByText('引导失败后保留这条消息', { exact: true })).toBeVisible()
    await expect(page.locator('[data-steering-message]')).toHaveCount(0)
  })

  test('队列编辑回到输入框且旧内容不会随上一轮结束自动发送', async ({ desktop, modelEndpoint }) => {
    if (!modelEndpoint) throw new Error('缺少模型模拟端点')
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const stop = page.getByRole('button', { name: '停止生成', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await input.fill('思考等待')
    await input.press('Enter')
    await expect(stop).toBeEnabled()
    await expect.poll(() => modelEndpoint.requests.some((item) => item.stream)).toBe(true)

    for (const text of ['取出前的队首正文', '其余队列继续发送']) {
      await input.fill(text)
      await input.press('Enter')
      await expect(input).toHaveValue('')
    }
    const queue = page.getByRole('list', { name: '后续消息队列' })
    const first = queue.getByRole('listitem').filter({ hasText: '取出前的队首正文' })
    await input.fill('原先输入框的草稿')
    await first.getByRole('button', { name: '排队消息操作' }).click()
    await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
    await expect(input).toHaveValue('取出前的队首正文')
    await expect(input).toBeFocused()
    await expect(first).toHaveCount(0)
    await input.fill('编辑完成手动发送')

    modelEndpoint.finishStream()
    await expect
      .poll(() =>
        modelEndpoint.requests.some((item) => item.stream && item.text === '其余队列继续发送'),
      )
      .toBe(true)
    await expect(stop).toHaveCount(0)
    await expect(input).toHaveValue('编辑完成手动发送')
    expect(
      modelEndpoint.requests.some(
        (item) => item.text === '取出前的队首正文' || item.text === '编辑完成手动发送',
      ),
    ).toBe(false)

    await input.press('Enter')
    await expect
      .poll(
        () =>
          modelEndpoint.requests.filter((item) => item.stream && item.text === '编辑完成手动发送')
            .length,
      )
      .toBe(1)
    await expect(input).toHaveValue('原先输入框的草稿')
    expect(modelEndpoint.requests.some((item) => item.text === '取出前的队首正文')).toBe(false)
  })

  test('单一输入按钮切换发送与停止，双 Esc 保留草稿，重载后通过三角继续', async ({
    desktop,
    modelEndpoint,
  }) => {
    if (!modelEndpoint) throw new Error('缺少模型模拟端点')
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const frame = page.locator('[data-composer-frame]')
    const primary = frame.locator('[data-composer-primary]')
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await input.fill('先读取文件再核对')
    await expect(primary).toHaveAccessibleName('发送消息')
    await input.press('Enter')
    await expect(page.getByText('文件已读取，正在核对。', { exact: true })).toBeVisible()
    await expect(primary).toHaveAccessibleName('停止生成')

    await input.fill('核对结束后继续发出的队列')
    await expect(primary).toHaveAccessibleName('排队发送')
    await expect(primary.locator('svg.lucide-arrow-up')).toHaveCount(1)
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    await primary.click()
    await expect(
      page.getByRole('list', { name: '后续消息队列' }).getByText('核对结束后继续发出的队列'),
    ).toBeVisible()
    await expect(primary).toHaveAccessibleName('停止生成')

    await input.fill('稍后发送的输入草稿')
    await expect(primary).toHaveAccessibleName('排队发送')
    await input.fill('')
    await expect(primary).toHaveAccessibleName('停止生成')
    await expect(primary.locator('svg.lucide-square')).toHaveCount(1)
    await input.fill('稍后发送的输入草稿')
    await input.press('Escape')
    await expect(primary).toHaveAccessibleName('排队发送')
    await page.waitForTimeout(2100)
    await input.press('Escape')
    await expect(primary).toHaveAccessibleName('排队发送')
    // 中间按了其他键后，需要重新按两次。长按的重复事件也不能完成确认。
    await input.press('End')
    await page.keyboard.down('Escape')
    await page.keyboard.down('Escape')
    await expect(primary).toHaveAccessibleName('排队发送')
    await page.keyboard.up('Escape')
    await input.press('Escape')
    await expect(primary).toHaveAccessibleName('发送消息')
    await expect(input).toHaveValue('稍后发送的输入草稿')
    await input.fill('')
    await expect(primary).toHaveAccessibleName('继续任务')
    const user = page.getByRole('article', { name: '你的消息', exact: true })
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    const userId = await user.getAttribute('data-message-id')
    const answerId = await answer.getAttribute('data-message-id')
    expect(userId && answerId).toBeTruthy()

    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '先读取文件再核对', exact: true })
      .click()
    await expect(primary).toHaveAccessibleName('继续任务')
    await expect(primary.locator('svg.lucide-play')).toHaveCount(1)
    await primary.press('Enter')
    await expect(page.locator(`[data-message-id="${answerId}"]`)).toContainText(
      '已根据原有读取结果完成剩余核对。',
    )
    await expect(page.locator(`[data-message-id="${userId}"]`)).toBeVisible()
    await expect(user.filter({ hasText: '继续任务' })).toHaveCount(0)
    await expect
      .poll(() =>
        modelEndpoint.requests.some(
          (item) => item.stream && item.text === '核对结束后继续发出的队列',
        ),
      )
      .toBe(true)
    expect(modelEndpoint.requests.filter((item) => item.continuation && item.stream)).toHaveLength(
      1,
    )
    expect(
      modelEndpoint.requests.filter((item) => item.stream && item.text === '先读取文件再核对'),
    ).toHaveLength(1)
    expect(modelEndpoint.requests.some((item) => item.text === '稍后发送的输入草稿')).toBe(false)
  })

  test('停止后保留待发消息并允许手动续发', async ({ desktop, modelEndpoint }) => {
    if (!modelEndpoint) throw new Error('缺少模型模拟端点')
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await input.fill('思考等待')
    await input.press('Enter')
    const stop = page.getByRole('button', { name: '停止生成', exact: true })
    await expect(stop).toBeEnabled()
    await input.fill('手动继续的任务')
    await input.press('Enter')
    const queue = page.getByRole('list', { name: '后续消息队列' })
    await expect(queue.getByText('手动继续的任务')).toBeVisible()
    await stop.click()
    await expect(stop).toHaveCount(0)
    expect(modelEndpoint.requests.some((item) => item.text === '手动继续的任务')).toBe(false)
    await queue.getByRole('button', { name: '发送队列', exact: true }).click()
    await expect
      .poll(() =>
        modelEndpoint.requests.some((item) => item.stream && item.text === '手动继续的任务'),
      )
      .toBe(true)
    await expect(queue).toHaveCount(0)
  })
})

test.describe('Office 文件附件', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的原生服务与 Office 依赖')

  test('回答中的交付文件在原件删除及重载后仍能另存', async ({
    desktop,
    profile,
    modelEndpoint,
  }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 30_000 })
    await input.fill('生成交付文件')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    const save = answer.getByRole('button', { name: '另存为fixture.txt', exact: true })
    await expect(save).toBeVisible()
    await rm(join(profile, 'fixture.txt'))
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '生成交付文件', exact: true })
      .click()
    await expect(input).toBeEnabled({ timeout: 30_000 })
    await expect(save).toBeVisible()
    await expect(answer).not.toContainText('暂不支持展示的内容')
    const destination = join(profile, 'saved-result.txt')
    await writeFile(destination, 'existing file')
    await desktop.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: true, filePath })
    }, destination)
    await save.click()
    await expect(save).toBeEnabled()
    expect(await readFile(destination, 'utf8')).toBe('existing file')
    await desktop.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, destination)
    await save.click()
    await expect
      .poll(() =>
        readFile(destination, 'utf8').catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
          throw error
        }),
      )
      .toBe('controlled-file')
    await page.screenshot({ path: '.artifacts/screenshots/office-artifact.png' })
    await input.fill('读取已交付文件')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(page.getByRole('article', { name: 'Callum 的回答', exact: true })).toHaveCount(2)
    await expect(answer).toContainText('已读取测试文件。')
    expect(
      modelEndpoint?.requests.some(
        (request) => request.lastRole === 'tool' && request.text.includes('controlled-file'),
      ),
    ).toBe(true)
  })

  test('文字模型可添加真实 Office 文件，历史保留名称并支持编辑重发', async ({
    desktop,
    profile,
  }) => {
    const files = await createOfficeFixtures(profile)
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const picker = page.getByRole('button', { name: '添加', exact: true })
    const composer = page.locator('form').filter({ has: picker })
    const menu = page.getByRole('menu', { name: '添加', exact: true })
    const addAttachment = menu.getByRole('menuitem', { name: '添加附件', exact: true })
    await expect(input).toBeEnabled({ timeout: 30_000 })
    await input.fill('分析这些 Office 文件')
    await picker.press('Enter')
    await expect(menu.getByText('添加', { exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem')).toHaveCount(1)
    await expect(addAttachment).toBeFocused()
    for (const [width, height] of [
      [1240, 820],
      [860, 620],
    ] as const) {
      await desktop.evaluate(
        ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(...size),
        [width, height] as const,
      )
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
      await expect
        .poll(async () => {
          const [popup, form] = await Promise.all([menu.boundingBox(), composer.boundingBox()])
          if (!popup || !form) return null
          return {
            above: popup.y >= 0 && popup.y + popup.height < form.y,
            leftOffset: Math.round(popup.x - form.x),
            rightOffset: Math.round(popup.x + popup.width - (form.x + form.width)),
          }
        })
        .toEqual({ above: true, leftOffset: 0, rightOffset: 0 })
    }
    await page.screenshot({ path: '.artifacts/screenshots/attachment-menu-compact.png' })
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(picker).toBeFocused()

    await picker.click()
    const choosing = page.waitForEvent('filechooser')
    await addAttachment.click()
    const chooser = await choosing
    expect(chooser.isMultiple()).toBe(true)
    await chooser.setFiles(files)
    await expect(menu).toBeHidden()

    await picker.press('ArrowDown')
    await expect(addAttachment).toBeFocused()
    const cancelling = page.waitForEvent('filechooser')
    await page.keyboard.press('Enter')
    await (await cancelling).setFiles([])
    await expect(menu).toBeHidden()
    await expect(picker).toBeFocused()
    await expect(input).toHaveValue('分析这些 Office 文件')
    for (const name of ['plan.docx', 'income.xlsx', 'review.pptx']) {
      await expect(composer.getByRole('group', { name, exact: true })).toBeVisible()
    }
    await expect(composer.getByRole('img')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(
      page.getByRole('article', { name: 'Callum 的回答', exact: true }).last(),
    ).toContainText('这是受控回答。')
    const user = page.getByRole('article', { name: '你的消息', exact: true }).last()
    for (const name of ['plan.docx', 'income.xlsx', 'review.pptx']) {
      await expect(user.getByRole('group', { name, exact: true })).toBeVisible()
    }
    await user.getByRole('button', { name: '编辑提问', exact: true }).press('Enter')
    const editor = page.getByRole('form', { name: '编辑最后一条提问' })
    await expect(picker).toBeDisabled()
    await expect(editor.getByRole('button', { name: '添加附件', exact: true })).toBeEnabled()
    await editor.getByRole('button', { name: '移除income.xlsx', exact: true }).click()
    await expect(editor.getByRole('button', { name: '重新发送', exact: true })).toBeEnabled()
    await editor.getByRole('button', { name: '重新发送', exact: true }).click()
    await expect(editor).not.toBeVisible()
    await expect(user.getByRole('group', { name: 'income.xlsx', exact: true })).toHaveCount(0)
    await expect(user.getByRole('group', { name: 'plan.docx', exact: true })).toBeVisible()
    await expect(user.getByRole('group', { name: 'review.pptx', exact: true })).toBeVisible()
    await rm(files[0]!)
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '分析这些 Office 文件', exact: true })
      .click()
    await expect(input).toBeEnabled({ timeout: 30_000 })
    await expect(
      page
        .getByRole('article', { name: '你的消息', exact: true })
        .last()
        .getByRole('group', { name: 'plan.docx', exact: true }),
    ).toBeVisible()
    await page.screenshot({ path: '.artifacts/screenshots/office-attachments.png' })
  })
})

test.describe('图片附件', () => {
  test.use({ withModel: true, imageInput: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('多图缩略图在气泡上方和草稿中展示，编辑替换后不复用旧图', async ({ desktop, profile }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 30_000 })
    const emptyInputHeight = await input.evaluate(
      (element) => element.getBoundingClientRect().height,
    )
    const composer = page.locator('form').last()
    const emptyComposerHeight = await composer.evaluate(
      (element) => element.getBoundingClientRect().height,
    )
    const images = await page.evaluate(() =>
      ['设计说明', '项目进度', '验收清单'].map((title, index) => {
        const canvas = document.createElement('canvas')
        canvas.width = index === 1 ? 1200 : 900
        canvas.height = index === 1 ? 720 : 1200
        const context = canvas.getContext('2d')
        if (!context) throw new Error('测试画布不可用')
        context.fillStyle = ['#eaf1ff', '#dff4ee', '#fff2d9'][index]!
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.fillStyle = ['#5069b8', '#287f70', '#ab7530'][index]!
        context.fillRect(56, 56, canvas.width - 112, 220)
        context.fillStyle = '#ffffff'
        context.font = 'bold 72px sans-serif'
        context.fillText(title, 100, 195)
        for (let row = 0; row < (index === 1 ? 3 : 6); row++) {
          context.fillStyle = '#ffffff'
          context.fillRect(56, 320 + row * 130, canvas.width - 112, 96)
          context.fillStyle = '#728097'
          context.fillRect(90, 348 + row * 130, 550 - row * 48, 16)
          context.fillStyle = '#cbd2dc'
          context.fillRect(90, 379 + row * 130, 680, 10)
        }
        return canvas.toDataURL('image/png')
      }),
    )
    const paths = ['设计.png', '进度.png', '清单.png'].map((name) => join(profile, name))
    await Promise.all(
      paths.map((path, index) =>
        writeFile(path, Buffer.from(images[index]!.split(',')[1]!, 'base64')),
      ),
    )
    await page.locator('input[type=file]').setInputFiles(paths.slice(0, 2))
    const ready = async (region: Locator, count: number): Promise<void> => {
      await expect(region.getByRole('img')).toHaveCount(count)
      await expect
        .poll(() =>
          region
            .getByRole('img')
            .evaluateAll((elements) =>
              elements.every(
                (element) =>
                  element instanceof HTMLImageElement &&
                  element.complete &&
                  element.naturalWidth > 0 &&
                  element.naturalWidth <= 256 &&
                  element.naturalHeight <= 256,
              ),
            ),
        )
        .toBe(true)
    }
    const fittedFrames = async (
      region: Locator,
      maxWidth: number,
      maxHeight: number,
    ): Promise<void> => {
      const frames = await region.getByRole('img').evaluateAll((elements) =>
        elements.map((image) => {
          if (!(image instanceof HTMLImageElement)) throw new Error('图片元素无效')
          const box = image.getBoundingClientRect()
          const frame = image.closest('button')?.getBoundingClientRect()
          if (!frame) throw new Error('图片外框缺失')
          return {
            width: box.width,
            height: box.height,
            frameWidth: frame.width,
            frameHeight: frame.height,
            ratio: image.naturalWidth / image.naturalHeight,
          }
        }),
      )
      for (const frame of frames) {
        expect(frame.width).toBeLessThanOrEqual(maxWidth)
        expect(frame.height).toBeLessThanOrEqual(maxHeight)
        expect(Math.abs(frame.width / frame.height - frame.ratio)).toBeLessThan(0.035)
        expect(Math.abs(frame.frameWidth - frame.width)).toBeLessThan(1)
        expect(Math.abs(frame.frameHeight - frame.height)).toBeLessThan(1)
      }
    }
    await ready(composer, 2)
    await fittedFrames(composer, 128, 96)
    await expect
      .poll(() => input.evaluate((element) => element.getBoundingClientRect().height))
      .toBeLessThan(emptyInputHeight)
    expect(
      (await composer.evaluate((element) => element.getBoundingClientRect().height)) -
        emptyComposerHeight,
    ).toBeLessThanOrEqual(104)
    await input.fill('帮我比较这两张图')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(
      page.getByRole('article', { name: 'Callum 的回答', exact: true }).last(),
    ).toContainText('这是受控回答。')
    const user = page.getByRole('article', { name: '你的消息', exact: true }).last()
    await ready(user, 2)
    await fittedFrames(user, 80, 80)
    const firstBefore = await user.getByRole('img').first().getAttribute('src')
    const boxes = await user.getByRole('img').evaluateAll((elements) =>
      elements.map((element) => {
        const box = element.getBoundingClientRect()
        return { top: box.top, bottom: box.bottom }
      }),
    )
    const textBox = await user.locator('[data-user-message-text]').boundingBox()
    if (!textBox || !boxes[0] || !boxes[1]) throw new Error('图片和文字布局缺失')
    expect(boxes[0].top).toBe(boxes[1].top)
    expect(boxes[0].bottom).toBeLessThanOrEqual(textBox.y)
    await user.getByRole('button', { name: '图片 1', exact: true }).click()
    const preview = page.getByRole('dialog', { name: '图片预览' })
    await expect(preview.getByRole('img')).toHaveAttribute('src', images[0]!)
    await page.keyboard.press('Escape')
    await expect(preview).not.toBeVisible()
    await composer.locator('input[type=file]').setInputFiles(paths[2]!)
    await ready(composer, 1)
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await expect
      .poll(() => composer.evaluate((element) => element.scrollWidth <= element.clientWidth))
      .toBe(true)
    await input.click()
    await page.screenshot({ path: '.artifacts/screenshots/attachment-thumbnails.png' })
    await composer.getByRole('button', { name: '移除清单.png', exact: true }).click()
    await expect
      .poll(() => input.evaluate((element) => element.getBoundingClientRect().height))
      .toBe(emptyInputHeight)
    await user.getByRole('button', { name: '编辑提问', exact: true }).press('Enter')
    const editor = page.getByRole('form', { name: '编辑最后一条提问' })
    await ready(editor, 2)
    await fittedFrames(editor, 128, 96)
    await editor.getByRole('button', { name: '移除图片 1', exact: true }).click()
    await editor.locator('input[type=file]').setInputFiles(paths[2]!)
    await ready(editor, 2)
    await editor.getByRole('textbox', { name: '编辑提问', exact: true }).fill('调整后的图片')
    await editor.getByRole('button', { name: '重新发送', exact: true }).click()
    await expect(editor).not.toBeVisible()
    await expect(
      page.getByRole('article', { name: 'Callum 的回答', exact: true }).last(),
    ).toContainText('这是受控回答。')
    await ready(user, 2)
    expect(await user.getByRole('img').first().getAttribute('src')).not.toBe(firstBefore)
    await user.getByRole('button', { name: '图片 1', exact: true }).click()
    await expect(preview.getByRole('img')).toHaveAttribute('src', images[1]!)
    await preview.getByRole('button', { name: '关闭预览', exact: true }).click()
    await composer
      .locator('input[type=file]')
      .setInputFiles(Array.from({ length: 8 }, (_, index) => paths[index % paths.length]!))
    await ready(composer, 8)
    expect(
      await composer
        .getByRole('img')
        .evaluateAll(
          (elements) =>
            new Set(elements.map((element) => element.getBoundingClientRect().top)).size,
        ),
    ).toBeGreaterThan(1)
    expect(await composer.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    )
  })

  test('缩略图读取失败保留移除和重试入口，后续有效图片可继续显示', async ({ desktop, profile }) => {
    const page = await desktop.firstWindow()
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled({
      timeout: 30_000,
    })
    const path = join(profile, '损坏.png')
    await writeFile(path, 'invalid image')
    await page.locator('input[type=file]').setInputFiles(path)
    await expect(page.getByText('无法加载', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '损坏.png', exact: true }).click()
    const preview = page.getByRole('dialog', { name: '图片预览' })
    await expect(preview.getByRole('alert')).toBeVisible()
    await preview.getByRole('button', { name: '重试加载', exact: true }).click()
    await expect(preview.getByRole('alert')).toBeVisible()
    await preview.getByRole('button', { name: '关闭预览', exact: true }).click()
    await page.getByRole('button', { name: '移除损坏.png', exact: true }).click()
    const valid =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNI6tgDAAL2AaeiLKo8AAAAAElFTkSuQmCC'
    await writeFile(path, Buffer.from(valid, 'base64'))
    await page.locator('input[type=file]').setInputFiles(path)
    await expect(page.getByRole('img', { name: '损坏.png', exact: true })).toBeVisible()
    await expect(page.getByText('无法加载', { exact: true })).toHaveCount(0)
  })

  test('用户选中的图片类型控制上传、粘贴和重发，切换模型清除过期提示', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const created = await page.evaluate(async () => {
      const catalog = await window.callum.getModelCatalog()
      if (!catalog.ok || !catalog.value.providers[0]) throw new Error('测试供应商不存在')
      return window.callum.saveModel({
        id: null,
        providerId: catalog.value.providers[0].id,
        name: '仅文字模型',
        remoteModelId: 'text-only',
        enabled: true,
        contextWindow: 1000000,
        inputTypes: ['text'],
      })
    })
    expect(created.ok).toBe(true)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '模型', exact: true }).click()
    await expect(
      page.getByRole('button', { name: '编辑模型 仅文字模型', exact: true }),
    ).toBeVisible()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    const picker = page.getByRole('button', { name: '添加', exact: true })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const selectModel = async (name: string): Promise<void> => {
      await page.getByRole('combobox', { name: '模型', exact: true }).click()
      await page.getByRole('option', { name, exact: true }).click()
    }
    await expect(input).toBeEnabled({ timeout: 30_000 })
    await selectModel('仅文字模型')
    await expect(picker).toBeEnabled()
    const base64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNI6tgDAAL2AaeiLKo8AAAAAElFTkSuQmCC'
    await input.evaluate((element, data) => {
      const transfer = new DataTransfer()
      transfer.items.add(
        new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'paste.png', {
          type: 'image/png',
        }),
      )
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
      )
    }, base64)
    await expect(page.getByRole('alert')).toContainText('当前模型未启用图片输入')
    await selectModel('受控文本模型')
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(picker).toBeEnabled()
    const path = join(profile, 'selected.png')
    await writeFile(path, Buffer.from(base64, 'base64'))
    await picker.click()
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('menuitem', { name: '添加附件', exact: true }).click()
    await (await chooser).setFiles(path)
    await expect(page.getByRole('button', { name: 'selected.png', exact: true })).toBeVisible()
    await selectModel('仅文字模型')
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled()
    await expect(
      page.getByText('当前模型未启用图片输入，请在模型设置中启用、切换模型，或移除图片。', {
        exact: true,
      }),
    ).toBeVisible()
    await selectModel('受控文本模型')
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(
      page.getByRole('article', { name: 'Callum 的回答', exact: true }).last(),
    ).toContainText('这是受控回答。')
    await page
      .getByRole('article', { name: '你的消息', exact: true })
      .last()
      .getByRole('button', { name: '编辑提问', exact: true })
      .press('Enter')
    const editor = page.getByRole('form', { name: '编辑最后一条提问' })
    await selectModel('仅文字模型')
    await expect(editor.getByRole('button', { name: '重新发送', exact: true })).toBeDisabled()
    await selectModel('受控文本模型')
    await expect(editor.getByRole('button', { name: '重新发送', exact: true })).toBeEnabled()
    await editor.getByRole('button', { name: '重新发送', exact: true }).click()
    await expect(editor).not.toBeVisible()
    await expect(
      page.getByRole('article', { name: 'Callum 的回答', exact: true }).last(),
    ).toContainText('这是受控回答。')
  })

  test('输入类型多选固定文本，图片可取消编辑、回填并联动对话', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    for (const enabled of [false, true]) {
      await page.getByRole('button', { name: '设置', exact: true }).click()
      await page.getByRole('button', { name: '模型', exact: true }).click()
      await page.getByRole('button', { name: '编辑模型 受控文本模型', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '编辑模型', exact: true })
      const group = dialog.getByRole('group', { name: '输入类型', exact: true })
      const text = group.getByRole('checkbox', { name: '文本', exact: true })
      const checkbox = group.getByRole('checkbox', { name: '图片', exact: true })
      await expect(group.getByRole('checkbox')).toHaveCount(2)
      await expect(text).toBeChecked()
      await expect(text).toBeDisabled()
      await expect(checkbox).toBeChecked({ checked: !enabled })
      if (!enabled) {
        await checkbox.uncheck()
        await dialog.getByRole('button', { name: '取消', exact: true }).click()
        await page.getByRole('button', { name: '编辑模型 受控文本模型', exact: true }).click()
        await expect(checkbox).toBeChecked()
      }
      await checkbox.focus()
      await page.keyboard.press('Space')
      await expect(checkbox).toBeChecked({ checked: enabled })
      if (!enabled) await group.screenshot({ path: '.artifacts/screenshots/model-input-types.png' })
      await dialog.getByRole('button', { name: '保存模型', exact: true }).click()
      await expect(dialog).not.toBeVisible()
      const catalog = await page.evaluate(() => window.callum.getModelCatalog())
      expect(catalog.ok && catalog.value.models[0]?.inputTypes).toEqual(
        enabled ? ['text', 'image'] : ['text'],
      )
      await page.getByRole('button', { name: '新对话', exact: true }).click()
      await expect(page.getByRole('button', { name: '添加', exact: true })).toBeEnabled()
      const overview = await page.evaluate(() => window.callum.getChatOverview(0))
      expect(overview.ok && overview.value.models[0]?.imageInput === true).toBe(enabled)
    }
  })

  test('选图后预览并发送，原图移除后仍可查看和编辑重发', async ({
    desktop,
    profile,
    modelEndpoint,
  }) => {
    const base64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNI6tgDAAL2AaeiLKo8AAAAAElFTkSuQmCC'
    const path = join(profile, 'screen.png')
    await writeFile(path, Buffer.from(base64, 'base64'))
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 30_000 })
    await page.locator('input[type=file]').setInputFiles(path)
    await page.getByRole('button', { name: 'screen.png', exact: true }).click()
    const preview = page.getByRole('dialog', { name: '图片预览' })
    await expect(preview.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,' + base64)
    await preview.getByRole('button', { name: '关闭预览' }).click()
    const remove = page.getByRole('button', { name: '移除screen.png', exact: true })
    await remove.click()
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled()
    for (const action of ['paste', 'drop'] as const) {
      await input.evaluate(
        (element, { action, base64 }) => {
          const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
          const transfer = new DataTransfer()
          transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }))
          const event =
            action === 'paste'
              ? new ClipboardEvent('paste', {
                  clipboardData: transfer,
                  bubbles: true,
                  cancelable: true,
                })
              : new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true })
          element.dispatchEvent(event)
        },
        { action, base64 },
      )
      await expect(remove).toBeVisible()
      if (action === 'paste') await remove.click()
    }
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    const answers = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    await expect(answers.last()).toContainText('这是受控回答。')
    await rm(path)
    const user = page.getByRole('article', { name: '你的消息', exact: true }).last()
    await user.getByRole('button', { name: '图片 1', exact: true }).click()
    await expect(preview.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,' + base64)
    await preview.getByRole('button', { name: '关闭预览' }).click()
    await user.getByRole('button', { name: '编辑提问', exact: true }).press('Enter')
    const editor = page.getByRole('form', { name: '编辑最后一条提问' })
    await editor.getByRole('textbox', { name: '编辑提问' }).fill('再看这张图')
    await editor.getByRole('button', { name: '重新发送', exact: true }).click()
    await expect(user).toContainText('再看这张图')
    await expect(answers.last()).toContainText('这是受控回答。')
    expect(
      modelEndpoint?.requests.filter(
        (request) => request.images?.[0] === 'data:image/png;base64,' + base64,
      ),
    ).toHaveLength(2)
  })
})

test.describe('真实 Go 对话交互', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('双方消息可复制正文，最后一条提问支持取消编辑和重发并在历史中替换回答', async ({
    desktop,
  }) => {
    await desktop.evaluate(({ clipboard }) => {
      const state = { copies: [] as string[], fail: false }
      Reflect.set(globalThis, 'messageActionsTest', state)
      clipboard.writeText = async (text) => {
        if (state.fail) throw new Error('受控剪贴板失败')
        state.copies.push(text)
      }
    })
    const copies = () =>
      desktop.evaluate(() => Reflect.get(globalThis, 'messageActionsTest').copies as string[])
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const users = page.getByRole('article', { name: '你的消息', exact: true })
    const answers = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('保留第一条提问\n第二行')
    await input.press('Enter')
    await expect(answers.last()).toContainText('你好，这是受控回答。')
    const copyQuestion = users.first().getByRole('button', { name: '复制提问', exact: true })
    const questionActions = users.first().getByRole('group', { name: '消息操作', exact: true })
    const answerActions = answers.first().getByRole('group', { name: '消息操作', exact: true })
    const questionTime = questionActions.locator('time'),
      answerTime = answerActions.locator('time')
    await expect(questionTime).toHaveAttribute('aria-label', '发送时间')
    await expect(answerTime).toHaveAttribute('aria-label', '完成时间')
    await expect(questionTime).toHaveText(/^\d{2}:\d{2}$/)
    const savedTimes = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.conversations[0]) throw new Error('会话不存在')
      const detail = await window.callum.getConversation(overview.value.conversations[0].id)
      if (!detail.ok) throw new Error(detail.error)
      return detail.value.messages.map((message) => message.completedAt)
    })
    expect(savedTimes.every((time) => time !== null)).toBe(true)
    await expect(questionTime).toHaveAttribute('datetime', new Date(savedTimes[0]!).toISOString())
    await expect(answerTime).toHaveAttribute('datetime', new Date(savedTimes[1]!).toISOString())
    await input.focus()
    await input.hover()
    await expect(questionActions).toHaveCSS('opacity', '0')
    await expect(answerActions).toHaveCSS('opacity', '1')
    await expect(answers.first().getByRole('button', { name: '复制回答', exact: true })).toHaveCSS(
      'opacity',
      '1',
    )
    await expect(answerTime).toHaveCSS('opacity', '0')
    await answerActions.screenshot({ path: '.artifacts/screenshots/latest-answer-actions.png' })
    const questionHeight = await users.first().evaluate((element) => element.clientHeight)
    await users.first().hover()
    await expect(questionActions).toHaveCSS('opacity', '1')
    await expect(answerActions).toHaveCSS('opacity', '1')
    await expect(answerTime).toHaveCSS('opacity', '0')
    await questionTime.hover()
    await expect(page.getByRole('tooltip')).toContainText('发送时间')
    await expect(page.getByRole('tooltip')).toContainText(
      /\d{4}年\d{1,2}月\d{1,2}日.*\d{2}:\d{2}:\d{2}/,
    )
    await page.screenshot({ path: '.artifacts/screenshots/message-time-tooltip.png' })
    await answers.first().hover()
    await expect(answerActions).toHaveCSS('opacity', '1')
    await expect(answerTime).toHaveCSS('opacity', '1')
    await answerActions.screenshot({
      path: '.artifacts/screenshots/latest-answer-actions-hover.png',
    })
    await answerTime.hover()
    await expect(page.getByRole('tooltip')).toContainText('完成时间')
    await expect(questionActions).toHaveCSS('opacity', '0')
    await input.hover()
    await expect(answerActions).toHaveCSS('opacity', '1')
    await expect(answerTime).toHaveCSS('opacity', '0')
    expect(await users.first().evaluate((element) => element.clientHeight)).toBe(questionHeight)
    await copyQuestion.focus()
    await expect(questionActions).toHaveCSS('opacity', '1')
    await page.keyboard.press('Tab')
    await expect(users.first().getByRole('button', { name: '编辑提问', exact: true })).toBeFocused()
    await expect(questionActions).toHaveCSS('opacity', '1')
    await page.keyboard.press('Shift+Tab')
    await expect(copyQuestion).toBeFocused()
    await copyQuestion.press('Enter')
    expect((await copies()).at(-1)).toBe('保留第一条提问\n第二行')
    await expect(copyQuestion).toBeFocused()
    await answers.first().getByRole('button', { name: '复制回答', exact: true }).click()
    expect((await copies()).at(-1)).toBe('你好，这是受控回答。')
    await expect(answers.first().getByRole('status')).toHaveText('已复制')
    await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.conversations[0]) throw new Error('测试会话不存在')
      await window.callum.renameConversation(overview.value.conversations[0].id, '消息操作测试')
    })

    await expect(input).toBeEnabled()
    await input.fill('Markdown 安全')
    await input.press('Enter')
    await expect(answers).toHaveCount(2)
    await expect(input).toBeEnabled()
    await input.focus()
    await input.hover()
    await expect(answerActions).toHaveCSS('opacity', '0')
    await expect(answers.last().getByRole('group', { name: '消息操作', exact: true })).toHaveCSS(
      'opacity',
      '1',
    )
    await expect(answers.last().locator('time')).toHaveCSS('opacity', '0')
    await answers.first().hover()
    await expect(answerActions).toHaveCSS('opacity', '1')
    await input.hover()
    await expect(answerActions).toHaveCSS('opacity', '0')
    await answers.last().getByRole('button', { name: '复制回答', exact: true }).click()
    expect((await copies()).at(-1)).toBe(MARKDOWN_UNSAFE)
    await desktop.evaluate(() => {
      Reflect.get(globalThis, 'messageActionsTest').fail = true
    })
    await answers.last().getByRole('button', { name: '复制回答', exact: true }).click()
    await expect(answers.last().getByRole('alert')).toContainText('复制失败')
    await input.focus()
    await input.hover()
    await expect(answers.last().getByRole('group', { name: '消息操作', exact: true })).toHaveCSS(
      'opacity',
      '1',
    )
    await expect(answers.last().locator('time')).toHaveCSS('opacity', '0')
    await expect(answers.last().getByRole('alert')).toBeVisible()
    await desktop.evaluate(() => {
      Reflect.get(globalThis, 'messageActionsTest').fail = false
    })
    await answers.last().getByRole('button', { name: '复制回答', exact: true }).click()
    await expect(answers.last().getByRole('alert')).toHaveCount(0)
    await expect(users.first().getByRole('button', { name: '编辑提问', exact: true })).toHaveCount(
      0,
    )

    await input.fill('普通输入草稿')
    const edit = users.last().getByRole('button', { name: '编辑提问', exact: true })
    await edit.focus()
    await expect(users.last().getByRole('group', { name: '消息操作', exact: true })).toHaveCSS(
      'opacity',
      '1',
    )
    await edit.press('Enter')
    const editor = page.getByRole('form', { name: '编辑最后一条提问', exact: true })
    const text = editor.getByRole('textbox', { name: '编辑提问', exact: true })
    await expect(text).toBeFocused()
    await expect(text).toHaveValue('Markdown 安全')
    await expect(input).toBeDisabled()
    const send = editor.getByRole('button', { name: '重新发送', exact: true })
    await expect(send).toHaveAccessibleDescription('重发会替换旧回答，已执行的操作会保留。')
    await text.fill('请检查上一轮命令的结果。\n把执行状态和输出一起列出来。')
    await editor.screenshot({ path: '.artifacts/screenshots/message-editor.png' })
    const shortHeight = await text.evaluate((element) => element.clientHeight)
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await text.fill('这是一行需要保留的编辑内容。\n'.repeat(30))
    await expect
      .poll(() => text.evaluate((element) => element.clientHeight))
      .toBeGreaterThan(shortHeight)
    await expect
      .poll(() => text.evaluate((element) => element.scrollHeight > element.clientHeight))
      .toBe(true)
    expect(await editor.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    )
    await text.press('Escape')
    await expect(editor).toHaveCount(0)
    await expect(edit).toBeFocused()
    await expect(users.last()).toContainText('Markdown 安全')
    await expect(input).toHaveValue('普通输入草稿')
    await edit.press('Enter')
    await text.fill('取消这次修改')
    await editor.getByRole('button', { name: '取消编辑', exact: true }).click()
    await expect(users.last()).toContainText('Markdown 安全')
    await expect(input).toHaveValue('普通输入草稿')
    await edit.click()
    await text.fill('修正后的最后一条提问')
    await send.click()
    await expect(editor).toHaveCount(0)
    await expect(users).toHaveCount(2)
    await expect(answers).toHaveCount(2)
    await expect(users.last()).toContainText('修正后的最后一条提问')
    await expect(answers.last()).toContainText('你好，这是受控回答。')
    await expect(input).toHaveValue('普通输入草稿')
    const resentTime = await users.last().locator('time').getAttribute('datetime')
    const answerCompleted = await answers.last().locator('time').getAttribute('datetime')
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '消息操作测试', exact: true })
      .click()
    await expect(users.last()).toContainText('修正后的最后一条提问')
    await expect(answers).toHaveCount(2)
    await expect(answers.last()).toContainText('你好，这是受控回答。')
    await expect(users.last().locator('time')).toHaveAttribute('datetime', resentTime!)
    await expect(answers.last().locator('time')).toHaveAttribute('datetime', answerCompleted!)
    await input.focus()
    await input.hover()
    await expect(answers.last().getByRole('group', { name: '消息操作', exact: true })).toHaveCSS(
      'opacity',
      '1',
    )
    await expect(answers.last().locator('time')).toHaveCSS('opacity', '0')
    await input.fill('等待甲')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeEnabled()
    await expect(users.last().getByRole('button', { name: '编辑提问', exact: true })).toBeDisabled()
    await expect(answers.last()).toContainText('仅属于等待甲的内容')
    await expect(answers.nth(1).getByRole('group', { name: '消息操作', exact: true })).toHaveCSS(
      'opacity',
      '0',
    )
    const copyAnswer = answers.last().getByRole('button', { name: '复制回答', exact: true })
    await expect(copyAnswer).toHaveCount(0)
    await expect(answers.last().locator('time')).toHaveCount(0)
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(users.last().getByRole('button', { name: '编辑提问', exact: true })).toBeEnabled()
    await copyAnswer.click()
    await expect(answers.last().locator('time')).toHaveAttribute('aria-label', '创建时间')
    expect((await copies()).at(-1)).toBe('仅属于等待甲的内容')
    await input.focus()
    await input.hover()
    await expect(answers.last().getByRole('group', { name: '消息操作', exact: true })).toHaveCSS(
      'opacity',
      '0',
    )
    await expect(answers.last().locator('time')).toHaveCSS('opacity', '0')
    await page.screenshot({ path: '.artifacts/screenshots/message-actions-light.png' })
    await users.last().hover()
    await page.screenshot({ path: '.artifacts/screenshots/message-actions-hover.png' })
  })

  test('处理用时按执行关联，切换页面释放计时，完成与历史恢复后固定', async ({
    desktop,
    modelEndpoint,
  }) => {
    if (!modelEndpoint) throw new Error('受控端点不存在')
    const page = await desktop.firstWindow()
    // 观察真实浏览器定时器，不修改生产组件，也不改变后端或系统时间。
    await page.evaluate(() => {
      const timers = new Set<unknown>()
      const start = window.setInterval.bind(window),
        stop = window.clearInterval.bind(window)
      Reflect.set(window, 'runStatusTimers', timers)
      Reflect.set(window, 'setInterval', (...args: Parameters<typeof window.setInterval>) => {
        const timer = start(...args)
        if (args[1] === 1000) timers.add(timer)
        return timer
      })
      Reflect.set(window, 'clearInterval', (...args: Parameters<typeof window.clearInterval>) => {
        timers.delete(args[0])
        return stop(...args)
      })
    })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const status = page.getByRole('group', { name: '执行状态', exact: true })
    const sidebar = page.getByRole('region', { name: '最近', exact: true })
    const timers = () => page.evaluate(() => Reflect.get(window, 'runStatusTimers').size)
    await expect(input).toBeEnabled()
    await input.fill('Markdown 流式')
    await input.press('Enter')
    await expect(status).toHaveCount(1)
    await expect(status).toContainText(/正在处理\s+[1-9]\d* 秒/)
    await expect.poll(timers).toBe(1)
    const conversationId = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.conversations[0]) throw new Error('会话不存在')
      return overview.value.conversations[0].id
    })
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect.poll(timers).toBe(0)
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(status).toHaveCount(0)
    await input.fill('另一轮')
    await input.press('Enter')
    await expect(status).toContainText('已处理')
    await expect.poll(timers).toBe(0)
    await sidebar.getByRole('button', { name: 'Markdown 流式', exact: true }).click()
    await expect(status).toContainText(/正在处理\s+[1-9]\d* 秒/)
    await expect.poll(timers).toBe(1)
    modelEndpoint.finishMarkdown()
    await expect(status).toContainText('已处理')
    await expect.poll(timers).toBe(0)
    const finished = await status.innerText()
    const run = await page.evaluate(async (id) => {
      const detail = await window.callum.getConversation(id)
      if (!detail.ok || !detail.value.runs[0]) throw new Error('执行不存在')
      return detail.value.runs[0]
    }, conversationId)
    expect(run.finishedAt).not.toBeNull()
    if (run.finishedAt === null) throw new Error('执行没有结束时间')
    expect(run.finishedAt - run.createdAt).toBeGreaterThanOrEqual(1000)
    await sidebar.getByRole('button', { name: '另一轮', exact: true }).click()
    await sidebar.getByRole('button', { name: 'Markdown 流式', exact: true }).click()
    await expect(status).toHaveText(finished)
    await expect.poll(timers).toBe(0)
    await page.reload()
    await sidebar.getByRole('button', { name: 'Markdown 流式', exact: true }).click()
    await expect(status).toHaveText(finished)
    await expect(page.getByRole('heading', { name: 'Markdown 示例', exact: true })).toBeVisible()
    await status.scrollIntoViewIfNeeded()
    await page.screenshot({ path: '.artifacts/screenshots/conversation-duration.png' })
  })

  test('模型浮层向上展开，支持选中标记、键盘、长名称与深色小窗口', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const picker = page.getByRole('combobox', { name: '模型', exact: true })
    const list = page.getByRole('listbox', { name: '选择模型', exact: true })
    async function openModels(key?: 'ArrowDown'): Promise<void> {
      if (key) await picker.press(key)
      else await picker.click()
      await expect(list).toBeVisible()
      // 完成定位后 reka-ui 会聚焦当前选项；等到此时再开始悬停、导航或外部点击。
      await expect(page.getByRole('option', { selected: true })).toBeFocused()
      // Reka 将外部指针监听延后注册；等待定位帧后的浏览器任务，避免焦点早于监听就绪。
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))),
      )
    }
    await expect(picker).toHaveText('受控文本模型')
    const longName = await page.evaluate(async () => {
      const result = await window.callum.getModelCatalog()
      if (!result.ok || !result.value.providers[0]) throw new Error('测试供应商不存在')
      const providerId = result.value.providers[0].id
      for (let index = 1; index <= 24; index++) {
        const saved = await window.callum.saveModel({
          id: null,
          providerId,
          name: `展示模型 ${String(index).padStart(2, '0')}`,
          remoteModelId: `display-${index}`,
          enabled: true,
        })
        if (!saved.ok) throw new Error(saved.error)
      }
      const name = '长名称模型-' + 'abcdefghij'.repeat(10)
      const saved = await window.callum.saveModel({
        id: null,
        providerId,
        name,
        remoteModelId: 'long-name-model',
        enabled: true,
      })
      if (!saved.ok) throw new Error(saved.error)
      return name
    })
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(picker).toBeEnabled()
    const triggerBox = await picker.boundingBox()
    await openModels()
    const listBox = await list.boundingBox()
    if (!triggerBox || !listBox) throw new Error('模型浮层不存在')
    expect(listBox.y + listBox.height).toBeLessThanOrEqual(triggerBox.y)
    expect(listBox.height).toBeLessThanOrEqual(288)
    const selected = page.getByRole('option', { name: '受控文本模型', exact: true })
    await expect(selected).toHaveAttribute('aria-selected', 'true')
    await expect(selected.locator('svg')).toBeVisible()
    const option = page.getByRole('option', { name: '展示模型 01', exact: true })
    await option.hover()
    await expect(option).toHaveAttribute('data-highlighted', '')
    await page.screenshot({ path: '.artifacts/screenshots/model-selector-light.png' })
    await option.click()
    await expect(picker).toHaveText('展示模型 01')
    await expect(list).not.toBeVisible()
    await expect(picker).toBeFocused()
    await openModels('ArrowDown')
    const firstName = (await page.getByRole('option').first().innerText()).trim()
    await page.keyboard.press('Home')
    await expect(page.getByRole('option').first()).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(list).not.toBeVisible()
    await expect(picker).toHaveText(firstName)
    const noSubmission = await page.evaluate(() => window.callum.getChatOverview(0))
    expect(noSubmission.ok && noSubmission.value.conversations.length).toBe(0)
    await openModels()
    await page.keyboard.press('Escape')
    await expect(list).not.toBeVisible()
    await expect(picker).toBeFocused()
    await openModels()
    await page.mouse.click(300, 500)
    await expect(list).not.toBeVisible()
    await openModels()
    await page.getByRole('option', { name: longName, exact: true }).click()
    await expect(picker).toHaveText(longName)
    expect((await picker.boundingBox())?.width).toBeLessThanOrEqual(224)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await openModels()
    const bounds = await list.boundingBox()
    if (!bounds) throw new Error('模型浮层不存在')
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(await page.evaluate(() => innerWidth))
    expect(await list.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await expect(page.getByRole('option', { name: longName, exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await page.screenshot({ path: '.artifacts/screenshots/model-selector-dark-compact.png' })
    await page.keyboard.press('Escape')
  })

  test('输入默认两行，自动向上增高并在删除、发送、恢复草稿及窗口缩放时适配', async ({
    desktop,
  }) => {
    const page = await desktop.firstWindow()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    const geometry = () =>
      input.evaluate((element) => {
        const textarea = element as HTMLTextAreaElement
        const form = textarea.closest('form')
        if (!form) throw new Error('输入表单不存在')
        const style = getComputedStyle(textarea),
          rect = form.getBoundingClientRect()
        return {
          inputHeight: textarea.getBoundingClientRect().height,
          minimumHeight:
            2 * parseFloat(style.lineHeight) +
            parseFloat(style.paddingTop) +
            parseFloat(style.paddingBottom),
          maxHeight: parseFloat(style.maxHeight),
          formHeight: rect.height,
          top: rect.top,
          bottom: rect.bottom,
          clientHeight: textarea.clientHeight,
          scrollHeight: textarea.scrollHeight,
          overflowY: style.overflowY,
        }
      })
    await expect(input).toHaveAttribute('rows', '2')
    const initial = await geometry()
    expect(initial.inputHeight).toBeCloseTo(initial.minimumHeight, 0)
    expect(initial.formHeight).toBeLessThanOrEqual(104)
    const inputBox = await input.boundingBox(),
      pickerBox = await page.getByRole('combobox', { name: '模型', exact: true }).boundingBox(),
      sendBox = await page.getByRole('button', { name: '发送消息', exact: true }).boundingBox()
    if (!inputBox || !pickerBox || !sendBox) throw new Error('输入区域不存在')
    expect(pickerBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height)
    expect(sendBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height)
    expect(pickerBox.y + pickerBox.height).toBeLessThanOrEqual(initial.bottom)
    expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(initial.bottom)
    await page.screenshot({ path: '.artifacts/screenshots/composer-two-lines.png' })
    const wrappedText = '内容超过一行时自动向上增高。'.repeat(9)
    await input.fill(wrappedText)
    await expect
      .poll(async () => (await geometry()).inputHeight)
      .toBeGreaterThan(initial.inputHeight)
    const expanded = await geometry()
    expect(expanded.top).toBeLessThan(initial.top)
    expect(expanded.bottom).toBeCloseTo(initial.bottom, 0)
    await input.fill('短消息')
    await expect.poll(async () => (await geometry()).inputHeight).toBe(initial.inputHeight)
    await input.press('Shift+Enter')
    await expect(input).toHaveValue('短消息\n')
    await expect.poll(async () => (await geometry()).inputHeight).toBe(initial.inputHeight)
    await input.press('Shift+Enter')
    await expect(input).toHaveValue('短消息\n\n')
    await expect
      .poll(async () => (await geometry()).inputHeight)
      .toBeGreaterThan(initial.inputHeight)
    await input.fill(
      Array.from({ length: 40 }, (_, index) => `粘贴内容第 ${index + 1} 行`).join('\n'),
    )
    await expect.poll(async () => (await geometry()).inputHeight).toBe(initial.maxHeight)
    const capped = await geometry()
    expect(capped.scrollHeight).toBeGreaterThan(capped.clientHeight)
    expect(capped.overflowY).toBe('auto')
    expect(capped.bottom).toBeCloseTo(initial.bottom, 0)
    await page.screenshot({ path: '.artifacts/screenshots/composer-multiline.png' })
    await input.fill(wrappedText)
    const wideHeight = (await geometry()).inputHeight
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await expect.poll(async () => (await geometry()).inputHeight).toBeGreaterThan(wideHeight)
    await expect(input).toHaveValue(wrappedText)
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(1240, 820),
    )
    await expect.poll(async () => (await geometry()).inputHeight).toBe(wideHeight)
    await input.fill('你好')
    await input.press('Enter')
    await expect(page.getByText('你好，这是受控回答。', { exact: true })).toBeVisible()
    await expect(input).toHaveValue('')
    await expect.poll(async () => (await geometry()).inputHeight).toBe(initial.inputHeight)
    await input.fill(wrappedText)
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(input).toHaveValue('')
    await expect.poll(async () => (await geometry()).inputHeight).toBe(initial.inputHeight)
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '你好', exact: true })
      .click()
    await expect(input).toHaveValue(wrappedText)
    await expect.poll(async () => (await geometry()).inputHeight).toBe(wideHeight)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '你好', exact: true })
      .click()
    await expect(input).toHaveValue(wrappedText)
    await expect.poll(async () => (await geometry()).inputHeight).toBe(wideHeight)
    await input.fill('')
    await expect.poll(async () => (await geometry()).inputHeight).toBe(initial.inputHeight)
    expect(errors).toEqual([])
  })

  test('发送、停止、切换与刷新保留历史，并验证受限输入', async ({ desktop, modelEndpoint }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(page.getByRole('combobox', { name: '模型', exact: true })).toHaveText(
      '受控文本模型',
    )
    await expect(input).toBeEnabled()
    await input.fill('你好')
    await input.press('Shift+Enter')
    await expect(input).toHaveValue('你好\n')
    await input.press('Enter')
    await expect(
      page
        .getByRole('article', { name: 'Callum 的回答' })
        .getByText('你好，这是受控回答。', { exact: true }),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: '发送消息' })).toBeVisible()
    const bubble = await page
      .getByRole('article', { name: '你的消息', exact: true })
      .first()
      .evaluate((element) => {
        const container = element.parentElement
        if (!container) throw new Error('消息容器不存在')
        const rect = element.getBoundingClientRect(),
          parent = container.getBoundingClientRect()
        return {
          width: rect.width,
          containerWidth: parent.width,
          rightGap: parent.right - rect.right,
        }
      })
    expect(bubble.width).toBeLessThan(bubble.containerWidth / 2)
    expect(bubble.rightGap).toBeCloseTo(0, 0)
    const sendPosition = await page
      .getByRole('button', { name: '发送消息', exact: true })
      .boundingBox()
    if (!sendPosition) throw new Error('发送按钮不存在')
    await input.fill('等待甲')
    await input.press('Enter')
    await expect(page.getByText('仅属于等待甲的内容', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '停止生成' })).toBeEnabled()
    const stopPosition = await page
      .getByRole('button', { name: '停止生成', exact: true })
      .boundingBox()
    if (!stopPosition) throw new Error('停止按钮不存在')
    expect(stopPosition.width).toBeCloseTo(sendPosition.width, 0)
    expect(stopPosition.height).toBeCloseTo(sendPosition.height, 0)
    expect(stopPosition.x).toBeCloseTo(sendPosition.x, 0)
    expect(stopPosition.y).toBeCloseTo(sendPosition.y, 0)
    await page.screenshot({
      path: '.artifacts/screenshots/composer-generating.png',
      animations: 'disabled',
    })
    await expect(page.getByRole('combobox', { name: '模型', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '你好', exact: true })
      .click()
    await expect(page.getByText('仅属于等待甲的内容', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('第二个会话')
    await input.press('Enter')
    await expect(page.getByText('你好，这是受控回答。', { exact: true })).toBeVisible()
    await expect(page.getByText('仅属于等待甲的内容', { exact: true })).not.toBeVisible()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '你好', exact: true })
      .click()
    await page.getByRole('button', { name: '停止生成' }).click()
    await expect(page.getByText('生成已停止', { exact: true })).toBeVisible()
    await expect(page.getByRole('group', { name: '执行状态' }).last()).toContainText('生成已停止')
    await expect.poll(() => modelEndpoint?.cancelled).toBeGreaterThan(0)
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '你好', exact: true })
      .click()
    await expect(page.getByText('生成已停止', { exact: true })).toBeVisible()
    await expect(page.getByText('你好，这是受控回答。', { exact: true })).toBeVisible()
    const invalid = await page.evaluate(() =>
      window.callum.sendMessage({ conversationId: null, modelId: 'invalid', text: '不能受理' }),
    )
    expect(invalid.ok).toBe(false)
    const overview = await page.evaluate(() => window.callum.getChatOverview(0))
    expect(overview.ok && overview.value.conversations.length).toBe(2)
    await page.screenshot({ path: '.artifacts/screenshots/conversation-connected.png' })
  })

  test('默认读取文件、列目录和搜索不审批，权限管理按需打开并恢复焦点', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const answers = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    for (const text of ['只读文件', '只读目录', '只读搜索']) {
      await expect(input).toBeEnabled()
      const before = await answers.count()
      await input.fill(text)
      await input.press('Enter')
      await expect(answers).toHaveCount(before + 1)
      await expect(answers.last()).toContainText('已完成只读检查。')
      await expect(page.getByRole('region', { name: '工具审批', exact: true })).toHaveCount(0)
    }
    await expect(page.getByLabel('会话目录授权', { exact: true })).toHaveCount(0)
    const trigger = page.getByRole('button', { name: '会话权限', exact: true })
    await trigger.click()
    const dialog = page.getByRole('dialog', { name: '会话权限', exact: true })
    await expect(
      dialog.getByText('暂无额外目录授权。普通读取无需先添加授权。', { exact: true }),
    ).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(trigger).toBeFocused()
  })

  test.describe('逐次读取审批交互', () => {
    test.use({ approvalPolicy: 'always' })

    test('输入框切换三种审批模式，AI 审批和转人工由 Go 服务执行', async ({ desktop, profile }) => {
      const page = await desktop.firstWindow()
      await addTestWorkspace(desktop, page, profile, 'AI 审批项目')
      const trigger = page.getByRole('button', { name: '审批模式', exact: true })
      const menu = page.getByRole('menu')
      const request = menu.getByRole('menuitemradio', { name: /^请求批准/ })
      const assist = menu.getByRole('menuitemradio', { name: /^帮我审批/ })
      const full = menu.getByRole('menuitemradio', { name: /^完全访问权限/ })
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      const panel = page.getByRole('region', { name: '工具审批', exact: true })
      await expect(trigger).toHaveText('请求批准')
      await trigger.focus()
      await trigger.press('Enter')
      await expect(menu.getByRole('menuitemradio')).toHaveCount(3)
      await expect(request).toHaveAttribute('aria-checked', 'true')
      await expect(assist).toBeEnabled()
      await page.screenshot({ path: '.artifacts/screenshots/approval-mode-menu.png' })
      await assist.click()
      await expect(trigger).toHaveText('帮我审批')

      await input.fill('AI 审批目录')
      await input.press('Enter')
      await expect(page.getByText('已查看当前目录。', { exact: true })).toBeVisible()
      await expect(panel).toHaveCount(0)
      const timeline = page.getByRole('region', { name: '调用过程', exact: true })
      const disclosure = timeline.getByRole('button', { name: '调用过程', exact: true })
      await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
      await disclosure.click()
      await timeline
        .getByRole('button', {
          name: /^工具详情：(已运行|已在 \d+s 内运行) .*process\.cwd/,
        })
        .click()
      await expect(timeline.getByRole('button', { name: /^操作分组：/ })).toHaveCount(0)
      await expect(
        page.getByText('AI 审批通过。用户明确要求查看当前目录。', { exact: true }),
      ).toBeVisible()

      await input.fill('AI 审批转人工')
      await input.press('Enter')
      await expect(panel).toContainText('受控审核需要用户确认。')
      await panel.getByRole('button', { name: '拒绝', exact: true }).click()
      await expect(page.getByText('操作已拒绝。', { exact: true })).toBeVisible()
      await trigger.click()
      await full.click()
      await expect(trigger).toHaveText('完全访问权限')
      await page.reload()
      await expect(trigger).toHaveText('完全访问权限')
      await trigger.click()
      await expect(full).toHaveAttribute('aria-checked', 'true')
      await request.click()
      await expect(trigger).toHaveText('请求批准')
      const settings = await page.evaluate(() => window.callum.getExecutionSettings())
      expect(settings).toMatchObject({
        ok: true,
        value: {
          sandboxMode: 'workspace-write',
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
        },
      })
    })

    test('审批位于底部输入区，过程说明和工具步骤在完成及历史重载后保留', async ({
      desktop,
      modelEndpoint,
      profile,
    }) => {
      const page = await desktop.firstWindow()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      await expect(input).toBeEnabled()
      await input.fill('需要审批')
      await input.press('Enter')
      await expect(page.getByRole('heading', { name: '允许读取文件？' })).toBeVisible()
      const panel = page.getByRole('region', { name: '工具审批', exact: true })
      await expect(
        page.getByRole('button', {
          name: '工具详情：读取文件 · 等待审批 fixture.txt',
          exact: true,
        }),
      ).toBeVisible()
      await expect(input).toBeVisible()
      await expect(input).toBeDisabled()
      await expect(panel).toBeFocused()
      await panel.press('Enter')
      await panel.press('Escape')
      await expect(panel).toBeVisible()
      await panel.getByRole('button', { name: '收起工具审批', exact: true }).click()
      await expect(panel.getByRole('button', { name: '仅本次允许', exact: true })).not.toBeVisible()
      expect(modelEndpoint?.requests.filter((request) => request.lastRole === 'tool')).toHaveLength(
        0,
      )
      await panel.getByRole('button', { name: '展开工具审批', exact: true }).click()
      await expect(panel.getByRole('button', { name: '仅本次允许', exact: true })).toBeVisible()
      expect(
        await panel.evaluate((element) => {
          const section = element.closest('section[aria-label="对话内容"]')
          const scroller =
            section?.querySelector('[aria-label="消息记录"]')?.parentElement?.parentElement
          return !!scroller && !scroller.contains(element)
        }),
      ).toBe(true)
      await expect(panel.getByText(join(profile, 'fixture.txt'), { exact: true })).toBeVisible()
      await page.screenshot({
        path: '.artifacts/screenshots/approval-composer-light.png',
        animations: 'disabled',
      })
      await panel.getByText('查看详情', { exact: true }).click()
      await expect(page.getByRole('group', { name: '执行状态', exact: true })).toContainText(
        '等待审批',
      )
      await expect(panel.locator('pre')).toContainText(join(profile, 'fixture.txt'))
      expect(modelEndpoint?.requests.filter((request) => request.lastRole === 'tool')).toHaveLength(
        0,
      )
      await page.reload()
      await page
        .getByRole('region', { name: '最近', exact: true })
        .getByRole('button', { name: '需要审批', exact: true })
        .click()
      await expect(page.getByRole('heading', { name: '允许读取文件？' })).toBeVisible()
      await page.getByRole('button', { name: '仅本次允许' }).click()
      await expect(page.getByText('已读取测试文件。', { exact: true })).toBeVisible()
      await expect(page.getByRole('group', { name: '执行状态', exact: true })).toContainText(
        '已处理',
      )
      const timeline = page.getByRole('region', { name: '调用过程', exact: true })
      await expect(timeline.getByRole('button', { name: '调用过程', exact: true })).toHaveAttribute(
        'aria-expanded',
        'false',
      )
      await timeline.getByRole('button', { name: '调用过程', exact: true }).click()
      await expect(timeline.getByText('准备检查文件。', { exact: true })).toBeVisible()
      const readStep = timeline.getByRole('button', {
        name: '工具详情：已读取 fixture.txt',
        exact: true,
      })
      await readStep.click()
      await expect(timeline.getByText('已保存的结果', { exact: true })).toBeVisible()
      await expect(timeline.getByLabel('工具结果', { exact: true })).toContainText(
        'controlled-file',
      )
      await page.reload()
      await page
        .getByRole('region', { name: '最近', exact: true })
        .getByRole('button', { name: '需要审批', exact: true })
        .click()
      await expect(timeline.getByRole('button', { name: '调用过程', exact: true })).toHaveAttribute(
        'aria-expanded',
        'false',
      )
      await timeline.getByRole('button', { name: '调用过程', exact: true }).click()
      await expect(timeline.getByText('准备检查文件。', { exact: true })).toBeVisible()
      await expect(readStep).toBeVisible()
      await expect(timeline.getByRole('button', { name: /^操作分组：/ })).toHaveCount(0)
      await expect(page.getByRole('button', { name: '仅本次允许' })).not.toBeVisible()
      await expect(input).toBeVisible()
      expect(
        modelEndpoint?.requests.some(
          (request) => request.lastRole === 'tool' && request.text.includes('controlled-file'),
        ),
      ).toBe(true)
      await page.screenshot({ path: '.artifacts/screenshots/conversation-approved.png' })
    })

    test('底部审批在切换会话后恢复，拒绝与停止后保留草稿和自动增高', async ({
      desktop,
      modelEndpoint,
      profile,
    }) => {
      test.setTimeout(90_000)
      if (!modelEndpoint) throw new Error('受控端点不存在')
      const page = await desktop.firstWindow()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      const panel = page.getByRole('region', { name: '工具审批', exact: true })
      const sidebar = page.getByRole('region', { name: '最近', exact: true })
      await expect(input).toBeEnabled({ timeout: 50_000 })
      await input.fill('需要延迟审批')
      await input.press('Enter')
      await expect(page.getByText('准备检查文件。', { exact: true })).toBeVisible()
      await expect(input).toBeEnabled()
      const draft = '审批后继续讨论。\n第二行草稿。'
      await input.fill(draft)
      const draftHeight = await input.evaluate((element) => element.getBoundingClientRect().height)
      modelEndpoint.requestApproval()
      await expect(panel).toBeVisible()
      await expect(input).toBeVisible()
      await expect(input).toBeDisabled()
      await page.getByRole('button', { name: '设置', exact: true }).click()
      await page.getByText('深色', { exact: true }).click()
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
      )
      await sidebar.getByRole('button', { name: '需要延迟审批', exact: true }).click()
      await expect(panel).toBeVisible()
      await page.screenshot({
        path: '.artifacts/screenshots/approval-composer-dark.png',
        animations: 'disabled',
      })
      await panel.getByText('查看详情', { exact: true }).click()
      await expect(panel.getByLabel('完整操作快照')).toContainText(join(profile, 'fixture.txt'))
      const panelBox = await panel.boundingBox(),
        approveBox = await panel
          .getByRole('button', { name: '仅本次允许', exact: true })
          .boundingBox()
      if (!panelBox || !approveBox) throw new Error('审批区域不存在')
      expect(panelBox.y).toBeGreaterThanOrEqual(0)
      expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(
        await page.evaluate(() => innerHeight),
      )
      expect(approveBox.y + approveBox.height).toBeLessThanOrEqual(panelBox.y + panelBox.height)
      expect(
        await page
          .locator('main')
          .evaluate((element) => element.scrollWidth <= element.clientWidth),
      ).toBe(true)
      await page.screenshot({
        path: '.artifacts/screenshots/approval-details-compact.png',
        animations: 'disabled',
      })
      await page.getByRole('button', { name: '新对话', exact: true }).click()
      await expect(panel).not.toBeVisible()
      await expect(input).toHaveValue('')
      await sidebar.getByRole('button', { name: '需要延迟审批', exact: true }).click()
      await expect(panel).toBeVisible()
      expect(modelEndpoint.requests.filter((request) => request.lastRole === 'tool')).toHaveLength(
        0,
      )
      await panel.getByRole('button', { name: '拒绝', exact: true }).click()
      await expect(page.getByText('操作已拒绝。', { exact: true })).toBeVisible()
      await expect(panel).not.toBeVisible()
      await expect(input).toHaveValue(draft)
      await expect(input).toBeFocused()
      await expect
        .poll(() => input.evaluate((element) => element.getBoundingClientRect().height))
        .toBe(draftHeight)
      await input.fill('审批停止')
      await input.press('Enter')
      await expect(panel).toBeVisible()
      const toolCalls = modelEndpoint.requests.filter(
        (request) => request.lastRole === 'tool',
      ).length
      await page.getByRole('button', { name: '停止生成', exact: true }).click()
      await expect(page.getByText('生成已停止', { exact: true })).toBeVisible()
      await expect(panel).not.toBeVisible()
      await expect(input).toBeEnabled()
      expect(modelEndpoint.requests.filter((request) => request.lastRole === 'tool')).toHaveLength(
        toolCalls,
      )
    })

    test('审批提交失败保留完整快照，提交中不能重复操作，可以重新查询待审批状态', async ({
      desktop,
      modelEndpoint,
    }) => {
      const page = await desktop.firstWindow()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      const panel = page.getByRole('region', { name: '工具审批', exact: true })
      await expect(input).toBeEnabled()
      await input.fill('审批提交')
      await input.press('Enter')
      await expect(panel).toBeVisible()
      const snapshot = await panel.getByLabel('完整操作快照').textContent()
      // 仅替换本次隔离进程的 IPC 回包以制造失败；真实 Go 审批保持 pending。
      await desktop.evaluate(({ ipcMain }, channel) => {
        const state: { attempts: number; release: (() => void) | null } = {
          attempts: 0,
          release: null,
        }
        Reflect.set(globalThis, 'approvalFailure', state)
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, async () => {
          state.attempts++
          await new Promise<void>((resolve) => {
            state.release = resolve
          })
          return { ok: false, error: '受控审批提交失败' }
        })
      }, IPC_CHANNELS.decideApproval)
      await panel.getByRole('button', { name: '仅本次允许', exact: true }).click()
      await expect(panel.getByRole('button', { name: '仅本次允许', exact: true })).toBeDisabled()
      await expect(panel.getByRole('button', { name: '拒绝', exact: true })).toBeDisabled()
      await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeDisabled()
      await panel.press('Enter')
      expect(
        await desktop.evaluate(() => Reflect.get(globalThis, 'approvalFailure').attempts),
      ).toBe(1)
      await desktop.evaluate(() => {
        const release: unknown = Reflect.get(globalThis, 'approvalFailure').release
        if (typeof release !== 'function') throw new Error('没有待完成的提交')
        release()
      })
      await expect(panel.getByRole('alert')).toContainText('受控审批提交失败')
      expect(await panel.getByLabel('完整操作快照').textContent()).toBe(snapshot)
      await expect(input).toBeVisible()
      await expect(input).toBeDisabled()
      await panel.getByRole('button', { name: '重新加载审批', exact: true }).click()
      await expect(panel.getByRole('alert')).toHaveCount(0)
      await expect(panel.getByRole('button', { name: '仅本次允许', exact: true })).toBeEnabled()
      expect(await panel.getByLabel('完整操作快照').textContent()).toBe(snapshot)
      expect(modelEndpoint?.requests.filter((request) => request.lastRole === 'tool')).toHaveLength(
        0,
      )
    })
  })

  test('沙箱内项目写入审批展示范围并只执行本次命令', async ({ desktop, profile }) => {
    const page = await desktop.firstWindow()
    await addTestWorkspace(desktop, page, profile, '受控命令项目')
    const project = page.getByRole('region', { name: '受控命令项目', exact: true })
    await project.getByRole('button', { name: '在受控命令项目中新建对话', exact: true }).click()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const panel = page.getByRole('region', { name: '工具审批', exact: true })
    await input.fill('沙箱申请项目写入')
    await input.press('Enter')
    await expect(panel.getByText('沙箱内项目写入', { exact: true })).toBeVisible()
    await expect(panel.getByText('可修改或删除项目内的文件', { exact: false })).toBeVisible()
    const projectPath = await realpath(profile)
    await expect(panel.locator('dd').filter({ hasText: projectPath }).first()).toBeVisible()
    const target = join(profile, 'sandbox-write.txt')
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
    await panel.getByRole('button', { name: '仅本次允许', exact: true }).click()
    await expect.poll(() => readFile(target, 'utf8').catch(() => '')).toBe('controlled')
    await expect(panel).not.toBeVisible()
  })

  test('会话目录写授权覆盖子目录、其他会话隔离并可撤销', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const panel = page.getByRole('region', { name: '工具审批', exact: true })
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    await input.fill('目录审批')
    await input.press('Enter')
    await expect(
      panel.getByText('本会话允许此目录及子目录读取和普通修改', { exact: false }),
    ).toBeVisible()
    await panel.getByRole('button', { name: '本会话允许此目录', exact: true }).click()
    await expect(answer.last()).toContainText('已修改测试文件。')
    await page.getByRole('button', { name: '会话权限', exact: true }).click()
    const permissions = page.getByRole('dialog', { name: '会话权限', exact: true })
    await expect(permissions).toBeVisible()
    await expect(permissions.getByText('读取和普通修改', { exact: true })).toBeVisible()
    await permissions.getByRole('button', { name: '关闭会话权限', exact: true }).click()
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '目录审批', exact: true })
      .click()
    await input.fill('目录再次审批')
    await input.press('Enter')
    await expect(answer.last()).toContainText('已修改测试文件。')
    await expect(panel).not.toBeVisible()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('另一个会话目录审批')
    await input.press('Enter')
    await expect(panel).toBeVisible()
    await panel.getByRole('button', { name: '拒绝', exact: true }).click()
    await expect(input).toBeEnabled()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '目录审批', exact: true })
      .click()
    await page.getByRole('button', { name: '会话权限', exact: true }).click()
    await permissions.getByRole('button', { name: '撤销授权', exact: true }).click()
    await expect(permissions.getByText('已撤销', { exact: false })).toBeVisible()
    await permissions.getByRole('button', { name: '关闭会话权限', exact: true }).click()
    await input.fill('目录撤销后审批')
    await input.press('Enter')
    await expect(panel).toBeVisible()
    await panel.getByRole('button', { name: '拒绝', exact: true }).click()
  })

  test.describe('逐次审批隔离与断连', () => {
    test.use({ approvalPolicy: 'always' })

    test('连续工具审批逐项确认，新目标不会继承上一项决定', async ({
      desktop,
      modelEndpoint,
      profile,
    }) => {
      await writeFile(join(profile, 'fixture.txt.second'), 'second-controlled-file', {
        mode: 0o600,
      })
      const page = await desktop.firstWindow()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      const panel = page.getByRole('region', { name: '工具审批', exact: true })
      await expect(input).toBeEnabled()
      await input.fill('需要连续审批')
      await input.press('Enter')
      await expect(panel.getByText(join(profile, 'fixture.txt'), { exact: true })).toBeVisible()
      await panel.getByText('查看详情', { exact: true }).click()
      await panel.getByRole('button', { name: '仅本次允许', exact: true }).click()
      await expect(
        panel.getByText(join(profile, 'fixture.txt.second'), { exact: true }),
      ).toBeVisible()
      await expect(panel.getByLabel('完整操作快照')).toBeHidden()
      await expect(panel).toBeFocused()
      expect(modelEndpoint?.requests.filter((request) => request.lastRole === 'tool')).toHaveLength(
        0,
      )
      await panel.getByRole('button', { name: '拒绝', exact: true }).click()
      await expect(page.getByText('操作已拒绝。', { exact: true })).toBeVisible()
      await expect(panel).not.toBeVisible()
      await expect(input).toBeEnabled()
    })

    test('待审批时连接中断会保留操作详情并禁用所有决定和停止操作', async ({ desktop }) => {
      const page = await desktop.firstWindow()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      const panel = page.getByRole('region', { name: '工具审批', exact: true })
      await expect(input).toBeEnabled()
      await input.fill('审批服务中断')
      await input.press('Enter')
      await expect(panel).toBeVisible()
      const snapshot = await panel.getByLabel('完整操作快照').textContent()
      await interruptTestBackend(desktop)
      await expect(panel.getByRole('alert')).toContainText('连接已中断')
      for (const name of ['仅本次允许', '拒绝'])
        await expect(panel.getByRole('button', { name, exact: true })).toBeDisabled()
      await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeDisabled()
      expect(await panel.getByLabel('完整操作快照').textContent()).toBe(snapshot)
      await expect(input).toBeVisible()
      await expect(input).toBeDisabled()
      await panel.getByRole('button', { name: '重新加载审批', exact: true }).click()
      await expect(panel.getByRole('alert')).toContainText('连接已中断')
      await expect(panel.getByRole('button', { name: '仅本次允许', exact: true })).toBeDisabled()
    })
  })

  test('失败不会当成成功，长消息在小窗口正常换行', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('失败')
    await input.press('Enter')
    await expect(page.getByRole('alert')).toContainText(/失败|暂不可用/)
    await expect(page.getByRole('group', { name: '执行状态', exact: true })).toContainText(
      '回答失败',
    )
    await expect(page.getByRole('button', { name: '发送消息' })).toBeVisible()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await input.fill('长内容' + 'a'.repeat(3000))
    await input.press('Enter')
    await expect(page.getByText('你好，这是受控回答。', { exact: true })).toBeVisible()
    expect(
      await page
        .getByRole('article', { name: '你的消息', exact: true })
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
    expect(
      await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
    await page.screenshot({ path: '.artifacts/screenshots/conversation-compact.png' })
  })

  testOnMacOS(
    'macOS 关闭窗口保留执行，应用退出释放服务数据锁',
    async ({ desktop, profile, modelEndpoint }) => {
      const page = await desktop.firstWindow()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      await expect(input).toBeEnabled()
      await input.fill('等待窗口恢复')
      await input.press('Enter')
      await expect(page.getByText('仅属于等待窗口恢复的内容')).toBeVisible()
      await page.close()
      expect(modelEndpoint?.cancelled).toBe(0)
      const nextWindow = desktop.waitForEvent('window')
      await desktop.evaluate(({ app }) => {
        app.emit('activate')
      })
      const reopened = await nextWindow
      await reopened
        .getByRole('region', { name: '最近', exact: true })
        .getByRole('button', { name: '等待窗口恢复', exact: true })
        .click()
      await expect(reopened.getByText('仅属于等待窗口恢复的内容')).toBeVisible()
      await desktop.close()
      // 同一目录能再次启动并写入，证明旧服务已释放实例锁；端点仍限定在本机。
      if (!modelEndpoint) throw new Error('测试模型端点不存在')
      expect(await seedModel(profile, modelEndpoint.baseUrl)).toMatch(/^[0-9a-f-]+$/)
    },
  )

  testOnWindows(
    'Windows 关闭最后窗口取消执行、退出应用并释放服务数据锁',
    async ({ desktop, profile, modelEndpoint }) => {
      const page = await desktop.firstWindow()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      await expect(input).toBeEnabled()
      await input.fill('等待窗口退出')
      await input.press('Enter')
      await expect(page.getByText('仅属于等待窗口退出的内容', { exact: true })).toBeVisible()
      const closing = desktop.waitForEvent('close')
      await page.close()
      await closing
      await expect.poll(() => modelEndpoint?.cancelled).toBeGreaterThan(0)
      if (!modelEndpoint) throw new Error('测试模型端点不存在')
      expect(await seedModel(profile, modelEndpoint.baseUrl)).toMatch(/^[0-9a-f-]+$/)
    },
  )

  test('超过 200 轮的历史保留执行状态，逐页回读后可返回最新页面', async ({ desktop }) => {
    // 实际生成并持久化 205 轮，验证旧执行而非只测试协议替身。
    test.setTimeout(60_000)
    const page = await desktop.firstWindow()
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled()
    await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.models[0]) throw new Error('测试模型不存在')
      const modelId = overview.value.models[0].id
      let conversationId: string | null = null
      for (let index = 0; index < 205; index++) {
        const accepted = await window.callum.sendMessage({
          conversationId,
          modelId,
          text: `分页-${index}`,
        })
        if (!accepted.ok) throw new Error(accepted.error)
        conversationId = accepted.value.conversationId
        const deadline = Date.now() + 5000
        while (true) {
          const detail = await window.callum.getConversation(conversationId)
          if (!detail.ok) throw new Error(detail.error)
          if (
            detail.value.runs.find((run) => run.id === accepted.value.runId)?.status === 'completed'
          )
            break
          if (Date.now() > deadline) throw new Error('分页记录生成超时')
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
    })
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '分页-0', exact: true })
      .click()
    const messages = page.getByLabel('消息记录', { exact: true })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const lastAnswerActions = messages
      .getByRole('article', { name: 'Callum 的回答', exact: true })
      .last()
      .getByRole('group', { name: '消息操作', exact: true })
    await expect(messages.getByText('分页-180', { exact: true })).toBeVisible()
    await expect(messages.getByText('分页-0', { exact: true })).not.toBeVisible()
    await input.focus()
    await input.hover()
    await expect(lastAnswerActions).toHaveCSS('opacity', '1')
    await expect(lastAnswerActions.locator('time')).toHaveCSS('opacity', '0')
    for (let oldest = 155; oldest >= 0; oldest = Math.max(0, oldest - 25)) {
      await page.getByRole('button', { name: '更早的消息', exact: true }).click()
      await expect(messages.getByText(`分页-${oldest}`, { exact: true })).toBeVisible()
      await input.focus()
      await input.hover()
      await expect(lastAnswerActions).toHaveCSS('opacity', '0')
      if (oldest === 0) break
    }
    await expect(messages.getByRole('group', { name: '执行状态', exact: true })).toHaveCount(5)
    await expect(messages.getByText('分页-0', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '回到最新消息', exact: true }).click()
    await expect(messages.getByText('分页-204', { exact: true })).toBeInViewport()
    await expect(messages.getByText('分页-0', { exact: true })).not.toBeVisible()
    await input.focus()
    await input.hover()
    await expect(lastAnswerActions).toHaveCSS('opacity', '1')
    await expect(lastAnswerActions.locator('time')).toHaveCSS('opacity', '0')
  })

  test('自有服务异常退出后保留部分回答，重启后可在原任务继续', async ({
    desktop,
    profile,
    modelEndpoint,
  }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await input.fill('等待服务中断')
    await input.press('Enter')
    await expect(page.getByText('仅属于等待服务中断的内容', { exact: true })).toBeVisible()
    const conversationId = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.conversations[0]) throw new Error('会话不存在')
      return overview.value.conversations[0].id
    })
    await interruptTestBackend(desktop)
    await expect(page.getByRole('alert')).toContainText('连接已中断')
    await expect(page.getByRole('group', { name: '执行状态', exact: true })).toHaveText(
      '连接已断开',
    )
    await expect(page.getByRole('button', { name: '重试加载', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '重试加载', exact: true }).click()
    await expect(page.getByRole('button', { name: '重试加载', exact: true })).toBeVisible()
    await expect(page.getByText('仅属于等待服务中断的内容', { exact: true })).toBeVisible()
    await expect(input).toBeDisabled()
    expect(
      modelEndpoint?.requests.filter(
        (request) => request.stream && request.text === '等待服务中断',
      ),
    ).toHaveLength(1)
    await desktop.close()
    const recovered = new ChatService(join(profile, 'backend'), resourceRoot)
    try {
      const detail = await recovered.detail(conversationId)
      const run = detail.runs.at(-1)
      if (!run) throw new Error('缺少中断的原执行')
      expect(run.status).toBe('interrupted')
      expect(detail.messages).toHaveLength(2)
      expect(
        await recovered.continueConversation({
          conversationId,
          runId: run.id,
          modelId: detail.conversation.modelId,
        }),
      ).toEqual({ conversationId, runId: run.id })
      await expect
        .poll(async () => (await recovered.detail(conversationId)).runs.at(-1)?.status)
        .toBe('completed')
      const resumed = await recovered.detail(conversationId)
      expect(resumed.runs.map((item) => item.id)).toEqual([run.id])
      expect(resumed.messages.map((item) => item.id)).toEqual(
        detail.messages.map((item) => item.id),
      )
      expect(resumed.messages.at(-1)?.content[0]?.text).toBe('已在原任务中完成回答。')
    } finally {
      await recovered.close()
    }
  })
})

async function chooseTestDirectory(
  desktop: ElectronApplication,
  path: string | string[] | null,
): Promise<void> {
  // 仅替代操作系统选择器；返回值仍经过生产 IPC、路径检查和真实 Go 服务。
  await desktop.evaluate(({ dialog }, path) => {
    Reflect.set(
      dialog,
      'showOpenDialog',
      async (_parent: unknown, options: { properties?: string[] }) => {
        if (options.properties?.join() !== 'openDirectory,multiSelections')
          throw new Error('选择器未限制为可多选的文件夹')
        return { canceled: path === null, filePaths: path === null ? [] : [path].flat() }
      },
    )
  }, path)
}
async function addTestWorkspace(
  desktop: ElectronApplication,
  page: Page,
  path: string,
  name: string,
): Promise<void> {
  await chooseTestDirectory(desktop, path)
  await page.getByRole('button', { name: '添加项目', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '创建项目', exact: true })
  await dialog.getByRole('textbox', { name: '项目名称', exact: true }).fill(name)
  await dialog.getByRole('button', { name: '添加文件夹', exact: true }).click()
  await dialog.getByRole('button', { name: '创建项目', exact: true }).click()
  await expect(dialog).not.toBeVisible()
  await expect(page.getByRole('region', { name, exact: true })).toBeVisible()
}

function settingsCategory(page: Page, name: string): Locator {
  return page
    .getByRole('navigation', { name: '设置分类', exact: true })
    .getByRole('button', { name, exact: true })
}

async function archiveSettingsEntry(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: '设置', exact: true }).click()
  return settingsCategory(page, '已归档')
}

function archiveSettingsPanel(page: Page): Locator {
  return page.getByRole('region', { name: '已归档', exact: true })
}

async function createSidebarConversations(
  page: Page,
  workspaceId: string | null,
  count: number,
  prefix: string,
): Promise<void> {
  await page.evaluate(
    async ({ workspaceId, count, prefix }) => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.models[0]) throw new Error('侧栏测试模型不存在')
      for (let index = 0; index < count; index++) {
        const accepted = await window.callum.sendMessage({
          conversationId: null,
          workspaceId,
          modelId: overview.value.models[0].id,
          text: `分页-${prefix}-${index + 1}`,
        })
        if (!accepted.ok) throw new Error(accepted.error)
        const deadline = Date.now() + 5000
        while (true) {
          const detail = await window.callum.getConversation(accepted.value.conversationId)
          if (!detail.ok) throw new Error(detail.error)
          if (
            detail.value.runs.find((run) => run.id === accepted.value.runId)?.status === 'completed'
          )
            break
          if (Date.now() > deadline) throw new Error('侧栏测试会话生成超时')
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
    },
    { workspaceId, count, prefix },
  )
}

test.describe('会话与项目管理', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('侧栏双向拖动在标题和列表保存归属，重启后保留历史与附件', async ({
    desktop,
    playwright,
    profile,
  }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    const created = await page.evaluate(() =>
      window.callum.createWorkspace({ name: '拖动验收项目', rootPath: '' }, ''),
    )
    if (!created.ok) throw new Error(created.error)
    const workspaceId = created.value.id
    const recent = page.getByRole('region', { name: '最近', exact: true })
    const project = page.getByRole('region', { name: '拖动验收项目', exact: true })
    const recentHeading = recent.getByRole('button', { name: '最近', exact: true })
    const projectHeading = project.getByRole('button', { name: '拖动验收项目', exact: true })
    const exampleFile = join(profile, '拖动验收附件.txt')
    await writeFile(exampleFile, '拖动前保存的附件。')
    await page.locator('input[type=file]').setInputFiles(exampleFile)
    await input.fill('这是拖动保留的原始消息。')
    await input.press('Enter')
    await expect(page.getByText('你好，这是受控回答。', { exact: true })).toBeVisible()
    const conversationId = await recent
      .locator('button[data-conversation-id]')
      .first()
      .getAttribute('data-conversation-id')
    if (!conversationId) throw new Error('未找到拖动测试对话')
    const row = (group: Locator) =>
      group.locator(`button[data-conversation-id="${conversationId}"]`)
    const expectWorkspace = async (owner: string | null) => {
      await expect
        .poll(async () => {
          const detail = await page.evaluate(
            (id) => window.callum.getConversation(id),
            conversationId,
          )
          return detail.ok ? detail.value.conversation.workspaceId : detail.error
        })
        .toBe(owner)
    }
    const history = page.getByRole('article', { name: '你的消息', exact: true })
    await expect(history.getByText('这是拖动保留的原始消息。', { exact: true })).toBeVisible()
    await expect(history.getByRole('group', { name: '拖动验收附件.txt' })).toBeVisible()
    await input.fill('当前对话草稿')

    await test.step('目标高亮，取消或放到项目外保留原位置，收起项目可接收拖动', async () => {
      await row(recent).hover()
      await page.mouse.down()
      try {
        // Chromium 在第二次移入指针时投递 dragover。
        await projectHeading.hover()
        await projectHeading.hover()
        await expect(project).toHaveAttribute('data-conversation-drop-active', '')
        await expect(project).toHaveCSS('outline-style', 'solid')
        await page.keyboard.press('Escape')
      } finally {
        await page.mouse.up()
      }
      await expect(project).not.toHaveAttribute('data-conversation-drop-active', '')
      await expectWorkspace(null)
      await expect(row(recent)).toBeVisible()
      await row(recent).dragTo(page.getByRole('button', { name: '设置', exact: true }))
      await expectWorkspace(null)
      await expect(row(recent)).toBeVisible()
      await expect(projectHeading).toHaveAttribute('aria-expanded', 'false')
      await row(recent).dragTo(projectHeading)
      await expect(row(recent)).toHaveCount(0)
      await expectWorkspace(workspaceId)
      await expect(projectHeading).toHaveAttribute('aria-expanded', 'false')
      await projectHeading.click()
      await expect(row(project)).toBeVisible()
      await expect(row(project)).toHaveAttribute('aria-current', 'page')
      await expect(input).toHaveValue('当前对话草稿')
    })

    await test.step('收起的最近标题及两个展开后的空列表均可放置', async () => {
      await recentHeading.click()
      await row(project).dragTo(recentHeading)
      await expect(row(project)).toHaveCount(0)
      await expectWorkspace(null)
      await expect(recentHeading).toHaveAttribute('aria-expanded', 'false')
      await recentHeading.click()
      await row(recent).dragTo(project.getByText('暂无聊天', { exact: true }))
      await expect(row(project)).toBeVisible()
      await expectWorkspace(workspaceId)
      await row(project).dragTo(recent.getByText('暂无对话', { exact: true }))
      await expect(row(recent)).toBeVisible()
      await expectWorkspace(null)
    })

    await test.step('可以放到展开列表的其他对话行，持续保持同一会话选中', async () => {
      await createSidebarConversations(page, workspaceId, 1, '项目落点')
      await createSidebarConversations(page, null, 1, '最近落点')
      const projectRow = project.getByRole('button', { name: '分页-项目落点-1', exact: true })
      const recentRow = recent.getByRole('button', { name: '分页-最近落点-1', exact: true })
      await row(recent).dragTo(project.locator('[id^="workspace-conversations-"]'), {
        targetPosition: { x: 4, y: 8 },
      })
      await expect(row(project)).toBeVisible()
      await expect(row(recent)).toHaveCount(0)
      await row(project).dragTo(recentRow)
      await expect(row(recent)).toHaveAttribute('aria-current', 'page')
      await expect(row(project)).toHaveCount(0)
      await row(recent).dragTo(projectRow)
      await expect(row(project)).toHaveAttribute('aria-current', 'page')
      await expect(input).toHaveValue('当前对话草稿')
      await expectWorkspace(workspaceId)
      await projectRow.dragTo(recentRow)
      await expect(
        recent.getByRole('button', { name: '分页-项目落点-1', exact: true }),
      ).toBeVisible()
    })

    await desktop.close()
    const restarted = await playwright._electron.launch({
      args: [projectRoot],
      env: {
        ...process.env,
        CALLUM_USER_DATA_DIR: profile,
        CALLUM_TEST_BACKGROUND: '1',
        CALLUM_BACKEND_EXECUTABLE: '',
      },
    })
    try {
      const reopened = await restarted.firstWindow()
      await waitForCallumReady(reopened)
      const restoredProject = reopened.getByRole('region', { name: '拖动验收项目', exact: true })
      const restoredRecent = reopened.getByRole('region', { name: '最近', exact: true })
      await restoredProject.getByRole('button', { name: '拖动验收项目', exact: true }).click()
      await row(restoredProject).click()
      await expect(row(restoredRecent)).toHaveCount(0)
      await expect(
        restoredRecent.getByRole('button', { name: '分页-项目落点-1', exact: true }),
      ).toBeVisible()
      await expect(
        restoredProject.getByRole('button', { name: '分页-项目落点-1', exact: true }),
      ).toHaveCount(0)
      const restoredHistory = reopened.getByRole('article', { name: '你的消息', exact: true })
      await expect(
        restoredHistory.getByText('这是拖动保留的原始消息。', { exact: true }),
      ).toBeVisible()
      await expect(restoredHistory.getByRole('group', { name: '拖动验收附件.txt' })).toBeVisible()
    } finally {
      await restarted.close()
    }
  })

  test('会话运行时拒绝拖动，侧栏保留来源并显示错误', async ({ desktop }) => {
    test.setTimeout(75_000)
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    const created = await page.evaluate(() =>
      window.callum.createWorkspace({ name: '忙碌拖动项目', rootPath: '' }, ''),
    )
    if (!created.ok) throw new Error(created.error)
    const recent = page.getByRole('region', { name: '最近', exact: true })
    const source = recent.locator('button[data-conversation-id]')
    const target = page.getByRole('button', { name: '忙碌拖动项目', exact: true })
    await input.fill('等待拖动验收结束')
    await input.press('Enter')
    const stop = page.getByRole('button', { name: '停止生成', exact: true })
    await expect(stop).toBeEnabled()
    await source.dragTo(target)
    await expect(page.locator('#app-sidebar').getByRole('alert')).toHaveText('该会话正在执行')
    await expect(source).toBeVisible()
    await target.click()
    const project = page.getByRole('region', { name: '忙碌拖动项目', exact: true })
    await expect(project.getByText('暂无聊天', { exact: true })).toBeVisible()
    await stop.click()
    await expect(stop).toHaveCount(0)
    await source.dragTo(project.getByText('暂无聊天', { exact: true }))
    await expect(source).toHaveCount(0)
    await expect(project.locator('button[data-conversation-id]')).toBeVisible()
  })

  test('侧栏超过五条显示展开入口，各列表独立收放并保留当前会话', async ({ desktop }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled({
      timeout: 50_000,
    })
    const recent = page.getByRole('region', { name: '最近', exact: true })
    const recentRows = recent.locator('button[data-conversation-id]')
    await expect(recent.getByRole('button', { name: '展开显示', exact: true })).toHaveCount(0)
    await createSidebarConversations(page, null, 5, '最近')
    await expect(recentRows).toHaveCount(5)
    await expect(recent.getByRole('button', { name: '展开显示', exact: true })).toHaveCount(0)
    await createSidebarConversations(page, null, 1, '最近新增')
    await expect(recentRows).toHaveCount(5)
    const recentExpand = recent.getByRole('button', { name: '展开显示', exact: true })
    await expect(recentExpand).toBeVisible()
    await expect(recentExpand).toHaveAttribute('aria-expanded', 'false')
    await expect(recentExpand).toHaveCSS('justify-content', 'flex-start')
    await expect(recentExpand).toHaveCSS('font-size', '13px')
    const order = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok) throw new Error(overview.error)
      return overview.value.conversations.map((item) => item.title)
    })
    await expect(recentRows).toHaveText(order.slice(0, 5))
    await recentExpand.press('Enter')
    await expect(recentRows).toHaveText(order)
    const recentCollapse = recent.getByRole('button', { name: '收起显示', exact: true })
    await expect(recentCollapse).toBeFocused()
    await expect(recentCollapse).toHaveAttribute('aria-expanded', 'true')
    const controlledId = await recentCollapse.getAttribute('aria-controls')
    const recentOverflow = page.locator(`[id="${controlledId}"]`)
    await expect(recentOverflow.locator('button[data-conversation-id]')).toHaveCount(1)

    const created = await page.evaluate(() =>
      window.callum.createWorkspace({ name: '五条折叠项目', rootPath: '' }, ''),
    )
    if (!created.ok) throw new Error(created.error)
    const project = page.getByRole('region', { name: '五条折叠项目', exact: true })
    const projectToggle = project.getByRole('button', { name: '五条折叠项目', exact: true })
    await projectToggle.click()
    const projectRows = project.locator('button[data-conversation-id]')
    await expect(project.getByText('暂无聊天', { exact: true })).toBeVisible()
    await createSidebarConversations(page, created.value.id, 5, '项目')
    await expect(projectRows).toHaveCount(5)
    await expect(project.getByRole('button', { name: '展开显示', exact: true })).toHaveCount(0)
    await createSidebarConversations(page, created.value.id, 1, '项目新增')
    await expect(projectRows).toHaveCount(5)
    await expect(recentRows).toHaveCount(6)
    const projectExpand = project.getByRole('button', { name: '展开显示', exact: true })
    const projectCollapse = project.getByRole('button', { name: '收起显示', exact: true })
    await projectExpand.press('Space')
    await expect(projectRows).toHaveCount(6)
    const motion = await projectCollapse.evaluate(async (button: HTMLButtonElement) => {
      const panel = document.getElementById(button.getAttribute('aria-controls') ?? '')
      const projectPanel = panel?.closest('[id^="workspace-conversations-"]')
      if (!panel || !projectPanel) throw new Error('缺少项目会话列表')
      await Promise.all(panel.getAnimations().map((animation) => animation.finished))
      const fullHeight = panel.getBoundingClientRect().height
      const sameTransition =
        getComputedStyle(panel).transition === getComputedStyle(projectPanel).transition
      button.click()
      await Promise.resolve()
      const transition = panel
        .getAnimations()
        .find(
          (item) =>
            item instanceof CSSTransition && item.transitionProperty === 'grid-template-rows',
        )
      if (!transition?.effect) throw new Error('额外会话没有高度过渡')
      transition.currentTime = Number(transition.effect.getTiming().duration) / 2
      const midHeight = panel.getBoundingClientRect().height
      const inert = panel.inert
      button.click()
      await Promise.resolve()
      return {
        fullHeight,
        midHeight,
        inert,
        sameTransition,
        reversedHeight: panel.getBoundingClientRect().height,
      }
    })
    expect(motion.midHeight).toBeGreaterThan(0)
    expect(motion.midHeight).toBeLessThan(motion.fullHeight)
    expect(Math.abs(motion.reversedHeight - motion.midHeight)).toBeLessThan(2)
    expect(motion.inert).toBe(true)
    expect(motion.sameTransition).toBe(true)
    await recentCollapse.press('Space')
    await expect(recentRows).toHaveCount(5)
    await expect(projectRows).toHaveCount(6)
    await projectToggle.dblclick()
    const edit = page.getByRole('dialog', { name: '编辑项目', exact: true })
    await edit.getByRole('button', { name: '取消', exact: true }).click()
    await expect(projectCollapse).toHaveAttribute('aria-expanded', 'true')
    await expect(projectRows).toHaveCount(6)
    await projectToggle.click()
    await expect(projectToggle).toHaveAttribute('aria-expanded', 'false')
    await projectToggle.click()
    await expect(projectRows).toHaveCount(5)
    await expect(projectExpand).toHaveAttribute('aria-expanded', 'false')
    await projectExpand.click()

    const oldest = project.getByRole('button', { name: '分页-项目-1', exact: true })
    await oldest.click()
    await expect(oldest).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      '分页-项目-1',
    )
    await project.getByRole('button', { name: '收起显示', exact: true }).click()
    await expect(projectRows).toHaveCount(5)
    await expect(oldest).toHaveCount(0)
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      '分页-项目-1',
    )
    await mkdir('.artifacts/screenshots', { recursive: true })
    await page.screenshot({ path: '.artifacts/screenshots/sidebar-five-light.png' })
    await project.getByRole('button', { name: '展开显示', exact: true }).click()
    await expect(oldest).toHaveAttribute('aria-current', 'page')
    await oldest.focus()
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menuitem', { name: '置顶', exact: true }).click()
    await expect(projectRows.first()).toHaveText('分页-项目-1')
    await project.getByRole('button', { name: '归档分页-项目-1', exact: true }).click()
    await expect(projectRows).toHaveCount(5)
    await expect(project.getByRole('button', { name: '收起显示', exact: true })).toHaveCount(0)
    await expect(project.getByRole('button', { name: '展开显示', exact: true })).toHaveCount(0)
    await expect(recentRows).toHaveCount(5)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await recentExpand.press('Space')
    await expect(recentRows).toHaveCount(6)
    await expect(recentOverflow).toHaveCSS('transition-duration', '0s')
    await recentCollapse.press('Enter')
    await expect(recentRows).toHaveCount(5)
    await expect(recentExpand).toBeFocused()
    await page.screenshot({ path: '.artifacts/screenshots/sidebar-five-dark-small.png' })
    expect(errors).toEqual([])
  })

  for (const inProject of [false, true]) {
    test(`五条折叠${inProject ? '项目' : '最近'}列表展开后可分页，收起保留已加载记录`, async ({
      desktop,
    }) => {
      test.setTimeout(90_000)
      const page = await desktop.firstWindow()
      await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled({
        timeout: 50_000,
      })
      let workspaceId: string | null = null
      if (inProject) {
        const created = await page.evaluate(() =>
          window.callum.createWorkspace({ name: '分页折叠项目', rootPath: '' }, ''),
        )
        if (!created.ok) throw new Error(created.error)
        workspaceId = created.value.id
      }
      await createSidebarConversations(page, workspaceId, 51, '侧栏分页')
      const pages = await page.evaluate(async (workspaceId) => {
        const load = (offset: number) =>
          workspaceId
            ? window.callum.getWorkspaceConversations(workspaceId, offset)
            : window.callum.getChatOverview(offset)
        return { first: await load(0), second: await load(50) }
      }, workspaceId)
      expect(pages.first.ok && pages.first.value.hasMore).toBe(true)
      expect(pages.second.ok && pages.second.value.conversations).toHaveLength(1)
      await desktop.evaluate(
        ({ ipcMain }, { channel, pages, inProject }) => {
          let requests = 0
          Reflect.set(globalThis, 'sidebarPageOffsets', [])
          ipcMain.removeHandler(channel)
          ipcMain.handle(channel, (_event, ...args) => {
            const offset = Number(args.at(-1))
            Reflect.get(globalThis, 'sidebarPageOffsets').push(offset)
            if (!offset) return pages.first
            if (++requests === 1)
              return new Promise((resolve) =>
                Reflect.set(globalThis, 'releaseSidebarPage', () =>
                  resolve(inProject ? { ok: false, error: '受控分页读取错误' } : pages.second),
                ),
              )
            return pages.second
          })
        },
        {
          channel: inProject
            ? IPC_CHANNELS.getWorkspaceConversations
            : IPC_CHANNELS.getChatOverview,
          pages,
          inProject,
        },
      )
      await page.reload()
      const region = page.getByRole('region', {
        name: inProject ? '分页折叠项目' : '最近',
        exact: true,
      })
      if (inProject) await region.getByRole('button', { name: '分页折叠项目', exact: true }).click()
      const rows = region.locator('button[data-conversation-id]')
      const more = region.getByRole('button', { name: '加载更多对话', exact: true })
      await expect(rows).toHaveCount(5)
      await expect(more).toHaveCount(0)
      await region.getByRole('button', { name: '展开显示', exact: true }).click()
      await expect(rows).toHaveCount(50)
      await more.click()
      await expect(more).toBeDisabled()
      await region.getByRole('button', { name: '收起显示', exact: true }).click()
      await expect(rows).toHaveCount(5)
      await desktop.evaluate(() => Reflect.get(globalThis, 'releaseSidebarPage')())
      if (inProject) await expect(region.getByRole('alert')).toHaveText('受控分页读取错误')
      await region.getByRole('button', { name: '展开显示', exact: true }).click()
      if (inProject) {
        await expect(rows).toHaveCount(50)
        await expect(more).toBeEnabled()
        await more.click()
        await expect(region.getByRole('alert')).toHaveCount(0)
      }
      await expect(rows).toHaveCount(51)
      await expect(more).toHaveCount(0)
      await region.getByRole('button', { name: '收起显示', exact: true }).click()
      await expect(rows).toHaveCount(5)
      await region.getByRole('button', { name: '展开显示', exact: true }).click()
      await expect(rows).toHaveCount(51)
      expect(await desktop.evaluate(() => Reflect.get(globalThis, 'sidebarPageOffsets'))).toEqual(
        inProject ? [0, 50, 50] : [0, 50],
      )
    })
  }

  test('输入区可搜索和新建项目，最近入口与项目选择保留隔离草稿并在发送时绑定', async ({
    desktop,
    profile,
  }) => {
    const firstFolder = join(profile, 'composer-existing-project')
    const newFolder = join(profile, 'composer-new-project')
    await mkdir(firstFolder)
    await mkdir(newFolder)
    const page = await desktop.firstWindow()
    await addTestWorkspace(desktop, page, firstFolder, '输入区项目')
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const trigger = page.getByRole('button', { name: '选择项目', exact: true })
    const picker = page.getByRole('dialog', { name: '选择项目', exact: true })
    await expect(trigger).toHaveText('输入区项目')
    await input.fill('项目草稿')
    await page.getByRole('button', { name: '最近中新建对话', exact: true }).click()
    await expect(trigger).toHaveText('选择项目')
    await input.fill('独立草稿')
    await trigger.click()
    const search = picker.getByRole('combobox', { name: '搜索项目', exact: true })
    await expect(search).toBeFocused()
    await search.fill('没有这个项目')
    await expect(picker.getByText('没有匹配的项目', { exact: true })).toBeVisible()
    await search.fill('输入区')
    await search.press('ArrowDown')
    await search.press('Enter')
    await expect(picker).toHaveCount(0)
    await expect(trigger).toBeFocused()
    await expect(trigger).toHaveText('输入区项目')
    await expect(input).toHaveValue('项目草稿')
    await trigger.click()
    await picker.getByRole('option', { name: '不选择项目', exact: true }).click()
    await expect(input).toHaveValue('独立草稿')
    const before = await page.evaluate(() => window.callum.getChatOverview(0))
    expect(before.ok && before.value.conversations).toHaveLength(0)

    await trigger.click()
    await page.keyboard.press('Escape')
    await expect(picker).toHaveCount(0)
    await expect(trigger).toBeFocused()
    await trigger.click()
    await picker.getByRole('button', { name: '新建项目', exact: true }).click()
    const creation = page.getByRole('dialog', { name: '创建项目', exact: true })
    await expect(creation).toBeVisible()
    await creation.getByRole('button', { name: '取消', exact: true }).click()
    await expect(trigger).toBeFocused()
    await expect(input).toHaveValue('独立草稿')
    await trigger.click()
    await picker.getByRole('button', { name: '新建项目', exact: true }).click()
    await chooseTestDirectory(desktop, newFolder)
    await creation.getByRole('textbox', { name: '项目名称', exact: true }).fill('输入区新项目')
    await creation.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await creation.getByRole('button', { name: '创建项目', exact: true }).click()
    await expect(creation).toHaveCount(0)
    await expect(trigger).toHaveText('输入区新项目')
    await input.fill('从输入区绑定项目')
    await input.press('Enter')
    const project = page.getByRole('region', { name: '输入区新项目', exact: true })
    await expect(
      project.getByRole('button', { name: '从输入区绑定项目', exact: true }),
    ).toBeVisible()
    await expect(page.getByLabel('对话项目', { exact: true })).toHaveCount(0)
    await expect(trigger).toHaveCount(0)
    const details = await page.evaluate(async () => {
      const projects = await window.callum.listWorkspaces(0)
      if (!projects.ok) throw new Error(projects.error)
      const project = projects.value.workspaces.find((item) => item.name === '输入区新项目')
      if (!project) throw new Error('项目未创建')
      const conversations = await window.callum.getWorkspaceConversations(project.id, 0)
      if (!conversations.ok) throw new Error(conversations.error)
      return { projectId: project.id, items: conversations.value.conversations }
    })
    expect(details.items).toEqual([
      expect.objectContaining({ title: '从输入区绑定项目', workspaceId: details.projectId }),
    ])
    await page.reload()
    await project.getByRole('button', { name: '输入区新项目', exact: true }).click()
    await project.getByRole('button', { name: '从输入区绑定项目', exact: true }).click()
    await expect(input).toBeEnabled()
    await expect(page.getByLabel('对话项目', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '最近中新建对话', exact: true }).click()
    await expect(page.getByLabel('对话项目', { exact: true })).toBeVisible()
    await expect(trigger).toHaveText('选择项目')
  })

  test('文件夹侧栏支持空项目、键盘新建、缩进会话与独立最近列表', async ({ desktop, profile }) => {
    test.setTimeout(90_000)
    const folder = join(profile, 'sidebar-project')
    await mkdir(folder)
    const page = await desktop.firstWindow()
    await expect(page.getByRole('button', { name: '添加项目', exact: true })).toBeEnabled({
      timeout: 50_000,
    })
    await addTestWorkspace(desktop, page, folder, '空项目')
    const project = page.getByRole('region', { name: '空项目', exact: true })
    const row = project.getByRole('button', { name: '空项目', exact: true })
    await expect(row).toHaveAttribute('aria-expanded', 'true')
    await expect(row).toHaveCSS('font-size', '13px')
    await expect(project.getByText('暂无聊天', { exact: true })).toBeVisible()
    const projectMenu = project.getByRole('button', { name: '空项目的操作', exact: true })
    const create = project.getByRole('button', { name: '在空项目中新建对话', exact: true })
    await row.focus()
    await page.keyboard.press('Tab')
    await expect(projectMenu).toBeFocused()
    await expect(projectMenu).toHaveCSS('opacity', '1')
    await page.keyboard.press('Tab')
    await expect(create).toBeFocused()
    await expect(create).toHaveCSS('opacity', '1')
    await create.press('Enter')
    await expect(page.getByText('在 空项目 中开始对话。', { exact: true })).toBeVisible()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('项目聊天')
    await input.press('Enter')
    await expect(project.getByRole('button', { name: '项目聊天', exact: true })).toBeVisible()
    await expect(
      project.getByRole('button', { name: '项目聊天', exact: true }).locator('svg'),
    ).toHaveCount(0)
    const recent = page.getByRole('region', { name: '最近', exact: true })
    await expect(recent.getByRole('button', { name: '项目聊天', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('独立聊天')
    await input.press('Enter')
    const independent = recent.getByRole('button', { name: '独立聊天', exact: true })
    await expect(independent).toBeVisible()
    await expect(independent).toHaveCSS('font-size', '13px')
    await expect(independent.locator('svg')).toHaveCount(0)

    const projects = page.getByRole('button', { name: '项目', exact: true })
    const recentToggle = recent.getByRole('button', { name: '最近', exact: true })
    const projectChevron = projects.locator('svg')
    const recentChevron = recentToggle.locator('svg')
    await page.mouse.move(0, 0)
    for (const heading of [projects, recentToggle]) {
      const chevron = heading.locator('svg')
      const label = heading.locator('span')
      await expect(chevron).toHaveCSS('opacity', '0')
      const labelBounds = await label.boundingBox()
      if (!labelBounds) throw new Error('缺少侧栏标题')
      await heading.hover()
      await expect(chevron).toHaveCSS('opacity', '1')
      await expect(chevron).toHaveCSS('rotate', '90deg')
      const chevronBounds = await chevron.boundingBox()
      if (!chevronBounds) throw new Error('缺少侧栏标题箭头')
      expect(chevronBounds.x - (labelBounds.x + labelBounds.width)).toBeCloseTo(4)
      expect((await label.boundingBox())?.x).toBe(labelBounds.x)
      await page.mouse.move(0, 0)
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const resize = await projects.evaluate(async (button: HTMLButtonElement) => {
      const panel = document.getElementById(button.getAttribute('aria-controls') ?? '')
      if (!panel) throw new Error('缺少项目列表')
      const fullHeight = panel.getBoundingClientRect().height
      button.click()
      await Promise.resolve()
      const transition = panel
        .getAnimations()
        .find(
          (item) =>
            item instanceof CSSTransition && item.transitionProperty === 'grid-template-rows',
        )
      if (!transition?.effect) throw new Error('项目列表没有高度过渡')
      transition.currentTime = Number(transition.effect.getTiming().duration) / 2
      const midHeight = panel.getBoundingClientRect().height
      const inert = panel.inert
      button.click()
      await Promise.resolve()
      return { fullHeight, midHeight, inert, reversedHeight: panel.getBoundingClientRect().height }
    })
    expect(resize.midHeight).toBeGreaterThan(0)
    expect(resize.midHeight).toBeLessThan(resize.fullHeight)
    expect(Math.abs(resize.reversedHeight - resize.midHeight)).toBeLessThan(2)
    expect(resize.inert).toBe(true)
    await expect(projects).toHaveAttribute('aria-expanded', 'true')
    await expect(row).toHaveAttribute('aria-expanded', 'true')

    await projects.press('Space')
    await expect(projects).toHaveAttribute('aria-expanded', 'false')
    await expect(project).toHaveCount(0)
    await expect(independent).toBeVisible()
    await expect(projects).toBeFocused()
    await expect(projectChevron).toHaveCSS('opacity', '1')
    await expect(projectChevron).toHaveCSS('rotate', 'none')
    await projects.press('Space')
    await expect(row).toHaveAttribute('aria-expanded', 'true')
    const projectChat = project.getByRole('button', { name: '项目聊天', exact: true })
    await expect(projectChat).toBeVisible()
    await row.click()
    await expect(projectChat).toHaveCount(0)
    await row.click()
    await expect(projectChat).toBeVisible()

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await recentToggle.press('Enter')
    await expect(recentToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(recentChevron).toHaveCSS('opacity', '1')
    await expect(recentChevron).toHaveCSS('rotate', 'none')
    await expect(page.locator('#recent-conversations')).toHaveCSS('transition-duration', '0s')
    await expect(independent).toHaveCount(0)
    await expect(projectChat).toBeVisible()
    await recentToggle.press('Enter')
    await expect(independent).toBeVisible()

    const recentCreate = recent.getByRole('button', { name: '最近中新建对话', exact: true })
    await expect(recentCreate).toHaveCSS('opacity', '1')
    await recentToggle.click()
    await page.mouse.move(0, 0)
    await expect(recentToggle).toBeFocused()
    await expect(recentChevron).toHaveCSS('opacity', '0')
    await expect(recentCreate).toHaveCSS('opacity', '0')
    await recentToggle.click()

    await row.click()
    await page.mouse.move(0, 0)
    await expect(row).toBeFocused()
    await expect(projectMenu).toHaveCSS('opacity', '0')
    await expect(create).toHaveCSS('opacity', '0')
    await row.click()
    for (const [chat, region, title] of [
      [projectChat, project, '项目聊天'],
      [independent, recent, '独立聊天'],
    ] as const) {
      const pin = region.getByRole('button', { name: `置顶${title}`, exact: true })
      const archive = region.getByRole('button', { name: `归档${title}`, exact: true })
      await chat.hover()
      await expect(pin).toHaveCSS('opacity', '1')
      await chat.click()
      await page.mouse.move(0, 0)
      await expect(chat).toBeFocused()
      await expect(pin).toHaveCSS('opacity', '0')
      await expect(archive).toHaveCSS('opacity', '0')
      await expect(chat).toHaveCSS('padding-right', '12px')
      await page.keyboard.press('Tab')
      await expect(pin).toBeFocused()
      await expect(pin).toHaveCSS('opacity', '1')
      await expect(archive).toHaveCSS('opacity', '1')
    }

    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await row.click()
    await expect(projectChat).toHaveCount(0)
    const scroller = page.locator('[data-sidebar-scroll]')
    await scroller.evaluate((element) => {
      const lastSection = element.lastElementChild
      if (!lastSection) throw new Error('缺少侧栏分组')
      // 留半条会话的高度，让同一窗口在项目收放时跨过滚动阈值。
      const contentHeight =
        lastSection.getBoundingClientRect().bottom -
        element.getBoundingClientRect().top +
        element.scrollTop
      element.style.maxHeight = `${Math.ceil(contentHeight + 14)}px`
    })
    const overflowAmount = () =>
      scroller.evaluate((element) => element.scrollHeight - element.clientHeight)
    const actions = [
      page.getByRole('button', { name: '添加项目', exact: true }),
      projectMenu,
      create,
      recentCreate,
    ]
    const actionPositions = () =>
      Promise.all(
        actions.map((action) => action.evaluate((element) => element.getBoundingClientRect().x)),
      )
    expect(await overflowAmount()).toBe(0)
    const before = await actionPositions()
    await row.click()
    await expect(projectChat).toBeVisible()
    await expect.poll(overflowAmount).toBeGreaterThan(0)
    expect(await actionPositions()).toEqual(before)
  })

  test('项目与会话悬停卡片展示现有资料，支持操作、键盘和细滚动条', async ({ desktop, profile }) => {
    const page = await desktop.firstWindow()
    await expect(page.getByRole('button', { name: '添加项目', exact: true })).toBeEnabled()
    await desktop.evaluate(
      ({ app }, homeDirectory) => {
        const getPath = app.getPath.bind(app)
        Reflect.set(app, 'getPath', (name: Parameters<typeof app.getPath>[0]) =>
          name === 'home' ? homeDirectory : getPath(name),
        )
      },
      await realpath(profile),
    )
    await page.reload()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const folder = join(profile, 'hover-primary'),
      otherFolder = join(profile, 'hover-secondary-' + 'long-source-folder-'.repeat(4))
    await Promise.all([mkdir(folder), mkdir(otherFolder)])
    await chooseTestDirectory(desktop, [folder, otherFolder])
    await page.getByRole('button', { name: '添加项目', exact: true }).click()
    const create = page.getByRole('dialog', { name: '创建项目', exact: true })
    await create.getByRole('textbox', { name: '项目名称', exact: true }).fill('悬停项目')
    await create.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await create.getByRole('button', { name: '创建项目', exact: true }).click()
    await expect(create).toHaveCount(0)
    const project = page.getByRole('region', { name: '悬停项目', exact: true })
    const row = project.getByRole('button', { name: '悬停项目', exact: true })
    const preview = page.getByRole('dialog', { name: '项目预览', exact: true })
    await row.hover()
    await expect(preview).toBeVisible()
    await expect(preview).toContainText('~/hover-primary')
    const paths = preview.locator('[data-project-path]')
    const longPath = paths.nth(1)
    await expect(longPath).toHaveText('~/hover-secondary-' + 'long-source-folder-'.repeat(4))
    await expect(longPath).toHaveCSS('text-overflow', 'ellipsis')
    expect(await longPath.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
      true,
    )
    expect(
      await longPath.evaluate((element) => element.getBoundingClientRect().height),
    ).toBeLessThanOrEqual(20)
    await longPath.hover()
    await expect(page.getByRole('tooltip')).toContainText(await realpath(otherFolder))
    await expect(preview).not.toContainText('次聊天')
    const rowBounds = (await row.boundingBox())!,
      previewBounds = (await preview.boundingBox())!
    expect(previewBounds.x).toBeGreaterThan(rowBounds.x + rowBounds.width)
    await preview.hover()
    await preview.getByRole('button', { name: '置顶项目', exact: true }).click()
    await expect(
      preview.getByRole('button', { name: '取消项目置顶', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true')
    await page.screenshot({ path: '.artifacts/screenshots/project-hover-light.png' })
    await preview.getByRole('button', { name: '编辑项目', exact: true }).click()
    const edit = page.getByRole('dialog', { name: '编辑项目', exact: true })
    await expect(edit.getByRole('textbox', { name: '项目名称', exact: true })).toHaveValue(
      '悬停项目',
    )
    await expect(preview).toHaveCount(0)
    await edit.getByRole('button', { name: '取消', exact: true }).click()
    await expect(row).toBeFocused()
    await row.press('ArrowRight')
    await expect(preview.getByRole('button', { name: '取消项目置顶', exact: true })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(paths.first()).toBeFocused()
    await expect(page.getByRole('tooltip')).toContainText(await realpath(folder))
    await page.keyboard.press('Tab')
    await expect(paths.last()).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(preview.getByRole('button', { name: '编辑项目', exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(row).toBeFocused()
    await expect(preview).toHaveCount(0)

    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('项目悬停会话')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    const chat = project.getByRole('button', { name: '项目悬停会话', exact: true })
    const chatPreview = page.getByRole('dialog', { name: '会话预览', exact: true })
    await chat.hover()
    await expect(chatPreview).toContainText('项目悬停会话')
    await expect(chatPreview).toContainText('悬停项目')
    await expect(chatPreview.locator('time')).toHaveText('刚刚')
    await expect(chatPreview.getByRole('button')).toHaveCount(0)
    await chat.click({ button: 'right' })
    await expect(chatPreview).toHaveCount(0)
    await expect(page.getByRole('menuitem', { name: '重命名', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('独立悬停会话')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    const independent = page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '独立悬停会话', exact: true })
    await independent.hover()
    await expect(chatPreview).toContainText('独立悬停会话')
    await expect(chatPreview).not.toContainText('悬停项目')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await independent.hover()
    await expect(chatPreview).toBeVisible()
    await expect(chatPreview).toHaveCSS('background-color', 'rgb(31, 32, 39)')
    const smallCard = (await chatPreview.boundingBox())!
    const windowWidth = await page.evaluate(() => innerWidth)
    expect(smallCard.x).toBeGreaterThanOrEqual(0)
    expect(smallCard.x + smallCard.width).toBeLessThanOrEqual(windowWidth)
    await page.screenshot({ path: '.artifacts/screenshots/conversation-hover-dark.png' })
    const scroller = page.locator('[data-sidebar-scroll]')
    const scrollbarGap = () =>
      scroller.evaluate((element) => {
        const sidebar = element.closest('aside')!
        return (
          sidebar.getBoundingClientRect().right -
          parseFloat(getComputedStyle(sidebar).borderRightWidth) -
          element.getBoundingClientRect().right
        )
      })
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
    await independent.hover()
    await expect(chatPreview).toContainText('独立悬停会话')
    expect(await scrollbarGap()).toBeCloseTo(0)
    await page.getByRole('button', { name: '展开侧栏', exact: true }).click()

    await page.evaluate(async () => {
      for (let index = 0; index < 12; index++) {
        const result = await window.callum.createWorkspace(
          { name: `滚动项目 ${index}`, rootPath: '' },
          '00000000-0000-7000-8000-000000000001',
        )
        if (!result.ok) throw new Error(result.error)
      }
    })
    const empty = page
      .getByRole('region', { name: '滚动项目 11', exact: true })
      .getByRole('button', { name: '滚动项目 11', exact: true })
    await empty.hover()
    await expect(preview).toContainText('未添加文件夹')
    expect(await scrollbarGap()).toBeCloseTo(0)
    await scroller.hover()
    await page.mouse.wheel(0, 300)
    await expect(preview).toHaveCount(0)
    await expect(scroller).toHaveAttribute('data-scrolling', '')
    expect(
      await scroller.evaluate((element) => getComputedStyle(element, '::-webkit-scrollbar').width),
    ).toBe('6px')
    await expect(scroller).not.toHaveAttribute('data-scrolling')
    await expect
      .poll(() =>
        scroller.evaluate((element) =>
          getComputedStyle(element).getPropertyValue('--sidebar-scrollbar-thumb').trim(),
        ),
      )
      .toBe('rgba(0, 0, 0, 0)')
    expect(errors).toEqual([])
    expect(
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isVisible() || window.isFocused()),
      ),
    ).toBe(false)
  })

  test('无目录项目可持续添加、移除源文件夹，取消和并发冲突保留原设置及对话', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const a = join(profile, 'source-a'),
      b = join(profile, 'source-b'),
      c = join(profile, 'source-c')
    await Promise.all([mkdir(a), mkdir(b), mkdir(c)])
    await writeFile(join(a, 'kept.txt'), 'kept-directory-file', { mode: 0o600 })
    await page.getByRole('button', { name: '添加项目', exact: true }).click()
    const create = page.getByRole('dialog', { name: '创建项目', exact: true })
    await create.getByRole('textbox', { name: '项目名称', exact: true }).fill('持续管理的项目')
    await expect(create.getByRole('button', { name: '创建项目', exact: true })).toBeEnabled()
    await create.getByRole('button', { name: '创建项目', exact: true }).click()
    await expect(create).toHaveCount(0)
    const initial = await page.evaluate(() => window.callum.listWorkspaces(0))
    if (!initial.ok || !initial.value.workspaces[0]) throw new Error('无目录项目创建失败')
    const projectId = initial.value.workspaces[0].id
    expect(initial.value.workspaces[0].rootPath).toBe('')
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('无目录也保留的对话')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    const project = page.getByRole('button', { name: '持续管理的项目', exact: true })
    await project.dblclick()
    const edit = page.getByRole('dialog', { name: '编辑项目', exact: true })
    const folders = edit.getByRole('listitem')
    await expect(folders).toHaveCount(0)
    await chooseTestDirectory(desktop, [a, b])
    await edit.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await expect(folders).toHaveCount(2)
    await edit.getByRole('button', { name: '取消', exact: true }).click()
    await project.dblclick()
    await expect(folders).toHaveCount(0)
    await chooseTestDirectory(desktop, [a, b])
    await edit.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await chooseTestDirectory(desktop, a)
    await edit.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await expect(folders).toHaveCount(2)
    await edit.getByRole('button', { name: '将 source-b 设为主要', exact: true }).click()
    await expect(folders.first()).toContainText('source-b')
    await edit.getByRole('button', { name: '移除 source-a', exact: true }).click()
    await chooseTestDirectory(desktop, c)
    await edit.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await chooseTestDirectory(desktop, null)
    await edit.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await expect(folders).toHaveCount(2)
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    await expect(edit).toHaveCount(0)
    const canonicalA = await realpath(a),
      canonicalB = await realpath(b),
      canonicalC = await realpath(c)
    const saved = await page.evaluate(() => window.callum.listWorkspaces(0))
    expect(saved.ok && saved.value.workspaces[0]).toMatchObject({
      id: projectId,
      rootPath: canonicalB,
      otherPaths: [canonicalC],
    })
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      '无目录也保留的对话',
    )
    await page.reload()
    await project.dblclick()
    await expect(folders.first()).toContainText('source-b')
    await expect(folders).toHaveCount(2)
    const forged = await page.evaluate(
      ({ id, a, b, c }) =>
        window.callum.updateWorkspace(
          id,
          {
            name: '伪造目录',
            rootPath: a,
            otherPaths: [c],
            expectedFolders: [b, c],
          },
          crypto.randomUUID(),
        ),
      { id: projectId, a: canonicalA, b: canonicalB, c: canonicalC },
    )
    expect(forged.ok).toBe(false)
    await chooseTestDirectory(desktop, a)
    await edit.getByRole('button', { name: '添加文件夹', exact: true }).click()
    const concurrent = await page.evaluate(
      ({ id, b, c }) =>
        window.callum.updateWorkspace(id, {
          name: '持续管理的项目',
          rootPath: b,
          otherPaths: [],
          expectedFolders: [b, c],
        }),
      { id: projectId, b: canonicalB, c: canonicalC },
    )
    expect(concurrent.ok).toBe(true)
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    await expect(edit.getByRole('alert')).toContainText('文件夹已更新')
    await expect(folders).toHaveCount(3)
    await edit.getByRole('button', { name: '取消', exact: true }).click()
    await project.dblclick()
    await expect(folders).toHaveCount(1)
    await edit.getByRole('button', { name: '移除 source-b', exact: true }).click()
    await expect(folders).toHaveCount(0)
    await expect(edit.getByRole('button', { name: '添加文件夹', exact: true })).toBeFocused()
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    await expect(edit).toHaveCount(0)
    const empty = await page.evaluate(() => window.callum.listWorkspaces(0))
    expect(empty.ok && empty.value.workspaces[0]).toMatchObject({
      id: projectId,
      rootPath: '',
      otherPaths: [],
    })
    await project.dblclick()
    await chooseTestDirectory(desktop, a)
    await edit.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    await expect(edit).toHaveCount(0)
    const attached = await page.evaluate(() => window.callum.listWorkspaces(0))
    expect(attached.ok && attached.value.workspaces[0]).toMatchObject({
      id: projectId,
      rootPath: canonicalA,
      otherPaths: [],
    })
    expect(await readFile(join(a, 'kept.txt'), 'utf8')).toBe('kept-directory-file')
    await page.getByRole('button', { name: '添加项目', exact: true }).click()
    await create.getByRole('textbox', { name: '项目名称', exact: true }).fill('第二个无目录项目')
    await create.getByRole('button', { name: '创建项目', exact: true }).click()
    await expect(create).toHaveCount(0)
    await expect(project).toBeVisible()
    await expect(page.getByRole('button', { name: '第二个无目录项目', exact: true })).toBeVisible()
  })

  test('编辑目录上限包含已有目录，超额选择撤销后可以重试', async ({ desktop, profile }) => {
    const page = await desktop.firstWindow()
    const root = join(profile, 'limit-root')
    const additions = Array.from({ length: 16 }, (_, index) => join(profile, `additional-${index}`))
    await Promise.all([mkdir(root), ...additions.map((path) => mkdir(path))])
    await addTestWorkspace(desktop, page, root, '目录上限项目')
    await page.getByRole('button', { name: '目录上限项目', exact: true }).dblclick()
    const edit = page.getByRole('dialog', { name: '编辑项目', exact: true })
    const add = edit.getByRole('button', { name: '添加文件夹', exact: true })
    await chooseTestDirectory(desktop, additions)
    await add.click()
    await expect(edit.getByRole('alert')).toContainText('最多可添加 16')
    await expect(edit.getByRole('listitem')).toHaveCount(1)
    await chooseTestDirectory(desktop, additions.slice(0, 15))
    await add.click()
    await expect(edit.getByRole('listitem')).toHaveCount(16)
    await expect(add).toBeDisabled()
    await edit.getByRole('button', { name: '移除 additional-0', exact: true }).click()
    await expect(add).toBeEnabled()
    await chooseTestDirectory(desktop, additions[0] ?? null)
    await add.click()
    await expect(edit.getByRole('listitem')).toHaveCount(16)
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    await expect(edit).toHaveCount(0)
    const rows = await page.evaluate(() => window.callum.listWorkspaces(0))
    expect(rows.ok && rows.value.workspaces[0]?.otherPaths).toHaveLength(15)
  })

  test('创建与编辑项目可切换主要目录并置顶，取消保留设置，活动执行拒绝切换', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const firstFolder = join(profile, `first-folder-${'long-name-'.repeat(12)}`),
      secondFolder = join(profile, 'second-folder'),
      removedFolder = join(profile, 'removed-folder')
    await mkdir(firstFolder)
    await mkdir(secondFolder)
    await mkdir(removedFolder)
    await chooseTestDirectory(desktop, null)
    await page.getByRole('button', { name: '添加项目', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '创建项目', exact: true })
    const name = dialog.getByRole('textbox', { name: '项目名称', exact: true })
    await expect(name).toBeFocused()
    await expect(dialog.getByRole('button', { name: '创建项目', exact: true })).toBeDisabled()
    await expect(dialog.getByRole('button', { name: '添加文件夹', exact: true })).toBeEnabled()
    await expect(dialog.getByRole('listitem')).toHaveCount(0)
    await page.screenshot({
      path: '.artifacts/screenshots/create-project-empty.png',
      animations: 'disabled',
    })
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    const before = await page.evaluate(() => window.callum.listWorkspaces(0))
    expect(before.ok && before.value.workspaces).toEqual([])
    await page.getByRole('button', { name: '添加项目', exact: true }).click()
    await name.fill('自定义项目名称')
    await chooseTestDirectory(desktop, [firstFolder, secondFolder, firstFolder])
    await dialog.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await expect(name).toHaveValue('自定义项目名称')
    await expect(dialog.getByTitle(await realpath(firstFolder), { exact: true })).toContainText(
      'first-folder',
    )
    await expect(dialog.getByTitle(await realpath(secondFolder), { exact: true })).toContainText(
      'second-folder',
    )
    await expect(dialog.getByText('其他', { exact: true })).toHaveCount(0)
    const mainDirectory = dialog.getByRole('button', {
      name: '将 second-folder 设为主要',
      exact: true,
    })
    await expect(mainDirectory).toHaveText('设为主要')
    await page.mouse.move(0, 0)
    await name.focus()
    await expect(mainDirectory).toHaveCSS('opacity', '0')
    await dialog.getByTitle(await realpath(secondFolder), { exact: true }).hover()
    await expect(mainDirectory).toHaveCSS('opacity', '1')
    await expect(mainDirectory).toHaveCSS('border-top-width', '1px')
    await expect(mainDirectory).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await dialog.screenshot({
      path: '.artifacts/screenshots/create-project-main-action-hover.png',
      animations: 'disabled',
    })
    await page.mouse.move(0, 0)
    await expect(mainDirectory).toHaveCSS('opacity', '0')
    await mainDirectory.focus()
    await expect(mainDirectory).toHaveCSS('opacity', '1')
    await mainDirectory.press('Enter')
    await expect(dialog.getByRole('listitem').first()).toContainText('second-folder')
    await expect(
      dialog.getByRole('listitem', { name: '主要目录 second-folder', exact: true }),
    ).toBeFocused()
    await expect(
      dialog.getByRole('listitem').filter({ hasText: 'second-folder' }).getByText('主要'),
    ).toBeVisible()
    await chooseTestDirectory(desktop, removedFolder)
    await dialog.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await dialog.getByRole('button', { name: '移除 removed-folder', exact: true }).click()
    await expect(dialog.getByTitle(await realpath(removedFolder), { exact: true })).toHaveCount(0)
    await chooseTestDirectory(desktop, null)
    await dialog.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await expect(dialog.getByTitle(await realpath(secondFolder), { exact: true })).toBeVisible()
    await expect(name).toHaveValue('自定义项目名称')
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    )
    await page.mouse.move(0, 0)
    await page.screenshot({
      path: '.artifacts/screenshots/create-project-folders-light.png',
      animations: 'disabled',
    })
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(page.locator('html')).toHaveClass(/dark/)
    await page.screenshot({
      path: '.artifacts/screenshots/create-project-folders-dark.png',
      animations: 'disabled',
    })
    await page.emulateMedia({ colorScheme: 'light' })
    await expect(page.locator('html')).not.toHaveClass(/dark/)
    await dialog.getByRole('button', { name: '创建项目', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    const result = await page.evaluate(() => window.callum.listWorkspaces(0))
    expect(result.ok && result.value.workspaces).toEqual([
      expect.objectContaining({
        name: '自定义项目名称',
        rootPath: await realpath(secondFolder),
        otherPaths: [await realpath(firstFolder)],
      }),
    ])
    const message = page.getByRole('textbox', { name: '消息', exact: true })
    await message.fill('保留主要目录切换前的对话')
    await message.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '自定义项目名称', exact: true }).dblclick()
    const management = page.getByRole('dialog', { name: '编辑项目', exact: true })
    await expect(
      management.getByTitle(await realpath(secondFolder), { exact: true }),
    ).toContainText('second-folder')
    await expect(management.getByTitle(await realpath(firstFolder), { exact: true })).toContainText(
      'first-folder',
    )
    await expect(management.getByText('其他', { exact: true })).toHaveCount(0)
    const folders = management.getByRole('listitem')
    await expect(folders.first()).toContainText('second-folder')
    const secondaryRow = management.getByTitle(await realpath(firstFolder), { exact: true })
    const secondaryAction = secondaryRow.getByRole('button', { name: /^将 .* 设为主要$/ })
    await page.mouse.move(0, 0)
    await expect(secondaryAction).toHaveCSS('opacity', '0')
    await expect(folders.first().getByText('主要', { exact: true })).toBeVisible()
    await secondaryRow.hover()
    await expect(secondaryAction).toHaveCSS('opacity', '1')
    await expect(secondaryAction).toHaveCSS('border-top-width', '1px')
    await expect(secondaryAction).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await management.screenshot({
      path: '.artifacts/screenshots/project-edit-main-action-hover.png',
      animations: 'disabled',
    })
    await secondaryAction.click()
    await expect(folders.first()).toContainText('first-folder')
    await expect(folders.first().getByText('主要', { exact: true })).toBeVisible()
    await expect(folders.first()).toBeFocused()
    await management.getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '自定义项目名称', exact: true }).dblclick()
    await expect(folders.first()).toContainText('second-folder')
    const originalRow = management.getByTitle(await realpath(firstFolder), { exact: true })
    const originalFolder = originalRow.getByRole('button', { name: /^将 .* 设为主要$/ })
    await expect(originalFolder).toHaveText('设为主要')
    await page.mouse.move(0, 0)
    await expect(originalFolder).toHaveCSS('opacity', '0')
    await originalFolder.focus()
    await expect(originalFolder).toHaveCSS('opacity', '1')
    await originalFolder.press('Space')
    await expect(folders.first()).toContainText('first-folder')
    await expect(originalRow).toBeFocused()
    await management
      .getByRole('textbox', { name: '项目名称', exact: true })
      .fill('切换主要目录的项目')
    await management.getByRole('button', { name: '保存', exact: true }).click()
    await expect(management).toHaveCount(0)
    const changed = await page.evaluate(() => window.callum.listWorkspaces(0))
    expect(changed.ok && changed.value.workspaces).toEqual([
      expect.objectContaining({
        id: result.ok ? result.value.workspaces[0]?.id : '',
        name: '切换主要目录的项目',
        rootPath: await realpath(firstFolder),
        otherPaths: [await realpath(secondFolder)],
      }),
    ])
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      '保留主要目录切换前的对话',
    )
    await page.reload()
    await page.getByRole('button', { name: '切换主要目录的项目', exact: true }).dblclick()
    await expect(folders.first()).toContainText('first-folder')
    await expect(folders.first().getByText('主要', { exact: true })).toBeVisible()
    expect(await management.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    )
    await page.screenshot({
      path: '.artifacts/screenshots/project-edit-folders-light.png',
      animations: 'disabled',
    })

    await chooseTestDirectory(desktop, removedFolder)
    const rejected = await page.evaluate(
      async (unselected) => {
        const selectionId = crypto.randomUUID()
        const selected = await window.callum.chooseWorkspaceDirectories(selectionId)
        if (!selected.ok || !selected.value[0]) throw new Error('测试文件夹选择失败')
        const rootPath = selected.value[0].path
        const input = { name: '伪造其他目录', rootPath, otherPaths: [unselected] }
        const forged = await window.callum.createWorkspace(input, selectionId)
        await window.callum.discardWorkspaceDirectories(selectionId, rootPath)
        const removed = await window.callum.createWorkspace(
          { name: '已移除', rootPath },
          selectionId,
        )
        return [forged.ok, removed.ok]
      },
      await realpath(firstFolder),
    )
    expect(rejected).toEqual([false, false])
    await management.getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '在切换主要目录的项目中新建对话', exact: true }).click()
    await message.fill('等待甲')
    await message.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeVisible()
    await page.getByRole('button', { name: '切换主要目录的项目', exact: true }).dblclick()
    await management
      .getByTitle(await realpath(secondFolder), { exact: true })
      .getByRole('button', { name: /^将 .* 设为主要$/ })
      .click()
    await management.getByRole('textbox', { name: '项目名称', exact: true }).fill('不得保存的名称')
    await management.getByRole('button', { name: '保存', exact: true }).click()
    await expect(management.getByRole('alert')).toContainText('未结束执行')
    await expect(folders.first()).toContainText('second-folder')
    await expect(management.getByRole('textbox', { name: '项目名称', exact: true })).toHaveValue(
      '不得保存的名称',
    )
    const unchanged = await page.evaluate(() => window.callum.listWorkspaces(0))
    expect(unchanged.ok && unchanged.value.workspaces).toEqual(
      changed.ok ? changed.value.workspaces : [],
    )
    await management.getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
  })

  test('项目菜单下方展开且明暗不透明，支持键盘置顶、编辑和归档恢复，并保留目录与草稿', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const folder = join(profile, 'menu-project-a'),
      otherFolder = join(profile, 'menu-project-b')
    await mkdir(folder)
    await mkdir(otherFolder)
    await writeFile(join(folder, 'kept.txt'), 'project-data', { mode: 0o600 })
    const name = '菜单项目甲—用于核对长名称和菜单定位'
    await addTestWorkspace(desktop, page, folder, name)
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('项目归档保留的会话')
    await input.press('Enter')
    const project = page.getByRole('region', { name, exact: true, includeHidden: true })
    await expect(
      project.getByRole('button', { name: '项目归档保留的会话', exact: true }),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    await input.fill('项目会话恢复后的草稿')
    await addTestWorkspace(desktop, page, otherFolder, '菜单项目乙')
    await input.fill('另一个项目的草稿')
    const trigger = project.getByRole('button', {
      name: `${name}的操作`,
      exact: true,
      includeHidden: true,
    })
    await trigger.click()
    const menu = page.getByRole('menu')
    await expect(menu).toHaveAttribute('data-side', 'bottom')
    await expect(menu).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(menu).toHaveCSS('width', '160px')
    await expect(menu.getByRole('menuitem').first()).toHaveCSS('font-size', '14px')
    expect(await menu.getByRole('menuitem').allTextContents()).toEqual([
      '置顶',
      '编辑',
      '归档项目',
      '移除项目',
    ])
    const bounds = await menu.boundingBox(),
      anchor = await trigger.boundingBox()
    expect(
      bounds &&
        anchor &&
        Math.abs(bounds.x - anchor.x) <= 1 &&
        bounds.y >= anchor.y + anchor.height,
    ).toBe(true)
    await expect(
      project.getByRole('button', {
        name: `在${name}中新建对话`,
        exact: true,
        includeHidden: true,
      }),
    ).toHaveCSS('opacity', '1')
    await page.screenshot({
      path: '.artifacts/screenshots/project-menu-light.png',
      animations: 'disabled',
    })
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
    await trigger.press('Enter')
    await page.keyboard.press('Home')
    await expect(menu.getByRole('menuitem', { name: '置顶', exact: true })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(input).toHaveValue('另一个项目的草稿')
    expect(
      await page.evaluate(async () => {
        const result = await window.callum.listWorkspaces(0)
        return result.ok && result.value.workspaces[0]?.name
      }),
    ).toBe(name)
    await page.reload()
    await page.emulateMedia({ colorScheme: 'dark' })
    await trigger.click()
    await expect(menu.getByRole('menuitem', { name: '取消置顶', exact: true })).toBeVisible()
    await expect(menu).toHaveCSS('background-color', 'rgb(31, 32, 39)')
    await page.screenshot({
      path: '.artifacts/screenshots/project-menu-dark.png',
      animations: 'disabled',
    })
    await menu.getByRole('menuitem', { name: '编辑', exact: true }).click()
    const editing = page.getByRole('dialog', { name: '编辑项目', exact: true })
    await expect(editing).toHaveCSS('background-color', 'rgb(23, 24, 29)')
    await expect(editing.getByRole('textbox', { name: '项目名称', exact: true })).toBeFocused()
    await editing.getByRole('button', { name: '取消', exact: true }).click()
    await expect(trigger).toBeFocused()
    await trigger.click()
    await menu.getByRole('menuitem', { name: '归档项目', exact: true }).click()
    await expect(project).toHaveCount(0)
    expect(await readFile(join(folder, 'kept.txt'), 'utf8')).toBe('project-data')
    await expect(page.getByRole('button', { name: '设置', exact: true })).toBeFocused()
    await expect(
      page.locator('#app-sidebar').getByRole('button', { name: '已归档', exact: true }),
    ).toHaveCount(0)
    const archived = await archiveSettingsEntry(page)
    await archived.press('Enter')
    await expect(archived).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(archiveSettingsPanel(page)).toBeVisible()
    await page.getByRole('tab', { name: '项目', exact: true }).click()
    const archivesPanel = archiveSettingsPanel(page)
    await expect(
      archivesPanel.getByRole('button', { name: `取消归档${name}`, exact: true }),
    ).toBeVisible()
    await expect(
      archivesPanel.getByRole('button', { name: `删除${name}`, exact: true }),
    ).toHaveCount(0)
    await page.screenshot({
      path: '.artifacts/screenshots/archived-projects-dark.png',
      animations: 'disabled',
    })
    await archivesPanel.getByRole('button', { name: `取消归档${name}`, exact: true }).click()
    await expect(archivesPanel.getByRole('status')).toContainText('已取消归档项目')
    await settingsCategory(page, '外观').click()
    await expect(archivesPanel).toHaveCount(0)
    await expect(settingsCategory(page, '外观')).toHaveAttribute('aria-current', 'page')
    await project.getByRole('button', { name: '项目归档保留的会话', exact: true }).click()
    // 页面重载只保留服务端数据；重新填写后再次归档，核对本窗口草稿生命周期。
    await input.fill('当前窗口项目草稿')
    await trigger.click()
    await menu.getByRole('menuitem', { name: '归档项目', exact: true }).click()
    await expect(project).toHaveCount(0)
    await (await archiveSettingsEntry(page)).click()
    await page.getByRole('tab', { name: '项目', exact: true }).click()
    await archivesPanel.getByRole('button', { name: `取消归档${name}`, exact: true }).click()
    await project.getByRole('button', { name: '项目归档保留的会话', exact: true }).click()
    await expect(input).toHaveValue('当前窗口项目草稿')
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      '项目归档保留的会话',
    )
    await trigger.click()
    await menu.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
    await trigger.click()
    await menu.getByRole('menuitem', { name: '移除项目', exact: true }).click()
    const deletion = page.getByRole('dialog', { name: '删除项目', exact: true })
    await expect(deletion.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(project).toBeVisible()
    expect(
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isVisible() || window.isFocused()),
      ),
    ).toBe(false)
  })

  test('项目归档拒绝活动执行，置顶与恢复失败保留状态，忙碌和断连禁用修改', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow(),
      folder = join(profile, 'project-errors')
    await mkdir(folder)
    await addTestWorkspace(desktop, page, folder, '错误项目')
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('等待甲')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeEnabled()
    const project = page.getByRole('region', { name: '错误项目', exact: true })
    const trigger = project.getByRole('button', { name: '错误项目的操作', exact: true })
    await trigger.click()
    await page.getByRole('menuitem', { name: '归档项目', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText(/执行/)
    await expect(project).toBeVisible()
    await trigger.click()
    await page.getByRole('menuitem', { name: '置顶', exact: true }).click()
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    await desktop.evaluate(({ ipcMain }, channel) => {
      Reflect.set(globalThis, 'projectPinCalls', 0)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => {
        Reflect.set(
          globalThis,
          'projectPinCalls',
          Number(Reflect.get(globalThis, 'projectPinCalls')) + 1,
        )
        return new Promise((resolve) =>
          Reflect.set(globalThis, 'releaseProjectPin', () =>
            resolve({ ok: false, error: '受控项目置顶失败' }),
          ),
        )
      })
    }, IPC_CHANNELS.setWorkspacePinned)
    await trigger.click()
    await page.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
    await expect(trigger).toBeDisabled()
    await expect(page.getByRole('button', { name: '添加项目', exact: true })).toBeDisabled()
    await page.keyboard.press('Enter')
    expect(await desktop.evaluate(() => Reflect.get(globalThis, 'projectPinCalls'))).toBe(1)
    await desktop.evaluate(() => Reflect.get(globalThis, 'releaseProjectPin')())
    await expect(page.getByRole('alert')).toContainText('受控项目置顶失败')
    await trigger.click()
    await expect(page.getByRole('menuitem', { name: '取消置顶', exact: true })).toBeVisible()
    await page.getByRole('menuitem', { name: '归档项目', exact: true }).click()
    await expect(project).toHaveCount(0)
    const listed = await page.evaluate(() => window.callum.listArchivedWorkspaces(0))
    await desktop.evaluate(
      ({ ipcMain }, { channel, listed }) => {
        let calls = 0
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () =>
          ++calls === 1 ? { ok: false, error: '受控项目归档读取失败' } : listed,
        )
      },
      { channel: IPC_CHANNELS.listArchivedWorkspaces, listed },
    )
    await (await archiveSettingsEntry(page)).click()
    await page.getByRole('tab', { name: '项目', exact: true }).click()
    const archivesPanel = archiveSettingsPanel(page)
    await expect(archivesPanel.getByRole('alert')).toContainText('受控项目归档读取失败')
    await archivesPanel.getByRole('button', { name: '刷新已归档项目', exact: true }).click()
    await desktop.evaluate(({ ipcMain }, channel) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => ({ ok: false, error: '受控项目恢复失败' }))
    }, IPC_CHANNELS.setWorkspaceArchived)
    await archivesPanel.getByRole('button', { name: '取消归档错误项目', exact: true }).click()
    await expect(archivesPanel.getByRole('alert')).toContainText('受控项目恢复失败')
    await expect(
      archivesPanel.getByRole('button', { name: '取消归档错误项目', exact: true }),
    ).toBeEnabled()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(860)
    const bounds = await archivesPanel.boundingBox()
    expect(
      bounds &&
        bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= 860 &&
        bounds.y + bounds.height <= 620,
    ).toBe(true)
    await page.screenshot({
      path: '.artifacts/screenshots/archived-projects-error-compact.png',
      animations: 'disabled',
    })
    await interruptTestBackend(desktop)
    await expect(
      archivesPanel.getByRole('button', { name: '取消归档错误项目', exact: true }),
    ).toBeDisabled()
    await settingsCategory(page, '外观').click()
    await expect(archivesPanel).toHaveCount(0)
  })

  test('归档项目分页和页签切换丢弃迟到查询，恢复不被旧项目快照和通知撤销', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const invalid = await page.evaluate(async () => ({
      pin: await window.callum.setWorkspacePinned('../../invalid', true),
      flag: await window.callum.setWorkspaceArchived(
        '019a4f39-0000-7000-8000-000000000001',
        'true' as unknown as boolean,
      ),
      page: await window.callum.listArchivedWorkspaces(-1),
    }))
    expect(Object.values(invalid).every((result) => !result.ok)).toBe(true)
    for (const name of ['分页项目甲', '分页项目乙']) {
      const folder = join(profile, name)
      await mkdir(folder)
      await addTestWorkspace(desktop, page, folder, name)
      await page.getByRole('button', { name: `${name}的操作`, exact: true }).click()
      await page.getByRole('menuitem', { name: '归档项目', exact: true }).click()
      await expect(page.getByRole('region', { name, exact: true })).toHaveCount(0)
    }
    const listed = await page.evaluate(() => window.callum.listArchivedWorkspaces(0))
    const active = await page.evaluate(() => window.callum.listWorkspaces(0))
    if (!listed.ok || listed.value.workspaces.length !== 2) throw new Error('项目归档准备失败')
    const first = listed.value.workspaces[0]!,
      second = listed.value.workspaces[1]!
    await desktop.evaluate(
      ({ ipcMain }, { channel, listed }) => {
        let calls = 0
        Reflect.set(globalThis, 'projectArchiveOffsets', [])
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, (_event, offset) => {
          Reflect.get(globalThis, 'projectArchiveOffsets').push(offset)
          if (++calls === 1)
            return new Promise((resolve) =>
              Reflect.set(globalThis, 'releaseProjectArchiveList', () => resolve(listed)),
            )
          if (!listed.ok) return listed
          return {
            ok: true,
            value: {
              ...listed.value,
              workspaces: listed.value.workspaces.slice(offset === 0 ? 0 : 1, offset === 0 ? 1 : 2),
              hasMore: offset === 0,
            },
          }
        })
      },
      { channel: IPC_CHANNELS.listArchivedWorkspaces, listed },
    )
    const archived = await archiveSettingsEntry(page)
    await archived.click()
    await page.getByRole('tab', { name: '会话', exact: true }).focus()
    await page.keyboard.press('ArrowRight')
    const archivesPanel = archiveSettingsPanel(page)
    await expect(archivesPanel.getByRole('status')).toContainText('正在加载')
    await page.getByRole('tab', { name: '会话', exact: true }).click()
    await desktop.evaluate(() => Reflect.get(globalThis, 'releaseProjectArchiveList')())
    await expect(archivesPanel.getByRole('tab', { name: '会话', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await expect(archivesPanel.getByText('暂无已归档会话', { exact: true })).toBeVisible()
    await settingsCategory(page, '外观').click()
    await archived.click()
    await page.getByRole('tab', { name: '项目', exact: true }).click()
    await archivesPanel.getByRole('button', { name: '加载更多项目', exact: true }).click()
    await expect(
      archivesPanel.getByRole('button', { name: `取消归档${second.name}`, exact: true }),
    ).toBeVisible()
    expect(await desktop.evaluate(() => Reflect.get(globalThis, 'projectArchiveOffsets'))).toEqual([
      0, 0, 50,
    ])
    await desktop.evaluate(
      ({ ipcMain }, { channel, active }) => {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () => active)
      },
      { channel: IPC_CHANNELS.listWorkspaces, active },
    )
    await archivesPanel.getByRole('button', { name: `取消归档${first.name}`, exact: true }).click()
    await expect(archivesPanel.getByRole('status')).toContainText('已取消归档项目')
    await expect(
      archivesPanel.getByRole('button', { name: `取消归档${first.name}`, exact: true }),
    ).toHaveCount(0)
    await archivesPanel.getByRole('button', { name: '加载更多项目', exact: true }).click()
    await expect(
      archivesPanel.getByRole('button', { name: `取消归档${second.name}`, exact: true }),
    ).toBeVisible()
    await desktop.evaluate(
      ({ BrowserWindow }, { channel, value, revision }) =>
        BrowserWindow.getAllWindows()[0]?.webContents.send(channel, 0, {
          revision,
          change: { kind: 'workspace', value },
        }),
      { channel: IPC_CHANNELS.chatEvent, value: first, revision: listed.value.revision },
    )
    const restored = page.getByRole('region', { name: first.name, exact: true })
    await expect(restored).toBeVisible()
    await restored.getByRole('button', { name: `在${first.name}中新建对话`, exact: true }).click()
    await expect(page.getByText(`在 ${first.name} 中开始对话。`, { exact: true })).toBeVisible()
    await expect(page.getByRole('region', { name: second.name, exact: true })).toHaveCount(0)
    // 查询已接受更新后的项目，随后才到达的旧归档通知不能再次隐藏它。
    await desktop.evaluate(
      ({ ipcMain }, { channel, snapshot }) => {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () => snapshot)
      },
      {
        channel: IPC_CHANNELS.listWorkspaces,
        snapshot: {
          ok: true,
          value: {
            workspaces: [{ ...first, archivedAt: null, updatedAt: Date.now() }],
            hasMore: false,
            revision: listed.value.revision + 100,
          },
        },
      },
    )
    await page.reload()
    await expect(restored).toBeVisible()
    await desktop.evaluate(
      ({ BrowserWindow }, { channel, value, revision }) =>
        BrowserWindow.getAllWindows()[0]?.webContents.send(channel, 0, {
          revision,
          change: { kind: 'workspace', value },
        }),
      { channel: IPC_CHANNELS.chatEvent, value: first, revision: listed.value.revision + 50 },
    )
    await restored.getByRole('button', { name: `在${first.name}中新建对话`, exact: true }).click()
    await expect(page.getByText(`在 ${first.name} 中开始对话。`, { exact: true })).toBeVisible()
  })

  test('悬停快捷置顶不切换会话，重启保留排序，两类会话归档恢复保留内容和草稿', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const folder = join(profile, 'pin-archive-project')
    await mkdir(folder)
    await addTestWorkspace(desktop, page, folder, '归档项目')
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const project = page.getByRole('region', { name: '归档项目', exact: true })
    const recent = page.getByRole('region', { name: '最近', exact: true })
    await input.fill('项目归档会话')
    await input.press('Enter')
    await expect(project.getByRole('button', { name: '项目归档会话', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    for (const title of ['需要置顶的会话', '较新的会话']) {
      await page.getByRole('button', { name: '新对话', exact: true }).click()
      await input.fill(title)
      await input.press('Enter')
      await expect(recent.getByRole('button', { name: title, exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    }
    const older = recent.getByRole('button', { name: '需要置顶的会话', exact: true })
    const pin = recent.getByRole('button', { name: '置顶需要置顶的会话', exact: true })
    const archive = recent.getByRole('button', { name: '归档需要置顶的会话', exact: true })
    await page.mouse.move(0, 0)
    await input.focus()
    await expect(pin).toHaveCSS('opacity', '0')
    await expect(archive).toHaveCSS('opacity', '0')
    await older.hover()
    await expect(pin).toHaveCSS('opacity', '1')
    await expect(archive).toHaveCSS('opacity', '1')
    await expect(pin).toHaveAttribute('title', '置顶聊天')
    await expect(archive).toHaveAttribute('title', '归档聊天')
    await pin.click()
    await expect(
      recent.getByRole('button', { name: '取消置顶需要置顶的会话', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true')
    await expect(recent.getByRole('button', { name: '较新的会话', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(
      await recent
        .locator('button[data-conversation-id]')
        .evaluateAll((buttons) =>
          buttons
            .map((button) => button.textContent?.trim())
            .filter((title) => ['需要置顶的会话', '较新的会话'].includes(title ?? '')),
        ),
    ).toEqual(['需要置顶的会话', '较新的会话'])
    await older.hover()
    await page.screenshot({
      path: '.artifacts/screenshots/conversation-hover-pin-archive.png',
      animations: 'disabled',
    })
    await page.reload()
    await expect(
      recent.getByRole('button', { name: '取消置顶需要置顶的会话', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true')
    expect(
      await page.evaluate(async () => {
        const result = await window.callum.getChatOverview(0)
        return result.ok && result.value.conversations[0]?.title
      }),
    ).toBe('需要置顶的会话')
    await older.click()
    await expect(input).toBeEnabled()
    await input.fill('归档恢复保留的草稿')
    await archive.click()
    await expect(older).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '开始一段新对话', exact: true })).toBeVisible()
    const archives = await archiveSettingsEntry(page)
    await archives.click()
    const archivesPanel = archiveSettingsPanel(page)
    await expect(
      archivesPanel.getByRole('button', { name: '取消归档需要置顶的会话', exact: true }),
    ).toBeVisible()
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(page.locator('html')).toHaveClass(/dark/)
    await page.screenshot({
      path: '.artifacts/screenshots/archived-conversations-dark.png',
      animations: 'disabled',
    })
    await archivesPanel.getByRole('button', { name: '取消归档需要置顶的会话', exact: true }).click()
    await expect(archivesPanel.getByRole('status')).toContainText('已取消归档')
    await expect(archivesPanel.getByText('暂无已归档会话', { exact: true })).toBeVisible()
    await older.click()
    await expect(input).toHaveValue('归档恢复保留的草稿')
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      '需要置顶的会话',
    )
    await older.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
    await expect(pin).toHaveAttribute('aria-pressed', 'false')
    await project.getByRole('button', { name: '归档项目', exact: true }).click()
    await project.getByRole('button', { name: '置顶项目归档会话', exact: true }).click()
    await project
      .getByRole('button', { name: '项目归档会话', exact: true })
      .click({ button: 'right' })
    await page.getByRole('menuitem', { name: '归档聊天', exact: true }).click()
    await expect(project.getByRole('button', { name: '项目归档会话', exact: true })).toHaveCount(0)
    await page.reload()
    await (await archiveSettingsEntry(page)).click()
    await expect(archivesPanel.getByText('归档项目', { exact: true })).toBeVisible()
    await archivesPanel.getByRole('button', { name: '取消归档项目归档会话', exact: true }).click()
    await project.getByRole('button', { name: '归档项目', exact: true }).click()
    await expect(
      project.getByRole('button', { name: '取消置顶项目归档会话', exact: true }),
    ).toBeVisible()
    await expect(recent.getByRole('button', { name: '项目归档会话', exact: true })).toHaveCount(0)
    expect(
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isVisible() || window.isFocused()),
      ),
    ).toBe(false)
  })

  test('归档拒绝活动执行，置顶和恢复失败保留原状态，忙碌禁止重复提交，离线明确报错', async ({
    desktop,
  }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('等待甲')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeEnabled()
    const recent = page.getByRole('region', { name: '最近', exact: true })
    const chat = recent.getByRole('button', { name: '等待甲', exact: true })
    await recent.getByRole('button', { name: '置顶等待甲', exact: true }).click()
    const unpin = recent.getByRole('button', { name: '取消置顶等待甲', exact: true })
    await expect(unpin).toHaveAttribute('aria-pressed', 'true')
    await recent.getByRole('button', { name: '归档等待甲', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText(/正在执行|未结束执行/)
    await expect(chat).toBeVisible()
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    await desktop.evaluate(({ ipcMain }, channel) => {
      Reflect.set(globalThis, 'pinCalls', 0)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => {
        Reflect.set(globalThis, 'pinCalls', Number(Reflect.get(globalThis, 'pinCalls')) + 1)
        return new Promise((resolve) =>
          Reflect.set(globalThis, 'releasePin', () =>
            resolve({ ok: false, error: '受控置顶失败' }),
          ),
        )
      })
    }, IPC_CHANNELS.setConversationPinned)
    await unpin.click()
    await expect(unpin).toBeDisabled()
    await expect(recent.getByRole('button', { name: '归档等待甲', exact: true })).toBeDisabled()
    await page.keyboard.press('Enter')
    expect(await desktop.evaluate(() => Reflect.get(globalThis, 'pinCalls'))).toBe(1)
    await desktop.evaluate(() => Reflect.get(globalThis, 'releasePin')())
    await expect(page.getByRole('alert')).toContainText('受控置顶失败')
    await expect(unpin).toHaveAttribute('aria-pressed', 'true')
    await recent.getByRole('button', { name: '归档等待甲', exact: true }).click()
    await expect(chat).toHaveCount(0)
    const listed = await page.evaluate(() => window.callum.listArchivedConversations(0))
    await desktop.evaluate(
      ({ ipcMain }, { channel, listed }) => {
        let calls = 0
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () =>
          ++calls === 1 ? { ok: false, error: '受控归档读取失败' } : listed,
        )
      },
      { channel: IPC_CHANNELS.listArchivedConversations, listed },
    )
    const archives = await archiveSettingsEntry(page)
    await archives.click()
    const archivesPanel = archiveSettingsPanel(page)
    await expect(archivesPanel.getByRole('alert')).toContainText('受控归档读取失败')
    await archivesPanel.getByRole('button', { name: '刷新已归档会话', exact: true }).click()
    const restore = archivesPanel.getByRole('button', { name: '取消归档等待甲', exact: true })
    await expect(restore).toBeVisible()
    await desktop.evaluate(({ ipcMain }, channel) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => ({ ok: false, error: '受控恢复失败' }))
    }, IPC_CHANNELS.setConversationArchived)
    await restore.click()
    await expect(archivesPanel.getByRole('alert')).toContainText('受控恢复失败')
    await expect(restore).toBeEnabled()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    const bounds = await archivesPanel.boundingBox()
    expect(
      bounds &&
        bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= 860 &&
        bounds.y + bounds.height <= 620,
    ).toBe(true)
    await page.screenshot({
      path: '.artifacts/screenshots/archived-conversations-error-compact.png',
      animations: 'disabled',
    })
    await settingsCategory(page, '外观').click()
    await expect(archivesPanel).toHaveCount(0)
    await interruptTestBackend(desktop)
    await archives.click()
    await expect(archivesPanel.getByRole('alert')).toContainText('连接已中断')
    await expect(
      archivesPanel.getByRole('button', { name: '刷新已归档会话', exact: true }),
    ).toBeDisabled()
  })

  test('已归档会话可在行内取消和软删除，重启后保持结果，失败保留会话', async ({
    desktop,
    playwright,
    profile,
  }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    const deletedTitle = '需删除的归档聊天'
    const keptTitle = '应保留的归档聊天'
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    for (const title of [deletedTitle, keptTitle]) {
      await page.getByRole('button', { name: '新对话', exact: true }).click()
      await input.fill(title)
      await input.press('Enter')
      await expect(page.getByRole('article', { name: 'Callum 的回答', exact: true })).toContainText(
        '你好，这是受控回答。',
      )
      await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
      await page.getByRole('button', { name: `归档${title}`, exact: true }).click()
      await expect(page.getByRole('button', { name: title, exact: true })).toHaveCount(0)
    }

    await (await archiveSettingsEntry(page)).click()
    const archivesPanel = archiveSettingsPanel(page)
    const unarchive = archivesPanel.getByRole('button', {
      name: `取消归档${deletedTitle}`,
      exact: true,
    })
    const remove = archivesPanel.getByRole('button', { name: `删除${deletedTitle}`, exact: true })
    const cancel = archivesPanel.getByRole('button', { name: '取消', exact: true })
    const confirm = archivesPanel.getByRole('button', { name: '确认删除', exact: true })
    await expect(unarchive).toHaveText('取消归档')
    await expect(remove).toHaveText('删除')
    await expect(unarchive.locator('svg')).toHaveCount(0)
    await expect(remove.locator('svg')).toHaveCount(0)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      if (colorScheme === 'dark') await expect(page.locator('html')).toHaveClass(/dark/)
      else await expect(page.locator('html')).not.toHaveClass(/dark/)
      const removeStyle = await remove.evaluate((button) => {
        const style = getComputedStyle(button)
        return { color: style.color, border: style.borderTopColor }
      })
      expect(removeStyle.border).toBe(removeStyle.color)
      expect(removeStyle.color).not.toBe(
        await unarchive.evaluate((button) => getComputedStyle(button).color),
      )
    }
    const removeBounds = await remove.boundingBox()
    const unarchiveBounds = await unarchive.boundingBox()
    expect(removeBounds && unarchiveBounds && removeBounds.x > unarchiveBounds.x).toBe(true)

    await remove.press('Enter')
    await expect(cancel).toBeFocused()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await cancel.press('Enter')
    await expect(remove).toBeFocused()
    await expect(confirm).toHaveCount(0)
    await expect(unarchive).toBeEnabled()

    await remove.click()
    await confirm.click()
    await expect(archivesPanel.getByRole('status')).toContainText(`已删除“${deletedTitle}”`)
    await expect(remove).toHaveCount(0)
    await expect(
      archivesPanel.getByRole('button', { name: `删除${keptTitle}`, exact: true }),
    ).toBeVisible()
    await expect
      .poll(async () => {
        const [archived, recent] = await page.evaluate(() =>
          Promise.all([
            window.callum.listArchivedConversations(0),
            window.callum.getChatOverview(0),
          ]),
        )
        return archived.ok && recent.ok
          ? [...archived.value.conversations, ...recent.value.conversations].map(
              (item) => item.title,
            )
          : []
      })
      .toEqual([keptTitle])

    await desktop.close()
    const restarted = await playwright._electron.launch({
      args: [projectRoot],
      env: {
        ...process.env,
        CALLUM_USER_DATA_DIR: profile,
        CALLUM_TEST_BACKGROUND: '1',
        CALLUM_BACKEND_EXECUTABLE: '',
      },
    })
    try {
      const reopened = await restarted.firstWindow()
      await (await archiveSettingsEntry(reopened)).click()
      const reopenedArchives = archiveSettingsPanel(reopened)
      const kept = reopenedArchives.getByRole('button', { name: `删除${keptTitle}`, exact: true })
      await expect(kept).toBeVisible()
      await expect(
        reopenedArchives.getByRole('button', { name: `删除${deletedTitle}`, exact: true }),
      ).toHaveCount(0)
      await restarted.evaluate(({ ipcMain }, channel) => {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () => ({ ok: false, error: '受控会话删除失败' }))
      }, IPC_CHANNELS.deleteConversation)
      await kept.click()
      const retry = reopenedArchives.getByRole('button', { name: '确认删除', exact: true })
      await retry.click()
      await expect(reopenedArchives.getByRole('alert')).toContainText('受控会话删除失败')
      await expect(retry).toBeEnabled()
      await expect(kept).toBeVisible()
    } finally {
      await restarted.close()
    }
  })

  test('已归档列表按需分页，切换设置丢弃迟到查询，恢复不被旧快照和旧通知撤销', async ({
    desktop,
  }) => {
    const page = await desktop.firstWindow()
    const invalid = await page.evaluate(async () => ({
      pin: await window.callum.setConversationPinned('../../invalid', true),
      flag: await window.callum.setConversationArchived(
        '019a4f39-0000-7000-8000-000000000001',
        'true' as unknown as boolean,
      ),
      page: await window.callum.listArchivedConversations(-1),
    }))
    expect(Object.values(invalid).every((result) => !result.ok)).toBe(true)
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    for (const title of ['分页归档甲', '分页归档乙']) {
      await page.getByRole('button', { name: '新对话', exact: true }).click()
      await input.fill(title)
      await input.press('Enter')
      await expect(
        page
          .getByRole('region', { name: '最近', exact: true })
          .getByRole('button', { name: title, exact: true }),
      ).toBeVisible()
      await expect(page.getByRole('article', { name: 'Callum 的回答', exact: true })).toContainText(
        '你好，这是受控回答。',
      )
      await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
      await page.getByRole('button', { name: `归档${title}`, exact: true }).click()
      await expect(page.getByRole('button', { name: title, exact: true })).toHaveCount(0)
    }
    const listed = await page.evaluate(() => window.callum.listArchivedConversations(0))
    const overview = await page.evaluate(() => window.callum.getChatOverview(0))
    if (!listed.ok || listed.value.conversations.length !== 2) throw new Error('归档准备失败')
    const first = listed.value.conversations[0]!,
      second = listed.value.conversations[1]!
    await desktop.evaluate(
      ({ ipcMain }, { channel, listed }) => {
        let calls = 0
        Reflect.set(globalThis, 'archiveOffsets', [])
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, (_event, offset) => {
          Reflect.get(globalThis, 'archiveOffsets').push(offset)
          if (++calls === 1)
            return new Promise((resolve) =>
              Reflect.set(globalThis, 'releaseArchiveList', () => resolve(listed)),
            )
          if (!listed.ok) return listed
          return {
            ok: true,
            value: {
              ...listed.value,
              conversations: listed.value.conversations.slice(
                offset === 0 ? 0 : 1,
                offset === 0 ? 1 : 2,
              ),
              hasMore: offset === 0,
            },
          }
        })
      },
      { channel: IPC_CHANNELS.listArchivedConversations, listed },
    )
    const archives = await archiveSettingsEntry(page)
    const archivesPanel = archiveSettingsPanel(page)
    await archives.click()
    await expect(archivesPanel.getByRole('status')).toContainText('正在加载')
    await settingsCategory(page, '外观').click()
    await desktop.evaluate(() => Reflect.get(globalThis, 'releaseArchiveList')())
    await expect(archivesPanel).toHaveCount(0)
    await archives.click()
    await expect(
      archivesPanel.getByRole('button', { name: `取消归档${first.title}`, exact: true }),
    ).toBeVisible()
    await archivesPanel.getByRole('button', { name: '加载更多会话', exact: true }).click()
    await expect(
      archivesPanel.getByRole('button', { name: `取消归档${second.title}`, exact: true }),
    ).toBeVisible()
    expect(await desktop.evaluate(() => Reflect.get(globalThis, 'archiveOffsets'))).toEqual([
      0, 0, 50,
    ])
    await desktop.evaluate(
      ({ ipcMain }, { channel, overview }) => {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () => overview)
      },
      { channel: IPC_CHANNELS.getChatOverview, overview },
    )
    await archivesPanel.getByRole('button', { name: `取消归档${first.title}`, exact: true }).click()
    await expect(archivesPanel.getByRole('status')).toContainText('已取消归档')
    await expect(
      archivesPanel.getByRole('button', { name: `取消归档${first.title}`, exact: true }),
    ).toHaveCount(0)
    await archivesPanel.getByRole('button', { name: '加载更多会话', exact: true }).click()
    await expect(
      archivesPanel.getByRole('button', { name: `取消归档${second.title}`, exact: true }),
    ).toBeVisible()
    const restored = page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: first.title, exact: true })
    await expect(restored).toBeVisible()
    await desktop.evaluate(
      ({ BrowserWindow }, { channel, value, revision }) => {
        BrowserWindow.getAllWindows()[0]?.webContents.send(channel, 0, {
          revision,
          change: { kind: 'conversation', value },
        })
      },
      { channel: IPC_CHANNELS.chatEvent, value: first, revision: listed.value.revision },
    )
    await restored.click()
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      first.title,
    )
    await expect(restored).toBeVisible()
    await expect(
      page
        .getByRole('region', { name: '最近', exact: true })
        .getByRole('button', { name: second.title, exact: true }),
    ).toHaveCount(0)
    if (!overview.ok) throw new Error('会话快照准备失败')
    await desktop.evaluate(
      ({ ipcMain }, { channel, snapshot }) => {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () => snapshot)
      },
      {
        channel: IPC_CHANNELS.getChatOverview,
        snapshot: {
          ok: true,
          value: {
            ...overview.value,
            conversations: [{ ...first, archivedAt: null, updatedAt: Date.now() }],
            revision: listed.value.revision + 100,
          },
        },
      },
    )
    await page.reload()
    await expect(restored).toBeVisible()
    await desktop.evaluate(
      ({ BrowserWindow }, { channel, value, revision }) =>
        BrowserWindow.getAllWindows()[0]?.webContents.send(channel, 0, {
          revision,
          change: { kind: 'conversation', value },
        }),
      { channel: IPC_CHANNELS.chatEvent, value: first, revision: listed.value.revision + 50 },
    )
    await restored.click()
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      first.title,
    )
  })

  test('双击项目和两类会话改名，悬停显示操作，取消保留展开状态并恢复焦点', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const folder = join(profile, 'project-with-spaces 项目')
    await mkdir(folder)
    await addTestWorkspace(desktop, page, folder, '双击项目')
    const project = page.getByRole('region', { name: '双击项目', exact: true })
    const projectRow = project.getByRole('button', { name: '双击项目', exact: true })
    const projectMenu = project.getByRole('button', { name: '双击项目的操作', exact: true })
    await page.mouse.move(0, 0)
    await page.getByRole('button', { name: '新对话', exact: true }).focus()
    await expect(projectMenu).toHaveCSS('opacity', '0')
    await projectRow.hover()
    await expect(projectMenu).toHaveCSS('opacity', '1')
    await projectRow.dblclick()
    const edit = page.getByRole('dialog', { name: '编辑项目', exact: true })
    const projectName = edit.getByRole('textbox', { name: '项目名称', exact: true })
    await expect(projectName).toBeFocused()
    expect(
      await projectName.evaluate((input: HTMLInputElement) => [
        input.selectionStart,
        input.selectionEnd,
      ]),
    ).toEqual([0, '双击项目'.length])
    await expect(
      edit
        .getByRole('region', { name: '源文件夹', exact: true })
        .getByTitle(await realpath(folder), { exact: true }),
    ).toContainText('project-with-spaces 项目')
    await expect(edit.getByRole('button', { name: '添加文件夹', exact: true })).toBeEnabled()
    await page.screenshot({
      path: '.artifacts/screenshots/project-edit-light.png',
      animations: 'disabled',
    })
    await projectName.fill('取消的项目名')
    await edit.getByRole('button', { name: '取消', exact: true }).click()
    await expect(projectRow).toBeFocused()
    await expect(projectRow).toHaveAttribute('aria-expanded', 'true')
    await projectRow.click()
    await expect(projectRow).toHaveAttribute('aria-expanded', 'false')
    await projectRow.dblclick()
    await expect(projectName).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(edit).toHaveCount(0)
    await expect(projectRow).toBeFocused()
    await expect(projectRow).toHaveAttribute('aria-expanded', 'false')

    await project.getByRole('button', { name: '在双击项目中新建对话', exact: true }).click()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('项目中的双击会话')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    const projectChat = project.getByRole('button', { name: '项目中的双击会话', exact: true })
    await projectChat.dblclick()
    const rename = page.getByRole('dialog', { name: '重命名会话', exact: true })
    const chatName = rename.getByRole('textbox', { name: '会话标题', exact: true })
    await expect(chatName).toBeFocused()
    expect(
      await chatName.evaluate((input: HTMLInputElement) => [
        input.selectionStart,
        input.selectionEnd,
      ]),
    ).toEqual([0, '项目中的双击会话'.length])
    await page.screenshot({
      path: '.artifacts/screenshots/conversation-rename-light.png',
      animations: 'disabled',
    })
    await chatName.fill('已改名的项目会话')
    await chatName.press('Enter')
    const renamedChat = project.getByRole('button', { name: '已改名的项目会话', exact: true })
    await expect(renamedChat).toBeFocused()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('最近的双击会话')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    const recent = page.getByRole('region', { name: '最近', exact: true })
    const recentChat = recent.getByRole('button', { name: '最近的双击会话', exact: true })
    const menu = page.getByRole('menu')
    await expect(
      recent.getByRole('button', { name: '最近的双击会话的操作', exact: true }),
    ).toHaveCount(0)
    await recentChat.press('Shift+F10')
    await expect(menu).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(recentChat).toBeFocused()
    await recentChat.hover()
    await expect(recentChat.locator('.conversation-title-text')).toHaveCSS('animation-name', 'none')
    await recentChat.dblclick()
    await chatName.fill('没有保存的会话名')
    await page.keyboard.press('Escape')
    await expect(recentChat).toBeFocused()
    await recentChat.press('Shift+F10')
    await menu.getByRole('menuitem', { name: '重命名', exact: true }).press('Enter')
    await expect(chatName).toHaveValue('最近的双击会话')
    const longTitle = '已改名的独立会话，悬停阅读完整标题'
    await chatName.fill(longTitle)
    await rename.getByRole('button', { name: '保存', exact: true }).click()
    const renamedRecent = recent.getByRole('button', { name: longTitle, exact: true })
    await expect(renamedRecent).toBeFocused()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await renamedRecent.hover()
    const titleText = renamedRecent.locator('.conversation-title-text')
    const titleOffset = () =>
      titleText.evaluate(
        (element) =>
          element.getBoundingClientRect().left -
          element.parentElement!.getBoundingClientRect().left,
      )
    await expect.poll(titleOffset).toBeLessThan(-2)
    await expect
      // 末端仅停留约 800ms，默认逐步增至一秒的采样可能错过完整的停留窗口。
      .poll(
        () =>
          titleText.evaluate(
            (element) =>
              element.getBoundingClientRect().right -
              element.parentElement!.getBoundingClientRect().right,
          ),
        { intervals: [50, 100] },
      )
      .toBeLessThan(1)
    await expect.poll(titleOffset).toBeCloseTo(0)
    await page.mouse.move(0, 0)
    await expect(titleText).toHaveCSS('animation-name', 'none')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await renamedRecent.hover()
    await expect(titleText).toHaveCSS('animation-name', 'none')

    await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
    await renamedRecent.click({ button: 'right' })
    await expect(menu).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(renamedRecent).toBeFocused()
    await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
    await projectRow.dblclick()
    await projectName.fill('已改名的项目')
    await projectName.press('Enter')
    const renamedProject = page.getByRole('region', { name: '已改名的项目', exact: true })
    await expect(renamedProject).toBeVisible()
    await expect(
      renamedProject.getByRole('button', { name: '已改名的项目', exact: true }),
    ).toBeFocused()

    await interruptTestBackend(desktop)
    await expect(renamedRecent).not.toHaveAttribute('aria-haspopup', 'menu')
    await renamedRecent.press('Shift+F10')
    await expect(menu).toHaveCount(0)
    await renamedRecent.dblclick()
    await renamedProject.getByRole('button', { name: '已改名的项目', exact: true }).dblclick()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isVisible() || window.isFocused()),
      ),
    ).toBe(false)
  })

  test('管理项目和会话，保留分组草稿，软删除后重新添加恢复', async ({ desktop, profile }) => {
    const page = await desktop.firstWindow()
    const folder = join(profile, 'project')
    await mkdir(folder)
    await writeFile(join(folder, 'kept.txt'), 'original', { mode: 0o600 })
    await addTestWorkspace(desktop, page, folder, '产品计划')
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const workspace = page.getByRole('region', { name: '产品计划', exact: true })
    await expect(page.getByText('在 产品计划 中开始对话。', { exact: true })).toBeVisible()
    await input.fill('项目草稿')
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(input).toHaveValue('')
    await input.fill('独立草稿')
    await workspace.getByRole('button', { name: '在产品计划中新建对话', exact: true }).click()
    await expect(input).toHaveValue('项目草稿')
    await input.fill('项目提问')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).not.toBeVisible()
    await expect(workspace.getByRole('button', { name: '项目提问', exact: true })).toBeVisible()
    await expect(
      page
        .getByRole('region', { name: '最近', exact: true })
        .getByRole('button', { name: '项目提问', exact: true }),
    ).toHaveCount(0)
    await workspace
      .getByRole('button', { name: '项目提问', exact: true })
      .click({ button: 'right' })
    await page.getByRole('menuitem', { name: '重命名', exact: true }).click()
    const rename = page.getByRole('dialog', { name: '重命名会话', exact: true })
    await expect(rename.getByRole('textbox', { name: '会话标题', exact: true })).toBeFocused()
    await rename.getByRole('textbox', { name: '会话标题', exact: true }).fill('讨论 <方案> & 计划')
    await rename.getByRole('textbox', { name: '会话标题', exact: true }).press('Enter')
    await expect(
      workspace.getByRole('button', { name: '讨论 <方案> & 计划', exact: true }),
    ).toBeVisible()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(input).toHaveValue('独立草稿')
    await input.fill('独立提问')
    await input.press('Enter')
    await expect(
      page
        .getByRole('region', { name: '最近', exact: true })
        .getByRole('button', { name: '独立提问', exact: true }),
    ).toBeVisible()
    await page.getByRole('button', { name: '产品计划的操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
    const edit = page.getByRole('dialog', { name: '编辑项目', exact: true })
    await expect(edit.getByTitle(await realpath(folder), { exact: true })).toBeVisible()
    await edit.getByRole('textbox', { name: '项目名称', exact: true }).fill('开发项目')
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    const renamedWorkspace = page.getByRole('region', { name: '开发项目', exact: true })
    await expect(renamedWorkspace).toBeVisible()
    await page.screenshot({
      path: '.artifacts/screenshots/workspaces-light.png',
      animations: 'disabled',
    })
    await page.reload()
    await page.getByRole('button', { name: '开发项目', exact: true }).click()
    await renamedWorkspace.getByRole('button', { name: '讨论 <方案> & 计划', exact: true }).click()
    await input.fill('会话草稿')
    await page.getByRole('button', { name: '开发项目的操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '移除项目', exact: true }).click()
    const deletion = page.getByRole('dialog', { name: '删除项目', exact: true })
    await expect(deletion.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(deletion).not.toBeVisible()
    await expect(renamedWorkspace).toBeVisible()
    await page.getByRole('button', { name: '开发项目的操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
    await edit.getByRole('textbox', { name: '项目名称', exact: true }).fill('不保存的名称')
    await edit.getByRole('button', { name: '移除本地项目', exact: true }).click()
    await expect(deletion).toBeVisible()
    await expect(deletion.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await expect(deletion.getByText('开发项目', { exact: true })).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(deletion).toHaveCount(0)
    await expect(renamedWorkspace).toBeVisible()
    await expect(page.getByRole('button', { name: '开发项目的操作', exact: true })).toBeFocused()
    await page.getByRole('button', { name: '开发项目的操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
    await edit.getByRole('button', { name: '移除本地项目', exact: true }).click()
    await page
      .getByRole('dialog', { name: '删除项目', exact: true })
      .getByRole('button', { name: '确认删除', exact: true })
      .click()
    await expect(renamedWorkspace).not.toBeVisible()
    await expect(page.getByRole('heading', { name: '开始一段新对话', exact: true })).toBeVisible()
    expect(await readFile(join(folder, 'kept.txt'), 'utf8')).toBe('original')
    await addTestWorkspace(desktop, page, folder, '恢复项目')
    await page
      .getByRole('region', { name: '恢复项目', exact: true })
      .getByRole('button', { name: '讨论 <方案> & 计划', exact: true })
      .click()
    await expect(input).toHaveValue('')
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      '项目提问',
    )
    await expect(
      page
        .getByRole('region', { name: '最近', exact: true })
        .getByRole('button', { name: '独立提问', exact: true }),
    ).toBeVisible()
  })

  test('执行中拒绝删除，停止后可删除会话；取消选择和重复目录保持原状', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const folder = join(profile, 'project')
    await mkdir(folder)
    await chooseTestDirectory(desktop, null)
    await page.getByRole('button', { name: '添加项目', exact: true }).click()
    const cancelledCreation = page.getByRole('dialog', { name: '创建项目', exact: true })
    await cancelledCreation.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await expect(
      cancelledCreation.getByRole('button', { name: '创建项目', exact: true }),
    ).toBeDisabled()
    await cancelledCreation.getByRole('button', { name: '取消', exact: true }).click()
    await addTestWorkspace(desktop, page, folder, '运行项目')
    await chooseTestDirectory(desktop, folder)
    await page.getByRole('button', { name: '添加项目', exact: true }).click()
    const addition = page.getByRole('dialog', { name: '创建项目', exact: true })
    await addition.getByRole('button', { name: '添加文件夹', exact: true }).click()
    await addition.getByRole('button', { name: '创建项目', exact: true }).click()
    await expect(addition.getByRole('alert')).toBeVisible()
    await addition.getByRole('button', { name: '取消', exact: true }).click()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('等待甲')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '运行项目的操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '移除项目', exact: true }).click()
    let deletion = page.getByRole('dialog', { name: '删除项目', exact: true })
    await deletion.getByRole('button', { name: '确认删除', exact: true }).click()
    await expect(deletion.getByRole('alert')).toContainText('未结束执行')
    await deletion.getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '等待甲', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '删除会话', exact: true }).click()
    deletion = page.getByRole('dialog', { name: '删除会话', exact: true })
    await deletion.getByRole('button', { name: '确认删除', exact: true }).click()
    await expect(deletion.getByRole('alert')).toBeVisible()
    await deletion.getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(page.getByRole('button', { name: '继续任务', exact: true })).toBeVisible()
    await input.fill('将清除的草稿')
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '等待甲', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '删除会话', exact: true }).click()
    await page
      .getByRole('dialog', { name: '删除会话', exact: true })
      .getByRole('button', { name: '确认删除', exact: true })
      .click()
    await expect(page.getByRole('button', { name: '等待甲', exact: true })).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '开始一段新对话', exact: true })).toBeVisible()
    await page.reload()
    await page.getByRole('button', { name: '运行项目', exact: true }).click()
    await expect(page.getByRole('button', { name: '等待甲', exact: true })).toHaveCount(0)
    await expect(
      page
        .getByRole('region', { name: '运行项目', exact: true })
        .getByRole('button', { name: '在运行项目中新建对话', exact: true }),
    ).toBeVisible()
  })

  test('删除与切换后丢弃迟到的详情和项目列表', async ({ desktop, profile }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await waitForCallumReady(page)
    await expect(input).toBeEnabled()
    for (const text of ['会话甲', '会话乙']) {
      await page.getByRole('button', { name: '新对话', exact: true }).click()
      await input.fill(text)
      await input.press('Enter')
      await expect(page.getByRole('article', { name: 'Callum 的回答', exact: true })).toContainText(
        '你好，这是受控回答。',
      )
      await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeVisible()
    }
    const snapshots = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok) throw new Error(overview.error)
      return Promise.all(
        overview.value.conversations.map(async (item) => ({
          id: item.id,
          title: item.title,
          result: await window.callum.getConversation(item.id),
        })),
      )
    })
    const first = snapshots.find((item) => item.title === '会话甲')!
    await desktop.evaluate(
      ({ ipcMain }, { snapshots, firstId, channel }) => {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, (_event, id: string) => {
          const result = snapshots.find((item) => item.id === id)?.result
          if (id !== firstId) return result
          return new Promise((resolve) =>
            Reflect.set(globalThis, 'releaseConversationDetail', () => resolve(result)),
          )
        })
      },
      { snapshots, firstId: first.id, channel: IPC_CHANNELS.getConversation },
    )
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '会话甲', exact: true })
      .click()
    await expect(page.getByText('正在加载消息…', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '会话甲', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '删除会话', exact: true }).click()
    await page
      .getByRole('dialog', { name: '删除会话', exact: true })
      .getByRole('button', { name: '确认删除', exact: true })
      .click()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '会话乙', exact: true })
      .click()
    await desktop.evaluate(() => {
      Reflect.get(globalThis, 'releaseConversationDetail')()
    })
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toContainText(
      '会话乙',
    )
    await expect(page.getByRole('button', { name: '会话甲', exact: true })).toHaveCount(0)
    const folder = join(profile, 'late-project')
    await mkdir(folder)
    await addTestWorkspace(desktop, page, folder, '迟到项目')
    const listed = await page.evaluate(async () => {
      const result = await window.callum.listWorkspaces(0)
      if (!result.ok) throw new Error(result.error)
      return window.callum.getWorkspaceConversations(result.value.workspaces[0]!.id, 0)
    })
    await desktop.evaluate(
      ({ ipcMain }, { channel, result }) => {
        ipcMain.removeHandler(channel)
        ipcMain.handle(
          channel,
          () =>
            new Promise((resolve) =>
              Reflect.set(globalThis, 'releaseWorkspaceList', () => resolve(result)),
            ),
        )
      },
      { channel: IPC_CHANNELS.getWorkspaceConversations, result: listed },
    )
    await page.getByRole('button', { name: '迟到项目', exact: true }).click()
    await page.getByRole('button', { name: '迟到项目', exact: true }).click()
    await expect(
      page
        .getByRole('region', { name: '迟到项目', exact: true })
        .getByText('正在加载对话…', { exact: true }),
    ).toBeVisible()
    await page.getByRole('button', { name: '迟到项目的操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '移除项目', exact: true }).click()
    await page
      .getByRole('dialog', { name: '删除项目', exact: true })
      .getByRole('button', { name: '确认删除', exact: true })
      .click()
    await desktop.evaluate(() => {
      Reflect.get(globalThis, 'releaseWorkspaceList')()
    })
    await expect(page.getByRole('region', { name: '迟到项目', exact: true })).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '开始一段新对话', exact: true })).toBeVisible()
  })

  test('保存失败保留原名和输入，忙碌时阻止重复操作，支持深色与小窗口', async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const folder = join(profile, 'project')
    await mkdir(folder)
    await addTestWorkspace(desktop, page, folder, '界面验证项目')
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('radio', { name: '深色', exact: false }).focus()
    await page.keyboard.press('Space')
    await page.getByRole('button', { name: '界面验证项目的操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '编辑项目', exact: true })
    const name = dialog.getByRole('textbox', { name: '项目名称', exact: true })
    await name.fill('输入会保留的名称')
    await desktop.evaluate(({ ipcMain }, channel) => {
      Reflect.set(globalThis, 'workspaceRenameCalls', 0)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => {
        Reflect.set(
          globalThis,
          'workspaceRenameCalls',
          Number(Reflect.get(globalThis, 'workspaceRenameCalls')) + 1,
        )
        return new Promise((resolve) =>
          Reflect.set(globalThis, 'releaseWorkspaceRename', () =>
            resolve({ ok: false, error: '受控保存失败，请重新核对。' }),
          ),
        )
      })
    }, IPC_CHANNELS.updateWorkspace)
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
    await expect(dialog.getByRole('button', { name: '移除本地项目', exact: true })).toBeDisabled()
    await expect(dialog.getByRole('button', { name: '关闭对话框', exact: true })).toBeDisabled()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    expect(await desktop.evaluate(() => Reflect.get(globalThis, 'workspaceRenameCalls'))).toBe(1)
    await desktop.evaluate(() => {
      Reflect.get(globalThis, 'releaseWorkspaceRename')()
    })
    await expect(dialog.getByRole('alert')).toContainText('受控保存失败')
    await expect(name).toHaveValue('输入会保留的名称')
    await expect(
      page.getByRole('region', { name: '界面验证项目', exact: true, includeHidden: true }),
    ).toBeAttached()
    const bounds = await dialog.boundingBox()
    expect(
      bounds &&
        bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= 860 &&
        bounds.y + bounds.height <= 620,
    ).toBe(true)
    await page.screenshot({
      path: '.artifacts/screenshots/workspace-edit-dark-compact.png',
      animations: 'disabled',
    })
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await expect(
      page.getByRole('button', { name: '界面验证项目的操作', exact: true }),
    ).toBeFocused()
    const invalid = await page.evaluate(async () => ({
      identifier: await window.callum.deleteWorkspace('../../invalid'),
      name: await window.callum.renameConversation(
        '019a4f39-0000-7000-8000-000000000001',
        '中'.repeat(342),
      ),
      path: await window.callum.createWorkspace(
        { name: '伪造目录', rootPath: '/arbitrary-path' },
        crypto.randomUUID(),
      ),
      page: await window.callum.listWorkspaces(-1),
    }))
    expect(Object.values(invalid).every((result) => !result.ok)).toBe(true)
  })
})

test.describe('输入框技能', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的原生服务')

  test('技能消息在附件下方同行展示，长正文换行且历史重载保留样式', async ({ desktop, profile }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 30_000 })
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(860)

    const file = join(profile, '技能样本.txt')
    await writeFile(file, '技能消息的受控样本。')
    await input.fill('/pdf')
    await page.getByRole('option', { name: /^pdf\b/ }).click()
    await page
      .locator('form')
      .filter({ has: input })
      .locator('input[type=file]')
      .setInputFiles(file)
    await input.fill('解析一下')
    await input.press('Enter')

    const messages = page.getByRole('article', { name: '你的消息', exact: true })
    const first = messages.first()
    const bubble = first.locator('[data-user-message-text]')
    const marker = bubble.locator('[data-user-message-skill]')
    const body = bubble.locator('[data-user-message-skill-body]')
    const attachment = first.getByRole('group', { name: '技能样本.txt', exact: true })
    await expect(marker).toHaveText('pdf')
    await expect(body).toHaveText('解析一下')
    await expect(bubble).not.toContainText('完成以下任务')
    await expect(attachment).toBeVisible()
    const [bubbleBox, markerBox, bodyBox, attachmentBox] = await Promise.all([
      bubble.boundingBox(),
      marker.boundingBox(),
      body.boundingBox(),
      attachment.boundingBox(),
    ])
    if (!bubbleBox || !markerBox || !bodyBox || !attachmentBox) throw new Error('技能消息布局缺失')
    expect(markerBox.x + markerBox.width).toBeLessThan(bodyBox.x)
    expect(
      Math.abs(markerBox.y + markerBox.height / 2 - (bodyBox.y + bodyBox.height / 2)),
    ).toBeLessThan(4)
    expect(attachmentBox.y + attachmentBox.height).toBeLessThan(bubbleBox.y)
    expect(attachmentBox.x + attachmentBox.width).toBeCloseTo(bubbleBox.x + bubbleBox.width, 0)
    await page.screenshot({ path: '.artifacts/screenshots/history-skill-message.png' })

    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    const saved = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      const conversation = overview.ok ? overview.value.conversations[0] : undefined
      if (!conversation) throw new Error('测试对话不存在')
      const detail = await window.callum.getConversation(conversation.id)
      if (!detail.ok) throw new Error(detail.error)
      return {
        title: conversation.title,
        content: detail.value.messages.find((item) => item.role === 'user')?.content,
      }
    })
    expect(saved.title).not.toContain('请使用技能')
    expect(saved.content?.find((block) => block.type === 'skill')).toMatchObject({ name: 'pdf' })
    expect(saved.content?.find((block) => block.type === 'text')?.text).toBe('解析一下')
    await first.getByRole('button', { name: '编辑提问', exact: true }).press('Enter')
    const editForm = first.getByRole('form', { name: '编辑最后一条提问', exact: true })
    const editInput = editForm.getByRole('textbox', { name: '编辑提问', exact: true })
    await expect(editInput).toHaveValue('解析一下')
    await expect(editForm.getByRole('button', { name: '移除技能 pdf', exact: true })).toBeVisible()
    await editInput.fill('解析这份文件')
    await editForm.getByRole('button', { name: '重新发送', exact: true }).click()
    await expect(body).toHaveText('解析这份文件')
    await expect(marker).toHaveText('pdf')
    await expect(attachment).toBeVisible()
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)

    const longBody = '这是一段需要在窄窗口自然换行的历史正文。'.repeat(10) + '\n保留第二段。'
    const storedText = `请使用技能 "Presentations" 完成以下任务：\n${longBody}`
    await input.fill(storedText)
    await input.press('Enter')
    await expect(messages).toHaveCount(2)
    const last = messages.last()
    const longMarker = last.locator('[data-user-message-skill]')
    const longText = last.locator('[data-user-message-skill-body]')
    await expect(longMarker).toHaveText('Presentations')
    await expect(longText).toHaveJSProperty('textContent', longBody)
    expect(await longText.evaluate((element) => element.getClientRects().length)).toBeGreaterThan(2)
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)

    const renamed = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      const conversation = overview.ok ? overview.value.conversations[0] : undefined
      if (!conversation) throw new Error('测试对话不存在')
      return window.callum.renameConversation(conversation.id, '技能消息历史')
    })
    expect(renamed.ok).toBe(true)
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '技能消息历史', exact: true })
      .click()
    await expect(marker).toHaveText('pdf')
    await expect(attachment).toBeVisible()
    await expect(longMarker).toHaveText('Presentations')
    await expect(longText).toHaveJSProperty('textContent', longBody)

    await last.getByRole('button', { name: '编辑提问', exact: true }).press('Enter')
    await expect(last.getByRole('textbox', { name: '编辑提问', exact: true })).toHaveValue(
      storedText,
    )
  })

  test('按实际安装目录刷新技能，筛选后可用键盘添加引用并发送', async ({
    desktop,
    profile,
    modelEndpoint,
  }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const menu = page.getByRole('listbox', { name: '命令和技能' })
    const group = menu.getByRole('group', { name: '技能', exact: true })
    const bundledDocuments = group.getByRole('option', { name: /^documents\b/ })
    const pdf = group.getByRole('option', { name: /^pdf\b/ })
    const selectedSkill = page.locator('[data-draft-skill]')
    await expect(input).toBeEnabled({ timeout: 30_000 })
    await input.fill('/')
    await expect(menu.getByRole('option').first()).toContainText('压缩')
    await expect(group.getByText('技能', { exact: true })).toBeVisible()
    await expect(bundledDocuments).toContainText('Create, edit, redline')
    for (const name of ['pdf', 'Presentations', 'Spreadsheets']) {
      await expect(group.getByRole('option', { name: new RegExp(`^${name}\\b`) })).toBeVisible()
    }
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(860)
    await page.screenshot({ path: '.artifacts/screenshots/composer-skills.png' })
    await input.press('Escape')
    await expect(menu).toBeHidden()

    await input.fill('/pdf')
    await pdf.click()
    await expect(selectedSkill).toHaveText('pdf')
    await expect(input).toHaveValue('')
    await expect(input).toHaveJSProperty('placeholder', '')
    await expect(input).toBeFocused()
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled()
    await page.mouse.move(1, 1)
    await page.screenshot({ path: '.artifacts/screenshots/composer-selected-skill-empty.png' })
    await page.keyboard.insertText('总结这份文件')
    await expect(input).toHaveValue('总结这份文件')
    const markerBounds = await selectedSkill.boundingBox()
    const inputBounds = await input.boundingBox()
    if (!markerBounds || !inputBounds) throw new Error('技能标记或输入框布局缺失')
    expect(markerBounds.y).toBeCloseTo(inputBounds.y, 0)
    const gap = inputBounds.x - (markerBounds.x + markerBounds.width)
    expect(gap).toBeGreaterThan(0)
    expect(gap).toBeLessThanOrEqual(8)
    await page.screenshot({ path: '.artifacts/screenshots/composer-selected-skill.png' })

    await input.fill('/documents')
    await bundledDocuments.click()
    await expect(selectedSkill).toHaveText('documents')
    await input.fill('移除技能后保留正文X')
    await input.evaluate((element: HTMLTextAreaElement) => {
      element.setSelectionRange(element.value.length, element.value.length)
    })
    await input.press('Backspace')
    await expect(input).toHaveValue('移除技能后保留正文')
    await expect(selectedSkill).toHaveText('documents')
    await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 0))
    await input.press('Backspace')
    await expect(selectedSkill).toHaveCount(0)
    await expect(input).toHaveJSProperty('placeholder', '你想聊些什么？')
    await expect(input).toHaveValue('移除技能后保留正文')
    await expect(input).toBeFocused()

    const root = join(profile, 'backend', 'skills')
    for (const name of ['documents', 'local-review']) {
      const directory = join(root, name)
      await mkdir(directory, { recursive: true })
      await writeFile(
        join(directory, 'SKILL.md'),
        `---\nname: ${name}\ndescription: 审阅示例 ${name}\n---\n本地测试技能。\n`,
      )
    }
    await input.fill('/审阅')
    await expect(bundledDocuments).toContainText('审阅示例 documents')
    await expect(group.getByRole('option')).toHaveCount(2)
    const local = group.getByRole('option', { name: /^local-review\b/ })
    await input.press('ArrowDown')
    await expect(local).toHaveAttribute('aria-selected', 'true')
    await input.press('Enter')
    await expect(menu).toBeHidden()
    await expect(selectedSkill).toHaveText('local-review')
    const body = '检查这段受控文字。'
    const request = `$local-review ${body}`
    await page.keyboard.insertText(body)
    await expect(input).toHaveValue(body)
    await input.press('Enter')
    await expect(page.getByRole('article', { name: 'Callum 的回答', exact: true })).toContainText(
      '这是受控回答。',
    )
    expect(
      modelEndpoint?.requests.some(
        (entry) =>
          entry.lastRole === 'user' &&
          entry.text.startsWith(request) &&
          entry.text.includes('SKILL.md'),
      ),
    ).toBe(true)
    await expect(selectedSkill).toHaveCount(0)

    await rm(join(root, 'documents', 'SKILL.md'))
    await rm(join(root, 'local-review', 'SKILL.md'))
    await input.fill('/')
    await expect(bundledDocuments).toContainText('Create, edit, redline')
    await expect(local).toHaveCount(0)

    const renamed = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      const conversation = overview.ok ? overview.value.conversations[0] : undefined
      if (!conversation) throw new Error('测试对话不存在')
      return window.callum.renameConversation(conversation.id, '技能草稿隔离')
    })
    expect(renamed.ok).toBe(true)
    await input.fill('/pdf')
    await pdf.click()
    await input.fill('留在原对话里的正文')
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(selectedSkill).toHaveCount(0)
    await input.fill('另一条对话草稿')
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '技能草稿隔离', exact: true })
      .click()
    await expect(selectedSkill).toHaveText('pdf')
    await expect(input).toHaveValue('留在原对话里的正文')

    await desktop.evaluate(({ ipcMain }, channel) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => ({ ok: false, error: '受控发送受理失败' }))
    }, IPC_CHANNELS.sendMessage)
    await input.press('Enter')
    await expect(page.getByRole('alert')).toContainText('受控发送受理失败')
    await expect(selectedSkill).toHaveText('pdf')
    await expect(input).toHaveValue('留在原对话里的正文')
    await selectedSkill.getByRole('button', { name: '移除技能 pdf', exact: true }).press('Enter')
    await expect(selectedSkill).toHaveCount(0)
    await expect(input).toHaveValue('留在原对话里的正文')
  })
})

test.describe('手动压缩上下文', () => {
  async function hoverUsage(page: Page): Promise<void> {
    await page.mouse.move(1, 1)
    await page.getByRole('button', { name: '上下文使用情况', exact: true }).hover()
    await expect(page.locator('[data-context-tooltip]')).toBeVisible()
  }

  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('圆环悬停提示精简、点击不打开窗口，命令候选支持鼠标及键盘压缩', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const ring = page.getByRole('button', { name: '上下文使用情况', exact: true })
    const hint = page.locator('[data-context-tooltip]')
    await expect(input).toBeEnabled()
    await expect(ring).toHaveText('')
    await expect(ring.locator('svg')).toBeVisible()
    await input.fill('/')
    const option = page.getByRole('option', { name: /^压缩/ })
    await expect(option).toHaveAttribute('aria-disabled', 'true')
    await expect(option).toContainText('请先发送消息')
    await hoverUsage(page)
    await expect(input).toBeFocused()
    await expect(hint.locator('[data-context-estimate]')).toBeVisible()
    await expect(hint).toContainText('背景信息窗口：')
    await expect(hint.locator('[data-context-percentage]')).toContainText('已用')
    await expect(hint.locator(':scope > p')).toHaveCount(3)
    await expect(hint.getByRole('button')).toHaveCount(0)
    await expect(hint.locator('dl')).toHaveCount(0)
    await expect(hint).not.toContainText('输出 / 安全预留')
    await expect(hint).not.toContainText('上次调用实际输入')
    await expect
      .poll(async () => option.getAttribute('data-context-percent'))
      .toBe(await ring.getAttribute('data-context-percent'))
    await expect(option.locator('[data-context-ring]')).toHaveAttribute(
      'data-ratio',
      (await ring.locator('[data-context-ring]').getAttribute('data-ratio')) ?? '',
    )
    await page.mouse.move(1, 1)
    await expect(hint).toHaveCount(0)
    await ring.focus()
    await expect(hint).toBeVisible()
    await ring.press('Escape')
    await expect(hint).toHaveCount(0)
    await expect(ring).toBeFocused()
    await ring.click()
    await expect(hint).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('[data-manual-compaction]')).toHaveCount(0)
    await input.fill('正文里的 /compact 保持为普通消息')
    await input.press('Enter')
    await expect(page.getByRole('article', { name: 'Callum 的回答', exact: true })).toContainText(
      '你好，这是受控回答。',
    )
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    await input.fill('/comp')
    await hoverUsage(page)
    await expect(hint.locator('[data-context-estimate]')).toBeVisible()
    await page.screenshot({ path: '.artifacts/screenshots/context-usage-light.png' })
    await page.keyboard.press('Escape')
    await expect(option).toBeVisible()
    await option.click()
    const row = page.locator('[data-manual-compaction]')
    await expect(row).toContainText('暂无可压缩的较早对话')
    await expect(input).toHaveValue('')
    await expect(page.getByRole('article')).toHaveCount(2)
    await input.fill('/co')
    await expect(option).toHaveAttribute('aria-disabled', 'false')
    await expect(option).toContainText('压缩此聊天的上下文（已使用')
    await expect(option).not.toContainText('/compact')
    await expect(option.locator('[data-context-percentage]')).toHaveCount(0)
    await expect(option.locator('svg')).toHaveCount(1)
    const candidateHeight = (await option.boundingBox())?.height
    expect(candidateHeight).toBeLessThanOrEqual(36)
    await page.screenshot({ path: '.artifacts/screenshots/context-commands-light.png' })
    await input.press('Tab')
    await expect(input).toHaveValue('/compact')
    await input.press('ArrowDown')
    await input.press('Enter')
    await expect(row).toHaveCount(2)
    await expect(input).toHaveValue('')
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '正文里的 /compact 保持为普通消息', exact: true })
      .click()
    await expect(row).toHaveCount(2)
    await expect(row.last()).toContainText('暂无可压缩的较早对话')
  })

  test('上下文圆环实时统计草稿和生成内容，统计失败可重试，断连不显示旧百分比', async ({
    desktop,
    modelEndpoint,
  }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    const ring = page.getByRole('button', { name: '上下文使用情况', exact: true })
    const popup = page.locator('[data-context-tooltip]')
    await hoverUsage(page)
    const estimate = popup.locator('[data-context-estimate]')
    await expect(estimate).toBeVisible()
    const base = Number(await estimate.getAttribute('data-tokens'))
    const modelCalls = modelEndpoint!.requests.length
    await page.keyboard.press('Escape')
    await input.fill('草稿约束'.repeat(100))
    await hoverUsage(page)
    await expect
      .poll(async () => Number(await estimate.getAttribute('data-tokens')))
      .toBeGreaterThan(base + 700)
    expect(modelEndpoint!.requests.length).toBe(modelCalls)
    await expect(page.getByRole('article')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await input.fill('思考等待')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeEnabled()
    await hoverUsage(page)
    await expect(estimate).toBeVisible()
    const streaming = Number(await estimate.getAttribute('data-tokens'))
    modelEndpoint!.appendStream('实时生成内容'.repeat(300))
    await expect
      .poll(async () => Number(await estimate.getAttribute('data-tokens')))
      .toBeGreaterThan(streaming + 2000)
    modelEndpoint!.appendReasoning('新增推理'.repeat(100))
    await expect
      .poll(async () => Number(await estimate.getAttribute('data-tokens')))
      .toBeGreaterThan(streaming + 4000)
    await page.keyboard.press('Escape')
    await input.fill('/c')
    const command = page.getByRole('option', { name: /^压缩/ })
    await expect(command).toHaveAttribute('aria-disabled', 'true')
    const beforeRatio = Number(
      await command.locator('[data-context-ring]').getAttribute('data-ratio'),
    )
    modelEndpoint!.appendStream('候选比例更新'.repeat(100))
    await expect
      .poll(async () =>
        Number(await command.locator('[data-context-ring]').getAttribute('data-ratio')),
      )
      .toBeGreaterThan(beforeRatio)
    await expect
      .poll(async () => command.getAttribute('data-context-percent'))
      .toBe(await ring.getAttribute('data-context-percent'))
    await input.press('Escape')
    await expect(command).toHaveCount(0)
    await expect(page.locator('[data-composer-primary]')).toHaveAccessibleName('排队发送')
    await input.fill('触发统计刷新')
    await input.press('Escape')
    await expect(page.locator('[data-composer-primary]')).toHaveAccessibleName('排队发送')
    await input.press('Escape')
    await expect(page.locator('[data-composer-primary]')).toHaveAccessibleName('发送消息')
    await expect(input).toHaveValue('触发统计刷新')
    const known = await page.evaluate(async () => {
      const state = await window.callum.getChatOverview(0)
      if (!state.ok || !state.value.models[0]) throw new Error('缺少模型')
      return window.callum.getContextUsage({
        conversationId: null,
        workspaceId: null,
        modelId: state.value.models[0].id,
        draft: '',
      })
    })
    if (!known.ok) throw new Error(known.error)
    await desktop.evaluate(
      ({ ipcMain }, { channel, sample }) => {
        let fail = true
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, (_event, input) => {
          if (fail) {
            fail = false
            return { ok: false, error: '受控统计读取失败' }
          }
          return {
            ok: true,
            value: {
              ...sample,
              id: input.conversationId ?? '',
              conversationId: input.conversationId,
              state: 'ready',
              estimatedTokens: 1234,
              inputLimit: null,
              contextWindow: null,
              snapshotRevision: 99999999,
            },
          }
        })
      },
      { channel: IPC_CHANNELS.getContextUsage, sample: known.value },
    )
    await input.fill('触发统计刷新')
    await hoverUsage(page)
    await expect(popup).toContainText('受控统计读取失败')
    await page.mouse.move(1, 1)
    await expect(popup).toHaveCount(0)
    await hoverUsage(page)
    await expect(popup).toContainText('未配置上下文容量')
    await expect(ring).toHaveAttribute('data-context-percent', 'unknown')
    await expect(estimate).toContainText('已用约 1k 标记，共 —')
    await page.keyboard.press('Escape')
    await interruptTestBackend(desktop)
    await hoverUsage(page)
    await expect(popup).toContainText('连接已断开')
    await expect(estimate).toHaveCount(0)
    await expect(ring).toHaveAttribute('data-context-percent', 'unknown')
  })

  test('草稿统计丢弃迟到响应，圆环在模型左侧', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    const ring = page.getByRole('button', { name: '上下文使用情况', exact: true })
    const ringBox = await ring.boundingBox()
    const modelBox = await page.getByRole('combobox', { name: '模型', exact: true }).boundingBox()
    expect(ringBox && modelBox && ringBox.x + ringBox.width <= modelBox.x).toBe(true)
    const sample = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.models[0]) throw new Error('缺少模型')
      return window.callum.getContextUsage({
        conversationId: null,
        workspaceId: null,
        modelId: overview.value.models[0].id,
        draft: '',
      })
    })
    if (!sample.ok) throw new Error(sample.error)
    await desktop.evaluate(
      ({ ipcMain }, { channel, value }) => {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, (_event, request) => {
          const result = {
            ok: true,
            value: {
              ...value,
              snapshotRevision: 99999999,
              estimatedTokens: request.draft === '迟到草稿' ? 9999 : 4444,
            },
          }
          if (request.draft === '迟到草稿')
            return new Promise((resolve) =>
              Reflect.set(globalThis, 'releaseContextUsage', () => resolve(result)),
            )
          return result
        })
      },
      { channel: IPC_CHANNELS.getContextUsage, value: sample.value },
    )
    await input.fill('迟到草稿')
    await expect
      .poll(() => desktop.evaluate(() => typeof Reflect.get(globalThis, 'releaseContextUsage')))
      .toBe('function')
    await input.fill('最新草稿')
    await desktop.evaluate(() => Reflect.get(globalThis, 'releaseContextUsage')())
    await hoverUsage(page)
    const estimate = page.locator('[data-context-tooltip]').locator('[data-context-estimate]')
    await expect(estimate).toHaveAttribute('data-tokens', '4444')
    await expect(input).toHaveValue('最新草稿')
    await expect(page.getByRole('article')).toHaveCount(0)
  })

  test('手动压缩成功保留消息、草稿和位置，切换与重启后恢复并可继续对话', async ({
    desktop,
    modelEndpoint,
    playwright,
    profile,
  }) => {
    const page = await desktop.firstWindow()
    const { conversationId, modelId } = await prepareManualCompaction(page, '手动压缩成功')
    modelEndpoint!.pauseCompaction()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('压缩前保留的草稿')
    await hoverUsage(page)
    const popup = page.locator('[data-context-tooltip]')
    await expect(popup.locator('[data-context-estimate]')).toBeVisible()
    const beforeTokens = Number(
      await popup.locator('[data-context-estimate]').getAttribute('data-tokens'),
    )
    await expect(input).toHaveValue('压缩前保留的草稿')
    await page.keyboard.press('Escape')
    await input.fill('/compact')
    await page.getByRole('option', { name: /^压缩/ }).click()
    const row = page.locator('[data-manual-compaction]')
    await expect(row).toContainText('正在压缩上下文')
    await expect(input).toHaveValue('')
    await expect.poll(() => modelEndpoint!.pendingCompaction).toBe(1)
    await expect(page.getByRole('button', { name: '停止压缩', exact: true })).toBeEnabled()
    await hoverUsage(page)
    await expect(popup.getByRole('button')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await input.fill('/com')
    await expect(page.getByRole('option', { name: /^压缩/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    await page.keyboard.press('Escape')
    const duplicate = await page.evaluate((input) => window.callum.compactConversation(input), {
      conversationId,
      modelId,
    })
    expect(duplicate.ok).toBe(false)
    await input.fill('压缩期间保留的草稿')
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('另一个对话的草稿')
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '手动压缩成功', exact: true })
      .click()
    await expect(input).toHaveValue('压缩期间保留的草稿')
    await expect(row).toContainText('正在压缩上下文')
    await expect(row).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: '.artifacts/screenshots/manual-compaction-running.png' })
    modelEndpoint!.finishCompaction()
    await expect(row).toContainText('上下文已压缩')
    await hoverUsage(page)
    await expect
      .poll(async () =>
        Number(await popup.locator('[data-context-estimate]').getAttribute('data-tokens')),
      )
      .toBeLessThan(beforeTokens)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('article')).toHaveCount(12)
    await expect(input).toHaveValue('压缩期间保留的草稿')
    await input.press('Enter')
    await expect(page.getByRole('article', { name: '你的消息', exact: true })).toHaveCount(7)
    await expect(
      page.getByRole('article', { name: 'Callum 的回答', exact: true }).last(),
    ).toContainText('你好，这是受控回答。')
    expect(
      await page.locator('[aria-label="消息记录"]').evaluate((element) => {
        const children = [...element.children]
        const index = children.findIndex((child) => child.hasAttribute('data-manual-compaction'))
        return (
          index >= 0 &&
          children.slice(index + 1).filter((child) => child.tagName === 'ARTICLE').length === 2
        )
      }),
    ).toBe(true)
    expect(
      modelEndpoint!.requests.some((request) => request.contextSummary && !request.summaryRequest),
    ).toBe(true)
    await desktop.close()
    const restarted = await playwright._electron.launch({
      args: [projectRoot],
      env: { ...process.env, CALLUM_USER_DATA_DIR: profile, CALLUM_TEST_BACKGROUND: '1' },
    })
    try {
      const restored = await restarted.firstWindow()
      await restored
        .getByRole('region', { name: '最近', exact: true })
        .getByRole('button', { name: '手动压缩成功', exact: true })
        .click()
      await expect(restored.locator('[data-manual-compaction]')).toContainText('上下文已压缩')
      await expect(restored.getByRole('article')).toHaveCount(14)
    } finally {
      await restarted.close()
    }
  })

  test('手动压缩结果读取失败只重试查询，断连保留已确认结果', async ({ desktop, modelEndpoint }) => {
    const page = await desktop.firstWindow()
    const { conversationId } = await prepareManualCompaction(page, '压缩结果查询')
    modelEndpoint!.pauseCompaction()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('/compact')
    await input.press('Enter')
    const row = page.locator('[data-manual-compaction]')
    await expect(row).toContainText('正在压缩上下文')
    const pending = await page.evaluate((id) => window.callum.getConversation(id), conversationId)
    if (!pending.ok) throw new Error(pending.error)
    const run = pending.value.runs.find((item) => item.compaction)
    if (!run?.compaction) throw new Error('缺少独立压缩步骤')
    const detail = await page.evaluate(
      ({ conversationId, runId, stepId }) =>
        window.callum.getStepDetails(conversationId, runId, stepId),
      { conversationId, runId: run.id, stepId: run.compaction.stepId },
    )
    if (!detail.ok) throw new Error(detail.error)
    // 仅模拟展示查询的失败和恢复；压缩执行仍由真实 Go 服务与受控模型完成。
    await desktop.evaluate(
      ({ ipcMain }, { channel, detail }) => {
        let calls = 0
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () =>
          ++calls === 1
            ? { ok: false, error: '受控压缩结果读取失败' }
            : {
                ok: true,
                value: { ...detail, output: '{"compressed":true}', outputTruncated: false },
              },
        )
      },
      { channel: IPC_CHANNELS.getStepDetails, detail: detail.value },
    )
    await expect.poll(() => modelEndpoint!.pendingCompaction).toBe(1)
    modelEndpoint!.finishCompaction()
    await expect(row).toContainText('受控压缩结果读取失败')
    await expect(row).not.toContainText('上下文已压缩')
    await row.getByRole('button', { name: '重新读取结果', exact: true }).click()
    await expect(row).toContainText('上下文已压缩')
    const after = await page.evaluate((id) => window.callum.getConversation(id), conversationId)
    expect(after.ok && after.value.runs.filter((item) => item.compaction).length).toBe(1)
    expect(modelEndpoint!.requests.filter((request) => request.summaryRequest)).toHaveLength(1)
    await interruptTestBackend(desktop)
    await expect(page.getByRole('alert')).toContainText('连接已中断')
    await expect(row).toContainText('上下文已压缩')
    await expect(row.locator('.activity-shimmer')).toHaveCount(0)
  })

  for (const outcome of ['failed', 'cancelled', 'interrupted'] as const) {
    test(`手动压缩 ${outcome} 保留历史并显示真实状态`, async ({
      desktop,
      modelEndpoint,
      playwright,
      profile,
    }) => {
      const page = await desktop.firstWindow()
      const title = `压缩状态 ${outcome}`
      await prepareManualCompaction(page, title)
      modelEndpoint!.pauseCompaction()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      await input.fill('/compact')
      await page.getByRole('option', { name: /^压缩/ }).click()
      const row = page.locator('[data-manual-compaction]')
      await expect(row).toContainText('正在压缩上下文')
      await expect.poll(() => modelEndpoint!.pendingCompaction).toBe(1)
      await input.fill('不丢失的草稿')
      if (outcome === 'failed') {
        modelEndpoint!.finishCompaction(false)
        await expect(row).toContainText('上下文压缩失败')
      } else if (outcome === 'cancelled') {
        await page.getByRole('button', { name: '停止压缩', exact: true }).click()
        await expect(row).toContainText('上下文压缩已取消')
      } else {
        await interruptTestBackend(desktop)
        await expect(row).toContainText('连接已断开')
        await expect(page.getByRole('button', { name: '停止压缩', exact: true })).toBeDisabled()
      }
      await expect(row).not.toContainText('上下文已压缩')
      await expect(row.locator('.activity-shimmer')).toHaveCount(0)
      await expect(page.getByRole('article')).toHaveCount(12)
      await expect(input).toHaveValue('不丢失的草稿')
      if (outcome === 'interrupted') {
        await desktop.close()
        const restarted = await playwright._electron.launch({
          args: [projectRoot],
          env: { ...process.env, CALLUM_USER_DATA_DIR: profile, CALLUM_TEST_BACKGROUND: '1' },
        })
        try {
          const restored = await restarted.firstWindow()
          await restored
            .getByRole('region', { name: '最近', exact: true })
            .getByRole('button', { name: title, exact: true })
            .click()
          await expect(restored.locator('[data-manual-compaction]')).toContainText(
            '上下文压缩已中断',
          )
          await expect(restored.getByRole('article')).toHaveCount(12)
        } finally {
          await restarted.close()
        }
      } else {
        await page.reload()
        await page
          .getByRole('region', { name: '最近', exact: true })
          .getByRole('button', { name: title, exact: true })
          .click()
        await expect(row).toContainText(
          outcome === 'failed' ? '上下文压缩失败' : '上下文压缩已取消',
        )
      }
    })
  }

  test('压缩受理失败保留命令，忙碌不重复提交，迟到失败不污染其他对话草稿', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('新对话原有草稿')
    await prepareManualCompaction(page, '受理失败测试', 1)
    await desktop.evaluate(({ ipcMain }, channel) => {
      Reflect.set(globalThis, 'compactCalls', 0)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => {
        Reflect.set(globalThis, 'compactCalls', Number(Reflect.get(globalThis, 'compactCalls')) + 1)
        return new Promise((resolve) =>
          Reflect.set(globalThis, 'releaseCompact', () =>
            resolve({ ok: false, error: '受控压缩受理失败' }),
          ),
        )
      })
    }, IPC_CHANNELS.compactConversation)
    await input.fill('/compact')
    await input.press('Enter')
    await expect(input).toBeDisabled()
    await page.keyboard.press('Enter')
    expect(await desktop.evaluate(() => Reflect.get(globalThis, 'compactCalls'))).toBe(1)
    await desktop.evaluate(() => Reflect.get(globalThis, 'releaseCompact')())
    await expect(page.getByRole('alert')).toContainText('受控压缩受理失败')
    await expect(input).toHaveValue('/compact')
    await expect(page.locator('[data-manual-compaction]')).toHaveCount(0)
    await input.focus()
    await input.press('Enter')
    await expect(input).toBeDisabled()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(input).toHaveValue('新对话原有草稿')
    await desktop.evaluate(() => Reflect.get(globalThis, 'releaseCompact')())
    await expect(input).toBeEnabled()
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(input).toHaveValue('新对话原有草稿')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await expect(page.locator('html')).toHaveClass(/dark/)
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('/')
    await desktop.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620)
    })
    await expect(page.getByRole('option', { name: /^压缩/ })).toBeVisible()
    await page.screenshot({ path: '.artifacts/screenshots/context-commands-dark.png' })
    await hoverUsage(page)
    await expect(page.locator('[data-context-tooltip]')).toBeVisible()
    await expect(
      page.locator('[data-context-tooltip]').locator('[data-context-estimate]'),
    ).toBeVisible()
    await page.screenshot({ path: '.artifacts/screenshots/context-usage-dark.png' })
    expect(
      await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
  })
})

test.describe('输入区交互卡片', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('提问卡片保留输入框，收起不会提交，支持选项、文字和跳过', async ({
    desktop,
    modelEndpoint,
  }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const card = page.getByRole('region', { name: '补充输入', exact: true })
    for (const mode of ['选项', '文字', '跳过']) {
      await page.getByRole('button', { name: '新对话', exact: true }).click()
      await expect(input).toBeEnabled()
      await input.fill(`提问${mode}`)
      await input.press('Enter')
      await expect(card).toBeVisible()
      await expect(input).toBeVisible()
      await expect(input).toBeDisabled()
      await expect(card).toBeFocused()
      await expect(card.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
      const before = modelEndpoint?.requests.filter((item) => item.lastRole === 'tool').length ?? 0
      await card.press('Enter')
      await card.press('Escape')
      await card.getByRole('button', { name: '收起补充输入', exact: true }).click()
      await expect(card.getByRole('textbox', { name: '自行回复', exact: true })).not.toBeVisible()
      expect(modelEndpoint?.requests.filter((item) => item.lastRole === 'tool')).toHaveLength(
        before,
      )
      await card.getByRole('button', { name: '展开补充输入', exact: true }).click()
      const cardBox = await card.boundingBox(),
        inputBox = await input.boundingBox()
      if (!cardBox || !inputBox) throw new Error('输入卡片不存在')
      expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(inputBox.y)
      if (mode === '选项') {
        await page.screenshot({
          path: '.artifacts/screenshots/user-input-light.png',
          animations: 'disabled',
        })
        await card.getByRole('radio', { name: '已结束，可以复验', exact: true }).focus()
        await page.keyboard.press('Space')
        await card.getByRole('button', { name: '发送', exact: true }).click()
      } else if (mode === '文字') {
        const reply = card.getByRole('textbox', { name: '自行回复', exact: true })
        await reply.fill('我自己补充的回复')
        await reply.press('Shift+Enter')
        await expect(reply).toHaveValue('我自己补充的回复\n')
        await reply.press('Enter')
      } else await card.getByRole('button', { name: '跳过', exact: true }).click()
      await expect(card).not.toBeVisible()
      await expect(page.getByRole('article', { name: 'Callum 的回答', exact: true })).toContainText(
        mode === '选项'
          ? '已结束，可以复验'
          : mode === '文字'
            ? '我自己补充的回复'
            : '用户已跳过问题。',
      )
      await expect(input).toBeEnabled()
      expect(modelEndpoint?.requests.filter((item) => item.lastRole === 'tool')).toHaveLength(
        before + 1,
      )
    }
  })

  test('提问草稿和收起状态按请求隔离，切换后恢复，取消不影响另一会话', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const card = page.getByRole('region', { name: '补充输入', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('提问甲')
    await input.press('Enter')
    await expect(card).toBeVisible()
    await card.getByRole('textbox', { name: '自行回复', exact: true }).fill('甲自己的回复')
    await card.getByRole('radio', { name: '仍在进行', exact: true }).focus()
    await page.keyboard.press('Space')
    await card.getByRole('button', { name: '收起补充输入', exact: true }).click()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('提问乙')
    await input.press('Enter')
    await expect(card.getByRole('textbox', { name: '自行回复', exact: true })).toHaveValue('')
    await card.getByRole('textbox', { name: '自行回复', exact: true }).fill('乙自己的回复')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '提问甲', exact: true })
      .click()
    await expect(card.getByRole('button', { name: '展开补充输入', exact: true })).toBeVisible()
    await card.getByRole('button', { name: '展开补充输入', exact: true }).click()
    await expect(card.getByRole('textbox', { name: '自行回复', exact: true })).toHaveValue(
      '甲自己的回复',
    )
    await expect(card.getByRole('radio', { name: '仍在进行', exact: true })).toBeChecked()
    await page.screenshot({
      path: '.artifacts/screenshots/user-input-dark-compact.png',
      animations: 'disabled',
    })
    const submit = await card.getByRole('button', { name: '发送', exact: true }).boundingBox()
    expect(submit && submit.y >= 0 && submit.y + submit.height < 620).toBe(true)
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(card).not.toBeVisible()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '提问乙', exact: true })
      .click()
    await expect(card.getByRole('textbox', { name: '自行回复', exact: true })).toHaveValue(
      '乙自己的回复',
    )
    await card.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByRole('article', { name: 'Callum 的回答', exact: true })).toContainText(
      '乙自己的回复',
    )
  })

  test('提问重载恢复，提交失败保留草稿，忙碌和断连阻止重复回复', async ({
    desktop,
    modelEndpoint,
  }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const card = page.getByRole('region', { name: '补充输入', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('提问提交')
    await input.press('Enter')
    await expect(card).toBeVisible()
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '提问提交', exact: true })
      .click()
    await expect(card).toBeVisible()
    await card.getByRole('textbox', { name: '自行回复', exact: true }).fill('保留这条回复草稿')
    const question = await card
      .getByText('另一个任务是否已经结束？这会影响接下来的验证。', { exact: true })
      .textContent()
    await desktop.evaluate(({ ipcMain }, channel) => {
      Reflect.set(globalThis, 'inputSubmitAttempts', 0)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => {
        Reflect.set(
          globalThis,
          'inputSubmitAttempts',
          Number(Reflect.get(globalThis, 'inputSubmitAttempts')) + 1,
        )
        return new Promise((resolve) =>
          Reflect.set(globalThis, 'releaseInputSubmit', () =>
            resolve({ ok: false, error: '受控回复提交失败，请核对后再试。' }),
          ),
        )
      })
    }, IPC_CHANNELS.submitUserInput)
    await card.getByRole('button', { name: '发送', exact: true }).click()
    await expect(card.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    await expect(card.getByRole('button', { name: '跳过', exact: true })).toBeDisabled()
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeDisabled()
    await page.keyboard.press('Enter')
    expect(await desktop.evaluate(() => Reflect.get(globalThis, 'inputSubmitAttempts'))).toBe(1)
    await desktop.evaluate(() => {
      Reflect.get(globalThis, 'releaseInputSubmit')()
    })
    await expect(card.getByRole('alert')).toContainText('受控回复提交失败')
    await expect(card.getByRole('textbox', { name: '自行回复', exact: true })).toHaveValue(
      '保留这条回复草稿',
    )
    await card.getByRole('button', { name: '重新加载问题', exact: true }).click()
    await expect(card.getByRole('textbox', { name: '自行回复', exact: true })).toHaveValue(
      '保留这条回复草稿',
    )
    await interruptTestBackend(desktop)
    await expect(card.getByRole('alert')).toContainText('连接已中断')
    await expect(card.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    await expect(card.getByRole('button', { name: '跳过', exact: true })).toBeDisabled()
    await expect(card.getByText(question ?? '', { exact: true })).toBeVisible()
    expect(modelEndpoint?.requests.filter((item) => item.lastRole === 'tool')).toHaveLength(0)
  })
})

test.describe('模型配置与对话联动', () => {
  test.use({ withEndpoint: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('从空状态配置供应商和模型，编辑后直接对话，支持启停和删除', async ({
    desktop,
    modelEndpoint,
  }) => {
    if (!modelEndpoint) throw new Error('本机受控模型端点不存在')
    const page = await desktop.firstWindow()
    await expect(page.getByRole('button', { name: '配置模型', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0)
    const invalid = await page.evaluate(() =>
      window.callum.saveModelProvider({
        id: null,
        protocol: 'chatcompletions',
        name: '不应保存',
        baseUrl: 'file:///tmp/file',
        keyMode: 'keep',
      }),
    )
    expect(invalid.ok).toBe(false)
    const unsupported: unknown = await page.evaluate(async () => {
      const result: unknown = await Reflect.apply(window.callum.saveModelProvider, undefined, [
        {
          id: null,
          protocol: 'unsupported',
          name: '不应保存',
          baseUrl: 'https://example.invalid/v1',
          keyMode: 'keep',
        },
      ])
      return result
    })
    expect(unsupported).toEqual({ ok: false, error: '暂不支持所选服务类型' })
    await page.getByRole('button', { name: '配置模型', exact: true }).click()
    await expect(page.getByRole('heading', { name: '模型', level: 2, exact: true })).toBeVisible()
    await page.getByRole('button', { name: '添加供应商', exact: true }).click()
    let dialog = page.getByRole('dialog', { name: '添加供应商', exact: true })
    const service = dialog.getByRole('combobox', { name: '服务类型', exact: true })
    await expect(service).toBeFocused()
    await expect(service).toHaveValue('chatcompletions')
    await expect(service.locator('option')).toHaveText(['Chat Completions'])
    await service.selectOption('chatcompletions')
    await page.screenshot({ path: '.artifacts/screenshots/provider-service-type.png' })
    await dialog.getByLabel('供应商名称', { exact: true }).fill('本机模型服务')
    await dialog.getByLabel('API 地址', { exact: true }).fill(modelEndpoint.baseUrl)
    await dialog.getByLabel(/^API Key/).fill('fixture-ui-key')
    await expect(dialog.getByLabel(/^API Key/)).toHaveAttribute('type', 'password')
    await dialog.getByRole('button', { name: '保存供应商', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await expect(page.getByText('已设置 API Key', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '为 本机模型服务 添加模型', exact: true }).click()
    dialog = page.getByRole('dialog', { name: '添加模型', exact: true })
    const types = dialog.getByRole('group', { name: '输入类型', exact: true })
    await expect(types.getByRole('checkbox', { name: '文本', exact: true })).toBeChecked()
    await expect(types.getByRole('checkbox', { name: '文本', exact: true })).toBeDisabled()
    await expect(types.getByRole('checkbox', { name: '图片', exact: true })).not.toBeChecked()
    await dialog.getByLabel('模型名称', { exact: true }).fill('文本助手')
    await dialog.getByLabel('模型 ID', { exact: true }).fill('local-fixture')
    await dialog.getByLabel('上下文容量（Token）', { exact: true }).fill('1000000')
    await dialog.getByRole('button', { name: '保存模型', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await page.getByRole('button', { name: '编辑供应商 本机模型服务', exact: true }).click()
    dialog = page.getByRole('dialog', { name: '编辑供应商', exact: true })
    await expect(dialog.getByRole('combobox', { name: '服务类型', exact: true })).toHaveValue(
      'chatcompletions',
    )
    await expect(dialog.getByLabel(/^API Key/)).toHaveValue('')
    await dialog.getByLabel('供应商名称', { exact: true }).fill('本机服务')
    await dialog.getByRole('button', { name: '保存供应商', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await page.getByRole('button', { name: '编辑模型 文本助手', exact: true }).click()
    dialog = page.getByRole('dialog', { name: '编辑模型', exact: true })
    await dialog.getByLabel('模型名称', { exact: true }).fill('我的助手')
    await dialog.getByRole('button', { name: '保存模型', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await expect(page.getByRole('switch', { name: '启用模型 我的助手', exact: true })).toBeChecked()
    await expect(
      page.getByRole('button', { name: '删除供应商 本机服务', exact: true }),
    ).toBeDisabled()
    await page.screenshot({ path: '.artifacts/screenshots/model-settings.png' })
    const safe = await page.evaluate(async () => ({
      catalog: await window.callum.getModelCatalog(),
      local: JSON.stringify(localStorage),
      session: JSON.stringify(sessionStorage),
    }))
    expect(JSON.stringify(safe)).not.toContain('fixture-ui-key')
    expect(safe.catalog.ok && safe.catalog.value.providers[0]?.protocol).toBe('chatcompletions')
    expect(await page.locator('body').innerText()).not.toContain('fixture-ui-key')
    await page.reload()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '模型', exact: true }).click()
    await expect(page.getByRole('switch', { name: '启用模型 我的助手', exact: true })).toBeChecked()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    const picker = page.getByRole('combobox', { name: '模型', exact: true })
    await expect(picker).toBeEnabled()
    await expect(picker).toHaveText('我的助手')
    const pickerBox = await picker.boundingBox(),
      formBox = await page.locator('form').boundingBox(),
      sendBox = await page.getByRole('button', { name: '发送消息' }).boundingBox()
    if (!pickerBox || !formBox || !sendBox) throw new Error('输入区域不存在')
    expect(pickerBox.x).toBeGreaterThan(formBox.x + formBox.width / 2)
    expect(pickerBox.x + pickerBox.width).toBeLessThan(sendBox.x)
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await input.fill('你好')
    await input.press('Enter')
    await expect(page.getByText('你好，这是受控回答。', { exact: true })).toBeVisible()
    expect(
      modelEndpoint.requests.some((request) => request.stream && request.expectedAuthorization),
    ).toBe(true)
    await page.screenshot({ path: '.artifacts/screenshots/conversation-model-right.png' })
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('switch', { name: '启用模型 我的助手', exact: true }).click()
    await expect(
      page.getByRole('switch', { name: '启用模型 我的助手', exact: true }),
    ).not.toBeChecked()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(page.getByRole('button', { name: '配置模型', exact: true })).toBeVisible()
    await expect(input).toBeDisabled()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('switch', { name: '启用模型 我的助手', exact: true }).click()
    await expect(page.getByRole('switch', { name: '启用模型 我的助手', exact: true })).toBeChecked()
    await page.getByRole('button', { name: '删除模型 我的助手', exact: true }).click()
    dialog = page.getByRole('dialog', { name: '删除模型？', exact: true })
    await dialog.getByRole('button', { name: '删除模型', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await page.getByRole('button', { name: '删除供应商 本机服务', exact: true }).click()
    dialog = page.getByRole('dialog', { name: '删除供应商？', exact: true })
    await dialog.getByRole('button', { name: '删除供应商', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await expect(page.getByRole('heading', { name: '添加你的模型服务', exact: true })).toBeVisible()
    const history = await page.evaluate(() => window.callum.getChatOverview(0))
    expect(history.ok && history.value.conversations.length).toBe(1)
  })

  test('配置校验、重复模型、明确清除密钥及弹窗键盘操作', async ({ desktop, modelEndpoint }) => {
    if (!modelEndpoint) throw new Error('本机端点不存在')
    const page = await desktop.firstWindow()
    await page.getByRole('button', { name: '配置模型', exact: true }).click()
    await page.getByRole('button', { name: '添加供应商', exact: true }).click()
    let dialog = page.getByRole('dialog', { name: '添加供应商', exact: true })
    await dialog.getByLabel('供应商名称', { exact: true }).fill('校验服务')
    await dialog.getByLabel('API 地址', { exact: true }).fill('file:///tmp/file')
    await dialog.getByRole('button', { name: '保存供应商', exact: true }).click()
    await expect(dialog.getByRole('alert')).toContainText(/HTTP/)
    await dialog.getByLabel('API 地址', { exact: true }).fill(modelEndpoint.baseUrl)
    await dialog.getByLabel(/^API Key/).fill('fixture-ui-key')
    await dialog.getByRole('button', { name: '保存供应商', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await page.getByRole('button', { name: '编辑供应商 校验服务', exact: true }).click()
    dialog = page.getByRole('dialog', { name: '编辑供应商', exact: true })
    await dialog.getByRole('checkbox', { name: '清除已保存的 API Key', exact: true }).check()
    await dialog.getByRole('button', { name: '保存供应商', exact: true }).click()
    await expect(dialog).not.toBeVisible()
    await expect(page.getByText('未设置 API Key', { exact: true })).toBeVisible()
    const add = page.getByRole('button', { name: '为 校验服务 添加模型', exact: true })
    for (let index = 0; index < 2; index++) {
      await add.click()
      dialog = page.getByRole('dialog', { name: '添加模型', exact: true })
      await dialog.getByLabel('模型名称', { exact: true }).fill('重复校验')
      await dialog.getByLabel('模型 ID', { exact: true }).fill('same-remote-id')
      await dialog.getByLabel('上下文容量（Token）', { exact: true }).fill('1000000')
      await dialog.getByRole('button', { name: '保存模型', exact: true }).click()
      if (index === 0) await expect(dialog).not.toBeVisible()
      else {
        await expect(dialog.getByRole('alert')).toContainText(/存在|重复/)
        await page.keyboard.press('Escape')
        await expect(dialog).not.toBeVisible()
        await expect(add).toBeFocused()
      }
    }
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await page.getByRole('button', { name: '编辑供应商 校验服务', exact: true }).click()
    dialog = page.getByRole('dialog', { name: '编辑供应商', exact: true })
    await expect(dialog.getByRole('combobox', { name: '服务类型', exact: true })).toHaveValue(
      'chatcompletions',
    )
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    )
    await page.screenshot({ path: '.artifacts/screenshots/provider-editor-compact.png' })
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '编辑模型 重复校验', exact: true }).click()
    dialog = page.getByRole('dialog', { name: '编辑模型', exact: true })
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    )
    await page.screenshot({ path: '.artifacts/screenshots/model-editor-compact.png' })
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '外观', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await page.getByRole('button', { name: '模型', exact: true }).click()
    await expect(page.getByRole('switch', { name: '启用模型 重复校验', exact: true })).toBeVisible()
    expect(
      await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
    await page.screenshot({ path: '.artifacts/screenshots/model-settings-dark.png' })
  })
})

test.describe('Markdown 回答展示', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('发送保留已排版消息，切回长会话首帧即显示最新消息', async ({ desktop, modelEndpoint }) => {
    if (!modelEndpoint) throw new Error('受控端点不存在')
    const page = await desktop.firstWindow()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const scroller = page.locator('[data-conversation-scroll]')
    const send = page.getByRole('button', { name: '发送消息', exact: true })
    const recent = page.getByRole('region', { name: '最近', exact: true })
    const code = scroller.locator('pre').first()
    await expect(input).toBeEnabled()
    await input.fill('连续流渲染')
    await input.press('Enter')
    await expect(code).toBeVisible()
    modelEndpoint.finishStream()
    await expect(send).toBeVisible()
    await code.evaluate((element) => element.setAttribute('data-test-retained', ''))

    const distanceFromBottom = () =>
      scroller.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      )
    await input.fill('分页-继续发送\n' + '多行草稿。\n'.repeat(10))
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1)
    await input.press('Enter')
    await expect(scroller.getByText('分页回答。', { exact: true })).toBeVisible()
    await expect(send).toBeVisible()
    await expect(code).toHaveAttribute('data-test-retained', '')
    await expect(input).toHaveValue('')
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1)

    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await input.fill('短会话')
    await input.press('Enter')
    await expect(scroller.getByText('你好，这是受控回答。', { exact: true })).toBeVisible()
    await expect(send).toBeVisible()

    await scroller.evaluate((element) => {
      const distances: number[] = []
      function sample(): void {
        if (element.textContent?.includes('分页-继续发送')) {
          distances.push(element.scrollHeight - element.clientHeight - element.scrollTop)
        }
        if (distances.length < 12 && element.isConnected) requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
      Reflect.set(window, 'conversationScrollDistances', distances)
    })
    await recent.getByRole('button', { name: '连续流渲染', exact: true }).click()
    await expect(scroller.getByText('分页回答。', { exact: true })).toBeInViewport()
    await expect(code).toBeVisible()
    const readDistances = () =>
      page.evaluate((): number[] => Reflect.get(window, 'conversationScrollDistances'))
    await expect.poll(async () => (await readDistances()).length).toBe(12)
    expect(Math.max(...(await readDistances()))).toBeLessThanOrEqual(1)
  })

  test('发送后的详情同步失败仍保留消息并接收已受理的回答', async ({ desktop, modelEndpoint }) => {
    if (!modelEndpoint) throw new Error('受控端点不存在')
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const send = page.getByRole('button', { name: '发送消息', exact: true })
    const messages = page.getByLabel('消息记录')
    await expect(input).toBeEnabled()
    await input.fill('分页-已经显示的提问')
    await input.press('Enter')
    await expect(messages.getByText('分页回答。', { exact: true })).toBeVisible()
    await expect(send).toBeVisible()

    await desktop.evaluate(({ ipcMain }, channel) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => ({ ok: false, error: '受控详情同步失败' }))
    }, IPC_CHANNELS.getConversation)
    await input.fill('连续流渲染')
    await input.press('Enter')
    await expect(page.getByRole('alert')).toContainText('受控详情同步失败')
    await expect(messages.getByText('分页-已经显示的提问', { exact: true })).toBeVisible()
    await expect(messages.getByRole('heading', { name: '连续流渲染', exact: true })).toBeVisible()
    modelEndpoint.finishStream()
    await expect(send).toBeVisible()
    await expect(messages.getByRole('article')).toHaveCount(4)
  })

  for (const renderDelay of [0, 80])
    test(`持续分片在排版前显示，复用稳定节点且不抢回阅读位置（${renderDelay}ms）`, async ({
      desktop,
      modelEndpoint,
    }) => {
      test.setTimeout(60_000)
      if (!modelEndpoint) throw new Error('受控端点不存在')
      const page = await desktop.firstWindow()
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await page.evaluate((delay) => {
        let hold = false
        const held: (() => void)[] = []
        let replies = 0
        const OriginalWorker = window.Worker
        class DelayedWorker extends OriginalWorker {
          postMessage(message: unknown): void {
            const send = (): void => {
              this.addEventListener('message', () => replies++, { once: true })
              super.postMessage(message)
            }
            if (hold) held.push(send)
            else if (delay) setTimeout(send, delay)
            else send()
          }
        }
        Reflect.set(window, 'holdMarkdown', () => {
          hold = true
        })
        Reflect.set(window, 'heldMarkdown', () => held.length)
        Reflect.set(window, 'resumeMarkdown', () => {
          hold = false
          const before = replies
          for (const send of held.splice(0)) send()
          return before
        })
        Reflect.set(window, 'markdownReplies', () => replies)
        Reflect.set(window, 'Worker', DelayedWorker)
      }, renderDelay)
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      await expect(input).toBeEnabled({ timeout: 40_000 })
      await input.fill('连续流渲染')
      await input.press('Enter')
      const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true })
      await expect(answer.getByRole('heading', { name: '连续流渲染', exact: true })).toBeVisible()
      await expect(answer).toContainText('连续正文：')
      await answer.evaluate((element) => {
        const heading = element.querySelector('h1'),
          code = element.querySelector('pre'),
          button = element.querySelector('button[data-copy-code]'),
          tail = element.querySelector('.markdown-part:last-child > p')
        const updates: {
          length: number
          characters: number
          time: number
          lastPacketDelay: number | null
        }[] = []
        const reveals: { text: string; opacity: number }[] = []
        const observeReveal = (event: Event): void => {
          if (
            !(event instanceof AnimationEvent) ||
            event.animationName !== 'markdown-stream-reveal' ||
            !(event.target instanceof HTMLElement)
          )
            return
          reveals.push({
            text: event.target.textContent ?? '',
            opacity: Number(getComputedStyle(event.target).opacity),
          })
        }
        element.addEventListener('animationstart', observeReveal)
        const prefixLength = (tail?.textContent ?? '').trimEnd().length
        let previous = 0
        let shrank = false
        let frame = requestAnimationFrame(sample)
        function sample(time: number): void {
          const text = (tail?.textContent ?? '').trimEnd().slice(prefixLength)
          if (text.length < previous) shrank = true
          if (text.length > previous) {
            const latest = Array.from(text.matchAll(/序号\d{3}时刻(\d{13})正文。/g)).at(-1)
            updates.push({
              length: text.length,
              characters: text.length - previous,
              time,
              lastPacketDelay: latest ? Date.now() - Number(latest[1]) : null,
            })
            previous = text.length
          }
          frame = requestAnimationFrame(sample)
        }
        Reflect.set(window, 'streamRenderingReport', () => ({
          updates,
          reveals,
          shrank,
          sameHeading: heading === element.querySelector('h1'),
          sameCode: code === element.querySelector('pre'),
          sameButton: button === element.querySelector('button[data-copy-code]'),
          sameParagraph: tail === element.querySelector('.markdown-part:last-child > p'),
        }))
        Reflect.set(window, 'stopStreamObservation', () => {
          cancelAnimationFrame(frame)
          element.removeEventListener('animationstart', observeReveal)
        })
      })
      const packets: string[] = []
      for (let index = 0; index < 60; index++) {
        const packet = `序号${String(index).padStart(3, '0')}时刻${Date.now()}正文。`
        packets.push(packet)
        modelEndpoint.appendStream(packet)
        await new Promise((resolve) => setTimeout(resolve, 12))
      }
      await expect(answer).toContainText(packets.at(-1)!)
      await expect
        .poll(() =>
          page.evaluate(
            () => Reflect.get(window, 'streamRenderingReport')().updates.at(-1)?.length,
          ),
        )
        .toBe(packets.join('').length)
      const report = await page.evaluate(() => Reflect.get(window, 'streamRenderingReport')())
      await mkdir('.artifacts', { recursive: true })
      await writeFile(
        `.artifacts/stream-preview-${renderDelay}.json`,
        JSON.stringify(report, null, 2),
      )
      expect(report.updates.length).toBeGreaterThan(1)
      expect(report.updates.at(-1)?.lastPacketDelay).toBeLessThan(350)
      expect(report.shrank).toBe(false)
      expect(report.sameHeading).toBe(true)
      expect(report.sameCode).toBe(true)
      expect(report.sameButton).toBe(true)
      expect(report.sameParagraph).toBe(true)
      const fades = report.reveals.filter((sample: { text: string }) =>
        /[序号时刻0-9正文]/.test(sample.text),
      )
      expect(fades.length).toBeGreaterThan(0)
      expect(fades.every((sample: { text: string }) => !sample.text.includes('连续正文：'))).toBe(
        true,
      )
      expect(fades.some((sample: { opacity: number }) => sample.opacity < 1)).toBe(true)
      await page.evaluate(() => Reflect.get(window, 'stopStreamObservation')())

      const tail = answer.locator('.markdown-part:last-child > p')
      const probe = '这一批文字整段到达，在连续换行时也能看见尾端的透明度变化。'.repeat(6)
      await expect(answer.locator('.markdown-stream-fragment')).toHaveCount(0)
      await tail.evaluate((paragraph) => {
        Reflect.set(window, 'previewParagraph', paragraph)
        paragraph.addEventListener(
          'animationstart',
          () => {
            const fragments = Array.from(paragraph.querySelectorAll('.markdown-stream-fragment'))
            Reflect.set(
              window,
              'previewLines',
              new Set(
                fragments.flatMap((fragment) =>
                  Array.from(fragment.getClientRects(), (rect) => rect.top),
                ),
              ).size,
            )
            Reflect.set(
              window,
              'previewOpacities',
              fragments.map((fragment) => Number(getComputedStyle(fragment).opacity)),
            )
          },
          { once: true },
        )
        Reflect.get(window, 'holdMarkdown')()
      })
      modelEndpoint.appendStream(probe)
      await expect(tail).toHaveText(`连续正文：${packets.join('')}${probe}`)
      await expect.poll(() => page.evaluate(() => Reflect.get(window, 'heldMarkdown')())).toBe(1)
      await expect
        .poll(() => page.evaluate(() => Reflect.get(window, 'previewLines')))
        .toBeGreaterThan(1)
      const opacities: number[] = await page.evaluate(() => Reflect.get(window, 'previewOpacities'))
      expect(new Set(opacities).size).toBeGreaterThan(1)
      expect(opacities.every((opacity) => opacity > 0 && opacity < 1)).toBe(true)
      const replies: number = await page.evaluate(() => Reflect.get(window, 'resumeMarkdown')())
      await expect
        .poll(() => page.evaluate(() => Reflect.get(window, 'markdownReplies')()))
        .toBeGreaterThan(replies)
      await expect(tail).toHaveText(`连续正文：${packets.join('')}${probe}`)
      expect(
        await tail.evaluate((paragraph) => paragraph === Reflect.get(window, 'previewParagraph')),
      ).toBe(true)
      await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeVisible()
      const scroller = page.locator('[data-conversation-scroll]')
      const distanceFromBottom = () =>
        scroller.evaluate((element) =>
          Math.abs(element.scrollHeight - element.scrollTop - element.clientHeight),
        )
      await expect.poll(distanceFromBottom).toBeLessThan(1)
      const composer = page.locator('[data-conversation-composer]')
      const runningIndicator = composer.getByRole('button', { name: '正在执行', exact: true })
      const dots = runningIndicator.locator('.conversation-progress-dots > span')
      await expect(runningIndicator).toBeDisabled()
      await expect(dots).toHaveCount(3)
      await expect(dots.first()).toHaveCSS('animation-iteration-count', 'infinite')
      expect(
        new Set(
          await dots.evaluateAll((items) =>
            items.map((dot) => getComputedStyle(dot).animationDelay),
          ),
        ).size,
      ).toBe(3)
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await expect(dots.first()).toHaveCSS('animation-name', 'none')
      modelEndpoint.appendStream('减少动态效果时收到的新文字。')
      await expect(answer).toContainText('减少动态效果时收到的新文字。')
      await expect(answer.locator('.markdown-stream-fragment')).toHaveCount(0)
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      const indicatorBounds = (await runningIndicator.boundingBox())!
      const inputArea = (await composer.boundingBox())!
      expect(indicatorBounds.x + indicatorBounds.width / 2).toBeCloseTo(
        inputArea.x + inputArea.width / 2,
      )
      expect(indicatorBounds.y + indicatorBounds.height).toBeLessThan(inputArea.y)

      await scroller.evaluate((element) => {
        element.scrollTop = 120
      })
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(120)
      modelEndpoint.appendStream('\n\n阅读期间的新段落。'.repeat(15))
      await expect(answer).toContainText('阅读期间的新段落。')
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(120)
      const latest = composer.getByRole('button', { name: '回到最新消息', exact: true })
      await expect(latest.locator('.conversation-progress-dots > span')).toHaveCount(3)
      await latest.click()
      await expect.poll(distanceFromBottom).toBeLessThan(1)

      await expect(answer.locator('.markdown-stream-fragment')).toHaveCount(0)
      await answer.evaluate((element) => {
        const events: { text: string; container: string; active: boolean; opacity: number }[] = []
        element.addEventListener('animationstart', (event) => {
          const node = event.target
          if (
            !(event instanceof AnimationEvent) ||
            event.animationName !== 'markdown-stream-reveal' ||
            !(node instanceof HTMLElement)
          )
            return
          events.push({
            text: node.textContent ?? '',
            container: node.parentElement?.tagName ?? '',
            active: !!node.closest('.markdown-message[data-streaming]'),
            opacity: Number(getComputedStyle(node).opacity),
          })
        })
        Reflect.set(window, 'mixedMarkdownReveals', events)
      })
      const hasReveal = (container: string, text: string, active = true) =>
        page.evaluate(
          ({ container, text, active }) =>
            Reflect.get(window, 'mixedMarkdownReveals').some(
              (event: { text: string; container: string; active: boolean; opacity: number }) =>
                event.container === container &&
                text.includes(event.text) &&
                event.active === active &&
                event.opacity > 0 &&
                event.opacity < 1,
            ),
          { container, text, active },
        )
      modelEndpoint.appendStream('\n\n## 混排标题\n\n- **核查要点** 已检查。')
      await expect(answer.getByRole('heading', { name: '混排标题' })).toBeVisible()
      await expect.poll(() => hasReveal('H2', '混排标题')).toBe(true)
      await expect.poll(() => hasReveal('STRONG', '核查要点')).toBe(true)
      await expect(answer.locator('.markdown-stream-fragment')).toHaveCount(0)
      modelEndpoint.appendStream('补')
      await expect.poll(() => hasReveal('LI', '补')).toBe(true)
      modelEndpoint.appendStream('\n\n建议检查 `npm test` 和 [项目文档](https://example.com)。')
      await expect(answer.getByRole('link', { name: '项目文档' })).toBeVisible()
      await expect.poll(() => hasReveal('CODE', 'npm test')).toBe(true)
      await expect.poll(() => hasReveal('A', '项目文档')).toBe(true)
      await expect(answer.locator('.markdown-stream-fragment')).toHaveCount(0)

      await scroller.evaluate((element) => {
        element.scrollTop = 120
      })
      await expect(latest).toBeEnabled()
      await page.evaluate(() => Reflect.get(window, 'holdMarkdown')())
      modelEndpoint.appendStream('\n\n**完成前**的最后一段及时显示。')
      modelEndpoint.finishStream()
      await expect(page.getByRole('button', { name: '停止生成', exact: true })).not.toBeVisible()
      await expect.poll(() => page.evaluate(() => Reflect.get(window, 'heldMarkdown')())).toBe(1)
      await page.evaluate(() => Reflect.get(window, 'resumeMarkdown')())
      await expect(answer).toContainText('完成前的最后一段及时显示。')
      await expect.poll(() => hasReveal('STRONG', '完成前', false)).toBe(true)
      await expect(answer.locator('.markdown-stream-fragment')).toHaveCount(0)
      await expect(latest.locator('svg')).toBeVisible()
      await latest.press('Enter')
      await expect.poll(distanceFromBottom).toBeLessThan(1)
      await expect(latest).toHaveCount(0)
      await expect(answer.locator('pre')).toHaveCount(12)

      const viewportBounds = (await scroller.boundingBox())!
      const composerBounds = (await composer.boundingBox())!
      expect(viewportBounds.y + viewportBounds.height).toBeCloseTo(
        composerBounds.y + composerBounds.height,
      )
      expect(
        viewportBounds.x + viewportBounds.width - composerBounds.x - composerBounds.width,
      ).toBeCloseTo(6)

      const composerTop = () => composer.evaluate((element) => element.getBoundingClientRect().top)
      await input.fill('未发送的多行草稿。\n'.repeat(10))
      await expect.poll(composerTop).toBeLessThan(composerBounds.y)
      await expect.poll(distanceFromBottom).toBeLessThan(1)
      await expect
        .poll(async () => {
          const bottom = await answer.evaluate((element) => element.getBoundingClientRect().bottom)
          return (await composerTop()) - bottom
        })
        .toBeGreaterThanOrEqual(12)
    })

  test('流式 Markdown、高亮、复制、链接与深色小窗口布局', async ({ desktop, modelEndpoint }) => {
    if (!modelEndpoint) throw new Error('受控端点不存在')
    const page = await desktop.firstWindow()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    // 只替换本次 Electron 进程的系统调用，验证真实 IPC，不写用户剪贴板或打开外部浏览器。
    await desktop.evaluate(({ clipboard, shell }) => {
      const state: { copies: string[]; links: string[]; copyFails: boolean; linkFails: boolean } = {
        copies: [],
        links: [],
        copyFails: false,
        linkFails: false,
      }
      Reflect.set(globalThis, 'callumMarkdownTest', state)
      clipboard.writeText = async (text) => {
        if (state.copyFails) throw new Error('受控复制失败')
        state.copies.push(text)
      }
      shell.openExternal = async (url) => {
        if (state.linkFails) throw new Error('受控打开失败')
        state.links.push(url)
      }
    })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('Markdown 流式\n# 用户消息保留原文')
    await input.press('Enter')
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    const heading = answer.getByRole('heading', { name: 'Markdown 示例', exact: true })
    const copyAnswer = answer.getByRole('button', { name: '复制回答', exact: true })
    await expect(heading).toBeVisible()
    await expect(answer.locator('strong')).toHaveText('粗体')
    await expect(answer.locator('blockquote')).toContainText('引用内容')
    await expect(answer.locator('li')).toHaveCount(4)
    await expect(answer.locator('ul ul')).toHaveCount(1)
    await expect(answer.locator('code .hljs-keyword').first()).toHaveText('const')
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).toBeVisible()
    await heading.hover()
    await expect(copyAnswer).toHaveCount(0)
    await expect(
      page.getByRole('article', { name: '你的消息', exact: true }).locator('h1'),
    ).toHaveCount(0)
    const code = answer.locator('pre').first()
    const scrollLeft = await code.evaluate((element) => {
      element.scrollLeft = 160
      return element.scrollLeft
    })
    expect(scrollLeft).toBeGreaterThan(0)
    const copy = answer.getByRole('button', { name: '复制代码', exact: true }).first()
    await copy.focus()
    await copy.press('Enter')
    await expect(answer.getByRole('button', { name: '代码已复制', exact: true })).toBeFocused()
    modelEndpoint.finishMarkdown()
    await expect(answer.getByText('回答已经完成。', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '停止生成', exact: true })).not.toBeVisible()
    await expect(answer.getByRole('table')).toBeVisible()
    await expect(answer.locator('pre')).toHaveCount(2)
    // 新快照替换了 DOM，代码续写仍保留阅读位置与键盘焦点；旧的复制反馈不能用于新代码。
    await expect.poll(() => code.evaluate((element) => element.scrollLeft)).toBe(scrollLeft)
    await expect(copy).toBeFocused()
    await expect(answer.getByRole('button', { name: '代码已复制', exact: true })).toHaveCount(0)
    await copy.press('Enter')
    await expect(answer.getByRole('button', { name: '代码已复制', exact: true })).toBeVisible()
    expect(
      await desktop.evaluate(() => Reflect.get(globalThis, 'callumMarkdownTest').copies),
    ).toEqual([MARKDOWN_CODE_START, MARKDOWN_CODE])
    const actions = answer.getByRole('group', { name: '消息操作', exact: true })
    await input.focus()
    await input.hover()
    await expect(actions).toHaveCSS('opacity', '1')
    await expect(copyAnswer).toHaveCSS('opacity', '1')
    await expect(actions.locator('time')).toHaveCSS('opacity', '0')
    await heading.hover()
    await expect(actions).toHaveCSS('opacity', '1')
    await expect(actions.locator('time')).toHaveCSS('opacity', '1')
    await copyAnswer.click()
    expect(
      await desktop.evaluate(() => Reflect.get(globalThis, 'callumMarkdownTest').copies.at(-1)),
    ).toBe(MARKDOWN_START + MARKDOWN_END)
    await answer
      .getByRole('heading', { name: 'Markdown 示例', exact: true })
      .scrollIntoViewIfNeeded()
    const denseParagraph = answer.locator('p').filter({ hasText: MARKDOWN_DENSE_PATH })
    await expect(denseParagraph).toBeVisible()
    expect(
      await denseParagraph.evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
    await page.screenshot({ path: '.artifacts/screenshots/markdown-light-prose.png' })
    await answer.getByRole('link', { name: '项目文档', exact: true }).click()
    expect(
      await desktop.evaluate(() => Reflect.get(globalThis, 'callumMarkdownTest').links),
    ).toEqual(['https://example.com/docs?source=callum'])
    expect(page.url()).toBe('callum://app/')
    await page.screenshot({ path: '.artifacts/screenshots/markdown-light.png' })
    await desktop.evaluate(() => {
      Reflect.get(globalThis, 'callumMarkdownTest').copyFails = true
      Reflect.get(globalThis, 'callumMarkdownTest').linkFails = true
    })
    await answer.getByRole('button', { name: '复制代码', exact: true }).last().click()
    await expect(answer.getByRole('alert')).toHaveText('代码复制失败，请重试。')
    await answer.getByRole('link', { name: '项目文档', exact: true }).click()
    await expect(answer.getByRole('alert')).toHaveText('网页链接无法打开，请检查地址后重试。')
    await desktop.evaluate(() => {
      Reflect.get(globalThis, 'callumMarkdownTest').copyFails = false
      Reflect.get(globalThis, 'callumMarkdownTest').linkFails = false
    })
    const sidebar = page.getByRole('region', { name: '最近', exact: true })
    const conversation = sidebar.locator('button[aria-current="page"]')
    const title = (await conversation.innerText()).trim()
    if (!title) throw new Error('会话标题不存在')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await sidebar.getByRole('button', { name: title, exact: true }).click()
    await expect(answer.getByRole('table')).toBeVisible()
    const table = answer.locator('.markdown-table-wrap')
    expect(await table.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
    await table.focus()
    await table.press('ArrowRight')
    await expect.poll(() => table.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
    expect(
      await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
    await page.screenshot({ path: '.artifacts/screenshots/markdown-dark-compact.png' })
    await answer
      .getByRole('heading', { name: 'Markdown 示例', exact: true })
      .scrollIntoViewIfNeeded()
    await expect(denseParagraph).toBeVisible()
    expect(
      await denseParagraph.evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
    await page.screenshot({ path: '.artifacts/screenshots/markdown-dark-prose.png' })
    expect(errors).toEqual([])
  })

  test('模型中的 HTML 与危险链接不执行，图片不加载，IPC 拒绝系统协议', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const requests: string[] = []
    page.on('request', (request) => {
      if (request.url().startsWith('https://example.invalid/')) requests.push(request.url())
    })
    await desktop.evaluate(({ shell }) => {
      shell.openExternal = async () => {
        throw new Error('非法链接不应触及系统调用')
      }
    })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('Markdown 安全')
    await input.press('Enter')
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    await expect(answer.getByRole('heading', { name: '安全展示', exact: true })).toBeVisible()
    await expect(
      answer
        .locator('.markdown-message')
        .locator('script, img, iframe, svg, style, form, [onclick], [onerror]'),
    ).toHaveCount(0)
    await expect(answer.getByRole('link', { name: '网页', exact: true })).toBeVisible()
    expect(
      await answer
        .locator('a')
        .evaluateAll((elements) =>
          elements.every((element) => /^https?:\/\//.test(element.getAttribute('href') ?? '')),
        ),
    ).toBe(true)
    expect(await page.evaluate(() => Reflect.get(window, 'markdownExecuted'))).toBeUndefined()
    const results = await page.evaluate(async () =>
      Promise.all(
        [
          'javascript:alert(1)',
          'file:///tmp/file',
          'callum://app/',
          'mailto:test@example.com',
          'https://user:pass@example.com',
        ].map((url) => window.callum.openWebLink(url)),
      ),
    )
    expect(results.every((result) => !result.ok)).toBe(true)
    const invalidCopy: unknown = await page.evaluate(() =>
      Reflect.apply(window.callum.copyCode, undefined, [{ command: 'unexpected' }]),
    )
    expect(invalidCopy).toEqual({ ok: false, error: '代码复制失败，请重试。' })
    expect(requests).toEqual([])
    expect(page.url()).toBe('callum://app/')
  })

  test('长内容完整回退为文本，取消及切换页面后不遗留旧排版', async ({ desktop, modelEndpoint }) => {
    const page = await desktop.firstWindow()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('连续流渲染')
    await input.press('Enter')
    let answer = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    await expect(answer.getByRole('heading', { name: '连续流渲染', exact: true })).toBeVisible()
    await expect(answer.locator('.markdown-stream-fragment')).toHaveCount(0)
    await answer.evaluate((element) => {
      const stop = (event: Event): void => {
        if (!(event instanceof AnimationEvent) || event.animationName !== 'markdown-stream-reveal')
          return
        element.removeEventListener('animationstart', stop)
        document.querySelector<HTMLButtonElement>('button[aria-label="停止生成"]')?.click()
      }
      element.addEventListener('animationstart', stop)
    })
    modelEndpoint?.appendStream('\n\n- **停止时**保留最后一批文字。')
    await expect(page.getByText('生成已停止', { exact: true })).toBeVisible()
    await expect(answer).toContainText('停止时保留最后一批文字。')
    await expect(answer.locator('.markdown-stream-fragment')).toHaveCount(0)
    modelEndpoint?.finishStream()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(page.getByRole('heading', { name: '连续流渲染', exact: true })).not.toBeVisible()
    await input.fill('Markdown 长内容')
    await input.press('Enter')
    answer = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    await expect(answer.getByText('内容较长，已按文本显示。', { exact: true })).toBeVisible()
    expect(await answer.locator('p').filter({ hasText: '完整长内容-' }).innerText()).toHaveLength(
      '完整长内容-'.length + 256 * 1024,
    )
    expect(
      await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
  })

  test('排版 Worker 无响应时有界终止并完整回退文本', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    await page.evaluate(() => {
      const OriginalWorker = window.Worker
      class SilentWorker extends OriginalWorker {
        postMessage(): void {
          /* 故意不转发请求，用于验证真实的 Worker 超时与释放。 */
        }
        terminate(): void {
          Reflect.set(window, 'markdownWorkerTerminated', true)
          super.terminate()
        }
      }
      Reflect.set(window, 'Worker', SilentWorker)
    })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('Markdown 安全')
    await input.press('Enter')
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    await expect(
      answer.getByText('消息排版暂不可用，已按文本显示。', { exact: true }),
    ).toBeVisible()
    await expect(answer).toContainText('# 安全展示')
    await expect(answer.locator('h1, script, img, iframe')).toHaveCount(0)
    expect(await page.evaluate(() => Reflect.get(window, 'markdownWorkerTerminated'))).toBe(true)
    await expect(input).toBeEnabled()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByRole('heading', { name: '设置', level: 1, exact: true })).toBeVisible()
  })
})

async function observeActivityFades(page: Page) {
  await page.evaluate(() => {
    const events: {
      part: string
      stepId: string | null
      text: string
      opacity: number
      duration: string
      groupHeader: boolean
    }[] = []
    document.addEventListener('animationstart', (event) => {
      const element = event.target
      if (!(element instanceof HTMLElement) || !element.closest('.activity-run')) return
      const part =
        event.animationName === 'activity-stream-reveal'
          ? element.dataset.activityFade
          : event.animationName === 'markdown-stream-reveal' &&
              element.closest('.activity-commentary')
            ? 'commentary'
            : undefined
      if (!part) return
      const style = getComputedStyle(element)
      events.push({
        part,
        stepId: element.closest('[data-step-id]')?.getAttribute('data-step-id') ?? null,
        text: element.textContent?.trim() ?? '',
        opacity: Number(style.opacity),
        duration: style.animationDuration,
        groupHeader: element.classList.contains('activity-group-label'),
      })
    })
    Reflect.set(window, 'activityFades', events)
  })
  return () =>
    page.evaluate(() => Reflect.get(window, 'activityFades')) as Promise<
      {
        part: string
        stepId: string | null
        text: string
        opacity: number
        duration: string
        groupHeader: boolean
      }[]
    >
}

test.describe('Codex 风格过程展示', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('纯空白过程说明不占位，展开收起和重载后保持紧凑', async ({
    desktop,
    modelEndpoint,
  }, testInfo) => {
    const page = await desktop.firstWindow()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    const timeline = answer.getByRole('region', { name: '调用过程', exact: true })
    const toggle = timeline.getByRole('button', { name: '调用过程', exact: true })
    const overview = timeline.getByRole('region', { name: '过程概述', exact: true })
    const thinking = overview.getByRole('button', { name: '思考过程', exact: true })
    async function expectCompact(): Promise<void> {
      await expect(thinking).toHaveCount(3)
      await expect(
        timeline.locator('.activity-reveal-enter-active, .activity-reveal-leave-active'),
      ).toHaveCount(0)
      const gaps = await overview.evaluate((element) => {
        const rows = [...element.querySelectorAll('.activity-rows > [data-step-id]')]
        return rows.slice(1).map((row, index) => {
          const previous = rows[index]!.querySelector('.activity-heading')!
          return row.getBoundingClientRect().top - previous.getBoundingClientRect().bottom
        })
      })
      expect(gaps).toHaveLength(4)
      for (const gap of gaps) {
        expect(gap).toBeGreaterThanOrEqual(0)
        expect(gap).toBeLessThanOrEqual(10)
      }
      await expect(overview.locator('.activity-commentary')).toHaveCount(0)
    }
    await expect(input).toBeEnabled()
    await input.fill('分阶段过程空白')
    await input.press('Enter')
    for (let index = 0; index < 2; index++) {
      await expect.poll(() => modelEndpoint?.pendingProcess).toBe(1)
      modelEndpoint!.continueProcess()
    }
    await expect(answer).toContainText('已完成项目检查，文件内容已核实。')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expectCompact()
    await thinking.first().press('Enter')
    await expect(overview.getByLabel('思考内容', { exact: true })).toContainText(
      '核对调用结果，再决定下一步。',
    )
    await thinking.first().press('Space')
    await expect(overview.getByLabel('思考内容', { exact: true })).toHaveCount(0)
    await expectCompact()
    const file = overview.getByRole('button', { name: '工具详情：已读取 fixture.txt', exact: true })
    await file.click()
    await expect(overview.getByLabel('工具结果', { exact: true })).toContainText('controlled-file')
    await file.click()
    await expect(overview.locator('[data-tool-details]')).toHaveCount(0)
    await expectCompact()
    await timeline.screenshot({ path: testInfo.outputPath('compact-whitespace-timeline.png') })
    await page.reload()
    await waitForCallumReady(page)
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '分阶段过程空白', exact: true })
      .click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expectCompact()
  })

  test('纯空白回答不生成占位段落，原始内容仍可读取', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    await expect(input).toBeEnabled()
    await input.fill('Markdown 纯空白')
    await input.press('Enter')
    await expect(answer.getByRole('group', { name: '执行状态', exact: true })).toContainText(
      '已处理',
    )
    const content = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.conversations[0]) throw new Error('会话不存在')
      const detail = await window.callum.getConversation(overview.value.conversations[0].id)
      if (!detail.ok) throw new Error(detail.error)
      return detail.value.messages.findLast((message) => message.role === 'assistant')?.content
    })
    expect(content).toEqual([expect.objectContaining({ type: 'text', text: '\n \t\n\n\n' })])
    await expect(answer.locator('.markdown-message > p')).toHaveCount(0)
    await expect(answer.locator('.markdown-message')).toHaveCSS('height', '0px')
  })

  test('运行中直接显示单条操作，结束收起，标题支持键盘展开', async ({ desktop, modelEndpoint }) => {
    const page = await desktop.firstWindow()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const fades = await observeActivityFades(page)
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    const timeline = answer.getByRole('region', { name: '调用过程', exact: true })
    const toggle = timeline.getByRole('button', { name: '调用过程', exact: true })
    const overview = timeline.getByRole('region', { name: '过程概述', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('分阶段过程命令')
    await input.press('Enter')
    await expect(answer).toContainText('我会先运行检查命令')
    // 运行中不要求先打开外层过程，也不提供可折叠的“思考中”按钮。
    await expect(toggle).toHaveCount(0)
    await expect(overview.getByLabel('思考内容')).toBeVisible()
    await expect(overview.getByLabel('思考内容')).toContainText('核对调用结果，再决定下一步。')
    await expect(overview.getByRole('button', { name: '思考过程', exact: true })).toHaveCount(0)
    await expect(overview.locator('.activity-shimmer')).toHaveText('思考中')
    await expect(overview).toHaveCSS('border-left-width', '0px')
    await expect(overview).toHaveCSS('font-size', '14px')
    await page.screenshot({
      path: '.artifacts/screenshots/activity-thinking-light.png',
      animations: 'disabled',
    })
    await expect.poll(() => modelEndpoint?.pendingProcess).toBe(1)
    modelEndpoint!.continueProcess()
    await expect(answer).toContainText('命令检查已完成')
    const thinking = overview.getByRole('button', { name: '思考过程', exact: true }).first()
    await expect(thinking).toHaveAttribute('aria-expanded', 'false')
    await thinking.focus()
    await thinking.press('Enter')
    await expect(thinking).toHaveAttribute('aria-expanded', 'true')
    await expect(thinking.locator('svg')).toHaveCSS('opacity', '1')
    await thinking.press('Space')
    await expect(thinking).toHaveAttribute('aria-expanded', 'false')
    const command = overview.getByRole('button', {
      name: /^工具详情：(已运行|已在 \d+s 内运行) .*controlled-fold-output/,
    })
    await expect(command).toBeVisible()
    await expect
      .poll(async () =>
        (await fades()).some(
          (event) =>
            event.part === 'commentary' &&
            event.text.includes('检查') &&
            event.opacity < 0.7 &&
            event.duration === '0.5s',
        ),
      )
      .toBe(true)
    const commandId = await command.evaluate((element) =>
      element.closest('[data-step-id]')?.getAttribute('data-step-id'),
    )
    await expect
      .poll(async () =>
        (await fades()).some(
          (event) => event.part === 'row' && event.stepId === commandId && event.opacity < 0.7,
        ),
      )
      .toBe(true)
    await expect(overview.getByRole('button', { name: /^操作分组：/ })).toHaveCount(0)
    await expect(command).toHaveAttribute('aria-expanded', 'false')
    await command.focus()
    await command.press('Enter')
    const terminal = overview.locator('.activity-terminal')
    await expect(terminal.getByLabel('命令', { exact: true })).toContainText(
      'controlled-fold-output',
    )
    await expect(terminal.locator('.activity-terminal-prompt')).toHaveText(
      process.platform === 'win32' ? 'PS>' : '$',
    )
    await expect(terminal.getByLabel('工具结果', { exact: true })).toHaveText(
      'controlled-fold-output',
    )
    const raw = overview.locator('.activity-command-record')
    await expect(raw.getByText('退出码 0', { exact: true })).toBeVisible()
    await expect(overview.getByText('目标与参数', { exact: true })).toHaveCount(0)
    await expect(raw).not.toHaveAttribute('open')
    await expect(overview.getByRole('button', { name: '刷新结果', exact: true })).toHaveCount(0)
    await expect(timeline.locator('.activity-reveal-enter-active')).toHaveCount(0)
    await command.evaluate((element) => (element as HTMLElement).blur())
    await overview
      .locator('[data-tool-details]')
      .screenshot({ path: '.artifacts/screenshots/activity-command-terminal.png' })
    await terminal.focus()
    // 最后一阶段和手动展开均使用系统减少动态效果设置。
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const liveFadeCount = (await fades()).length
    await expect.poll(() => modelEndpoint?.pendingProcess).toBe(1)
    modelEndpoint!.continueProcess()
    await expect(answer).toContainText('已完成项目检查')
    expect(modelEndpoint!.requests.some((request) => request.reasoningReturned)).toBe(true)
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(toggle).toBeFocused()
    await expect(overview).toHaveCount(0)
    await expect(answer.getByRole('group', { name: '执行状态', exact: true })).toHaveCount(1)
    await toggle.press('Enter')
    await expect(overview).toContainText('命令检查已完成')
    await expect(command).toBeVisible()
    await expect(
      overview.getByRole('button', { name: '工具详情：已读取 fixture.txt', exact: true }),
    ).toBeVisible()
    await expect(
      overview.getByRole('button', { name: '思考过程', exact: true }).first(),
    ).toContainText('已思考')
    await expect(overview.locator('[data-tool-details]')).toHaveCount(0)
    await expect(timeline.locator('.activity-reveal-enter-active')).toHaveCount(0)
    expect((await fades()).length).toBe(liveFadeCount)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await toggle.press('Space')
    await expect(overview).toHaveCount(0)
    await toggle.press('Space')
    await expect(command).toBeVisible()
    expect((await fades()).length).toBe(liveFadeCount)
    await input.focus()
    await page.mouse.move(1, 1)
    await timeline.screenshot({
      path: '.artifacts/screenshots/activity-single-operation-light.png',
    })
    await toggle.click()
    await expect(overview).toHaveCount(0)
    await input.focus()
    await page.mouse.move(1, 1)
    // 收起且无悬停/焦点时隐藏箭头；标题的完整区域可点击。
    await expect(toggle.locator('svg')).toHaveCSS('opacity', '0')
    await toggle.hover()
    await expect(toggle.locator('svg')).toHaveCSS('opacity', '1')
    await page.screenshot({
      path: '.artifacts/screenshots/activity-collapsed-light.png',
      animations: 'disabled',
    })
    await toggle.click()
    await toggle.click()
    await toggle.click()
    await expect(overview).toContainText('命令检查已完成')
    await expect(timeline.locator('.activity-body').first()).toHaveJSProperty('inert', false)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '分阶段过程命令', exact: true })
      .click()
    await toggle.click()
    await overview.getByRole('button', { name: '思考过程', exact: true }).first().click()
    await expect(overview.getByLabel('思考内容').first()).toBeVisible()
    await expect(
      overview.locator('.activity-reveal-enter-active, .activity-reveal-leave-active'),
    ).toHaveCount(0)
    await expect
      .poll(() =>
        overview
          .getByLabel('思考文本')
          .first()
          .evaluate((element) => element.clientHeight),
      )
      .toBeGreaterThan(20)
    await page.screenshot({
      path: '.artifacts/screenshots/activity-expanded-dark.png',
      animations: 'disabled',
    })
    expect(
      await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
    await command.click()
    await expect(terminal.getByLabel('工具结果', { exact: true })).toHaveText(
      'controlled-fold-output',
    )
    await expect(terminal).toHaveCSS('border-top-width', '0px')
    await expect(timeline.locator('.activity-reveal-enter-active')).toHaveCount(0)
    await overview
      .locator('[data-tool-details]')
      .screenshot({ path: '.artifacts/screenshots/activity-command-detail-dark.png' })
  })

  test('分组可展开收起，组内单行对齐，计时和审批失败在历史中保留', async ({
    desktop,
    modelEndpoint,
  }) => {
    const page = await desktop.firstWindow()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const fades = await observeActivityFades(page)
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    const operations = answer.locator('.activity-tool')
    const groups = answer.locator('[data-operation-group]')
    const firstGroup = groups.first()
    const firstToggle = firstGroup.getByRole('button', { name: /^操作分组：/ })
    await expect(input).toBeEnabled()
    await input.fill('操作分组')
    await input.press('Enter')
    await expect.poll(() => modelEndpoint?.pendingProcess).toBe(1)
    modelEndpoint!.continueProcess()
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(operations).toHaveCount(5)
    await expect(answer).toContainText('第一组检查已完成')
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(operations).toHaveCount(0)
    await expect(firstToggle).toHaveText('已查看目录、读取文件、搜索内容、运行了命令')
    await expect
      .poll(async () => (await fades()).some((event) => event.groupHeader && event.opacity < 0.7), {
        timeout: 10_000,
      })
      .toBe(true)
    await expect(firstToggle.locator('.activity-chevron')).toHaveCSS('opacity', '1')
    await firstToggle.focus()
    await firstToggle.press('Enter')
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(operations).toHaveCount(5)
    const file = answer.getByRole('button', { name: '工具详情：已读取 fixture.txt', exact: true })
    await expect(file).toBeVisible()
    const headerBounds = await firstToggle.boundingBox()
    const fileBounds = await file.boundingBox()
    expect(Math.abs(headerBounds!.x - fileBounds!.x)).toBeLessThan(1)
    const labelBounds = await firstToggle.locator('.activity-label').boundingBox()
    const arrowBounds = await firstToggle.locator('.activity-chevron').boundingBox()
    expect(arrowBounds!.x - labelBounds!.x - labelBounds!.width).toBeLessThanOrEqual(8)
    await expect(file).toHaveAttribute('title', /[\\/]fixture\.txt$/)
    await expect(file.locator('.activity-file-target')).toHaveCSS(
      'text-decoration-line',
      'underline',
    )
    await file.focus()
    await file.press('Enter')
    await expect(answer.getByLabel('工具结果', { exact: true })).toContainText('controlled-file')
    await file.press('Space')
    await expect(answer.locator('[data-tool-details]')).toHaveCount(0)
    await expect(
      answer.getByRole('button', { name: /工具详情：已在 .* 中搜索 "controlled-file"/ }),
    ).toBeVisible()
    const command = answer.getByRole('button', {
      name: /^工具详情：(已运行|已在 \d+s 内运行) .*controlled-group-output/,
    })
    await expect(command).toBeVisible()
    await expect(command).toHaveAttribute('aria-expanded', 'false')
    await command.focus()
    await command.press('Enter')
    await expect(answer.getByLabel('工具结果', { exact: true })).toContainText(
      'controlled-group-output',
    )
    await expect(answer.getByLabel('命令', { exact: true })).toContainText('long-command-tail')
    await firstToggle.click()
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(answer.locator('[data-tool-details]')).toHaveCount(0)
    await firstToggle.press('Space')
    await expect(command).toHaveAttribute('aria-expanded', 'false')
    const slowCommand = answer.getByRole('button', {
      name: /^工具详情：已在 \d+s 内运行 .*setTimeout/,
    })
    await expect(slowCommand).toBeVisible()
    const slowCommandId = await slowCommand.evaluate((element) =>
      element.closest('[data-step-id]')?.getAttribute('data-step-id'),
    )
    await expect
      .poll(async () =>
        (await fades()).some(
          (event) =>
            event.part === 'label' &&
            event.stepId === slowCommandId &&
            /已在 \d+s 内运行/.test(event.text),
        ),
      )
      .toBe(true)
    const fixedLabel = await slowCommand.locator('.activity-tool-label > span').first().innerText()
    await page.waitForTimeout(1100)
    await expect(slowCommand.locator('.activity-tool-label > span').first()).toHaveText(fixedLabel)
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(700, 650),
    )
    await expect
      .poll(() =>
        command
          .locator('.activity-tool-target')
          .evaluate((element) => element.scrollWidth > element.clientWidth),
      )
      .toBe(true)
    expect(
      await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
    await input.focus()
    await page.mouse.move(1, 1)
    await answer.screenshot({
      path: '.artifacts/screenshots/activity-group-expanded-light.png',
      animations: 'disabled',
    })
    await expect.poll(() => modelEndpoint?.pendingProcess).toBe(1)
    modelEndpoint!.continueProcess()
    const failed = answer.getByRole('button', {
      name: /^工具详情：读取文件失败 .*missing-group-file/,
    })
    const pending = answer.getByRole('button', { name: /^工具详情：运行命令 · 等待审批/ })
    await expect(failed).toBeVisible()
    await expect(failed.locator('.text-destructive')).toBeVisible()
    await expect(pending).toBeVisible()
    await expect(pending.locator('.activity-shimmer')).toHaveCount(0)
    await expect(pending).not.toContainText('命令已运行')
    const lastToggle = groups.last().getByRole('button', { name: /^操作分组：/ })
    await expect(lastToggle).toHaveAttribute('aria-expanded', 'true')
    await lastToggle.click()
    await expect(lastToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(lastToggle).toContainText('1 项等待审批')
    await expect(lastToggle.locator('.text-destructive')).toContainText('1 项失败')
    await page.getByRole('button', { name: '仅本次允许', exact: true }).click()
    await expect(answer).toContainText('操作分组检查已完成。')
    const toggle = answer.getByRole('button', { name: '调用过程', exact: true })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect(groups).toHaveCount(2)
    for (const group of await groups.all()) {
      const groupToggle = group.getByRole('button', { name: /^操作分组：/ })
      await expect(groupToggle).toHaveAttribute('aria-expanded', 'false')
      await groupToggle.click()
    }
    await expect(operations).toHaveCount(7)
    await expect(failed).toBeVisible()
    await expect(answer.locator('[data-tool-details]')).toHaveCount(0)
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '操作分组', exact: true })
      .click()
    await toggle.click()
    await expect(groups).toHaveCount(2)
    for (const group of await groups.all()) {
      const groupToggle = group.getByRole('button', { name: /^操作分组：/ })
      await expect(groupToggle).toHaveAttribute('aria-expanded', 'false')
      await groupToggle.click()
    }
    await expect(operations).toHaveCount(7)
    await expect(slowCommand.locator('.activity-tool-label > span').first()).toHaveText(fixedLabel)
    await expect(failed).toBeVisible()
    await expect(pending).toHaveCount(0)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '操作分组', exact: true })
      .click()
    await toggle.click()
    await expect(groups).toHaveCount(2)
    for (const group of await groups.all()) {
      const groupToggle = group.getByRole('button', { name: /^操作分组：/ })
      await expect(groupToggle).toHaveAttribute('aria-expanded', 'false')
      await groupToggle.click()
    }
    await expect(operations).toHaveCount(7)
    await answer.screenshot({
      path: '.artifacts/screenshots/activity-group-expanded-dark.png',
      animations: 'disabled',
    })
    for (const group of await groups.all())
      await group.getByRole('button', { name: /^操作分组：/ }).click()
    await expect(operations).toHaveCount(0)
    await answer.screenshot({
      path: '.artifacts/screenshots/activity-group-collapsed-dark.png',
      animations: 'disabled',
    })
  })

  test('终端块展示实时输出、非零退出和历史命令结果，读取失败可重试', async ({
    desktop,
    modelEndpoint,
  }) => {
    const page = await desktop.firstWindow()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    const stop = page.getByRole('button', { name: '停止生成', exact: true })
    const approval = page.getByRole('region', { name: '工具审批', exact: true })
    const terminal = answer.locator('.activity-terminal')
    const pendingCommand = answer.getByRole('button', { name: /^工具详情：运行命令 · 等待审批/ })
    const openDetails = answer.getByRole('button', { name: '调用过程', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await input.fill('命令取消步骤')
    await input.press('Enter')
    await expect(approval).toBeVisible()
    await expect(pendingCommand.locator('.activity-shimmer')).toHaveCount(0)
    await pendingCommand.click()
    await approval.getByRole('button', { name: '仅本次允许', exact: true }).click()
    await expect(terminal.getByLabel('实时输出', { exact: true })).toContainText('command-started')
    const runningCommand = answer.getByRole('button', {
      name: /^工具详情：(正在运行|命令已运行 \d+s)/,
    })
    const status = runningCommand.locator('.activity-shimmer')
    await expect(status).toHaveText(/命令已运行 \d+s/)
    await expect(runningCommand.locator('.activity-tool-target')).toHaveCount(0)
    await answer.screenshot({
      path: '.artifacts/screenshots/activity-running-light.png',
      animations: 'disabled',
    })
    await expect(status).toHaveCSS('animation-name', 'activity-shimmer')
    await expect(runningCommand.locator('.activity-tool-label > svg').first()).toHaveCSS(
      'animation-name',
      'none',
    )
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect(status).toHaveCSS('animation-name', 'none')
    await expect(runningCommand.locator('.activity-tool-spinner')).toHaveCSS(
      'animation-name',
      'none',
    )
    await expect(status).toBeVisible()
    await stop.click()
    await expect(answer.getByRole('group', { name: '执行状态', exact: true })).toContainText(
      '生成已停止',
    )
    await expect(answer.locator('.activity-shimmer')).toHaveCount(0)
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    await input.fill('命令非零步骤')
    await input.press('Enter')
    await approval.getByRole('button', { name: '仅本次允许', exact: true }).click()
    await expect(openDetails).toHaveAttribute('aria-expanded', 'false')
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '命令取消步骤', exact: true })
      .click()
    await openDetails.click()
    await answer.getByRole('button', { name: /^工具详情：(已运行|已在 \d+s 内运行) / }).click()
    await expect(terminal.getByLabel('工具结果', { exact: true })).toHaveText(
      /command-out\s+\[stderr\]\s+command-err/,
    )
    const raw = answer.locator('.activity-command-record')
    const workingDirectory = raw.locator('p').filter({ hasText: '工作目录' })
    await expect(raw.getByText('退出码 3', { exact: true })).toHaveClass('text-destructive')
    await expect(workingDirectory).not.toBeVisible()
    await raw.getByText('原始记录', { exact: true }).click()
    await expect(raw).toHaveAttribute('open', '')
    await expect(workingDirectory).toBeVisible()
    await expect(raw).toContainText('execution_boundary')

    const saved = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      const conversation = overview.ok && overview.value.conversations[0]
      if (!conversation) throw new Error('缺少测试对话')
      const detail = await window.callum.getConversation(conversation.id)
      const run = detail.ok && detail.value.runs.at(-1)
      if (!run) throw new Error('缺少测试执行')
      const steps = await window.callum.listRunSteps(conversation.id, run.id, 0)
      const command = steps.ok && steps.value.steps.find((step) => step.name === 'run_command')
      if (!command) throw new Error('缺少命令步骤')
      return window.callum.getStepDetails(conversation.id, run.id, command.id)
    })
    if (!saved.ok) throw new Error(saved.error)
    // 仅替换本次隔离进程的详情回包，验证读取失败和长输出排版。
    await desktop.evaluate(
      ({ ipcMain }, { channel, value }) => {
        let attempts = 0
        const output = JSON.parse(value.output)
        output.result.stdout.data = Array.from(
          { length: 150 },
          (_, index) => `第 ${index + 1} 行输出`,
        ).join('\n')
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, (_event, _conversation, _run, stepId) => {
          if (stepId !== value.id || ++attempts === 1)
            return { ok: false, error: '受控命令结果读取失败' }
          return { ok: true, value: { ...value, output: JSON.stringify(output) } }
        })
      },
      { channel: IPC_CHANNELS.getStepDetails, value: saved.value },
    )
    const requests = modelEndpoint?.requests.length
    await raw.getByRole('button', { name: '刷新结果', exact: true }).click()
    const failure = answer.getByRole('alert').filter({ hasText: '受控命令结果读取失败' })
    await expect(failure).toBeVisible()
    await expect(raw).toHaveAttribute('open', '')
    await expect(terminal.getByLabel('工具结果', { exact: true })).toContainText('command-out')
    await failure.getByRole('button', { name: '重试', exact: true }).click()
    await expect(failure).toHaveCount(0)
    await expect(terminal.getByLabel('工具结果', { exact: true })).toContainText('第 150 行输出')
    expect(await terminal.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
      true,
    )
    expect(modelEndpoint?.requests.length).toBe(requests)
  })
})

test.describe('独立推理取消与恢复', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')
  for (const withBody of [true, false]) {
    test(`${withBody ? '已有正文' : '只有思考'}时失败，保留输出并在该轮下方显示错误`, async ({
      desktop,
      modelEndpoint,
    }) => {
      test.setTimeout(90_000)
      const page = await desktop.firstWindow()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      await expect(input).toBeEnabled({ timeout: 50_000 })
      const title = withBody ? '读取后异常' : '思考等待'
      await input.fill(title)
      await input.press('Enter')
      const answers = page.getByRole('article', { name: 'Callum 的回答', exact: true })
      const answer = answers.first()
      const thought = answer.getByLabel('思考文本', { exact: true })
      const partial = answer.getByText('这是已输出的正文。', { exact: true })
      const error = answer.getByRole('alert')
      const timeline = answer.getByRole('button', { name: '调用过程', exact: true })
      const toolResult = answer.getByLabel('工具结果', { exact: true })
      await expect(thought).toContainText('这是独立推理，等待后续结果。')
      if (withBody) {
        await answer.getByRole('button', { name: /^操作分组：/ }).click()
        await answer
          .getByRole('button', { name: '工具详情：已读取 fixture.txt', exact: true })
          .first()
          .click()
        await expect(toolResult).toContainText('controlled-file')
        modelEndpoint!.appendStream('这是已输出的正文。')
        await expect(partial).toBeVisible()
      }
      modelEndpoint!.finishStream('length')
      await expect(error).toHaveText('模型输出未完整完成')
      await expect(timeline).toHaveAttribute('aria-expanded', 'true')
      await expect(thought).toBeVisible()
      await expect(thought).toContainText('这是独立推理，等待后续结果。')
      if (withBody) {
        await expect(partial).toBeVisible()
        await expect(toolResult).toContainText('controlled-file')
      }
      const output = await (withBody ? partial : thought).boundingBox()
      const errorBox = await error.boundingBox()
      expect(output && errorBox && output.y + output.height <= errorBox.y).toBe(true)
      await expect(answer.getByText('执行未完成', { exact: false })).toHaveCount(0)

      await page.reload()
      await expect(input).toBeEnabled({ timeout: 50_000 })
      await page
        .getByRole('region', { name: '最近', exact: true })
        .getByRole('button', { name: title, exact: true })
        .click()
      await expect(timeline).toHaveAttribute('aria-expanded', 'true')
      await expect(thought).toContainText('这是独立推理，等待后续结果。')
      await expect(error).toHaveText('模型输出未完整完成')
      if (withBody) await expect(partial).toBeVisible()
      await timeline.click()
      await expect(thought).toHaveCount(0)
      await expect(error).toBeVisible()
      await timeline.click()
      await expect(thought).toBeVisible()

      await input.fill('分页-正常后续')
      await input.press('Enter')
      await expect(answers).toHaveCount(2)
      await expect(answers.last()).toContainText('分页回答。')
      await expect(answers.last().getByRole('alert')).toHaveCount(0)
      await expect(error).toHaveText('模型输出未完整完成')
      if (withBody) await expect(partial).toBeVisible()
    })
  }

  test('只有推理时实时展示，停止后保留部分内容，重载后可展开', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('思考等待')
    await input.press('Enter')
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    await expect(answer.getByLabel('思考内容')).toBeVisible()
    await expect(answer.getByLabel('思考内容')).toContainText('这是独立推理，等待后续结果。')
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(page.getByLabel('思考内容')).toHaveCount(0)
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '思考等待', exact: true })
      .click()
    await expect(answer.getByLabel('思考内容')).toContainText('这是独立推理，等待后续结果。')
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(answer.getByRole('button', { name: '调用过程', exact: true })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    await page.reload()
    await expect(input).toBeEnabled()
    // 重新选择持久化会话，验证内容不是依赖内存中的增量缓存。
    await page.getByRole('button', { name: '思考等待', exact: true }).click()
    await answer.getByRole('button', { name: '调用过程', exact: true }).click()
    await answer.getByRole('button', { name: '思考过程', exact: true }).click()
    await expect(answer.getByLabel('思考内容')).toContainText('这是独立推理，等待后续结果。')
    await expect(answer.getByLabel('思考内容')).toContainText('执行未完成')
  })
})

test.describe('思考滚动与减少动态效果', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')
  test('思考超过概述和即时缓存旧上限后，生成与重开都能读到完整内容', async ({
    desktop,
    modelEndpoint,
  }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await input.fill('思考长内容')
    await input.press('Enter')
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    const viewport = answer.getByLabel('思考文本', { exact: true })
    await expect(viewport).toContainText('检查步骤 40')
    const segment = '0123456789'.repeat(4000)
    const ending = '完整思考末尾🙂'
    const extension =
      Array.from({ length: 14 }, (_, index) => `\n\n第 ${index + 1} 段 ${segment}`).join('') +
      ending
    for (let offset = 0; offset < extension.length - ending.length; offset += 40_000)
      modelEndpoint!.appendReasoning(
        extension.slice(offset, Math.min(offset + 40_000, extension.length - ending.length)),
      )
    modelEndpoint!.appendReasoning(ending)
    const expectComplete = async () => {
      await expect
        .poll(() =>
          viewport.evaluate(
            (element, { extension }) => {
              const text = element.textContent ?? ''
              return text.startsWith('这是独立推理，') && text.endsWith(extension)
            },
            { extension },
          ),
        )
        .toBe(true)
      await expect(answer.getByText('思考内容较长', { exact: false })).toHaveCount(0)
    }
    await expectComplete()
    await expect(viewport).toHaveAttribute('data-at-end', 'true')
    await viewport.hover()
    await page.mouse.wheel(0, -10_000_000)
    await expect(viewport).toHaveAttribute('data-at-start', 'true')
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(answer.getByRole('button', { name: '调用过程', exact: true })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    await page.reload()
    await expect(input).toBeEnabled({ timeout: 50_000 })
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '思考长内容', exact: true })
      .click()
    await answer.getByRole('button', { name: '调用过程', exact: true }).click()
    await answer.getByRole('button', { name: '思考过程', exact: true }).click()
    await expectComplete()
    await expect(answer.getByLabel('思考内容')).toContainText('执行未完成')
  })

  test('长思考限制高度并渐隐，结束默认收起，减少动态效果时无动画', async ({
    desktop,
    modelEndpoint,
  }) => {
    const page = await desktop.firstWindow()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('思考长内容')
    await input.press('Enter')
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    const viewport = answer.getByLabel('思考文本', { exact: true })
    await expect(viewport).toHaveCSS('max-height', '140px')
    await expect(viewport).toHaveAttribute('data-overflow', 'true')
    await expect(viewport).toHaveAttribute('data-at-end', 'true')
    expect(
      await viewport.evaluate((element) => element.getBoundingClientRect().height),
    ).toBeLessThanOrEqual(140)
    expect(await viewport.evaluate((element) => getComputedStyle(element).maskImage)).toContain(
      'linear-gradient',
    )
    await viewport.hover()
    await page.mouse.wheel(0, -10000)
    await expect(viewport).toHaveAttribute('data-at-start', 'true')
    await expect(viewport).toHaveAttribute('data-at-end', 'false')
    const tail = viewport.locator('.markdown-part:last-child > p')
    modelEndpoint!.appendReasoning('\n\n阅读期间')
    await expect(tail).toHaveText('阅读期间')
    await tail.evaluate((paragraph) => Reflect.set(window, 'reasoningParagraph', paragraph))
    modelEndpoint!.appendReasoning('收到的新思考。')
    await expect(tail).toHaveText('阅读期间收到的新思考。')
    expect(
      await tail.evaluate((paragraph) => paragraph === Reflect.get(window, 'reasoningParagraph')),
    ).toBe(true)
    await expect(viewport).toHaveAttribute('data-at-start', 'true')
    await page.screenshot({
      path: '.artifacts/screenshots/reasoning-long-preview.png',
      animations: 'disabled',
    })
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    const toggle = answer.getByRole('button', { name: '调用过程', exact: true })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await toggle.click()
    const thinking = answer.getByRole('button', { name: '思考过程', exact: true })
    await expect(thinking).toHaveAttribute('aria-expanded', 'false')
    await thinking.click()
    await expect(viewport).toBeVisible()
    await expect(thinking.locator('svg')).toHaveCSS('transition-duration', '0s')
    await expect(thinking).toContainText('已思考')
    await thinking.press('Space')
    await expect(viewport).toHaveCount(0)
  })
})

test.describe('过程自动读取与固定分隔线', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('长过程自动双向读取，无分页提示，展开和收起都保留标题下的分隔线', async ({ desktop }) => {
    const page = await desktop.firstWindow()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('长过程折叠')
    await input.press('Enter')
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    await expect(answer).toContainText('长过程检查已完成。')
    const timeline = answer.getByRole('region', { name: '调用过程', exact: true })
    const toggle = timeline.getByRole('button', { name: '调用过程', exact: true })
    const divider = timeline.locator(':scope > .activity-disclosure > .activity-separator')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(timeline.getByRole('region', { name: '过程概述', exact: true })).toHaveCount(0)
    await toggle.scrollIntoViewIfNeeded()
    await expect(divider).toHaveCSS('border-top-width', '1px')
    const collapsedHeader = await toggle.boundingBox()
    const collapsed = await divider.boundingBox()
    expect(collapsed).not.toBeNull()
    await toggle.click()
    const overview = timeline.getByRole('region', { name: '过程概述', exact: true })
    await expect(overview).toBeVisible()
    await expect(timeline.locator('.activity-reveal-enter-active')).toHaveCount(0)
    const expanded = await divider.boundingBox()
    expect(expanded).not.toBeNull()
    expect(expanded!.width).toBe(collapsed!.width)
    const header = await toggle.boundingBox()
    const collapsedGap = collapsed!.y - (collapsedHeader!.y + collapsedHeader!.height)
    const expandedGap = expanded!.y - (header!.y + header!.height)
    expect(Math.abs(expandedGap - collapsedGap)).toBeLessThan(1)
    expect(expandedGap).toBeGreaterThanOrEqual(0)
    expect(expandedGap).toBeLessThanOrEqual(8)
    await page.screenshot({
      path: '.artifacts/screenshots/process-divider-expanded.png',
      animations: 'disabled',
    })
    await expect(
      timeline.getByRole('button', { name: /更多过程|更早的过程|后续步骤|较早步骤|从头查看/ }),
    ).toHaveCount(0)
    await expect(timeline).not.toContainText('部分记录')
    await expect(timeline).not.toContainText('过程分页')

    const conversation = await page.evaluate(async () => {
      const result = await window.callum.getChatOverview(0)
      if (!result.ok || !result.value.conversations[0]) throw new Error('会话不存在')
      return result.value.conversations[0].id
    })
    const expected = await page.evaluate(async (conversationId) => {
      const detail = await window.callum.getConversation(conversationId)
      if (!detail.ok || !detail.value.runs[0]) throw new Error('执行不存在')
      const runId = detail.value.runs[0].id
      const ids: string[] = []
      let after = 0
      for (;;) {
        const result = await window.callum.listRunSteps(conversationId, runId, after)
        if (!result.ok) throw new Error(result.error)
        ids.push(
          ...result.value.steps.filter((step) => step.type === 'tool_call').map((step) => step.id),
        )
        if (!result.value.hasMore) return ids
        after = result.value.nextSequence
      }
    }, conversation)
    expect(expected).toHaveLength(220)
    const group = timeline.locator('[data-operation-group]').first()
    const groupToggle = group.getByRole('button', { name: /^操作分组：/ })
    await expect(groupToggle).toContainText('操作记录')
    await groupToggle.click()
    await expect(groupToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(
      overview.getByRole('button', { name: '工具详情：已读取 fixture.txt', exact: true }).first(),
    ).toBeVisible()
    const seen = new Set<string>()
    const loaded = async () =>
      overview
        .locator('[data-step-id]')
        .evaluateAll((elements) =>
          elements
            .filter((element) => !element.querySelector('[data-step-id]'))
            .map((element) => element.getAttribute('data-step-id')!),
        )
    ;(await loaded()).forEach((id) => seen.add(id))
    const scroller = page.locator('[data-conversation-scroll]')
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await expect
      .poll(async () => {
        await scroller.evaluate((element) => {
          element.scrollTop = element.scrollHeight
        })
        const ids = await loaded()
        ids.forEach((id) => seen.add(id))
        expect(ids.length).toBeLessThanOrEqual(150)
        if (!ids.includes(expected.at(-1)!)) {
          await scroller.hover()
          await page.mouse.wheel(0, 10000)
        }
        return ids.includes(expected.at(-1)!)
      })
      .toBe(true)
    ;(await loaded()).forEach((id) => seen.add(id))
    expect((await loaded()).length).toBeLessThanOrEqual(150)
    // 到顶后即使没有更大的滚动空间，向上滚轮仍能触发前一批读取。
    await scroller.evaluate((element) => {
      element.scrollTop = 0
    })
    await overview
      .getByRole('button', { name: /^工具详情：/ })
      .first()
      .hover()
    await page.mouse.wheel(0, -10000)
    await expect
      .poll(async () => {
        await scroller.evaluate((element) => {
          element.scrollTop = 0
        })
        const ids = await loaded()
        ids.forEach((id) => seen.add(id))
        expect(ids.length).toBeLessThanOrEqual(150)
        return ids.includes(expected[0]!)
      })
      .toBe(true)
    ;(await loaded()).forEach((id) => seen.add(id))
    expect((await loaded()).length).toBeLessThanOrEqual(150)
    expect(expected.every((id) => seen.has(id))).toBe(true)
    await expect(overview.getByRole('alert')).toHaveCount(0)
    await toggle.click()
    await expect(overview).toHaveCount(0)
    await expect(divider).toBeVisible()
    await page.screenshot({
      path: '.artifacts/screenshots/process-divider-collapsed.png',
      animations: 'disabled',
    })
    expect(errors).toEqual([])
    expect(
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isVisible() || window.isFocused()),
      ),
    ).toBe(false)
  })
})

test.describe('运行中状态分隔线', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('已停止的上一轮和正在处理的下一轮都显示横线，完成后不重复', async ({
    desktop,
    modelEndpoint,
  }) => {
    const page = await desktop.firstWindow()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    const answers = page.getByRole('article', { name: 'Callum 的回答', exact: true })
    async function expectLiveLine(): Promise<void> {
      const status = answers.last().getByRole('group', { name: '执行状态', exact: true })
      await expect(status).toContainText('正在处理')
      await expect(status).toHaveCount(1)
      const timeline = answers.last().getByRole('region', { name: '调用过程', exact: true })
      const header = timeline.locator(':scope > .activity-disclosure > .activity-heading')
      const divider = timeline.locator(':scope > .activity-disclosure > .activity-separator')
      await expect(header.getByRole('group', { name: '执行状态', exact: true })).toHaveCount(1)
      await expect(divider).toHaveCSS('border-top-width', '1px')
      const position = await timeline.evaluate((element) => {
        const header = element
          .querySelector(':scope > .activity-disclosure > .activity-heading')!
          .getBoundingClientRect()
        const divider = element
          .querySelector(':scope > .activity-disclosure > .activity-separator')!
          .getBoundingClientRect()
        const rows = element.querySelector('.activity-rows')!.getBoundingClientRect()
        return {
          headerBottom: header.bottom,
          dividerY: divider.y,
          dividerBottom: divider.bottom,
          rowsY: rows.y,
          dividerWidth: divider.width,
          width: element.getBoundingClientRect().width,
        }
      })
      expect(position.headerBottom).toBeLessThanOrEqual(position.dividerY)
      expect(position.dividerBottom).toBeLessThanOrEqual(position.rowsY)
      expect(Math.abs(position.dividerWidth - position.width)).toBeLessThan(1)
    }
    await expect(input).toBeEnabled()
    await input.fill('思考等待')
    await input.press('Enter')
    await expect(answers.last().getByLabel('思考内容')).toBeVisible()
    await expectLiveLine()
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(
      answers.first().getByRole('group', { name: '执行状态', exact: true }),
    ).toContainText('生成已停止')
    const previousLine = answers.first().locator('.activity-separator')
    await expect(previousLine).toBeVisible()
    await input.fill('思考等待')
    await input.press('Enter')
    await expect(answers).toHaveCount(2)
    await expect(answers.last().getByLabel('思考内容')).toBeVisible()
    await expectLiveLine()
    await expect(previousLine).toBeVisible()
    // 上一轮展开后，当前运行中的横线和历史分隔线均继续存在。
    await answers.first().getByRole('button', { name: '调用过程', exact: true }).click()
    await expect(
      answers.first().getByRole('region', { name: '过程概述', exact: true }),
    ).toBeVisible()
    await expect(previousLine).toBeVisible()
    await expectLiveLine()
    await answers
      .last()
      .getByRole('group', { name: '执行状态', exact: true })
      .scrollIntoViewIfNeeded()
    await page.screenshot({
      path: '.artifacts/screenshots/process-running-divider.png',
      animations: 'disabled',
    })
    const liveOffset = await answers
      .last()
      .evaluate(
        (element) =>
          element.querySelector('.activity-heading')!.getBoundingClientRect().y -
          element.getBoundingClientRect().y,
      )
    modelEndpoint!.finishStream()
    await expect(
      answers.last().getByRole('group', { name: '执行状态', exact: true }),
    ).toContainText('已处理')
    const finishedOffset = await answers
      .last()
      .evaluate(
        (element) =>
          element.querySelector('.activity-heading')!.getBoundingClientRect().y -
          element.getBoundingClientRect().y,
      )
    expect(Math.abs(finishedOffset - liveOffset)).toBeLessThan(1)
    await expect(answers.last().locator('.activity-live-status')).toHaveCount(0)
    await expect(answers.last().locator('.activity-separator')).toHaveCount(1)
    await expect(answers.last().locator('.activity-separator')).toBeVisible()
    expect(
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isVisible() || window.isFocused()),
      ),
    ).toBe(false)
  })
})

test.describe('长任务自动压缩', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')

  test('跨过请求消息边界后自动压缩并继续，原始工具结果与分隔线保留', async ({
    desktop,
    modelEndpoint,
  }) => {
    test.setTimeout(90_000)
    const page = await desktop.firstWindow()
    await waitForCallumReady(page)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const fades = await observeActivityFades(page)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    modelEndpoint!.pauseCompaction()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('自动压缩长任务')
    await input.press('Enter')
    const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
    const compression = answer.locator('[data-compaction-status]')
    await expect.poll(() => modelEndpoint!.pendingCompaction, { timeout: 20_000 }).toBe(1)
    await expect(compression).toHaveCount(1)
    await expect(compression).toHaveText('正在压缩上下文 · 可能需要几分钟')
    await expect
      .poll(async () =>
        (await fades()).some(
          (event) => event.part === 'row' && event.text === '正在压缩上下文 · 可能需要几分钟',
        ),
      )
      .toBe(true)
    await expect(compression.getByRole('button')).toHaveCount(0)
    await expect(compression.locator('.animate-spin, .activity-chevron')).toHaveCount(0)
    expect(
      await compression.evaluate((element) => element.closest('[data-operation-group]') === null),
    ).toBe(true)
    const aligned = await answer.evaluate((element) => ({
      row: element.querySelector('[data-compaction-status]')!.getBoundingClientRect().x,
      content: element.querySelector('.activity-rows')!.getBoundingClientRect().x,
      status: element.querySelector('.activity-heading')!.getBoundingClientRect().y,
      body: element.querySelector('.activity-rows')!.getBoundingClientRect().y,
    }))
    expect(Math.abs(aligned.row - aligned.content)).toBeLessThan(1)
    expect(aligned.status).toBeLessThan(aligned.body)
    await compression.scrollIntoViewIfNeeded()
    await page.screenshot({
      path: '.artifacts/screenshots/compaction-running-light.png',
      animations: 'disabled',
    })
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByText('深色', { exact: true }).click()
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(860, 620),
    )
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '自动压缩长任务', exact: true })
      .click()
    await expect(compression).toHaveText('正在压缩上下文 · 可能需要几分钟')
    modelEndpoint!.finishCompaction()
    await expect.poll(() => modelEndpoint!.pendingCompactionAnswer).toBe(1)
    await expect(compression).toHaveText('上下文已自动压缩')
    await expect(compression.locator('.activity-shimmer')).toHaveCount(0)
    await expect
      .poll(async () =>
        (await fades()).some(
          (event) => event.part === 'label' && event.text === '上下文已自动压缩',
        ),
      )
      .toBe(true)
    await compression.scrollIntoViewIfNeeded()
    await page.screenshot({
      path: '.artifacts/screenshots/compaction-completed-dark.png',
      animations: 'disabled',
    })
    expect(
      await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true)
    modelEndpoint!.finishCompactionTask()
    await expect(answer).toContainText('长任务自动压缩完成。', { timeout: 20_000 })
    await expect(answer.locator('.activity-separator')).toHaveCount(1)
    const toggle = answer.getByRole('button', { name: '调用过程', exact: true })
    await toggle.click()
    const scroller = page.locator('[data-conversation-scroll]')
    // 压缩记录可能处于历史分页之后，滚动时再读取，原始窗口仍保持有界。
    await expect
      .poll(async () => {
        await scroller.evaluate((element) => {
          element.scrollTop = element.scrollHeight
        })
        if (!(await compression.count())) {
          await scroller.hover()
          await page.mouse.wheel(0, 10000)
        }
        return compression.count()
      })
      .toBe(1)
    await expect(compression).toHaveText('上下文已自动压缩')
    await page.reload()
    await page
      .getByRole('region', { name: '最近', exact: true })
      .getByRole('button', { name: '自动压缩长任务', exact: true })
      .click()
    await toggle.click()
    await expect
      .poll(async () => {
        await scroller.evaluate((element) => {
          element.scrollTop = element.scrollHeight
        })
        if (!(await compression.count())) {
          await scroller.hover()
          await page.mouse.wheel(0, 10000)
        }
        return compression.count()
      })
      .toBe(1)
    await expect(compression).toHaveText('上下文已自动压缩')
    const requests = modelEndpoint!.requests
    expect(requests.some((request) => request.summaryRequest)).toBe(true)
    expect(requests.some((request) => request.stream && request.contextSummary)).toBe(true)
    expect(requests.every((request) => request.messageCount <= 256)).toBe(true)
    const audit = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.conversations[0]) throw new Error('会话不存在')
      const conversationId = overview.value.conversations[0].id
      const detail = await window.callum.getConversation(conversationId)
      if (!detail.ok || !detail.value.runs[0]) throw new Error('执行不存在')
      const runId = detail.value.runs[0].id
      let after = 0,
        tools = 0,
        checkpoints = 0
      for (;;) {
        const result = await window.callum.listRunSteps(conversationId, runId, after)
        if (!result.ok) throw new Error(result.error)
        tools += result.value.steps.filter(
          (step) => step.type === 'tool_call' && step.status === 'completed',
        ).length
        checkpoints += result.value.steps.filter(
          (step) => step.type === 'context_compression' && step.status === 'completed',
        ).length
        if (!result.value.hasMore) return { tools, checkpoints }
        after = result.value.nextSequence
      }
    })
    expect(audit.tools).toBe(280)
    expect(audit.checkpoints).toBeGreaterThan(0)
    expect(errors).toEqual([])
    expect(
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isVisible() || window.isFocused()),
      ),
    ).toBe(false)
  })
})

test.describe('上下文压缩异常状态', () => {
  test.use({ withModel: true })
  test.skip(!supportedBackend, '需要随附的 macOS arm64 或 Windows x64 服务')
  for (const outcome of ['failure', 'cancel', 'disconnect'] as const) {
    test(`压缩${outcome}保留实际状态，不显示成功或普通操作分组`, async ({
      desktop,
      modelEndpoint,
    }) => {
      const page = await desktop.firstWindow()
      modelEndpoint!.pauseCompaction()
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      await expect(input).toBeEnabled()
      await input.fill('自动压缩长任务')
      await input.press('Enter')
      const answer = page.getByRole('article', { name: 'Callum 的回答', exact: true }).last()
      const compression = answer.locator('[data-compaction-status]')
      await expect.poll(() => modelEndpoint!.pendingCompaction, { timeout: 20_000 }).toBe(1)
      await expect(compression).toHaveText('正在压缩上下文 · 可能需要几分钟')
      if (outcome === 'disconnect') {
        await interruptTestBackend(desktop)
        await expect(compression).toContainText('连接已断开 · 上下文压缩状态待确认')
      } else {
        if (outcome === 'failure') modelEndpoint!.finishCompaction(false)
        else await page.getByRole('button', { name: '停止生成', exact: true }).click()
        await expect(answer.getByRole('group', { name: '执行状态', exact: true })).toContainText(
          outcome === 'failure' ? '回答失败' : '生成已停止',
        )
        const timeline = answer.getByRole('button', { name: '调用过程', exact: true })
        if (outcome === 'failure') await expect(timeline).toHaveAttribute('aria-expanded', 'true')
        else await timeline.click()
        await expect
          .poll(async () => {
            await page.locator('[data-conversation-scroll]').evaluate((element) => {
              element.scrollTop = element.scrollHeight
            })
            if (!(await compression.count())) {
              await page.locator('[data-conversation-scroll]').hover()
              await page.mouse.wheel(0, 10000)
            }
            return compression.count()
          })
          .toBe(1)
        await expect(compression).toContainText(
          outcome === 'failure' ? '上下文压缩失败' : '上下文压缩已取消',
        )
      }
      await expect(compression).not.toContainText('上下文已自动压缩')
      await expect(compression.locator('.activity-shimmer, .animate-spin')).toHaveCount(0)
      await expect(compression.getByRole('button')).toHaveCount(0)
      expect(
        await desktop.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().some((window) => window.isVisible() || window.isFocused()),
        ),
      ).toBe(false)
    })
  }
})

test('项目分页在删除通知后重读首屏并补齐前移项', async ({ desktop }) => {
  test.setTimeout(90_000)
  const page = await desktop.firstWindow()
  await expect(page.getByRole('heading', { name: '开始一段新对话' })).toBeVisible({
    timeout: 60_000,
  })
  const fixtures = await page.evaluate(async () => {
    for (let index = 0; index < 51; index++) {
      const result = await window.callum.createWorkspace(
        { name: `分页项目 ${index}`, rootPath: '' },
        '',
      )
      if (!result.ok) throw new Error(result.error)
    }
    const first = await window.callum.listWorkspaces(0)
    const second = await window.callum.listWorkspaces(50)
    if (!first.ok || !second.ok || !first.value.workspaces[0] || !second.value.workspaces[0])
      throw new Error('分页测试数据不足')
    return { removed: first.value.workspaces[0], moved: second.value.workspaces[0] }
  })
  await page.reload()
  const removed = page.getByRole('button', { name: fixtures.removed.name, exact: true })
  const moved = page.getByRole('button', { name: fixtures.moved.name, exact: true })
  const more = page.getByRole('button', { name: '加载更多项目', exact: true })
  await expect(removed).toBeVisible()
  await expect(more).toBeVisible()
  await expect(moved).toHaveCount(0)
  const deleted = await page.evaluate(
    (id) => window.callum.deleteWorkspace(id),
    fixtures.removed.id,
  )
  expect(deleted.ok).toBe(true)
  await expect(removed).toHaveCount(0)
  await more.click()
  await expect(moved).toBeVisible()
})

test('项目加载更多遇到删除通知时一次点击即可补读并继续翻页', async ({ desktop }) => {
  test.setTimeout(90_000)
  const page = await desktop.firstWindow()
  await expect(page.getByRole('heading', { name: '开始一段新对话' })).toBeVisible({
    timeout: 60_000,
  })
  const fixtures = await page.evaluate(async () => {
    for (let index = 0; index < 53; index++) {
      const created = await window.callum.createWorkspace(
        { name: `并发分页项目 ${index}`, rootPath: '' },
        '',
      )
      if (!created.ok) throw new Error(created.error)
    }
    const first = await window.callum.listWorkspaces(0)
    const second = await window.callum.listWorkspaces(50)
    if (
      !first.ok ||
      !second.ok ||
      first.value.workspaces.length !== 50 ||
      second.value.workspaces.length !== 3
    )
      throw new Error('分页测试数据不足')
    return { first: first.value, second: second.value }
  })
  const item = (name: string) => page.getByRole('button', { name, exact: true })
  const removed = fixtures.first.workspaces[0]!
  const [moved, ...tail] = fixtures.second.workspaces
  const more = page.getByRole('button', { name: '加载更多项目', exact: true })
  await page.reload()
  await expect(item(removed.name)).toBeVisible()
  await expect(more).toBeEnabled()
  await expect(item(moved!.name)).toHaveCount(0)

  await desktop.evaluate(
    ({ ipcMain }, { channel, first, second }) => {
      const offsets: number[] = []
      Reflect.set(globalThis, 'concurrentWorkspaceOffsets', offsets)
      const remaining = [...first.workspaces.slice(1), ...second.workspaces]
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (_event, offset: number) => {
        offsets.push(offset)
        if (offsets.length === 1)
          return new Promise((resolve) =>
            Reflect.set(globalThis, 'releaseConcurrentWorkspacePage', () =>
              resolve({ ok: true, value: second }),
            ),
          )
        return {
          ok: true,
          value: {
            workspaces: remaining.slice(offset, offset + 50),
            hasMore: remaining.length > offset + 50,
            revision: second.revision + 1,
          },
        }
      })
    },
    { channel: IPC_CHANNELS.listWorkspaces, ...fixtures },
  )
  const offsets = () =>
    desktop.evaluate(() => Reflect.get(globalThis, 'concurrentWorkspaceOffsets'))
  await more.click()
  await expect.poll(offsets).toEqual([50])
  const deleted = await page.evaluate((id) => window.callum.deleteWorkspace(id), removed.id)
  expect(deleted.ok).toBe(true)
  await expect(item(removed.name)).toHaveCount(0)
  await desktop.evaluate(() => Reflect.get(globalThis, 'releaseConcurrentWorkspacePage')())

  for (const workspace of [moved!, ...tail]) await expect(item(workspace.name)).toHaveCount(1)
  await expect(more).toHaveCount(0)
  expect(await offsets()).toEqual([50, 0, 50])
})

test('清除 OAuth 凭据后移除旧授权成功提示', async ({ desktop }) => {
  test.setTimeout(75_000)
  await desktop.evaluate(({ ipcMain }, channel) => {
    let authorized = true
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_event, { action }: { action: string }) => {
      if (action === 'list')
        return {
          ok: true,
          value: {
            revision: 1,
            scope_update: true,
            servers: [
              {
                id: '01951234-0000-7000-8000-123456789abc',
                name: '受控 OAuth',
                transport: 'streamable_http',
                url: 'https://example.invalid/mcp',
                auth: 'oauth',
                enabled: false,
                connected: false,
                authorized,
                allowed_tools: [],
                secret_env_keys: [],
                tools: [],
              },
            ],
          },
        }
      if (action === 'status')
        return { ok: true, value: { status: authorized ? 'authorized' : 'idle' } }
      if (action === 'disconnect') {
        authorized = false
        return { ok: true, value: true }
      }
      throw new Error('意外的 MCP 请求')
    })
  }, IPC_CHANNELS.mcp)
  const page = await desktop.firstWindow()
  const settings = page.getByRole('button', { name: '设置', exact: true })
  await expect(settings).toBeEnabled({ timeout: 60_000 })
  await settings.click()
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  await page.getByRole('button', { name: /受控 OAuth/ }).click()
  await expect(page.getByText('授权成功。')).toBeVisible()
  await page.getByRole('button', { name: '清除凭据', exact: true }).click()
  await page.getByRole('button', { name: '确认', exact: true }).click()
  await expect(page.getByText('待授权', { exact: true })).toBeVisible()
  await expect(page.getByText('授权成功。')).toHaveCount(0)
})

test.describe('随附 Go 服务的 MCP 回归', () => {
  test.use({ withModel: true })

  testOnMacOS('MCP 设置启动随附 Go 服务并完成工具审批', async ({ desktop, profile }) => {
    test.setTimeout(120_000)
    const fixture = join(profile, 'mcp-fixture.mjs')
    await writeFile(
      fixture,
      `import { createInterface } from 'node:readline'
const input = createInterface({ input: process.stdin })
for await (const line of input) {
  const request = JSON.parse(line)
  if (!Object.hasOwn(request, 'id')) continue
  let result
  if (request.method === 'initialize') {
    result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
  } else if (request.method === 'tools/list') {
    result = { tools: [{ name: 'echo', description: '受控回显', inputSchema: { type: 'object' } }] }
  } else if (request.method === 'tools/call' && request.params.name === 'echo') {
    result = { content: [{ type: 'text', text: 'mcp-bundled-result' }] }
  }
  const response = result ? { result } : { error: { code: -32601, message: 'Method not found' } }
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...response }))
}`,
      { mode: 0o600 },
    )
    const page = await desktop.firstWindow()
    const settings = page.getByRole('button', { name: '设置', exact: true })
    await expect(settings).toBeEnabled({ timeout: 60_000 })
    await settings.click()
    await page.getByRole('button', { name: 'MCP', exact: true }).click()
    await expect(page.getByText('暂无 MCP 服务。', { exact: false })).toBeVisible()
    const parentId = await desktop.evaluate(() => process.pid)
    expect(await findTestBackend(parentId, await realpath(profile))).toBeGreaterThan(0)
    const add = page.getByRole('button', { name: '添加服务' })
    const editor = page.getByRole('textbox', { name: 'MCP JSON', exact: true })
    const save = page.getByRole('button', { name: '保存', exact: true })
    const draft = JSON.stringify({
      mcpServers: {
        本机回显: { command: process.execPath, args: [fixture] },
        远程配置: {
          type: 'http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer isolated-mcp-token' },
        },
      },
    })
    await add.click()
    await editor.fill('{')
    await save.click()
    await expect(page.getByRole('alert')).toContainText('MCP JSON 格式无效')
    await editor.fill(draft)
    await save.click()
    await expect(page.getByRole('alert')).toContainText('请选择要保存的服务')
    await page.getByLabel('要保存的服务').selectOption('远程配置')
    await save.click()
    const remote = page.getByRole('article').filter({ hasText: '远程配置' })
    await expect(remote).toContainText('已配置访问凭据')
    await remote.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(editor).toHaveValue(/https:\/\/example\.com\/mcp/)
    await expect(editor).not.toHaveValue(/isolated-mcp-token/)
    await expect(page.getByText('已保存访问令牌。', { exact: false })).toBeVisible()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await add.click()
    await editor.fill(draft)
    await page.getByLabel('要保存的服务').selectOption('本机回显')
    await save.click()
    const local = page.getByRole('article').filter({ hasText: '本机回显' })
    await page.getByRole('button', { name: '测试连接' }).click()
    await expect(page.getByRole('alertdialog')).toContainText(process.execPath)
    await page.getByRole('button', { name: '确认', exact: true }).click()
    await expect(page.getByRole('checkbox', { name: /echo/ })).toBeVisible()
    await page.getByRole('checkbox', { name: /echo/ }).check()
    await page.getByRole('button', { name: '保存工具选择' }).click()
    await expect(page.getByText('工具选择已保存。')).toBeVisible()
    await local.getByRole('button', { name: '启用', exact: true }).click()
    await page.getByRole('button', { name: '确认', exact: true }).click()
    await expect(page.getByRole('button', { name: '停用', exact: true })).toBeVisible()
    await add.click()
    await editor.fill(
      JSON.stringify({
        mcpServers: {
          OAuth只读: { type: 'http', url: 'https://example.com/mcp', auth: 'oauth', scope: 'read' },
        },
      }),
    )
    await save.click()
    const oauth = page.getByRole('article').filter({ hasText: 'OAuth只读' })
    await expect(oauth).toContainText('待授权')
    await oauth.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(editor).toHaveValue(/"scope": "read"/)
    await page.getByRole('button', { name: '取消', exact: true }).click()
    const oauthDetails = oauth.getByRole('button', { name: /OAuth只读/ })
    await oauthDetails.click()
    await expect(oauthDetails).toHaveAttribute('aria-expanded', 'false')
    await oauthDetails.click()
    await expect(oauth.getByRole('status')).toHaveCount(1)
    await oauth.getByRole('button', { name: '编辑', exact: true }).click()
    await editor.fill(
      (await editor.inputValue()).replace('"scope": "read"', '"scope": "read profile"'),
    )
    await save.click()
    await expect(editor).toBeHidden()
    await expect(oauth.getByRole('button', { name: 'OAuth 授权' })).toBeVisible()
    await expect(oauth.getByRole('status')).toHaveCount(0)
    const stored = await page.evaluate(() => window.callum.mcp({ action: 'list' }))
    expect(stored).toMatchObject({
      ok: true,
      value: {
        servers: [
          { name: '远程配置', enabled: false, auth: 'token', authorized: true },
          { name: '本机回显', enabled: true, allowed_tools: ['echo'] },
          {
            name: 'OAuth只读',
            enabled: false,
            auth: 'oauth',
            scope: 'profile read',
            authorized: false,
          },
        ],
      },
    })
    await oauth.getByRole('button', { name: '编辑', exact: true }).click()
    const draftWithoutScope = (await editor.inputValue()).replace(/,\s*"scope": "profile read"/, '')
    await editor.fill(draftWithoutScope)
    // 模拟旧客户端保存启用状态时省略 scope，引发打开中的编辑版本冲突。
    const oldSave = await page.evaluate(async () => {
      const snapshot = await window.callum.mcp({ action: 'list' })
      if (!snapshot.ok || typeof snapshot.value !== 'object' || !('servers' in snapshot.value))
        throw new Error('无法读取 MCP 快照')
      const entry = snapshot.value.servers.find((item) => item.name === 'OAuth只读')
      if (!entry) throw new Error('找不到 OAuth 服务')
      const { scope, ...server } = entry
      if (scope !== 'profile read') throw new Error('旧客户端测试缺少显式 scope')
      return window.callum.mcp({
        action: 'save',
        revision: snapshot.value.revision,
        confirmed: false,
        secrets: {},
        server: { ...server, enabled: true },
      })
    })
    expect(oldSave.ok).toBe(true)
    const afterOldSave = await page.evaluate(() => window.callum.mcp({ action: 'list' }))
    expect(afterOldSave).toMatchObject({
      ok: true,
      value: {
        servers: expect.arrayContaining([
          expect.objectContaining({ name: 'OAuth只读', scope: 'profile read' }),
        ]),
      },
    })
    await save.click()
    await expect(page.getByRole('alert')).toContainText('请刷新后重试')
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(save).toBeDisabled()
    await expect(editor).toHaveValue(draftWithoutScope)
    await page.getByRole('button', { name: '使用当前版本继续编辑' }).click()
    await expect(editor).toHaveValue(draftWithoutScope)
    await save.click()
    await expect(editor).toBeHidden()
    const cleared = await page.evaluate(() => window.callum.mcp({ action: 'list' }))
    if (!cleared.ok || typeof cleared.value !== 'object' || !('servers' in cleared.value))
      throw new Error('无法读取 MCP 保存结果')
    const clearedServer = cleared.value.servers.find((item) => item.name === 'OAuth只读')
    expect(clearedServer).toBeDefined()
    expect(clearedServer?.scope).toBeUndefined()
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('MCP 回归：执行回显')
    await input.press('Enter')
    const approval = page.getByRole('region', { name: '工具审批', exact: true })
    await expect(approval.getByRole('heading', { name: '允许调用 echo？' })).toBeVisible()
    await expect(approval).toContainText('本机回显')
    await expect(approval).toContainText('bundled-fixture')
    await approval.getByRole('button', { name: '仅本次允许', exact: true }).click()
    await expect(page.getByText('随附 MCP 工具已完成。', { exact: true })).toBeVisible()
  })
})

test('真实随附服务通过分页向设置和对话提供 501 个模型，重载后仍能使用', async ({ desktop }) => {
  test.setTimeout(60_000)
  const page = await desktop.firstWindow()
  await waitForCallumReady(page)
  await page.evaluate(async () => {
    const provider = await window.callum.saveModelProvider({
      id: null,
      name: '分页供应商',
      protocol: 'chatcompletions',
      baseUrl: 'https://example.invalid/v1',
      keyMode: 'keep',
    })
    if (!provider.ok) throw new Error(provider.error)
    for (let index = 0; index < 501; index++) {
      const result = await window.callum.saveModel({
        id: null,
        providerId: provider.value,
        name: `分页模型 ${index}`,
        remoteModelId: `controlled-${index}`,
        enabled: true,
      })
      if (!result.ok) throw new Error(result.error)
    }
    const catalog = await window.callum.getModelCatalog()
    if (!catalog.ok) throw new Error(catalog.error)
    if (catalog.value.models.length !== 501) throw new Error('模型目录分页不完整')
    const overview = await window.callum.getChatOverview(0)
    if (!overview.ok) throw new Error(overview.error)
    if (overview.value.models.length !== 501) throw new Error('可选模型分页不完整')
  })
  await page.reload()
  await waitForCallumReady(page)
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled()
  const catalog = await page.evaluate(() => window.callum.getModelCatalog())
  expect(catalog.ok && catalog.value.models.length).toBe(501)
})

test.describe('窗口通知故障隔离', () => {
  test.use({ withModel: true })
  test('发送回调失败不关闭共享服务，重新加载后恢复流式事件', async ({ desktop, modelEndpoint }) => {
    if (!modelEndpoint) throw new Error('缺少受控模型端点')
    const page = await desktop.firstWindow()
    await desktop.evaluate(({ BrowserWindow }, channel) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents
      const send = contents.send.bind(contents)
      let failed = false
      contents.send = (name, ...args) => {
        if (name === channel && !failed) {
          failed = true
          Reflect.set(globalThis, 'injectedReceiverFailure', true)
          throw new Error('controlled-private-receiver-failure')
        }
        send(name, ...args)
      }
    }, IPC_CHANNELS.chatEvent)
    const first = await page.evaluate(async () => {
      const overview = await window.callum.getChatOverview(0)
      if (!overview.ok || !overview.value.models[0]) throw new Error('缺少模型')
      return window.callum.sendMessage({
        conversationId: null,
        modelId: overview.value.models[0].id,
        text: '通知故障前的普通提问',
      })
    })
    if (!first.ok) throw new Error(first.error)
    await expect
      .poll(() => desktop.evaluate(() => Reflect.get(globalThis, 'injectedReceiverFailure')))
      .toBe(true)
    await expect
      .poll(async () => {
        const detail = await page.evaluate(
          (id) => window.callum.getConversation(id),
          first.value.conversationId,
        )
        return (
          detail.ok &&
          detail.value.runs.some(
            (run) => run.id === first.value.runId && run.status === 'completed',
          )
        )
      })
      .toBe(true)
    expect(await page.evaluate(() => window.callum.getServiceState())).toEqual({ status: 'ready' })
    await page.reload()
    const input = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(input).toBeEnabled()
    await input.fill('思考等待')
    await input.press('Enter')
    const stop = page.getByRole('button', { name: '停止生成', exact: true })
    await expect(stop).toBeEnabled()
    await expect
      .poll(() =>
        modelEndpoint.requests.some((request) => request.stream && request.text === '思考等待'),
      )
      .toBe(true)
    modelEndpoint.finishStream()
    await expect(stop).toHaveCount(0)
    await expect(input).toBeEnabled()
  })
})
