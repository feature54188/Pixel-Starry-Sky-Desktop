import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionRecord } from '@pixelsky/protocol'
import type { DesktopLink } from '@/connection'
import type { ModeGroup } from '@/ui/ModeSheet'
import { ModeChip } from './ModeChip'

const panel = vi.hoisted(() => ({
  openNext: false,
  groups: [] as ModeGroup[],
  capabilities: {} as { desktopPermissions?: boolean; supportsDelegationFollow?: boolean },
}))

// 静态渲染不能点击胶囊，只将 ModeChip 的第一个状态初始化为打开
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return {
    ...react,
    useState(initial: unknown) {
      const open = panel.openNext
      panel.openNext = false
      return react.useState(open ? true : initial)
    },
  }
})

vi.mock('@/data/hooks', () => ({
  useSources: () => ({ data: { composer: true, sources: [], ...panel.capabilities } }),
  useCatalog: () => ({ models: [], unsupported: false }),
  usePhoneOption: () => ({ data: null }),
  usePanelDefaults: () => ({ defaults: null }),
}))

vi.mock('@/data/sources', async importOriginal => ({
  ...(await importOriginal<typeof import('@/data/sources')>()),
  sourceModels: () => null,
  sourceOptions: () => [],
  effortModel: () => null,
}))

vi.mock('@/ui/ModeSheet', () => ({
  ModeSheet: ({ groups }: { groups: ModeGroup[] }) => {
    panel.groups = groups
    return null
  },
}))

const follow = '__follow_delegation__'
const ordinary = { id: 's', engine: 'claude', permissionMode: 'full' } as SessionRecord
const independent: SessionRecord = {
  ...ordinary,
  delegationParentId: 'parent',
  delegationPermission: 'custom',
}
const following: SessionRecord = { ...independent, delegationPermission: 'inherit' }

interface Scenario {
  record?: SessionRecord
  canAct?: boolean
  capabilities?: typeof panel.capabilities
}

function openPanel({
  record = independent,
  canAct = true,
  capabilities = { desktopPermissions: true, supportsDelegationFollow: true },
}: Scenario = {}) {
  const call = vi.fn(async () => undefined)
  const confirm = vi.fn(() => true)
  vi.stubGlobal('window', { confirm })
  panel.capabilities = capabilities
  panel.groups = []
  panel.openNext = true
  renderToStaticMarkup(
    <ModeChip
      deviceId="desktop"
      link={{ call } as unknown as DesktopLink}
      sessionId={record.id}
      record={record}
      flags={null}
      canAct={canAct}
    />,
  )
  const permission = panel.groups.find(group => group.key === 'permission')
  if (!permission) throw new Error('未找到权限选项组')
  return { permission, call, confirm }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ModeChip 委派子会话权限', () => {
  it('独立子会话取消恢复不提交，确认后只发送一次跟随补丁', () => {
    const { permission, call, confirm } = openPanel()
    const option = permission.options.find(o => o.value === follow)
    expect(option).toBeDefined()
    expect(option?.disabled).not.toBe(true)

    confirm.mockReturnValueOnce(false)
    permission.onPick(follow)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(call).not.toHaveBeenCalled()

    permission.onPick(follow)
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(call.mock.calls).toStrictEqual([['engine:updateSession', 's', { delegationPermission: 'inherit' }]])
  })

  it.each<[string, Scenario]>([
    ['只读', { canAct: false }],
    ['无桌面权限', { capabilities: { desktopPermissions: false, supportsDelegationFollow: true } }],
    ['旧网关', { capabilities: { desktopPermissions: true } }],
    ['普通会话', { record: ordinary }],
    ['已跟随', { record: following }],
  ])('%s 时不提供恢复选项，直接触发回调也不提交', (_, scenario) => {
    const { permission, call, confirm } = openPanel(scenario)
    expect(permission.options.map(o => o.value)).not.toContain(follow)
    permission.onPick(follow)
    expect(confirm).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
  })

  it('跟随中的子会话可以手动选择权限', () => {
    const { permission, call } = openPanel({ record: following })
    expect(permission.value).toBe('full')
    expect(permission.options.some(o => o.value === 'ask' && !o.disabled)).toBe(true)
    permission.onPick('ask')
    expect(call.mock.calls).toStrictEqual([['engine:updateSession', 's', { permissionMode: 'ask' }]])
  })

  it('计划模式下手动选择权限只更新退出计划后的权限', () => {
    const { permission, call } = openPanel({
      record: { ...following, permissionMode: 'plan', planReturn: 'full' },
    })
    expect(permission.value).toBe('full')
    permission.onPick('ask')
    expect(call.mock.calls).toStrictEqual([['engine:updateSession', 's', { planReturn: 'ask' }]])
  })
})
