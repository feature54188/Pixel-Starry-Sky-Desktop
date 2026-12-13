import 'package:material_ui/material_ui.dart';

import '../../app/scope.dart';
import '../../connection/pairing.dart';
import '../../i18n/i18n.dart';
import '../../local/peer_access.dart';
import '../../ui/theme/tokens.dart';
import '../../ui/theme/type.dart';
import '../../ui/widgets.dart';

String _accessName(String level) => switch (level) {
  'view' => L('仅查看', 'View only'),
  'act' => L(
    '允许新建会话、发送消息和停止运行',
    'Allow creating sessions, sending messages, and stopping runs',
  ),
  _ => L('关闭', 'Off'),
};

class PhoneAccessScreen extends StatefulWidget {
  const PhoneAccessScreen({super.key, required this.access});
  final PeerAccess access;

  @override
  State<PhoneAccessScreen> createState() => _PhoneAccessScreenState();
}

class _PhoneAccessScreenState extends State<PhoneAccessScreen> {
  late Future<void> _ready = widget.access.ensureReady();
  String? _saving;

  Future<void> _choose(Pairing pairing) async {
    final deviceId = pairing.deviceId;
    final access = widget.access;
    final current = access.accessFor(deviceId);
    final picked = await showPanel<String>(context, (context) {
      final colors = context.colors;
      return SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
        child: Section(
          title: '${pairing.desktopName} · ${pairing.fingerprint}',
          children: [
            for (final level in ['off', 'view', 'act'])
              ListRow(
                title: _accessName(level),
                subtitle: switch (level) {
                  'view' => L(
                    '允许读取本机会话和消息',
                    'Read local sessions and messages.',
                  ),
                  'act' => L(
                    '也可查看历史，发消息会使用本机的模型额度',
                    'Includes history. Messages use this phone’s model quota.',
                  ),
                  _ => L('不能访问本机会话', 'No access to local sessions.'),
                },
                trailing: current == level
                    ? Icon(Icons.check, color: colors.accent)
                    : const SizedBox(),
                onTap: () => Navigator.of(context).pop(level),
              ),
          ],
        ),
      );
    });
    if (!mounted || picked == null || picked == current) return;
    final stillPaired = AppScope.read(context).connections.pairings.any(
      (other) =>
          other.deviceId == deviceId && other.status == PairingStatus.paired,
    );
    if (!stillPaired) return;
    setState(() => _saving = deviceId);
    try {
      await access.setAccess(deviceId, picked);
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(L('权限未能保存，请重试', 'Could not save access. Try again.')),
        ),
      );
    } finally {
      if (mounted) setState(() => _saving = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final paired = AppScope.of(context).connections.pairings
        .where((pairing) => pairing.status == PairingStatus.paired);
    return AppScreen(
      title: L('电脑访问权限', 'Computer access'),
      leading: RoundIconButton(
        icon: Icons.arrow_back,
        tooltip: L('返回', 'Back'),
        onPressed: () => Navigator.of(context).pop(),
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 32),
        children: [
          Text(
            L('哪些电脑可以查看这台手机', 'Which computers can view this phone?'),
            style: TextStyle(
              fontSize: Fs.section,
              fontWeight: FontWeight.w600,
              color: colors.text,
            ),
          ),
          const SizedBox(height: 8),
          Text(
            L(
              '配对后默认关闭。这里仅决定电脑能否访问这台手机上的会话，与手机管理电脑的权限相互独立。',
              'Off by default. This only controls access to sessions on this phone. It does not change how your phone can manage a computer.',
            ),
            style: TextStyle(
              fontSize: Fs.list,
              height: 1.5,
              color: colors.textMuted,
            ),
          ),
          if (paired.isEmpty)
            EmptyState(
              icon: Icons.computer,
              title: L('还没有已配对的电脑', 'No paired computers'),
            )
          else
            FutureBuilder<void>(
              future: _ready,
              builder: (context, snapshot) {
                if (snapshot.hasError) {
                  return TextButton(
                    onPressed: () =>
                        setState(() => _ready = widget.access.ensureReady()),
                    child: Text(
                      L('读取失败，点此重试', 'Could not load access. Tap to retry.'),
                    ),
                  );
                }
                if (snapshot.connectionState != ConnectionState.done) {
                  return const Center(
                    child: CircularProgressIndicator(strokeWidth: 2),
                  );
                }
                return ListenableBuilder(
                  listenable: widget.access,
                  builder: (context, _) => Section(
                    title: L('已配对的电脑', 'Paired computers'),
                    children: [
                      for (final pairing in paired)
                        ListRow(
                          key: ValueKey(pairing.deviceId),
                          leading: Icon(
                            Icons.computer,
                            color: colors.textSecondary,
                          ),
                          title: pairing.desktopName,
                          subtitle: _accessName(
                            widget.access.accessFor(pairing.deviceId),
                          ),
                          trailing: _saving == pairing.deviceId
                              ? const SizedBox.square(
                                  dimension: 18,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                  ),
                                )
                              : null,
                          onTap: _saving == null
                              ? () => _choose(pairing)
                              : null,
                        ),
                    ],
                  ),
                );
              },
            ),
        ],
      ),
    );
  }
}
