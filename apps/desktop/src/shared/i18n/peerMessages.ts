export const peerMessages = {
  'peer.title': { zh: '设备会话', en: 'Device sessions' },
  'peer.local': { zh: '返回本机', en: 'Back to desktop' },
  'peer.pair': { zh: '配对与管理', en: 'Pair & manage' },
  'peer.refresh': { zh: '刷新设备和会话', en: 'Refresh devices and sessions' },
  'peer.unsupported': {
    zh: '当前环境不支持设备会话。请使用新版桌面客户端。',
    en: 'Device sessions are unavailable here. Use the latest desktop app.',
  },
  'peer.noHosts': {
    zh: '暂无可用手机。请先配对，再在手机上允许这台电脑访问会话。',
    en: 'No phones available. Pair a phone, then grant this computer access on your phone.',
  },
  'peer.oldPhone': {
    zh: '已连接的手机未提供会话。请更新手机应用、检查授权后刷新。',
    en: 'No connected phone offers sessions. Update the phone app, check permissions, then refresh.',
  },
  'peer.chooseHost': { zh: '选择手机', en: 'Choose a phone' },
  'peer.offline': { zh: '离线', en: 'Offline' },
  'peer.offlineCache': {
    zh: '手机离线 · 只读缓存 · 会话更新于 {time}',
    en: 'Phone offline · Read-only copy · Session updated {time}',
  },
  'peer.cached': {
    zh: '尚未同步 · 只读缓存 · 会话更新于 {time}',
    en: 'Not synced yet · Read-only copy · Session updated {time}',
  },
  'peer.offlineHint': {
    zh: '手机离线，暂时无法查看会话。请在手机上打开应用并检查连接。',
    en: 'This phone is offline. Open the app on your phone and check the connection.',
  },
  'peer.off': { zh: '待授权', en: 'Not authorized' },
  'peer.offHint': {
    zh: '请在手机上允许这台电脑查看或操作会话。若没有授权选项，请先更新手机应用。',
    en: 'Allow this computer to view or control sessions on your phone. Update the phone app if this option is missing.',
  },
  'peer.view': { zh: '只读', en: 'View only' },
  'peer.act': { zh: '可操作', en: 'Can control' },
  'peer.revoked': {
    zh: '手机授权已撤销或配对已取消。已清除会话内容。',
    en: 'Access was revoked or pairing ended. Session data has been cleared.',
  },
  'peer.loading': { zh: '正在加载…', en: 'Loading…' },
  'peer.hostsFailed': {
    zh: '无法读取设备，请检查连接后刷新。',
    en: 'Cannot load devices. Check the connection and refresh.',
  },
  'peer.listFailed': {
    zh: '无法读取会话列表。请检查手机应用版本和授权后刷新。',
    en: 'Cannot list sessions. Check the phone app version and permissions, then refresh.',
  },
  'peer.sessions': { zh: '手机会话', en: 'Phone sessions' },
  'peer.create': { zh: '新建会话', en: 'New session' },
  'peer.creating': { zh: '正在新建…', en: 'Creating…' },
  'peer.createHint': {
    zh: '将在手机「{name}」上新建会话，使用该手机配置的模型。',
    en: 'Create a session on “{name}” using the model configured on that phone.',
  },
  'peer.needsModel': {
    zh: '请先在所选手机上配置聊天模型，再新建会话。',
    en: 'Set up a chat model on the selected phone before creating a session.',
  },
  'peer.createFailed': {
    zh: '新建失败，请检查手机应用版本、连接和操作权限。',
    en: 'Could not create a session. Check the phone app version, connection and permissions.',
  },
  'peer.createdMissing': {
    zh: '手机已新建会话，但暂时无法打开。请刷新列表。',
    en: 'The phone created the session, but it could not be opened. Refresh the list.',
  },
  'peer.empty': { zh: '这部手机上还没有会话。', en: 'No sessions on this phone yet.' },
  'peer.chooseSession': {
    zh: '选择一个会话查看历史和实时输出',
    en: 'Select a session to see its history and live output',
  },
  'peer.untitled': { zh: '未命名会话', en: 'Untitled session' },
  'peer.idle': { zh: '空闲', en: 'Idle' },
  'peer.running': { zh: '运行中', en: 'Running' },
  'peer.error': { zh: '运行出错', en: 'Failed' },
  'peer.readFailed': { zh: '无法更新会话，请刷新重试。', en: 'Could not update this session. Refresh to retry.' },
  'peer.older': { zh: '加载更早的消息', en: 'Load earlier messages' },
  'peer.olderFailed': { zh: '更早的消息加载失败，请重试。', en: 'Could not load earlier messages. Try again.' },
  'peer.noMessages': { zh: '还没有消息', en: 'No messages yet' },
  'peer.newOutput': { zh: '有新输出', en: 'New output' },
  'peer.latest': { zh: '回到最新', en: 'Jump to latest' },
  'peer.user': { zh: '用户', en: 'User' },
  'peer.assistant': { zh: '助手', en: 'Assistant' },
  'peer.readOnly': {
    zh: '只读会话，请在手机上授予操作权限。',
    en: 'View only. Grant control on the phone to take action.',
  },
  'peer.input': { zh: '发送消息到这部手机…', en: 'Send a message to this phone…' },
  'peer.busy': {
    zh: '手机正在生成回复。可以继续编辑草稿，结束后再发送。',
    en: 'The phone is generating a reply. You can edit your draft and send it when the run ends.',
  },
  'peer.tooLong': {
    zh: '消息超过 64 KiB（UTF-8），请缩短后再发送。',
    en: 'Message exceeds 64 KiB (UTF-8). Shorten it before sending.',
  },
  'peer.send': { zh: '发送', en: 'Send' },
  'peer.stop': { zh: '停止运行', en: 'Stop run' },
  'peer.sendFailed': {
    zh: '发送失败，请检查手机连接与权限。',
    en: 'Send failed. Check the phone connection and access.',
  },
  'peer.stopFailed': { zh: '停止失败，请刷新查看运行状态。', en: 'Stop failed. Refresh to check the run status.' },
}
