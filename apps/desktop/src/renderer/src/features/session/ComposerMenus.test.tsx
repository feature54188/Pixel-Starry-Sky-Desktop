import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactNode } from 'react'
import { I18nProvider } from '@/i18n/I18nProvider'
import { setCurrentLocale, tr } from '@/i18n/core'
vi.mock('@/features/engine', () => import('../engine/labels'))
import { PERMISSION_INFO } from '@/features/engine'
import { PermissionMenu } from './ComposerMenus'

afterEach(() => {
  vi.unstubAllGlobals()
  setCurrentLocale('zh-CN')
})

function renderMenu(ui: ReactNode): string {
  vi.stubGlobal('localStorage', { getItem: () => 'zh-CN', setItem: () => undefined })
  setCurrentLocale('zh-CN')
  return renderToStaticMarkup(<I18nProvider>{ui}</I18nProvider>)
}

function buttonAttribute(markup: string, name: string): string {
  const buttonStart = markup.indexOf('<button')
  const buttonEnd = markup.indexOf('>', buttonStart)
  const prefix = `${name}="`
  const attributeStart = markup.indexOf(prefix, buttonStart)
  if (buttonStart < 0 || buttonEnd < 0 || attributeStart < 0 || attributeStart > buttonEnd) {
    throw new Error(`Missing ${name} on permission button`)
  }
  const valueStart = attributeStart + prefix.length
  return markup
    .slice(valueStart, markup.indexOf('"', valueStart))
    .split('&quot;')
    .join('"')
    .split('&#x27;')
    .join("'")
    .split('&lt;')
    .join('<')
    .split('&gt;')
    .join('>')
    .split('&amp;')
    .join('&')
}

describe('PermissionMenu server rendering', () => {
  const modes = ['ask', 'edits', 'full', 'auto', 'plan'] as const

  it('普通会话显示权限档位，不显示跟随状态', () => {
    const markup = renderMenu(<PermissionMenu mode="ask" modes={[...modes]} onSelect={() => undefined} />)
    const title = buttonAttribute(markup, 'title')
    expect(title).toBe(buttonAttribute(markup, 'aria-label'))
    expect(title).toContain(PERMISSION_INFO.ask.label)
    expect(title).not.toContain(tr('session.ComposerMenus.followingParent'))
    expect(title).not.toContain(tr('session.ComposerMenus.independent'))
  })

  it('旧子会话显示独立状态，新子会话显示跟随状态', () => {
    const independent = renderMenu(
      <PermissionMenu
        mode="ask"
        modes={[...modes]}
        onSelect={() => undefined}
        delegation={{ sessionId: 'child', following: false, parentMode: 'edits', follow: () => undefined }}
      />,
    )
    const following = renderMenu(
      <PermissionMenu
        mode="edits"
        modes={[...modes]}
        onSelect={() => undefined}
        delegation={{ sessionId: 'child', following: true, parentMode: 'edits', follow: () => undefined }}
      />,
    )
    const independentTitle = buttonAttribute(independent, 'title')
    const followingTitle = buttonAttribute(following, 'title')

    expect(independentTitle).toBe(buttonAttribute(independent, 'aria-label'))
    expect(independentTitle).toContain(PERMISSION_INFO.ask.label)
    expect(independentTitle).toContain(tr('session.ComposerMenus.independent'))
    expect(followingTitle).toBe(buttonAttribute(following, 'aria-label'))
    expect(followingTitle).toContain(PERMISSION_INFO.edits.label)
    expect(followingTitle).toContain(tr('session.ComposerMenus.followingParent'))
  })

  it('计划模式显示计划状态并保留原权限档位', () => {
    const markup = renderMenu(
      <PermissionMenu
        mode="edits"
        modes={[...modes]}
        onSelect={() => undefined}
        planning
        onPlanning={() => undefined}
      />,
    )
    const title = buttonAttribute(markup, 'title')

    expect(title).toBe(buttonAttribute(markup, 'aria-label'))
    expect(title).toContain(PERMISSION_INFO.edits.label)
    expect(markup).toContain('data-plan-chip')
    expect(markup).toContain(tr('planMode.chip'))
  })
})
