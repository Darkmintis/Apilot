# Apilot

**Your API requests and real responses, versioned in the codebase.**

Apilot keeps endpoint definitions as YAML next to your code. It saves every real response (secrets redacted) and alerts you when a response changes shape, with a GitHub-style diff and the lines of code that are affected. It also generates typed models from real data. Your AI assistant gets Apilot skills and tools automatically and can do everything the GUI can, except see your secrets.

It is not a Postman replacement. It exists to keep your API contract, its history, and your code in sync.

## Features

- **GUI first.** Request editor, response view, and a baseline-vs-latest split diff labelled breaking / warning / safe, showing the code it affects. Environments, import, and run all live in the same panel.
- **Every project in the workspace.** Each `.apilot/apilot.yaml`, nested or not, becomes its own sidebar group.
- **History and versions.** Every save lands in `.apilot/history/`; any response can become the baseline, and request versions can be diffed and restored.
- **Breaking-change detection.** Removed fields, type changes and new nulls are breaking. New enum values, and a whole number turning decimal, are warnings. Added fields are safe. A field you accept as missing or null stays optional.
- **Codegen.** Dart, TypeScript, Kotlin, Swift. Identical shapes share a class, repeated strings become enums, date-times are typed as dates in Dart and TypeScript - and hand-written files are never overwritten.
- **Chaining, defaults, imports.** Chain values with `after: [{ set: {...} }]`, share headers/auth and run order from `_folder.yaml`, and import from cURL, Postman v2, or OpenAPI.
- **AI with no setup.** Adds an Apilot skill in `.agents/skills/` (and `.claude/skills/` for Claude Code projects) and registers its 24-tool MCP server. Delete the skill and it stays deleted.
- **CI.** `apilot check` fails the build on errors or breaking changes.

## Several projects in one workspace

Apilot discovers every `.apilot/apilot.yaml` under the folders you open (4 levels deep, skipping `node_modules`, `build`, `dist`, and other noise folders). Each project keeps its own endpoints, environments, snapshots, and history.

- The **sidebar** shows one open group per project. A folder with no Apilot yet is listed last with a *set up* action.
- The **panel** keeps track of which project you are in, along with that project's environments and secrets.
- The **AI** gets the whole picture: `list_endpoints` returns each project with its id, and every endpoint tool takes an optional `project`:

```jsonc
// ids that are unique in the workspace need no project
{ "endpointId": "orders.list" }

// ids that exist in two projects do
{ "endpointId": "orders.list", "project": "services/api" }

// or as one string
{ "endpointId": "services/api::orders.list" }
```

If an id exists in more than one project and no `project` is given, Apilot says so instead of guessing.


## Auto-login

Point a folder at a login request and Apilot signs in for you. When a call needs a token that has not been captured yet, or returns `401`, it runs the login once, captures the token, and retries the call once. A failed login stops with a clear error and is not retried.

```yaml
# .apilot/collections/auth/_folder.yaml  (inherited by sub-folders)
login: auth.login
```

The login endpoint captures the token with `after: [{ set: { token: "$.token" } }]` and reads its credentials from secret variables, so nothing is stored in files.

## Daily check

Turn on `apilot.watch.onOpen` (Apilot offers it once) and each project is checked the first time you open it each day. Apilot calls the safe endpoints and alerts you only when a response changed in a way that could break your app, with a **Show Changes** button. Run it any time with **Apilot: Check APIs for Changes**.

