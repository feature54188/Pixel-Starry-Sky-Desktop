import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'phone_session_ports.dart';
import 'phone_tool_completions.dart';

export 'phone_model_url.dart';

PhoneInference localChatInference(HttpClient Function() clientFactory) {
  return (request) {
    final client = clientFactory();
    final tools = request.origin == PhoneTurnOrigin.local
        ? request.tools
        : null;
    final cancelled = Completer<void>();
    final text = tools == null
        ? localChatCompletions(
            client: client,
            timeout: request.timeout,
            baseUrl: request.baseUrl,
            model: request.model,
            apiKey: request.apiKey,
            messages: request.messages,
          )
        : phoneToolCompletions(
            tools: tools,
            messages: request.messages,
            cancelled: cancelled,
            timeout: request.timeout,
            complete: (history, definitions) => _chatEvents(
              client: client,
              timeout: request.timeout,
              baseUrl: request.baseUrl,
              model: request.model,
              apiKey: request.apiKey,
              messages: history,
              definitions: definitions,
              cancelled: cancelled,
              tools: tools,
            ),
          );
    return (
      text: text,
      close: () {
        if (cancelled.isCompleted) return;
        cancelled.complete();
        client.close(force: true);
      },
    );
  };
}

Stream<String> _chatEvents({
  required HttpClient client,
  required Duration timeout,
  required String baseUrl,
  required String model,
  required String apiKey,
  required List<Map<String, dynamic>> messages,
  List<Map<String, dynamic>>? definitions,
  Completer<void>? cancelled,
  PhoneToolSession? tools,
}) async* {
  bool stopped() =>
      cancelled?.isCompleted == true || tools?.isCancelled == true;
  if (stopped()) return;
  final endpoint = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : '$baseUrl/chat/completions';
  client.connectionTimeout = timeout;
  final request = await client.postUrl(Uri.parse(endpoint)).timeout(timeout);
  if (stopped()) return;
  request.followRedirects = false;
  request.headers.contentType = ContentType.json;
  request.headers.set(
    HttpHeaders.acceptHeader,
    'text/event-stream, application/json',
  );
  if (apiKey.isNotEmpty) {
    request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $apiKey');
  }
  request.add(
    utf8.encode(
      jsonEncode({
        'model': model,
        'messages': messages,
        'stream': true,
        'tools': ?definitions,
      }),
    ),
  );
  final response = await request.close().timeout(timeout);
  if (stopped()) return;
  if (response.statusCode != HttpStatus.ok) {
    throw StateError('模型服务请求失败（HTTP ${response.statusCode}）');
  }

  var bodyBytes = 0;
  final lines = response
      .map<List<int>>((bytes) {
        bodyBytes += bytes.length;
        if (bodyBytes > 8 * 1024 * 1024) throw StateError('模型响应过大');
        return bytes;
      })
      .transform(utf8.decoder)
      .transform(const LineSplitter());
  yield* _events(lines, cancelled);
}

Stream<String> localChatCompletions({
  required HttpClient client,
  required Duration timeout,
  required String baseUrl,
  required String model,
  required String apiKey,
  required List<Map<String, String>> messages,
}) async* {
  final events = _chatEvents(
    client: client,
    timeout: timeout,
    baseUrl: baseUrl,
    model: model,
    apiKey: apiKey,
    messages: messages,
  );
  var receivedText = false;
  await for (final event in events) {
    if (event == '[DONE]') {
      if (receivedText) return;
      throw StateError('模型未返回文本');
    }
    final data = jsonDecode(event) as Map<String, dynamic>;
    if (data['error'] != null) throw StateError('模型服务返回错误');
    final choices = data['choices'] as List;
    if (choices.isEmpty) continue;
    final choice = choices.first as Map;
    final message = choice['message'] ?? choice['delta'];
    final text = message?['content'] as String?;
    if (text != null && text.isNotEmpty) {
      receivedText = true;
      yield text;
    }
    if (choice['message'] != null || choice['finish_reason'] != null) {
      if (receivedText) return;
      throw StateError('模型未返回文本');
    }
  }
  throw StateError('模型输出意外中断');
}

Stream<String> _events(
  Stream<String> lines,
  Completer<void>? cancelled,
) async* {
  final buffer = StringBuffer();
  var plainJson = false;
  final input = StreamIterator(lines);
  cancelled?.future.whenComplete(input.cancel).ignore();
  try {
    while (await input.moveNext()) {
      final line = input.current;
      if (buffer.isEmpty && line.trimLeft().startsWith('{')) plainJson = true;
      if (plainJson) {
        buffer.writeln(line);
      } else if (line.startsWith('data:')) {
        buffer.writeln(line.substring(5).trimLeft());
      } else if (line.isEmpty && buffer.isNotEmpty) {
        yield buffer.toString().trim();
        buffer.clear();
      }
    }
    if (cancelled?.isCompleted == true) return;
    if (buffer.isNotEmpty) {
      if (!plainJson && cancelled != null) throw StateError('模型输出意外中断');
      yield buffer.toString().trim();
    }
  } finally {
    await input.cancel();
  }
}
