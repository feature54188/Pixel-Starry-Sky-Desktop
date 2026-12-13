import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:pixelsky_app/data/actions.dart';
import 'package:pixelsky_app/features/session/mode_sheet.dart';
import 'package:pixelsky_app/protocol/json.dart';

class _Desktop extends Fake implements DesktopActions {
  final writes = <Json>[];

  @override
  Future<Json> effortDefaults(String engine, [Json? patch]) async {
    if (patch != null) writes.add(patch);
    return patch ?? {'effort': 'high', 'fast': false};
  }
}

void main() {
  testWidgets('新旧会话的持久强度只用于当前会话，可恢复默认，切回极致后能完整保存', (tester) async {
    final desktop = _Desktop();
    final resets = <Json>[];
    Future<void> show(Json patch) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: EffortDefaultsButtons(
              desktop: desktop,
              engine: 'codex',
              enabled: true,
              patch: patch,
              reset: resets.add,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
    }

    for (final patch in [
      {'effort': 'persistent'},
      {'effort': 'persistent', 'fast': true, 'thinkingSummaries': true},
    ]) {
      await show(patch);
      final notice = find.widgetWithText(TextButton, '持久仅用于当前会话');
      expect(tester.widget<TextButton>(notice).onPressed, isNull);
      expect(find.text('设为引擎默认'), findsNothing);
      expect(find.text('已是默认'), findsNothing);
      await tester.tap(find.text('恢复默认'));
      expect(resets.last['effort'], 'high');
      expect(desktop.writes, isEmpty);
    }

    await show({'effort': 'ultra', 'fast': true});
    await tester.tap(find.text('设为引擎默认'));
    await tester.pumpAndSettle();
    expect(desktop.writes.single, {'effort': 'ultra', 'fast': true});
    expect(find.text('已是默认'), findsOneWidget);
  });
}
