import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pixelsky_app/local/local_phone_tools.dart';
import 'package:pixelsky_app/local/phone_tool_port.dart';

typedef _Json = Map<String, dynamic>;

const _channel = MethodChannel('pixelsky/phone_tools');
const _update = MethodChannel('pixelsky/update');
const _write = 'phone_write_file';
const _read = 'phone_read_file';
const _list = 'phone_list_files';
const _status = 'phone_status';
const _open = 'phone_open';
const _note = {'name': '笔记.txt'};
const _new = {..._note, 'content': '第一行\nsecond line'};
const _replace = {..._note, 'content': 'replacement', 'overwrite': true};

_Json _error(String code) => {'ok': false, 'error': code};

Future<_Json> _call(
  PhoneToolSession tools,
  String name, [
  _Json arguments = const {},
]) async {
  return jsonDecode(await tools.invoke(name, arguments)) as _Json;
}

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();
  final messenger = binding.defaultBinaryMessenger;
  late Directory root;
  late Directory workspace;
  late File note;
  late List<PhoneToolRequest> prompts;
  late List<MethodCall> calls;

  LocalPhoneTools session({
    bool allow = true,
    bool android = true,
    bool useChannel = false,
    Duration timeout = const Duration(seconds: 10),
    Future<bool> Function(PhoneToolRequest)? confirm,
  }) {
    final tools = LocalPhoneTools(
      directory: useChannel ? null : workspace,
      isAndroid: android,
      timeout: timeout,
      confirm: (request) async {
        prompts.add(request);
        return confirm == null ? allow : await confirm(request);
      },
    );
    addTearDown(tools.cancel);
    return tools;
  }

  setUp(() async {
    binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    root = await Directory.systemTemp.createTemp('phone-tools-');
    workspace = Directory('${root.path}/phone-workspace-v1');
    note = File('${workspace.path}/笔记.txt');
    prompts = [];
    calls = [];
    messenger.setMockMethodCallHandler(_update, (call) async {
      calls.add(call);
      expect(call.method, 'filesDir');
      expect(call.arguments, isNull);
      return root.path;
    });
    messenger.setMockMethodCallHandler(_channel, (call) async {
      calls.add(call);
      if (call.method == 'open') return call.arguments['target'] != 'termux';
      return {
        'batteryPercent': 61,
        'charging': false,
        'serial': 'private-identifier',
        'path': root.path,
      };
    });
  });

  tearDown(() async {
    messenger.setMockMethodCallHandler(_channel, null);
    messenger.setMockMethodCallHandler(_update, null);
    await root.delete(recursive: true);
  });

  test('Chat Completions 工具定义限制字段和固定目标，非 Android 不开放启动工具', () async {
    final tools = session();
    final functions = <String, _Json>{};
    for (final definition in tools.definitions) {
      expect(definition['type'], 'function');
      final function = definition['function'] as _Json;
      final parameters = function['parameters'] as _Json;
      expect(parameters['type'], 'object');
      expect(parameters['additionalProperties'], isFalse);
      functions[function['name']] = parameters;
    }
    expect(functions.keys, [_status, _list, _read, _write, _open]);
    expect(functions[_write]!['required'], ['name', 'content']);
    expect(functions[_open]!['properties']['target']['enum'], [
      'wifi',
      'bluetooth',
      'app_settings',
      'termux',
    ]);
    final other = session(android: false);
    expect(jsonEncode(other.definitions), isNot(contains(_open)));
    expect(
      await _call(other, _open, {'target': 'wifi'}),
      _error('unavailable'),
    );
    expect(prompts, isEmpty);
    expect(await _call(other, _status), {
      'ok': true,
      'platform': Platform.operatingSystem,
    });
    expect(calls, isEmpty);
  });

  test('每次调用都要独立许可，拒绝不触发通道或文件访问', () async {
    final tools = session(allow: false, useChannel: true);
    for (final (name, arguments) in <(String, _Json)>[
      (_status, {}),
      (_status, {}),
      (_open, {'target': 'termux'}),
      (_list, {}),
      (_read, _note),
      (_write, _new),
      (_write, _replace),
    ]) {
      expect(await _call(tools, name, arguments), _error('denied'));
    }
    expect(prompts, hasLength(7));
    expect(prompts[2].detail, contains('不执行命令'));
    expect(prompts[4].detail, contains('笔记.txt'));
    expect(prompts[4].content, isNull);
    expect(prompts.last.content, _replace['content']);
    expect(calls, isEmpty);
    expect(root.listSync(), isEmpty);
  });

  test('单项拒绝不取消整轮，下一项仍可独立确认执行', () async {
    final PhoneToolSession tools = session(
      confirm: (_) async => prompts.length == 2,
    );
    var stopped = false;
    unawaited(tools.cancelled.then((_) => stopped = true));
    expect(tools.isCancelled, isFalse);
    expect(await _call(tools, _open, {'target': 'termux'}), _error('denied'));
    expect(tools.isCancelled, isFalse);
    expect(await _call(tools, _status), containsPair('ok', true));
    expect(calls.single.method, 'status');
    expect(prompts, hasLength(2));
    expect(stopped, isFalse);
    tools.cancel();
    expect(tools.isCancelled, isTrue);
    await tools.cancelled;
    expect(stopped, isTrue);
  });

  test('查询结果只取电量及充电，打开目标只传固定 target，Termux 不可用不回退', () async {
    final tools = session();
    expect(await _call(tools, _status), {
      'ok': true,
      'platform': 'android',
      'batteryPercent': 61,
      'charging': false,
    });
    expect(calls.single.method, 'status');
    expect(calls.single.arguments, isNull);
    for (final target in ['wifi', 'bluetooth', 'app_settings', 'termux']) {
      final args = {'target': target};
      final result = await _call(tools, _open, args);
      expect(
        result,
        target == 'termux'
            ? _error('unavailable')
            : {'ok': true, 'opened': true},
      );
      expect(calls.last.method, 'open');
      expect(calls.last.arguments, args);
    }
    expect(calls, hasLength(5));
    expect(prompts, hasLength(5));
    messenger.setMockMethodCallHandler(
      _channel,
      (call) async => {'batteryPercent': 101, 'charging': 'private-identifier'},
    );
    expect(await _call(tools, _status), _error('unavailable'));
    messenger.setMockMethodCallHandler(_channel, (call) async {
      throw PlatformException(code: 'private', message: root.path);
    });
    expect(await _call(tools, _status), _error('failed'));
    messenger.setMockMethodCallHandler(_channel, null);
    expect(await _call(tools, _status), _error('unavailable'));
  });

  test('非法工具、命令、URL、遍历、伪造参数和非文本内容在提示前拒绝', () async {
    final tools = session(useChannel: true);
    for (final (name, arguments) in <(String, _Json)>[
      ('shell', {}),
      (_status, {'id': 'secret'}),
      (_list, {'path': '/'}),
      (_open, {'target': 'termux', 'command': 'ignored'}),
      (_open, {'target': 'https://example.invalid'}),
      (_open, {'target': 'intent:fake'}),
      (_open, {'target': 1}),
      (_read, {..._note, 'path': root.path}),
      (_write, _note),
      (_write, {..._new, 'overwrite': null}),
      (_write, {..._new, 'overwrite': 1}),
      (_write, {..._new, 'other': false}),
      (_write, {..._note, 'content': 42}),
      (_write, {..._note, 'content': 'a\x00b'}),
      (_write, {..._note, 'content': '\ud800'}),
      (_write, {..._note, 'content': '中' * 5462}),
    ]) {
      expect((await _call(tools, name, arguments))['ok'], isFalse);
    }
    for (final name in [
      '',
      '..',
      '.secret.txt',
      '/private/test.txt',
      '../test.txt',
      'a/b.txt',
      'a\\b.txt',
      'file:///test.txt',
      'a%2fb.txt',
      'a..txt',
      'a.txt\n',
      'a\u202etxt.md',
      '\u3164.txt',
      'a.sh',
      'a.bin',
      'a.txt.exe',
      '${'a' * 61}.txt',
    ]) {
      expect(
        await _call(tools, _read, {'name': name}),
        _error('invalid_arguments'),
      );
      expect(
        await _call(tools, _write, {..._new, 'name': name}),
        _error('invalid_arguments'),
      );
    }
    expect(prompts, isEmpty);
    expect(calls, isEmpty);
  });

  test('真实工作区隔离会话和密钥；严格区分新建与覆盖，展示完整内容', () async {
    final sessions = Directory('${root.path}/phone-sessions-v1')..createSync();
    File('${sessions.path}/history.json').writeAsStringSync('session-secret');
    File('${root.path}/key.txt').writeAsStringSync('api-secret');
    final tools = session(useChannel: true);
    expect(await _call(tools, _list), {'ok': true, 'files': []});
    expect(await _call(tools, _write, _replace), _error('not_found'));
    final created = await _call(tools, _write, _new);
    expect(created, {
      'ok': true,
      ..._note,
      'bytes': utf8.encode(_new['content']!).length,
      'overwrite': false,
    });
    expect(prompts.last.title, contains('新建'));
    expect(prompts.last.content, _new['content']);
    expect(
      await _call(tools, _write, {..._new, 'content': 'bad'}),
      _error('file_exists'),
    );
    expect(note.readAsStringSync(), _new['content']);
    expect(await _call(tools, _read, _note), {'ok': true, ..._new});
    final content = 'x' * 16384;
    final changed = await _call(tools, _write, {
      ..._replace,
      'content': content,
    });
    expect(changed['overwrite'], isTrue);
    expect(prompts.last.title, contains('覆盖'));
    expect(prompts.last.detail, contains('笔记.txt'));
    expect(prompts.last.content, content);
    expect(note.readAsStringSync(), content);
    expect(await _call(tools, _list), {
      'ok': true,
      'files': [
        {..._note, 'bytes': 16384},
      ],
    });
    expect(await _call(tools, _read, {'name': 'key.txt'}), _error('not_found'));
    expect(workspace.listSync(), hasLength(1));
    expect(calls.every((call) => call.method == 'filesDir'), isTrue);
    expect(
      prompts.every((request) => !request.detail.contains(root.path)),
      isTrue,
    );
  });

  test('工作区链接、文件链接、目录、超限和二进制不能读取或覆盖', () async {
    final tools = session();
    final outside = Directory('${root.path}/secrets')..createSync();
    final secret = File('${outside.path}/笔记.txt')..writeAsStringSync('private');
    final link = Link(workspace.path)..createSync(outside.path);
    expect(await _call(tools, _list), _error('unavailable'));
    expect(await _call(tools, _write, _replace), _error('unavailable'));
    link.deleteSync();
    workspace.createSync();
    Link(note.path).createSync(secret.path);
    Link('${workspace.path}/missing.txt').createSync('${outside.path}/missing');
    Directory('${workspace.path}/dir.txt').createSync();
    File('${workspace.path}/big.txt').writeAsStringSync('a' * 16385);
    File('${workspace.path}/.hidden.txt').writeAsStringSync('private');
    expect(await _call(tools, _list), {'ok': true, 'files': []});
    File('${workspace.path}/binary.txt').writeAsBytesSync([0xff, 0xfe]);
    File('${workspace.path}/null.txt').writeAsBytesSync([0, 1]);
    for (final name in [
      '笔记.txt',
      'missing.txt',
      'dir.txt',
      'big.txt',
      'binary.txt',
      'null.txt',
    ]) {
      expect((await _call(tools, _read, {'name': name}))['ok'], isFalse);
      expect(
        (await _call(tools, _write, {..._replace, 'name': name}))['ok'],
        isFalse,
      );
      expect(
        (await _call(tools, _write, {..._new, 'name': name}))['ok'],
        isFalse,
      );
    }
    expect(secret.readAsStringSync(), 'private');
    expect(outside.listSync(), hasLength(1));
  });

  test('数量到顶不接收新文件，仍可显式覆盖', () async {
    final tools = session();
    workspace.createSync();
    for (var index = 0; index < 32; index++) {
      File('${workspace.path}/file-$index.md').createSync();
    }
    expect(await _call(tools, _write, _new), _error('too_many_files'));
    final result = await _call(tools, _write, {
      ..._replace,
      'name': 'file-0.md',
    });
    expect(result['ok'], isTrue);
    expect(workspace.listSync(), hasLength(32));
  });

  test('待确认的内容不可被替换，跨会话同时覆盖同一文件被拒绝', () async {
    workspace.createSync();
    note.writeAsStringSync('old');
    final approval = Completer<bool>();
    final first = session(confirm: (_) => approval.future);
    final second = session();
    final args = <String, dynamic>{..._replace};
    final pending = _call(first, _write, args);
    args['name'] = 'other.txt';
    args['content'] = 'unexpected';
    expect(await _call(second, _write, _replace), _error('busy'));
    expect(await _call(first, _status), _error('busy'));
    expect(prompts, hasLength(1));
    expect(note.readAsStringSync(), 'old');
    approval.complete(true);
    expect((await pending)['ok'], isTrue);
    expect(note.readAsStringSync(), _replace['content']);
    expect(workspace.listSync(), hasLength(1));
    expect((await _call(second, _write, _replace))['ok'], isTrue);
  });

  test('确认期间文件被替换为链接时拒绝写入，目标保持不变', () async {
    workspace.createSync();
    note.writeAsStringSync('original');
    final outside = File('${root.path}/private.txt')
      ..writeAsStringSync('private');
    final approval = Completer<bool>();
    final tools = session(confirm: (_) => approval.future);
    final pending = _call(tools, _write, _replace);
    expect(prompts.single.title, contains('覆盖'));
    note.renameSync('${workspace.path}/old.txt');
    Link(note.path).createSync(outside.path);
    approval.complete(true);
    expect(await pending, _error('not_found'));
    expect(outside.readAsStringSync(), 'private');
  });

  for (final reason in ['cancel', 'timeout', 'background']) {
    test('$reason 关闭确认并废弃延迟许可，旧请求不能重启', () async {
      final approval = Completer<bool>();
      final tools = session(
        confirm: (_) => approval.future,
        timeout: Duration(milliseconds: reason == 'timeout' ? 40 : 5000),
      );
      final pending = _call(tools, _write, _new);
      final signal = prompts.single.cancelled;
      expect(signal, same(tools.cancelled));
      expect(tools.isCancelled, isFalse);
      if (reason == 'cancel') {
        tools.cancel();
        expect(tools.isCancelled, isTrue);
        tools.cancel();
      } else if (reason == 'background') {
        binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
        expect(tools.isCancelled, isTrue);
        binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      }
      final expected = _error(reason == 'timeout' ? 'timeout' : 'cancelled');
      await signal.timeout(const Duration(seconds: 1));
      expect(tools.isCancelled, isTrue);
      expect(await _call(tools, _status), expected);
      expect(await pending, expected);
      approval.complete(true);
      await Future<void>.delayed(Duration.zero);
      expect(await _call(tools, _open, {'target': 'termux'}), expected);
      expect(workspace.existsSync(), isFalse);
      expect(calls, isEmpty);
    });
  }

  test('后台调用不询问不执行，确认抛错只返回固定错误', () async {
    binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    expect(await _call(session(), _status), _error('cancelled'));
    expect(prompts, isEmpty);
    binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    final tools = session(confirm: (_) async => throw StateError(root.path));
    expect(await _call(tools, _status), _error('failed'));
    expect(calls, isEmpty);
  });

  test('两次调用之间切后台也即时通知推理取消，恢复前台不能复活旧工具', () async {
    final PhoneToolSession tools = session();
    expect((await _call(tools, _status))['ok'], isTrue);
    expect(tools.isCancelled, isFalse);
    final stopped = tools.cancelled;
    binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    expect(tools.isCancelled, isTrue);
    binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await stopped.timeout(const Duration(seconds: 1));
    expect(await _call(tools, _open, {'target': 'wifi'}), _error('cancelled'));
    expect(prompts, hasLength(1));
    expect(calls.single.method, 'status');
  });

  test('等待私有目录或状态回复时取消，不能写文件或交出迟到的结果', () async {
    for (final write in [true, false]) {
      final started = Completer<void>();
      final response = Completer<Object>();
      messenger.setMockMethodCallHandler(write ? _update : _channel, (call) {
        started.complete();
        return response.future;
      });
      final tools = session(useChannel: true);
      final pending = write
          ? _call(tools, _write, _new)
          : _call(tools, _status);
      await started.future;
      tools.cancel();
      expect(await pending, _error('cancelled'));
      response.complete(
        write ? root.path : {'batteryPercent': 99, 'charging': true},
      );
      await Future<void>.delayed(Duration.zero);
      expect(root.listSync(), isEmpty);
    }
  });
}
