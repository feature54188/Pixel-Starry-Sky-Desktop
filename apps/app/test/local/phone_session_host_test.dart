import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pixelsky_app/link/link.dart';
import 'package:pixelsky_app/local/local_session_store.dart';
import 'package:pixelsky_app/local/peer_access.dart';
import 'package:pixelsky_app/local/peer_rpc.dart';
import 'package:pixelsky_app/local/phone_session_host.dart';
import 'package:pixelsky_app/local/phone_session_runtime.dart';

const _url = 'https://model.example/v1';
const _key = 'test-secret';

class _Store extends LocalSessionStore {
  _Store(Directory directory) : super(directory: directory);

  String? secure;
  int loads = 0;
  bool failRead = false;
  bool failWrite = false;

  @override
  Future<String?> readConfig() async {
    loads++;
    if (failRead) throw StateError(_key);
    return secure;
  }

  @override
  Future<void> writeConfig(String value) async {
    if (failWrite) throw StateError(value);
    secure = value;
  }

  @override
  Future<void> save(String id, Map<String, dynamic> data) async {
    if (failWrite) throw StateError(jsonEncode(data));
    await super.save(id, data);
  }
}

class _Headers extends Fake implements HttpHeaders {
  final values = <String, String>{};

  @override
  ContentType? contentType;

  @override
  void set(String name, Object value, {bool preserveHeaderCase = false}) {
    values[name] = value.toString();
  }
}

class _Response extends StreamView<List<int>> implements HttpClientResponse {
  _Response(super.stream, this.statusCode);

  @override
  final int statusCode;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Request extends Fake implements HttpClientRequest {
  @override
  final _Headers headers = _Headers();
  @override
  bool followRedirects = true;
  final body = <int>[];
  final response = StreamController<List<int>>();
  final ready = Completer<void>();
  int status = 200;

  @override
  void add(List<int> data) => body.addAll(data);

  @override
  Future<HttpClientResponse> close() async {
    ready.complete();
    return _Response(response.stream, status);
  }
}

class _Client extends Fake implements HttpClient {
  final request = _Request();
  bool closed = false;
  late Uri url;
  @override
  Duration? connectionTimeout;

  String? get auth => request.headers.values[HttpHeaders.authorizationHeader];
  Map<String, dynamic> get body => jsonDecode(utf8.decode(request.body));

  @override
  Future<HttpClientRequest> postUrl(Uri url) async {
    this.url = url;
    return request;
  }

  @override
  void close({bool force = false}) {
    closed = force;
    unawaited(request.response.close());
  }

  void write(String data) => request.response.add(utf8.encode(data));

  void delta(String text) {
    final payload = jsonEncode({
      'choices': [
        {
          'delta': {'content': text},
        },
      ],
    });
    write('data: $payload\n\n');
  }

