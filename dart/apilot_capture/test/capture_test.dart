import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:apilot_capture/apilot_capture.dart';
import 'package:dio/dio.dart';
import 'package:test/test.dart';

class _Fake implements HttpClientAdapter {
  int status = 200;
  Object body = <String, Object>{};
  Map<String, List<String>> headers = {};

  @override
  Future<ResponseBody> fetch(RequestOptions options,
          Stream<Uint8List>? requestStream, Future<void>? cancelFuture) async =>
      ResponseBody.fromString(jsonEncode(body), status, headers: {
        'content-type': ['application/json'],
        ...headers,
      });

  @override
  void close({bool force = false}) {}
}

void main() {
  late Directory root;
  late _Fake server;

  setUp(() {
    root = Directory.systemTemp.createTempSync('apilot_capture_');
    server = _Fake();
  });
  tearDown(() => root.deleteSync(recursive: true));

  Dio client({
    List<String> secrets = const [],
    int retention = 20,
    Duration? sendTimeout,
  }) =>
      Dio(BaseOptions(
          baseUrl: 'https://api.example.com', sendTimeout: sendTimeout))
        ..httpClientAdapter = server
        ..interceptors.add(ApilotCaptureInterceptor(
            redaction: RedactionConfig(
                secrets: secrets,
                projectRoot: root.path,
                retention: retention)));

  List<File> captured() {
    final dir = Directory('${root.path}/.apilot/snapshots');
    if (!dir.existsSync()) return [];
    return dir.listSync(recursive: true).whereType<File>().toList()
      ..sort((a, b) => a.path.compareTo(b.path));
  }

  Map<String, dynamic> only() =>
      jsonDecode(captured().single.readAsStringSync()) as Map<String, dynamic>;

  test('default settings mask credentials in requests and responses', () async {
    server.body = {
      'access_token': 'leak-response-token',
      'user': {'password': 'leak-response-password', 'name': 'Ann'},
    };
    server.headers = {
      'set-cookie': ['sid=leak-set-cookie'],
    };
    await client().post(
      '/auth/login?api_key=leak-query',
      data: {'username': 'ann', 'password': 'leak-request-password'},
      options: Options(headers: {
        'Authorization': 'Bearer leak-bearer',
        'Cookie': 'session=leak-cookie',
        'X-API-Key': 'leak-api-key',
      }),
    );

    final text = captured().single.readAsStringSync();
    expect(text, isNot(contains('leak-')));
    expect(text, contains('⟦REDACTED⟧'));
    // What is not secret survives.
    expect(text, contains('Ann'));
    final request = only()['request'] as Map<String, dynamic>;
    expect(
        jsonDecode(request['body'] as String), containsPair('username', 'ann'));
  });

  test('configured secrets are masked however they are encoded', () async {
    const inUrl = 'ab+cd/ef==';
    const inJson = 'pa"ss\\word';
    server.body = {'echo': inJson, 'pin': 424242};
    await client(secrets: [inUrl, inJson, '424242'])
        .get('/me', queryParameters: {'state': inUrl});

    final snapshot = only();
    expect(snapshot['body'], {'echo': '⟦REDACTED⟧', 'pin': '⟦REDACTED⟧'});
    expect(captured().single.readAsStringSync(),
        isNot(contains(Uri.encodeQueryComponent(inUrl))));
  });

  test('a configured secret in the path stays out of the folder name', () async {
    await client(secrets: ['whsec_topsecretvalue'])
        .get('/hooks/whsec_topsecretvalue');

    expect(captured().single.path, isNot(contains('whsec')));
    expect(only()['endpointId'], 'hooks.get');
  });

  test('file names follow the CLI layout <timestamp>.<id>.json', () async {
    await client().get('/users/42');

    final file = captured().single;
    final name = file.uri.pathSegments.last;
    final snapshot = only();
    expect(file.parent.uri.pathSegments, contains('users.get'));
    // packages/core/src/snapshots.ts reads the id as everything after the
    // first dot, and orders files by the timestamp in front of it.
    expect(name.substring(name.indexOf('.') + 1, name.length - '.json'.length),
        snapshot['id']);
    expect(name.substring(0, name.indexOf('.')),
        (snapshot['timestamp'] as String).replaceAll(RegExp('[:.]'), '-'));
    expect(name, matches(r'^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.'));
    expect(snapshot['timeMs'], isA<int>());
  });

  test('saves with a send timeout, an absolute URL and a query in the path',
      () async {
    final dio = client(sendTimeout: const Duration(seconds: 5));
    await dio.get('https://other.example.com/v1/users');
    await dio.get('/search?q=a&token=leak-path-query');

    expect(captured(), hasLength(2));
    for (final file in captured()) {
      expect(file.readAsStringSync(), isNot(contains('leak-')));
    }
  });

  test('keeps the newest captures and leaves other files alone', () async {
    final dio = client(retention: 3);
    await dio.get('/users/1');
    final dir = captured().single.parent;
    final fromCli = File('${dir.path}/2020-01-01T00-00-00-000Z.cli1.json')
      ..writeAsStringSync('{}');
    for (var i = 0; i < 5; i++) {
      await dio.get('/users/$i');
    }

    expect(captured(), hasLength(4));
    expect(fromCli.existsSync(), isTrue);
  });

  test('never breaks the request when the folder cannot be written', () async {
    File('${root.path}/.apilot').writeAsStringSync('not a folder');

    final response = await client().get('/users');

    expect(response.statusCode, 200);
  });
}
