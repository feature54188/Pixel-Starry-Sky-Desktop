import 'dart:io';
import 'dart:ui' show ImageByteFormat;

import 'package:flutter/rendering.dart' show RenderRepaintBoundary;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:pixelsky_app/app/app.dart';
import 'package:pixelsky_app/app/background.dart';
import 'package:pixelsky_app/app/scope.dart';
import 'package:pixelsky_app/app/settings.dart';
import 'package:pixelsky_app/connection/connections.dart';
import 'package:pixelsky_app/connection/pair.dart';
import 'package:pixelsky_app/connection/pairing.dart';
import 'package:pixelsky_app/connection/storage.dart';
import 'package:pixelsky_app/data/desktop_lists.dart';
import 'package:pixelsky_app/data/list_cache.dart';
import 'package:pixelsky_app/demo/demo.dart';
import 'package:pixelsky_app/features/phone/phone_screen.dart';
import 'package:pixelsky_app/local/peer_access.dart';
import 'package:pixelsky_app/local/phone_session_host.dart';
import 'package:pixelsky_app/platform/notifier.dart';
import 'package:pixelsky_app/ui/markdown.dart';

const _previewFont = String.fromEnvironment('PHONE_PREVIEW_FONT');
const _boundary = ValueKey('phone-preview');
const _provider = 'https://model.example.invalid/v1';
const _accessTitle = '哪些电脑可以查看这台手机';

class _Host extends Fake with ChangeNotifier implements PhoneSessionHost {
  int loads = 0;
  String? title;
  String? question;
  String? answer;
  String? stopped;
  String state = 'idle';
  bool reject = false;
  final keys = <String?>[];
  final attempts = <String>[];
  final cursors = <String>[];

  @override
  Future<void> ensureReady() async {
    loads++;
  }

  @override
  String baseUrl = '';

  @override
  String model = '';

  @override
  bool get configured => model.isNotEmpty;

  @override
  Future<void> configure({
    required String baseUrl,
    required String model,
    String? apiKey,
  }) async {
    if (baseUrl == 'http://invalid.example') {
      throw ArgumentError('private error');
    }
    this.baseUrl = baseUrl;
    this.model = model;
    keys.add(apiKey);
    notifyListeners();
  }

  @override
  Future<String> create({String? title}) async {
    this.title = title;
    notifyListeners();
    return 'phone-chat';
  }

  @override
  List<Map<String, dynamic>> sessions() => [
    if (title != null)
      {
        'id': 'phone-chat',
        'title': title,
        'model': model,
        'state': state,
        'updatedAt': DateTime.now().millisecondsSinceEpoch,
        'turnId': state == 'running' ? 'live-turn' : null,
      },
  ];

  @override
  Map<String, dynamic> read(String sessionId, {String? before}) {
    expect(sessionId, 'phone-chat');
    if (before != null) cursors.add(before);
    return {
      'session': sessions().single,
      'messages': [
        if (before != null)
          {'id': 'older', 'role': 'user', 'text': '上一页的消息', 'createdAt': 1}
        else ...[
          if (question != null)
            {'id': 'ask', 'role': 'user', 'text': question, 'createdAt': 2},
          if (answer != null)
            {
              'id': 'reply',
              'role': 'assistant',
              'text': answer,
              'createdAt': 3,
            },
        ],
      ],
      'before': before == null && question != null ? 'previous' : null,
      'seq': 1,
    };
  }

  @override
  Future<void> send(
    String sessionId,
    String text,
    String clientMessageId, {
    PhoneToolSession? tools,
  }) async {
    expect(tools, isNull);
    expect(sessionId, 'phone-chat');
    attempts.add(clientMessageId);
    if (reject) throw StateError('private error');
    question = text;
    state = 'running';
    notifyListeners();
  }

  void reply(String text, {String status = 'running'}) {
    answer = text;
    state = status;
    notifyListeners();
  }

  @override
  Future<void> stop(String sessionId, String turnId) async {
    stopped = '$sessionId/$turnId';
    state = 'idle';
    notifyListeners();
  }
}

Future<void> _preview(WidgetTester tester, String name) async {
  if (_previewFont.isEmpty) return;
  await tester.pumpAndSettle();
  final boundary = tester.renderObject<RenderRepaintBoundary>(
    find.byKey(_boundary),
  );
  await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: 2);
    try {
      final bytes = await image.toByteData(format: ImageByteFormat.png);
      final file = File('build/phone-preview/$name.png');
      await file.parent.create(recursive: true);
      await file.writeAsBytes(bytes!.buffer.asUint8List());
    } finally {
      image.dispose();
    }
  });
}

Future<void> _tap(WidgetTester tester, Finder target) async {
  await tester.pump();
  await tester.ensureVisible(target);
  await tester.pump();
  await tester.tap(target);
  await tester.pumpAndSettle();
}

