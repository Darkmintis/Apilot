# @darkmintis/apilot-codegen

Turns the real responses saved by [Apilot](https://github.com/Darkmintis/Apilot) into typed models and an API call, in **Dart**, **TypeScript**, **Kotlin** or **Swift**.

From a terminal you only need [`@darkmintis/apilot-cli`](https://www.npmjs.com/package/@darkmintis/apilot-cli): `apilot codegen orders.list --lang typescript`. This package is for doing the same from code.

## Install

Needs Node.js 20 or newer. ES modules only.

```bash
npm install @darkmintis/apilot-core @darkmintis/apilot-codegen
```

## Example

The endpoint needs at least one successful run, because the types come from its responses.

```js
import { Workspace } from "@darkmintis/apilot-core";
import { generate, writeGenerated } from "@darkmintis/apilot-codegen";

const ws = new Workspace("./my-project");
await ws.run("orders.list", "dev");

const files = generate(ws, "orders.list", "typescript", { outDir: "src/api" });
const { written, unchanged, skipped } = writeGenerated(ws.root, files);
```

## How it types your data

- Types, optional fields and nullable fields come from every successful response seen.
- Objects with the same shape share one class.
- Repeated strings in enum-like fields become enums. Free text stays a string.
- ISO date-times become `DateTime` in Dart and a date in TypeScript. Kotlin and Swift keep them as strings, and date-only values stay strings everywhere.

## What the generated code needs

| Language | Dependencies in your project |
|---|---|
| TypeScript | `zod` |
| Dart | `dio`. The default `freezed` flavor also needs `freezed_annotation`, `freezed`, `json_serializable` and `build_runner` |
| Kotlin | Retrofit and `kotlinx.serialization` |
| Swift | Foundation only |

## Safety

- A file is only overwritten when its first line says Apilot generated it. Your own files are reported in `skipped`.
- Output must stay inside the git repository (or the project folder without git). Pass `{ allowOutside: true }` to `writeGenerated` for a folder a person chose.
- Two endpoints that would write the same file are an error.

## Options

| Option | Meaning |
|---|---|
| `outDir` | Output folder. Default: `codegen.<language>.output` in `apilot.yaml`, else `.apilot/generated/<language>` |
| `flavor` | Dart only: `freezed` or `plain` |

## License

MIT