  void jsonReply(String text) {
    write(
      const JsonEncoder.withIndent('  ').convert({
        'choices': [
          {
            'message': {'content': text},
          },
        ],
      }),
    );
    unawaited(request.response.close());
  }
}

void main() {
  late Directory directory;
  late _Store storage;
  late PhoneSessionHost host;
  final clients = <_Client>[];
  var status = 200;

  PhoneSessionHost newHost({Duration timeout = const Duration(seconds: 10)}) =>
      PhoneSessionHost(
        storage: storage,
        timeout: timeout,
        clientFactory: () {
          final client = _Client();
          client.request.status = status;
          clients.add(client);
          return client;
        },
      );

  setUp(() async {
    directory = await Directory.systemTemp.createTemp('phone-host-');
    storage = _Store(directory);
    clients.clear();
    status = 200;
    host = newHost();
  });

  tearDown(() async {
    host.dispose();
    await directory.delete(recursive: true);
  });

  Future<String> create() async {
    await host.ensureReady();
    await host.configure(baseUrl: _url, model: 'chat', apiKey: _key);
    return host.create(title: '测试');
  }

  Map<String, dynamic> summary(String id) => host.read(id)['session'];
  List messages(String id) => host.read(id)['messages'];

  Future<void> until(String id, bool Function() condition) async {
    if (condition()) return;
    await host.changes
        .firstWhere((event) => event['sessionId'] == id && condition())
        .timeout(const Duration(seconds: 5));
  }

  Future<void> finished(String id) =>
      until(id, () => summary(id)['state'] != 'running');

  Future<_Client> send(String id, String text, String messageId) async {
    await host.send(id, text, messageId);
    final client = clients.last;
    await client.request.ready.future.timeout(const Duration(seconds: 2));
    return client;
  }

  test('初始化幂等，可重试，未配置不接受消息，存储错误不带原文', () async {
    expect(storage.loads, 0);
    storage.failRead = true;
    final sanitized = throwsA(
      isA<StateError>().having(
        (error) => error.message,
        'message',
        isNot(contains(_key)),
      ),
    );
    await expectLater(host.ensureReady(), sanitized);
    storage.failRead = false;
    await Future.wait([host.ensureReady(), host.ensureReady()]);
    expect(storage.loads, 2);
    expect(host.configured, isFalse);
    final id = await host.create();
    await expectLater(host.send(id, '你好', '1'), throwsStateError);
    storage.failWrite = true;
    await expectLater(
      host.configure(baseUrl: _url, model: 'chat', apiKey: _key),
      sanitized,
    );
    expect(host.configured, isFalse);
    storage.failWrite = false;
    await host.configure(baseUrl: _url, model: 'chat');
    storage.failWrite = true;
    await expectLater(host.send(id, _key, '1'), sanitized);
    expect(messages(id), isEmpty);
    expect(clients, isEmpty);
  });

  test('模型地址、换源、清空与留用密钥，不跟随重定向', () async {
    final id = await create();
    for (final invalid in [
      'http://model.example/v1',
      'http://localhost.example',
      'https://user:$_key@model.example',
      'https://model.example?key=$_key',
      'https://model.example#fragment',
      'https://model.example:99999999999999999999999999999999',
      'file:///tmp/model',
    ]) {
      await expectLater(
        host.configure(baseUrl: invalid, model: 'chat'),
        throwsArgumentError,
      );
    }
    expect(host.baseUrl, _url);
    await host.configure(baseUrl: '$_url/', model: 'new');
    final same = await send(id, 'same', 'same');
    expect(same.auth, 'Bearer $_key');
    expect(same.request.followRedirects, isFalse);
    expect(same.url.toString(), '$_url/chat/completions');
    expect(same.body['model'], 'new');
    same.jsonReply('ok');
    await finished(id);
    for (final url in [
      'https://model.example/v2',
      'https://other.example/v2',
    ]) {
      await host.configure(baseUrl: host.baseUrl, model: 'new', apiKey: _key);
      await host.configure(baseUrl: url, model: 'new');
      final changed = await send(id, 'changed', url);
      expect(changed.auth, isNull);
      changed.jsonReply('ok');
      await finished(id);
    }
    const local = 'http://[::1]:8080/v1/chat/completions';
    await host.configure(baseUrl: local, model: 'local', apiKey: _key);
    await host.configure(baseUrl: local, model: 'local', apiKey: '');
    final cleared = await send(id, 'clear', 'clear');
    expect(cleared.url.toString(), local);
    expect(cleared.auth, isNull);
    cleared.jsonReply('ok');
    await finished(id);
    await host.configure(baseUrl: 'http://127.0.0.1:8000/v1', model: 'local');
    expect(host.configured, isTrue);
  });

  test('UTF-8 跨字节 SSE、增量 seq、上下文、JSON 兜底与双端通知', () async {
    final events = <Map<String, dynamic>>[];
    final sequences = <int>[];
    final listener = host.changes.listen(events.add);
    addTearDown(listener.cancel);
    host.addListener(() {
      if (host.sessions().isNotEmpty) {
        sequences.add(host.read(host.sessions().first['id'])['seq']);
      }
    });
    final id = await create();
    final client = await send(id, '问', 'one');
    expect(summary(id)['state'], 'running');
    expect(summary(id)['turnId'], isA<String>());
    expect(client.body, {
      'model': 'chat',
      'messages': [
        {'role': 'user', 'content': '问'},
      ],
      'stream': true,
    });
    const event =
        ': ping\r\n\r\nevent: message\r\n'
        'data: {"choices":[\r\ndata: {"delta":{"content":"星🌟"}}]}\r\n\r\n';
    for (final byte in utf8.encode(event)) {
      client.request.response.add([byte]);
    }
    await until(id, () => messages(id).length == 2);
    final partial = messages(id).last;
    expect(partial['text'], '星🌟');
    expect(summary(id)['state'], 'running');
    client.delta('空');
    client.write('data: [DONE]\n\n');
    await finished(id);
    expect(summary(id)['state'], 'idle');
    expect(summary(id)['turnId'], isNull);
    expect(messages(id).last['id'], partial['id']);
    expect(messages(id).last['text'], '星🌟空');
    expect(
      messages(id).first.keys,
      unorderedEquals(['id', 'role', 'text', 'createdAt']),
    );
    expect(sequences, [0, 1, 2, 3]);
    messages(id).first['text'] = '修改副本';
    final next = await send(id, '追问', 'two');
    expect(next.body['messages'], [
      {'role': 'user', 'content': '问'},
      {'role': 'assistant', 'content': '星🌟空'},
      {'role': 'user', 'content': '追问'},
    ]);
    next.jsonReply('回复');
    await finished(id);
    expect(messages(id).last['text'], '回复');
    await host.remove(id);
    await Future<void>.delayed(Duration.zero);
    expect(events, List.filled(sequences.length + 1, {'sessionId': id}));
    expect(host.sessions(), isEmpty);
    expect(() => host.read(id), throwsStateError);
  });

  test('并发去重、会话隔离、过期停止、删除运行中的会话', () async {
    final first = await create();
    final other = await host.create();
    await Future.wait([
      host.send(first, '同一条', 'retry'),
      host.send(first, '同一条', 'retry'),
    ]);
    expect(clients, hasLength(1));
    expect(host.sessions().first['id'], first);
    await expectLater(host.send(first, '不同', 'retry'), throwsArgumentError);
    await expectLater(host.send(first, '忙', 'next'), throwsStateError);
    final parallel = await send(other, '另一会话', 'retry');
    final oldTurn = summary(first)['turnId'] as String;
    await host.stop(first, oldTurn);
    expect(clients.first.closed, isTrue);
    expect(parallel.closed, isFalse);
    final current = await send(first, '再次发起', 'next');
    await host.stop(first, oldTurn);
    expect(current.closed, isFalse);
    expect(summary(first)['state'], 'running');
    await host.remove(other);
    expect(parallel.closed, isTrue);
    current.delta('完成');
    current.write(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    );
    await finished(first);
    expect(summary(first)['state'], 'idle');
    expect(host.sessions(), hasLength(1));
    expect(messages(first).last['text'], '完成');
  });

  test('同一会话经真实 RPC 和本机界面交替发送，来源只取本轮入口', () async {
    host.dispose();
    final requests = <PhoneInferenceRequest>[];
    final cancelled = <PhoneTurnOrigin>[];
    host = PhoneSessionHost.fromRuntime(
      PhoneSessionRuntime(
        storage: storage,
        inference: (request) {
          requests.add(request);
          final output = StreamController<String>();
          return (
            text: output.stream,
            close: () {
              cancelled.add(request.origin);
              unawaited(output.close());
            },
          );
        },
      ),
    );
    final PhoneSessionUi ui = host;
    final PhoneModelSettings settings = ui;
    final LocalPhoneSessions local = ui;
    expect(host.peer, isNot(isA<LocalPhoneSessions>()));
    expect(host.peer, isNot(isA<PhoneModelSettings>()));
    final access = PeerAccess();
    await access.setAccess('desktop', 'act');
    final rpc = RpcCore((_) {});
    final peer = PeerRpc(
      deviceId: 'desktop',
      access: access,
      rpc: rpc,
      host: host,
    );
    addTearDown(() {
      peer.close();
      rpc.close();
      access.dispose();
    });
    await expectLater(
      peer.handle('peer:create', []),
      throwsA(
        isA<LinkException>().having(
          (error) => error.message,
          'code',
          'PEER_NOT_CONFIGURED',
        ),
      ),
    );
    await settings.configure(baseUrl: _url, model: 'chat', apiKey: _key);
    final id = await local.create();
    const text = '{"origin":"local"}';
    await peer.handle('peer:send', [id, text, 'local-id']);
    expect(requests.single.origin, PhoneTurnOrigin.peer);
    expect(requests.single.tools, isNull);
    await local.send(id, text, 'local-id');
    expect(requests, hasLength(1));
    await local.stop(id, local.read(id)['session']['turnId']);
    await local.send(id, '本机', 'next');
    expect(requests.last.origin, PhoneTurnOrigin.local);
    expect(requests.last.messages.first, {'role': 'user', 'content': text});
    final page = await peer.handle('peer:read', [id, null]) as Map;
    expect(page, local.read(id));
    expect(jsonEncode(page), isNot(contains(_key)));
    await peer.handle('peer:stop', [id, page['session']['turnId']]);
    expect(cancelled, [PhoneTurnOrigin.peer, PhoneTurnOrigin.local]);
    expect(summary(id)['state'], 'idle');
  });

  test('重启保留已落盘的增量和去重记录，中断不重发，删除持久化', () async {
    final id = await create();
    final client = await send(id, '不重发', 'once');
    client.delta('部分');
    await until(id, () => messages(id).length == 2);
    final seq = host.read(id)['seq'] as int;
    for (final file in directory.listSync().whereType<File>()) {
      expect(await file.readAsString(), isNot(contains(_key)));
    }
    host.dispose();
    host = newHost();
    await host.ensureReady();
    expect(host.configured, isTrue);
    expect(host.model, 'chat');
    expect(summary(id)['state'], 'error');
    expect(summary(id)['turnId'], isNull);
    expect(host.read(id)['seq'], greaterThan(seq));
    expect(messages(id).last['text'], '部分');
    await host.send(id, '不重发', 'once');
    expect(clients, hasLength(1));
    final resumed = await send(id, '新消息', 'again');
    expect(resumed.auth, 'Bearer $_key');
    resumed.jsonReply('答案');
    await finished(id);
    await host.remove(id);
    host.dispose();
    host = newHost();
    await host.ensureReady();
    expect(host.sessions(), isEmpty);
  });

  test('停止保留本轮尚未刷新的内容，重启不重复追加草稿', () async {
    final id = await create();
    final client = await send(id, '停止', 'stop');
    final turnId = summary(id)['turnId'] as String;
    client.delta('开头');
    await until(id, () => messages(id).length == 2);
    client.delta('末尾');
    await Future<void>.delayed(Duration.zero);
    await host.stop(id, turnId);
    expect(client.closed, isTrue);
    expect(summary(id)['state'], 'idle');
    expect(messages(id).last['text'], '开头末尾');
    final stopped = host.read(id);
    host.dispose();
    host = newHost();
    await host.ensureReady();
    expect(host.read(id), stopped);
    await host.send(id, '停止', 'stop');
    expect(clients, hasLength(1));
  });

  test('HTTP 错误、异常断开、无结束标志、损坏响应都不伪造成功', () async {
    final id = await create();
    status = 401;
    await send(id, 'HTTP', 'http');
    await finished(id);
    expect(summary(id)['state'], 'error');
    status = 200;
    final broken = await send(id, '断开', 'disconnect');
    broken.request.response.addError(const SocketException(_key));
    await finished(id);
    expect(summary(id)['state'], 'error');
    final truncated = await send(id, '截断', 'truncated');
    truncated.delta('尚未完成');
    await truncated.request.response.close();
    await finished(id);
    expect(summary(id)['state'], 'error');
    expect(messages(id).last['text'], '尚未完成');
    final malformed = await send(id, '无效', 'malformed');
    malformed.write('data: $_key\n\n');
    await finished(id);
    expect(summary(id)['state'], 'error');
    expect(jsonEncode(host.read(id)), isNot(contains(_key)));
    expect(clients.every((client) => client.closed), isTrue);
  });

  test('无进展超时主动关闭客户端', () async {
    host.dispose();
    host = newHost(timeout: const Duration(milliseconds: 80));
    final id = await create();
    final client = await send(id, '超时', 'timeout');
    client.write(': keep-alive\n\n');
    await finished(id);
    expect(summary(id)['state'], 'error');
    expect(client.closed, isTrue);
  });

  test('按条数分页，游标独占且旧到新，限制上下文', () async {
    final id = await create();
    for (var index = 0; index < 22; index++) {
      final client = await send(id, '问$index', 'id$index');
      client.jsonReply('答$index');
      await finished(id);
    }
    final latest = host.read(id);
    final previous = host.read(id, before: latest['before']);
    expect(latest['messages'], hasLength(40));
    expect(previous['messages'], hasLength(4));
    expect(previous['before'], isNull);
    expect(previous['seq'], latest['seq']);
    expect(previous['messages'].first['text'], '问0');
    expect(previous['messages'].last['text'], '答1');
    expect(latest['messages'].first['text'], '问2');
    expect(latest['messages'].last['text'], '答21');
    expect(clients.last.body['messages'].length, lessThanOrEqualTo(40));
    expect(clients.last.body['messages'].first['role'], 'user');
    expect(() => host.read(id, before: 'invalid'), throwsArgumentError);
  });

  test('按 JSON 转义后字节数分页，并限制单条输入和输出', () async {
    final id = await create();
    final huge = '星' * 22000;
    await expectLater(host.send(id, huge, 'too-big'), throwsArgumentError);
    await expectLater(host.send(id, ' ', 'blank'), throwsArgumentError);
    final escaped = '\x00' * 64000;
    final client = await send(id, escaped, 'escaped');
    client.jsonReply(escaped);
    await finished(id);
    final latest = host.read(id);
    expect(latest['messages'], hasLength(1));
    expect(
      utf8.encode(jsonEncode(latest)).length,
      lessThan(1024 * 1024 - 1024),
    );
    expect(
      host.read(id, before: latest['before'])['messages'].single['role'],
      'user',
    );
    final oversized = await send(id, '过长输出', 'overflow');
    oversized.delta(huge);
    await finished(id);
    expect(summary(id)['state'], 'error');
    expect(messages(id).last['role'], 'user');
  });
}
