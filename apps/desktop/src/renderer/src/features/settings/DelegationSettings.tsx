import { useState } from 'react'
import { ChevronDown, Pencil, Plus, RefreshCw, SlidersHorizontal, Trash2, Workflow } from 'lucide-react'
import { ENGINES, resolveModelCapabilities } from '@pixelsky/protocol'
import { MAX_TEMPLATES, sourceDetail } from '@/features/delegation/delegation'
import { useCapabilityText } from '@/features/delegation/i18n/capabilities'
import { TemplateCapabilities } from '@/features/delegation/TemplateCapabilities'
import { LimitsEditor, TemplateEditor } from '@/features/delegation/TemplateEditor'
import { delegationBridge, useDelegationData, useDelegationText } from '@/features/delegation/useDelegation'
import { tr } from '@/i18n/core'
import { Button, cn, EngineIcon, IconButton, Select, Switch } from '@/ui'
import { ConfirmDialog } from '@/ui/ConfirmDialog'
import {
  sameTarget,
  type DelegationBridge,
  type DelegationSettings as Settings,
  type DelegationTemplate,
} from '../../../../shared/types/delegation'

type Dialog =
  | { kind: 'template'; template?: DelegationTemplate }
  | { kind: 'delete'; template: DelegationTemplate }
  | { kind: 'limits'; initial: Settings }

const readSettings = (bridge: DelegationBridge) => bridge.get()
const readCatalog = async (bridge: DelegationBridge) =>
  (await bridge.catalog()).filter(option => resolveModelCapabilities(option).delegationTarget)

export function DelegationSettings() {
  const text = useDelegationText()
  const bridge = delegationBridge()
  const [open, setOpen] = useState(false)
  if (!bridge?.get || !bridge.set || !bridge.catalog) return null
  return (
    <section className="mt-5 rounded-xl bg-surface shadow-sm">
      <h4 data-setting-title={text('title')}>
        <button
          type="button"
          aria-expanded={open}
          className="flex w-full items-center gap-2.5 rounded-xl px-4 py-3 text-left text-ui font-semibold text-fg hover:bg-hover"
          onClick={() => setOpen(!open)}
        >
          <Workflow size={16} strokeWidth={1.75} className="shrink-0 text-accent-fg" />
          {text('title')}
          <span className="hidden truncate text-meta font-normal text-fg-muted @lg:block">{text('subtitle')}</span>
          <ChevronDown size={15} className={cn('ml-auto shrink-0 text-fg-muted', open && 'rotate-180')} />
        </button>
      </h4>
      {open && <DelegationSettingsBody bridge={bridge} />}
    </section>
  )
}

