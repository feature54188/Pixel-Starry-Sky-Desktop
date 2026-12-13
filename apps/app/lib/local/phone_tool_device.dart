part of 'local_phone_tools.dart';

const _targets = {
  'wifi': ' Wi-Fi 设置',
  'bluetooth': '蓝牙设置',
  'app_settings': '本应用设置',
  'termux': ' Termux',
};

final class _PhoneToolDevice {
  const _PhoneToolDevice(this.android);

  static const _channel = MethodChannel('pixelsky/phone_tools');
  final bool android;

  String get statusDetail =>
      android ? '将系统平台、电量和充电状态发送给本轮模型。' : '将系统平台发送给本轮模型。';

  Future<_Json> status() async {
    if (!android) return {'platform': Platform.operatingSystem};
    final state = await _channel.invokeMapMethod<String, dynamic>('status');
    final percent = state?['batteryPercent'];
    final charging = state?['charging'];
    final result = {
      if (percent is int && percent >= 0 && percent <= 100)
        'batteryPercent': percent,
      if (charging is bool) 'charging': charging,
    };
    if (result.isEmpty) throw const _ToolError('unavailable');
    return {'platform': 'android', ...result};
  }

  Future<_Json> open(String target) async {
    if (!android || !_targets.containsKey(target)) {
      throw const _ToolError('unavailable');
    }
    final opened = await _channel.invokeMethod<bool>('open', {
      'target': target,
    });
    if (opened != true) throw const _ToolError('unavailable');
    return {'opened': true};
  }

  Future<Directory> workspace() async {
    String? parent;
    if (android) {
      parent = await const MethodChannel('pixelsky/update')
          .invokeMethod<String>('filesDir');
    } else if (Platform.isIOS) {
      final home = Platform.environment['HOME'];
      if (home != null && home.isNotEmpty) {
        parent = '$home/Library/Application Support';
      }
    }
    if (parent == null || parent.isEmpty || !Directory(parent).isAbsolute) {
      throw const _ToolError('unavailable');
    }
    return Directory('$parent/phone-workspace-v1');
  }
}
