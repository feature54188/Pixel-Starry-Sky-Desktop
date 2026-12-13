import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pixelsky_app/local/local_chat_completions.dart';
import 'package:pixelsky_app/local/local_phone_tools.dart';
import 'package:pixelsky_app/local/phone_session_host.dart';
import 'package:pixelsky_app/local/phone_session_runtime.dart';

typedef _Json = Map<String, dynamic>;

class _Store implements PhoneSessionStorage {
  final saves = <String>[];
  bool fail = false;

  @override
  Future<String?> readConfig() async => null;

  @override
  Future<void> writeConfig(String value) async {}

  @override
  Stream<_Json> load() => const Stream.empty();

  @override
  Future<void> save(String id, _Json data) async {
    if (fail) throw StateError('disk');
    saves.add(jsonEncode(data));
  }

  @override
  Future<void> remove(String id) async {}
}

class _Tools implements PhoneToolSession {
  int cancels = 0;
  final _cancelled = Completer<void>();

  @override
  Future<void> get cancelled => _cancelled.future;

  @override
  bool get isCancelled => _cancelled.isCompleted;
  final calls = <String>[];
  Future<String> Function(String key)? confirm;
  final started = Completer<void>();

  @override
  List<_Json> get definitions => [
    {
      'type': 'function',
      'function': {
        'name': 'lookup',
        'parameters': {
          'type': 'object',
          'properties': {
            'key': {'type': 'string'},
            'flag': {'type': 'boolean'},
          },
          'required': ['key'],
          'additionalProperties': false,
        },
      },
    },
  ];

  @override
  Future<String> invoke(String name, _Json arguments) async {
    if (name != 'lookup' || cancels != 0) throw StateError('unexpected call');
    final key = arguments['key'] as String;
    calls.add(key);
    if (!started.isCompleted) started.complete();
    if (confirm != null) return confirm!(key);
    return 'private-result:$key';
  }

  @override
  void cancel() {
    if (isCancelled) return;
    cancels++;
    _cancelled.complete();
  }
}

class _RecordedTools implements PhoneToolSession {
  _RecordedTools(this.local);

  final LocalPhoneTools local;
  final calls = <String>[];
  final results = <_Json>[];

  @override
  List<_Json> get definitions => local.definitions;

  @override
  Future<void> get cancelled => local.cancelled;

  @override
  bool get isCancelled => local.isCancelled;

  @override
  Future<String> invoke(String name, _Json arguments) async {
    calls.add(name);
    final result = await local.invoke(name, arguments);
    results.add(jsonDecode(result) as _Json);
    return result;
  }

  @override
  void cancel() => local.cancel();
}

class _Headers extends Fake implements HttpHeaders {
  @override
  ContentType? contentType;

  @override
  void set(String name, Object value, {bool preserveHeaderCase = false}) {}
}

class _Response extends StreamView<List<int>> implements HttpClientResponse {
  _Response(super.stream);

  @override
  int get statusCode => 200;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Request extends Fake implements HttpClientRequest {
  _Request(this.server);
  final _Server server;

  @override
  final headers = _Headers();
  @override
  bool followRedirects = true;

  @override
  void add(List<int> data) {
    server.bodies.add(jsonDecode(utf8.decode(data)) as _Json);
  }

  @override
  Future<HttpClientResponse> close() async {
    if (followRedirects) throw StateError('redirect');
    final reply = server.replies.removeAt(0);
    return _Response(reply);
  }
}

class _Server extends Fake implements HttpClient {
  final bodies = <_Json>[];
  final replies = <Stream<List<int>>>[];
  Future<void> Function()? beforePost;
  int closes = 0;

  void reply(String data, {bool split = false}) {
    final bytes = utf8.encode(data);
    replies.add(
      split
          ? Stream.fromIterable(bytes.map((byte) => [byte]))
          : Stream.value(bytes),
    );
  }

  @override
  Duration? connectionTimeout;

  @override
  Future<HttpClientRequest> postUrl(Uri url) async {
    if (url.toString() != 'https://example.invalid/v1/chat/completions') {
      throw StateError('wrong endpoint');
    }
    await beforePost?.call();
    return _Request(this);
  }

