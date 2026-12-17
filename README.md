# Pixel-Starry-Sky-Desktop

**像素星空**：一个桌面端 AI 编程工作台。在一个窗口里管理本机和云端机器、项目、会话，让 Claude Code、Codex 或像素星空自带的引擎（Pixel）帮你写代码。

使用平台或自定义接口的 Codex 默认通过本机派发子任务，转交附件、改用其他引擎或切回原生调度的方法见[本机跨引擎调度与审批](DELEGATION.md)。

## 在对话里查额度

直接问“我还剩多少额度？什么时候恢复？”支持并允许使用内置工具的本机对话会在引擎启动时自动加载 `pixelsky_quota`，模型按需调用 `get_current_quota`。Dot 和云端会话不加载此工具。

- 只查当前会话实际使用的像素星空平台账号或自有账号（Codex、Claude Code、Antigravity）。自定义接口或不支持查询的登录方式会返回 `unsupported`。
- 通常会复用 60 秒内的快照。想查最新数据，可说“请刷新后再查额度”，工具参数为 `{"refresh":true}`，最短刷新间隔为 5 秒。
- `stale: true` 表示部分或全部读数可能已过期，可结合采集时间 `observedAt` 判断。查询超时或读数未知时，不能据此认定额度已用尽。
- 当前会话的模型会收到线路来源和可用的额度摘要，如剩余比例、恢复时间、余额、点数和重置卡张数，不含邮箱、凭据或卡号。查询只读，不消耗重置卡，也不改变自动用卡设置。
- 在同一对话里切换线路后，新查询只读当前线路的额度，之前的查询结果和模型回答可能随对话上下文传给新线路。若在意额度隐私，建议每条线路使用独立会话。

## 下载

