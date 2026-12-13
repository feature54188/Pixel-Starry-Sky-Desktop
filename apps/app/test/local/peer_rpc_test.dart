import 'dart:async';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pixelsky_app/connection/desktop_link.dart';
import 'package:pixelsky_app/connection/pairing.dart';
import 'package:pixelsky_app/link/link.dart';
import 'package:pixelsky_app/local/peer_access.dart';
import 'package:pixelsky_app/local/phone_session_ports.dart';

import '../connection/fake_desktop.dart';

class _Host implements PeerSessionSource, PeerPhoneSessions {
  final updates = StreamController<Map<String, dynamic>>.broadcast();
  final actions = <List<String>>[];
  Completer<void>? loading;
  int loads = 0;
  String title = '标题';
  String state = 'idle';
  int updatedAt = 0;
  int created = 0;

  bool configured = false;

  @override
  PeerPhoneSessions get peer => this;

  @override
  Future<String> create() async {
    if (!configured) throw const PhoneModelNotConfigured();
    final sessionId = 'new-${++created}';
    change(sessionId);
    return sessionId;
  }

  @override
  Stream<Map<String, dynamic>> get changes => updates.stream;

  @override
  Future<void> ensureReady() async {
    loads++;
    await loading?.future;
  }

  @override
  List<Map<String, dynamic>> sessions() => [
    {'id': 'chat', 'title': title, 'state': state, 'updatedAt': updatedAt},
    for (var index = 1; index <= created; index++) {'id': 'new-$index'},
  ];

  @override
  Map<String, dynamic> read(String sessionId, {String? before}) {
    if (sessionId != 'chat') throw const LinkException('secret-key');
    return {'session': sessions().single, 'before': before};
  }

  @override
  Future<void> send(
    String sessionId,
    String text,
    String clientMessageId,
  ) async {
    actions.add([sessionId, text, clientMessageId]);
  }

  @override
  Future<void> stop(String sessionId, String turnId) async {
    actions.add([sessionId, turnId]);
  }

  void change(String sessionId) {
    updatedAt++;
    updates.add({'sessionId': sessionId});
  }

  void directory() => updates.add({});
}

class _Desktop extends FakeDesktop {
  _Desktop() : super(secret: newPairingSecret());

  bool supportsPeer = true;
  Completer<void>? helloGate;
  late List helloArgs;
  late RpcCore client;
  late SecureChannel channel;
  final changes = <Object?>[];

  @override
  void fromPhone(FakeSocket socket, Uint8List frame) {
    final decoded = decodeFrame(frame);
    if (decoded.type == FrameType.data) {
      channel.receive(decoded.body);
      return;
    }
    if (decoded.type != FrameType.handshake1) {
      return super.fromPhone(socket, frame);
    }
    final responder = Responder(
      local: key,
      remote: fromBase64Url(known.single),
      prologue: prologue,
    );
    responder.readMessage1(decoded.body);
    final response = responder.writeMessage2();
    socket.deliver(encodeFrame(FrameType.handshake2, response.message));
    client = RpcCore(
      (message) => channel.send(message),
      handler: (method, args) async {
        if (method == 'hello') {
          helloArgs = args;
          await helloGate?.future;
          return {
            'version': linkVersion,
            'access': 'act',
            if (supportsPeer) 'peerSessions': 1,
          };
        }
        if (method == 'engine:sessions') return ['desktop'];
        throw const LinkException('Unknown RPC method');
      },
    );
    client.onEvent = (name, data) {
      expect(name, 'peer:changed');
      changes.add(data);
    };
    channel = SecureChannel(
      response.result,
      output: socket.deliver,
      onMessage: client.receive,
      onError: (error) => fail('$error'),
      codec: deflateRawCodec,
    );
  }
}

