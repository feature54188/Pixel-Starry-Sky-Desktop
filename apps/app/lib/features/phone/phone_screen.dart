import 'package:material_ui/material_ui.dart';

import '../../app/scope.dart';
import '../../data/tasks.dart' show ago;
import '../../i18n/i18n.dart';
import '../../local/peer_access.dart';
import '../../local/phone_session_host.dart';
import '../../ui/theme/tokens.dart';
import '../../ui/theme/type.dart';
import '../../ui/widgets.dart';
import 'phone_access_screen.dart';
import 'phone_model_screen.dart';
import 'phone_session_screen.dart';

String get _phoneTitle => L('这台手机', 'This phone');

class PhoneScope extends InheritedWidget {
  const PhoneScope({
    super.key,
    required this.host,
    required this.access,
    required super.child,
  });
  final PhoneSessionUi host;
  final PeerAccess access;

  @override
  bool updateShouldNotify(PhoneScope oldWidget) =>
      oldWidget.host != host || oldWidget.access != access;
}

void openPhone(BuildContext context) {
  final scope = context.getInheritedWidgetOfExactType<PhoneScope>();
  if (scope == null && AppScope.read(context).demo) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          L('本机会话仅在正式版中可用', 'Local sessions are unavailable in demo mode.'),
        ),
      ),
    );
    return;
  }
  final access = scope?.access ?? AppScope.read(context).connections.peerAccess;
  Navigator.of(context).push(
    MaterialPageRoute<void>(
      builder: (_) => PhoneScreen(
        host: scope?.host ?? PhoneSessionHost.instance,
        access: access,
      ),
    ),
  );
}

class PhoneButton extends StatelessWidget {
  const PhoneButton({super.key});

  @override
  Widget build(BuildContext context) => TextButton.icon(
    style: TextButton.styleFrom(
      backgroundColor: context.colors.bgSubtle,
      foregroundColor: context.colors.text,
    ),
    icon: const Icon(Icons.smartphone, size: 18),
    label: Text(_phoneTitle),
    onPressed: () => openPhone(context),
  );
}

class PhoneRow extends StatelessWidget {
  const PhoneRow({super.key, required this.onTap});
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => ListRow(
    title: _phoneTitle,
    subtitle: L('本机会话与访问权限', 'Local sessions and access'),
    leading: Icon(Icons.smartphone, color: context.colors.textSecondary),
    onTap: onTap,
  );
}

class PhoneScreen extends StatefulWidget {
  const PhoneScreen({super.key, required this.host, required this.access});
  final PhoneSessionUi host;
  final PeerAccess access;

  @override
  State<PhoneScreen> createState() => _PhoneScreenState();
}

class _PhoneScreenState extends State<PhoneScreen> {
  late Future<void> _ready = widget.host.ensureReady();
  bool _creating = false;

  void _open(String sessionId) => Navigator.of(context).push(
    MaterialPageRoute<void>(
      builder: (_) =>
          PhoneSessionScreen(host: widget.host, sessionId: sessionId),
    ),
  );

