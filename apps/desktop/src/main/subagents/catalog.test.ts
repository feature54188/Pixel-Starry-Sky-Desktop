import type { EngineId, EngineStatus } from '@pixelsky/protocol'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_DELEGATION_SETTINGS, type DelegationTemplate } from '../../shared/types/delegation'
import type { AppContext } from '../app/context'
import { delegationCatalog } from './catalog'
import { availableTemplates, selectTemplate } from './templates'

const account = vi.hoisted(() => ({
  email: null as string | null,
  epoch: 0,
  balance: vi.fn<() => Promise<number | null>>(),
  fetch: vi.fn<(path: string) => Promise<Response>>(),
}))
vi.mock('electron', () => ({ app: { getPath: () => '', on: () => undefined } }))
vi.mock('../app/data-dir', () => ({ dataRoot: () => '', localRoot: () => '' }))
vi.mock('../account/account', () => ({
  signedInEmail: () => account.email,
  accountEpoch: () => account.epoch,
  platformBalance: account.balance,
  platformFetch: account.fetch,
}))

const email = 'one@example.test'
const provider = (id: string, protocol = 'responses') => ({
  id,
  protocol,
  name: '同名站点',
  keyHint: 'hint',
  models: [{ id: 'shared-model' }],
})
const group = (id: string, models: string[] = []) => ({
  id,
  name: `线路${id}`,
  platform: 'openai',
  rate_multiplier: 1,
  billing_source: 'balance',
  models,
})
const template: DelegationTemplate = {
  id: 'review',
  name: '审查',
  description: '复核代码',
  enabled: true,
  engine: 'codex',
  model: 'shared-model',
  source: { kind: 'custom', providerId: 'first' },
}
const settings = (...templates: DelegationTemplate[]) => ({ ...DEFAULT_DELEGATION_SETTINGS, templates })

function context(statuses: Partial<Record<EngineId, EngineStatus>>, providers: unknown[] = []) {
  const engines = vi.fn(async () => Object.entries(statuses).map(([id, status]) => ({ id, status })))
  const engineCatalog = vi.fn(
    async (engine: EngineId): Promise<{ models: { id: string; inputModalities?: string[] }[] }> => ({
      models: [{ id: `${engine}-own` }],
    }),
  )
  const state = vi.fn(() => ({ providers }))
  const ctx = { engine: { engines, engineCatalog }, providers: { state } } as unknown as AppContext
  return { ctx, engines, engineCatalog, state }
}

beforeEach(() => {
  account.email = null
  account.epoch = 1
  account.balance.mockReset().mockResolvedValue(10)
  account.fetch.mockReset().mockRejectedValue(new Error('offline'))
})

