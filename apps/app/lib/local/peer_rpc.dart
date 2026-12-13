import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../link/link.dart';
import 'peer_access.dart';
import 'phone_session_host.dart' show PhoneSessionHost;
import 'phone_session_ports.dart';

typedef _Directory = Map<String, (Object?, Object?, Object?, Object?)>;

const _messageLimit = 64 * 1024;

class PeerRpc {
  PeerRpc({
    required this._deviceId,
    required this._access,
    required this._rpc,
    PeerSessionSource? host,
  }) : _sessions = (host ?? PhoneSessionHost.instance).peer,
       _level = _access.accessFor(_deviceId) {
    _access.addListener(_accessChanged);
    if (_level != 'off') _listen();
    unawaited(_access.ensureReady());
  }

  final String _deviceId;
  final PeerAccess _access;
  final RpcCore _rpc;
  final PeerPhoneSessions _sessions;
  String _level;
  int _generation = 0;
  bool _closed = false;
  StreamSubscription<Map<String, dynamic>>? _changes;
  final _watching = <String>{};
  final _dirty = <String>{};
  _Directory? _directory;
  Timer? _timer;

  void _accessChanged() {
    final next = _access.accessFor(_deviceId);
    if (_closed || next == _level) return;
    _level = next;
    _generation++;
    if (next == 'off') {
      _detach();
      _rpc.event('peer:changed', {'revoked': true});
    } else {
      _listen();
      _rpc.event('peer:changed', {});
    }
  }

  void _listen() {
    if (_changes != null) return;
    _changes = _sessions.changes.listen((event) {
      final sessionId = event['sessionId'];
      if (sessionId is String && _watching.contains(sessionId)) {
        _dirty.add(sessionId);
      }
      _schedule();
    });
  }

  _Directory _summary(List<Map<String, dynamic>> rows) => {
    for (final row in rows)
      row['id'] as String: (
        row['title'],
        row['model'],
        row['state'],
        row['turnId'],
      ),
  };

  List<Map<String, dynamic>> _list() {
    final rows = _sessions.sessions();
    _directory = _summary(rows);
    return rows;
  }

  void _schedule() {
    _timer ??= Timer(const Duration(milliseconds: 200), () {
      _timer = null;
      if (_closed || _level == 'off') return;
      final next = _summary(_sessions.sessions());
      if (!mapEquals(_directory, next)) {
        _directory = next;
        _watching.retainWhere(next.containsKey);
        _dirty.clear();
        _rpc.event('peer:changed', {});
        return;
      }
      for (final sessionId in _dirty) {
        _rpc.event('peer:changed', {'sessionId': sessionId});
      }
      _dirty.clear();
    });
  }

  void _detach() {
    if (_changes != null) {
      unawaited(_changes?.cancel());
      _changes = null;
    }
    _timer?.cancel();
    _timer = null;
    _directory = null;
    _watching.clear();
    _dirty.clear();
  }

  void close() {
    if (_closed) return;
    _closed = true;
    _access.removeListener(_accessChanged);
    _detach();
  }

  static bool _id(String value, [int limit = 200]) =>
      value.length <= limit &&
      value.trim().isNotEmpty &&
      !value.contains(RegExp(r'[\x00-\x1f\x7f]'));

  Future<Object?> handle(String method, List args) async {
    if (_closed) throw const LinkException('PEER_OFFLINE');
    if (method == 'peer:info' && args.isEmpty) {
      await _access.ensureReady();
      if (_closed) throw const LinkException('PEER_OFFLINE');
      return {'access': _level};
    }
    const operations = {'peer:create', 'peer:send', 'peer:stop'};
    if (_level == 'off' || (_level != 'act' && operations.contains(method))) {
      throw const LinkException('PEER_FORBIDDEN');
    }
    final FutureOr<Object?> Function() action;
    switch ((method, args)) {
      case ('peer:list', []):
        action = _list;
      case ('peer:create', []):
        action = () => _sessions.create();
      case ('peer:read', [String sessionId, String? before])
          when _id(sessionId) && (before == null || _id(before, 4096)):
        action = () {
          final page = _sessions.read(sessionId, before: before);
          if (before == null) _watching.add(sessionId);
          return page;
        };
      case ('peer:unwatch', [String sessionId]) when _id(sessionId):
        action = () {
          _watching.remove(sessionId);
          _dirty.remove(sessionId);
          return null;
        };
      case ('peer:send', [String sessionId, String text, String messageId])
          when _id(sessionId) &&
              text.length <= _messageLimit &&
              text.trim().isNotEmpty &&
              utf8.encode(text).length <= _messageLimit &&
              _id(messageId):
        action = () async {
          await _sessions.send(sessionId, text, messageId);
          return null;
        };
      case ('peer:stop', [String sessionId, String turnId])
          when _id(sessionId) && _id(turnId):
        action = () async {
          await _sessions.stop(sessionId, turnId);
          return null;
        };
      default:
        throw const LinkException('PEER_BAD_ARGUMENT');
    }
    final generation = _generation;
    try {
      await _sessions.ensureReady();
    } catch (_) {
      throw const LinkException('PEER_FAILED');
    }
    if (_closed || generation != _generation) {
      throw const LinkException('PEER_FORBIDDEN');
    }
    final Object? result;
    try {
      if (_directory == null && method == 'peer:read') _list();
      result = await action();
    } on PhoneModelNotConfigured {
      throw const LinkException('PEER_NOT_CONFIGURED');
    } catch (_) {
      throw const LinkException('PEER_FAILED');
    }
    if (_closed || generation != _generation) {
      throw const LinkException('PEER_FORBIDDEN');
    }
    return result;
  }
}
