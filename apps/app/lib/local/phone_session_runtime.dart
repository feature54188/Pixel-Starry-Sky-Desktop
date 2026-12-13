import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'phone_model_url.dart';
import 'phone_session_ports.dart';

export 'phone_session_ports.dart';

typedef _Json = Map<String, dynamic>;

const _messageLimit = 64 * 1024;
const _pageLimit = 512 * 1024;
const _pageCount = 40;

final class PhoneSessionRuntime
    implements LocalPhoneSessions, PhoneModelSettings, PeerSessionSource {
  PhoneSessionRuntime({
    required this._storage,
    required this._inference,
    this._timeout = const Duration(seconds: 90),
  });

  @override
  late final PeerPhoneSessions peer = _PeerPhoneSessions(this);

  final PhoneSessionStorage _storage;
  final PhoneInference _inference;
  final Duration _timeout;
  final _random = Random.secure();
  final _sessions = <String, _Session>{};
  final _active = <String, _Turn>{};
  final _events = StreamController<String?>.broadcast();
  Future<void>? _loading;
  Future<void> _writes = Future.value();
  bool _ready = false;
  bool _disposed = false;
  int _lastTime = 0;
  String _baseUrl = '';
  String _model = '';
  String _apiKey = '';

  @override
  bool get configured => _baseUrl.isNotEmpty && _model.isNotEmpty;
  @override
  String get baseUrl => _baseUrl;
  @override
  String get model => _model;
  Stream<String?> get events => _events.stream;

  @override
  Stream<Map<String, dynamic>> get changes => events
      .where((sessionId) => sessionId != null)
      .map((sessionId) => {'sessionId': sessionId});

  @override
  Future<void> ensureReady() => _loading ??= _load();

  Future<void> _load() async {
    try {
      final raw = await _storage.readConfig();
      final config = raw == null ? null : jsonDecode(raw) as _Json;
      final loaded = <String, _Session>{};
      final interrupted = <String>[];
      await for (final data in _storage.load()) {
        var session = _Session.fromJson(data);
        _lastTime = max(_lastTime, session.updatedAt);
        if (session.state == 'running') {
          session = session.next('error', _now());
          await _storage.save(session.id, session.toJson());
          interrupted.add(session.id);
        }
        loaded[session.id] = session;
      }
      if (_disposed) return;
      if (config != null) {
        _baseUrl = localModelBaseUrl(config['baseUrl'] as String);
        _model = config['model'] as String;
        _apiKey = config['apiKey'] as String;
      }
      _sessions.addAll(loaded);
      _ready = true;
      if (interrupted.isEmpty) _events.add(null);
      for (final id in interrupted) {
        _events.add(id);
      }
    } catch (_) {
      _loading = null;
      throw StateError('无法读取本机会话或模型配置，请检查本机存储后重试');
    }
  }

  Future<Result> _edit<Result>(Future<Result> Function() action) {
    final result = _writes.then((_) {
      if (!_ready || _disposed) throw StateError('手机会话尚未就绪');
      return action();
    });
    _writes = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }

  @override
  Future<void> configure({
    required String baseUrl,
    required String model,
    String? apiKey,
  }) => _edit(() async {
    final url = localModelBaseUrl(baseUrl);
    final name = model.trim();
    _checkLabel(name, '模型名');
    final key = apiKey?.trim() ?? (url == _baseUrl ? _apiKey : '');
    if (key.length > 4096 || RegExp(r'[^\x21-\x7e]').hasMatch(key)) {
      throw ArgumentError('模型密钥格式无效');
    }
    try {
      await _storage.writeConfig(
        jsonEncode({'baseUrl': url, 'model': name, 'apiKey': key}),
      );
    } catch (_) {
      throw StateError('无法安全保存模型配置');
    }
    _baseUrl = url;
    _model = name;
    _apiKey = key;
    if (!_disposed) _events.add(null);
  });

  @override
  Future<String> create({String? title}) => _edit(() async {
    final name = title?.trim() ?? '';
    if (name.isNotEmpty) _checkLabel(name, '会话标题');
    if (_sessions.length >= 512) throw StateError('本机会话已达上限');
    final session = _Session(
      id: _id(),
      title: name.isEmpty ? '新对话' : name,
      model: _model,
      updatedAt: _now(),
    );
    await _save(session);
    return session.id;
  });

  @override
  Future<void> remove(String sessionId) => _edit(() async {
    _session(sessionId);
    try {
      await _storage.remove(sessionId);
    } catch (_) {
      throw StateError('无法删除本机会话');
    }
    _active.remove(sessionId)?.close();
    _sessions.remove(sessionId);
    _changed(sessionId);
  });

  @override
  List<Map<String, dynamic>> sessions() {
    final recent = _sessions.values.toList()
      ..sort((left, right) => right.updatedAt.compareTo(left.updatedAt));
    return [for (final session in recent) session.summary()];
  }

  @override
  Map<String, dynamic> read(String sessionId, {String? before}) {
    final session = _session(sessionId);
    final messages = session.messages;
    final end = before == null
        ? messages.length
        : messages.lastIndexWhere((message) => message['id'] == before);
    if (end < 0) throw ArgumentError('无效的会话分页游标');
    var start = end;
    var bytes = 0;
    while (start > 0 && end - start < _pageCount) {
      bytes += utf8.encode(jsonEncode(messages[start - 1])).length + 1;
      if (bytes > _pageLimit) {
        if (start == end) throw StateError('本机消息超出分页上限');
        break;
      }
      start--;
    }
    return {
      'session': session.summary(),
      'messages': [
        for (var index = start; index < end; index++)
          Map<String, dynamic>.of(messages[index])..remove('clientMessageId'),
      ],
      'before': start > 0 ? messages[start]['id'] : null,
      'seq': session.seq,
    };
  }

  @override
  Future<void> send(
    String sessionId,
    String text,
    String clientMessageId, {
    PhoneToolSession? tools,
  }) => _send(sessionId, text, clientMessageId, PhoneTurnOrigin.local, tools);

  Future<void> _send(
    String sessionId,
    String text,
    String clientMessageId,
    PhoneTurnOrigin origin, [
    PhoneToolSession? tools,
  ]) async {
    var accepted = false;
    try {
      await _edit(() async {
        final session = _session(sessionId);
        _checkLabel(clientMessageId, '消息编号');
        if (text.trim().isEmpty || utf8.encode(text).length > _messageLimit) {
          throw ArgumentError('消息不能为空或超过 64 KiB');
        }
        final duplicate = session.messages.lastIndexWhere(
          (message) => message['clientMessageId'] == clientMessageId,
        );
        if (duplicate >= 0) {
          if (session.messages[duplicate]['text'] != text) {
            throw ArgumentError('消息编号已用于其他内容');
          }
          return;
        }
        if (!configured) throw StateError('请先配置本机聊天模型');
        if (session.state == 'running') throw StateError('此会话正在生成回复');
        final turn = _Turn(sessionId, _id(), origin, tools);
        final now = _now();
        final running = session.next(
          'running',
          now,
          turnId: turn.id,
          model: _model,
          messages: [
            ...session.messages,
            {
              'id': 'user:${turn.id}',
              'clientMessageId': clientMessageId,
              'role': 'user',
              'text': text,
              'createdAt': now,
            },
          ],
        );
        await _save(running);
        if (_disposed) return;
        _active[sessionId] = turn;
        accepted = true;
        _start(turn, running);
      });
    } finally {
      if (!accepted) _cancelTools(tools);
    }
  }

  @override
  Future<void> stop(String sessionId, String turnId) {
    final active = _active[sessionId];
    if (active != null && active.id == turnId && active.tools != null) {
      active.close();
    }
    return _edit(() async {
      _session(sessionId);
      final turn = _active[sessionId];
      if (turn == null || turn.id != turnId) return;
      await _update(turn, 'idle');
    });
  }

  void _start(_Turn turn, _Session session) {
    try {
      final tools = turn.tools;
      if (tools != null) {
        if (tools.isCancelled) {
          _background(turn, 'idle');
          return;
        }
        unawaited(tools.cancelled.then((_) => _background(turn, 'idle')));
      }
      final generation = _inference(
        PhoneInferenceRequest(
          origin: turn.origin,
          timeout: _timeout,
          baseUrl: _baseUrl,
          model: session.model,
          apiKey: _apiKey,
          messages: session.context(),
          tools: turn.origin == PhoneTurnOrigin.local ? turn.tools : null,
        ),
      );
      turn.closeGeneration = generation.close;
      void resetTimeout() {
        turn.deadline?.cancel();
        turn.deadline = Timer(_timeout, () => _background(turn, 'error'));
      }

      resetTimeout();
      turn.subscription = generation.text.listen(
        (text) {
          if (text.isEmpty || turn._closed || tools?.isCancelled == true) {
            return;
          }
          turn.bytes += utf8.encode(text).length;
          if (turn.bytes > _messageLimit) {
            _background(turn, 'error');
            return;
          }
          if (turn.tools == null) resetTimeout();
          final first = turn.text.isEmpty;
          turn.createdAt ??= _now();
          turn.text.write(text);
          if (first) {
            _background(turn, 'running');
            return;
          }
          turn.flush ??= Timer(const Duration(milliseconds: 150), () {
            turn.flush = null;
            _background(turn, 'running');
          });
        },
        onError: (Object _) => _background(turn, 'error'),
        onDone: () => _background(turn, turn.text.isEmpty ? 'error' : 'idle'),
        cancelOnError: true,
      );
    } catch (_) {
      _background(turn, 'error');
    }
  }

  void _background(_Turn turn, String state) {
    if (turn._closed || _active[turn.sessionId] != turn) return;
    if (turn.tools?.isCancelled == true) state = 'idle';
    if (state != 'running') turn.close();
    _edit(() => _update(turn, state)).ignore();
  }

  Future<void> _update(_Turn turn, String state) async {
    if (_active[turn.sessionId] != turn) return;
    final session = _session(turn.sessionId);
    if (state != 'running') {
      _active.remove(session.id);
      turn.close();
    }
    final messages = [...session.messages];
    if (turn.text.isNotEmpty) {
      final id = 'assistant:${turn.id}';
      if (messages.last['id'] == id) messages.removeLast();
      messages.add({
        'id': id,
        'role': 'assistant',
        'text': turn.text.toString(),
        'createdAt': turn.createdAt,
      });
    }
    final next = session.next(
      state,
      _now(),
      turnId: state == 'running' ? turn.id : null,
      messages: messages,
    );
    try {
      await _save(next);
    } on StateError {
      _active.remove(session.id)?.close();
      _publish(next.next('error', _now()));
      rethrow;
    }
  }

  Future<void> _save(_Session session) async {
    try {
      await _storage.save(session.id, session.toJson());
    } catch (_) {
      throw StateError('无法保存本机会话');
    }
    _publish(session);
  }

  void _publish(_Session session) {
    _sessions[session.id] = session;
    _changed(session.id);
  }

  void _changed(String id) {
    if (_disposed) return;
    _events.add(id);
  }

  _Session _session(String id) =>
      _sessions[id] ?? (throw StateError('本机会话不存在'));

  int _now() =>
      _lastTime = max(DateTime.now().millisecondsSinceEpoch, _lastTime + 1);

  String _id() =>
      base64Url.encode(List.generate(18, (_) => _random.nextInt(256)));

  void _checkLabel(String value, String name) {
    if (value.trim().isEmpty ||
        utf8.encode(value).length > 256 ||
        RegExp(r'[\x00-\x1f\x7f]').hasMatch(value)) {
      throw ArgumentError('$name不能为空、包含控制字符或超过 256 字节');
    }
  }

  void dispose() {
    _disposed = true;
    for (final turn in _active.values) {
      turn.close();
    }
    _active.clear();
    unawaited(_events.close());
  }
}

