import 'dart:convert';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:video_player/video_player.dart';

import '../../i18n/i18n.dart';

class MediaFilePreview extends StatefulWidget {
  const MediaFilePreview({
    super.key,
    required this.path,
    required this.bytes,
    required this.video,
    required this.readChunk,
  });
  final String path;
  final int bytes;
  final bool video;
  final Future<String> Function(int offset) readChunk;

  @override
  State<MediaFilePreview> createState() => _MediaFilePreviewState();
}

class _MediaFilePreviewState extends State<MediaFilePreview> {
  Directory? _dir;
  VideoPlayerController? _controller;
  double _progress = 0;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    Directory? dir;
    VideoPlayerController? controller;
    try {
      dir = await Directory.systemTemp.createTemp('pixelsky-media-');
      final ext =
          RegExp(r'\.[a-zA-Z0-9]+$').firstMatch(widget.path)?.group(0) ?? '';
      final file = File('${dir.path}/preview$ext');
      final handle = await file.open(mode: FileMode.write);
      try {
        var offset = 0;
        while (mounted && offset < widget.bytes) {
          final encoded = await widget.readChunk(offset);
          if (!mounted) return;
          final chunk = base64Decode(encoded);
          if (chunk.isEmpty || offset + chunk.length > widget.bytes) {
            throw const FormatException('Invalid media chunk');
          }
          await handle.writeFrom(chunk);
          offset += chunk.length;
          if (mounted) setState(() => _progress = offset / widget.bytes);
        }
      } finally {
        await handle.close();
      }
      if (!mounted) return;
      controller = VideoPlayerController.file(file);
      await controller.initialize();
      if (!mounted) return;
      setState(() {
        _controller = controller;
        _dir = dir;
      });
      controller = null;
      dir = null;
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      await _release(controller, dir);
    }
  }

  Future<void> _release(
    VideoPlayerController? controller,
    Directory? dir,
  ) async {
    try {
      await controller?.dispose();
    } finally {
      if (dir != null && await dir.exists()) await dir.delete(recursive: true);
    }
  }

  @override
  void dispose() {
    _release(_controller, _dir);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final player = _controller;
    if (_error != null) {
      return Text('${L("无法打开媒体", "Cannot open media")} · $_error');
    }
    if (player == null) return LinearProgressIndicator(value: _progress);
    return ValueListenableBuilder<VideoPlayerValue>(
      valueListenable: player,
      builder: (_, value, _) {
        if (value.hasError) {
          return Text(
            value.errorDescription ?? L('无法播放这个文件', 'Cannot play this file'),
          );
        }
        return Column(
          children: [
            if (widget.video)
              AspectRatio(
                aspectRatio: value.aspectRatio,
                child: VideoPlayer(player),
              ),
            Row(
              children: [
                IconButton(
                  tooltip: value.isPlaying ? L('暂停', 'Pause') : L('播放', 'Play'),
                  icon: Icon(value.isPlaying ? Icons.pause : Icons.play_arrow),
                  onPressed: () async {
                    if (value.isPlaying) {
                      await player.pause();
                    } else {
                      if (value.isCompleted) await player.seekTo(Duration.zero);
                      await player.play();
                    }
                  },
                ),
                Expanded(
                  child: VideoProgressIndicator(player, allowScrubbing: true),
                ),
              ],
            ),
          ],
        );
      },
    );
  }
}
