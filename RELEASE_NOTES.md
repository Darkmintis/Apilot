Apilot 0.3.0

- Auto-login: add `login:` to `_folder.yaml` and Apilot signs in when a token is missing or expired
- Mock server: serve your endpoints to phones and emulators on your local network
- Daily check: an optional once-a-day alert when an API response breaks
- The AI skill now lives in `.agents/skills/` (plus `.claude/` for Claude Code) and stays deleted if you delete it
- Security fix: a captured token reused in a later request could be saved unredacted. Check your committed `.apilot/snapshots/` and rotate any token you find there
- Fixed deleting a saved response when two projects share an endpoint id
