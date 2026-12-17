import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DelegationSettings, DelegationSettingsBody } from '@/features/settings/DelegationSettings'
import { I18nProvider } from '@/i18n/I18nProvider'
import * as ui from '@/ui'
import { delegationMessages } from '../../../../shared/i18n/delegationMessages'
import {
  DEFAULT_DELEGATION_SETTINGS,
  type DelegationBridge,
  type DelegationOption,
  type DelegationSettings as Settings,
  type DelegationStatus,
  type DelegationTask,
} from '../../../../shared/types/delegation'
import { canStop, choicesFor, isParentEngine, parentTasks, sourceKey, validLimits } from './delegation'
import { DelegationTasks, TaskRow } from './DelegationTasks'
import { TemplateCapabilities } from './TemplateCapabilities'
import * as delegationHooks from './useDelegation'

const { createDelegationFeed } = delegationHooks

const options: DelegationOption[] = [
  { engine: 'codex', source: { kind: 'self' }, label: 'Official', model: 'shared' },
  { engine: 'codex', source: { kind: 'custom', providerId: 'work' }, label: 'Custom', model: 'shared' },
  { engine: 'codex', source: { kind: 'custom', providerId: 'work' }, label: 'Custom', model: 'private' },
  { engine: 'codex', source: { kind: 'platform', groupId: 'work', account: 'one' }, label: 'Team', model: 'shared' },
  { engine: 'codex', source: { kind: 'platform', groupId: 'work', account: 'two' }, label: 'Team', model: 'shared' },
  { engine: 'omp', source: { kind: 'self' }, label: 'Official', model: 'other' },
]

const task = (status: DelegationStatus, parentId = 'parent'): DelegationTask => ({
  id: status,
  parentId,
  sessionId: 'child',
  templateId: 'review',
  engine: 'omp',
  name: 'Review',
  model: 'Test',
  prompt: 'Check the changes',
  result: '<img src="test">',
  error: null,
  createdAt: 1,
  updatedAt: 2,
  status,
})

afterEach(() => vi.unstubAllGlobals())

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>(complete => {
    resolve = complete
  })
  return { promise, resolve }
}

function delayedBridge() {
  const listeners = new Set<() => void>()
  const bridge = {
    get: vi.fn<DelegationBridge['get']>(),
    set: vi.fn<DelegationBridge['set']>(),
    catalog: vi.fn<DelegationBridge['catalog']>().mockResolvedValue(options),
    list: vi.fn<DelegationBridge['list']>(),
    stop: vi.fn<DelegationBridge['stop']>(),
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } satisfies DelegationBridge
  return { bridge, notify: () => Promise.all([...listeners].map(listener => listener())) }
}