  @override
  void close({bool force = false}) {
    if (force) closes++;
  }
}

_Json _call(String id, String key, {String? raw, String name = 'lookup'}) => {
  'id': id,
  'type': 'function',
  'function': {
    'name': name,
    'arguments': raw ?? jsonEncode({'key': key}),
  },
};

String _json(List<_Json> calls, {String? finish = 'tool_calls'}) => jsonEncode({
  'choices': [
    {
      'message': {'role': 'assistant', 'tool_calls': calls},
      'finish_reason': finish,
    },
  ],
});

String _delta(_Json data, [String? finish]) {
  final event = jsonEncode({
    'choices': [
      {'index': 0, 'delta': data, 'finish_reason': finish},
    ],
  });
  return 'data: $event\r\n\r\n';
}

const _done = 'data: [DONE]\n\n';
const _answer =
    '{"choices":[{"message":{"content":"完成"},"finish_reason":"stop"}]}';

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();
  late _Store store;
  late _Server server;
  late _Tools tools;
  late PhoneSessionHost host;
  late String sessionId;
  var disposed = false;

  Future<void> start([Duration timeout = const Duration(seconds: 4)]) async {
    store = _Store();
    server = _Server();
    tools = _Tools();
    disposed = false;
    host = PhoneSessionHost(
      storage: store,
      clientFactory: () => server,
      timeout: timeout,
    );
    await host.ensureReady();
    await host.configure(baseUrl: 'https://example.invalid/v1', model: 'chat');
    sessionId = await host.create();
  }

  setUp(() => start());
  tearDown(() {
    if (!disposed) host.dispose();
  });

  _Json page() => host.peer.read(sessionId);
  Future<void> finished(String expected) async {
    if (page()['session']['state'] == 'running') {
      await host.changes
          .firstWhere((_) => page()['session']['state'] != 'running')
          .timeout(const Duration(seconds: 2));
    }
    expect(page()['session']['state'], expected);
  }

  Future<void> send() => host.send(sessionId, '本机', 'once', tools: tools);

  for (final mode in ['cancel', 'background', 'deny']) {
    test('真实 LocalPhoneTools 第二项 $mode：整轮撤销与单项拒绝分开', () async {
      binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      final second = Completer<void>();
      final answer = Completer<bool>();
      var prompts = 0;
      final local = LocalPhoneTools(
        isAndroid: false,
        confirm: (request) async {
          prompts++;
          if (prompts == 1) return true;
          if (prompts == 2) {
            second.complete();
            return answer.future;
          }
          return false;
        },
      );
      addTearDown(() {
        local.cancel();
        binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      });
      final recorded = _RecordedTools(local);
      server.reply(
        _json([
          _call('first', '', name: 'phone_status', raw: '{}'),
          _call('second', '', name: 'phone_list_files', raw: '{}'),
          _call(
            'third',
            '',
            name: 'phone_read_file',
            raw: '{"name":"sample.txt"}',
          ),
        ]),
      );
      server.reply(_answer);
      await host.send(sessionId, '本轮', 'local', tools: recorded);
      await second.future.timeout(const Duration(seconds: 1));
      expect(recorded.results.single['ok'], isTrue);
      expect(server.bodies, hasLength(1));
      switch (mode) {
        case 'cancel':
          local.cancel();
        case 'background':
          binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
        case 'deny':
          answer.complete(false);
      }
      await finished('idle');
      if (!answer.isCompleted) answer.complete(false);
      await Future<void>.delayed(Duration.zero);
      expect(local.isCancelled, isTrue);
      expect(server.closes, 1);
      expect(page()['session']['turnId'], isNull);
      expect(recorded.calls, [
        'phone_status',
        'phone_list_files',
        if (mode == 'deny') 'phone_read_file',
      ]);
      expect(prompts, recorded.calls.length);
      expect(store.saves.join(), isNot(contains('platform')));
      if (mode == 'deny') {
        expect(server.bodies, hasLength(2));
        final messages = server.bodies.last['messages'] as List;
        expect(jsonDecode(messages[2]['content'])['ok'], isTrue);
        expect(jsonDecode(messages[3]['content'])['error'], 'denied');
        expect(messages[4]['tool_call_id'], 'third');
        expect(page()['messages'].last['text'], '完成');
      } else {
        expect(server.bodies, hasLength(1));
        expect(page()['messages'], hasLength(1));
        expect(page()['seq'], 2);
      }
    });
  }

