import { useState } from 'react'
import { ENGINES } from '@pixelsky/protocol'
import { useUnsavedCheck } from '@/features/settings/unsavedEdits'
import { tr } from '@/i18n/core'
import { Select } from '@/ui'
import { ConfirmDialog } from '@/ui/ConfirmDialog'
import type {
  DelegationEngine,
  DelegationOption,
  DelegationSettings,
  DelegationTemplate,
} from '../../../../shared/types/delegation'
import { choicesFor, MAX_DESCRIPTION, MAX_NAME, sourceDetail, sourceKey, validLimits } from './delegation'
import { TemplateCapabilities } from './TemplateCapabilities'
import { useDelegationText } from './useDelegation'

const field = 'grid min-w-0 gap-1.5 text-meta font-medium text-fg-secondary'
const input =
  'w-full min-w-0 rounded-md border border-line bg-surface px-2.5 text-ui font-normal text-fg outline-none focus:border-accent-line'

interface EditorProps {
  busy: boolean
  error: string | null
  onCancel: () => void
}

export function TemplateEditor({
  initial,
  catalog,
  blocked,
  onSave,
  ...dialog
}: EditorProps & {
  initial?: DelegationTemplate
  catalog: DelegationOption[]
  blocked: string | null
  onSave: (template: DelegationTemplate) => void
}) {
  const text = useDelegationText()
  const [engine, setEngine] = useState<DelegationEngine | ''>(initial?.engine ?? '')
  const [sourceId, setSourceId] = useState(initial ? sourceKey(initial.source) : '')
  const [model, setModel] = useState(initial?.model ?? '')
  const [name, setName] = useState(initial?.name ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const { engines, sources, models, target, option } = choicesFor(catalog, engine, sourceId, model, text('self'))
  const dirty =
    engine !== (initial?.engine ?? '') ||
    sourceId !== (initial ? sourceKey(initial.source) : '') ||
    model !== (initial?.model ?? '') ||
    name !== (initial?.name ?? '') ||
    description !== (initial?.description ?? '')
  useUnsavedCheck(() => dirty)
  const invalid =
    !target || !name.trim() || !description.trim() || name.length > MAX_NAME || description.length > MAX_DESCRIPTION
  const missing =
    (engine && !engines.includes(engine)) ||
    (sourceId && !sources.some(source => source.value === sourceId)) ||
    (model && !target)
  return (
    <ConfirmDialog
      {...dialog}
      wide
      dirty={dirty}
      title={initial ? text('edit') : tr('channels.template.new')}
      error={blocked ?? dialog.error}
      confirmLabel={tr('subagentRoute.save')}
      cancelLabel={tr('subagentRoute.cancel')}
      confirmDisabled={invalid || !!blocked}
      onConfirm={() => {
        if (!target || invalid || blocked) return
        onSave({
          ...target,
          id: initial?.id ?? crypto.randomUUID(),
          name: name.trim(),
          description: description.trim(),
          enabled: initial?.enabled ?? true,
        })
      }}
      description={
        <div className="@container grid gap-4">
          <div className="grid gap-3 @sm:grid-cols-3">
            <div className={field}>
              {tr('channels.agent.engine')}
              <Select<DelegationEngine | ''>
                className="w-full font-normal"
                label={tr('channels.agent.engine')}
                value={engine}
                options={engines.map(value => ({ value, label: ENGINES[value].name }))}
                placeholder={engine ? ENGINES[engine].name : text('choose')}
                disabled={dialog.busy || !engines.length}
                onChange={next => {
                  setEngine(next)
                  setSourceId('')
                  setModel('')
                }}
              />
            </div>
            <div className={field}>
              {text('source')}
              <Select
                className="w-full font-normal"
                label={text('source')}
                value={sourceId}
                options={sources}
                placeholder={sourceId && initial ? sourceDetail(initial.source, text('self')) : text('choose')}
                disabled={dialog.busy || !sources.length}
                onChange={next => {
                  setSourceId(next)
                  setModel('')
                }}
              />
            </div>
            <div className={field}>
              {tr('subagentRoute.model')}
              <Select
                className="w-full font-normal"
                label={tr('subagentRoute.model')}
                value={model}
                options={models.map(value => ({ value, label: value }))}
                placeholder={model || text('choose')}
                disabled={dialog.busy || !models.length}
                onChange={setModel}
              />
            </div>
          </div>
          {option && <TemplateCapabilities option={option} details />}
          {missing && (
            <p role="alert" className="text-meta text-warn-fg">
              {text('reselect')}
            </p>
          )}
          <label className={field}>
            {tr('subagentRoute.field.name')}
            <input
              className={`${input} h-8`}
              value={name}
              disabled={dialog.busy}
              maxLength={MAX_NAME}
              placeholder={tr('subagentRoute.field.namePlaceholder')}
              onChange={event => setName(event.target.value)}
            />
          </label>
          <label className={field}>
            <span className="flex justify-between gap-2">
              {text('specialty')}
              <span className="font-normal text-fg-muted tabular-nums">
                {description.length} / {MAX_DESCRIPTION}
              </span>
            </span>
            <textarea
              rows={4}
              className={`${input} resize-y py-2`}
              value={description}
              disabled={dialog.busy}
              maxLength={MAX_DESCRIPTION}
              placeholder={tr('subagentRoute.field.descriptionPlaceholder')}
              onChange={event => setDescription(event.target.value)}
            />
          </label>
        </div>
      }
    />
  )
}

type Limits = Pick<DelegationSettings, 'maxConcurrent' | 'timeoutMinutes'>

export function LimitsEditor({
  initial,
  onSave,
  ...dialog
}: EditorProps & { initial: Limits; onSave: (limits: Limits) => void }) {
  const text = useDelegationText()
  const [parallel, setParallel] = useState(String(initial.maxConcurrent))
  const [minutes, setMinutes] = useState(String(initial.timeoutMinutes))
  const maxConcurrent = Number(parallel)
  const timeoutMinutes = Number(minutes)
  const valid = validLimits(maxConcurrent, timeoutMinutes)
  const dirty = maxConcurrent !== initial.maxConcurrent || timeoutMinutes !== initial.timeoutMinutes
  useUnsavedCheck(() => dirty)
  return (
    <ConfirmDialog
      {...dialog}
      dirty={dirty}
      title={text('limits')}
      focusInput
      error={valid ? dialog.error : text('integers')}
      confirmLabel={tr('subagentRoute.save')}
      cancelLabel={tr('subagentRoute.cancel')}
      confirmDisabled={!valid}
      onConfirm={() => valid && onSave({ maxConcurrent, timeoutMinutes })}
      description={
        <div className="grid grid-cols-2 gap-4">
          <label className={field}>
            {text('parallel')} · 1–8
            <input
              type="number"
              min={1}
              max={8}
              disabled={dialog.busy}
              value={parallel}
              onChange={event => setParallel(event.target.value)}
              className={`${input} h-8`}
            />
          </label>
          <label className={field}>
            {text('timeoutMinutes')} · 1–180
            <input
              type="number"
              min={1}
              max={180}
              disabled={dialog.busy}
              value={minutes}
              onChange={event => setMinutes(event.target.value)}
              className={`${input} h-8`}
            />
          </label>
        </div>
      }
    />
  )
}