describe('延迟 IPC 与并发刷新', () => {
  it('停止甲时乙同时完成，停止回执后重读整表，迟到的旧列表不能复活任一任务', async () => {
    const { bridge, notify } = delayedBridge()
    const first = { ...task('running'), id: 'first' }
    const second = { ...task('running'), id: 'second' }
    const stopped = { ...first, status: 'stopped' as const }
    const completed = { ...second, status: 'completed' as const, result: 'done' }
    const stopReply = deferred<DelegationTask>()
    const oldList = deferred<DelegationTask[]>()
    const completionList = deferred<DelegationTask[]>()
    bridge.stop.mockReturnValue(stopReply.promise)
    bridge.list
      .mockResolvedValueOnce([first, second])
      .mockReturnValueOnce(oldList.promise)
      .mockReturnValueOnce(completionList.promise)
      .mockResolvedValue([stopped, completed])
    const publish = vi.fn()
    const feed = createDelegationFeed(bridge, host => host.list('parent'), publish)
    const close = feed.connect()
    await Promise.resolve()
    const pendingStop = feed.write(() => bridge.stop('parent', first.id))
    const firstChange = notify()
    const secondChange = notify()
    expect(bridge.list).toHaveBeenCalledTimes(3)
    stopReply.resolve(stopped)
    await pendingStop
    expect(bridge.list).toHaveBeenCalledTimes(4)
    expect(publish).toHaveBeenLastCalledWith({ value: [stopped, completed], failed: false, loading: false })
    publish.mockClear()
    completionList.resolve([stopped, completed])
    await secondChange
    oldList.resolve([first, second])
    await firstChange
    expect(publish).not.toHaveBeenCalled()
    close()
  })

  it('切父会话后，旧订阅和延迟停止回执都不再读写新列表', async () => {
    const { bridge, notify } = delayedBridge()
    const oldList = deferred<DelegationTask[]>()
    const stopReply = deferred<DelegationTask>()
    const other = task('waiting', 'other')
    bridge.list
      .mockResolvedValueOnce([task('running')])
      .mockReturnValueOnce(oldList.promise)
      .mockResolvedValue([other])
    bridge.stop.mockReturnValue(stopReply.promise)
    const publish = vi.fn()
    const previous = createDelegationFeed(bridge, host => host.list('parent'), publish)
    const leave = previous.connect()
    await Promise.resolve()
    const stopping = previous.write(() => bridge.stop('parent', 'running'))
    const event = notify()
    leave()
    const close = createDelegationFeed(bridge, host => host.list('other'), publish).connect()
    await Promise.resolve()
    publish.mockClear()
    oldList.resolve([task('running')])
    stopReply.resolve(task('stopped'))
    await Promise.all([stopping, event])
    expect(publish).not.toHaveBeenCalled()
    await notify()
    expect(bridge.list.mock.calls).toEqual([['parent'], ['parent'], ['other'], ['other']])
    expect(publish).toHaveBeenLastCalledWith({ value: [other], loading: false, failed: false })
    close()
  })

  it('保存回执晚于其他窗口的更新时以最新设置为准，不刷新目录', async () => {
    const { bridge, notify } = delayedBridge()
    const saved = { ...DEFAULT_DELEGATION_SETTINGS, maxConcurrent: 4 }
    const latest = { ...saved, timeoutMinutes: 45 }
    const saveReply = deferred<Settings>()
    const oldRead = deferred<Settings>()
    bridge.set.mockReturnValue(saveReply.promise)
    bridge.get
      .mockResolvedValueOnce(DEFAULT_DELEGATION_SETTINGS)
      .mockReturnValueOnce(oldRead.promise)
      .mockResolvedValue(latest)
    const publish = vi.fn()
    const feed = createDelegationFeed(bridge, host => host.get(), publish)
    const close = feed.connect()
    const closeCatalog = createDelegationFeed(bridge, host => host.catalog(), vi.fn(), false).connect()
    const saving = feed.write(() => bridge.set(saved))
    const event = notify()
    await notify()
    saveReply.resolve(saved)
    await saving
    oldRead.resolve(saved)
    await event
    expect(bridge.get).toHaveBeenCalledTimes(4)
    expect(publish).toHaveBeenLastCalledWith({ value: latest, failed: false, loading: false })
    expect(bridge.catalog).toHaveBeenCalledOnce()
    closeCatalog()
    close()
  })
})

