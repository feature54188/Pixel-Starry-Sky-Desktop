import { ENGINE_ORDER, PROVIDER_ID, autoImageInput, resolveModelCapabilities } from '@pixelsky/protocol'
import { platformModelSupportsEngine } from '../../shared/platform-models'
import { engineProviderProtocols, speaksPi } from '../../shared/provider-protocols'
import {
  sameTarget,
  type DelegationEngine,
  type DelegationOption,
  type DelegationSettings,
  type DelegationSource,
} from '../../shared/types/delegation'
import type { PlatformGroupInfo } from '../../shared/types/platform-catalog'
import type { ProviderProtocol } from '../../shared/types/providers'
import { accountEpoch, platformBalance, platformFetch, signedInEmail } from '../account/account'
import type { AppContext } from '../app/context'
import { groupEngines, pixelApi } from '../platform/pixel-env'
import { platformGroups } from '../platform/platform'
import { parseDelegationTarget } from './templates'

interface CatalogModel {
  id: string
  inputModalities?: string[]
}

function gatewayModel(id: string, protocol: ProviderProtocol, images?: boolean | null): CatalogModel {
  if (typeof images !== 'boolean') {
    if (protocol === 'gemini') return { id }
    images = autoImageInput(id, protocol).images
  }
  return { id, inputModalities: images ? ['text', 'image'] : ['text'] }
}

function platformProtocol(engine: DelegationEngine, group: PlatformGroupInfo, model: string): ProviderProtocol {
  if (!speaksPi(engine)) return engineProviderProtocols(engine)[0]
  const api = pixelApi({ model, groupPlatform: group.platform, groupApis: group.supported_apis })
  return api === 'openai-responses' ? 'responses' : 'anthropic'
}

function optionsFor(
  engine: DelegationEngine,
  source: DelegationSource,
  label: string,
  models: readonly CatalogModel[],
): DelegationOption[] {
  const options: DelegationOption[] = []
  const seen = new Set<string>()
  for (const entry of models) {
    if (!entry || seen.has(entry.id)) continue
    try {
      const target = parseDelegationTarget({ engine, source, model: entry.id })
      const { inputModalities } = entry
      if (
        inputModalities != null &&
        (!Array.isArray(inputModalities) || inputModalities.some(value => typeof value !== 'string'))
      )
        continue
      options.push({ ...target, label, ...(inputModalities && { inputModalities: [...inputModalities] }) })
      seen.add(entry.id)
    } catch {
      continue
    }
  }
  return options
}

function customOptions(ctx: AppContext, engines: DelegationEngine[]): DelegationOption[] {
  if (!engines.length || !ctx.providers) return []
  try {
    return ctx.providers.state().providers.flatMap(provider => {
      if (!provider?.keyHint || typeof provider.name !== 'string' || !provider.name || !Array.isArray(provider.models))
        return []
      if (typeof provider.id !== 'string' || !PROVIDER_ID.test(provider.id)) return []
      const models = provider.models.flatMap(model =>
        typeof model?.id === 'string' ? [gatewayModel(model.id, provider.protocol, model.images)] : [],
      )
      const source = { kind: 'custom' as const, providerId: provider.id }
      return engines.flatMap(engine =>
        engineProviderProtocols(engine).includes(provider.protocol)
          ? optionsFor(engine, source, `自定义 · ${provider.name}`, models)
          : [],
      )
    })
  } catch {
    return []
  }
}

async function currentModels(group: PlatformGroupInfo): Promise<string[]> {
  if (group.models.length) return group.models
  const response = await platformFetch(`/v1/platform/groups/${group.id}/models`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) return []
  const { data } = (await response.json()) as { data?: unknown }
  return Array.isArray(data) ? data.filter(model => typeof model === 'string') : []
}

async function platformOptions(
  engines: DelegationEngine[],
  account: string,
  current: () => boolean,
  groupIds?: Set<string>,
): Promise<DelegationOption[]> {
  if (groupIds?.size === 0) return []
  const groups = (await platformGroups()).flatMap(group => {
    if (groupIds && !groupIds.has(group.id)) return []
    if (group.supported_engines != null && !Array.isArray(group.supported_engines)) return []
    const supported = groupEngines(group)
    const compatible = engines.filter(engine => supported.includes(engine))
    return compatible.length ? [{ group, compatible }] : []
  })
  if (!current()) return []
  const needsBalance = groups.some(({ group }) => group.billing_source !== 'plan_only')
  const balance = needsBalance ? await platformBalance().catch(() => 0) : null
  if (!current()) return []
  const lines = await Promise.all(
    groups.map(async ({ group, compatible }) => {
      if (group.billing_source !== 'plan_only' && balance !== null && balance <= 0) return []
      const models = await currentModels(group).catch(() => [])
      const source = { kind: 'platform' as const, groupId: group.id, account }
      return compatible.flatMap(engine =>
        optionsFor(
          engine,
          source,
          `平台 · ${group.name}`,
          models
            .filter(model => typeof model === 'string' && platformModelSupportsEngine(model, engine))
            .map(model => gatewayModel(model, platformProtocol(engine, group, model))),
        ),
      )
    }),
  )
  return lines.flat()
}

export async function delegationCatalog(ctx: AppContext, settings?: DelegationSettings): Promise<DelegationOption[]> {
  const templates = settings?.templates.filter(template => template.enabled)
  const host = ctx.engine
  if (!host || templates?.length === 0) return []
  const infos = await host.engines()
  const engines = ENGINE_ORDER.filter(
    (engine): engine is DelegationEngine => resolveModelCapabilities({ engine }).delegationTarget,
  )
  const forSource = (kind: DelegationSource['kind']) =>
    engines.filter(engine => {
      if (templates && !templates.some(template => template.engine === engine && template.source.kind === kind))
        return false
      const status = infos.find(info => info.id === engine)?.status
      return status === 'ready' || (kind !== 'self' && status === 'unauthenticated')
    })
  const platformEngines = forSource('platform')
  const account = platformEngines.length ? signedInEmail() : null
  const epoch = account ? accountEpoch() : 0
  const current = () => epoch === accountEpoch() && account === signedInEmail()
  const groupIds = templates?.flatMap(({ engine, source }) =>
    source.kind === 'platform' && source.account === account && platformEngines.includes(engine)
      ? [source.groupId]
      : [],
  )
  const [self, platform] = await Promise.all([
    Promise.all(
      forSource('self').map(async engine => {
        try {
          const catalog = await host.engineCatalog(engine)
          return optionsFor(engine, { kind: 'self' }, '自有', catalog.models ?? [])
        } catch {
          return []
        }
      }),
    ),
    account ? platformOptions(platformEngines, account, current, groupIds && new Set(groupIds)).catch(() => []) : [],
  ])
  const options = [
    ...self.flat(),
    ...customOptions(ctx, forSource('custom')),
    ...(account && current() ? platform : []),
  ]
  return templates ? options.filter(option => templates.some(template => sameTarget(template, option))) : options
}
