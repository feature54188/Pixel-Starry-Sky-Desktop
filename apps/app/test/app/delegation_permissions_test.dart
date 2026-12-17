import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:pixelsky_app/data/actions.dart';
import 'package:pixelsky_app/data/session_controller.dart';
import 'package:pixelsky_app/data/session_view.dart';
import 'package:pixelsky_app/data/tasks.dart';
import 'package:pixelsky_app/ui/session_row.dart';
import 'package:pixelsky_app/data/sources.dart';
import 'package:pixelsky_app/features/session/mode_sheet.dart';
import 'package:pixelsky_app/protocol/json.dart';
import 'package:pixelsky_app/ui/theme/theme.dart';

class _Actions extends Fake implements SessionActions {
  _Actions({this.canAct = true});

  @override
  final bool canAct;

  final writes = <Json>[];

  @override
  Future<bool> checks() async => false;

  @override
  Future<void> update(Json patch) async {
    writes.add(patch);
  }
}

class _Desktop extends Fake implements DesktopActions {
  _Desktop({
    this.desktopPermissions = true,
    this.supportsDelegationFollow = true,
  });

  final bool desktopPermissions;
  final bool supportsDelegationFollow;

  @override
  String get deviceId => 'test-device';

  @override
  Future<PhoneSources> sources(String engine, {bool newSession = false}) async {
    return PhoneSources({
      'desktopPermissions': desktopPermissions,
      'supportsDelegationFollow': supportsDelegationFollow,
      'composer': false,
    });
  }

  @override
  Future<Json> speedOption(
    String engine,
    Object? source,
    String? model,
  ) async => {};
}

class _Session extends Fake implements SessionController {
  _Session({this.delegationPermission = 'custom'})
    : view = SessionView(
        snapshot: {
          'record': {
            'engine': 'claude',
            'provider': 'test',
            'delegationParentId': 'parent-session',
            'delegationPermission': delegationPermission,
            'permissionMode': 'ask',
          },
        },
      );

  final String delegationPermission;

  @override
  final SessionView view;

  final _listeners = <VoidCallback>{};

  @override
  void addListener(VoidCallback listener) {
    _listeners.add(listener);
  }

  @override
  void removeListener(VoidCallback listener) {
    _listeners.remove(listener);
  }

  @override
  bool get hasListeners => _listeners.isNotEmpty;

  @override
  void dispose() {
    _listeners.clear();
  }
}

Finder _followOption() => find.byWidgetPredicate(
  (widget) =>
      widget is Text &&
      (widget.data == '恢复跟随主会话' || widget.data == 'Follow parent permissions'),
);

Finder _confirmButton() =>
    find.text('确定').evaluate().isNotEmpty ? find.text('确定') : find.text('OK');

Finder _cancelButton() => find.text('取消').evaluate().isNotEmpty
    ? find.text('取消')
    : find.text('Cancel');

Future<void> _pumpSheet(
  WidgetTester tester, {
  required _Actions actions,
  required _Desktop desktop,
  _Session? session,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      theme: buildTheme(Brightness.light),
      home: Scaffold(
        body: SessionModeSheet(
          key: UniqueKey(),
          session: session ?? _Session(),
          actions: actions,
          desktop: desktop,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('点击恢复跟随并确认后只发送继承权限更新', (tester) async {
    final actions = _Actions();
    await _pumpSheet(tester, actions: actions, desktop: _Desktop());

    expect(_followOption(), findsOneWidget);
    await tester.tap(_followOption());
    await tester.pumpAndSettle();

    expect(find.byType(AlertDialog), findsOneWidget);
    await tester.tap(_confirmButton());
    await tester.pumpAndSettle();

    expect(actions.writes, [
      {'delegationPermission': 'inherit'},
    ]);
  });

  testWidgets('取消恢复跟随确认不发送更新', (tester) async {
    final actions = _Actions();
    await _pumpSheet(tester, actions: actions, desktop: _Desktop());

    await tester.tap(_followOption());
    await tester.pumpAndSettle();
    await tester.tap(_cancelButton());
    await tester.pumpAndSettle();

    expect(actions.writes, isEmpty);
  });

  testWidgets('只读、无桌面权限或旧网关时不显示恢复跟随', (tester) async {
    final cases = [
      (_Actions(canAct: false), _Desktop()),
      (_Actions(), _Desktop(desktopPermissions: false)),
      (_Actions(), _Desktop(supportsDelegationFollow: false)),
    ];

    for (final (actions, desktop) in cases) {
      await _pumpSheet(tester, actions: actions, desktop: desktop);

      expect(_followOption(), findsNothing);
      expect(actions.writes, isEmpty);
    }
  });

  testWidgets('窄屏子会话面板可显示并点击恢复跟随', (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 700);
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final actions = _Actions();
    await _pumpSheet(tester, actions: actions, desktop: _Desktop());

    expect(_followOption(), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.tap(_followOption());
    await tester.pumpAndSettle();
    expect(find.byType(AlertDialog), findsOneWidget);
  });

  testWidgets('320 宽度的子会话行可正常显示', (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 700);
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final sessions = sessionList([
      SessionSummary({
        'record': <String, Object?>{
          'id': 'parent-session',
          'projectId': 'project',
          'engine': 'claude',
          'title': 'Parent',
          'updatedAt': 2,
        },
        'state': 'idle',
      }),
      SessionSummary({
        'record': <String, Object?>{
          'id': 'child-session',
          'projectId': 'project',
          'engine': 'claude',
          'title': 'Child',
          'updatedAt': 1,
          'delegationParentId': 'parent-session',
          'delegationPermission': 'custom',
        },
        'state': 'idle',
      }),
    ]);
    final child = sessions.rest.singleWhere(
      (session) => session.id == 'child-session',
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: buildTheme(Brightness.light),
        home: Scaffold(
          body: SessionRow(session: child, onTap: () {}),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byType(SessionRow), findsOneWidget);
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is Text &&
            (widget.data == '子任务' || widget.data == 'Subtask'),
      ),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });
}