Future<void> _app(
  WidgetTester tester,
  Future<void> Function(_Host host, PeerAccess access, Connections connections)
  verify, {
  bool paired = false,
  bool locked = false,
  bool injectPhone = true,
}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  final host = _Host();
  final access = PeerAccess();
  final desktop = DemoDesktop();
  final laptop = DemoDesktop();
  final connections = Connections(
    store: MemoryPairingStore([
      if (paired) ...[
        desktop.pairing,
        Pairing.fromJson({
          ...laptop.pairing.toJson(),
          'deviceId': 'second-device',
          'desktopId': 'second-desktop',
          'desktopName': '演示笔记本',
          'origin': 'https://laptop.invalid',
        })!,
      ],
    ]),
    connect: (url, protocols) =>
        (url.host == 'laptop.invalid' ? laptop : desktop).accept(
          url,
          protocols,
        ),
    peerAccess: access,
  );
  await connections.load();
  final settings = AppSettings(persist: false)
    ..language = LanguageChoice.zh
    ..lock = locked;
  final notifier = NoopNotifier();
  final lists = DesktopLists(connections, cache: ListCache(MemoryCacheStore()));
  Widget wrap(Widget child) => injectPhone
      ? PhoneScope(host: host, access: access, child: child)
      : child;
  try {
    await tester.pumpWidget(
      RepaintBoundary(
        key: _boundary,
        child: wrap(
          PixelSkyApp(
            services: AppServices(
              connections: connections,
              api: IoBridgeApi(),
              lists: lists,
              settings: settings,
              notifier: notifier,
              watcher: BackgroundWatcher(
                notifier: notifier,
                settings: settings,
              ),
              demo: true,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await verify(host, access, connections);
  } finally {
    await tester.pumpWidget(const SizedBox());
    lists.dispose();
    connections.dispose();
    desktop.dispose();
    laptop.dispose();
    host.dispose();
    access.dispose();
    await tester.pump(const Duration(seconds: 30));
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  if (_previewFont.isNotEmpty) {
    setUpAll(() async {
      final font = FontLoader('Roboto')
        ..addFont(File(_previewFont).readAsBytes().then(ByteData.sublistView));
      final icons = FontLoader('MaterialIcons')
        ..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf'));
      await font.load();
      await icons.load();
    });
  }

  testWidgets('演示模式未注入 PhoneScope 时只提示，不打开真实本机会话', (tester) async {
    await _app(tester, (host, access, connections) async {
      await _tap(tester, find.text('这台手机'));
      expect(find.text('本机会话仅在正式版中可用'), findsOneWidget);
      expect(find.byType(PhoneScreen), findsNothing);
      expect(find.text('扫二维码'), findsOneWidget);
    }, injectPhone: false);
  });

  testWidgets('未配对时设置来源、新建、流式更新、停止和翻页，返回仍能配对', (tester) async {
    await _app(tester, (host, access, connections) async {
      expect(connections.pairings, isEmpty);
      expect(find.text('扫二维码'), findsOneWidget);
      await _preview(tester, 'welcome');
      await _tap(tester, find.text('这台手机'));
      await _tap(tester, find.text(_accessTitle));
      expect(find.text('还没有已配对的电脑'), findsOneWidget);
      await _tap(tester, find.byIcon(Icons.arrow_back));
      await _tap(tester, find.text('设置模型来源'));
      final fields = find.byType(TextField);
      await tester.enterText(fields.at(0), _provider);
      await tester.enterText(fields.at(1), 'demo-chat');
      await _preview(tester, 'provider');
      await _tap(tester, find.text('保存'));
      await _tap(tester, find.text('新对话'));
      await tester.enterText(find.byType(TextField), '周末观星计划');
      await _tap(tester, find.text('创建'));
      expect(host.title, '周末观星计划');
      expect(find.text('开始对话'), findsOneWidget);
      const question = '观星前要准备什么？';
      await tester.enterText(find.byType(TextField), question);
      await tester.pump();
      host.reject = true;
      await _tap(tester, find.byTooltip('发送'));
      expect(find.textContaining('发送失败'), findsOneWidget);
      expect(find.textContaining('private error'), findsNothing);
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        question,
      );
      host.reject = false;
      await _tap(tester, find.byTooltip('发送'));
      expect(host.attempts, hasLength(2));
      expect(host.attempts.first, isNotEmpty);
      expect(host.attempts.last, host.attempts.first);
      expect(find.text('正在回复…'), findsOneWidget);
      host.reply('先看天气');
      await tester.pump();
      expect(
        tester.widget<ReplyMarkdown>(find.byType(ReplyMarkdown)).text,
        '先看天气',
      );
      await _tap(tester, find.text('加载更早的消息'));
      expect(host.cursors, ['previous']);
      host.reply('先看天气，再选一个远离城市灯光的地点。');
      await tester.pump();
      expect(find.text('上一页的消息'), findsOneWidget);
      expect(find.text(question), findsOneWidget);
      expect(
        tester.widget<ReplyMarkdown>(find.byType(ReplyMarkdown)).text,
        contains('远离城市'),
      );
      await _preview(tester, 'streaming');
      await tester.enterText(find.byType(TextField), '下一条草稿');
      await _tap(tester, find.byTooltip('停止'));
      expect(host.stopped, 'phone-chat/live-turn');
      expect(find.byTooltip('发送'), findsOneWidget);
      await _tap(tester, find.byIcon(Icons.arrow_back));
      await _preview(tester, 'history');
      await _tap(tester, find.text('周末观星计划'));
      expect(find.text(question), findsOneWidget);
      host.reply('中断', status: 'error');
      await tester.pump();
      expect(find.textContaining('回复失败'), findsOneWidget);
      await _tap(tester, find.byIcon(Icons.arrow_back));
      await _tap(tester, find.byIcon(Icons.arrow_back));
      expect(find.text('粘贴配对链接'), findsOneWidget);
    });
  });

  testWidgets('密钥不回填，留空、主动清空、切换来源分开处理', (tester) async {
    await _app(tester, (host, access, connections) async {
      await _tap(tester, find.text('这台手机'));
      await _tap(tester, find.text('模型来源'));
      final fields = find.byType(TextField);
      await tester.enterText(fields.first, 'http://invalid.example');
      await tester.enterText(fields.at(1), 'demo-chat');
      expect(tester.widget<TextField>(fields.last).obscureText, isTrue);
      await tester.enterText(fields.last, 'dummy-value');
      await _tap(tester, find.text('保存'));
      expect(find.textContaining('请检查地址'), findsOneWidget);
      expect(find.textContaining('private error'), findsNothing);
      await tester.enterText(fields.first, _provider);
      await _tap(tester, find.text('保存'));
      expect(host.keys, ['dummy-value']);
      await _tap(tester, find.text('模型来源'));
      expect(tester.widget<TextField>(fields.last).controller!.text, isEmpty);
      await _tap(tester, find.text('保存'));
      expect(host.keys.last, isNull);
      await _tap(tester, find.text('模型来源'));
      await _tap(tester, find.text('保存时清空密钥'));
      await _tap(tester, find.text('保存'));
      expect(host.keys.last, '');
      await _tap(tester, find.text('模型来源'));
      await tester.enterText(fields.first, 'http://127.0.0.1:9080/v1');
      await _tap(tester, find.text('保存'));
      expect(host.keys, ['dummy-value', null, '', '']);
    });
  });

  testWidgets('主页与设备列表都能往返；两台电脑独立授权，不改变当前电脑', (tester) async {
    await _app(tester, (host, access, connections) async {
      final first = connections.pairings.first.deviceId;
      final second = connections.pairings.last.deviceId;
      await _tap(tester, find.text('这台手机'));
      await _tap(tester, find.text(_accessTitle));
      expect(find.text('关闭'), findsNWidgets(2));
      await _tap(tester, find.text(L10n.desktop));
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(access.accessFor(first), 'off');
      await _tap(tester, find.text(L10n.desktop));
      await _tap(tester, find.text('仅查看'));
      expect(access.accessFor(first), 'view');
      expect(access.accessFor(second), 'off');
      await _tap(tester, find.text('演示笔记本'));
      await _tap(tester, find.text('允许新建会话、发送消息和停止运行'));
      expect(access.accessFor(first), 'view');
      expect(access.accessFor(second), 'act');
      await _preview(tester, 'access');
      await _tap(tester, find.text(L10n.desktop));
      await _tap(tester, find.text('关闭'));
      expect(access.accessFor(first), 'off');
      expect(access.accessFor(second), 'act');
      await _tap(tester, find.byIcon(Icons.arrow_back));
      await _tap(tester, find.byIcon(Icons.arrow_back));
      expect(connections.active?.deviceId, first);
      expect(find.text(L10n.title3), findsOneWidget);
      await _tap(tester, find.byIcon(Icons.menu));
      await _tap(tester, find.byIcon(Icons.unfold_more));
      await _tap(tester, find.byType(PhoneRow));
      expect(find.text('本机会话'), findsOneWidget);
      await _tap(tester, find.byIcon(Icons.arrow_back));
      expect(find.text(L10n.title3), findsOneWidget);
      expect(connections.active?.deviceId, first);
    }, paired: true);
  });

  testWidgets('锁屏遮住未配对入口，不加载本机会话', (tester) async {
    const channel = MethodChannel('plugins.flutter.io/local_auth');
    final messenger = tester.binding.defaultBinaryMessenger;
    var attempts = 0;
    messenger.setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'authenticate') attempts++;
      return false;
    });
    addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
    await _app(tester, (host, access, connections) async {
      expect(attempts, 1);
      expect(find.text('像素星空已锁定'), findsOneWidget);
      expect(find.text('解锁'), findsOneWidget);
      await tester.tapAt(tester.getCenter(find.text('这台手机')));
      await tester.pumpAndSettle();
      expect(find.text('像素星空已锁定'), findsOneWidget);
      expect(find.byType(PhoneScreen), findsNothing);
      expect(host.loads, 0);
    }, locked: true);
  });
}
