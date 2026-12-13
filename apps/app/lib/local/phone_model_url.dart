import 'dart:io' show InternetAddress;

String localModelBaseUrl(String input) {
  final value = input.trim();
  if (value.length > 2048 || RegExp(r'[\s\\\x00-\x1f\x7f]').hasMatch(value)) {
    throw ArgumentError('模型地址格式无效');
  }
  final Uri uri;
  try {
    uri = Uri.parse(value);
    if (uri.port < 1 || uri.port > 65535) throw ArgumentError('模型端口无效');
  } on FormatException {
    throw ArgumentError('模型地址格式无效');
  }
  if (uri.host.isEmpty ||
      uri.userInfo.isNotEmpty ||
      uri.hasQuery ||
      uri.hasFragment) {
    throw ArgumentError('模型地址无效，请勿包含凭据、查询参数或片段');
  }
  if (uri.scheme != 'https') {
    final loopback =
        uri.host == 'localhost' ||
        InternetAddress.tryParse(uri.host)?.isLoopback == true;
    if (uri.scheme != 'http' || !loopback) {
      throw ArgumentError('模型地址必须使用 HTTPS，只有回环地址允许 HTTP');
    }
  }
  return uri.toString().replaceFirst(RegExp(r'/+$'), '');
}
