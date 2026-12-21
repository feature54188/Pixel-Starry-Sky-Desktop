import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { app, dialog, shell } from 'electron'
import { systemCipher } from '../app/system-cipher'
import { object, scope, text } from '@pixelsky/engine'
import { IMPORT_APPS, IMPORT_APP_NAMES } from '@pixelsky/protocol'
import type { EngineId, ExtensionLaunch, ExtensionScope, ImportApp, SessionRecord } from '@pixelsky/protocol'
import { defaultWhere, publicScan, scanApp } from './import-apps'
import type { WorkspaceRef } from '../../shared/types/workspace'
import * as ipc from '../ipc/guard'
import { ExtensionService } from './service'
import { selectedMachine, type AppContext } from '../app/context'
import { resolveWorkspace } from '../workspace/resolve'
import { HISTORY_SERVER_NAME, type HistoryServer } from '../engine/history-mcp'
import { THREADS_SERVER_NAME, type ThreadsServer } from '../engine/threads-mcp'
import { DELEGATION_SERVER_NAME, delegationParent, type DelegationServer } from '../engine/delegation-mcp'
import { AUDIO_SERVER_NAME, audioCandidate, type AudioServer } from '../engine/audio-mcp'
import { QUOTA_SERVER_NAME, type QuotaServer } from '../engine/quota-mcp'
import { MEMORY_SERVER_NAME, type MemoryServer } from '../engine/memory-mcp'
import type { LocalMcpEntry } from '../engine/local-mcp'
import { CHANNEL_SERVER_NAME } from '../channels/channel-mcp'

