# Linux 常驻会话 Host（可选）

只用于本人已有 SSH 账户。桌面仍校验 SSH 主机指纹、按原方式认证和上传 helper。常驻的是同一份 Node helper，不是 Electron，也不是执行机 runner。没有 TCP RPC 端口、额外认证、自启、自动更新或断线抢占。

## 启用

1. 在依赖已就绪的仓库里构建（桌面与 Host 用同一版本）：

   ```sh
   cd apps/desktop
   ./node_modules/.bin/electron-vite build --config electron.remote.config.ts
   ```

   产物是 `apps/desktop/out/remote/helper.cjs`。桌面也需包含本次改动，完整构建可在仓库根目录执行 `pnpm build`。

2. 自行将产物放到本人 Linux 账户的私有目录。用 Node 22 或更新版本，在该账户独立的本机终端或已有的持久终端会话内前台运行：

   ```sh
   node ./helper.cjs host work
   ```

   `work` 是新命名空间，允许 1–24 个小写字母、数字或连字符，首字符不能是连字符。数据只初始化在 `~/.pixelsky-host/work/`，不迁移、复用或锁定普通 SSH、WSL 和桌面会话库。不要把这些数据库目录设为项目目录。Host 终端退出或系统清理登录会话仍可能终止进程。

3. 选择桌面里已保存的 SSH 机器，建议使用专用条目。只需从桌面配置 `machines.json` 确认对应的 `ssh-…` 机器 ID，不要复制或分享整个配置。完全退出桌面后，在启动**桌面进程**的环境设置 `PIXELSKY_HEADLESS_SSH`，格式为 `机器ID:命名空间`。例如在仓库根目录启动开发版（替换示例 ID）：

   ```sh
   PIXELSKY_HEADLESS_SSH=ssh-01234567-89ab-cdef-0123-456789abcdef:work pnpm dev
   ```

   在原机器列表连接该条目。匹配时 SSH 仅启动 `node <上传的helper> attach work` 桥接标准输入输出，不代启动 Host，不安装附带的像素星空 CLI。Host 不可用时连接失败，不回退普通模式。未设置时或其他机器仍走原路径，WSL 不变。取消变量并重启桌面即可恢复原模式。

## 生命周期与限制

- 私有目录及其子目录要求属于当前用户、其他人无权限，拒绝符号链接。家目录必须是本人所有的真实路径，组和其他人不可写。`rpc.sock` 权限为 `0600`，完整路径不超过 103 字节。同一 UID 的进程属于同一信任边界；这不是多租户沙箱，已有操作仍具有该账户的工作区权限。
- 只允许一个连接。第二个连接直接关闭；断线检测完成后可重连，按原方法重新读取项目、会话和待处理状态，不重放离线事件或失败请求。断开不会调用 Host 的 `shutdown`，已授权的直连引擎按自身生命周期运行，不保证每种引擎都能离线继续。
- 桌面提供的环境、网关、结算等回调断线即不可用。已有引擎进程内的网关连接可能失效，重连不会自动修复或重试旧请求。依赖桌面环境的轮次需重新准备。Host 将交给宿主审核的请求留给人工确认，不代为放行；引擎自身的权限策略仍有效。禁用 `runner:*` 和 `tunnel:*`，不改变 SSH 已有的转发机制。
- 在 Host 终端按 Ctrl+C 或发送 SIGTERM 正常关闭，释放会话资源和 socket。异常退出残留 socket 时拒绝覆盖；确认没有同名 Host 后由账户所有者处理，或改用新的命名空间。

本机验证覆盖临时私有 Unix socket、真实 RemoteRuntime 会话重连及模拟桌面回调。不代表已验证 Linux 真机、真实 SSH/WSL、外部模型或桌面界面全链路。
