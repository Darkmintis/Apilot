# apilot_capture

> A Dio interceptor that automatically captures API traffic into Apilot's `.apilot/snapshots/` for diffing, schema inference, and contract testing - with **secrets automatically redacted**.

## Installation

```yaml
# pubspec.yaml
dependencies:
  apilot_capture:
    path: ../path/to/apilot/dart/apilot_capture
  dio: ^5.4
```

## Usage

```dart
import 'package:dio/dio.dart';
import 'package:apilot_capture/apilot_capture.dart';

final dio = Dio(BaseOptions(baseUrl: 'https://api.example.com'))
  ..interceptors.add(ApilotCaptureInterceptor());
```

Every response (including error responses) is saved as
`.apilot/snapshots/<endpointId>/<timestamp>.<id>.json`, the same layout the CLI
and the VS Code extension use. The newest 20 captures per endpoint are kept.
Add it in debug builds only.

## Phones and emulators

**Snapshots captured on a phone stay on the device.** They are written to the
device's storage, not to your computer or your repository, so `apilot diff` and
git never see them unless you copy them off. The default folder is relative to
the working directory, which a mobile app usually cannot write to: pass a
writable `snapshotsDir` (for example from `path_provider`). Capturing into the
project works when the Dart process runs on your computer (tests, desktop,
server and CLI apps).

## Redaction

Always on, before anything reaches disk:

- credential headers (`Authorization`, `Cookie`, `Set-Cookie`, API keys, tokens)
- secret query parameters (`token`, `api_key`, `password`, `signature`, ...)
- secret body keys (`password`, `*token`, `*secret`, ...) in requests and responses
- JWTs, `Bearer` values and AWS access keys wherever they appear

Add your own values to mask everywhere:

```dart
ApilotCaptureInterceptor(
  redaction: RedactionConfig(
    secrets: ['my-secret-token'],
    snapshotsDir: '/path/to/.apilot/snapshots',
  ),
)
```

A secret that is part of the URL path (such as `/reset-password/<token>`) is not
detected: add it to `secrets`. Review captures before committing them.

## Endpoint ids

The id comes from the URL path and method (`GET /users/42` is `users.get`, with
ids left out). To compare captures with an endpoint you defined in Apilot, name
it:

```dart
dio.get('/users/42', options: Options(extra: {'apilotEndpoint': 'users.profile'}));
```

## Integration with Apilot CLI

After capturing traffic with your app, run:

```sh
apilot diff users.get     # diff the last two snapshots
apilot check              # CI mode: run all + check for breaking changes
```

## License

MIT
