# @darkmintis/apilot-skill

The instructions that teach an AI assistant to use [Apilot](https://github.com/Darkmintis/Apilot), and the small library that adds them to a project.

You normally do not install this yourself. The VS Code extension adds the skill automatically, and `apilot setup-ai` from [`@darkmintis/apilot-cli`](https://www.npmjs.com/package/@darkmintis/apilot-cli) adds or restores it.

## Where the skill goes

| File | For |
|---|---|
| `.agents/skills/apilot/SKILL.md` | Assistants that read the shared `.agents/` folder, such as Cursor, Copilot and Codex |
| `.claude/skills/apilot/SKILL.md` | Projects that use Claude Code |

A file you delete stays deleted. `.apilot/ai.json` remembers what was added; commit it so your team gets the same behaviour. To keep your own version of a skill file, delete its "managed by Apilot" comment line.

## Use it from code

```bash
npm install @darkmintis/apilot-skill
```

```js
import { writeAiFiles, removeAiFiles } from "@darkmintis/apilot-skill";

writeAiFiles("./my-project"); // returns the files it wrote
writeAiFiles("./my-project", { restore: true }); // also bring back deleted ones
removeAiFiles("./my-project"); // remove them and keep them removed
```

## License

MIT
