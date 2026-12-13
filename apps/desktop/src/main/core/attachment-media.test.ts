import { randomUUID } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import {
  MAX_AUDIO_BYTES,
  MAX_STAGED_FILE_BYTES,
  MEDIA_CHUNK_BYTES,
  STAGED_FILE_TTL_MS,
  type FileAttachment,
} from '@pixelsky/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AttachmentMedia, type MediaTarget } from './attachment-media'
import { WorkspaceFiles } from './workspace-files'

const wav = Buffer.alloc(MEDIA_CHUNK_BYTES + 32)
wav.write('RIFF')
wav.writeUInt32LE(wav.length - 8, 4)
wav.write('WAVEfmt ', 8)
wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20)
wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(8000, 24)
wav.writeUInt32LE(16000, 28)
wav.writeUInt16LE(2, 32)
wav.writeUInt16LE(16, 34)
wav.write('data', 36)
wav.writeUInt32LE(wav.length - 44, 40)

let root: string, workspace: string, stages: string, store: string, media: AttachmentMedia

beforeEach(async () => {
  const scratch = resolve('../../scratch')
  await mkdir(scratch, { recursive: true })
  root = await realpath(await mkdtemp(join(scratch, 'media-permissions-')))
  workspace = join(root, 'project')
  await mkdir(workspace)
  stages = join(root, 'attachments')
  store = join(root, 'permissions.json')
  media = new AttachmentMedia(store, stages)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function target(path: string, overrides: Partial<FileAttachment> = {}): MediaTarget {
  return {
    sessionId: 'local',
    itemId: 'item',
    roots: () => [workspace],
    file: {
      id: 'audio',
      name: basename(path),
      path,
      bytes: wav.length,
      lines: 0,
      encoding: 'utf-8',
      text: '',
      pathOnly: true,
      ...overrides,
    },
  }
}

async function remember(path: string, id = 'audio'): Promise<void> {
  const info = await stat(path)
  return media.remember(id, path, info.size, Math.floor(info.mtimeMs))
}

describe('媒体授权和文件读取', () => {
  it.each([
    ['wav', wav],
    ['mp3', Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00')],
    ['m4a', Buffer.from('\x00\x00\x00\x10ftypM4A \x00\x00\x00\x00')],
  ] as const)('委派只复用核验过的受控 %s 暂存，替换、过期和授权串用均失败', async (extension, data) => {
    const files = new WorkspaceFiles(ref => ({ ref, name: 'project', path: workspace }), { attachmentDir: stages })
    const name = `input.${extension}`
    const id = randomUUID()
    const ref = { sessionId: 'local' }
    await files.stage(ref, { action: 'begin', id, name, bytes: data.length })
    await files.stage(ref, { action: 'chunk', id, offset: 0, dataBase64: data.toString('base64') })
    const { path } = await files.stage(ref, { action: 'finish', id })
    const source = target(path!, {
      name,
      staged: true,
      bytes: data.length,
      audio: { durationMs: 12, peaks: [0.25] },
    })
    const queuedAt = Math.ceil((await stat(path!)).ctimeMs)
    await expect(media.delegation(source, files, queuedAt - 1000)).rejects.toThrow()
    const audio = await media.delegation(source, files, queuedAt)
    const copy = await audio.stage('reference')
    expect(copy.path).toBe(path)
    expect(copy.id).not.toBe(source.file.id)
    await expect(media.info({ ...source, file: copy })).rejects.toThrow()
    const child = { ...source, sessionId: 'child', delegationParentId: 'local', file: copy }
    expect((await media.info(child)).version).toBe(audio.version)
    await expect(media.info({ ...child, delegationParentId: 'other' })).rejects.toThrow()
    await rename(path!, join(root, name))
    await writeFile(path!, data)
    await expect(audio.stage('reference')).rejects.toThrow()
    await expect(media.info(child)).rejects.toThrow()
    const expired = new Date(Date.now() - STAGED_FILE_TTL_MS - 1000)
    await utimes(join(stages, id), expired, expired)
    await expect(media.delegation(source, files, Date.now())).rejects.toThrow()
  })

  it('原生音频必须有绑定或有效暂存，不能借工作区预览授权绕过，分块读取前换件即拒绝', async () => {
    const files = new WorkspaceFiles(ref => ({ ref, name: 'project', path: workspace }), { attachmentDir: stages })
    const path = join(workspace, 'voice.wav')
    await writeFile(path, wav)
    const audio = { durationMs: 10, peaks: [0, 1] }
    const request = target(path, { audio })
    const inspect = (source: MediaTarget) => media.delegation(source, files, Date.now())
    expect((await media.info(request)).mime).toBe('audio/wav')
    await expect(inspect(request)).rejects.toThrow()
    await remember(path)
    await expect(inspect(request)).rejects.toThrow()
    media.bind(request.sessionId, request.itemId, [request.file])
    await expect(inspect({ ...request, itemId: 'other' })).rejects.toThrow()
    await expect(inspect({ ...request, sessionId: 'other' })).rejects.toThrow()
    for (const invalid of [
      target(path),
      target(path, { audio, bytes: MAX_AUDIO_BYTES + 1 }),
      target(path, { audio: { ...audio, peaks: [1.1] } }),
      target(path, { audio: { ...audio, durationMs: NaN } }),
      target(path, { audio, path: 'https://invalid/voice.wav' }),
      target(path, { audio, name: 'voice.mp3' }),
      target(join(root, 'voice.ogg'), { audio }),
    ])
      await expect(inspect(invalid)).rejects.toThrow()
    const checked = await inspect(request)
    await rename(path, join(root, 'moved.wav'))
    await writeFile(path, wav)
    await expect(checked.stage('reference')).rejects.toThrow()
    await expect(inspect(request)).rejects.toThrow()
  })

  it('同名外部文件只允许经过选择并绑定的原件，授权不存路径和内容，重启后同样检查版本', async () => {
    const path = join(root, '外部音频.WAV')
    const clone = join(workspace, basename(path))
    await Promise.all([writeFile(path, wav), writeFile(clone, wav)])
    const request = target(path)
    await expect(media.info(request)).rejects.toThrow()
    await remember(path)
    await expect(media.info(request)).rejects.toThrow()
    media.bind('wrong', 'item', [target(clone).file])
    media.bind(request.sessionId, request.itemId, [request.file])
    await expect(remember(clone)).rejects.toThrow()
    await expect(media.info(target(clone))).rejects.toThrow()
    await expect(media.info(target(path, { id: 'other' }))).rejects.toThrow()
    await expect(media.info({ ...request, itemId: 'other' })).rejects.toThrow()
    await expect(media.info({ ...request, sessionId: 'other' })).rejects.toThrow()
    const saved = await readFile(store, 'utf8')
    expect(saved).not.toContain(basename(path))
    expect(saved.length).toBeLessThan(320)
    const preview = await media.info(request)
    expect(preview).toMatchObject({ kind: 'media', mime: 'audio/wav', bytes: wav.length })
    media = new AttachmentMedia(store, stages)
    expect(await media.info(request)).toEqual(preview)
    const first = await media.chunk(request, preview.version, 0)
    const last = await media.chunk(request, preview.version, MEDIA_CHUNK_BYTES)
    expect(Buffer.from(first, 'base64')).toHaveLength(MEDIA_CHUNK_BYTES)
    expect(Buffer.concat([Buffer.from(first, 'base64'), Buffer.from(last, 'base64')]).equals(wav)).toBe(true)
    await rename(clone, path)
    await expect(media.chunk(request, preview.version, 0)).rejects.toThrow()
    await expect(media.info(request)).rejects.toThrow()
    await unlink(path)
    await expect(media.info(request)).rejects.toThrow()
  })

  it('授权容量满时淘汰最旧记录，旧预览不能继续读外部文件', async () => {
    const path = join(root, 'first.wav')
    await writeFile(path, wav)
    const request = target(path)
    await remember(path)
    media.bind(request.sessionId, request.itemId, [request.file])
    const [first] = JSON.parse(await readFile(store, 'utf8'))
    const rows = Array.from({ length: 1023 }, (_, index) => [index.toString(16).padStart(64, '0'), first[1]])
    await writeFile(store, JSON.stringify([first, ...rows]))
    media = new AttachmentMedia(store, stages)
    const preview = await media.info(request)
    await remember(path, 'new')
    expect(JSON.parse(await readFile(store, 'utf8'))).toHaveLength(1024)
    await expect(media.chunk(request, preview.version, 0)).rejects.toThrow()
    await expect(new AttachmentMedia(store, stages).info(request)).rejects.toThrow()
  })

  it('项目路径受当前文件夹授权限制，拒绝同名前缀、链接逃逸、目录替换和无效元数据', async () => {
    const folder = join(workspace, 'audio')
    const sibling = workspace + '-other'
    await Promise.all([mkdir(folder), mkdir(sibling)])
    const path = join(folder, 'sample.wav')
    const outside = join(sibling, basename(path))
    await Promise.all([writeFile(path, wav), writeFile(outside, wav)])
    const preview = await media.info(target(path))
    await expect(media.info(target(outside))).rejects.toThrow()
    expect((await media.info({ ...target(outside), roots: () => [workspace, sibling] })).mime).toBe('audio/wav')
    await expect(media.info(target(path, { name: 'other.wav' }))).rejects.toThrow()
    await expect(media.info(target(path, { pathOnly: false }))).rejects.toThrow()
    await expect(media.info(target(path, { bytes: wav.length - 1 }))).rejects.toThrow()
    await expect(media.info(target(path, { bytes: MAX_STAGED_FILE_BYTES + 1 }))).rejects.toThrow()
    await expect(media.info(target('../sample.wav'))).rejects.toThrow()
    await expect(media.chunk({ ...target(path), roots: () => [] }, preview.version, 0)).rejects.toThrow()
    await rename(folder, join(root, 'moved'))
    await symlink(sibling, folder, 'junction')
    await expect(media.info(target(path))).rejects.toThrow()
    await expect(media.chunk(target(path), preview.version, 0)).rejects.toThrow()
    const link = join(workspace, 'link.wav')
    await symlink(outside, link)
    await expect(remember(link)).rejects.toThrow()
  })

  it('复用真实暂存布局，上传编号独立于附件 ID；过期和删除立刻拒绝', async () => {
    const files = new WorkspaceFiles(ref => ({ ref, name: 'project', path: workspace }), { attachmentDir: stages })
    const ref = { sessionId: 'local' }
    const id = randomUUID()
    const name = '录音.wav'
    await files.stage(ref, { action: 'begin', id, name, bytes: wav.length })
    await files.stage(ref, { action: 'chunk', id, offset: 0, dataBase64: wav.toString('base64') })
    const { path } = await files.stage(ref, { action: 'finish', id })
    expect(path).toBe(join(stages, id, `file-${name}`))
    const request = target(path!, { name, staged: true })
    const preview = await media.info(request)
    expect(await media.chunk(request, preview.version, wav.length - 1)).toBe('AA==')
    await expect(media.info(target(path!))).rejects.toThrow()
    await expect(media.info(target(path!, { name: 'other.wav', staged: true }))).rejects.toThrow()
    const fake = join(root, id)
    await mkdir(fake)
    const fakePath = join(fake, `file-${name}`)
    await writeFile(fakePath, wav)
    await expect(media.info(target(fakePath, { name, staged: true }))).rejects.toThrow()
    const expired = new Date(Date.now() - STAGED_FILE_TTL_MS - 1000)
    await utimes(join(stages, id), expired, expired)
    await expect(media.info(request)).rejects.toThrow()
    await files.stage(ref, { action: 'remove', path: path! })
    await expect(media.chunk(request, preview.version, 0)).rejects.toThrow()
    await symlink(fake, join(stages, id), 'junction')
    await expect(media.info(request)).rejects.toThrow()
  })

  it('非媒体、空文件、伪造后缀和无效登记不授予读取权限', async () => {
    for (const [name, data] of [
      ['plain.txt', wav],
      ['empty.wav', Buffer.alloc(0)],
      ['fake.mp4', wav],
      ['fake.wav', Buffer.from('plain text')],
    ] as const) {
      const path = join(workspace, name)
      await writeFile(path, data)
      await expect(remember(path)).rejects.toThrow()
      await expect(media.info(target(path, { bytes: data.length }))).rejects.toThrow()
    }
    const path = join(root, 'sample.wav')
    await writeFile(path, wav)
    await expect(remember(path, '../invalid')).rejects.toThrow()
    await expect(media.remember('audio', path, wav.length, 0)).rejects.toThrow()
    await writeFile(store, '{invalid')
    await expect(new AttachmentMedia(store, stages).info(target(path))).rejects.toThrow()
  })
})
