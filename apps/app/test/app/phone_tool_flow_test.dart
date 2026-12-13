import 'dart:convert';
import 'dart:io';
import 'dart:ui' show ImageByteFormat;

import 'package:flutter/rendering.dart' show RenderRepaintBoundary;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:pixelsky_app/features/phone/phone_session_screen.dart';
import 'package:pixelsky_app/features/phone/phone_tool_prompt.dart';
import 'package:pixelsky_app/local/phone_session_host.dart';
import 'package:pixelsky_app/ui/theme/theme.dart';

const _font = String.fromEnvironment('PHONE_PREVIEW_FONT');
const _boundary = ValueKey('tool-preview');
const _enabled = '本轮工具已开启 · 每次操作需确认';

class _Host extends Fake with ChangeNotifier implements PhoneSessionUi {
  final calls = <PhoneToolSession?>[];
  String? turn;
  bool reject = false;

  @override
  String baseUrl = 'https://demo.example.invalid:8443/v1';
  @override
  String model = 'demo-model';
  @override
  bool get configured => true;

  @override
  Map<String, dynamic> read(String sessionId, {String? before}) => {
    'session': {
      'id': sessionId,
      'title': sessionId,
      'state': turn == null ? 'idle' : 'running',
      'turnId': turn,
      'model': model,
    },
    'messages': <Map<String, dynamic>>[],
  };

  @override
  Future<void> send(
    String sessionId,
    String text,
    String clientMessageId, {
    PhoneToolSession? tools,
  }) async {
    calls.add(tools);
    if (reject) throw StateError('rejected');
    update(clientMessageId);
  }

  void update(String? next) {
    turn = next;
    notifyListeners();
  }

  @override
  Future<void> stop(String sessionId, String turnId) async {
    expect(turnId, turn);
    update(null);
  }
}

Widget _app(_Host host, String sessionId) => RepaintBoundary(
  key: _boundary,
  child: MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: buildTheme(Brightness.light),
    home: PhoneSessionScreen(host: host, sessionId: sessionId),
  ),
);