describe('本机子会话目录', () => {
  it('只按实时来源提取模型输入能力，不接受用户模板和站点填报的 inputModalities', async () => {
    const declared = ['text', 'image', 'audio']
    const custom = { ...provider('first'), models: [{ id: template.model, inputModalities: declared }] }
    const { ctx, engineCatalog } = context({ codex: 'ready' }, [custom])
    const own = { ...template, id: 'own', source: { kind: 'self' as const }, inputModalities: declared }
    const config = settings(own, template)
    engineCatalog.mockResolvedValueOnce({ models: [{ id: own.model, inputModalities: ['text'] }] })
    const options = await delegationCatalog(ctx, config)
    expect(options[0].inputModalities).toEqual(['text'])
    expect(options[1].inputModalities).toEqual(['text', 'image'])
    expect(() => selectTemplate(availableTemplates(config, options), '任务', own.id, ['image'])).toThrow(/不支持/)
    engineCatalog.mockResolvedValueOnce({ models: [{ id: own.model, inputModalities: ['text', 'image'] }] })
    const current = availableTemplates(config, await delegationCatalog(ctx, config))
    expect(selectTemplate(current, '任务', own.id, ['image']).id).toBe(own.id)
  })

  it('自定义接口的看图开关优先于自动推断，同名模型按站点独立筛选，追问重查开关', async () => {
    const first = { ...provider('first'), models: [{ id: template.model, images: false, inputModalities: ['image'] }] }
    const second = { ...provider('second'), models: [{ id: template.model, images: true }] }
    const { ctx } = context({ codex: 'unauthenticated' }, [first, second])
    const other = {
      ...template,
      id: 'other',
      name: '写作',
      description: '润色',
      source: { kind: 'custom' as const, providerId: 'second' },
    }
    const config = settings({ ...template, inputModalities: ['image'] }, { ...other, inputModalities: ['text'] })
    const current = async () => availableTemplates(config, await delegationCatalog(ctx, config))
    const before = await current()
    expect(before.map(item => item.inputModalities)).toEqual([['text'], ['text', 'image']])
    expect(selectTemplate(before, '复核代码', undefined, ['image']).id).toBe(other.id)
    expect(() => selectTemplate(before, '复核代码', template.id, ['image'])).toThrow(/不支持/)
    first.models[0].images = true
    second.models[0].images = false
    const after = await current()
    expect(() => selectTemplate(after, '追问', other.id, ['image'])).toThrow(/不支持/)
    expect(selectTemplate(after, '追问', template.id, ['image']).id).toBe(template.id)
  })

  it('自定义看图自动遵循协议、内置表和视觉模型名，显式开关可覆盖自动结果', async () => {
    const { ctx } = context({ pixel: 'unauthenticated' }, [
      {
        ...provider('chat', 'chat'),
        models: [
          { id: 'shared-model', images: null },
          { id: 'qwen3-vl-plus' },
          { id: 'xai/grok-4.7' },
          { id: 'devstral-latest', images: true },
          { id: 'forced-vision', images: false },
        ],
      },
      { ...provider('responses'), models: [{ id: 'shared-model' }, { id: 'devstral-latest' }] },
    ])
    const options = await delegationCatalog(ctx)
    expect(options.map(option => option.inputModalities)).toEqual([
      ['text'],
      ['text', 'image'],
      ['text', 'image'],
      ['text', 'image'],
      ['text'],
      ['text', 'image'],
      ['text'],
    ])
  })

  it('平台线路使用真实模型的自动看图规则，内置纯文本型号不能借模板声明发图', async () => {
    const { ctx } = context({ codex: 'ready', pixel: 'ready', omp: 'ready' })
    account.email = email
    const source = { kind: 'platform' as const, groupId: '7', account: email }
    const groups = [group('7', ['devstral-latest', 'gpt-live'])]
    account.fetch.mockImplementation(async () => Response.json({ data: groups }))
    const config = settings(
      ...(['codex', 'pixel', 'omp'] as const).map(engine => ({
        ...template,
        id: engine,
        source,
        engine,
        model: 'devstral-latest',
        inputModalities: ['image'],
      })),
      { ...template, id: 'visual', source, model: 'gpt-live', inputModalities: ['text'] },
    )
    const available = availableTemplates(config, await delegationCatalog(ctx, config))
    expect(available).toHaveLength(4)
    for (const engine of ['codex', 'pixel', 'omp']) {
      expect(() => selectTemplate(available, '复核代码', engine, ['image'])).toThrow(/不支持/)
    }
    expect(selectTemplate(available, '复核代码', undefined, ['image']).id).toBe('visual')
  })

  it('空模板或全停用不探测，运行时只查询所需来源，没有本机宿主不转发', async () => {
    const { ctx, engines, engineCatalog, state } = context({ codex: 'ready', claude: 'ready' }, [provider('first')])
    account.email = email
    expect(await delegationCatalog(ctx, settings())).toEqual([])
    expect(await delegationCatalog(ctx, settings({ ...template, enabled: false }))).toEqual([])
    expect(engines).not.toHaveBeenCalled()
    const own = { ...template, model: 'codex-own', source: { kind: 'self' as const } }
    expect(await delegationCatalog(ctx, settings(own))).toEqual([
      { engine: 'codex', source: { kind: 'self' }, model: 'codex-own', label: '自有' },
    ])
    expect(state).not.toHaveBeenCalled()
    expect(engineCatalog.mock.calls).toEqual([['codex']])
    await delegationCatalog(ctx, settings(template))
    expect(engineCatalog).toHaveBeenCalledTimes(1)
    expect(account.fetch).not.toHaveBeenCalled()
    ctx.engine = null
    expect(await delegationCatalog(ctx)).toEqual([])
  })

  it('自有要求已就绪和真实模型目录，保留完整模型引用，坏引擎和空目录不影响其他引擎', async () => {
    const { ctx, engineCatalog } = context({
      claude: 'ready',
      codex: 'unauthenticated',
      pixel: 'ready',
      omp: 'ready',
      antigravity: 'outdated',
      dot: 'ready',
    })
    engineCatalog.mockImplementation(async engine => {
      if (engine === 'claude') throw new Error('unavailable')
      if (engine === 'omp') return { models: [] }
      return { models: ['a/model', 'b/model', 'a/model', '', 'bad\0name'].map(id => ({ id })) }
    })
    const options = await delegationCatalog(ctx)
    expect(options.map(option => [option.engine, option.source, option.model])).toEqual([
      ['pixel', { kind: 'self' }, 'a/model'],
      ['pixel', { kind: 'self' }, 'b/model'],
    ])
    expect(engineCatalog.mock.calls).toEqual([['claude'], ['pixel'], ['omp']])
    expect(account.fetch).not.toHaveBeenCalled()
  })

  it('网关不要求引擎登录，但必须能启动、有 Key、协议兼容；不向目录暴露凭证和请求头', async () => {
    const { ctx, engineCatalog } = context(
      {
        claude: 'unauthenticated',
        codex: 'unauthenticated',
        pixel: 'unauthenticated',
        omp: 'unauthenticated',
        antigravity: 'unauthenticated',
        dot: 'ready',
      },
      [
        { ...provider('bad'), models: null },
        { ...provider('no-key'), keyHint: null },
        { ...provider('first'), apiKey: 'secret', headers: { authorization: 'secret' } },
        provider('second', 'anthropic'),
        provider('third', 'chat'),
        provider('fourth', 'gemini'),
      ],
    )
    const options = await delegationCatalog(ctx)
    const enginesFor = (id: string) =>
      options.flatMap(({ engine, source }) => (source.kind === 'custom' && source.providerId === id ? [engine] : []))
    expect(enginesFor('first')).toEqual(['codex', 'pixel', 'omp'])
    expect(enginesFor('second')).toEqual(['claude', 'pixel', 'omp'])
    expect(enginesFor('third')).toEqual(['pixel', 'omp'])
    expect(enginesFor('fourth')).toEqual(['antigravity'])
    expect(options).toHaveLength(9)
    expect(JSON.stringify(options)).not.toMatch(/secret|hint|headers/)
    expect(engineCatalog).not.toHaveBeenCalled()
    const broken = context({ claude: 'error', codex: 'missing', pixel: 'unsupported' }, [provider('first')])
    expect(await delegationCatalog(broken.ctx)).toEqual([])
  })

  it('站点下线或删除同名模型后，不能把同一个模板派给另一个站点', async () => {
    const first = provider('first')
    const { ctx } = context({ codex: 'unauthenticated' }, [first, provider('second')])
    const config = settings(template)
    expect(await delegationCatalog(ctx)).toHaveLength(2)
    expect(await delegationCatalog(ctx, config)).toEqual([
      {
        engine: 'codex',
        source: template.source,
        model: 'shared-model',
        label: '自定义 · 同名站点',
        inputModalities: ['text', 'image'],
      },
    ])
    first.models = [{ id: 'replacement' }]
    const options = await delegationCatalog(ctx)
    expect(availableTemplates(config, options)).toEqual([])
    expect(await delegationCatalog(ctx, config)).toEqual([])
    expect(() => selectTemplate(availableTemplates(config, options), '复核代码', template.id)).toThrow()
  })

  it('平台按账号、余额、分组和模型协议过滤；多个引擎共享一次目录，单线路失败不拖垮其他线路', async () => {
    const { ctx } = context({ claude: 'unauthenticated', codex: 'unauthenticated', omp: 'unauthenticated' })
    account.email = email
    account.balance.mockResolvedValue(0)
    const groups = [
      group('1', ['gpt-paid']),
      { ...group('2', ['gpt-live', 'claude-live']), billing_source: 'plan_only', supported_engines: ['codex'] },
      { ...group('3'), billing_source: 'plan_only' },
      { ...group('4'), billing_source: 'plan_only', platform: 'anthropic' },
    ]
    account.fetch.mockImplementation(async path => {
      if (path === '/v1/platform/groups') return Response.json({ data: groups })
      if (path === '/v1/platform/groups/4/models') return Response.json({ data: ['claude-second'] })
      throw new Error('line failed')
    })
    const options = await delegationCatalog(ctx)
    expect(options.map(({ engine, model }) => [engine, model])).toEqual([
      ['codex', 'gpt-live'],
      ['omp', 'gpt-live'],
      ['omp', 'claude-live'],
      ['claude', 'claude-second'],
      ['omp', 'claude-second'],
    ])
    expect(options[0]).toMatchObject({
      source: { kind: 'platform', groupId: '2', account: email },
      label: '平台 · 线路2',
    })
    expect(account.balance).toHaveBeenCalledTimes(1)
    expect(account.fetch).toHaveBeenCalledTimes(3)
  })

  it('平台仅查原账号和所需分组；切换账号、重新登录、同分组换模型都不复用旧目录', async () => {
    const { ctx } = context({ codex: 'ready' })
    const source = { kind: 'platform' as const, groupId: '7', account: email }
    const config = settings({ ...template, source })
    account.email = 'two@example.test'
    expect(await delegationCatalog(ctx, config)).toEqual([])
    expect(account.fetch).not.toHaveBeenCalled()
    account.email = email
    const groups = [group('7'), group('8')]
    account.fetch.mockImplementation(async path => {
      if (path === '/v1/platform/groups') return Response.json({ data: groups })
      return Response.json({ data: ['shared-model'] })
    })
    expect(await delegationCatalog(ctx, config)).toHaveLength(1)
    expect(account.fetch.mock.calls.map(([path]) => path)).toEqual([
      '/v1/platform/groups',
      '/v1/platform/groups/7/models',
    ])
    for (const update of [() => account.epoch++, () => (account.email = 'two@example.test')]) {
      account.fetch.mockResolvedValueOnce(Response.json({ data: groups })).mockImplementationOnce(async () => {
        update()
        return Response.json({ data: ['shared-model'] })
      })
      expect(await delegationCatalog(ctx, config)).toEqual([])
    }
    account.email = email
    account.fetch
      .mockResolvedValueOnce(Response.json({ data: groups }))
      .mockResolvedValueOnce(Response.json({ data: ['other'] }))
    expect(await delegationCatalog(ctx, config)).toEqual([])
  })

  it('平台离线和接口存储故障各自隔离，仍可用自有来源', async () => {
    const { ctx, state } = context({ codex: 'ready' }, [provider('first')])
    account.email = email
    expect((await delegationCatalog(ctx)).map(option => option.source.kind)).toEqual(['self', 'custom'])
    state.mockImplementationOnce(() => {
      throw new Error('store unavailable')
    })
    expect((await delegationCatalog(ctx)).map(option => option.source.kind)).toEqual(['self'])
  })
})
