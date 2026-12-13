import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodexAdapter, EngineHost } from '@pixelsky/engine'
import type { ExtensionLaunch, FileAttachment, SessionRecord } from '@pixelsky/protocol'
import { onTestFinished, vi } from 'vitest'
import { createAppContext } from '../app/context'
import { systemCipher } from '../app/system-cipher'
import { Extensions } from '../extensions/ipc'
import { ExtensionService } from '../extensions/service'
import { platformGateway } from '../platform/gateway'
import { audioServer } from './audio-mcp'

vi.mock('electron', () => ({ app: {}, dialog: {}, shell: {}, safeStorage: { isEncryptionAvailable: () => false } }))

export const astra = 'gpt-6.3-astra'
export const platform = { platform: { groupId: '7', account: 'audio@example.invalid' } }
export const custom = { provider: { id: 'audio-test' } }

export function audioGateway(
  record: () => SessionRecord,
  respond: (url: string, init: RequestInit) => Promise<Response>,
) {
  return platformGateway({
    sessions: new Map([['audio', { recordId: 'audio', secret: 'audio-test' }]]),
    record,
    account: () => platform.platform.account,
    provider: () => ({
      id: custom.provider.id,
      name: 'Offline',
      template: 'openai',
      protocol: 'responses',
      baseUrl: 'http://127.0.0.1:1/v1',
      auth: 'bearer',
      apiKey: 'fixture',
      models: [{ id: astra }],
      smallModel: null,
      modelFallback: true,
      headers: {},
      headerNames: [],
      createdAt: 0,
      updatedAt: 0,
    }),
    fetch: respond,
    upstream: respond,
  })
}

export function tone() {
  const rate = 16000
  const samples = rate / 4
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples * 2, 40)
  for (let index = 0; index < samples; index++) {
    wav.writeInt16LE(Math.round(8192 * Math.sin((2 * Math.PI * 440 * index) / rate)), 44 + index * 2)
  }
  return wav
}

export function attachment(directory: string, format: string, data?: Buffer): FileAttachment {
  const path = join(directory, `tone.${format}`)
  if (data) writeFileSync(path, data)
  return {
    id: `tone-${format}`,
    name: basename(path),
    bytes: statSync(path).size,
    lines: 0,
    encoding: 'utf-8',
    text: '',
    pathOnly: true,
    path,
    ...(format === 'mp4' ? {} : { audio: { durationMs: 250, peaks: [0.25] } }),
  }
}

export function mp4Attachments(directory: string, ffmpeg: string) {
  execFileSync(
    ffmpeg,
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-i',
      'tone.wav',
      '-f',
      'lavfi',
      '-i',
      'color=black:size=32x32:rate=4:duration=0.25',
      '-map',
      '0:a',
      '-c:a',
      'aac',
      'tone.m4a',
      '-map',
      '1:v',
      '-map',
      '0:a',
      '-c:v',
      'mpeg4',
      '-c:a',
      'aac',
      'tone.mp4',
    ],
    { cwd: directory, env: { HOME: directory, PATH: '/usr/bin:/bin' }, timeout: 5000 },
  )
  return { m4a: attachment(directory, 'm4a'), video: attachment(directory, 'mp4') }
}

export function audioFixture(real?: { launcher: { command: string; args: string[] }; baseUrl: string }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pixelsky-audio-')))
  const directory = join(root, 'project')
  const argv = join(root, 'argv.jsonl')
  const rpc = join(root, 'rpc.jsonl')
  const env = { HOME: root, USERPROFILE: root, CODEX_HOME: join(root, 'codex'), TMPDIR: root, TEMP: root, TMP: root }
  mkdirSync(directory)
  mkdirSync(env.CODEX_HOME)
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  const fake = fileURLToPath(new URL('../../../../../packages/engine/test/fakes/fake-codex.mjs', import.meta.url))
  const outcomes: string[] = []
  const launches = new Map<string, ExtensionLaunch>()
  const host = new EngineHost({
    dataDir: join(root, 'engine'),
    extensions: async record => {
      const launch = await extensions.prepare(record)
      launches.set(record.id, launch)
      return launch
    },
    adapters: {
      codex: new CodexAdapter({
        launcher: real?.launcher ?? { command: process.execPath, args: [fake] },
        env: real
          ? { ...env, PATH: '/opt/homebrew/bin:/usr/bin:/bin', NO_PROXY: '127.0.0.1,localhost' }
          : { ...env, FAKE_CODEX_LOG: rpc, FAKE_CODEX_ARGV: argv, FAKE_CODEX_STATE_DIR: env.CODEX_HOME },
        launchOptions: () => ({ askQuestions: true, steeringValidated: true }),
        sessionEnv: record =>
          record.platform || record.provider
            ? { PIXELSKY_CODEX_BASE_URL: real?.baseUrl ?? 'http://127.0.0.1:1/v1', PIXELSKY_CODEX_TOKEN: 'audio-test' }
            : {},
      }),
    },
    emit(event) {
      if (event.kind === 'session' && event.event.type === 'turn_completed') outcomes.push(event.event.outcome)
    },
  })
  const context = createAppContext()
  context.engine = host
  const audio = audioServer({ engine: host })
  const extensions = new Extensions(context, null, null, null, audio)
  const registry = new ExtensionService(join(root, 'extensions'), systemCipher, () => env)
  vi.spyOn(extensions, 'get').mockReturnValue(registry)
  onTestFinished(async () => {
    try {
      await host.shutdown()
    } finally {
      audio.close()
      registry.close()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  const projectId = host.addProject(directory).id
  const session = (source: typeof platform | typeof custom | null, model = astra) =>
    host.createSession({ projectId, engine: 'codex', permissionMode: 'ask', model, ...source })
  return { host, session, directory, argv, rpc, outcomes, launches, codexHome: env.CODEX_HOME }
}
