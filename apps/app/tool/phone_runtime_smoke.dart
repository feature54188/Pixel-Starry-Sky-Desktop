import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:pixelsky_app/local/phone_session_runtime.dart';
import 'package:pixelsky_app/local/phone_tool_completions.dart';

class _Tools implements PhoneToolSession {
  int calls = 0;
  final _cancelled = Completer<void>();

  @override
  Future<void> get cancelled => _cancelled.future;

  @override
  bool get isCancelled => _cancelled.isCompleted;

  @override
  List<Map<String, dynamic>> get definitions => [
    {
      'type': 'function',
      'function': {'name': 'sample'},
    },
  ];

  @override
  Future<String> invoke(String name, Map<String, dynamic> arguments) async {
    _check(!isCancelled && name == 'sample' && arguments.isEmpty, 'invoke');
    calls++;
    return 'private-result';
  }

  @override
  void cancel() {
    if (!isCancelled) _cancelled.complete();
  }
}

class _Storage implements PhoneSessionStorage {
  String? config;
  final rows = <String, String>{};

  @override
  Future<String?> readConfig() async => config;

  @override
  Future<void> writeConfig(String value) async => config = value;

  @override
  Stream<Map<String, dynamic>> load() async* {
    for (final row in rows.values.toList()) {
      yield jsonDecode(row) as Map<String, dynamic>;
    }
  }

  @override
  Future<void> save(String id, Map<String, dynamic> data) async {
    rows[id] = jsonEncode(data);
  }

  @override
  Future<void> remove(String id) async {
    rows.remove(id);
  }
}

void _check(bool condition, String label) {
  if (!condition) throw StateError(label);
}

Future<void> main() async {
  final storage = _Storage();
  await storage.save('legacy', {
    'session': {
      'id': 'legacy',
      'title': '旧会话',
      'model': 'test',
      'updatedAt': 42,
      'state': 'running',
      'turnId': 'interrupted',
    },
    'seq': 41,
    'messages': [
      for (var index = 0; index < 41; index++)
        {
          'id': 'item-$index',
          'role': index.isEven ? 'user' : 'assistant',
          'text': '$index',
          'createdAt': index,
          if (index.isEven) 'clientMessageId': 'old-$index',
        },
    ],
  });
  final origins = <PhoneTurnOrigin>[];
  late StreamController<String> output;
  var closed = 0;
  PhoneSessionRuntime start() => PhoneSessionRuntime(
    storage: storage,
    inference: (request) {
      origins.add(request.origin);
      final tools = request.tools;
      if (tools != null) {
        _check(request.origin == PhoneTurnOrigin.local, 'local tools only');
        final cancellation = Completer<void>();
        return (
          text: phoneToolCompletions(
            tools: tools,
            messages: request.messages,
            timeout: request.timeout,
            cancelled: cancellation,
            complete: (history, definitions) async* {
              if (history.last['role'] == 'user') {
                yield '{"choices":[{"finish_reason":"tool_calls","message":'
                    '{"tool_calls":[{"id":"once","type":"function",'
                    '"function":{"name":"sample","arguments":"{}"}}]}}]}';
              } else {
                _check(history.last['content'] == 'private-result', 'result');
                yield '{"choices":[{"message":{"content":"done"}}]}';
              }
            },
          ),
          close: cancellation.complete,
        );
      }
      final stream = output = StreamController<String>();
      return (
        text: stream.stream,
        close: () {
          closed++;
          unawaited(stream.close());
        },
      );
    },
  );

  var runtime = start();
  try {
    await runtime.ensureReady();
    final peer = runtime.peer;
    final latest = peer.read('legacy');
    final older = peer.read('legacy', before: latest['before']);
    _check(latest['session']['state'] == 'error', 'interrupted turn');
    _check(latest['session']['turnId'] == null && latest['seq'] == 42, 'seq');
    _check(older['messages'].single['id'] == 'item-0', 'exclusive cursor');
    await peer.send('legacy', '40', 'old-40');
    _check(origins.isEmpty, 'no replay after recovery');

    await runtime.configure(
      baseUrl: 'https://example.invalid/v1',
      model: 'test',
    );
    final sessionId = await peer.create();
    await runtime.send(sessionId, '你好', 'first');
    final finished = peer.changes.firstWhere(
      (event) =>
          event['sessionId'] == sessionId &&
          peer.read(sessionId)['session']['state'] == 'idle',
    );
    output.add('星');
    output.add('空');
    await output.close();
    await finished.timeout(const Duration(seconds: 2));
    _check(peer.read(sessionId)['messages'].last['text'] == '星空', 'reply');
    _check(origins.single == PhoneTurnOrigin.local, 'local origin');

    await peer.send(sessionId, '继续', 'second');
    final running = runtime.read(sessionId)['session'];
    _check(origins.last == PhoneTurnOrigin.peer, 'peer origin');
    await runtime.stop(sessionId, running['turnId']);
    final stopped = peer.read(sessionId);
    _check(stopped['session']['state'] == 'idle' && closed == 2, 'stop');
    _check(!output.hasListener, 'cancel subscription');
    _check(!jsonEncode(stopped).contains('clientMessageId'), 'private ids');

    runtime.dispose();
    runtime = start();
    await runtime.ensureReady();
    await runtime.peer.send(sessionId, '继续', 'second');
    _check(origins.length == 2 && runtime.configured, 'restart and retry');
    _check(
      jsonEncode(runtime.read(sessionId)) == jsonEncode(stopped),
      'reload',
    );
    final tools = _Tools();
    await runtime.send(sessionId, '工具', 'third', tools: tools);
    await runtime.changes
        .firstWhere(
          (_) => runtime.read(sessionId)['session']['state'] != 'running',
        )
        .timeout(const Duration(seconds: 2));
    _check(tools.calls == 1 && tools.isCancelled, 'single-turn tools');
    _check(
      runtime.peer.read(sessionId)['messages'].last['text'] == 'done',
      'final reply',
    );
    _check(
      !storage.rows[sessionId]!.contains('private-result'),
      'ephemeral result',
    );
    stdout.writeln(
      'PASS Dart: recovery, paging, origins, reply, stop, restart, local tools',
    );
  } finally {
    runtime.dispose();
  }
}