describe('Codex 调度接管范围', () => {
  afterEach(() => vi.restoreAllMocks())

  const legacy: Settings = { templates: [], maxConcurrent: 5, timeoutMinutes: 47 }
  const template = { ...options[0], id: 'review', name: 'Review', description: 'Review changes', enabled: true }

  function renderSettings(settings: Settings, failed = false) {
    const { bridge } = delayedBridge()
    bridge.get.mockResolvedValue(settings)
    bridge.set.mockImplementation(async next => next)
    const publish = vi.fn()
    const feed = createDelegationFeed(bridge, host => host.get(), publish)
    const state = { loading: false, failed: false, refresh: feed.refresh, write: feed.write }
    vi.spyOn(delegationHooks, 'useDelegationData')
      .mockReturnValueOnce({ ...state, value: settings, failed })
      .mockReturnValueOnce({ ...state, value: options })
    const select = vi.spyOn(ui, 'Select')
    const html = renderToStaticMarkup(
      <I18nProvider>
        <DelegationSettingsBody bridge={bridge} />
      </I18nProvider>,
    )
    return { html, bridge, dispatch: select.mock.lastCall![0], feed, publish }
  }

  it('首次读取失败只提示核对文件和重试，不显示默认设置或写入', () => {
    const { bridge } = delayedBridge()
    vi.spyOn(delegationHooks, 'useDelegationData').mockReturnValue({
      failed: true,
      loading: false,
      refresh: vi.fn(),
      write: vi.fn(),
    })
    const html = renderToStaticMarkup(
      <I18nProvider>
        <DelegationSettingsBody bridge={bridge} />
      </I18nProvider>,
    )
    expect(html).toContain('无法加载调度设置。请检查 delegation.json 后重试。')
    expect(html).toContain('>重试</button>')
    expect(html).not.toContain('role="combobox"')
    expect(bridge.set).not.toHaveBeenCalled()
  })

  it.each([true, false])('保存拒绝后重读设置，按读取结果区分错误（读取失败 %s），不重放写入', async failed => {
    const { bridge, dispatch, feed, publish } = renderSettings(legacy)
    const close = feed.connect()
    await Promise.resolve()
    bridge.set.mockRejectedValueOnce(new Error('write'))
    if (failed) bridge.get.mockRejectedValueOnce(new Error('read'))
    await dispatch.onChange('all')
    expect(bridge.get).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenLastCalledWith({ value: legacy, failed, loading: false })
    const repaired = { ...legacy, timeoutMinutes: 60 }
    bridge.get.mockResolvedValueOnce(repaired)
    await feed.refresh()
    expect(publish).toHaveBeenLastCalledWith({ value: repaired, failed: false, loading: false })
    expect(bridge.set).toHaveBeenCalledExactlyOnceWith({ ...legacy, codexDispatch: 'all' })
    close()
  })

  it('旧配置默认接管平台和自定义接口，临时模板不计入已保存模板', () => {
    const { html, bridge, dispatch } = renderSettings(legacy)
    expect(html).toContain('aria-label="Codex 调度接管范围"')
    expect(html).toContain('>平台和自定义接口<')
    expect(html).toContain('下一轮生效')
    expect(html).toContain('独立会话中运行并返回文本结果')
    expect(html).toContain('可能产生额外用量')
    expect(html).toContain('临时模板沿用主会话的来源和模型')
    expect(html).toContain('暂无已保存的模板')
    expect(dispatch.value).toBe('gateway')
    expect(dispatch.options.map(option => option.value)).toEqual(['gateway', 'all', 'off'])
    expect(bridge.set).not.toHaveBeenCalled()
  })

  it.each(['all', 'off', 'gateway'] as const)('切换到 %s 只更新接管范围，保留模板和运行限制', async mode => {
    const settings: Settings = {
      ...legacy,
      templates: [template],
      codexDispatch: mode === 'gateway' ? 'off' : 'gateway',
    }
    const { bridge, dispatch } = renderSettings(settings)
    await dispatch.onChange(mode)
    expect(bridge.set).toHaveBeenCalledExactlyOnceWith({ ...settings, codexDispatch: mode })
  })

  it('已保存模板只使用已启用且可用的组合，全部停用时不显示临时模板', () => {
    const { html } = renderSettings({ ...legacy, templates: [template] })
    expect(html).toContain('仅使用已启用且可用的模板')
    expect(html).not.toContain('临时模板')
    const disabled = renderSettings({ ...legacy, codexDispatch: 'all', templates: [{ ...template, enabled: false }] })
    expect(disabled.html).toContain('>所有 Codex 来源<')
    expect(disabled.html).toContain('暂停派发')
    expect(disabled.html).toContain('不会自动切换来源或恢复原生调度')
    expect(disabled.html).not.toContain('临时模板')
  })

  it('英文模式不接管时保留原生调度和已有 MCP，读取失败时禁止保存', async () => {
    vi.stubGlobal('localStorage', { getItem: () => 'en-US' })
    const { html, bridge, dispatch } = renderSettings({ ...legacy, codexDispatch: 'off' }, true)
    expect(html).toContain('>Keep native delegation<')
    expect(html).toContain('Existing MCP delegation tools are unaffected')
    expect(html).not.toContain('temporary template')
    expect(html).toContain('Check delegation.json and try again.')
    expect(html).toContain('>Retry</button>')
    expect(html).not.toContain('Could not save')
    expect(dispatch.disabled).toBe(true)
    await dispatch.onChange('all')
    expect(bridge.set).not.toHaveBeenCalled()
  })
})

