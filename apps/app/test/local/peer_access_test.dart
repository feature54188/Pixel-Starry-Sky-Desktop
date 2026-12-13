import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pixelsky_app/connection/connections.dart';
import 'package:pixelsky_app/connection/pairing.dart';
import 'package:pixelsky_app/connection/storage.dart';
import 'package:pixelsky_app/local/peer_access.dart';

import '../connection/fake_desktop.dart';

Pairing _pairing(String deviceId, String desktopId) => Pairing(
  deviceId: deviceId,
  desktopId: desktopId,
  desktopName: '电脑',
  origin: 'https://main.example',
  token: 'token',
  desktopKey: 'desktop-key',
  phoneKey: 'phone-key',
  fingerprint: '',
  pairedAt: 0,
  status: PairingStatus.paired,
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('按配对设备独立保存，默认关闭，并发修改后重载不复活撤销的授权', () async {
    FlutterSecureStorage.setMockInitialValues({});
    const storage = FlutterSecureStorage();
    final access = PeerAccess(storage: storage);
    await Future.wait([access.ensureReady(), access.ensureReady()]);
    expect(access.accessFor('first'), 'off');
    await Future.wait([
      access.setAccess('first', 'act'),
      access.setAccess('second', 'view'),
    ]);
    final restored = PeerAccess(storage: storage);
    await restored.ensureReady();
    expect(restored.accessFor('first'), 'act');
    expect(restored.accessFor('second'), 'view');
    await expectLater(restored.setAccess('first', 'all'), throwsArgumentError);
    final revoked = restored.setAccess('first', 'off');
    expect(restored.accessFor('first'), 'off');
    await revoked;
    final latest = PeerAccess(storage: storage);
    await latest.ensureReady();
    expect(latest.accessFor('first'), 'off');
    expect(latest.accessFor('second'), 'view');
  });

  test('损坏的存储和未知权限不授权', () async {
    for (final raw in ['{', '{"first":"admin"}', '{"first":1}']) {
      FlutterSecureStorage.setMockInitialValues({'pixelsky.peerAccess': raw});
      final access = PeerAccess(storage: const FlutterSecureStorage());
      await access.ensureReady();
      expect(access.accessFor('first'), 'off');
    }
  });

  test('忘记、重复配对与重用设备号均清除旧权限，不影响其他电脑', () async {
    final access = PeerAccess();
    final desktop = FakeDesktop(secret: '', online: false);
    final connections = Connections(
      store: MemoryPairingStore(),
      connect: desktop.accept,
      peerAccess: access,
    );
    addTearDown(connections.dispose);
    await connections.load();
    await connections.add(_pairing('first', 'desktop1'));
    await connections.add(_pairing('second', 'desktop2'));
    await access.setAccess('first', 'act');
    await access.setAccess('second', 'view');
    final old = connections.link('first');
    await connections.add(_pairing('first', 'desktop1'));
    expect(connections.link('first'), isNot(same(old)));
    expect(access.accessFor('first'), 'off');
    await access.setAccess('first', 'act');
    await connections.add(_pairing('third', 'desktop1'));
    expect(connections.link('first'), isNull);
    expect(access.accessFor('first'), 'off');
    expect(access.accessFor('third'), 'off');
    expect(access.accessFor('second'), 'view');
    await connections.forget('second');
    expect(access.accessFor('second'), 'off');
  });
}