final class _PeerPhoneSessions implements PeerPhoneSessions {
  _PeerPhoneSessions(this._runtime);

  final PhoneSessionRuntime _runtime;

  @override
  Stream<Map<String, dynamic>> get changes => _runtime.changes;

  @override
  Future<void> ensureReady() => _runtime.ensureReady();

  @override
  List<Map<String, dynamic>> sessions() => _runtime.sessions();

  @override
  Map<String, dynamic> read(String sessionId, {String? before}) =>
      _runtime.read(sessionId, before: before);

  @override
  Future<String> create() async {
    if (!_runtime.configured) throw const PhoneModelNotConfigured();
    return _runtime.create();
  }

  @override
  Future<void> send(String sessionId, String text, String clientMessageId) =>
      _runtime._send(sessionId, text, clientMessageId, PhoneTurnOrigin.peer);

  @override
  Future<void> stop(String sessionId, String turnId) =>
      _runtime.stop(sessionId, turnId);
}

void _cancelTools(PhoneToolSession? tools) {
  try {
    if (tools != null && !tools.isCancelled) tools.cancel();
  } catch (_) {
    return;
  }
}

class _Turn {
  _Turn(this.sessionId, this.id, this.origin, this.tools);

  final String sessionId;
  final String id;
  final PhoneTurnOrigin origin;
  final PhoneToolSession? tools;
  bool _closed = false;
  final text = StringBuffer();
  int bytes = 0;
  int? createdAt;
  Timer? flush;
  Timer? deadline;
  void Function()? closeGeneration;
  StreamSubscription<String>? subscription;

