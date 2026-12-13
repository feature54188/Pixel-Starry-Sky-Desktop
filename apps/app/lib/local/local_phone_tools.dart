import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import 'phone_tool_port.dart';

part 'phone_tool_device.dart';
part 'phone_workspace.dart';

typedef _Json = Map<String, dynamic>;

final class PhoneToolRequest {
  const PhoneToolRequest({
    required this.title,
    required this.detail,
    required this.cancelled,
    this.content,
  });

  final String title;
  final String detail;
  final String? content;
  final Future<void> cancelled;
}

final class _ToolError implements Exception {
  const _ToolError(this.code);
  final String code;
}

String _failure(String code) => jsonEncode({'ok': false, 'error': code});

_Json _definition(
  String name,
  String description, [
  _Json properties = const {},
  List<String> required = const [],
]) => {
  'type': 'function',
  'function': {
    'name': name,
    'description': description,
    'parameters': {
      'type': 'object',
      'properties': properties,
      'required': required,
      'additionalProperties': false,
    },
  },
};

final class LocalPhoneTools
    with WidgetsBindingObserver
    implements PhoneToolSession {
  LocalPhoneTools({
    required this._confirm,
    this._directory,
    bool? isAndroid,
    this._timeout = const Duration(seconds: 60),
  }) : _device = _PhoneToolDevice(isAndroid ?? Platform.isAndroid) {
    final binding = WidgetsBinding.instance;
    binding.addObserver(this);
    if (binding.lifecycleState != AppLifecycleState.resumed) cancel();
  }

  static const _name = {
    'type': 'string',
    'description': '单个文件名，主名 1–60 个英文字母、数字、汉字、下划线或短横线，以字母、汉字或数字开头，扩展名 txt/md/json/csv/log。',
  };
  static final _writing = <String>{};
  final Future<bool> Function(PhoneToolRequest request) _confirm;
  final Directory? _directory;
  final _PhoneToolDevice _device;
  final Duration _timeout;
  final _cancelled = Completer<void>();
  final _elapsed = Stopwatch();
  String? _closed;

  @override
  Future<void> get cancelled => _cancelled.future;

  @override
  bool get isCancelled => _closed != null;

  @override
  List<Map<String, dynamic>> get definitions => [
    _definition('phone_status', '经本机确认获取基本系统状态，不含设备标识。'),
    _definition('phone_list_files', '经本机确认列出应用专用文本工作区的文件名和字节数。'),
    _definition(
      'phone_read_file',
      '经本机确认读取工作区的 UTF-8 文本。',
      const {'name': _name},
      const ['name'],
    ),
    _definition(
      'phone_write_file',
      '经本机确认写入完整文本，工作区最多 $_maxFiles 个文件。',
      const {
        'name': _name,
        'content': {
          'type': 'string',
          'description': '完整 UTF-8 文本，最多 $_maxBytes 字节。',
        },
        'overwrite': {
          'type': 'boolean',
          'description': '默认只新建；true 只覆盖已存在的文本文件。',
        },
      },
      const ['name', 'content'],
    ),
    if (_device.android)
      _definition(
        'phone_open',
        '经本机确认打开固定设置页或交互式 Termux，不执行命令。',
        {
          'target': {'type': 'string', 'enum': _targets.keys.toList()},
        },
        const ['target'],
      ),
  ];

  @override
  void cancel() => _stop('cancelled');

  void _stop(String reason) {
    if (_closed != null) return;
    _closed = reason;
    WidgetsBinding.instance.removeObserver(this);
    _cancelled.complete();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) cancel();
  }

  void _checkActive() {
    if (_elapsed.elapsed >= _timeout) _stop('timeout');
    if (WidgetsBinding.instance.lifecycleState != AppLifecycleState.resumed) {
      cancel();
    }
    if (_closed != null) throw _ToolError(_closed!);
  }

  Future<String> _authorize(
    String title,
    String detail,
    Future<_Json> Function() execute, {
    String? content,
    String? writeName,
  }) async {
    final reservation = writeName?.toLowerCase();
    if (reservation != null && !_writing.add(reservation)) {
      return _failure('busy');
    }
    _elapsed
      ..reset()
      ..start();
    final timer = Timer(_timeout, () => _stop('timeout'));
    try {
      _checkActive();
      final request = PhoneToolRequest(
        title: title,
        detail: detail,
        content: content,
        cancelled: cancelled,
      );
      final allowed = await Future.any([
        _confirm(request),
        cancelled.then((_) => false),
      ]);
      _checkActive();
      if (!allowed) return _failure('denied');
      final result = await Future.any<_Json>([
        execute(),
        cancelled.then((_) => throw _ToolError(_closed!)),
      ]);
      _checkActive();
      return jsonEncode({'ok': true, ...result});
    } on _ToolError catch (error) {
      return _failure(_closed ?? error.code);
    } on MissingPluginException {
      return _failure(_closed ?? 'unavailable');
    } catch (_) {
      return _failure(_closed ?? 'failed');
    } finally {
      timer.cancel();
      _elapsed.stop();
      if (reservation != null) _writing.remove(reservation);
    }
  }

  Future<_Json> _workspace(_Json Function(_PhoneWorkspace) run) async {
    final directory = _directory ?? await _device.workspace();
    _checkActive();
    return run(_PhoneWorkspace(directory, _checkActive));
  }

  @override
  Future<String> invoke(String name, Map<String, dynamic> arguments) async {
    if (_closed != null) return _failure(_closed!);
    if (_elapsed.isRunning) return _failure('busy');
    final file = arguments['name'];
    final target = arguments['target'];
    switch (name) {
      case 'phone_status' when arguments.isEmpty:
        return _authorize('查看手机状态', _device.statusDetail, _device.status);
      case 'phone_list_files' when arguments.isEmpty:
        return _authorize(
          '列出工作区文件',
          '将应用专用工作区的文件名和字节数发送给本轮模型。',
          () => _workspace((workspace) => workspace.list()),
        );
      case 'phone_read_file'
          when arguments.length == 1 && file is String && _validName(file):
        return _authorize(
          '读取文本文件',
          '将应用专用工作区中「$file」的完整正文发送给本轮模型。',
          () => _workspace((workspace) => workspace.read(file)),
        );
      case 'phone_write_file' when file is String && _validName(file):
        final content = arguments['content'];
        final overwrite = arguments.containsKey('overwrite')
            ? arguments['overwrite']
            : false;
        if (content is! String ||
            overwrite is! bool ||
            arguments.keys.any(
              (key) => !const {'name', 'content', 'overwrite'}.contains(key),
            )) {
          return _failure('invalid_arguments');
        }
        if (content.length > _maxBytes) return _failure('too_large');
        final bytes = utf8.encode(content);
        if (bytes.length > _maxBytes) return _failure('too_large');
        if (!_validText(content) || utf8.decode(bytes) != content) {
          return _failure('invalid_text');
        }
        return _authorize(
          overwrite ? '覆盖文本文件' : '新建文本文件',
          '应用专用工作区「$file」，${bytes.length} 字节。'
          '${overwrite ? '将完整替换已有正文，不能撤销。' : '仅新建，不覆盖已有文件。'}将写入结果发送给本轮模型。',
          () => _workspace(
            (workspace) => workspace.write(file, bytes, overwrite),
          ),
          content: content,
          writeName: file,
        );
      case 'phone_open' when !_device.android:
        return _failure('unavailable');
      case 'phone_open'
          when arguments.length == 1 &&
              target is String &&
              _targets.containsKey(target):
        return _authorize(
          '打开${_targets[target]}',
          target == 'termux'
              ? '仅打开交互式 Termux，由你手动操作，不执行命令。'
              : '仅打开系统设置页面，不更改设置。',
          () => _device.open(target),
        );
      default:
        return _failure('invalid_arguments');
    }
  }
}
