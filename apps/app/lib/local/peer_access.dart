import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../demo/demo.dart' show demoEnabled;

class PeerAccess extends ChangeNotifier {
  PeerAccess({this._storage});

  static final PeerAccess instance = PeerAccess(
    storage: demoEnabled
        ? null
        : const FlutterSecureStorage(
            iOptions: IOSOptions(
              accessibility: KeychainAccessibility.first_unlock_this_device,
              synchronizable: false,
            ),
          ),
  );

  static const _key = 'pixelsky.peerAccess';
  final FlutterSecureStorage? _storage;
  final _grants = <String, String>{};
  Future<void>? _loading;
  Future<void> _saving = Future.value();
  bool _loaded = false;

  Future<void> ensureReady() => _loading ??= _load();

  Future<void> _load() async {
    try {
      final raw = await _storage?.read(key: _key);
      final saved = raw == null ? null : jsonDecode(raw);
      if (saved is Map<String, dynamic>) {
        for (final entry in saved.entries) {
          final value = entry.value;
          if (entry.key.isNotEmpty && (value == 'view' || value == 'act')) {
            _grants[entry.key] = value as String;
          }
        }
      }
    } catch (_) {
      _grants.clear();
    }
    _loaded = true;
    if (_grants.isNotEmpty) notifyListeners();
  }

  String accessFor(String deviceId) => _grants[deviceId] ?? 'off';

  Future<void> setAccess(String deviceId, String access) async {
    if (deviceId.isEmpty || !const {'off', 'view', 'act'}.contains(access)) {
      throw ArgumentError('Invalid peer access');
    }
    if (!_loaded) await ensureReady();
    if (accessFor(deviceId) == access) return _saving;
    if (access == 'off') {
      _grants.remove(deviceId);
    } else {
      _grants[deviceId] = access;
    }
    final storage = _storage;
    if (storage == null) {
      notifyListeners();
      return;
    }
    final saving = _saving.then((_) async {
      try {
        await storage.write(key: _key, value: jsonEncode(_grants));
      } catch (_) {
        if (access != 'off' && accessFor(deviceId) == access) {
          _grants.remove(deviceId);
          notifyListeners();
        }
        throw StateError('PEER_ACCESS_SAVE_FAILED');
      }
    });
    _saving = saving.catchError((Object _) {});
    notifyListeners();
    return saving;
  }
}
