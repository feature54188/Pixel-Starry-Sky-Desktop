# 本机跨引擎调度

Codex、Claude Code、Pixel 和 Antigravity 都能派发和接收任务；oh-my-pi（OMP）只能接任务，Dot 不参与。调度只在本机进行，不跨设备，不取代引擎原生的子智能体。默认没有模板，调度不开启。

## 试派一次

1. 打开「设置 › 子智能体」，展开「跨引擎调度」，点「新建模板」。没有可选模型时，先在「模型通道」配置来源，再点「刷新可用模型」。
2. 例如本机 Claude Code 已就绪，依次选「引擎」Claude Code、「来源」自有和列表里实际可用的模型。「名称」填 `文案校对`，「擅长什么」填 `检查中文错别字和重复用词，给出修订句和理由`。点「保存」，新模板即启用，可用列表里的开关停用。
3. 回到本机 Codex 主会话。工具在**下一轮**加载，不会插入正在运行的轮次。可直接发送：

> 请用 `pixelsky_delegation` 的 `list_subagent_templates` 找到「文案校对」，把它的 `id` 作为 `templateId` 调用 `spawn_subagent`。任务是：校对“请先先保存文件。”，给出修订句和理由。等子任务完成后告诉我结果；需要审批时提醒我。

派发后，点主会话顶部的「子任务」看状态和结果。显示「待审批」时，点「打开子会话」处理；排队、运行或待审批时可点「停止」。想追问，等这一轮结束后告诉主模型：“请在刚才的子会话里再给一个更简短的版本。”

## 试传附件：先核对图文，再听录音

选一个标有「支持图片」的模板。要连做两轮，请用同时标有「原生音频」的 Codex `gpt-6.3-astra` 模板，主会话也可选这个模型。能力标记是预估，实际接收取决于所用线路。

1. 把一张写着“周三”的 `海报.png` 和内容为“周四”的小文件 `通知.txt` 拖进主会话，连同这句话一起发送：

   > 请调用 `list_subagent_attachments`，只取海报和通知的 `id`。用 `list_subagent_templates` 找到 `imageInput` 和 `audioInput` 都为真的模板。调用 `spawn_subagent`，用模板 `id` 作 `templateId`，两个附件 `id` 组成 `attachmentIds`，`prompt` 为“分别读出图文中的星期，指出差异”。等完成后报告差异和任务 `id`。

2. 等子任务空闲，下一轮附上读着“周四”的 `录音.wav`，发送：

   > 请重新调用 `list_subagent_attachments`，只把录音的 `id` 放进 `attachmentIds`。用上次任务的 `id` 作 `taskId`，调用 `send_subagent`，`prompt` 为“听录音，判断它和刚才哪份材料一致”。等完成后报告结果。

在「子任务」里检查两次是否为同一子会话，第二次应只新增录音，答案应是“通知”。没有 Astra 时，第一轮只要求 `imageInput` 为真即可，不做第二轮。

## 主模型怎么用 MCP 工具

- 主模型自行决定是否派发，可先用 `list_subagent_templates` 按专长挑选已启用且可用的模板，再给 `spawn_subagent` 传 `templateId` 和 `prompt`（任务及必要上下文）。
- `list_subagent_attachments` 只列本轮用户消息中可转发的附件元数据（`id`、`kind`、`name`、`bytes`），不返回路径或内容。`attachmentIds` 省略就不转发，指定时限 1–10 个不同的本轮 ID。不能传路径、工具输出或旧 ID；换轮后要重传的文件须重新附上并列出。
- 先按所选附件筛选模板：内联纯文本（`text`）无需额外能力，图片（`image`）需 `imageInput`，音频（`audio`）需 `audioInput`，仅 Codex 的 `gpt-6.3-astra` 支持。视频仅供预览，主会话只收路径引用，不在可转发列表中。
- 省略 `templateId` 时，筛选后只有一个可用模板就直接选它；有多个时，按 `prompt` 与名称、专长重合的关键词数打分。最高分并列或全为零时不派发。指定模板或跟进时，能力不符会拒绝，不会换模板或丢掉附件继续。
- `list_subagents` 列出当前主会话的任务摘要。用返回的 `id` 作 `taskId`，可用 `read_subagent` 读结果、`stop_subagent` 停止。`wait_subagent` 每次最多等 30 秒，到时返回状态，不会停止任务。
- `send_subagent` 用原 `taskId` 和新 `prompt` 跟进，复用已空闲的子会话。原模板须仍启用、可用且引擎、来源和模型未变。停用模板后仍可查看和停止已有任务。

## 谁来审批

- 新子会话默认「每次询问」（`ask`），不继承「完全放行」。只有主会话已开启「自动审核」、在「设置 › 本机引擎 › 所有引擎通用 › 自动审核模型」明确选了统一审核目标（不是「默认」），且子引擎支持审核，才以 `auto` 启动。OMP 始终询问。
- 主会话退出自动审核，或清空、更换统一审核目标时，正在使用原生自动审核的子轮次会被中断；外部审核迟到的放行结果不再生效，需人工确认。
- 跟进时会重新检查权限。主会话已降权或目标已撤销时，不能按原来的 `auto` 继续。打开子会话切到「每次询问」再跟进，或重新派发。已降为询问的子会话不能再升权。

## 使用限制

- **权限**：主会话在计划模式下不能派发或跟进。隔离或限制了工具的频道会话不加载调度工具。子会话不能通过这套工具递归派发。
- **费用**：子任务按所选模板的来源（自有、自定义接口或平台分组）消耗额度。来源不可用时不会自动换用其他来源。本机调度不代表模型离线运行。
- **目录**：项目内的子会话与主会话共用工作目录，别同时改同一文件。普通无项目对话的子会话有自己的独立目录。
- **并发与超时**：点「并发 2 · 超时 30 分钟」调整。所有主会话共享并发上限（默认 2，可设 1–8），满额时拒绝新派发。每轮默认超时 30 分钟（可设 1–180），等待审批也占并发、计入超时。

## 离线验证

依赖已安装后，从仓库根目录运行（需允许本机回环连接和启动子进程）：

```sh
cd apps/desktop
node_modules/.bin/vitest run src/main/engine/delegation-integration.test.ts
node_modules/.bin/vitest run src/main/engine/delegation-mcp.test.ts \
  src/main/core/delegation/attachments.test.ts src/main/core/delegation/service.test.ts \
  src/main/subagents/templates.test.ts src/main/subagents/catalog.test.ts
cd ../../packages/engine
node_modules/.bin/vitest run test/delegation.test.ts
```

首条 Vitest 命令用真实 MCP 回环、会话宿主和模拟的 Codex / Claude CLI，检查双向派发、附件转发、跟进、目录、任务隔离和停止。后两条检查附件范围、工具权限、并发、超时、模板选择与审核撤权。不需要真实账号，不能据此确认真实模型会调用工具、实际计费或其他引擎的端到端行为。