- Only `GET`/`HEAD` endpoints run. Add `watch: true` to an endpoint file to include another method, or `watch: false` to leave one out.
- It never asks for secrets: an endpoint with a missing secret is skipped.
- It uses the selected environment, and skips one that looks like production unless you set `apilot.watch.environment`.
- Combined with [auto-login](#auto-login), authenticated endpoints are checked too.

## Mock server

Click the mock server icon in either sidebar (or run **Apilot: Start Mock Server**) and your endpoints answer over HTTP on your machine's network address, so a phone or emulator can call them like a real backend, before the backend exists or while it is down. The panel's Overview lists the addresses with copy buttons; point your app's base URL at one of them (an Android emulator uses `10.0.2.2`).

Each endpoint answers with its `mock:` block, else its baseline response:

```yaml
# .apilot/collections/orders/get.yaml
url: "{{baseUrl}}/orders/{{id}}"
mock:
  status: 200
  body: { id: 7, total: 12.5 }
  delay: 300   # ms, optional
```

Paths match by segment (`{{id}}`, `:id` and `{id}` match anything), so an app whose base URL has a prefix such as `/v1` still matches. Anything else returns a `404` that lists the available routes. Changes to endpoints and baselines apply without a restart. A mock response never touches your snapshots or baselines.

The server is reachable by every device on your network while it runs; set `apilot.mock.lan` to `false` to serve this machine only.

## Secrets

Secret values never touch files, git, or the AI.

In the editor, paste a token, password or key straight into the **Auth** tab. It goes to your OS keychain and the file only holds `{{authToken}}`. If a key is typed into a header, parameter or JSON body field, Apilot offers to move it to the keychain.

| Where | Secret values come from |
|---|---|
| Editor | OS keychain (VS Code SecretStorage), entered in **Environments** or when a request needs them |
| CI / CLI / standalone MCP | `APILOT_SECRET_<name>` environment variables |

Snapshots are redacted before they are written. The AI can declare a secret variable, but it cannot read or set its value.

## Packages

| Package | Description |
|---|---|
| [`@darkmintis/apilot-core`](https://www.npmjs.com/package/@darkmintis/apilot-core) | File format, `Workspace` (the shared action layer), `ProjectHub` (several projects in one workspace), runner, snapshots, differ, schema, revisions, importers, redaction |
| [`@darkmintis/apilot-codegen`](https://www.npmjs.com/package/@darkmintis/apilot-codegen) | Model and API-call generators |
| [`@darkmintis/apilot-mcp`](https://www.npmjs.com/package/@darkmintis/apilot-mcp) | MCP server and tool table, shared with the extension |
| [`@darkmintis/apilot-cli`](https://www.npmjs.com/package/@darkmintis/apilot-cli) | `apilot` CLI for CI and scripts |
| [`@darkmintis/apilot-skill`](https://www.npmjs.com/package/@darkmintis/apilot-skill) | AI skill and instruction files |
| `apilot` | VS Code / Cursor extension (bundles the MCP server and panel) |
| `apilot-webview` | The panel UI (React) |
| `dart/apilot_capture` | Dio interceptor that records Flutter app traffic |

## Link repositories

Web, app, admin and any other repository can use the same endpoints and accepted responses. Pick one of them as the home, usually the one most teams can push to, such as the backend.

1. In each of the other repositories run **Apilot: Link Another Repository** (or `apilot sync <address>`) and paste the home repository's address.
2. Commit `.apilot/apilot.yaml` and `.apilot/.gitignore`.

That is all. People click **Turn On Sync** once (in the home repository after their next fetch), and from then on Apilot fetches and publishes by itself. No commits are needed for later changes.

- Apilot keeps the shared files on an `apilot-sync` branch of the home repository. Its code branches are never touched.
- Teams that link need push access to the home repository, not to each other's. The home team only needs its own.
- Endpoints a repository already had are added to the shared ones.
- Shared: endpoints, environments, baselines and accepted responses. Everyday responses, secrets and an environment called `local` stay on your machine.
- If two people change the same line, the one who syncs last wins. The `apilot-sync` branch keeps the earlier one.
- Delete endpoints from Apilot. A file removed by hand comes back.
- In CI, `apilot check` fetches first, so the runner needs read access to that repository.

## CLI

Needs Node.js 20 or newer. See the [CLI guide](packages/cli/README.md) for request files, secrets and CI.

```bash
npm install -g @darkmintis/apilot-cli
```

```bash
apilot init                       # starter .apilot/
apilot list
apilot run orders.list --env dev
apilot run-all [collection] --env dev
apilot diff orders.list           # baseline → latest, with code impact
apilot baseline orders.list       # accept the latest response
apilot history orders.list        # request versions
apilot codegen orders.list --lang dart
apilot import openapi spec.yaml
apilot check --env dev --markdown "$GITHUB_STEP_SUMMARY"
apilot check --var baseUrl=https://pr-42.example.com   # test a preview deployment
apilot sync <other repo address>  # link another repository
apilot setup-ai                   # add or restore the AI skill
```

Add `--project <id>` to any command to target one project (for example `apilot run orders.list --project services/api`).

## MCP without the extension

The extension registers the server itself. For other clients, such as Claude Code (details in the [MCP guide](packages/mcp/README.md)):

```jsonc
{
  "mcpServers": {
    "apilot": {
      "command": "npx",
      "args": ["-y", "@darkmintis/apilot-mcp"],
      "env": { "APILOT_PROJECT_ROOT": "/path/to/project" }
    }
  }
}
```

> Older instructions used `@apilot/mcp` and `@apilot/cli`. Those npm names do not belong to this project, so remove them from your configuration.

When the editor is open, the MCP server forwards calls to the extension over a local, token-protected bridge (`.apilot/.local/bridge.json`, gitignored), so requests use your keychain secrets and the panel updates live.

## Project layout

```
.apilot/
  apilot.yaml          # name, default environment, codegen targets
  environments/        # variables (secret values are never stored here)
  collections/         # endpoint YAML, nested folders, _folder.yaml defaults
  snapshots/           # redacted responses, the baseline and what you accepted before
  history/             # request versions (v1, v2, …)
  ai.json              # which AI skill files Apilot has added
  .local/              # machine-local state, gitignored
```

Each project has its own `.apilot/` folder. A workspace can hold several of them - one per project - and the extension finds them all.

## Install the extension

Apilot is not on the Marketplace yet, so install the newest build from the
[Releases page](https://github.com/Darkmintis/Apilot/releases/latest) - or fetch it without
leaving the terminal (the file name carries the version, so don't hard-code it):

```bash
gh release download --repo Darkmintis/Apilot --pattern "*.vsix"
code --install-extension ./apilot-*.vsix --force
# or: cursor --install-extension ./apilot-*.vsix --force
```

Without the GitHub CLI, grab the `.vsix` from the release page and pass the exact file name,
e.g. `code --install-extension apilot-0.4.0.vsix`.

Once the Marketplace listing is live, `code --install-extension darkmintis.apilot` is the
shorter path - and publishing to Open VSX would give Cursor the same one-liner.

Commit the generated skill file and `.apilot/ai.json`. Every teammate's AI agent then knows how to
install the extension and set itself up, even if only one developer uses Apilot. The skill goes in
`.agents/skills/apilot/` (read by Cursor, Copilot, and Codex), and in `.claude/skills/apilot/` when
the project uses Claude Code. Delete what you don't want: `ai.json` records what was added, so it is
not added again. **Apilot: Set Up AI Assistant** (or `apilot setup-ai`) brings it back.

## Publish npm packages

Requires `npm login` with rights to the `@darkmintis` scope:

```bash
pnpm build
pnpm publish:packages   # @darkmintis/apilot-core, skill, codegen, mcp, cli (dependency order)
```

## Development

Requires **Node 24** (see `.nvmrc`) and pnpm 11 via corepack - run `corepack enable` once.

```bash
pnpm install
pnpm build                                    # all packages + webview
pnpm --filter apilot compile                  # extension + bundled MCP server
pnpm --filter @darkmintis/apilot-core exec vitest run
pnpm --filter @darkmintis/apilot-codegen exec vitest run
node scripts/verify-mcp.js                    # MCP over stdio
node scripts/verify-dart-codegen.mjs          # generated Dart compiles + round-trips (needs Dart)
pnpm --filter apilot test                     # integration tests in real VS Code
pnpm --filter apilot package                  # build the .vsix
```

`pnpm --filter apilot test` downloads VS Code on first run. On a headless Linux machine use
`xvfb-run -a pnpm --filter apilot test`.

Personal notes, plans, and local install scripts live in **`.local/`** (gitignored - never published). Per-project Apilot runtime state is under **`.apilot/.local/`**.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through
[SECURITY.md](SECURITY.md) - privately, never in a public issue.

## License

[MIT](LICENSE)
