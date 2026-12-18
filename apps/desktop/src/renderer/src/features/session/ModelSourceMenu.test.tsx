import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

const fixture = vi.hoisted(() => {
  const route = {
    id: 'route-current',
    name: 'GPT Pro',
    rate_multiplier: 0.15,
    billing_source: 'balance',
    description: '',
    models: ['gpt-test'],
    modelsError: null,
  }
  const groups = [
    {
      channel: 'platform',
      state: { kind: 'ready' },
      rows: [
        {
          key: 'platform:gpt-test',
          target: { channel: 'platform', model: 'gpt-test', providerId: null },
          selected: true,
          disabled: null,
          candidates: [],
          pick: { engine: null, options: [] },
        },
      ],
    },
    {
      channel: 'claude',
      state: { kind: 'ready' },
      rows: [
        {
          key: 'claude:model',
          target: { channel: 'claude', model: 'claude-test', providerId: null },
          selected: false,
          disabled: null,
          candidates: [],
          pick: { engine: null, options: [] },
        },
      ],
    },
  ]
  return {
    route,
    groups,
    platform: {
      email: 'fixture@example.test',
      groups: [route],
      groupId: route.id,
      providerId: null,
      loaded: true,
      loading: false,
    },
    catalog: { groups: [route], hiddenModels: [], loading: false },
    live: {
      channel: 'platform',
      model: 'gpt-test',
      providerId: null,
      groupId: route.id,
      engine: { id: 'claude', name: 'Claude Code' },
      started: false,
      blocker: null,
      saveAsDefault: vi.fn(),
      applyChoice: vi.fn(async () => undefined),
      setGroup: vi.fn(async () => undefined),
      redetect: vi.fn(),
    },
  }
})

vi.mock('@/ui', () => ({
  EngineIcon: () => null,
  Kbd: ({ children }: { children: React.ReactNode }) => <kbd>{children}</kbd>,
  PlanBadge: () => null,
  Popover: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div data-popover>{children}</div> : null,
  Spinner: () => <span>loading</span>,
  cn: (...values: Array<string | undefined | false>) => values.filter(Boolean).join(' '),
}))
vi.mock('@/features/account/useAccount', () => ({
  useAccount: () => ({ account: { balance: 100 }, balanceText: '¥100', status: 'signedIn' }),
}))
vi.mock('@/features/account/providers', () => ({ menuProvider: () => null, useProviders: () => ({ providers: [] }) }))
vi.mock('@/features/account/platform', () => ({
  billingLabel: () => '余额计费',
  formatMultiplier: (value: number) => `×${value}`,
  groupsForModel: (groups: typeof fixture.platform.groups, model: string) =>
    groups.filter(group => group.models.includes(model)),
  noRouteReason: () => ({ message: '无可用线路' }),
  refreshPlatform: vi.fn(),
  usePlatform: () => fixture.platform,
  usePlatformCatalog: () => fixture.catalog,
}))
vi.mock('@/features/engine', () => ({
  bridge: null,
  selfModelLabel: () => '自有模型',
  selfModelOptions: () => [],
  useEngineState: (select: (state: object) => unknown) => select({ modelDetails: {}, cloudModelCatalog: null }),
}))
vi.mock('@/features/settings/SettingsProvider', () => ({ useSettings: () => ({ openSettings: vi.fn() }) }))
vi.mock('@/features/engine/catalog', () => ({ useEngineCatalog: () => null }))
vi.mock('@/features/settings/models/scroll', () => ({ requestModelsScroll: vi.fn() }))
vi.mock('@/features/model-channels/channelModel', () => ({
  AUTH_ENGINE: { claude: 'claude', chatgpt: 'codex', google: 'antigravity' },
  buildChannelMenu: () => fixture.groups,
  isAuthChannel: () => false,
  sameTarget: () => false,
}))
vi.mock('@/features/model-channels/channelLabels', () => ({
  CHANNEL_DIGIT: { platform: '1', claude: '2' },
  authChannelSub: () => '',
  channelAccount: () => undefined,
  maskEmail: (email: string) => email,
  channelFix: () => null,
  channelFixLabel: () => '',
  channelLabel: (channel: string) => (channel === 'platform' ? '平台' : 'Claude'),
  channelShort: (channel: string) => channel,
  channelStateText: () => null,
  executorDesc: () => '',
  executorName: () => '',
  showTriggerSource: () => false,
}))
vi.mock('@/features/model-channels/modelRoleGuide', () => ({
  channelModelDetail: () => undefined,
  menuModelPrice: () => undefined,
  modelPositionLabel: () => undefined,
  modelRoleGuide: () => undefined,
}))
vi.mock('@/features/model-channels/channelPrefs', () => ({
  rememberExecutor: vi.fn(),
  setMenuLayout: vi.fn(),
  useChannelPrefs: () => ({ menuLayout: 'tabs', newTask: { mode: 'last' }, executors: {} }),
}))
vi.mock('@/features/model-channels/plans', () => ({ planInfo: () => undefined }))
vi.mock('@/features/model-channels/newTaskDefault', () => ({ pinNewTask: vi.fn() }))
vi.mock('@/features/model-channels/authDialogStore', () => ({ openAuthDialog: vi.fn() }))
vi.mock('@/features/model-channels/loginStore', () => ({ useChannelEngines: () => [] }))
vi.mock('@/features/model-channels/accountsStore', () => ({ openAccountsPage: vi.fn(), useAccounts: () => null }))
vi.mock('@/features/model-channels/AccountsUI', () => ({ AccountPickList: () => null }))
vi.mock('./ComposerMenus', () => ({
  MenuRow: () => null,
  TRIGGER: 'trigger',
}))
vi.mock('./ModelMenuRow', () => ({ MODEL_DETAIL_LINE_PX: 20, ModelRow: () => <div data-model-row /> }))
vi.mock('./quota/QuotaInline', () => ({ QuotaInline: () => null }))