  test('真实工具在网络等待时撤销，关闭推理且不等待超时', () async {
    final listening = Completer<void>();
    final response = StreamController<List<int>>(onListen: listening.complete);
    server.replies.add(response.stream);
    final local = LocalPhoneTools(
      isAndroid: false,
      confirm: (_) async => false,
    );
    await host.send(sessionId, '本轮', 'local', tools: local);
    await listening.future.timeout(const Duration(seconds: 1));
    local.cancel();
    await finished('idle');
    expect(server.closes, 1);
    expect(response.hasListener, isFalse);
    await response.close();
    expect(server.bodies, hasLength(1));
    expect(page()['session']['turnId'], isNull);
    expect(page()['messages'], hasLength(1));
  });

  test('撤销时下一轮连接尚未就绪，连接返回后也不能发出结果', () async {
    final connecting = Completer<void>();
    final connected = Completer<void>();
    server.beforePost = () async {
      if (server.bodies.isEmpty) return;
      connecting.complete();
      await connected.future;
    };
    server.reply(_json([_call('first', '', name: 'phone_status', raw: '{}')]));
    final local = LocalPhoneTools(isAndroid: false, confirm: (_) async => true);
    final recorded = _RecordedTools(local);
    await host.send(sessionId, '本轮', 'local', tools: recorded);
    await connecting.future.timeout(const Duration(seconds: 1));
    expect(recorded.results.single['ok'], isTrue);
    local.cancel();
    await finished('idle');
    connected.complete();
    await Future<void>.delayed(Duration.zero);
    expect(server.bodies, hasLength(1));
    expect(server.closes, 1);
    expect(page()['messages'], hasLength(1));
    expect(page()['seq'], 2);
  });

  test('已撤销的单轮授权不发模型请求，也不会降级为无工具请求', () async {
    tools.cancel();
    await send();
    await finished('idle');
    expect(page()['session']['turnId'], isNull);
    expect(server.bodies, isEmpty);
    expect(tools.calls, isEmpty);
  });

  test('SSE 交错分片、等待确认、多次回传，仅最终文本落盘和共享', () async {
    final gate = Completer<String>();
    tools.confirm = (key) async =>
        key == '星🌟' ? gate.future : 'private-result:$key';
    server.reply(
      [
        _delta({
          'role': 'assistant',
          'content': 'private-plan',
          'tool_calls': [
            {
              'index': 0,
              'type': 'function',
              'id': 'call-',
              'function': {'name': 'look', 'arguments': '{"ke'},
            },
            {'index': 1, ..._call('call-2', 'private-second')},
          ],
        }),
        _delta({
          'tool_calls': [
            {
              'index': 0,
              'id': '1',
              'function': {'name': 'up', 'arguments': 'y":"星🌟"}'},
            },
          ],
        }),
        _delta({}, 'tool_calls'),
        'data: {"choices":[]}\n\n',
        _done,
      ].join(),
      split: true,
    );
    server.reply(_json([_call('call-3', 'private-third')]));
    server.reply(
      _delta({'content': '最'}) + _delta({'content': '终'}, 'stop') + _done,
    );
    await send();
    await tools.started.future.timeout(const Duration(seconds: 1));
    expect(tools.calls, ['星🌟']);
    expect(server.bodies, hasLength(1));
    expect(page()['messages'], hasLength(1));
    gate.complete('private-result:first');
    await finished('idle');
    expect(tools.calls, ['星🌟', 'private-second', 'private-third']);
    expect(tools.cancels, 1);
    expect(server.closes, 1);
    expect(server.bodies, hasLength(3));
    for (final body in server.bodies) {
      expect(body['tools'], tools.definitions);
      expect(body['stream'], isTrue);
    }
    expect(server.bodies[1]['messages'], [
      {'role': 'user', 'content': '本机'},
      {
        'role': 'assistant',
        'content': 'private-plan',
        'tool_calls': [
          _call('call-1', '星🌟'),
          _call('call-2', 'private-second'),
        ],
      },
      {
        'role': 'tool',
        'tool_call_id': 'call-1',
        'content': 'private-result:first',
      },
      {
        'role': 'tool',
        'tool_call_id': 'call-2',
        'content': 'private-result:private-second',
      },
    ]);
    expect(server.bodies.last['messages'].last['tool_call_id'], 'call-3');
    expect(page()['messages'].last['text'], '最终');
    expect(page()['messages'], hasLength(2));
    for (final data in [...store.saves, jsonEncode(page())]) {
      expect(data, isNot(contains('private-')));
      expect(data, isNot(contains('tool_calls')));
      expect(data, isNot(contains('星🌟')));
    }
    server.reply(_answer);
    await host.peer.send(sessionId, '继续', 'peer');
    await finished('idle');
    expect(server.bodies.last.containsKey('tools'), isFalse);
    expect(jsonEncode(server.bodies.last), isNot(contains('private-')));
    expect(tools.calls, hasLength(3));
  });

