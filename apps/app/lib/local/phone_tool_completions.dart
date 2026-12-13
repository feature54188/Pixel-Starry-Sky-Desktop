import 'dart:async';
import 'dart:convert';

import 'phone_tool_port.dart';

typedef _Json = Map<String, dynamic>;
typedef _Call = ({String id, String name, String raw, _Json arguments});

const _maxRounds = 4;
const _maxCalls = 8;
const _maxBytes = 64 * 1024;
final _namePattern = RegExp(r'^[a-zA-Z0-9_-]{1,64}$');

Never _invalid() => throw StateError('模型工具响应无效或超出限制');

void _checkSize(String value) {
  if (value.length > _maxBytes || utf8.encode(value).length > _maxBytes) {
    _invalid();
  }
}

Stream<String> phoneToolCompletions({
  required PhoneToolSession tools,
  required List<Map<String, String>> messages,
  required Completer<void> cancelled,
  required Duration timeout,
  required Stream<String> Function(
    List<Map<String, dynamic>> history,
    List<Map<String, dynamic>> definitions,
  )
  complete,
}) async* {
  final elapsed = Stopwatch()..start();
  void checkActive() {
    if (tools.isCancelled ||
        cancelled.isCompleted ||
        elapsed.elapsed >= timeout) {
      _invalid();
    }
  }

  checkActive();
  final encoded = jsonEncode(tools.definitions);
  _checkSize(encoded);
  final definitions = (jsonDecode(encoded) as List).cast<_Json>();
  final catalog = <String, _Json>{};
  if (definitions.isEmpty || definitions.length > 64) _invalid();
  for (final definition in definitions) {
    final function = definition['function'] as _Json;
    final name = function['name'] as String;
    if (definition['type'] != 'function' ||
        !_namePattern.hasMatch(name) ||
        catalog.containsKey(name)) {
      _invalid();
    }
    catalog[name] = function;
  }
  final history = <_Json>[...messages];
  final ids = <String>{};
  final seen = <(String, String)>{};
  for (var round = 0; round <= _maxRounds; round++) {
    checkActive();
    final reply = await _readReply(complete(history, definitions));
    checkActive();
    if (reply.calls.isEmpty) {
      yield reply.text;
      return;
    }
    if (round == _maxRounds || ids.length + reply.calls.length > _maxCalls) {
      _invalid();
    }
    for (final call in reply.calls) {
      final function = catalog[call.name];
      if (function == null ||
          !ids.add(call.id) ||
          !seen.add((call.name, jsonEncode(_canonical(call.arguments, 0))))) {
        _invalid();
      }
      _checkArguments(call.arguments, function['parameters'] as _Json?);
    }
    history.add({
      'role': 'assistant',
      'content': reply.text.isEmpty ? null : reply.text,
      'tool_calls': [
        for (final call in reply.calls)
          {
            'id': call.id,
            'type': 'function',
            'function': {'name': call.name, 'arguments': call.raw},
          },
      ],
    });
    for (final call in reply.calls) {
      checkActive();
      final result = await Future.any<String?>([
        tools.invoke(call.name, call.arguments),
        cancelled.future.then<String?>((_) => null),
      ]);
      if (result == null) return;
      checkActive();
      _checkSize(result);
      history.add({'role': 'tool', 'tool_call_id': call.id, 'content': result});
    }
  }
}

Object? _canonical(Object? value, int depth) {
  if (depth > 32) _invalid();
  if (value is _Json) {
    return {
      for (final key in value.keys.toList()..sort())
        key: _canonical(value[key], depth + 1),
    };
  }
  if (value is List) {
    return [for (final item in value) _canonical(item, depth + 1)];
  }
  if (value is num && !value.isFinite) _invalid();
  return value;
}