  Future<void> _create() async {
    if (_creating) return;
    var name = '';
    final title = await showPanel<String>(context, (context) {
      return SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              autofocus: true,
              decoration: InputDecoration(
                labelText: L('会话标题（选填）', 'Title (optional)'),
              ),
              onChanged: (text) => name = text,
              onSubmitted: (text) => Navigator.of(context).pop(text.trim()),
            ),
            const SizedBox(height: 20),
            PrimaryButton(
              label: L('创建', 'Create'),
              onPressed: () => Navigator.of(context).pop(name.trim()),
            ),
          ],
        ),
      );
    });
    if (title == null || !mounted) return;
    setState(() => _creating = true);
    try {
      final sessionId = await widget.host.create(
        title: title.isEmpty ? L('新对话', 'New conversation') : title,
      );
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        _open(sessionId);
      }
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            L('新建失败，请重试', 'Could not create a session. Try again.'),
          ),
        ),
      );
    } finally {
      if (mounted) setState(() => _creating = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return FutureBuilder<void>(
      future: _ready,
      builder: (context, snapshot) => ListenableBuilder(
        listenable: widget.host,
        builder: (context, _) => _screen(snapshot),
      ),
    );
  }

  Widget _screen(AsyncSnapshot<void> snapshot) {
    final ready =
        snapshot.connectionState == ConnectionState.done && !snapshot.hasError;
    final configured = ready && widget.host.configured;
    final sessions = ready
        ? widget.host.sessions()
        : const <Map<String, dynamic>>[];
    return AppScreen(
      title: _phoneTitle,
      leading: RoundIconButton(
        icon: Icons.arrow_back,
        tooltip: L('返回', 'Back'),
        onPressed: () => Navigator.of(context).pop(),
      ),
      trailing: [
        if (configured && sessions.isNotEmpty)
          RoundIconButton(
            icon: Icons.edit_square,
            tooltip: L('新对话', 'New conversation'),
            onPressed: _creating ? null : _create,
          ),
      ],
      body: ListView.builder(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 32),
        itemCount: sessions.length + 1,
        itemBuilder: (context, index) {
          if (index == 0) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _settings(ready),
                Padding(
                  padding: const EdgeInsets.fromLTRB(4, 24, 4, 8),
                  child: Text(
                    L('本机会话', 'Local sessions'),
                    style: TextStyle(
                      fontSize: Fs.title,
                      fontWeight: FontWeight.w600,
                      letterSpacing: -0.56,
                      color: context.colors.text,
                    ),
                  ),
                ),
                if (sessions.isEmpty) _empty(snapshot, configured),
              ],
            );
          }
          final session = sessions[index - 1];
          return _SessionRow(
            session: session,
            onTap: () => _open(session['id'] as String),
          );
        },
      ),
    );
  }

  Widget _settings(bool ready) {
    final host = widget.host;
    final colors = context.colors;
    return Section(
      children: [
        if (ready)
          ListRow(
            title: L('模型来源', 'Model provider'),
            subtitle: host.configured
                ? '${host.model} · ${Uri.tryParse(host.baseUrl)?.host ?? ''}'
                : L('未设置', 'Not set'),
            leading: Icon(Icons.tune, color: colors.textSecondary),
            onTap: () => openPhoneModel(context, host),
          ),
        ListRow(
          title: L('哪些电脑可以查看这台手机', 'Computer access to this phone'),
          leading: Icon(Icons.phonelink_lock, color: colors.textSecondary),
          onTap: () => Navigator.of(context).push(
            MaterialPageRoute<void>(
              builder: (_) => PhoneAccessScreen(access: widget.access),
            ),
          ),
        ),
      ],
    );
  }

  Widget _empty(AsyncSnapshot<void> snapshot, bool configured) {
    if (snapshot.hasError) {
      return EmptyState(
        icon: Icons.error_outline,
        title: L('无法读取本机会话', 'Could not load local sessions'),
        action: TextButton(
          onPressed: () => setState(() => _ready = widget.host.ensureReady()),
          child: Text(L('重试', 'Retry')),
        ),
      );
    }
    if (snapshot.connectionState != ConnectionState.done) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    return EmptyState(
      icon: Icons.forum_outlined,
      title: L('还没有会话', 'No sessions yet'),
      body: L(
        '不用连接电脑。会话保存在这台手机上，消息会发给你选择的模型服务。',
        'No computer needed. Chats are saved on this phone. Messages go to your chosen provider.',
      ),
      action: PrimaryButton(
        label: configured ? L('新对话', 'New chat') : L('设置模型来源', 'Set provider'),
        icon: configured ? Icons.edit_square : Icons.tune,
        busy: _creating,
        onPressed: configured
            ? _create
            : () => openPhoneModel(context, widget.host),
      ),
    );
  }
}

class _SessionRow extends StatelessWidget {
  const _SessionRow({required this.session, required this.onTap});
  final Map<String, dynamic> session;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final state = session['state'];
    final title = (session['title'] as String).trim();
    return ListTile(
      contentPadding: const EdgeInsets.symmetric(horizontal: 4),
      leading: Icon(
        state == 'error' ? Icons.error_outline : Icons.chat_bubble_outline,
        color: switch (state) {
          'running' => colors.statusOnline,
          'error' => colors.danger,
          _ => colors.textMuted,
        },
      ),
      title: Text(
        title.isEmpty ? L('未命名会话', 'Untitled conversation') : title,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          fontSize: Fs.ui,
          fontWeight: FontWeight.w600,
          color: colors.text,
        ),
      ),
      subtitle: Text(
        switch (state) {
          'running' => L('正在回复…', 'Replying…'),
          'error' => L('回复失败', 'Reply failed'),
          _ => session['model'] as String,
        },
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: Fs.meta, color: colors.textMuted),
      ),
      trailing: Text(
        ago(session['updatedAt'] as num),
        style: TextStyle(fontSize: Fs.meta, color: colors.textMuted),
      ),
      onTap: onTap,
    );
  }
}