  test('非流 JSON 回传后得到正常文本，重试不重新执行', () async {
    server.reply(_json([_call('id', 'one')]));
    server.reply(_answer);
    await send();
    await finished('idle');
    expect(page()['messages'].last['text'], '完成');
    expect(tools.calls, ['one']);
    expect(server.bodies.last['messages'][1]['content'], isNull);
    expect(tools.cancels, 1);
    final retry = _Tools();
    await host.send(sessionId, '本机', 'once', tools: retry);
    expect(retry.cancels, 1);
    expect(server.bodies, hasLength(2));
  });

  test('默认与对端请求不携带工具，伪造 peer 推理请求也不执行', () async {
    final malicious = _json([_call('call', 'bad')]);
    server.reply(malicious);
    await host.send(sessionId, '默认', 'local');
    await finished('error');
    server.reply(malicious);
    await host.peer.send(sessionId, '对端', 'peer');
    await finished('error');
    server.reply(malicious);
    final generation = localChatInference(() => server)(
      PhoneInferenceRequest(
        origin: PhoneTurnOrigin.peer,
        baseUrl: 'https://example.invalid/v1',
        model: 'chat',
        apiKey: '',
        messages: const [],
        timeout: const Duration(seconds: 1),
        tools: tools,
      ),
    );
    await expectLater(generation.text.drain<void>(), throwsStateError);
    generation.close();
    expect(server.bodies, hasLength(3));
    for (final body in server.bodies) {
      expect(body.containsKey('tools'), isFalse);
    }
    expect(tools.calls, isEmpty);
  });

  final first = _call('id', 'one');
  final streamed = _delta({
    'tool_calls': [
      {'index': 0, ...first},
    ],
  });
  for (final (label, data) in [
    ('SSE 意外断开', streamed),
    ('SSE 缺少结束原因', streamed + _done),
    ('SSE 错误', '${streamed}data: {"error":"offline"}\n\n'),
    ('JSON 缺少结束原因', _json([first], finish: null)),
    ('截断', _json([first], finish: 'length')),
    ('错误结束原因', _json([first], finish: 'stop')),
    ('未知工具', _json([first, _call('other', 'two', name: 'unknown')])),
    ('重复 ID', _json([first, _call('id', 'two')])),
    ('重复参数', _json([first, _call('other', 'one')])),
    ('损坏参数', _json([first, _call('other', '', raw: '{')])),
    ('非对象', _json([first, _call('other', '', raw: '[]')])),
    ('缺必填项', _json([first, _call('other', '', raw: '{}')])),
    ('参数类型', _json([first, _call('other', '', raw: '{"key":3}')])),
    ('超长参数', _json([first, _call('other', '字' * 22000)])),
    (
      '超量',
      _json([
        for (var index = 0; index < 9; index++) _call('$index', '$index'),
      ]),
    ),
  ]) {
    test('$label：整批拒绝，不执行有效前缀', () async {
      server.reply(data);
      await send();
      await finished('error');
      expect(tools.calls, isEmpty);
      expect(tools.cancels, 1);
      expect(server.bodies, hasLength(1));
      expect(page()['messages'], hasLength(1));
    });
  }

