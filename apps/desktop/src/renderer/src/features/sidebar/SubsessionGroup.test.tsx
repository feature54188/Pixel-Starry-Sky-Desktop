import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { I18nProvider } from '@/i18n/I18nProvider'
import type { Session } from '@/data'
import { SubsessionGroup } from './SubsessionGroup'

const html = (sessions: Session[]): string =>
  renderToStaticMarkup(
    <I18nProvider>
      <SubsessionGroup
        parentId="parent"
        sessions={sessions}
        renderSession={session => <div key={session.id} data-child-session={session.id} />}
      />
    </I18nProvider>,
  )

const child = (id: string, taskState: Session['taskState']): Session => ({
  id,
  title: id,
  status: taskState && taskState !== 'idle' ? 'running' : 'idle',
  taskState,
})

describe('子任务折叠组', () => {
  it('活动子项默认展开，结束子项留在默认收起的历史区', () => {
    const out = html([child('waiting', 'waiting'), child('starting', 'starting'), child('ended', 'idle')])
    expect(out).toContain('data-subsession-toggle')
    expect(out).toContain('aria-expanded="true"')
    expect(out).toContain('data-child-session="waiting"')
    expect(out).toContain('data-child-session="starting"')
    expect(out).not.toContain('data-child-session="ended"')
    expect(out).toContain('data-subsession-ended-toggle')
    expect(out).not.toContain('data-subsession-ended-list')
  })

  it('全结束时父组默认收起', () => {
    const out = html([child('ended', 'idle')])
    expect(out).toContain('aria-expanded="false"')
    expect(out).not.toContain('data-child-session="ended"')
  })
})
