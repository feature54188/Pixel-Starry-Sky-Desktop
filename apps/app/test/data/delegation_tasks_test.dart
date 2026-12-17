import 'package:flutter_test/flutter_test.dart';
import 'package:pixelsky_app/data/list_cache.dart' show slimSession;
import 'package:pixelsky_app/data/tasks.dart';

SessionSummary _session(
  String id,
  int updatedAt, {
  String? parent,
  String? permission,
  String project = 'project',
  bool waiting = false,
  bool pinned = false,
  bool archived = false,
}) => SessionSummary({
  'record': <String, Object?>{
    'id': id,
    'projectId': project,
    'updatedAt': updatedAt,
    'delegationParentId': ?parent,
    'delegationPermission': ?permission,
    if (pinned) 'pinnedAt': 1,
    if (archived) 'archivedAt': 1,
  },
  'state': waiting ? 'waiting' : 'idle',
});

List<String> _rows(List<SessionSummary> sessions) => [
  for (final s in sessions) s.nestedSubtask ? '>${s.id}' : s.id,
];

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('同组子会话紧跟父行，同级保留时间顺序，仅复制缩进的摘要', () {
    final parent = _session('parent', 2);
    final other = _session('other', 4);
    final first = _session('first', 5, parent: 'parent');
    final second = _session('second', 1, parent: 'parent');
    final sessions = [parent, second, first, other];
    final list = sessionList(sessions);

    expect(_rows(list.rest), ['other', 'parent', '>first', '>second']);
    expect(list.more, 0);
    expect(list.rest[0].json, same(other.json));
    expect(list.rest[1].json, same(parent.json));
    expect(list.rest[2].json, isNot(same(first.json)));
    expect(list.rest[3].json, isNot(same(second.json)));
    expect(list.rest[2].json, equals(first.json));
    expect(list.rest[3].json, equals(second.json));
    expect(_rows(sessions), ['parent', 'second', 'first', 'other']);
    expect(first.delegationParentId, 'parent');
    expect(parent.delegationParentId, isNull);
  });

  test('先分页再挂接，父行不可见时保留子任务身份并取消缩进', () {
    final child = _session('child', 3, parent: 'parent');
    final sessions = [child, _session('other', 2), _session('parent', 1)];
    final page = sessionList(sessions, 2);
    expect(_rows(page.rest), ['child', 'other']);
    expect(page.more, 1);
    expect(page.rest.first.json, same(child.json));
    expect(page.rest.first.delegationParentId, 'parent');

    final all = sessionList(sessions, 3);
    expect(_rows(all.rest), ['other', 'parent', '>child']);
    expect(all.more, 0);
    final alone = sessionList([all.rest.last]);
    expect(_rows(alone.rest), ['child']);
    expect(alone.rest.single.json, same(child.json));
    expect(alone.rest.single.delegationParentId, 'parent');
    expect(all.rest.last.nestedSubtask, isTrue);

    final empty = sessionList(sessions, 0);
    expect(empty.rest, isEmpty);
    expect(empty.more, 3);
  });

  test('待审和置顶状态不同不挂接，同组仍可挂接', () {
    final list = sessionList([
      _session('waitingChild', 9, parent: 'parent', waiting: true),
      _session('waitingOther', 7, waiting: true),
      _session('waitingParent', 6, waiting: true),
      _session('waitingPair', 8, parent: 'waitingParent', waiting: true),
      _session('pinnedChild', 2, parent: 'parent', pinned: true),
      _session('pinnedParent', 1, pinned: true),
      _session('pinnedPair', 3, parent: 'pinnedParent', pinned: true),
      _session('plainChild', 5, parent: 'pinnedParent'),
      _session('parent', 4),
    ]);

    expect(_rows(list.waiting), [
      'waitingChild',
      'waitingOther',
      'waitingParent',
      '>waitingPair',
    ]);
    expect(_rows(list.rest), [
      'pinnedChild',
      'pinnedParent',
      '>pinnedPair',
      'plainChild',
      'parent',
    ]);
    expect(list.waiting.first.delegationParentId, 'parent');
    expect(list.rest.first.delegationParentId, 'parent');
  });

  test('孤儿、跨项目、自指、循环及多层委派不误挂或丢行', () {
    final list = sessionList([
      _session('orphan', 10, parent: 'missing'),
      _session('foreign', 9, parent: 'parent', project: 'another'),
      _session('self', 8, parent: 'self'),
      _session('underSelf', 7, parent: 'self'),
      _session('a', 6, parent: 'b'),
      _session('b', 5, parent: 'a'),
      _session('grandchild', 4, parent: 'child'),
      _session('child', 3, parent: 'parent'),
      _session('other', 2),
      _session('parent', 1),
    ]);

    expect(_rows(list.rest), [
      'orphan',
      'foreign',
      'self',
      'underSelf',
      'a',
      'b',
      'grandchild',
      'other',
      'parent',
      '>child',
    ]);
    expect(list.rest.first.delegationParentId, 'missing');
    expect(list.rest[2].delegationParentId, isNull);
  });

  test('项目页保留分页，归档单独挂接，其他组内不同项目仍然隔离', () {
    final groups = projectGroups(
      [
        _session('liveChild', 9, parent: 'liveParent'),
        _session('liveParent', 8),
        _session('hidden', 7),
        _session('archivedChild', 6, parent: 'archivedParent', archived: true),
        _session(
          'foreign',
          5,
          parent: 'archivedParent',
          project: 'another',
          archived: true,
        ),
        _session('crossArchive', 4, parent: 'liveParent', archived: true),
        _session('archivedParent', 3, archived: true),
      ],
      [],
      (_) => 2,
    );

    final other = groups.singleWhere((g) => g.project == null);
    expect(_rows(other.sessions), ['liveParent', '>liveChild']);
    expect(other.more, 1);
    expect(_rows(other.archived), [
      'foreign',
      'crossArchive',
      'archivedParent',
      '>archivedChild',
    ]);
  });

  test('缓存保留委派身份和权限选择，不存列表缩进标记', () {
    for (final permission in ['inherit', 'custom']) {
      final child = _session(
        'child',
        2,
        parent: 'parent',
        permission: permission,
      );
      final parent = _session('parent', 1);
      final nested = sessionList([child, parent]).rest.last;
      expect(nested.nestedSubtask, isTrue);

      final cached = slimSession(nested);
      expect(cached, {
        'record': {
          'id': 'child',
          'projectId': 'project',
          'updatedAt': 2,
          'delegationParentId': 'parent',
          'delegationPermission': permission,
        },
        'state': 'idle',
      });
      expect(child.json, equals(cached));
      expect(nested.json, equals(cached));
      expect(child.nestedSubtask, isFalse);

      final restored = SessionSummary(cached);
      expect(restored.delegationParentId, 'parent');
      expect(restored.nestedSubtask, isFalse);
      expect(_rows(sessionList([restored, parent]).rest), ['parent', '>child']);
    }
  });
}
