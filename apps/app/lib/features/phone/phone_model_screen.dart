import 'package:material_ui/material_ui.dart';

import '../../i18n/i18n.dart';
import '../../local/phone_session_host.dart';
import '../../ui/theme/theme.dart';
import '../../ui/theme/tokens.dart';
import '../../ui/theme/type.dart';
import '../../ui/widgets.dart';

void openPhoneModel(BuildContext context, PhoneModelSettings host) =>
    Navigator.of(context).push(
      MaterialPageRoute<void>(builder: (_) => _PhoneModelScreen(host: host)),
    );

class _PhoneModelScreen extends StatefulWidget {
  const _PhoneModelScreen({required this.host});
  final PhoneModelSettings host;

  @override
  State<_PhoneModelScreen> createState() => _PhoneModelScreenState();
}

class _PhoneModelScreenState extends State<_PhoneModelScreen> {
  late final _address = TextEditingController(text: widget.host.baseUrl);
  late final _model = TextEditingController(text: widget.host.model);
  final _key = TextEditingController();
  bool _clearKey = false;
  bool _saving = false;
  String? _error;

  bool get _sameProvider =>
      widget.host.baseUrl.isNotEmpty &&
      _address.text.trim().replaceFirst(RegExp(r'/+$'), '') ==
          widget.host.baseUrl;

  @override
  void dispose() {
    _address.dispose();
    _model.dispose();
    _key.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (_saving) return;
    final baseUrl = _address.text.trim();
    final model = _model.text.trim();
    final key = _key.text.trim();
    if (baseUrl.isEmpty || model.isEmpty) {
      setState(
        () => _error = L('请填写接口地址和模型名称', 'Enter the base URL and model name.'),
      );
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await widget.host.configure(
        baseUrl: baseUrl,
        model: model,
        apiKey: key.isEmpty && !_clearKey && _sameProvider ? null : key,
      );
      if (!mounted) return;
      _key.clear();
      if (ModalRoute.of(context)?.isCurrent == true) {
        Navigator.of(context).pop();
      }
    } on ArgumentError {
      if (!mounted) return;
      setState(
        () => _error = L(
          '请检查地址、模型名称和密钥。地址不能包含凭据、查询参数或片段。',
          'Check the URL, model and key. Omit credentials, query parameters and fragments from the URL.',
        ),
      );
    } catch (_) {
      if (!mounted) return;
      setState(
        () => _error = L('保存失败，请稍后重试', 'Could not save. Try again later.'),
      );
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final note = TextStyle(
      fontSize: Fs.list,
      height: 1.5,
      color: colors.textMuted,
    );
    InputDecoration field(String label, String hint) => InputDecoration(
      labelText: label,
      hintText: hint,
      filled: true,
      fillColor: colors.bgSubtle,
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(Radii.card),
        borderSide: BorderSide.none,
      ),
    );
    return AppScreen(
      title: L('模型来源', 'Model provider'),
      leading: RoundIconButton(
        icon: Icons.arrow_back,
        tooltip: L('返回', 'Back'),
        onPressed: () => Navigator.of(context).pop(),
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
        children: [
          Text(
            L(
              '这台手机会将对话内容直接发送给你选择的服务。请使用兼容 Chat Completions 的接口。',
              'This phone sends conversation content directly to your provider. Use a Chat Completions compatible API.',
            ),
            style: note,
          ),
          const SizedBox(height: 20),
          TextField(
            controller: _address,
            enabled: !_saving,
            autocorrect: false,
            keyboardType: TextInputType.url,
            textInputAction: TextInputAction.next,
            decoration: field(L('接口地址', 'Base URL'), 'https://example.com/v1'),
            onChanged: (_) => setState(() => _clearKey = false),
          ),
          const SizedBox(height: 6),
          Text(
            L(
              '请使用 HTTPS，仅回环地址允许 HTTP。',
              'Use HTTPS. HTTP is allowed only for loopback addresses.',
            ),
            style: note,
          ),
          const SizedBox(height: 16),
          TextField(
            controller: _model,
            enabled: !_saving,
            autocorrect: false,
            textInputAction: TextInputAction.next,
            decoration: field(
              L('模型名称', 'Model name'),
              L('服务商提供的模型 ID', 'Model ID from your provider'),
            ),
          ),
          const SizedBox(height: 16),
          TextField(
            controller: _key,
            enabled: !_saving && !_clearKey,
            obscureText: true,
            autocorrect: false,
            enableSuggestions: false,
            enableIMEPersonalizedLearning: false,
            autofillHints: null,
            decoration: field(L('API 密钥', 'API key'), L('可选', 'Optional')),
          ),
          const SizedBox(height: 6),
          Text(
            _sameProvider
                ? L(
                    '留空沿用已保存的密钥，换地址不会沿用。',
                    'Leave blank to keep the saved key for this URL only.',
                  )
                : L(
                    '换地址不会沿用原密钥。无需密钥时可留空。',
                    'Keys are not reused across URLs. Leave blank if not required.',
                  ),
            style: note,
          ),
          if (_sameProvider)
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              title: Text(
                L('保存时清空密钥', 'Clear saved key on save'),
                style: const TextStyle(fontSize: Fs.ui),
              ),
              value: _clearKey,
              onChanged: _saving
                  ? null
                  : (checked) {
                      setState(() => _clearKey = checked == true);
                      if (_clearKey) _key.clear();
                    },
            ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Text(
                _error!,
                style: TextStyle(color: colors.danger, fontSize: Fs.list),
              ),
            ),
          const SizedBox(height: 24),
          PrimaryButton(
            label: L('保存', 'Save'),
            busy: _saving,
            onPressed: _save,
          ),
        ],
      ),
    );
  }
}
