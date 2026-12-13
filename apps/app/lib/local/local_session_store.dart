import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'phone_session_ports.dart';

class LocalSessionStore implements PhoneSessionStorage {
  LocalSessionStore({this._directory, FlutterSecureStorage? secureStorage})
    : _secure =
          secureStorage ??
          const FlutterSecureStorage(
            iOptions: IOSOptions(
              accessibility: KeychainAccessibility.first_unlock_this_device,
              synchronizable: false,
            ),
          );

  static const _configKey = 'pixelsky.phone.model.v1';
  final FlutterSecureStorage _secure;
  Directory? _directory;

  @override
  Future<String?> readConfig() => _secure.read(key: _configKey);

  @override
  Future<void> writeConfig(String value) =>
      _secure.write(key: _configKey, value: value);

  Future<Directory> _root() async {
    if (_directory == null) {
      String? parent;
      if (Platform.isAndroid) {
        parent = await const MethodChannel('pixelsky/update')
            .invokeMethod<String>('filesDir');
      } else if (Platform.isIOS) {
        final home = Platform.environment['HOME'];
        if (home != null && home.isNotEmpty) {
          parent = '$home/Library/Application Support';
        }
      }
      if (parent == null || parent.isEmpty) {
        throw StateError('无法打开手机会话目录');
      }
      _directory = Directory('$parent/phone-sessions-v1');
    }
    return _directory!;
  }

  @override
  Stream<Map<String, dynamic>> load() async* {
    final root = await _root();
    await root.create(recursive: true);
    await for (final file in root.list(followLinks: false)) {
      if (file is! File || !file.path.endsWith('.json')) continue;
      final data =
          jsonDecode(await file.readAsString()) as Map<String, dynamic>;
      final info = data['session'] as Map<String, dynamic>;
      if (file.path != '${root.path}/${info['id']}.json') {
        throw StateError('手机会话文件与编号不符');
      }
      final draft = File('${file.path}.draft');
      if (info['state'] == 'running' && await draft.exists()) {
        final partial =
            jsonDecode(await draft.readAsString()) as Map<String, dynamic>;
        if (partial['turnId'] == info['turnId']) {
          data['seq'] = partial['seq'];
          info['updatedAt'] = partial['updatedAt'];
          (data['messages'] as List).add(partial['message']);
        }
      }
      yield data;
    }
  }

  @override
  Future<void> save(String id, Map<String, dynamic> data) async {
    final root = await _root();
    final path = '${root.path}/$id.json';
    final info = data['session'] as Map<String, dynamic>;
    final messages = data['messages'] as List;
    if (info['state'] == 'running' && messages.last['role'] == 'assistant') {
      await _replace('$path.draft', {
        'turnId': info['turnId'],
        'seq': data['seq'],
        'updatedAt': info['updatedAt'],
        'message': messages.last,
      });
      return;
    }
    await _replace(path, data);
    if (info['state'] != 'running') {
      final draft = File('$path.draft');
      try {
        if (await draft.exists()) await draft.delete();
      } on FileSystemException {
        return;
      }
    }
  }

  Future<void> _replace(String path, Map<String, dynamic> data) async {
    final pending = File('$path.tmp');
    await pending.writeAsString(jsonEncode(data), flush: true);
    await pending.rename(path);
  }

  @override
  Future<void> remove(String id) async {
    final root = await _root();
    final path = '${root.path}/$id.json';
    for (final suffix in ['.tmp', '.draft.tmp', '.draft']) {
      final pending = File('$path$suffix');
      if (await pending.exists()) await pending.delete();
    }
    await File(path).delete();
  }
}