describe('调度模板', () => {
  const renderCapabilities = (option: DelegationOption, details = false) =>
    renderToStaticMarkup(
      <I18nProvider>
        <TemplateCapabilities option={option} details={details} />
      </I18nProvider>,
    )

  it('按当前来源展示图文能力，不将目录元数据写入保存目标', () => {
    const catalog = [
      { ...options[0], inputModalities: ['text', 'image'] },
      { ...options[1], inputModalities: ['text'] },
    ]
    for (const { engine, source, model } of catalog) {
      const { option, target } = choicesFor(catalog, engine, sourceKey(source), model, 'Self')
      expect(target).toEqual({ engine, source, model })
      expect(renderCapabilities(option!)).toContain(source.kind === 'self' ? '>支持图片<' : '>不支持图片<')
    }
    expect(choicesFor(catalog.slice(1), 'codex', 'self', 'shared', 'Self').option).toBeUndefined()
    expect(choicesFor(catalog, 'codex', 'self', '', 'Self').option).toBeUndefined()
  })

  it('区分 Astra 音频与预览，并说明自动审核的继承条件', () => {
    const astra = { ...options[0], model: 'openai/gpt-6.3-astra' }
    const html = renderCapabilities(astra, true)
    expect(html).toContain('>原生音频<')
    expect(html).toContain('read_audio')
    expect(html).toContain('原生自动审核')
    expect(html).toContain('默认「问我」')
    expect(html).toContain('明确指定统一审核目标')
    expect(html).toContain('实际以提供商为准')
    expect(html).toContain('视频不支持原生输入')
    for (const option of [
      { ...astra, model: 'gpt-6.2-astra' },
      { ...astra, engine: 'claude' as const },
    ]) {
      const other = renderCapabilities(option, true)
      expect(other).toContain('无原生音频')
      expect(other).not.toContain('read_audio')
    }
    expect(renderCapabilities({ ...astra, engine: 'claude' })).toContain('外部自动审核')
    expect(renderCapabilities(options[5])).toContain('不支持自动审核')
  })

  it('英文模式保留输入限制和审核边界', () => {
    vi.stubGlobal('localStorage', { getItem: () => 'en-US' })
    const html = renderCapabilities({ ...options[5], inputModalities: ['text'] }, true)
    expect(html).toContain('No image input')
    expect(html).toContain('No native audio')
    expect(html).toContain('No auto-review')
    expect(html).toContain('Native video input is not supported')
  })

  it('只允许四种父引擎，OMP 仍可作目标', () => {
    for (const engine of ['pixel', 'claude', 'codex', 'antigravity'] as const) expect(isParentEngine(engine)).toBe(true)
    expect(isParentEngine('omp')).toBe(false)
    expect(isParentEngine('dot')).toBe(false)
    expect(choicesFor(options, 'omp', 'self', 'other', 'Self').target?.engine).toBe('omp')
  })

  it('同名模型以引擎、来源类型、站点和账号共同定位，模型选项不跨来源', () => {
    for (const { engine, model, source } of options) {
      const choices = choicesFor(options, engine, sourceKey(source), model, 'Self')
      expect(choices.target).toEqual({ engine, model, source })
      expect(choices.models.includes('private')).toBe(source.kind === 'custom')
      expect(new Set(choices.sources.map(item => item.label)).size).toBe(choices.sources.length)
    }
  })

  it('过期来源和已下架模型不能回退到同名模型或第一项', () => {
    const old = sourceKey(options[3].source)
    const available = options.filter(option => sourceKey(option.source) !== old)
    expect(choicesFor(available, 'codex', old, 'shared', 'Self')).toMatchObject({ target: null, models: [] })
    expect(choicesFor(available, 'codex', 'self', 'private', 'Self').target).toBeNull()
    expect(choicesFor(available, 'codex', '', '', 'Self').target).toBeNull()
    expect(choicesFor([], '', '', '', 'Self').engines).toEqual([])
  })

  it('并发和超时仅接受各自范围内的整数', () => {
    expect(validLimits(1, 1)).toBe(true)
    expect(validLimits(8, 180)).toBe(true)
    for (const invalid of [0, 1.5, NaN, 9]) expect(validLimits(invalid, 30)).toBe(false)
    for (const invalid of [-1, 0, 2.5, 181]) expect(validLimits(2, invalid)).toBe(false)
  })

  it('旧版和不完整的 bridge 不添加入口', () => {
    for (const delegation of [undefined, {}, { list: vi.fn() }, { onChange: vi.fn() }]) {
      vi.stubGlobal('window', { pixelsky: { delegation } })
      expect(
        renderToStaticMarkup(
          <I18nProvider>
            <DelegationSettings />
            <DelegationTasks parentId="parent" onOpen={vi.fn()} />
          </I18nProvider>,
        ),
      ).toBe('')
    }
  })
})

