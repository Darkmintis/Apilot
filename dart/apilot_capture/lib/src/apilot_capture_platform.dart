import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:path/path.dart' as p;

import 'redaction.dart';

/// Where snapshots go, and extra secret values to mask. Default rules
/// (auth headers, secret query params and body keys) are always applied.
class RedactionConfig {
  RedactionConfig({
    this.secrets = const [],
    this.snapshotsDir,
    this.projectRoot,
    this.retention = 20,
  });

  final List<String> secrets;
  final String? snapshotsDir;
  final String? projectRoot;

  /// Newest captured snapshots kept per endpoint.
  final int retention;

  String get snapshotsPath =>
      snapshotsDir ??
      p.join(projectRoot ?? Directory.current.path, '.apilot', 'snapshots');
}

class ApilotCaptureInterceptor extends Interceptor {
  ApilotCaptureInterceptor({RedactionConfig? redaction})
      : redaction = redaction ?? RedactionConfig();

  final RedactionConfig redaction;
  static const _clock = '_apilotClock';
  static int _seq = 0;

  @override
  void onRequest(RequestOptions options, RequestInterceptorHandler handler) {
    options.extra[_clock] = Stopwatch()..start();
    handler.next(options);
  }

  @override
  void onResponse(
      Response<dynamic> response, ResponseInterceptorHandler handler) {
    _save(response);
    handler.next(response);
  }

  @override
  void onError(DioException err, ErrorInterceptorHandler handler) {
    final response = err.response;
    if (response != null) _save(response, failed: true);
    handler.next(err);
  }

  /// `options.extra['apilotEndpoint']` (e.g. "users.get") wins; otherwise the
  /// path with ids and token-like segments dropped, safe on every file system.
  String _endpointId(RequestOptions o) {
    final given = o.extra['apilotEndpoint'];
    if (given is String && RegExp(r'^[\w-]+([./][\w-]+)*$').hasMatch(given)) {
      return given;
    }
    final idLike = RegExp(
        r'^(\d+|[0-9a-f]{8}-[0-9a-f-]{27}|(?=.*\d)[\w.~-]{16,})$',
        caseSensitive: false);
    final parts = [
      for (final s in o.uri.pathSegments)
        if (s.isNotEmpty &&
            !idLike.hasMatch(s) &&
            !redaction.secrets.any((x) => x.isNotEmpty && s.contains(x)))
          s.replaceAll(RegExp(r'[^A-Za-z0-9_]'), '_'),
    ];
    return '${parts.isEmpty ? 'root' : parts.join('.')}.${o.method.toLowerCase()}';
  }

  void _save(Response<dynamic> response, {bool failed = false}) {
    try {
      final o = response.requestOptions;
      final r = Redactor(redaction.secrets);
      final endpointId = _endpointId(o);
      // Milliseconds, like the CLI: file names sort by time across both.
      final now = DateTime.fromMillisecondsSinceEpoch(
          DateTime.now().millisecondsSinceEpoch,
          isUtc: true);
      final id =
          'dart-${now.millisecondsSinceEpoch}-${'${_seq++}'.padLeft(6, '0')}';
      final body = r.payload(response.data);
      final request = r.payload(o.data);
      final status = response.statusCode ?? 0;
      final snapshot = {
        'id': id,
        'endpointId': endpointId,
        'timestamp': now.toIso8601String(),
        'request': {
          'method': o.method,
          'url': r.url(o.uri),
          'headers': r.headers(o.headers),
          'body': request == null || request is String
              ? request
              : jsonEncode(request),
        },
        'status': status,
        'headers': r.headers(response.headers.map),
        'body': body,
        'timeMs': (o.extra[_clock] as Stopwatch?)?.elapsedMilliseconds ?? 0,
        'size': utf8.encode(body is String ? body : jsonEncode(body)).length,
        'passed': !failed && status >= 200 && status < 400,
        'failures': failed
            ? [
                {'field': 'status', 'message': 'HTTP $status'}
              ]
            : <Object>[],
      };
      final dir = Directory(
          p.joinAll([redaction.snapshotsPath, ...endpointId.split('/')]))
        ..createSync(recursive: true);
      final stamp = now.toIso8601String().replaceAll(RegExp('[:.]'), '-');
      File(p.join(dir.path, '$stamp.$id.json')).writeAsStringSync(
          '${const JsonEncoder.withIndent('  ').convert(snapshot)}\n');
      _prune(dir);
    } catch (e) {
      stderr.writeln(
          '[apilot_capture] Failed to save snapshot: ${e.runtimeType}');
    }
  }

  /// Only prunes files this plugin wrote, never CLI snapshots or the baseline.
  void _prune(Directory dir) {
    final marker = File(p.join(dir.path, 'baseline'));
    final baseline =
        marker.existsSync() ? marker.readAsStringSync().trim() : null;
    final mine = [
      for (final f in dir.listSync().whereType<File>())
        if (p.basename(f.path).contains('.dart-') &&
            (baseline == null ||
                !p.basename(f.path).endsWith('.$baseline.json')))
          f,
    ]..sort((a, b) => b.path.compareTo(a.path));
    for (final f in mine.skip(redaction.retention)) {
      f.deleteSync();
    }
  }
}
