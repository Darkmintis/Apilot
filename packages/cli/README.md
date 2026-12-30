# @darkmintis/apilot-cli

Command line for [Apilot](https://github.com/Darkmintis/Apilot): keep your API requests and real responses in your repository, and fail the build when an API breaks.

- Requests are plain YAML files next to your code.
- Every response is saved with secrets redacted.
- A changed response is compared to the accepted **baseline** and labelled breaking, warning or safe. A field you accepted as missing or null stays optional.
- Generates Dart, TypeScript, Kotlin and Swift models from real responses.

## Install

Needs Node.js 20 or newer.

```bash
npm install -g @darkmintis/apilot-cli
apilot --version
```

Or run it without installing:

```bash
npx @darkmintis/apilot-cli list
```

> Use the full name. The unscoped `apilot` package on npm is a different project.

## Quick start

```bash
apilot init                          # creates .apilot/ with a sample request
apilot run example.get-todo          # sends it and saves the response as the baseline
apilot check                         # runs everything and compares with the baselines
```

## Write a request

A request is one file. `.apilot/collections/orders/list.yaml` has the id `orders.list`.

```yaml
name: List orders
method: GET
url: "{{baseUrl}}/orders"
query:
  status: open
auth:
  type: bearer
  token: "{{authToken}}"
expect:
  status: 200
```

Variables live in `.apilot/environments/<name>.yaml`:

```yaml
name: dev
variables:
  baseUrl:
    type: text
    value: https://api.example.com
  authToken:
    type: secret
```

## Secrets

A secret's value is never written to a file. The CLI reads it from an environment variable named `APILOT_SECRET_<name>`:

```bash
export APILOT_SECRET_authToken="..."
```

Put credentials in secret variables and reference them as `{{name}}`. A token typed straight into a YAML file is committed with that file.

## Commands

| Command | What it does |
|---|---|
| `apilot init` | Create a starter `.apilot/` folder |
| `apilot list` | List endpoints |
| `apilot run <id>` | Run one endpoint and save the response |
| `apilot run-all [collection]` | Run every endpoint, or one collection, in order |
| `apilot check` | Run everything; fail on errors or breaking changes |
| `apilot diff <id>` | Show what changed since the baseline |
| `apilot baseline <id> [snapshot]` | Accept a response as the new baseline |
| `apilot sync [address]` | Share endpoints with your other repositories through git |
| `apilot history <id>` | Show earlier versions of a request |
| `apilot codegen <id> --lang <language>` | Write models and an API call (`dart`, `typescript`, `kotlin`, `swift`) |
| `apilot import <curl\|postman\|openapi> <file>` | Import requests |
| `apilot setup-ai` | Add or restore the Apilot skill for AI assistants |

Common options:

| Option | Commands | Meaning |
|---|---|---|
| `-e, --env <name>` | run, run-all, check, import | Environment to use |
| `-p, --project <id>` | most commands | Pick one project in a repository that has several |
| `--var name=value` | run, run-all, check | Replace a variable for this run (repeatable) |
| `--markdown <file>` | check | Also write a Markdown summary |

Run `apilot <command> --help` for every option. Generated code has [a few dependencies](https://www.npmjs.com/package/@darkmintis/apilot-codegen), such as `zod` for TypeScript.

## Use it in CI

Commit `.apilot/`, including `snapshots/`: that is where the baselines are.

```yaml
# .github/workflows/api.yml
name: API contract
on: [pull_request]

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npx -y @darkmintis/apilot-cli check --env dev --markdown "$GITHUB_STEP_SUMMARY"
        env:
          APILOT_SECRET_authToken: ${{ secrets.API_TOKEN }}
```

To test a preview deployment, replace the base URL for that run:

```bash
apilot check --env dev --var baseUrl=https://pr-42.example.com
```

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Everything passed |
| `1` | A request failed, a response broke its baseline, or the command could not run |
| `2` | `apilot diff` found breaking changes |

## Related

- [Apilot for VS Code and Cursor](https://github.com/Darkmintis/Apilot#install-the-extension) - the editor UI for the same files
- [`@darkmintis/apilot-mcp`](https://www.npmjs.com/package/@darkmintis/apilot-mcp) - the same actions for AI assistants

## License

MIT
