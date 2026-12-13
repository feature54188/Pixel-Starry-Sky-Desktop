import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { EngineHost } from '@pixelsky/engine'
import { resolveModelCapabilities, type SessionRecord } from '@pixelsky/protocol'
import { audioClip, AudioError } from '../core/audio/clip'
import { localMcpHttp, toolText, type LocalMcpEntry } from './local-mcp'

export const AUDIO_SERVER_NAME = 'pixelsky_audio'

interface AudioContext {
  engine:
    | (Pick<EngineHost, 'record'> & {
        engineCatalog?(engine: 'codex'): Promise<{ currentModel?: string | null }>
      })
    | null
  channels?: { sessionMember(id: string): { isolated?: boolean; tools?: unknown } | null } | null
}

export interface AudioServer {
  entry(record: SessionRecord): Promise<LocalMcpEntry | null>
  close(): void
}

const TOOL = {
  name: 'read_audio',
  description:
    'Listen to local audio in this workspace or its authorized extra directories. Returns actual mono WAV audio to the current model, not a transcript. Times are in seconds. Request successive clips for long audio.',
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object',
    required: ['path'],
    additionalProperties: false,
    properties: {
      path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Absolute or workspace-relative audio path' },
      start: { type: 'number', minimum: 0, default: 0 },
      duration: { type: 'number', exclusiveMinimum: 0, maximum: 60, default: 30 },
    },
  },
}

function localCodex(record: SessionRecord): boolean {
  return (
    record.engine === 'codex' &&
    !!record.id &&
    !!record.projectId &&
    !record.id.includes('~') &&
    !record.projectId.includes('~') &&
    !record.delegationParentId?.includes('~') &&
    record.archivedAt == null &&
    !record.branch?.copyRemoved &&
    (record.nextEngine == null || record.nextEngine === 'codex')
  )
}

export function audioCandidate(record: SessionRecord): boolean {
  return localCodex(record) && (record.model === null || resolveModelCapabilities(record).readAudio)
}

function scope(record: SessionRecord): string {
  return JSON.stringify([
    record.id,
    record.projectId,
    record.createdAt,
    record.delegationParentId,
    record.cwd,
    record.extraDirs ?? [],
  ])
}

export function audioServer(ctx: AudioContext): AudioServer {
  const shutdown = new AbortController()
  const active = new Set<string>()
  let pendingDefault: Promise<boolean> | undefined
  const current = (id: string, binding: string): SessionRecord | null => {
    if (shutdown.signal.aborted || ctx.channels === null) return null
    const record = ctx.engine?.record(id)
    if (!record || !localCodex(record) || scope(record) !== binding) return null
    for (const sessionId of [id, record.delegationParentId]) {
      if (!sessionId) continue
      const member = ctx.channels?.sessionMember(sessionId)
      if (member?.isolated || member?.tools) return null
    }
    return record
  }
  const authorized = async (id: string, binding: string, launch?: SessionRecord): Promise<SessionRecord | null> => {
    try {
      const record = current(id, binding)
      if (!record) return null
      const selected = launch ?? record
      if (selected.model !== null) return resolveModelCapabilities(selected).readAudio ? record : null
      const { engine } = ctx
      if (!engine?.engineCatalog) return null
      pendingDefault ??= engine
        .engineCatalog('codex')
        .then(catalog => resolveModelCapabilities({ engine: 'codex', model: catalog.currentModel }).readAudio)
        .finally(() => {
          pendingDefault = undefined
        })
      if (!(await pendingDefault) || ctx.engine !== engine) return null
      const latest = current(id, binding)
      return launch || latest?.model === null ? latest : null
    } catch {
      return null
    }
  }
  const http = localMcpHttp(binding => {
    const [id] = JSON.parse(binding) as [string]
    const server = new Server({ name: AUDIO_SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: (await authorized(id, binding)) ? [TOOL] : [],
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
      const record = await authorized(id, binding)
      if (!record || request.params.name !== TOOL.name) return toolText('当前会话不能使用此工具。', true)
      if (active.has(id) || active.size >= 2) return toolText('音频解码正忙，请稍后重试。', true)
      active.add(id)
      try {
        const cancel = AbortSignal.any([signal, shutdown.signal])
        const clip = await audioClip(record, request.params.arguments ?? {}, cancel)
        if (cancel.aborted || !(await authorized(id, binding))) return toolText('当前会话不能使用此工具。', true)
        return {
          content: [
            {
              type: 'text',
              text: `${clip.start.toFixed(3)}–${(clip.start + clip.duration).toFixed(3)} s, mono 24 kHz PCM16`,
            },
            { type: 'audio', mimeType: 'audio/wav', data: clip.wav.toString('base64') },
          ],
        }
      } catch (error) {
        return toolText(error instanceof AudioError ? error.message : '无法读取音频。', true)
      } finally {
        active.delete(id)
      }
    })
    return server
  })
  return {
    async entry(record) {
      if (!audioCandidate(record)) return null
      const binding = scope(record)
      if (!(await authorized(record.id, binding, record))) return null
      return http.entry(binding).catch(() => null)
    },
    close() {
      shutdown.abort()
      http.close()
    },
  }
}