void _checkArguments(_Json arguments, _Json? parameters) {
  if (parameters == null) return;
  final properties = parameters['properties'] as _Json? ?? const {};
  for (final key in parameters['required'] as List? ?? const []) {
    if (!arguments.containsKey(key)) _invalid();
  }
  for (final entry in arguments.entries) {
    final schema = properties[entry.key] as _Json?;
    if (schema == null && parameters['additionalProperties'] == false) {
      _invalid();
    }
    final value = entry.value;
    final valid = switch (schema?['type']) {
      'string' => value is String,
      'number' => value is num,
      'integer' => value is int,
      'boolean' => value is bool,
      'object' => value is _Json,
      'array' => value is List,
      _ => true,
    };
    final options = schema?['enum'] as List?;
    if (!valid || (options != null && !options.contains(value))) _invalid();
  }
}

Future<({String text, List<_Call> calls})> _readReply(
  Stream<String> events,
) async {
  final text = StringBuffer();
  final calls = <int, _Fragments>{};
  String? finish;
  var fullMessage = false;
  var delta = false;
  var done = false;
  await for (final event in events) {
    if (event == '[DONE]') {
      done = true;
      break;
    }
    final data = jsonDecode(event) as _Json;
    if (data['error'] != null) _invalid();
    final choices = data['choices'] as List;
    if (choices.isEmpty) continue;
    final choice = choices.single as _Json;
    if (finish != null || fullMessage || (choice['index'] ?? 0) != 0) {
      _invalid();
    }
    finish = choice['finish_reason'] as String?;
    fullMessage = choice['message'] != null;
    if (fullMessage && (delta || choice['delta'] != null)) _invalid();
    delta = !fullMessage;
    final message = (choice['message'] ?? choice['delta']) as _Json?;
    if (message == null && finish == null) _invalid();
    if ((message?['role'] ?? 'assistant') != 'assistant' ||
        message?['function_call'] != null ||
        message?['refusal'] != null) {
      _invalid();
    }
    text.write(message?['content'] as String? ?? '');
    if (text.length > _maxBytes) _invalid();
    final items = message?['tool_calls'] as List? ?? const [];
    if (items.length > _maxCalls) _invalid();
    for (final (position, item) in items.indexed) {
      final fragment = item as _Json;
      final index = fullMessage ? position : fragment['index'] as int;
      if (index < 0 ||
          index >= _maxCalls ||
          (fullMessage && (fragment['index'] ?? index) != index)) {
        _invalid();
      }
      (calls[index] ??= _Fragments()).add(fragment);
    }
  }
  final content = text.toString();
  _checkSize(content);
  if (calls.isEmpty) {
    if (content.isEmpty ||
        !(finish == 'stop' || (finish == null && (fullMessage || done)))) {
      _invalid();
    }
    return (text: content, calls: <_Call>[]);
  }
  if (finish != 'tool_calls') _invalid();
  return (
    text: content,
    calls: [
      for (var index = 0; index < calls.length; index++)
        (calls[index] ?? _invalid()).build(),
    ],
  );
}

final class _Fragments {
  final _id = StringBuffer();
  final _name = StringBuffer();
  final _raw = StringBuffer();
  bool _function = false;

  void add(_Json fragment) {
    if (fragment['type'] != null) {
      if (fragment['type'] != 'function') _invalid();
      _function = true;
    }
    final function = fragment['function'] as _Json?;
    _id.write(fragment['id'] as String? ?? '');
    _name.write(function?['name'] as String? ?? '');
    _raw.write(function?['arguments'] as String? ?? '');
    if (_id.length > 200 || _name.length > 64 || _raw.length > _maxBytes) {
      _invalid();
    }
  }

  _Call build() {
    final id = _id.toString();
    final name = _name.toString();
    final raw = _raw.toString();
    if (!_function ||
        id.isEmpty ||
        RegExp(r'[^\x21-\x7e]').hasMatch(id) ||
        !_namePattern.hasMatch(name)) {
      _invalid();
    }
    _checkSize(raw);
    return (id: id, name: name, raw: raw, arguments: jsonDecode(raw) as _Json);
  }
}