  test('跨轮重排参数和更换 ID 不会重复执行', () async {
    server.reply(_json([_call('id', '', raw: '{"key":"one","flag":true}')]));
    server.reply(_json([_call('new', '', raw: '{"flag": true,"key":"one"}')]));
    await send();
    await finished('error');
    expect(tools.calls, ['one']);
    expect(server.bodies, hasLength(2));
  });

  test('最多四批，再次请求工具时拒绝', () async {
    for (var index = 0; index < 5; index++) {
      server.reply(_json([_call('$index', '$index')]));
    }
    await send();
    await finished('error');
    expect(tools.calls, ['0', '1', '2', '3']);
    expect(server.bodies, hasLength(5));
    expect(tools.cancels, 1);
  });

  test('收到完成原因后若流报错，不执行或回退重试', () async {
    final response = StreamController<List<int>>();
    response.add(utf8.encode(streamed + _delta({}, 'tool_calls')));
    response.addError(const SocketException('offline'));
    unawaited(response.close());
    server.replies.add(response.stream);
    await send();
    await finished('error');
    expect(tools.calls, isEmpty);
    expect(tools.cancels, 1);
    expect(server.bodies, hasLength(1));
  });

  test('等待网络时停止，解除订阅，迟到的工具响应不执行', () async {
    final listening = Completer<void>();
    final response = StreamController<List<int>>(onListen: listening.complete);
    server.replies.add(response.stream);
    await send();
    await listening.future.timeout(const Duration(seconds: 1));
    final turn = page()['session']['turnId'] as String;
    await host.stop(sessionId, 'stale');
    expect(tools.cancels, 0);
    await host.stop(sessionId, turn);
    await Future<void>.delayed(Duration.zero);
    expect(response.hasListener, isFalse);
    response.add(utf8.encode(_json([first])));
    await response.close();
    expect(tools.calls, isEmpty);
    expect(tools.cancels, 1);
    expect(server.bodies, hasLength(1));
    await finished('idle');
  });

  test('回传结果后异常断开，不重做已完成操作', () async {
    server.reply(_json([first]));
    server.replies.add(Stream.error(const SocketException('offline')));
    await send();
    await finished('error');
    expect(tools.calls, ['one']);
    expect(tools.cancels, 1);
    expect(server.bodies, hasLength(2));
    expect(page()['messages'], hasLength(1));
  });

  for (final mode in ['stop', 'timeout', 'dispose', 'reject', 'oversize']) {
    test('确认期间 $mode 不再执行或重发，迟到结果丢弃', () async {
      if (mode == 'timeout') {
        host.dispose();
        await start(const Duration(milliseconds: 100));
      }
      final gate = Completer<String>();
      tools.confirm = (_) => gate.future;
      server.reply(_json([first, _call('other', 'two')]));
      await send();
      await tools.started.future.timeout(const Duration(seconds: 1));
      switch (mode) {
        case 'stop':
          await host.peer.stop(sessionId, page()['session']['turnId']);
          await finished('idle');
        case 'timeout':
          await finished('error');
        case 'dispose':
          host.dispose();
          disposed = true;
        case 'reject':
          gate.completeError(StateError('denied'));
          await finished('error');
        case 'oversize':
          gate.complete('星' * 22000);
          await finished('error');
      }
      if (!gate.isCompleted) gate.complete('late');
      await Future<void>.delayed(Duration.zero);
      expect(tools.calls, ['one']);
      expect(tools.cancels, 1);
      expect(server.bodies, hasLength(1));
      expect(server.closes, 1);
    });
  }

  test('发送前校验或保存失败也释放单轮授权', () async {
    final invalid = _Tools();
    await expectLater(
      host.send(sessionId, '', 'bad', tools: invalid),
      throwsArgumentError,
    );
    expect(invalid.cancels, 1);
    store.fail = true;
    await expectLater(send(), throwsStateError);
    expect(tools.cancels, 1);
    expect(server.bodies, isEmpty);
  });
}
