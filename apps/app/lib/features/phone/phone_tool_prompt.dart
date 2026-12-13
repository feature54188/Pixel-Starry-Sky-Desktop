import 'package:material_ui/material_ui.dart';

import '../../i18n/i18n.dart';
import '../../local/local_phone_tools.dart';
import '../../ui/theme/theme.dart';
import '../../ui/theme/tokens.dart';
import '../../ui/theme/type.dart';

class PhoneToolPrompt extends StatelessWidget {
  const PhoneToolPrompt({
    super.key,
    required this.request,
    required this.model,
    required this.service,
    required this.onDecision,
  });

  final PhoneToolRequest request;
  final String model;
  final String service;
  final ValueChanged<bool> onDecision;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final content = request.content;
    return SafeArea(
      child: AlertDialog(
        scrollable: true,
        insetPadding: const EdgeInsets.all(Gap.l),
        backgroundColor: colors.bgPopover,
        title: Text(
          request.title,
          style: TextStyle(
            fontSize: Fs.section,
            fontWeight: FontWeight.w600,
            color: colors.text,
          ),
        ),
        content: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(request.detail, style: const TextStyle(fontSize: Fs.ui)),
            const SizedBox(height: Gap.m),
            Text(
              L('结果将发送给', 'Results will be sent to'),
              style: TextStyle(fontSize: Fs.meta, color: colors.textMuted),
            ),
            Text('$model\n$service', style: const TextStyle(fontSize: Fs.ui)),
            const SizedBox(height: Gap.s),
            Text(
              L(
                '模型回答可能包含原始工具结果，已获授权的电脑也能看到这些内容。',
                'The reply may include raw tool results. Authorized computers can also see them in the reply.',
              ),
              style: TextStyle(color: colors.warn, fontSize: Fs.meta),
            ),
            if (content != null) ...[
              const SizedBox(height: Gap.m),
              Text(
                L('写入内容（全文）', 'Full text to write'),
                style: TextStyle(fontSize: Fs.meta, color: colors.textMuted),
              ),
              const SizedBox(height: Gap.xs),
              Container(
                padding: const EdgeInsets.all(Gap.m),
                decoration: BoxDecoration(
                  color: colors.bgSubtle,
                  borderRadius: BorderRadius.circular(Radii.code),
                ),
                child: Text(
                  content.isEmpty ? L('（空文本）', '(Empty text)') : content,
                  style: TextStyle(fontSize: Fs.ui, color: colors.textBody),
                ),
              ),
            ],
          ],
        ),
        actions: [
          TextButton(
            autofocus: true,
            onPressed: () => onDecision(false),
            child: Text(L('拒绝', 'Deny')),
          ),
          FilledButton(
            onPressed: () => onDecision(true),
            child: Text(L('允许一次', 'Allow once')),
          ),
        ],
      ),
    );
  }
}