Future<_Host> _open(WidgetTester tester) async {
  tester.view.physicalSize = const Size(320, 640);
  tester.view.devicePixelRatio = 1;
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
  addTearDown(tester.view.reset);
  final host = _Host();
  addTearDown(host.dispose);
  await tester.pumpWidget(_app(host, '本机测试'));
  await tester.pumpAndSettle();
  return host;
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

Future<void> _send(WidgetTester tester, {bool enable = true}) async {
  if (enable) {
    await _tap(tester, find.byTooltip('启用本轮工具'));
    expect(find.text(_enabled), findsOneWidget);
  }
  await tester.enterText(find.byType(TextField), '整理一份清单');
  await tester.pump();
  await _tap(tester, find.byTooltip('发送'));
}

Future<String> _read(PhoneToolSession tools) =>
    tools.invoke('phone_read_file', {'name': 'demo.txt'});

Future<void> _preview(WidgetTester tester, String name) async {
  if (_font.isEmpty) return;
  final boundary = tester.renderObject<RenderRepaintBoundary>(
    find.byKey(_boundary),
  );
  await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: 2);
    try {
      final bytes = await image.toByteData(format: ImageByteFormat.png);
      final file = File('../../scratch/qa/phone-tools/$name.png');
      await file.parent.create(recursive: true);
      await file.writeAsBytes(bytes!.buffer.asUint8List());
    } finally {
      image.dispose();
    }
  });
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  if (_font.isNotEmpty) {
    setUpAll(() async {
      final font = FontLoader('Roboto')
        ..addFont(File(_font).readAsBytes().then(ByteData.sublistView));
      final icons = FontLoader('MaterialIcons')
        ..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf'));
      await font.load();
      await icons.load();
    });
  }

  testWidgets('默认关闭，撤回、发送失败和下一轮均不沿用授权', (tester) async {
    final host = await _open(tester);
    await _send(tester, enable: false);
    expect(host.calls.single, isNull);
    host.update(null);
    await tester.pump();
    await _tap(tester, find.byTooltip('启用本轮工具'));
    await _preview(tester, 'enabled');
    await _tap(tester, find.byTooltip('关闭本轮工具'));
    await _send(tester, enable: false);
    expect(host.calls.last, isNull);
    host.update(null);
    await tester.pump();
    host.reject = true;
    await _send(tester);
    expect(host.calls.last, isNotNull);
    expect(await _read(host.calls.last!), contains('cancelled'));
    host.reject = false;
    await _tap(tester, find.byTooltip('发送'));
    expect(host.calls.last, isNull);
  });

  testWidgets('允许一次后仍逐项确认，旧按钮不影响新请求，下一轮不带工具', (tester) async {
    final host = await _open(tester);
    await _send(tester);
    final tools = host.calls.single!;
    final first = tools.invoke('phone_status', {});
    await tester.pumpAndSettle();
    expect(find.text('查看手机状态'), findsOneWidget);
    expect(
      find.text('demo-model\nhttps://demo.example.invalid:8443'),
      findsOneWidget,
    );
    expect(find.textContaining('已获授权的电脑'), findsOneWidget);
    await _preview(tester, 'confirm');
    final allow = tester
        .widget<FilledButton>(find.byType(FilledButton))
        .onPressed!;
    allow();
    allow();
    await tester.pumpAndSettle();
    expect(jsonDecode(await first)['ok'], isTrue);
    final second = _read(tools);
    await tester.pumpAndSettle();
    allow();
    expect(find.textContaining('demo.txt'), findsOneWidget);
    await _tap(tester, find.text('拒绝'));
    expect(await second, contains('denied'));
    expect(find.byType(PhoneToolPrompt), findsNothing);
    host.update(null);
    await tester.pump();
    expect(find.text(_enabled), findsNothing);
    await _send(tester, enable: false);
    expect(host.calls.last, isNull);
  });

  testWidgets('窄屏显示覆盖目标及完整长正文，返回只拒绝本次操作', (tester) async {
    final host = await _open(tester);
    await _send(tester);
    final content = '${'待办事项\n' * 60}最后一行';
    final result = host.calls.single!.invoke('phone_write_file', {
      'name': 'todo.md',
      'overwrite': true,
      'content': content,
    });
    await tester.pumpAndSettle();
    expect(find.text('覆盖文本文件'), findsOneWidget);
    expect(find.textContaining('todo.md'), findsOneWidget);
    expect(find.textContaining('不能撤销'), findsOneWidget);
    expect(find.text(content), findsOneWidget);
    await _preview(tester, 'overwrite');
    final scroll = find.descendant(
      of: find.byType(PhoneToolPrompt),
      matching: find.byType(Scrollable),
    );
    await tester.drag(scroll.first, const Offset(0, -1900));
    await tester.pumpAndSettle();
    expect(
      tester.state<ScrollableState>(scroll.first).position.pixels,
      greaterThan(0),
    );
    expect(find.text('拒绝').hitTestable(), findsOneWidget);
    expect(find.text('允许一次').hitTestable(), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(await result, contains('denied'));
    expect(find.byType(PhoneToolPrompt), findsNothing);
    expect(find.byType(PhoneSessionScreen), findsOneWidget);
    await _tap(tester, find.byTooltip('停止'));
    expect(host.turn, isNull);
    expect(await _read(host.calls.single!), contains('cancelled'));
  });

  testWidgets('锁屏或进入后台后不再显示授权，也不恢复待发送开关', (tester) async {
    final host = await _open(tester);
    await _tap(tester, find.byTooltip('启用本轮工具'));
    void background() {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    }

    background();
    await tester.pumpAndSettle();
    expect(find.text(_enabled), findsNothing);
    await _send(tester);
    final tools = host.calls.single!;
    final result = _read(tools);
    await tester.pumpAndSettle();
    background();
    await tester.pumpAndSettle();
    expect(await result, contains('cancelled'));
    expect(await _read(tools), contains('cancelled'));
    expect(find.byType(PhoneToolPrompt), findsNothing);
  });

  testWidgets('其他页面盖住会话就撤销，迟到的取消不会弹出其他页面', (tester) async {
    final host = await _open(tester);
    await _send(tester);
    final tools = host.calls.single!;
    final result = _read(tools);
    await tester.pumpAndSettle();
    final navigator = tester.state<NavigatorState>(find.byType(Navigator));
    navigator.push(
      MaterialPageRoute<void>(builder: (_) => const Text('另一个页面')),
    );
    await tester.pumpAndSettle();
    expect(await result, contains('cancelled'));
    tools.cancel();
    await tester.pumpAndSettle();
    expect(find.text('另一个页面'), findsOneWidget);
    navigator.pop();
    await tester.pumpAndSettle();
    expect(find.byType(PhoneToolPrompt), findsNothing);
    expect(await _read(tools), contains('cancelled'));
  });

  testWidgets('原页面切换会话后，旧请求和未用的启用状态都失效', (tester) async {
    final host = await _open(tester);
    await _send(tester);
    final tools = host.calls.single!;
    final result = _read(tools);
    await tester.pumpAndSettle();
    await tester.pumpWidget(_app(host, '第二个会话'));
    await tester.pumpAndSettle();
    expect(find.text('第二个会话'), findsOneWidget);
    expect(await result, contains('cancelled'));
    expect(find.byType(PhoneToolPrompt), findsNothing);
    host.update(null);
    await tester.pump();
    await _tap(tester, find.byTooltip('启用本轮工具'));
    await tester.pumpWidget(_app(host, '第三个会话'));
    await tester.pumpAndSettle();
    await _send(tester, enable: false);
    expect(host.calls.last, isNull);
  });

  for (final reason in ['超时', '服务取消', '外部停止', '切换轮次', '换来源', '离开会话']) {
    testWidgets('$reason 会结束未完成的审批', (tester) async {
      final host = await _open(tester);
      await _send(tester);
      final tools = host.calls.single!;
      final result = _read(tools);
      await tester.pumpAndSettle();
      expect(find.byType(PhoneToolPrompt), findsOneWidget);
      switch (reason) {
        case '超时':
          await tester.pump(const Duration(seconds: 61));
        case '服务取消':
          tools.cancel();
        case '外部停止':
          host.update(null);
        case '切换轮次':
          host.update('peer-turn');
        case '换来源':
          host.baseUrl = 'https://other.example.invalid';
          host.update(host.turn);
        case '离开会话':
          await tester.pumpWidget(const SizedBox());
      }
      await tester.pumpAndSettle();
      expect(await result, contains(reason == '超时' ? 'timeout' : 'cancelled'));
      expect(find.byType(PhoneToolPrompt), findsNothing);
      expect(find.text(_enabled), findsNothing);
    });
  }
}
