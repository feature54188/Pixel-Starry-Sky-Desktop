import 'phone_tool_port.dart';

export 'phone_tool_port.dart';

abstract interface class PhoneSessionStorage {
  Future<String?> readConfig();
  Future<void> writeConfig(String value);
  Stream<Map<String, dynamic>> load();
  Future<void> save(String id, Map<String, dynamic> data);
  Future<void> remove(String id);
}

enum PhoneTurnOrigin { local, peer }

final class PhoneInferenceRequest {
  const PhoneInferenceRequest({
    required this.origin,
    required this.baseUrl,
    required this.model,
    required this.apiKey,
    required this.messages,
    required this.timeout,
    this.tools,
  });

  final PhoneTurnOrigin origin;
  final String baseUrl;
  final String model;
  final String apiKey;
  final List<Map<String, String>> messages;
  final Duration timeout;
  final PhoneToolSession? tools;
}

typedef PhoneGeneration = ({Stream<String> text, void Function() close});
typedef PhoneInference = PhoneGeneration Function(
  PhoneInferenceRequest request,
);

abstract interface class PhoneModelSettings {
  String get baseUrl;
  String get model;
  bool get configured;
  Future<void> configure({
    required String baseUrl,
    required String model,
    String? apiKey,
  });
}

abstract interface class PhoneSessions {
  Future<void> ensureReady();
  List<Map<String, dynamic>> sessions();
  Map<String, dynamic> read(String sessionId, {String? before});
  Future<void> stop(String sessionId, String turnId);
  Stream<Map<String, dynamic>> get changes;
}

abstract interface class LocalPhoneSessions implements PhoneSessions {
  bool get configured;
  String get model;
  Future<String> create({String? title});
  Future<void> remove(String sessionId);
  Future<void> send(
    String sessionId,
    String text,
    String clientMessageId, {
    PhoneToolSession? tools,
  });
}

abstract interface class PeerPhoneSessions implements PhoneSessions {
  Future<String> create();
  Future<void> send(String sessionId, String text, String clientMessageId);
}

abstract interface class PeerSessionSource {
  PeerPhoneSessions get peer;
}

final class PhoneModelNotConfigured implements Exception {
  const PhoneModelNotConfigured();
}
