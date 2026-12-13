import { ENGINES } from './engines'
import type { Effort, EngineId } from './types'

interface EnginePolicy {
  delegationParent: boolean
  delegationTarget: boolean
  review: 'native' | 'external' | 'none'
}

const policies: Record<EngineId, EnginePolicy> = {
  claude: { delegationParent: true, delegationTarget: true, review: 'external' },
  codex: { delegationParent: true, delegationTarget: true, review: 'native' },
  pixel: { delegationParent: true, delegationTarget: true, review: 'external' },
  antigravity: { delegationParent: true, delegationTarget: true, review: 'external' },
  dot: { delegationParent: false, delegationTarget: false, review: 'none' },
  omp: { delegationParent: false, delegationTarget: true, review: 'none' },
}

function isAstra63(model: string | null | undefined): boolean {
  return typeof model === 'string' && /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*gpt-6\.3-astra$/.test(model)
}

export function isAstraAudioModel(model: string | null | undefined): boolean {
  return isAstra63(model)
}

export function supportsPersistentEffort(engine: EngineId, model: string | null | undefined): boolean {
  return engine === 'codex' && isAstra63(model)
}

export function modelEfforts(
  engine: EngineId,
  model: string | null | undefined,
  reported?: readonly Effort[] | null,
  fallback?: readonly Effort[],
): Effort[] {
  const supported = supportsPersistentEffort(engine, model)
  if (reported != null) return reported.filter(effort => effort !== 'persistent' || supported)
  const efforts: Effort[] = (fallback ?? ENGINES[engine].caps.efforts).filter(effort => effort !== 'persistent')
  if (supported) {
    const ultra = efforts.indexOf('ultra')
    efforts.splice(ultra < 0 ? efforts.length : ultra + 1, 0, 'persistent')
  }
  return efforts
}

export function resolveModelCapabilities({
  engine,
  model,
  inputModalities,
}: {
  engine: EngineId
  model?: string | null
  inputModalities?: readonly string[] | null
}) {
  const { caps } = ENGINES[engine]
  const audioInput = engine === 'codex' && caps.audioInput === true && isAstraAudioModel(model)
  return {
    imageInput: caps.imageInput === true && (!inputModalities?.length || inputModalities.includes('image')),
    audioInput,
    readAudio: audioInput,
    ...policies[engine],
  }
}
