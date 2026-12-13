abstract interface class PhoneToolSession {
  List<Map<String, dynamic>> get definitions;
  Future<void> get cancelled;
  bool get isCancelled;
  Future<String> invoke(String name, Map<String, dynamic> arguments);
  void cancel();
}
