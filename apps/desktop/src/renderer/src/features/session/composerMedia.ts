import { autoImageInput, ENGINES, resolveModelCapabilities, type EngineId } from '@pixelsky/protocol'
import type { CreditSource } from '@/features/account/platform'
import { isSlashCommand } from '@/features/panel/annotationText'
import { engineProviderProtocols } from '../../../../shared/provider-protocols'
import type { ProviderView } from '../../../../shared/types/providers'

interface Selection {
  engine: { id: EngineId } | null
  model: string | null
  source: CreditSource
  providerId: string | null
}

interface Catalog {
  currentModel?: string | null
  models?: { id: string; inputModalities: string[] }[]
}

export function hasMessageImages(images: number, shots: number, text: string, generating: boolean): boolean {
  return !generating && (images > 0 || (shots > 0 && !isSlashCommand(text)))
}

export function composerMedia(
  selection: Selection | undefined,
  catalog: Catalog | null,
  providers: Pick<ProviderView, 'id' | 'protocol' | 'models'>[],
) {
  if (!selection?.engine) return { imageInput: undefined, nativeAudio: null }
  const engine = selection.engine.id
  const model = selection.model ?? catalog?.currentModel
  let inputModalities: string[] | undefined
  if (selection.source === 'self') {
    inputModalities = catalog?.models?.find(entry => entry.id === model)?.inputModalities
  } else if (model) {
    const provider =
      selection.source === 'custom' ? providers.find(entry => entry.id === selection.providerId) : undefined
    const protocol = selection.source === 'platform' ? engineProviderProtocols(engine)[0] : provider?.protocol
    const images =
      provider?.models.find(entry => entry.id === model)?.images ??
      (protocol && protocol !== 'gemini' ? autoImageInput(model, protocol).images : undefined)
    if (images != null) inputModalities = images ? ['text', 'image'] : ['text']
  }
  const capabilities = resolveModelCapabilities({ engine, model, inputModalities })
  return {
    imageInput: capabilities.imageInput,
    nativeAudio: !model && ENGINES[engine].caps.audioInput ? null : capabilities.audioInput,
  }
}
