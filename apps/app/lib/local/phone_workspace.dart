part of 'local_phone_tools.dart';

const _maxFiles = 32;
const _maxBytes = 16 * 1024;
final _fileName = RegExp(
  r'^[a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff_-]{0,59}\.(txt|md|json|csv|log)$',
  caseSensitive: false,
);
final _controls = RegExp(
  r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]',
);

bool _validName(String name) => name.length <= 65 && _fileName.hasMatch(name);
bool _validText(String content) => !_controls.hasMatch(content);

FileSystemEntityType _type(FileSystemEntity entry) =>
    FileSystemEntity.typeSync(entry.path, followLinks: false);

final class _PhoneWorkspace {
  _PhoneWorkspace(Directory directory, this._checkActive) {
    if (!directory.isAbsolute) throw const _ToolError('unavailable');
    final parent = directory.parent;
    if (_type(parent) == FileSystemEntityType.notFound) parent.createSync();
    if (_type(parent) != FileSystemEntityType.directory) {
      throw const _ToolError('unavailable');
    }
    if (_type(directory) == FileSystemEntityType.notFound) {
      directory.createSync();
    }
    if (_type(directory) != FileSystemEntityType.directory) {
      throw const _ToolError('unavailable');
    }
    _root = Directory(directory.resolveSymbolicLinksSync());
    if (_root.parent.path != parent.resolveSymbolicLinksSync()) {
      throw const _ToolError('unavailable');
    }
  }

  late final Directory _root;
  final void Function() _checkActive;

  List<FileSystemEntity> _entries() {
    final entries = _root.listSync(followLinks: false);
    if (entries.length > _maxFiles) throw const _ToolError('too_many_files');
    return entries;
  }

  FileStat _stat(File file) {
    if (_type(file) != FileSystemEntityType.file ||
        file.resolveSymbolicLinksSync() != file.path) {
      throw const _ToolError('not_found');
    }
    final stat = file.statSync();
    if (stat.type != FileSystemEntityType.file ||
        (stat.mode & 0xf000) != 0x8000) {
      throw const _ToolError('not_found');
    }
    if (stat.size > _maxBytes) throw const _ToolError('too_large');
    return stat;
  }

  _Json list() {
    final files = <_Json>[];
    for (final entry in _entries().whereType<File>()) {
      final name = entry.uri.pathSegments.last;
      if (!_validName(name)) continue;
      try {
        files.add({'name': name, 'bytes': _stat(entry).size});
      } on _ToolError {
        continue;
      }
    }
    files.sort(
      (left, right) => (left['name'] as String).compareTo(right['name']),
    );
    return {'files': files};
  }

  ({String text, FileStat stat}) _read(File file) {
    final before = _stat(file);
    final handle = file.openSync();
    try {
      final bytes = handle.readSync(_maxBytes + 1);
      final after = _stat(file);
      if (before.size != bytes.length ||
          after.size != bytes.length ||
          before.changed != after.changed ||
          before.modified != after.modified) {
        throw const _ToolError('changed');
      }
      final text = utf8.decode(bytes);
      if (!_validText(text)) throw const _ToolError('invalid_text');
      return (text: text, stat: after);
    } on FormatException {
      throw const _ToolError('invalid_text');
    } finally {
      handle.closeSync();
    }
  }

  _Json read(String name) => {
    'name': name,
    'content': _read(File('${_root.path}/$name')).text,
  };

  _Json write(String name, List<int> bytes, bool overwrite) {
    final file = File('${_root.path}/$name');
    final entries = _entries();
    final previous = overwrite ? _read(file) : null;
    if (previous == null) {
      if (_type(file) != FileSystemEntityType.notFound) {
        throw const _ToolError('file_exists');
      }
      if (entries.length >= _maxFiles) throw const _ToolError('too_many_files');
    }
    _checkActive();
    final random = Random.secure();
    final suffix = base64Url.encode(
      List.generate(16, (_) => random.nextInt(256)),
    );
    final draft = File('${_root.path}/.write-$suffix');
    draft.createSync(exclusive: true);
    try {
      draft.writeAsBytesSync(bytes, flush: true);
      _checkActive();
      if (previous != null) {
        final current = _read(file);
        if (current.text != previous.text ||
            current.stat.changed != previous.stat.changed ||
            current.stat.modified != previous.stat.modified) {
          throw const _ToolError('changed');
        }
        _checkActive();
      } else {
        file.createSync(exclusive: true);
      }
      draft.renameSync(file.path);
    } finally {
      if (_type(draft) == FileSystemEntityType.file) draft.deleteSync();
    }
    return {'name': name, 'bytes': bytes.length, 'overwrite': overwrite};
  }
}
