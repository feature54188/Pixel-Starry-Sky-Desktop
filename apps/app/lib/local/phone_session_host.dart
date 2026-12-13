import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';

import 'local_chat_completions.dart';
import 'local_session_store.dart';
import 'phone_session_runtime.dart';

export 'phone_session_ports.dart' show LocalPhoneSessions, PhoneModelSettings;
export 'phone_tool_port.dart';

abstract interface class PhoneSessionUi
    implements Listenable, LocalPhoneSessions, PhoneModelSettings {}

class PhoneSessionHost extends ChangeNotifier
    implements PhoneSessionUi, PeerSessionSource {
  PhoneSessionHost({
    PhoneSessionStorage? storage,
    HttpClient Function()? clientFactory,
    Duration timeout = const Duration(seconds: 90),
  }) : this.fromRuntime(
         PhoneSessionRuntime(
           storage: storage ?? LocalSessionStore(),
           inference: localChatInference(clientFactory ?? HttpClient.new),
           timeout: timeout,
         ),
       );

  PhoneSessionHost.fromRuntime(this._runtime) {
    _notifications = _runtime.events.listen((_) => notifyListeners());
  }

  static final PhoneSessionHost instance = PhoneSessionHost();

  final PhoneSessionRuntime _runtime;
  late final StreamSubscription<String?> _notifications;

  @override
  PeerPhoneSessions get peer => _runtime.peer;

  @override
  bool get configured => _runtime.configured;
  @override
  String get baseUrl => _runtime.baseUrl;
  @override
  String get model => _runtime.model;
  @override
  Stream<Map<String, dynamic>> get changes => _runtime.changes;

  @override
  Future<void> ensureReady() => _runtime.ensureReady();

  @override
  Future<void> configure({
    required String baseUrl,
    required String model,
    String? apiKey,
  }) => _runtime.configure(baseUrl: baseUrl, model: model, apiKey: apiKey);

  @override
  Future<String> create({String? title}) => _runtime.create(title: title);

  @override
  Future<void> remove(String sessionId) => _runtime.remove(sessionId);

  @override
  List<Map<String, dynamic>> sessions() => _runtime.sessions();

  @override
  Map<String, dynamic> read(String sessionId, {String? before}) =>
      _runtime.read(sessionId, before: before);

  @override
  Future<void> send(
    String sessionId,
    String text,
    String clientMessageId, {
    PhoneToolSession? tools,
  }) => _runtime.send(sessionId, text, clientMessageId, tools: tools);

  @override
  Future<void> stop(String sessionId, String turnId) =>
      _runtime.stop(sessionId, turnId);

  @override
  void dispose() {
    unawaited(_notifications.cancel());
    _runtime.dispose();
    super.dispose();
  }
}