// 接管时本机服务启动失败或超时也要关闭原生派发，下一轮再尝试挂载。
async function managedEntry(server: DelegationServer, record: SessionRecord): Promise<LocalMcpEntry | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>(resolve => (timer = setTimeout(() => resolve(null), 5000)))
  try {
    const entry = await Promise.race([server.entry(record), timeout])
    return entry?.token && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(entry.url) ? entry : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 扩展（MCP / 插件 / 技能 / 命令行）的主进程一侧：服务实现在 extensions/service.ts。
 * 服务在第一次用到时才创建（引擎启动会话时、或页面第一次请求时），引擎没加载时环境变量只用进程自己的。
 */
export class Extensions {
  private service: ExtensionService | null = null

  constructor(
    private readonly ctx: AppContext,
    private readonly history: HistoryServer | null = null,
    private readonly threads: ThreadsServer | null = null,
    private readonly delegation: DelegationServer | null = null,
    private readonly audio: AudioServer | null = null,
    private readonly quota: QuotaServer | null = null,
    private readonly memory: MemoryServer | null = null,
  ) {}

  private env(engine: EngineId = 'claude'): Record<string, string> | undefined {
    return this.ctx.engine?.engineConfig()[engine].env
  }

  get(): ExtensionService {
    if (!this.service)
      this.service = new ExtensionService(join(app.getPath('userData'), 'extensions'), systemCipher, () => ({
        ...process.env,
        ...this.env(),
      }))
    return this.service
  }

  /** 会话启动前：给引擎准备这个工作目录生效的扩展 */
  async prepare(record: SessionRecord): Promise<ExtensionLaunch> {
    // Dot uses plugins connected in ChatGPT; local CLI extensions cannot be injected.
    if (record.engine === 'dot') return { key: '', pluginDirs: [], pathDirs: [] }
    // 本机从首轮起挂只读的当前对话历史，频道隔离状态查询失败时跳过历史入口。
    // 设置里开了「查看本机其他会话」时挂 list_threads / read_thread（docs/ui/import-collab.md 第 5 项③）
    // 频道派活的会话挂频道工具，成员设了「只用这些」时只带勾选的扩展（docs/ui/channels-collab-v2.md §1、§5）
    const channel = await this.ctx.channelTools?.forSession(record).catch(() => undefined)
    // 队友派来的活（docs/multica-learn.md §11.4）：应用自己的也不挂（「查看本机其他会话」会读到我别的对话）
    const isolated = !!channel?.isolated
    const channelKnown = !this.ctx.channelTools || channel !== undefined
    const own: [string, LocalMcpEntry | null | undefined][] = isolated
      ? []
      : [
          [HISTORY_SERVER_NAME, channelKnown ? await this.history?.entry(record) : null],
          [THREADS_SERVER_NAME, await this.threads?.entry(record)],
          [CHANNEL_SERVER_NAME, channel?.entry],
          [MEMORY_SERVER_NAME, await this.memory?.entry(record)],
        ]
    const servers = Object.fromEntries(
      own.flatMap(([name, entry]) =>
        entry
          ? [[name, { type: 'http' as const, url: entry.url, headers: { Authorization: `Bearer ${entry.token}` } }]]
          : [],
      ),
    )
    const only = channel?.tools ? new Set(channel.tools.ids) : undefined
    const localCodex = record.engine === 'codex' && !record.id.includes('~') && !record.projectId.includes('~')
    let codexDelegation: ExtensionLaunch['codexDelegation']
    // 排队项仍按入队时的 Codex 线路接管。nextEngine 或频道权限可以阻止注入，不能恢复原生派发。
    if (localCodex && record.delegationParentId) codexDelegation = 'worker'
    else if (localCodex && !isolated && !only && this.delegation?.managesCodex?.(record))
      codexDelegation = 'unavailable'
    if (this.delegation && channelKnown && !isolated && !only && delegationParent(record)) {
      const entry =
        codexDelegation === 'unavailable'
          ? await managedEntry(this.delegation, record)
          : await this.delegation.entry(record).catch(() => null)
      if (entry) {
        servers[DELEGATION_SERVER_NAME] = {
          type: 'http',
          url: entry.url,
          headers: { Authorization: `Bearer ${entry.token}` },
        }
      }
    }
    if (this.audio && channelKnown && !isolated && !only && audioCandidate(record)) {
      const entry = await this.audio.entry(record).catch(() => null)
      if (entry) {
        servers[AUDIO_SERVER_NAME] = {
          type: 'http',
          url: entry.url,
          headers: { Authorization: `Bearer ${entry.token}` },
        }
      }
    }
    // 频道服务还没就绪或查不到权限时不申请入口。额度本身等工具调用时才读。
    let quota: LocalMcpEntry | null = null
    if (
      this.quota &&
      channel !== undefined &&
      !isolated &&
      !only &&
      !record.dot &&
      record.id &&
      record.projectId &&
      !record.id.includes('~') &&
      !record.projectId.includes('~') &&
      !record.delegationParentId?.includes('~') &&
      record.archivedAt == null &&
      !record.branch?.copyRemoved
    ) {
      quota = await managedEntry(this.quota, record)
      if (quota) {
        servers[QUOTA_SERVER_NAME] = {
          type: 'http',
          url: quota.url,
          headers: { Authorization: `Bearer ${quota.token}` },
        }
      }
    }
    // 应用刚启动、扩展还在加载：最多等 5 秒，超时照旧启动（下一条消息会换进程带上）
    await this.ctx.extPacks?.readyWithin(5000)
    const packMcp = isolated ? { key: '', servers: {} } : (this.ctx.extPacks?.mcpLaunch() ?? { key: '', servers: {} })
    const launched = this.get().launch(
      record.cwd,
      record.engine,
      this.env(record.engine),
      servers,
      only,
      packMcp.servers,
    )
    // 只给本次注入的入口免审。Pixel 原生 mcp.json 能覆盖注册的同名服务，不能按名字放行。
    const acpQuota = this.quota && launched.acpMcp?.find(server => server.name === QUOTA_SERVER_NAME)
    if (
      acpQuota &&
      (!quota ||
        acpQuota.type !== 'http' ||
        acpQuota.url !== quota.url ||
        acpQuota.headers?.Authorization !== `Bearer ${quota.token}`)
    )
      delete acpQuota.own
    if (quota) {
      // 同一地址换账号或授权时也要换进程，key 里只放令牌摘要。
      launched.key += '|quota:' + createHash('sha256').update(quota.token).digest('hex')
      if (record.engine === 'codex') {
        const config = object(launched.codexConfig?.[`mcp_servers.${QUOTA_SERVER_NAME}`])
        const auth = object(config.env_http_headers).Authorization
        if (config.url === quota.url && typeof auth === 'string' && launched.env?.[auth] === `Bearer ${quota.token}`)
          own.push([QUOTA_SERVER_NAME, quota])
      } else if (record.engine === 'claude' || record.engine === 'omp' || acpQuota?.own) {
        own.push([QUOTA_SERVER_NAME, quota])
      }
    }
    // 只认本次自家入口，核对最终传给 Codex 的地址和授权引用；同名扩展不能开启接管。
    if (codexDelegation === 'unavailable' && servers[DELEGATION_SERVER_NAME]) {
      const ownServer = servers[DELEGATION_SERVER_NAME]
      const config = object(launched.codexConfig?.[`mcp_servers.${DELEGATION_SERVER_NAME}`])
      const auth = object(config.env_http_headers).Authorization
      if (
        config.url === ownServer.url &&
        typeof auth === 'string' &&
        launched.env?.[auth] === ownServer.headers.Authorization
      )
        codexDelegation = 'managed'
    }
    if (codexDelegation) {
      launched.codexDelegation = codexDelegation
      launched.key += '|codexDelegation:' + codexDelegation
    }
    // 扩展的连接器变了（同意、改值、停用、更新）要换进程；key 只有哈希
    const base = packMcp.key && !only ? { ...launched, key: launched.key + '|packmcp:' + packMcp.key } : launched
    // 这些工具只读（频道工具只在频道里留记录），不用每次都等用户批准
    const allow = own.flatMap(([name, entry]) => (entry ? [`mcp__${name}`] : []))
    const delegation = launched.acpMcp?.find(server => server.name === DELEGATION_SERVER_NAME)
    if (delegation) delete delegation.own
    const allowed = allow.length ? { ...base, allowTools: allow } : base
    // 队友派来的活（docs/multica-learn.md §11.4）：引擎也不读用户级 MCP，只用项目里的
    // oh-my-pi 的应用自己的工具走扩展（omp/tools-ext.ts）；隔离靠启动时的叠加设置，key 里带上才会换进程
    const omp =
      record.engine === 'omp'
        ? {
            ...allowed,
            ...(isolated ? { key: allowed.key + '|isolated' } : {}),
            ownTools: own.flatMap(([name, entry]) => (entry ? [{ name, url: entry.url, token: entry.token }] : [])),
          }
        : allowed
    const launch = isolated ? { ...omp, strictMcp: true } : omp
    // 扩展包的技能也不带
    if (isolated) return launch
    // Antigravity 只接 MCP（launch 给的 acpMcp，应用自己的标了 own 免审批），扩展包的技能没地方放（docs/antigravity-engine.md §12）
    if (record.engine === 'antigravity') return launch
    // 扩展包里的技能：Claude 走生成的插件目录，Codex 走技能目录，oh-my-pi 和像素星空给同样的；没有时 key 和原来一字不差
    const packs = this.ctx.extPacks?.skillLaunch(record.engine === 'omp' ? 'pixel' : record.engine)
    if (!packs) return launch
    return {
      ...launch,
      key: packs.key ? launch.key + '|packs:' + packs.key : launch.key,
      pluginDirs: [...launch.pluginDirs, ...packs.pluginDirs],
      ...(packs.skillRoots.length > 0 ? { skillRoots: [...(launch.skillRoots ?? []), ...packs.skillRoots] } : {}),
    }
  }

  register(): void {
    const { ctx } = this
    const project = (raw: unknown): string | null => {
      if (raw == null) return null
      const ref = object(raw)
      return realpathSync(resolveWorkspace(ctx, ref as WorkspaceRef).path)
    }
    const checkedScope = (raw: unknown): ExtensionScope => {
      const s = scope(raw)
      if (s.kind === 'project') {
        // 渲染进程只能选已注册项目；传入路径由项目列表核对。
        if (
          !ctx.engine
            ?.projects()
            .map(p => p.path)
            .some(path => {
              try {
                return realpathSync(path).toLowerCase() === s.path.toLowerCase()
              } catch {
                return false
              }
            })
        )
          throw new Error('先添加该项目再设置项目范围')
      }
      return s
    }
    const handle = (name: string, fn: (...args: unknown[]) => unknown): void => {
      ipc.handle(`extensions:${name}` as ipc.InvokeChannel, (_event, ...args) => {
        if (selectedMachine(ctx) !== 'local') {
          if (name === 'commands') return []
          throw new Error('SSH_EXTENSIONS_REMOTE')
        }
        return fn(...args)
      })
    }
    const service = () => this.get()
    // 广播 extensions:changed 前先作废原生扩展缓存，各输入框收到后重新请求拿到的才是新的
    const changed = (): void => {
      this.service?.invalidateNative()
      ctx.events.broadcast('extensions:changed')
    }
    const mutate = async <T>(fn: () => Promise<T> | T): Promise<T> => {
      const value = await service().mutate(fn)
      changed()
      return value
    }
    // 只有插件页要显示钩子；会话的连接器面板（带 sessionId）不用每次读钩子文件
    handle('state', ref => service().state(project(ref), !(ref && typeof ref === 'object' && 'sessionId' in ref)))
    handle('save', raw => {
      const data = object(raw)
      return mutate(() => service().upsert({ ...data, scope: checkedScope(data.scope) }))
    })
    handle('import', raw => {
      const data = object(raw)
      return mutate(async () => {
        const s = checkedScope(data.scope),
          e = await service().import({ ...data, scope: s })
        return service()
          .state(s.kind === 'project' ? s.path : null, true)
          .entries.find(x => x.id === e.id)!
      })
    })
    handle('importMcp', (json, s) =>
      mutate(() => service().importMcp(text(json, 'JSON', 2 * 1024 * 1024), checkedScope(s))),
    )
    // 从本机其他软件导入（§H）：扫描只给名字和命令，导入时主进程按 key 重新读原文件
    // CLAUDE_CONFIG_DIR / CODEX_HOME 可能只写在各自引擎的设置里
    const where = (ref: unknown) =>
      defaultWhere({ ...process.env, ...this.env('claude'), ...this.env('codex') }, project(ref))
    handle('scanApps', ref => {
      const w = where(ref)
      return IMPORT_APPS.map(app =>
        publicScan(app, scanApp(app, w), item =>
          // 从 Claude Code 导入的只给 Codex / 像素星空，不和 Claude Code 原生的比
          service().hasName(item.name, item.kind, w.project, app !== 'claude-code'),
        ),
      )
    })
    handle('importApp', (ref, app, keys, s) => {
      if (!IMPORT_APPS.includes(app as ImportApp)) throw new Error('不认识的软件')
      if (!Array.isArray(keys) || !keys.length || keys.length > 100 || keys.some(k => typeof k !== 'string'))
        throw new Error('先勾选要导入的项')
      const wanted = new Set(keys as string[])
      return mutate(async () => {
        const items = scanApp(app as ImportApp, where(ref)).items.filter(i => wanted.has(i.key))
        return service().importFromApp(items, checkedScope(s), {
          name: IMPORT_APP_NAMES[app as ImportApp],
          own: app === 'claude-code' ? 'claude' : app === 'antigravity' ? 'antigravity' : null,
        })
      })
    })
    handle('toggle', (id, enabled) => {
      if (typeof enabled !== 'boolean') throw new Error('开关值不正确')
      return mutate(() => service().toggle(text(id, 'id'), enabled))
    })
    handle('remove', id => mutate(() => service().remove(text(id, 'id'))))
    handle('check', (id, ref) => mutate(() => service().check(text(id, 'id'), project(ref))))
    handle('update', (id, apply) => mutate(() => service().update(text(id, 'id'), apply === true)))
    handle('skillText', (id, ref) => service().skillText(text(id, 'id'), project(ref)))
    handle('commands', ref => {
      const seen = new Set<string>()
      return [...service().commands(project(ref)), ...(ctx.extPacks?.skillCommands() ?? [])].filter(
        c => !seen.has(c.name) && !!seen.add(c.name),
      )
    })
    handle('reveal', (id, ref) => {
      shell.showItemInFolder(service().location(text(id, 'id'), project(ref)))
    })
    handle('choose', async kind => {
      const selected =
        kind === 'program'
          ? await dialog.showOpenDialog({ title: '选择命令行程序', properties: ['openFile'] })
          : await dialog.showOpenDialog({ title: '选择插件或技能目录', properties: ['openDirectory'] })
      return selected.canceled ? null : (selected.filePaths[0] ?? null)
    })
    // 扩展包的技能变了，输入框的技能列表也要刷新
    ctx.extPacks?.onChange(changed)
    // 用户常在终端里装了 skill 再切回来：窗口重新获得焦点时丢掉缓存，下一次请求重新扫描
    app.on('browser-window-focus', () => this.service?.invalidateNative())
    app.on('will-quit', () => this.service?.close())
    if (this.quota) app.on('will-quit', () => this.quota?.close())
  }
}