class _Harness {
  _Harness(this.async, {PeerAccess? access, String deviceId = 'phone1'})
    : access = access ?? PeerAccess() {
    final phone = generateKeypair();
    desktop.known.add(toBase64Url(phone.publicKey));
    link = DesktopLink(
      Pairing(
        deviceId: deviceId,
        desktopId: 'desktop1',
        desktopName: '电脑',
        desktopKey: toBase64Url(desktop.key.publicKey),
        phoneKey: toBase64Url(phone.privateKey),
        token: 'token',
        origin: 'https://main.example',
        fingerprint: '',
        pairedAt: 0,
        status: PairingStatus.paired,
      ),
      LinkHooks(
        onEvent: (name, data) => fail('unexpected event: $name'),
        onState: (_) {},
        onPairing: (_) {},
      ),
      connect: desktop.accept,
      peerAccess: this.access,
      phoneHost: host,
    );
  }

  final FakeAsync async;
  final desktop = _Desktop();
  final PeerAccess access;
  final host = _Host();
  late final DesktopLink link;

  void start() {
    link.start();
    async.elapse(Duration.zero);
  }

  void grant(String level) {
    unawaited(access.setAccess(link.pairing.deviceId, level));
    async.flushMicrotasks();
  }

  Object? call(String method, [List<Object?> args = const []]) {
    late Object? reply;
    desktop.client
        .call(method, args)
        .then(
          (result) => reply = result,
          onError: (Object error) => reply = error,
        );
    async.flushMicrotasks();
    return reply;
  }
}

