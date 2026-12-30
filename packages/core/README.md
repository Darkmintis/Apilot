# @darkmintis/apilot-core

The library behind [Apilot](https://github.com/Darkmintis/Apilot): the `.apilot/` file format, the request runner, response snapshots, the breaking-change differ, schema inference, importers, redaction and a mock server. The CLI, the MCP server and the VS Code extension are all built on it. It has no editor dependencies.

To use Apilot from a terminal, install [`@darkmintis/apilot-cli`](https://www.npmjs.com/package/@darkmintis/apilot-cli) instead.

## Install

Needs Node.js 20 or newer. ES modules only.

```bash
npm install @darkmintis/apilot-core
```

## Example

```js
import { Workspace } from "@darkmintis/apilot-core";

const ws = new Workspace("./my-project");
ws.init("shop"); // creates .apilot/, leaves existing files alone
await ws.setVariable("dev", "baseUrl", "text", "https://api.example.com");

const { id } = ws.saveEndpoint({
  collection: "orders",
  name: "List",
  method: "GET",
  url: "{{baseUrl}}/orders",
});

const run = await ws.run(id, "dev");
console.log(run.snapshot.status, run.snapshot.passed);

// The first successful response becomes the baseline. Later runs are compared with it.
const next = await ws.run(id, "dev");
for (const change of next.diff?.changes ?? []) {
  console.log(change.level, change.path, change.description);
}
```

## Secrets

Secret values are not stored in the project. By default they come from `APILOT_SECRET_<name>` environment variables. Pass your own provider to read them from somewhere else:

```js
const ws = new Workspace("./my-project", {
  secrets: {
    get: async (env, name) => myVault.read(`${env}/${name}`),
  },
});
```

Everything written to disk is redacted first.

## Several projects

```js
import { ProjectHub, runAcross } from "@darkmintis/apilot-core";

const hub = ProjectHub.forRoot("./monorepo"); // finds every .apilot/ up to 4 levels deep
const { passed, failed, breaking, errors } = await runAcross(hub, { env: "dev" });
```

## What is in it

| Export | Purpose |
|---|---|
| `Workspace` | One project: requests, environments, runs, baselines, history, impact report |
| `ProjectHub`, `discoverProjects`, `runAcross` | Several projects together |
| `Differ`, `SchemaBuilder`, `inferSchema` | Response schemas and breaking changes |
| `importSpec` | cURL, Postman v2 and OpenAPI import |
| `Redactor` | Mask tokens, passwords and known secret values |
| `startMockServer` | Serve `mock:` blocks or saved responses over HTTP |
| `parseEndpointFile`, `parseEnvironmentFile`, `interpolate` | The file format |

## License

MIT