到 [Releases](https://github.com/feature54188/Pixel-Starry-Sky-Desktop/releases) 下载。正式版和带 `-beta` 的测试版均由 GitHub Actions 打包 Windows（安装版 exe）、macOS（dmg，Intel 和 Apple 芯片）和 Linux（AppImage 和 deb）。

还没有代码签名：

- Windows 第一次运行会提示「未知发布者」，点「更多信息 → 仍要运行」。
- macOS 第一次打开会被系统拦住，到「系统设置 › 隐私与安全性」里点「仍要打开」。macOS 上不能自动更新，有新版时会提示去下载。

## 手机与电脑双向会话

手机可独立聊天，也可让已配对的电脑查看、接着聊或新建会话。两个方向[分别授权](PEER_SESSIONS.md)。[手机本机工具](PEER_SESSIONS.md#手机本机工具)每轮默认关闭，只能在手机上启用并逐项确认，电脑不能调用。

## 预览音视频，让 Astra 听音频

在本机 Codex 会话里选 `gpt-6.3-astra`。客户端只对 Codex 的这个模型强制开启原生音频输入，不按模型来源屏蔽；服务端是否接收取决于所用线路。

- **附件**：把 WAV、MP3 或 M4A（每个不超过 20 MiB）拖进输入框，确认卡片显示「原生音频」再发送。点音视频附件卡片可预览；视频只发路径引用，不会把画面发给模型。
- **本机工具**：例如工作目录里有 `demo.wav`，可直接发给主会话：“请调用 `pixelsky_audio.read_audio({"path":"demo.wav","start":10,"duration":15})`，描述从第 10 秒开始的 15 秒里有哪些声音。”
- 工具只读当前工作目录或已授权附加目录内的文件（最多 512 MiB）。默认从第 0 秒读 30 秒，每次最多 60 秒。常规单声道或双声道 PCM16 WAV 可直接读取，MP3 等其他支持的格式需要本机 `ffmpeg`。

**隐私提醒**：原生音频附件和工具截取的声音都会发给当前模型，不是纯本地处理或先转成文字。调度时若主模型明确选中本轮音频附件，还会发给支持原生音频的子模型。

**音频较多时**，即使 token 数未达模型上限，单次请求也可能过大。本机网关按请求体总字节数计算，包含随请求发送的历史消息和音频，默认上限为 64 MiB。

仅当 Codex 直接向 `gpt-6.3-astra` 发送原生音频时，网关才会对超过 64 MiB 且不超过 80 MiB 的请求尝试转发一次。平台和自定义接口都沿用当前选定的模型和线路，网关不额外发送探测请求。能否接收取决于上游当次响应。若上游明确返回超限，该线路的上限会退回 64 MiB，持续约 30 分钟。

若遇到短时网络故障、超时或上游 5xx 错误，网关会保留首次错误。故障后约 60 秒内，或同一线路仍在处理这类大请求时，再向该线路发送同类请求会提示稍后重试，以免重复上传或误触发压缩。

收到明确的超限错误时，普通 Codex 会话每轮默认尝试一次自动恢复。原生压缩可能多次调用模型并上传部分历史音频，因此可能耗时较长并产生费用。只有确认压缩成功后，客户端才会在原会话中自动发送一次「继续」，不会重新提交原任务或附件。

沿用原线路和原模型 `gpt-6.3-astra` 时，若网关识别出超过 32 MiB 的原生压缩请求，只在发给模型生成摘要的副本中把工具返回的内嵌音频换成文字提示，保留原有文字和用户上传的音频，不改写本地记录。需要时可让工具重新读取旧音频。

旧会话因音频过多无法继续时，可先手动发送 `/compact`，确认压缩成功后再自行发送「继续」。在「设置 → 本机引擎 → 请求重试」中将重试次数设为 0 可关闭自动恢复，不影响手动压缩。单个附件过大时，请分段发送。

## 批量导入项目

在「设置 → 项目」中（也可以从项目列表的「＋ → 从其他工具导入…」进入），打开时会自动读取 Claude Code、Codex、Z Code、Kimi Code、Cursor 和 DeepSeek Harness 保存的本机项目，每个工具显示找到几个、几个可以添加；也可以手动选择项目文件夹、扫描父文件夹或粘贴路径。列表按「可添加 / 已添加 / 失效」分开显示，支持搜索、勾选和去重，添加时可以放进已有分区或新建分区；添加完留在页面上，可以继续导入下一批。

自动发现支持 Claude 的 `.claude.json`、Codex 的 `.codex-global-state.json`、Z Code 的 `setting.json` 和只读任务索引、新版 Kimi Code 的 `workspaces.json`、旧版 Kimi CLI 的 `kimi.json`，以及 Cursor 的 `workspaceStorage` 文件夹和 DeepSeek Harness 的 `storages` 文件夹。支持相应工具的目录环境变量；使用自定义位置时，也可以手动选择清单，或粘贴路径、读取每行一个绝对路径的 TXT / JSON 字符串数组。最多预览 10000 个路径，分批添加，失败项保留以便重试。

导入只登记已有项目文件夹，不搬动文件，也不迁移会话或工具设置。Z Code 的远程工作区、无项目会话和 Kimi 已删除的工作区不会导入。

## 反馈

遇到问题或想要新功能，到 [Issues](https://github.com/feature54188/Pixel-Starry-Sky-Desktop/issues/new/choose) 提交，选一个模板：

- **问题反馈（Bug）**：软件出错、显示不对、和预期不一致。
- **功能请求**：想要新功能，或改进现有功能。

提交之前：

1. 先更新到[最新版本](https://github.com/feature54188/Pixel-Starry-Sky-Desktop/releases)，看问题是否已经修好。
2. 搜一下[已有的 issue](https://github.com/feature54188/Pixel-Starry-Sky-Desktop/issues?q=is%3Aissue)，有人提过就在那里补充。
3. 一个 issue 只写一个问题或一个功能。

问题反馈请带上：

- 版本号和系统：版本号在「设置 › 关于」里能看到；系统写清楚版本，例如 Windows 11 24H2。
- 复现步骤、实际结果和期望结果。显示类的问题附上截图或录屏。
- 日志：在「设置 › 日志」点「复制最近的错误」，粘贴到「日志」一栏；需要更多信息时点「导出诊断文件」，把导出的文件拖到「截图或录屏」一栏。日志写入前已去掉密钥和令牌。

也可以在应用里的「设置 › 反馈」提交：登录像素星空账号后，团队的回复会显示在那里。

安全问题请不要公开提 issue，到[这里私下报告](https://github.com/feature54188/Pixel-Starry-Sky-Desktop/security/advisories/new)。

## 从源码运行

需要：Node 22+、pnpm 11（版本以根目录 `package.json` 的 `packageManager` 为准）。

```bash
pnpm install       # 安装依赖（会下载 Electron）
pnpm dev           # 开发模式
pnpm dev:demo      # 开发模式（演示数据）
pnpm check         # 类型检查、测试、ESLint、Prettier
pnpm dist          # 打包 Windows 安装包到 apps/desktop/release/
```

macOS、Linux 的安装包要在对应系统上打：`pnpm --filter @pixelsky/desktop dist:mac`、`pnpm --filter @pixelsky/desktop dist:linux`。

如需通过 SSH 连接自己在 Linux 上启动的常驻会话 Host，见[启用方式与限制](HEADLESS.md)。

**Electron 下载失败（`fetch failed`）**：电脑走代理时，Node 默认不使用系统代理。设置 `NODE_USE_ENV_PROXY=1` 后重装：

```bash
NODE_USE_ENV_PROXY=1 node node_modules/.pnpm/electron@*/node_modules/electron/install.js
```
