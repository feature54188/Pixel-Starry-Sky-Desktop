import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n/I18nProvider'
import type { PeerChange, PeerHost, PeerPage, PeerSession } from '../../../../../shared/types/peer-sessions'
import { createPeerBrowser, supportsPeers, type PeerBridge } from './peerBrowser'
import { PeerPanel, PeerSessionsPage } from './PeerSessionsPage'

const phone: PeerHost = { id: 'phone', name: '手机', online: true, access: 'act' }
const other: PeerHost = { ...phone, id: 'second' }
const session: PeerSession = {
  id: 'first',
  title: '任务',
  model: 'Model',
  state: 'running',
  turnId: 'turn',
  updatedAt: 1000,
}
const second = { ...session, id: 'next', title: '其他任务' }
const idle: PeerSession = { ...session, state: 'idle', turnId: null }
const page = (text: string, seq = 0, current = session): PeerPage => ({
  session: current,
  seq,
  messages: [{ id: 'reply', role: 'assistant', text, createdAt: 1000 }],
  before: 'cursor',
})
const tick = () => vi.advanceTimersByTimeAsync(0)

function history(start: number, end: number): PeerPage {
  return {
    session: idle,
    seq: end,
    before: start > 0 ? `item-${start}` : null,
    messages: Array.from({ length: end - start }, (_, offset) => ({
      id: `item-${start + offset}`,
      role: 'assistant',
      text: `历史 ${start + offset}`,
      createdAt: start + offset,
    })),
  }
}

