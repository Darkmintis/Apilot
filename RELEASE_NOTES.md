Apilot 0.3.0

- Credentials: paste your token in the Auth tab and it goes to your OS keychain, not into files
- Mock server: one click to serve your endpoints to phones and emulators
- Several projects: open the parent folder and every app shows up, ready to use
- Auto-login: add `login:` to `_folder.yaml` and Apilot signs in when a token is missing or expired
- Daily check: an optional once-a-day alert when an API response breaks
- CI: `apilot check --var baseUrl=…` tests a preview deployment
- New projects get the AI skill in `.agents/skills/`, or `.claude/skills/` for Claude Code. Delete it and it stays deleted
- Security fixes: tokens could end up unredacted in saved responses, version history, imported files or errors. Check your committed `.apilot/` folder and rotate any token you find there
- Many fixes for imports, code generation, multi-project workspaces and the Dart capture plugin

Changed: generated models now keep date-only fields as strings and no longer turn free text into enums
