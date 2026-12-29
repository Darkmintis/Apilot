import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';

/// Same rules as packages/core/src/redaction.ts. Always on.
const mask = '⟦REDACTED⟧';

final _secretHeader = RegExp(
    r'(authorization|cookie|token|secret|password|api[-_]?key|subscription[-_]key|functions[-_]key|auth[-_]key|access[-_]key|session[-_]?id)$',
    caseSensitive: false);

const _secretParams = {
  'token',
  'access_token',
  'access-token',
  'refreshtoken',
  'refresh_token',
  'refresh-token',
  'apikey',
  'api_key',
  'api-key',
  'secret',
  'client_secret',
  'password',
  'passwd',
  'pwd',
  'auth',
  'auth_token',
  'authtoken',
  'key',
  'credentials',
  'sig',
  'signature',
};

final _secretParamSuffix = RegExp(
    r'(api[-_]?key|access[-_]?token|secret|password|signature)$',
    caseSensitive: false);

final _secretKey = RegExp(
    r'(password|passwd|pwd|secret|secret[-_]?key|token|api[-_]?key|authorization|credentials|private[-_]?key|access[-_]?key|stripe[-_]?key|session([-_]?id)?|jwt|cookie)$',
    caseSensitive: false);

/// Pagination cursors are not credentials.
final _cursorKey = RegExp(r'(page|next|continuation|sync|cursor)[-_]?token$',
    caseSensitive: false);

final _patterns = [
  RegExp(r'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*'),
  RegExp(r'Bearer\s+[A-Za-z0-9._~+/=-]+', caseSensitive: false),
  RegExp(r'AKIA[0-9A-Z]{16}'),
  RegExp(r'(?:password|passwd|pwd)\s*:\s*[^\s,;&"]+', caseSensitive: false),
];

final _formPair = RegExp(
    r'((?:password|passwd|pwd|secret|token|api[_-]?key)=)[^&\s]+',
    caseSensitive: false);

class Redactor {
  Redactor(List<String> secrets)
      : _secrets = {
          for (final s in secrets)
            if (s.isNotEmpty) ...[
              s,
              Uri.encodeComponent(s),
              Uri.encodeQueryComponent(s)
            ],
        }.toList()
          ..sort((a, b) => b.length - a.length);

  final List<String> _secrets;

  String text(String input) {
    var out = input;
    for (final s in _secrets) {
      out = out.replaceAll(s, mask);
    }
    for (final p in _patterns) {
      out = out.replaceAll(p, mask);
    }
    return out.replaceAllMapped(_formPair, (m) => '${m[1]}$mask');
  }

  /// JSON values: redact before encoding, so escaping can't hide a secret.
  Object? value(Object? v, [String? key]) {
    if (v == null || v is bool) return v;
    if (key != null &&
        _secretKey.hasMatch(key) &&
        !_cursorKey.hasMatch(key) &&
        (v is String || v is num)) {
      return mask;
    }
    if (v is num) return _secrets.contains('$v') ? mask : v;
    if (v is String) return text(v);
    if (v is TypedData) return '<binary>';
    if (v is Map) {
      return {
        for (final e in v.entries) '${e.key}': value(e.value, '${e.key}')
      };
    }
    if (v is Iterable) return [for (final e in v) value(e, key)];
    return text('$v');
  }

  /// Request or response payload of any type Dio allows.
  Object? payload(Object? data) {
    if (data == null) return null;
    if (data is TypedData || data is Stream || data is ResponseBody)
      return '<binary>';
    if (data is FormData) {
      return {
        for (final f in data.fields) f.key: value(f.value, f.key),
        for (final f in data.files)
          f.key: '<file ${text(f.value.filename ?? '')}>',
      };
    }
    if (data is String) {
      try {
        return value(jsonDecode(data));
      } on FormatException {
        return text(data);
      }
    }
    return value(data);
  }

  Map<String, String> headers(Map<String, Object?> headers) => {
        for (final e in headers.entries)
          e.key: _secretHeader.hasMatch(e.key)
              ? mask
              : text(e.value is Iterable
                  ? (e.value as Iterable).join(', ')
                  : '${e.value ?? ''}'),
      };

  String url(Uri uri) {
    var u = uri.userInfo.isEmpty ? uri : uri.replace(userInfo: '');
    if (u.hasQuery) {
      u = u.replace(queryParameters: {
        for (final e in u.queryParametersAll.entries)
          e.key: _secretParams.contains(e.key.toLowerCase()) ||
                  _secretParamSuffix.hasMatch(e.key)
              ? ['REDACTED']
              : [for (final v in e.value) text(v)],
      });
    }
    return text(u.toString());
  }
}
