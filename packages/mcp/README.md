# @darkmintis/apilot-mcp

[Model Context Protocol](https://modelcontextprotocol.io) server for [Apilot](https://github.com/Darkmintis/Apilot). It gives an AI assistant your project's real API: the requests, the latest responses, what changed, and models generated from them. The assistant never sees your secrets.

## Set up

Needs Node.js 20 or newer. In Claude Code:

```bash
claude mcp add apilot -- npx -y @darkmintis/apilot-mcp
```

For clients configured with JSON (Claude Desktop, Cursor and others):

```json
{
  "mcpServers": {
    "apilot": {
      "command": "npx",
      "args": ["-y", "@darkmintis/apilot-mcp"],
      "env": {
        "APILOT_PROJECT_ROOT": "/absolute/path/to/your/project"
      }
    }
  }
}
```

With the [Apilot extension](https://github.com/Darkmintis/Apilot#install-the-extension), the assistant built into Cursor or VS Code (1.101 or newer) gets these tools automatically. Other assistants, such as Claude Code, need the setup above.

## Which project it uses

`APILOT_PROJECT_ROOT` if set, otherwise the nearest parent of the working directory that contains `.apilot/apilot.yaml`. A folder with several Apilot projects works too: every endpoint tool takes an optional `project`.

No project yet? Ask the assistant to run `init_project`.

## Secrets

Secret values never reach the assistant. Saved responses are redacted, and tools report only whether a secret is set.

- **On its own**, the server reads `APILOT_SECRET_<name>` environment variables.
- **With the extension open**, calls go through it, so requests use the secrets in your OS keychain and the panel updates as the assistant works.

## Tools

| Tool | What it does |
|---|---|
| `list_endpoints` | Projects, collections, endpoints and environments |
| `get_endpoint` | A request and its latest real response |
| `add_endpoint`, `update_endpoint`, `delete_endpoint` | Edit requests |
| `run_endpoint`, `run_collection` | Send real requests and compare with the baseline |
| `diff_endpoint` | Changes labelled breaking, warning or safe |
| `impact_report` | Code that uses the fields that changed |
| `list_snapshots`, `get_snapshot`, `set_baseline`, `delete_snapshot` | Saved responses |
| `list_revisions`, `diff_revisions`, `restore_revision` | Versions of a request |
| `get_schema` | Response types learned from real data |
| `generate_code` | Typed models in Dart, TypeScript, Kotlin or Swift |
| `import_spec` | Import cURL, Postman v2 or OpenAPI |
| `list_variables`, `set_variable`, `delete_variable`, `create_environment` | Environments |
| `init_project` | Create a starter `.apilot/` folder |

The assistant can change your files and send real requests, including `POST` and `DELETE`. Point it at a development environment.

## Use the tools from code

```js
import { ProjectHub } from "@darkmintis/apilot-core";
import { callTool } from "@darkmintis/apilot-mcp/tools";

const hub = ProjectHub.forRoot(process.cwd());
console.log(await callTool(hub, "list_endpoints"));
```

## License

MIT