describe('父会话子任务', () => {
  it('仅显示当前父会话的任务，先排待审批，再排活动任务', () => {
    const tasks = [task('completed'), task('running', 'other'), task('queued'), task('waiting')]
    expect(parentTasks(tasks, 'parent').map(item => item.status)).toEqual(['waiting', 'queued', 'completed'])
    expect(parentTasks(tasks, 'other')).toEqual([tasks[1]])
    expect(parentTasks(tasks, 'empty')).toEqual([])
  })

  const statuses: DelegationStatus[] = ['waiting', 'queued', 'running', 'completed', 'stopped', 'failed', 'timed_out']
  it.each(statuses)('%s 的停止权限和打开入口', status => {
    const active = ['waiting', 'queued', 'running'].includes(status)
    const html = renderToStaticMarkup(
      <I18nProvider>
        <TaskRow task={task(status)} onOpen={vi.fn()} onStop={vi.fn()} />
      </I18nProvider>,
    )
    expect(canStop(status)).toBe(active)
    expect(html.includes('>停止</button>')).toBe(active)
    expect(html.includes('处理审批')).toBe(status === 'waiting')
    expect(html).toContain('打开子会话')
    expect(html).toContain('&lt;img')
    expect(html).not.toContain('<img')
  })

  it('新文案全部提供中英文，跟随现有语言设置', () => {
    for (const { zh, en } of Object.values(delegationMessages)) {
      expect(zh.trim()).not.toBe('')
      expect(en.trim()).not.toBe('')
    }
    vi.stubGlobal('localStorage', { getItem: () => 'en-US' })
    const html = renderToStaticMarkup(
      <I18nProvider>
        <TaskRow task={task('waiting')} onOpen={vi.fn()} onStop={vi.fn()} />
      </I18nProvider>,
    )
    expect(html).toContain('Awaiting approval')
    expect(html).toContain('Open child session')
    expect(html).toContain('>Stop</button>')
  })
})