export function DelegationSettingsBody({ bridge }: { bridge: DelegationBridge }) {
  const text = useDelegationText()
  const capability = useCapabilityText()
  const { value: settings, failed, loading, refresh, write } = useDelegationData(bridge, readSettings)
  const models = useDelegationData(bridge, readCatalog, false)
  const catalog = models.failed ? undefined : models.value
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [busy, setBusy] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const show = (next: Dialog | null) => {
    setSaveFailed(false)
    setDialog(next)
  }
  const retry = {
    label: tr('channels.task.retry'),
    onClick: () => {
      setSaveFailed(false)
      void refresh()
    },
  }
  const retryButton = (
    <Button variant="ghost" icon={RefreshCw} className="h-7 text-meta" disabled={loading} onClick={retry.onClick}>
      {retry.label}
    </Button>
  )
  if (!settings) {
    return (
      <div role="status" className="flex items-center gap-2 px-4 pb-3 text-meta text-fg-muted">
        {failed ? text('loadFailed') : tr('session.live.SessionStrips.loading')}
        {failed && retryButton}
      </div>
    )
  }

  const { codexDispatch = 'gateway', templates, maxConcurrent, timeoutMinutes } = settings
  const allDisabled = templates.length > 0 && !templates.some(template => template.enabled)
  const dispatchHint =
    codexDispatch === 'off'
      ? text('keepNative')
      : allDisabled
        ? text('allDisabled')
        : `${text('managed')} ${text(templates.length ? 'savedTemplates' : 'temporaryTemplate')}`
  const full = templates.length >= MAX_TEMPLATES
  const save = async (patch: Partial<Settings>) => {
    if (busy || failed) return
    setBusy(true)
    setSaveFailed(false)
    try {
      await write(() => bridge.set({ ...settings, ...patch }))
      setDialog(null)
    } catch {
      await refresh()
      setSaveFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const editing = dialog?.kind === 'template' && dialog.template
  const blocked = editing
    ? templates.some(item => item.id === editing.id)
      ? null
      : text('removed')
    : full
      ? text('full')
      : null
  const controls = {
    busy: busy || (failed && loading),
    error: failed ? text('loadFailed') : saveFailed ? text('saveFailed') : null,
    // 两个编辑器都会转交给 ConfirmDialog，重试时保留当前表单和草稿。
    hideConfirm: failed,
    extra: failed ? retry : undefined,
    onCancel: () => show(null),
  }
  return (
    <div className="@container px-4 pb-4 text-meta text-fg-secondary">
      <p className="leading-relaxed">{text('intro')}</p>
      <p className="mt-1 leading-relaxed text-fg-muted">{capability('scope')}</p>
      <p className="mt-1 leading-relaxed text-fg-muted">{capability('approval')}</p>
      <div className="mt-3 rounded-lg bg-subtle px-3 py-2.5">
        <div className="flex flex-col gap-1.5 @md:flex-row @md:items-center @md:justify-between">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-ui font-medium text-fg">{text('dispatchScope')}</span>
            <span className="text-label text-fg-muted">{text('nextTurn')}</span>
          </div>
          <Select<NonNullable<Settings['codexDispatch']>>
            label={text('dispatchScope')}
            className="w-full @md:w-56 @md:shrink-0"
            fitContent
            value={codexDispatch}
            options={[
              { value: 'gateway', label: text('dispatchGateway') },
              { value: 'all', label: text('dispatchAll') },
              { value: 'off', label: text('dispatchOff') },
            ]}
            disabled={busy || failed}
            onChange={codexDispatch => save({ codexDispatch })}
          />
        </div>
        <p className="mt-1.5 leading-relaxed text-fg-muted" aria-live="polite">
          {dispatchHint}
        </p>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <Button
          variant="subtle"
          icon={SlidersHorizontal}
          className="text-meta"
          onClick={() => show({ kind: 'limits', initial: settings })}
          disabled={busy || failed}
        >
          {text('parallel')} {maxConcurrent} · {text('timeout')} {tr('subagentRoute.minutes', { n: timeoutMinutes })}
        </Button>
        <div className="flex items-center gap-2">
          <span className="text-label text-fg-muted tabular-nums">
            {tr('subagentRoute.count', { n: templates.length, max: MAX_TEMPLATES })}
          </span>
          <IconButton
            icon={RefreshCw}
            label={text('refresh')}
            disabled={busy || models.loading}
            onClick={models.refresh}
          />
          <Button
            icon={Plus}
            disabled={busy || failed || full || models.loading || !catalog?.length}
            onClick={() => show({ kind: 'template' })}
          >
            {tr('channels.template.new')}
          </Button>
        </div>
      </div>
      {(failed ? !dialog : models.loading || !catalog?.length) && (
        <div role="status" className="mt-2 flex items-center gap-2 text-fg-muted">
          {failed
            ? text('loadFailed')
            : models.loading
              ? tr('session.live.SessionStrips.loading')
              : !catalog
                ? text('catalogFailed')
                : text('noModels')}
          {failed && retryButton}
        </div>
      )}
      {saveFailed && !failed && !dialog && (
        <p role="alert" className="mt-2 text-danger">
          {text('saveFailed')}
        </p>
      )}
      {templates.length === 0 && !!catalog?.length && <p className="mt-3 text-fg-muted">{text('empty')}</p>}
      {!!templates.length && !!catalog?.length && (
        <p className="mt-3 text-label text-fg-muted">{capability('estimate')}</p>
      )}
      {templates.map(template => {
        const option = catalog?.find(candidate => sameTarget(candidate, template))
        const source = option?.label || sourceDetail(template.source, text('self'))
        const route = `${ENGINES[template.engine].name} · ${source} · ${template.model}`
        return (
          <div
            key={template.id}
            className="mt-3 grid grid-cols-[auto_minmax(0,1fr)_auto_auto_auto] items-center gap-x-2 border-t border-line-subtle pt-3 @sm:flex"
          >
            <EngineIcon engine={template.engine} size={18} />
            <div className="contents min-w-0 flex-1 @sm:block">
              <div className="flex flex-wrap items-center gap-x-2">
                <span
                  title={template.description}
                  className={cn('truncate text-ui font-medium', template.enabled ? 'text-fg' : 'text-fg-muted')}
                >
                  {template.name}
                </span>
                {catalog && !option && <span className="shrink-0 text-label text-warn-fg">{text('unavailable')}</span>}
                {!template.enabled && <span className="text-label text-fg-muted">{capability('disabled')}</span>}
              </div>
              <div className="col-start-2 col-end-6 row-start-2 min-w-0">
                <p title={route} className="truncate text-label text-fg-muted">
                  {route}
                </p>
                {option && (
                  <div className={cn('mt-1', !template.enabled && 'text-fg-muted')}>
                    <TemplateCapabilities option={option} />
                  </div>
                )}
              </div>
            </div>
            <Switch
              size="sm"
              label={`${text('enable')} · ${template.name}`}
              checked={template.enabled}
              disabled={busy || failed || (!template.enabled && !option)}
              onChange={enabled =>
                void save({ templates: templates.map(item => (item.id === template.id ? { ...item, enabled } : item)) })
              }
            />
            <IconButton
              icon={Pencil}
              label={`${text('edit')} · ${template.name}`}
              disabled={busy || failed}
              onClick={() => show({ kind: 'template', template })}
            />
            <IconButton
              icon={Trash2}
              label={`${tr('subagentRoute.delete')} · ${template.name}`}
              disabled={busy || failed}
              onClick={() => show({ kind: 'delete', template })}
            />
          </div>
        )
      })}
      {dialog?.kind === 'template' && (
        <TemplateEditor
          {...controls}
          initial={dialog.template}
          blocked={failed ? text('loadFailed') : !catalog ? text('catalogFailed') : blocked}
          catalog={catalog ?? []}
          onSave={next =>
            void save({
              templates: editing
                ? templates.map(item => (item.id === next.id ? { ...next, enabled: item.enabled } : item))
                : [...templates, next],
            })
          }
        />
      )}
      {dialog?.kind === 'limits' && <LimitsEditor {...controls} initial={dialog.initial} onSave={save} />}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          {...controls}
          danger
          title={tr('channels.template.deleteTitle', { name: dialog.template.name })}
          description={dialog.template.description}
          confirmLabel={tr('subagentRoute.delete')}
          cancelLabel={tr('subagentRoute.cancel')}
          confirmDisabled={failed}
          onConfirm={() => void save({ templates: templates.filter(item => item.id !== dialog.template.id) })}
        />
      )}
    </div>
  )
}