void main() {
  test('hello 前拒绝抢先查询，支持反向 RPC 时 ready 后只补发一次刷新', () {
    fakeAsync((async) {
      final harness = _Harness(async);
      final gate = harness.desktop.helloGate = Completer<void>();
      harness.start();
      expect(harness.call('peer:info'), isA<LinkException>());
      expect(harness.desktop.changes, isEmpty);
      gate.complete();
      async.flushMicrotasks();
      expect(harness.link.state, LinkState.ready);
      expect(harness.desktop.changes.single, {});
      expect(harness.call('peer:info'), {'access': 'off'});
      harness.link.wake();
      async.flushMicrotasks();
      expect(harness.desktop.changes, hasLength(1));
      harness.link.stop();
    });
  });

  test('共用手机授权表的两个加密连接，权限与撤销通知互不影响', () {
    fakeAsync((async) {
      final first = _Harness(async)..start();
      final second = _Harness(async, access: first.access, deviceId: 'phone2')
        ..start();
      first.grant('act');
      second.grant('view');
      expect(first.call('peer:info'), {'access': 'act'});
      expect(second.call('peer:info'), {'access': 'view'});
      first.desktop.changes.clear();
      second.desktop.changes.clear();
      first.grant('off');
      expect(first.desktop.changes.single, {'revoked': true});
      expect(second.desktop.changes, isEmpty);
      expect(first.call('peer:list'), isA<LinkException>());
      expect(second.call('peer:list'), second.host.sessions());
      first.link.stop();
      second.link.stop();
    });
  });

  test('加密握手但 hello 未完成或旧版电脑不开放反向 RPC，正向调用保留', () {
    fakeAsync((async) {
      final harness = _Harness(async);
      final desktop = harness.desktop;
      desktop.supportsPeer = false;
      desktop.helloGate = Completer<void>();
      harness.grant('act');
      harness.start();
      expect(harness.link.state, LinkState.handshaking);
      expect(desktop.helloArgs.single, {'batch': true, 'peerSessions': 1});
      expect(harness.call('peer:list'), isA<LinkException>());
      desktop.helloGate!.complete();
      async.flushMicrotasks();
      expect(harness.link.state, LinkState.ready);
      expect(desktop.changes, isEmpty);
      expect(harness.call('peer:info'), isA<LinkException>());
      expect(harness.host.updates.hasListener, isFalse);
      late Object? result;
      harness.link.call('engine:sessions').then((value) => result = value);
      async.flushMicrotasks();
      expect(result, ['desktop']);
      harness.link.stop();
    });
  });

  test('电脑授权手机操作不等于反向授权，view 能分页但不能发送或停止，act 可以', () {
    fakeAsync((async) {
      final harness = _Harness(async)..start();
      final call = harness.call;
      expect(harness.link.hello?.access, 'act');
      expect(harness.desktop.changes.single, {});
      harness.desktop.changes.clear();
      expect(call('peer:info'), {'access': 'off'});
      expect(call('peer:list'), isA<LinkException>());
      expect(call('peer:read', ['chat', null]), isA<LinkException>());
      expect(harness.host.loads, 0);
      harness.host.change('chat');
      unawaited(harness.access.setAccess('desktop1', 'act'));
      async.elapse(const Duration(seconds: 1));
      expect(harness.desktop.changes, isEmpty);
      expect(call('peer:info'), {'access': 'off'});
      harness.grant('view');
      expect(harness.desktop.changes.single, {});
      expect(call('peer:info'), {'access': 'view'});
      expect(call('peer:list'), harness.host.sessions());
      expect(call('peer:read', ['chat', 'older']), {
        'session': harness.host.sessions().single,
        'before': 'older',
      });
      const send = ['chat', '  内容  ', 'message'];
      const stop = ['chat', 'turn'];
      expect(call('peer:send', send), isA<LinkException>());
      expect(call('peer:stop', stop), isA<LinkException>());
      expect(harness.host.actions, isEmpty);
      harness.grant('act');
      expect(call('peer:send', send), isNull);
      expect(call('peer:stop', stop), isNull);
      expect(harness.host.actions, [send, stop]);
      harness.grant('view');
      expect(call('peer:stop', stop), isA<LinkException>());
      harness.link.stop();
    });
  });

  test('新建会话仅允许 act，手机未配置模型时明确拒绝，不允许远程传配置', () {
    fakeAsync((async) {
      final harness = _Harness(async)..start();
      harness.grant('view');
      expect('${harness.call('peer:create')}', 'PEER_FORBIDDEN');
      expect(harness.host.loads, 0);
      harness.grant('act');
      expect('${harness.call('peer:create')}', 'PEER_NOT_CONFIGURED');
      expect(harness.host.loads, 1);
      harness.host.configured = true;
      expect(
        harness.call('peer:create', [
          {'model': 'other'},
        ]),
        isA<LinkException>(),
      );
      expect(harness.host.created, 0);
      harness.desktop.changes.clear();
      expect(harness.call('peer:create'), 'new-1');
      async.elapse(const Duration(seconds: 1));
      expect(harness.desktop.changes.single, {});
      expect(harness.host.created, 1);
      harness.link.stop();
    });
  });

  test('peer:send 按 UTF-8 限制 64 KiB，超限不调用手机主机', () {
    fakeAsync((async) {
      final harness = _Harness(async)..start();
      harness.grant('act');
      final over = harness.call('peer:send', ['chat', '汉' * 21846, 'over']);
      expect('$over', 'PEER_BAD_ARGUMENT');
      expect(harness.host.loads, 0);
      expect(harness.host.actions, isEmpty);
      final exact = ['chat', '${'汉' * 21845}a', 'exact'];
      expect(harness.call('peer:send', exact), isNull);
      expect(harness.host.actions.single, exact);
      harness.link.stop();
    });
  });

  test('只允许约定的方法和参数，不接受伪造 host，主机异常不透传', () {
    fakeAsync((async) {
      final harness = _Harness(async)..start();
      harness.grant('act');
      for (final (method, args) in <(String, List<Object?>)>[
        ('engine:send', ['chat', 'text', 'id']),
        ('peer:info', ['other']),
        (
          'peer:list',
          [
            {'hostId': 'other'},
          ],
        ),
        ('peer:read', ['chat']),
        ('peer:read', ['chat', 123]),
        ('peer:read', ['chat', 'a' * 4097]),
        ('peer:read', ['other', 'chat', null]),
        ('peer:send', ['chat', '   ', 'id']),
        ('peer:send', ['chat', 'a' * 100001, 'id']),
        ('peer:send', ['chat', 'text', null]),
        (
          'peer:send',
          [
            'chat',
            'text',
            'id',
            {'tools': []},
          ],
        ),
        ('peer:send', ['chat', 'text', 'id', 'host']),
        (
          'peer:send',
          [
            'chat',
            'text',
            'id',
            {'origin': 'local'},
          ],
        ),
        ('peer:configure', ['model']),
        ('peer:remove', ['chat']),
        ('peer:tool', ['chat']),
        ('peer:subagent', ['chat']),
        ('peer:stop', ['chat', '']),
        ('peer:stop', ['chat', 'a' * 201]),
        ('peer:unwatch', [null]),
      ]) {
        expect(
          harness.call(method, args),
          isA<LinkException>(),
          reason: method,
        );
      }
      expect(harness.host.loads, 0);
      expect('${harness.call('peer:read', ['missing', null])}', 'PEER_FAILED');
      harness.desktop.client.event('peer:changed', {'hostId': 'other'});
      async.flushMicrotasks();
      expect(harness.host.actions, isEmpty);
      harness.link.stop();
    });
  });

  test('尾页才关注，变化合并限频，取消关注与关闭授权会丢弃待发变化', () {
    fakeAsync((async) {
      final harness = _Harness(async)..start();
      final events = harness.desktop.changes;
      final host = harness.host;
      harness.grant('view');
      events.clear();
      harness.call('peer:read', ['chat', 'older']);
      host.change('chat');
      async.elapse(const Duration(seconds: 1));
      expect(events, isEmpty);
      host.title = '新标题';
      host.directory();
      async.elapse(const Duration(seconds: 1));
      expect(events.single, {});
      events.clear();
      harness.call('peer:read', ['chat', null]);
      for (var index = 0; index < 100; index++) {
        host.change('chat');
      }
      async.elapse(const Duration(milliseconds: 100));
      expect(events, isEmpty);
      async.elapse(const Duration(seconds: 1));
      expect(events.single, {'sessionId': 'chat'});
      events.clear();
      host.state = 'running';
      host.change('chat');
      async.elapse(const Duration(seconds: 1));
      expect(events.single, {});
      events.clear();
      host.change('chat');
      expect(harness.call('peer:unwatch', ['chat']), isNull);
      async.elapse(const Duration(seconds: 1));
      expect(events, isEmpty);
      harness.call('peer:read', ['chat', null]);
      host.change('chat');
      host.directory();
      harness.grant('off');
      expect(events.single, {'revoked': true});
      expect(host.updates.hasListener, isFalse);
      host.change('chat');
      async.elapse(const Duration(seconds: 1));
      expect(events, hasLength(1));
      harness.grant('view');
      events.clear();
      host.change('chat');
      async.elapse(const Duration(seconds: 1));
      expect(events.single, {});
      harness.link.stop();
    });
  });

  test('等待主机时撤销再授予，旧请求仍然失效', () {
    fakeAsync((async) {
      final harness = _Harness(async)..start();
      harness.grant('act');
      final gate = harness.host.loading = Completer<void>();
      Object? error;
      harness.desktop.client
          .call('peer:send', ['chat', 'message', 'id'])
          .catchError((Object failure) => error = failure);
      async.flushMicrotasks();
      expect(harness.host.loads, 1);
      harness.grant('off');
      harness.grant('act');
      gate.complete();
      async.flushMicrotasks();
      expect(error, isA<LinkException>());
      expect(harness.host.actions, isEmpty);
      harness.link.stop();
    });
  });

  test('断线释放监听、作废旧请求，重连保留权限但不继承订阅，4001 清除授权', () {
    fakeAsync((async) {
      final harness = _Harness(async)..start();
      final desktop = harness.desktop;
      harness.grant('act');
      harness.call('peer:read', ['chat', null]);
      final gate = harness.host.loading = Completer<void>();
      desktop.client.call('peer:stop', ['chat', 'turn']).ignore();
      async.flushMicrotasks();
      desktop.goOffline();
      async.flushMicrotasks();
      expect(harness.link.state, LinkState.desktopOffline);
      expect(harness.host.updates.hasListener, isFalse);
      desktop.goOnline();
      async.flushMicrotasks();
      gate.complete();
      async.flushMicrotasks();
      expect(harness.host.actions, isEmpty);
      expect(harness.call('peer:info'), {'access': 'act'});
      desktop.changes.clear();
      harness.host.change('chat');
      async.elapse(const Duration(seconds: 1));
      expect(desktop.changes.single, {});
      desktop.socket!.drop(closeUnauthorized);
      async.flushMicrotasks();
      expect(harness.host.updates.hasListener, isFalse);
      expect(harness.access.accessFor('phone1'), 'off');
      expect(harness.link.state, LinkState.removed);
    });
  });
}