  void close() {
    if (_closed) return;
    _closed = true;
    flush?.cancel();
    deadline?.cancel();
    subscription?.cancel().ignore();
    subscription = null;
    final close = closeGeneration;
    closeGeneration = null;
    try {
      close?.call();
    } finally {
      _cancelTools(tools);
    }
  }
}

class _Session {
  _Session({
    required this.id,
    required this.title,
    required this.model,
    required this.updatedAt,
    this.state = 'idle',
    this.turnId,
    this.seq = 0,
    this.messages = const [],
  });

  final String id;
  final String title;
  final String model;
  final int updatedAt;
  final String state;
  final String? turnId;
  final int seq;
  final List<_Json> messages;

  factory _Session.fromJson(_Json data) {
    final info = data['session'] as _Json;
    return _Session(
      id: info['id'] as String,
      title: info['title'] as String,
      model: info['model'] as String,
      updatedAt: info['updatedAt'] as int,
      state: info['state'] as String,
      turnId: info['turnId'] as String?,
      seq: data['seq'] as int,
      messages: (data['messages'] as List).cast<_Json>(),
    );
  }

  _Session next(
    String state,
    int updatedAt, {
    String? turnId,
    String? model,
    List<_Json>? messages,
  }) => _Session(
    id: id,
    title: title,
    model: model ?? this.model,
    updatedAt: updatedAt,
    state: state,
    turnId: turnId,
    seq: seq + 1,
    messages: messages ?? this.messages,
  );

  _Json summary() => {
    'id': id,
    'title': title,
    'model': model,
    'state': state,
    'updatedAt': updatedAt,
    'turnId': turnId,
  };

  _Json toJson() => {'session': summary(), 'messages': messages, 'seq': seq};

  List<Map<String, String>> context() {
    final recent = <Map<String, String>>[];
    var remaining = 2 * _messageLimit;
    for (final message in messages.reversed.take(_pageCount)) {
      final text = message['text'] as String;
      remaining -= utf8.encode(text).length;
      if (remaining < 0) break;
      recent.add({'role': message['role'] as String, 'content': text});
    }
    if (recent.last['role'] == 'assistant') recent.removeLast();
    return recent.reversed.toList();
  }
}