function fixture(hosts: PeerHost[] = [phone]) {
  let emit!: (change: PeerChange) => void
  const off = vi.fn()
  const bridge = {
    peerHosts: vi.fn<PeerBridge['peerHosts']>().mockResolvedValue(hosts),
    peerList: vi.fn<PeerBridge['peerList']>().mockResolvedValue([session, second]),
    peerCreate: vi.fn<NonNullable<PeerBridge['peerCreate']>>().mockResolvedValue('next'),
    peerRead: vi.fn<PeerBridge['peerRead']>(async (host, id) =>
      page(`${host}/${id}`, 0, id === 'next' ? second : session),
    ),
    peerSend: vi.fn<PeerBridge['peerSend']>().mockResolvedValue(undefined),
    peerStop: vi.fn<PeerBridge['peerStop']>().mockResolvedValue(undefined),
    peerUnwatch: vi.fn<PeerBridge['peerUnwatch']>().mockResolvedValue(undefined),
    onPeerChange(callback) {
      emit = callback
      return off
    },
  } satisfies PeerBridge
  const browser = createPeerBrowser(bridge)
  const close = browser.connect()
  const html = () =>
    renderToStaticMarkup(
      <I18nProvider>
        <PeerPanel browser={browser} onPair={() => undefined} />
      </I18nProvider>,
    )
  return { browser, bridge, emit, off, close, html }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('桌面设备会话', () => {
  it('没有 bridge 或旧版接口时仍能返回本机', () => {
    expect(supportsPeers({ peerHosts: async () => [] })).toBe(false)
    const html = renderToStaticMarkup(
      <I18nProvider>
        <PeerSessionsPage />
      </I18nProvider>,
    )
    expect(html).toContain('当前环境不支持设备会话')
    expect(html).toContain('返回本机')
  })

  it('空设备、待授权、离线有明确状态，不能对未列出的设备发请求', async () => {
    const { browser, bridge, html } = fixture([])
    expect(html()).toContain('正在加载')
    await tick()
    expect(html()).toContain('配对与管理')
    expect(html()).toContain('暂无可用手机')
    browser.selectHost('unknown')
    bridge.peerHosts.mockResolvedValueOnce([{ ...phone, access: 'off' }])
    await browser.refresh()
    expect(html()).toContain('待授权')
    expect(html()).toContain('更新手机应用')
    bridge.peerHosts.mockResolvedValueOnce([{ ...phone, online: false }])
    await browser.refresh()
    expect(html()).toContain('手机离线')
    expect(bridge.peerList).not.toHaveBeenCalled()
  })

  it('只读时不提供操作，手机返回的 Markdown 和 HTML 不能变成本地动作', async () => {
    const { browser, bridge, html } = fixture([{ ...phone, access: 'view' }])
    await tick()
    bridge.peerRead.mockResolvedValueOnce(page('[打开](file:///private/example) <img src="bad">'))
    browser.selectSession('first')
    await tick()
    const content = html()
    expect(content).toContain('只读会话')
    expect(content).toContain('[打开](file:///private/example) &lt;img')
    expect(content).not.toMatch(/<textarea|停止运行|新建会话|<a |<img|data-path/)
    await browser.createSession()
    expect(bridge.peerCreate).not.toHaveBeenCalled()
    expect(await browser.act('send', 'hello')).toBe(false)
    expect(await browser.act('stop')).toBe(false)
    expect(bridge.peerSend).not.toHaveBeenCalled()
    expect(bridge.peerStop).not.toHaveBeenCalled()
  })

  it('同名会话按 ID 稳定区分，列表重排不改变选中项', async () => {
    const { browser, bridge, html } = fixture()
    const duplicate = { ...second, title: session.title }
    bridge.peerList.mockResolvedValueOnce([session, duplicate])
    await tick()
    expect(html()).toContain('任务 · 1')
    expect(html()).toContain('任务 · 2')
    browser.selectSession('first')
    await tick()
    bridge.peerList.mockResolvedValueOnce([duplicate, session])
    await browser.refresh()
    await tick()
    expect(html()).toMatch(/aria-current="true"[^>]*><span[^>]*>任务 · 1/)
  })

  it('其他手机撤销不能丢掉正在刷新的本机权限降级，迟到结果也不能恢复已撤销的设备', async () => {
    const { browser, bridge, emit } = fixture([phone, other])
    await tick()
    browser.selectSession('first')
    await tick()
    bridge.peerHosts.mockResolvedValueOnce([{ ...phone, access: 'view' }, other])
    const refresh = browser.refresh()
    emit({ hostId: other.id, revoked: true })
    await refresh
    expect(browser.snapshot().hosts).toEqual([{ ...phone, access: 'view' }])
    expect(await browser.act('stop')).toBe(false)
  })

  it('运行中可编辑草稿但不能发送，仍能停止当前轮次，结束后可发送', async () => {
    const { browser, bridge, html } = fixture()
    await tick()
    browser.selectSession('first')
    await tick()
    expect(html()).toContain('可以继续编辑草稿')
    expect(html()).not.toMatch(/<textarea[^>]*(readonly|disabled)/i)
    expect(html()).toContain('停止运行')
    expect(await browser.act('send', '生成中再发')).toBe(false)
    expect(bridge.peerSend).not.toHaveBeenCalled()
    expect(browser.snapshot().actionError).toBeNull()
    await browser.act('stop')
    expect(bridge.peerStop).toHaveBeenCalledWith('phone', 'first', 'turn')
    bridge.peerRead.mockResolvedValueOnce(page('done', 1, idle))
    await vi.advanceTimersByTimeAsync(300)
    expect(await browser.act('stop')).toBe(false)
    expect(html()).not.toContain('停止运行')
    expect(html()).not.toContain('可以继续编辑草稿')
    expect(bridge.peerStop).toHaveBeenCalledTimes(1)
    expect(await browser.act('send', '   ')).toBe(false)
    await browser.act('send', 'hello')
    await browser.act('send', 'hello')
    expect(bridge.peerSend).toHaveBeenCalledWith('phone', 'first', 'hello', expect.any(String))
    expect(new Set(bridge.peerSend.mock.calls.map(call => call[3])).size).toBe(2)
    bridge.peerSend.mockRejectedValueOnce(new Error('failed'))
    expect(await browser.act('send', 'retry')).toBe(false)
    expect(html()).toContain('发送失败')
  })

  it('按 UTF-8 字节校验中文、表情和空白，超限明确提示，恰好 64 KiB 原样发送', async () => {
    const { browser, bridge, html } = fixture()
    await tick()
    bridge.peerRead.mockResolvedValueOnce(page('done', 1, idle))
    browser.selectSession('first')
    await tick()
    const limit = '界'.repeat(21844) + '🌠'
    for (const text of ['界'.repeat(21846), limit + ' ', '🌠'.repeat(16385)]) {
      expect(await browser.act('send', text)).toBe(false)
      expect(html()).toContain('消息超过 64 KiB（UTF-8），请缩短后再发送。')
    }
    expect(bridge.peerSend).not.toHaveBeenCalled()
    expect(await browser.act('send', limit)).toBe(true)
    expect(bridge.peerSend).toHaveBeenCalledWith('phone', 'first', limit, expect.any(String))
    expect(html()).not.toContain('消息超过')
  })

  it('同名手机按 ID 切换，同名会话 ID 不串内容，离开时退订并取消延时刷新', async () => {
    const { browser, bridge, emit, html, close, off } = fixture([phone, other])
    await tick()
    expect(html()).toContain('手机 · 1')
    let finish!: (result: PeerPage) => void
    bridge.peerRead.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      }),
    )
    browser.selectSession('first')
    browser.selectHost('second')
    await tick()
    expect(html()).toContain('手机 · 2')
    browser.selectSession('first')
    finish(page('旧手机内容'))
    await tick()
    expect(html()).toContain('second/first')
    expect(html()).not.toContain('旧手机内容')
    browser.selectSession('next')
    await tick()
    expect(html()).toContain('second/next')
    expect(html()).not.toContain('second/first')
    emit({ hostId: 'second', sessionId: 'next' })
    close()
    await vi.advanceTimersByTimeAsync(400)
    expect(bridge.peerUnwatch.mock.calls).toEqual([
      ['phone', 'first'],
      ['second', 'first'],
      ['second', 'next'],
    ])
    expect(bridge.peerRead).toHaveBeenCalledTimes(3)
    expect(off).toHaveBeenCalledOnce()
    expect(browser.snapshot().page).toBeNull()
  })

  it('限频拉取尾页，与并发翻页按消息 ID 合并，旧 seq 不覆盖新内容', async () => {
    const { browser, bridge, emit } = fixture()
    await tick()
    browser.selectSession('first')
    await tick()
    let finish!: (result: PeerPage) => void
    bridge.peerRead.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      }),
    )
    const older = browser.loadOlder()
    expect(bridge.peerRead).toHaveBeenLastCalledWith('phone', 'first', 'cursor')
    bridge.peerRead.mockResolvedValueOnce(page('增量', 4))
    const change = { hostId: 'phone', sessionId: 'first' }
    for (let index = 0; index < 15; index++) emit(change)
    await vi.advanceTimersByTimeAsync(300)
    expect(bridge.peerRead).toHaveBeenCalledTimes(3)
    const previous = page('旧回复')
    previous.messages.unshift({ id: 'old', role: 'user', text: '历史', createdAt: 500 })
    finish({ ...previous, before: null })
    await older
    bridge.peerRead.mockResolvedValueOnce(page('过期', 3))
    emit(change)
    await vi.advanceTimersByTimeAsync(300)
    const merged = browser.snapshot().page
    expect(merged?.seq).toBe(4)
    expect(merged?.before).toBeNull()
    expect(merged?.messages.map(row => row.text)).toEqual(['历史', '增量'])
  })

  it('缓存 42 条后离线新增 41 条，无重叠的尾页保留新游标，可连续翻回全部 83 条', async () => {
    const { browser, bridge, emit, html } = fixture()
    await tick()
    bridge.peerRead.mockResolvedValueOnce(history(2, 42)).mockResolvedValueOnce(history(0, 2))
    browser.selectSession('first')
    await tick()
    await browser.loadOlder()
    expect(browser.snapshot().page?.messages).toEqual(history(0, 42).messages)
    emit({ hostId: phone.id, offline: true })
    bridge.peerRead.mockResolvedValueOnce(history(2, 42))
    emit({ hostId: phone.id })
    await tick()
    expect(browser.snapshot().page?.messages).toEqual(history(0, 42).messages)
    emit({ hostId: phone.id, offline: true })
    bridge.peerRead.mockResolvedValueOnce(history(43, 83))
    emit({ hostId: phone.id })
    await tick()
    expect(browser.snapshot().page).toEqual(history(43, 83))
    expect(html()).toContain('加载更早的消息')
    bridge.peerRead.mockResolvedValueOnce(history(3, 43)).mockResolvedValueOnce(history(0, 3))
    await browser.loadOlder()
    expect(bridge.peerRead).toHaveBeenLastCalledWith('phone', 'first', 'item-43')
    await browser.loadOlder()
    expect(bridge.peerRead).toHaveBeenLastCalledWith('phone', 'first', 'item-3')
    expect(browser.snapshot().page).toEqual(history(0, 83))
  })

  it.each(['成功', '失败'])('不连续尾页替换期间，先前翻页迟到的%s结果不干扰新游标', async outcome => {
    const { browser, bridge, emit } = fixture()
    await tick()
    bridge.peerRead.mockResolvedValueOnce(history(2, 42))
    browser.selectSession('first')
    await tick()
    let finishOld!: () => void
    let finishNew!: (result: PeerPage) => void
    bridge.peerRead.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        finishOld = () => (outcome === '成功' ? resolve(history(0, 2)) : reject(new Error('expired')))
      }),
    )
    const stale = browser.loadOlder()
    bridge.peerRead.mockResolvedValueOnce(history(43, 83))
    emit({ hostId: phone.id, sessionId: session.id })
    await vi.advanceTimersByTimeAsync(300)
    bridge.peerRead.mockReturnValueOnce(
      new Promise(resolve => {
        finishNew = resolve
      }),
    )
    const current = browser.loadOlder()
    finishOld()
    await stale
    expect(browser.snapshot()).toMatchObject({ loadingOlder: true, olderFailed: false, page: history(43, 83) })
    finishNew(history(3, 43))
    await current
    expect(browser.snapshot().page).toEqual(history(3, 83))
  })

  it('权限变更重新读取目录，撤销立即清空，迟到的目录和消息都不能恢复内容', async () => {
    const { browser, bridge, emit, html } = fixture()
    await tick()
    browser.selectSession('first')
    await tick()
    bridge.peerHosts.mockResolvedValueOnce([{ ...phone, access: 'view' }])
    emit({ hostId: 'phone', sessionId: '' })
    await tick()
    expect(html()).toContain('只读会话')
    expect(html()).toContain('phone/first')
    const pending = browser.refresh()
    void browser.loadOlder()
    emit({ hostId: 'phone', revoked: true })
    expect(html()).not.toContain('phone/first')
    expect(html()).toContain('已清除会话内容')
    await pending
    expect(bridge.peerUnwatch).toHaveBeenCalledWith('phone', 'first')
    expect(browser.snapshot()).toMatchObject({ hosts: [], host: null, sessions: null, page: null, sessionId: null })
  })

  it('空目录可新建，会显示目标手机，防止重复点击，重新拉取目录后打开新会话', async () => {
    const { browser, bridge, html } = fixture()
    bridge.peerList.mockResolvedValueOnce([])
    await tick()
    expect(html()).toContain('将在手机「手机」上新建会话')
    const pending = browser.createSession()
    expect(html()).toContain('正在新建')
    await browser.createSession()
    await pending
    expect(bridge.peerCreate.mock.calls).toEqual([['phone']])
    expect(bridge.peerList).toHaveBeenCalledTimes(2)
    expect(bridge.peerRead).toHaveBeenCalledWith('phone', 'next')
    expect(html()).toContain('phone/next')
  })

  it('未配置模型、刷新后缺少已创建会话均给出明确提示', async () => {
    const { browser, bridge, html } = fixture()
    await tick()
    bridge.peerCreate.mockRejectedValueOnce(new Error('PEER_NOT_CONFIGURED'))
    await browser.createSession()
    expect(html()).toContain('请先在所选手机上配置聊天模型')
    bridge.peerList.mockResolvedValueOnce([session])
    await browser.createSession()
    expect(html()).toContain('手机已新建会话')
    expect(bridge.peerRead).not.toHaveBeenCalled()
  })

  it('创建请求跨越切换、断线或撤销时不抢占当前设备和会话', async () => {
    const { browser, bridge, emit } = fixture([phone, other])
    await tick()
    const pending = browser.createSession()
    browser.selectHost(other.id)
    browser.selectHost(phone.id)
    await pending
    await tick()
    expect(browser.snapshot().sessionId).toBeNull()
    const switching = browser.createSession()
    browser.selectSession('first')
    await switching
    expect(browser.snapshot().sessionId).toBe('first')
    const disconnected = browser.createSession()
    emit({ hostId: phone.id, offline: true })
    await disconnected
    expect(browser.snapshot()).toMatchObject({ creating: null, cached: true, sessionId: 'first' })
    emit({ hostId: phone.id, revoked: true })
    expect(browser.snapshot().page).toBeNull()
    expect(bridge.peerRead).toHaveBeenCalledTimes(1)
  })

  it('断线仅保留已打开的页和更新时间，禁止操作、加载和迟到回包，重连确认目录后自动重读', async () => {
    const { browser, bridge, emit, html } = fixture()
    await tick()
    browser.selectSession('first')
    await tick()
    bridge.peerRead.mockResolvedValueOnce(page('断线前发出的迟到回包'))
    const pending = browser.loadOlder()
    emit({ hostId: phone.id, offline: true })
    await pending
    const content = html()
    expect(content).toContain('手机离线 · 只读缓存 · 会话更新于')
    expect(content).toContain('phone/first')
    expect(content).not.toMatch(/<textarea|停止运行|新建会话|加载更早|迟到回包|其他任务/)
    expect(browser.snapshot().sessions).toBeNull()
    expect(bridge.peerUnwatch).toHaveBeenCalledWith('phone', 'first')
    expect(await browser.act('send', 'hello')).toBe(false)
    expect(await browser.act('stop')).toBe(false)
    await browser.createSession()
    await browser.loadOlder()
    emit({ hostId: phone.id, sessionId: 'first' })
    await vi.advanceTimersByTimeAsync(500)
    expect(bridge.peerCreate).not.toHaveBeenCalled()
    expect(bridge.peerRead).toHaveBeenCalledTimes(2)
    expect(bridge.peerList).toHaveBeenCalledTimes(1)
    bridge.peerRead.mockResolvedValueOnce(page('重连后的输出', 1))
    emit({ hostId: phone.id })
    await tick()
    expect(bridge.peerRead).toHaveBeenCalledTimes(3)
    expect(html()).toContain('重连后的输出')
    expect(html()).toContain('<textarea')
    expect(html()).not.toContain('只读缓存')
  })

  it('离线查询失败不会串入其他手机，重新授权前只读，撤销后即使刷新返回也清除', async () => {
    const { browser, bridge, emit, html } = fixture([phone, other])
    await tick()
    browser.selectSession('first')
    await tick()
    bridge.peerHosts.mockResolvedValueOnce([{ ...phone, online: false, access: 'view' }, other])
    await browser.refresh()
    bridge.peerHosts.mockRejectedValueOnce(new Error('unavailable'))
    await browser.refresh()
    expect(html()).toContain('phone/first')
    expect(html()).toContain('只读缓存')
    expect(html()).not.toContain('<textarea')
    const refresh = browser.refresh()
    emit({ hostId: phone.id, revoked: true })
    await refresh
    expect(browser.snapshot()).toMatchObject({ page: null, sessions: null, host: null, cached: false })
    expect(html()).not.toContain('phone/first')
  })

  it('在线重读完成前继续只读，期间撤销则丢弃重连结果', async () => {
    const { browser, bridge, emit, html } = fixture()
    await tick()
    browser.selectSession('first')
    await tick()
    emit({ hostId: phone.id, offline: true })
    let finish!: (result: PeerPage) => void
    bridge.peerRead.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      }),
    )
    emit({ hostId: phone.id })
    await tick()
    expect(html()).toContain('尚未同步 · 只读缓存')
    expect(html()).not.toMatch(/新建会话|停止运行|<textarea|加载更早/)
    await browser.createSession()
    await browser.loadOlder()
    expect(bridge.peerCreate).not.toHaveBeenCalled()
    expect(bridge.peerRead).toHaveBeenCalledTimes(2)
    emit({ hostId: phone.id, revoked: true })
    finish(page('不再有效', 10))
    await tick()
    expect(browser.snapshot().page).toBeNull()
    expect(html()).not.toMatch(/不再有效|phone\/first/)
  })

  it('离线后换机、返回、关闭页面均不保留上台手机的内容', async () => {
    const { browser, emit, html, close } = fixture([phone, other])
    await tick()
    browser.selectSession('first')
    await tick()
    emit({ hostId: phone.id, offline: true })
    browser.selectHost(other.id)
    await tick()
    expect(html()).not.toContain('phone/first')
    browser.selectSession('first')
    await tick()
    expect(html()).toContain('second/first')
    browser.selectHost(phone.id)
    expect(html()).toContain('手机离线')
    expect(browser.snapshot().page).toBeNull()
    browser.selectHost(other.id)
    await tick()
    browser.selectSession('first')
    await tick()
    emit({ hostId: other.id, offline: true })
    close()
    expect(browser.snapshot()).toMatchObject({ cached: false, page: null, host: null })
  })

  it('取消配对或重连后目录移除原会话时清除缓存', async () => {
    const { browser, bridge, emit } = fixture()
    await tick()
    browser.selectSession('first')
    await tick()
    emit({ hostId: phone.id, offline: true })
    bridge.peerList.mockResolvedValueOnce([second])
    await browser.refresh()
    await tick()
    expect(browser.snapshot().page).toBeNull()
    browser.selectSession('next')
    await tick()
    bridge.peerHosts.mockResolvedValueOnce([])
    await browser.refresh()
    expect(browser.snapshot()).toMatchObject({ page: null, sessionId: null, sessions: null })
  })

  it('设备、目录、历史的加载失败与空列表均有可见提示', async () => {
    const { browser, bridge, html } = fixture()
    await tick()
    bridge.peerHosts.mockRejectedValueOnce(new Error())
    await browser.refresh()
    expect(html()).toContain('无法读取设备')
    bridge.peerList.mockRejectedValueOnce(new Error())
    await browser.refresh()
    await tick()
    expect(html()).toContain('无法读取会话列表')
    bridge.peerList.mockResolvedValueOnce([])
    await browser.refresh()
    await tick()
    expect(html()).toContain('还没有会话')
    await browser.refresh()
    await tick()
    bridge.peerRead.mockRejectedValueOnce(new Error())
    browser.selectSession('first')
    await tick()
    expect(html()).toContain('无法更新会话')
  })
})