import { I18nProvider } from '@/i18n/I18nProvider'
import { ModelSourceMenu } from './ModelSourceMenu'

const renderMenu = (channel = 'platform') => {
  const live = { ...fixture.live, channel }
  return renderToStaticMarkup(
    <I18nProvider>
      <ModelSourceMenu live={live as never} open onOpenChange={() => {}} onRequestChoice={() => {}} />
    </I18nProvider>,
  )
}

describe('ModelSourceMenu 底栏线路选择', () => {
  it('平台的管理模型行计入高度，底栏线路不再占列表行', () => {
    const rows = fixture.groups[0].rows
    fixture.groups[0].rows = Array.from({ length: 6 }, (_, i) => ({
      ...rows[0],
      key: `platform:model-${i}`,
      selected: i === 0,
      target: { ...rows[0].target, model: i === 0 ? fixture.live.model : `model-${i}` },
    }))
    try {
      // 6 个模型 + 管理模型 + 标签布局的通道信息行，另加列表 4px。
      const html = renderMenu()
      expect(html.match(/data-model-row/g)).toHaveLength(6)
      expect(html).toContain('管理模型…')
      expect(html).toContain('height:244px')
    } finally {
      fixture.groups[0].rows = rows
    }
  })

  it('在左下底栏显示当前线路和原计费摘要，快捷键提示与标签仍在', () => {
    const html = renderMenu()
    const footer = html.slice(html.indexOf('data-model-menu-footer'))
    expect(footer).toContain('data-route-selector')
    expect(footer.indexOf('data-route-selector')).toBeLessThan(footer.indexOf('data-keyboard-hint'))
    expect(footer).toContain('GPT Pro')
    expect(footer).toContain('余额计费')
    expect(footer).toContain('×0.15')
    expect(footer).toContain('↑↓')
    expect(footer).toContain('←→')
    expect(footer).toContain('data-menu-layout="tabs"')
    expect(footer).toContain('aria-label="刷新模型和线路"')
    expect(footer).toContain('aria-label="通道设置"')
    expect(html).toContain('data-channel-tab="platform"')
    expect(html).toContain('data-channel-tab="claude"')
    expect(html.indexOf('data-route-selector')).toBeGreaterThan(html.indexOf('data-model-menu-footer'))
    expect(html.indexOf('data-route-selector')).toBe(html.lastIndexOf('data-route-selector'))
  })

  it('非平台通道不显示线路入口', () => {
    expect(renderMenu('claude')).not.toContain('data-route-selector')
  })

  it('长线路名保留完整标题，名称可截断且倍率单独显示', () => {
    const longName = '特别长的 GPT Pro 线路名称'.repeat(8)
    const originalName = fixture.route.name
    fixture.route.name = longName
    try {
      const html = renderMenu()
      const selector = html.match(/<button[^>]*data-route-selector[^>]*>.*?<\/button>/s)?.[0]
      expect(selector).toContain(`title="${longName} · 余额计费 · ×0.15"`)
      expect(selector).toMatch(/data-route-name[^>]*\btruncate\b[^>]*>/)
      expect(selector).toContain(`>${longName}</span>`)
      expect(selector).toMatch(/data-route-multiplier[^>]*\bshrink-0\b[^>]*>×0\.15<\/span>/)
    } finally {
      fixture.route.name = originalName
    }
  })
})
