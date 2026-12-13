import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../data/retry.dart';
import '../../i18n/i18n.dart';
import '../../local/local_phone_tools.dart';
import '../../local/phone_session_host.dart';
import '../../protocol/json.dart';
import '../../ui/markdown.dart';
import '../../ui/theme/theme.dart';
import '../../ui/theme/tokens.dart';
import '../../ui/theme/type.dart';
import '../../ui/widgets.dart';
import '../session/items.dart' show UserBubble;
import 'phone_model_screen.dart';
import 'phone_tool_prompt.dart';

typedef _ToolTarget = ({String model, String service});
typedef _Approval = ({PhoneToolRequest request, Completer<bool> decision});

class PhoneSessionScreen extends StatefulWidget {
  const PhoneSessionScreen({
    super.key,
    required this.host,
    required this.sessionId,
  });
  final PhoneSessionUi host;
  final String sessionId;

  @override
  State<PhoneSessionScreen> createState() => _PhoneSessionScreenState();
}

class _PhoneSessionScreenState extends State<PhoneSessionScreen>
    with WidgetsBindingObserver {
  final _draft = TextEditingController();
  final _scroll = ScrollController();
  final _messages = <Json>[];
  Json? _session;
  String? _before;
  SendAttempt? _attempt;
  bool _busy = false;
  String? _error;
  ModalRoute<dynamic>? _route;
  _ToolTarget? _target;
  LocalPhoneTools? _tools;
  String? _toolTurn;
  _Approval? _approval;

  bool get _foreground =>
      mounted &&
      _route?.isCurrent == true &&
      WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed;

  _ToolTarget get _destination =>
      (model: widget.host.model, service: widget.host.baseUrl);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _readLatest();
    widget.host.addListener(_refresh);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _route = ModalRoute.of(context);
    if (!_foreground) _cancelTools();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed && _target != null) {
      setState(_cancelTools);
    }
  }

  @override
  void didUpdateWidget(PhoneSessionScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_samePage(oldWidget)) return;
    _cancelTools();
    oldWidget.host.removeListener(_refresh);
    widget.host.addListener(_refresh);
    _draft.clear();
    _messages.clear();
    _attempt = null;
    _busy = false;
    _error = null;
    _readLatest();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    widget.host.removeListener(_refresh);
    _cancelTools();
    _draft.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _refresh() => setState(_readLatest);

  void _toggleTools() {
    if (!_foreground || _busy) return;
    if (_target != null) {
      setState(_cancelTools);
    } else if (_session?['state'] != 'running') {
      setState(() => _target = _destination);
    }
  }

  void _cancelTools() {
    _target = null;
    _toolTurn = null;
    final tools = _tools;
    _tools = null;
    final approval = _approval;
    _approval = null;
    approval?.decision.complete(false);
    tools?.cancel();
  }

  bool _matchesTurn(Json? session) {
    final turn = str(session?['turnId']);
    if (session?['state'] != 'running' ||
        turn == null ||
        session?['model'] != _target?.model ||
        _destination != _target) {
      return false;
    }
    _toolTurn ??= turn;
    return _toolTurn == turn;
  }

  bool _canApprove() {
    if (!_foreground || _tools == null) return false;
    try {
      return _matchesTurn(obj(widget.host.read(widget.sessionId)['session']));
    } catch (_) {
      return false;
    }
  }

  Future<bool> _confirm(LocalPhoneTools tools, PhoneToolRequest request) {
    if (_tools != tools || _approval != null || !_canApprove()) {
      return Future.value(false);
    }
    final approval = (request: request, decision: Completer<bool>());
    setState(() => _approval = approval);
    unawaited(
      request.cancelled.then((_) {
        if (_approval == approval) setState(_cancelTools);
      }),
    );
    return approval.decision.future;
  }

  void _decide(_Approval approval, bool allow) {
    if (_approval != approval) return;
    if (!_canApprove()) {
      setState(_cancelTools);
      return;
    }
    setState(() => _approval = null);
    approval.decision.complete(allow);
  }

  void _readLatest() {
    try {
      final page = widget.host.read(widget.sessionId);
      _session = obj(page['session']);
      final latest = objList(page['messages']);
      final overlap = latest.isEmpty
          ? -1
          : _messages.lastIndexWhere(
              (message) => message['id'] == latest.first['id'],
            );
      if (overlap < 0) {
        _messages.clear();
        _before = str(page['before']);
      } else {
        _messages.removeRange(overlap, _messages.length);
      }
      _messages.addAll(latest);
    } catch (_) {
      _session = null;
    }
    if (_target == null) return;
    if (_session == null || _target != _destination) {
      _cancelTools();
    } else if (_session?['state'] == 'running') {
      if (_tools == null || !_matchesTurn(_session)) _cancelTools();
    } else if (_tools != null && (!_busy || _toolTurn != null)) {
      _cancelTools();
    }
  }

  void _older() {
    if (_before == null) return;
    try {
      final page = widget.host.read(widget.sessionId, before: _before);
      setState(() {
        _messages.insertAll(0, objList(page['messages']));
        _before = str(page['before']);
      });
    } catch (_) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            L('无法读取更早的消息，请重试', 'Could not load older messages. Try again.'),
          ),
        ),
      );
    }
  }

  Future<void> _send() async {
    final draft = _draft.text;
    final text = draft.trim();
    if (_busy || text.isEmpty || _session?['state'] == 'running') return;
    final page = widget;
    if (_target != null) {
      if (!_foreground || _target != _destination) {
        setState(_cancelTools);
        return;
      }
      late final LocalPhoneTools tools;
      tools = LocalPhoneTools(confirm: (request) => _confirm(tools, request));
      _tools = tools;
    }
    final attempt = attemptFor(_attempt, text, uuid);
    setState(() {
      _attempt = attempt;
      _busy = true;
      _error = null;
    });
    try {
      await page.host.send(page.sessionId, text, attempt.id, tools: _tools);
      if (!_samePage(page)) return;
      if (_tools != null && !_canApprove()) _cancelTools();
      _attempt = null;
      if (_draft.text == draft) _draft.clear();
      if (_scroll.hasClients) _scroll.jumpTo(0);
    } catch (_) {
      if (_samePage(page)) {
        _cancelTools();
        _error = L(
          '发送失败，请检查消息长度和模型设置后重试。',
          'Could not send. Check the message length and provider settings.',
        );
      }
    } finally {
      if (_samePage(page)) setState(() => _busy = false);
    }
  }

  bool _samePage(PhoneSessionScreen page) =>
      mounted && widget.host == page.host && widget.sessionId == page.sessionId;

  Future<void> _stop(String turnId) async {
    if (_busy) return;
    final page = widget;
    setState(() {
      _cancelTools();
      _busy = true;
      _error = null;
    });
    try {
      await widget.host.stop(widget.sessionId, turnId);
    } catch (_) {
      if (_samePage(page)) {
        _error = L('停止失败，请重试。', 'Could not stop the reply. Try again.');
      }
    } finally {
      if (_samePage(page)) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final approval = _approval;
    final target = _target;
    return PopScope(
      canPop: approval == null,
      onPopInvokedWithResult: (didPop, _) {
        if (didPop) {
          _cancelTools();
        } else if (approval != null) {
          _decide(approval, false);
        }
      },
      child: Stack(
        children: [
          ExcludeFocus(excluding: approval != null, child: _page(context)),
          if (approval != null && target != null) ...[
            ModalBarrier(dismissible: false, color: context.colors.scrim),
            PhoneToolPrompt(
              key: ObjectKey(approval.request),
              request: approval.request,
              model: target.model,
              service: Uri.parse(target.service).origin,
              onDecision: (allow) => _decide(approval, allow),
            ),
          ],
        ],
      ),
    );
  }

  Widget _page(BuildContext context) {
    final session = _session;
    final host = widget.host;
    final model = session != null && session['state'] == 'running'
        ? session['model'] as String
        : host.model;
    return AppScreen(
      title: str(session?['title']) ?? L('本机会话', 'Local session'),
      subtitle: [
        L('这台手机', 'This phone'),
        if (model.isNotEmpty) model,
      ].join(' · '),
      leading: RoundIconButton(
        icon: Icons.arrow_back,
        tooltip: L('返回', 'Back'),
        onPressed: () => Navigator.of(context).pop(),
      ),
      trailing: [
        RoundIconButton(
          icon: Icons.tune,
          tooltip: L('模型来源', 'Model provider'),
          onPressed: () => openPhoneModel(context, host),
        ),
      ],
      body: session == null
          ? SingleChildScrollView(
              child: EmptyState(
                icon: Icons.error_outline,
                title: L('无法读取此会话', 'Could not read this session'),
                action: TextButton(
                  onPressed: _refresh,
                  child: Text(L('重试', 'Retry')),
                ),
              ),
            )
          : _history(),
      bottom: session == null ? null : _composer(context, session),
    );
  }

  Widget _history() {
    if (_messages.isEmpty) {
      return SingleChildScrollView(
        child: EmptyState(
          icon: Icons.chat_bubble_outline,
          title: L('开始对话', 'Start a conversation'),
          body: L('消息会发送给所选模型服务。', 'Messages go to your chosen provider.'),
        ),
      );
    }
    return ListView.builder(
      controller: _scroll,
      reverse: true,
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 12),
      itemCount: _messages.length + (_before == null ? 0 : 1),
      itemBuilder: (context, index) {
        if (index == _messages.length) {
          return TextButton(
            onPressed: _older,
            child: Text(L('加载更早的消息', 'Load earlier messages')),
          );
        }
        final message = _messages[_messages.length - 1 - index];
        final text = message['text'] as String;
        return Padding(
          key: ValueKey(message['id']),
          padding: const EdgeInsets.symmetric(vertical: 6),
          child: message['role'] == 'user'
              ? UserBubble(text: text)
              : SelectionArea(child: ReplyMarkdown(text)),
        );
      },
    );
  }

  Widget _composer(BuildContext context, Json session) {
    final colors = context.colors;
    final target = _target;
    final running = session['state'] == 'running';
    final turnId = str(session['turnId']);
    final error =
        _error ??
        (session['state'] == 'error'
            ? L(
                '回复失败，请检查网络和模型来源后重试。',
                'Reply failed. Check your connection and provider settings.',
              )
            : null);
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 10),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (target != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 0, 8, 6),
              child: Text(
                L(
                  '本轮工具已开启 · 每次操作需确认',
                  'Tools on for this turn · Ask every time',
                ),
                style: TextStyle(
                  color: colors.accentText,
                  fontSize: Fs.meta,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          if (error != null || running)
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 0, 8, 6),
              child: Text(
                error ?? L('正在回复…', 'Replying…'),
                style: TextStyle(
                  fontSize: Fs.meta,
                  color: error == null ? colors.textMuted : colors.danger,
                ),
              ),
            ),
          if (!widget.host.configured && !running)
            PrimaryButton(
              label: L('设置模型来源', 'Set provider'),
              onPressed: () => openPhoneModel(context, widget.host),
            )
          else
            Container(
              padding: const EdgeInsets.fromLTRB(14, 4, 4, 4),
              decoration: BoxDecoration(
                color: colors.bgSurface,
                borderRadius: BorderRadius.circular(Radii.composer + 4),
                border: Border.all(color: colors.borderComposer),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  if (!running || target != null)
                    IconButton(
                      tooltip: target == null
                          ? L('启用本轮工具', 'Enable tools for this turn')
                          : L('关闭本轮工具', 'Disable tools for this turn'),
                      isSelected: target != null,
                      style: IconButton.styleFrom(
                        backgroundColor: target == null
                            ? null
                            : colors.accentSoft,
                        foregroundColor: target == null
                            ? colors.textMuted
                            : colors.accentText,
                      ),
                      icon: const Icon(Icons.build_outlined, size: 20),
                      selectedIcon: const Icon(Icons.build, size: 20),
                      onPressed: _busy ? null : _toggleTools,
                    ),
                  Expanded(
                    child: TextField(
                      controller: _draft,
                      minLines: 1,
                      maxLines: 5,
                      keyboardType: TextInputType.multiline,
                      style: TextStyle(fontSize: Fs.prose, color: colors.text),
                      decoration: InputDecoration(
                        hintText: L('输入消息', 'Message'),
                        border: InputBorder.none,
                      ),
                    ),
                  ),
                  ValueListenableBuilder(
                    valueListenable: _draft,
                    builder: (context, draft, _) {
                      final VoidCallback? action;
                      if (_busy) {
                        action = null;
                      } else if (running) {
                        action = turnId == null ? null : () => _stop(turnId);
                      } else {
                        action = draft.text.trim().isEmpty ? null : _send;
                      }
                      return IconButton.filled(
                        style: IconButton.styleFrom(
                          backgroundColor: colors.btnPrimaryBg,
                          foregroundColor: colors.btnPrimaryText,
                        ),
                        icon: Icon(
                          running ? Icons.stop_rounded : Icons.arrow_upward,
                          size: 20,
                        ),
                        tooltip: running ? L('停止', 'Stop') : L('发送', 'Send'),
                        onPressed: action,
                      );
                    },
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}
