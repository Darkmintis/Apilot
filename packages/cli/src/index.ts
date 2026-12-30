#!/usr/bin/env node
/**
 * Apilot CLI - for CI and scripts. Same Workspace as the editor panel and
 * the MCP server; secrets come from APILOT_SECRET_<name> environment variables.
 *
 * A folder can hold several Apilot projects. Every command accepts
 * `--project <id>` to pick one; without it the endpoint id is looked up
 * across all of them.
 */

import { Command } from "commander";
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { ProjectHub, Workspace, connectSync, importSpec, isLinkedHere, referencedVars, runAcross, syncProject, syncUrl, type AcrossResult, type DiffResult, type ImportSource, type ProjectEntry, type SyncResult } from "@darkmintis/apilot-core";
import { LANGUAGES, generate, writeGenerated } from "@darkmintis/apilot-codegen";
import { writeAiFiles } from "@darkmintis/apilot-skill";

function findRoot(): string {
  const fromEnv = process.env.APILOT_PROJECT_ROOT;
  if (fromEnv) return fromEnv;
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".apilot", "apilot.yaml"))) return dir;
    if (dirname(dir) === dir) return process.cwd();
  }
}

const root = findRoot();
let hub = ProjectHub.forRoot(root);
const { version } = createRequire(import.meta.url)("../package.json") as { version: string };
const program = new Command();

program.name("apilot").description("Run, diff, version, and generate code from your API endpoints.").version(version);

const icon = (level: string) => (level === "breaking" ? "✗" : level === "warning" ? "⚠" : level === "nonBreaking" ? "+" : "·");

function printDiff(diff: DiffResult): void {
  const { breaking, warning, nonBreaking, info } = diff.summary;
  console.log(`  ${breaking} breaking, ${warning} warning, ${nonBreaking} non-breaking, ${info} info`);
  for (const c of diff.changes) console.log(`  ${icon(c.level)} ${c.path} - ${c.description}`);
  if (diff.breaking) console.log(`  If this is expected: apilot baseline ${diff.endpointId}`);
}

/** The project a command applies to. */
function projectOf(opts: { project?: string }): ProjectEntry {
  return opts.project ? hub.project(opts.project) : hub.defaultProject();
}

/** The endpoint a command applies to, and the project that owns it. */
function endpointOf(id: string, opts: { project?: string }): { project: ProjectEntry; ws: Workspace; endpointId: string } {
  const r = hub.resolveEndpoint(id, opts.project);
  return { project: r.project, ws: r.ws, endpointId: r.endpointId };
}

/** Every project that has an `.apilot` folder. */
function initialized(): ProjectEntry[] {
  return hub.projects.filter((p) => p.hasApilot);
}

const synced = (id: string, r: SyncResult) => console.log(`✓ Synced ${id}: ${r.received.length} file(s) received, ${r.sent.length} sent`);

const unreachable = new Set<string>();

/** Shared projects stay current. Being offline must not stop the command. */
async function autoSync(): Promise<void> {
  for (const p of initialized()) {
    if (!syncUrl(p.root) || unreachable.has(p.root)) continue;
    await syncProject(p.root).catch((err: Error) => {
      unreachable.add(p.root);
      console.error(`⚠ Could not sync ${p.id}, using the local files: ${err.message}`);
    });
  }
}

const collect = (value: string, all: string[]) => [...all, value];
const VAR_HELP = "replace a variable for this run, e.g. baseUrl=https://preview.example.com (repeatable)";

/** Every variable name an environment declares or an endpoint uses. */
function knownVariables(): Set<string> {
  const names = new Set<string>();
  const attempt = (read: () => string[]) => {
    try {
      for (const n of read()) names.add(n);
    } catch {
      /* a broken file is reported when it is run */
    }
  };
  for (const project of initialized()) {
    const ws = hub.workspace(project.id);
    const reg = ws.registry();
    for (const e of reg.environments) attempt(() => Object.keys(ws.environment(e.name).variables));
    for (const e of reg.endpoints) attempt(() => referencedVars(JSON.stringify(ws.endpoint(e.id).definition)));
  }
  return names;
}

/** `--var name=value` replaces environment variables for this run only. */
function useVariables(pairs: string[]): void {
  if (!pairs.length) return;
  const variables: Record<string, string> = {};
  const known = knownVariables();
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq < 1) throw new Error("--var needs name=value."); // not echoed: it may be a secret
    const name = pair.slice(0, eq);
    // A typo would quietly run against the server named in the environment file.
    if (!known.has(name)) throw new Error(`--var ${name}: nothing uses that variable. Known: ${[...known].join(", ") || "none"}.`);
    variables[name] = pair.slice(eq + 1);
  }
  hub = ProjectHub.forRoot(root, { variables });
}

/** Run across projects and refuse to call "nothing ran" a success. */
async function runEverything(collectionId: string | undefined, opts: { env?: string; project?: string }): Promise<AcrossResult> {
  const r = await runAcross(hub, { collectionId, env: opts.env, project: opts.project });
  if (!r.results.length && !r.errors.length) throw new Error("No endpoints to run.");
  return r;
}

const mark = (x: AcrossResult["results"][number]) => (x.error || !x.passed ? "✗" : x.breaking ? "⚠" : "✓");

function action<A extends unknown[]>(fn: (...args: A) => Promise<void> | void, needsProject = true) {
  return async (...args: A) => {
    try {
      if (needsProject && !hub.exists()) throw new Error("No .apilot/ project found. Run `apilot init` first.");
      await fn(...args);
    } catch (err) {
      console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
      // Not process.exit(): Node on Windows aborts when sockets are still closing.
      process.exitCode = 1;
    }
  };
}

program
  .command("init")
  .description("Create a starter .apilot/ folder")
  .option("-n, --name <name>", "project name")
  .option("-p, --project <id>", "project id (defaults to the first folder without Apilot)")
  .action(action((opts: { name?: string; project?: string }) => {
    const r = hub.initProject(opts.name ?? "my-api", opts.project);
    console.log(`✓ Apilot project ready at ${r.initialized}`);
  }, false));

program
  .command("setup-ai")
  .description("Add (or restore) the Apilot skill for AI assistants (the editor extension adds it automatically)")
  .action(action(() => {
    const projectRoot = hub.defaultProject().root;
    const written = writeAiFiles(projectRoot, { restore: true });
    console.log(written.length ? written.map((f) => `✓ ${f}`).join("\n") : "✓ AI skill files already up to date");
    console.log(`\nMCP server (for clients without the extension):\n  command: npx\n  args: ["-y", "@darkmintis/apilot-mcp"]\n  env: ${JSON.stringify({ APILOT_PROJECT_ROOT: projectRoot })}`);
  }));

program
  .command("list")
  .description("List endpoints")
  .option("-p, --project <id>", "only this project")
  .action(action((opts: { project?: string }) => {
    const rows = hub.listEndpoints(opts.project);
    if (rows.length && hub.projects.length > 1) {
      console.log(`${"METHOD".padEnd(7)} ${"ENDPOINT".padEnd(32)} ${"PROJECT".padEnd(20)} URL`);
    }
    for (const { project, endpoint } of rows) {
      console.log(
        `${endpoint.method.padEnd(7)} ${endpoint.id.padEnd(32)} ${(hub.projects.length > 1 ? project.id.padEnd(20) : "")}${endpoint.url}`
      );
    }
  }));

program
  .command("run <endpointId>")
  .description("Run one endpoint and save the (redacted) response")
  .option("-e, --env <name>", "environment")
  .option("-p, --project <id>", "project id")
  .option("--var <name=value>", VAR_HELP, collect, [])
  .action(action(async (id: string, opts: { env?: string; project?: string; var: string[] }) => {
    useVariables(opts.var);
    const { ws, endpointId } = endpointOf(id, opts);
    const r = await ws.run(endpointId, opts.env);
    const s = r.snapshot;
    console.log(`${s.passed ? "✓" : "✗"} ${s.request.method} ${s.request.url} → ${s.status} (${s.timeMs} ms)`);
    for (const f of s.failures) console.log(`  ✗ ${f.message}`);
    console.log(typeof s.body === "string" ? s.body : JSON.stringify(s.body, null, 2));
    if (r.diff?.changes.length) {
      console.log(`\nChanges vs baseline:`);
      printDiff(r.diff);
    }
    if (!s.passed || r.diff?.breaking) process.exitCode = 1;
  }));

program
  .command("run-all [collectionId]")
  .description("Run every endpoint (or one collection) in order, across every project")
  .option("-e, --env <name>", "environment")
  .option("-p, --project <id>", "only this project")
  .option("--var <name=value>", VAR_HELP, collect, [])
  .action(action(async (collectionId: string | undefined, opts: { env?: string; project?: string; var: string[] }) => {
    useVariables(opts.var);
    const r = await runEverything(collectionId, opts);
    const multi = initialized().length > 1;
    for (const x of r.results) {
      const label = multi ? `${x.endpointId} [${x.project}]` : x.endpointId;
      console.log(`  ${mark(x)} ${label.padEnd(40)} ${x.error ?? `${x.status} (${x.timeMs} ms)${x.breaking ? " - breaking changes" : ""}`}`);
      for (const f of x.failures ?? []) console.log(`      ${f.message}`);
    }
    for (const e of r.errors) console.log(`  ✗ ${e.project}: ${e.error}`);
    console.log(`\n${r.passed} passed, ${r.failed} failed, ${r.breaking} with breaking changes`);
    if (r.failed || r.breaking) process.exitCode = 1;
  }));

program
  .command("sync [address]")
  .description("Link another repository (give its address once) so both keep the same endpoints")
  .action(action(async (address?: string) => {
    if (address) {
      const r = await connectSync(root, address);
      synced("this project", r);
      console.log(`Commit ${r.untracked ? "the changes under .apilot" : ".apilot/apilot.yaml and .apilot/.gitignore"} so your team gets it.`);
      return;
    }
    if (await isLinkedHere(root)) return synced("this project", await connectSync(root, "origin"));
    const shared = initialized().filter((p) => syncUrl(p.root));
    if (!shared.length) throw new Error("Nothing is linked yet. Run: apilot sync <the other repository's address>");
    for (const p of shared) synced(p.id, await syncProject(p.root, { interactive: true }));
  }, false));

program.hook("preAction", async (_, command) => {
  if (command.name() !== "sync") await autoSync();
});
// Publish after commands that change something. Not after "check": CI only reads.
program.hook("postAction", async (_, command) => {
  if (["run", "run-all", "baseline", "import"].includes(command.name())) await autoSync();
});

program
  .command("diff <endpointId>")
  .description("Compare responses (default: baseline → latest)")
  .option("--from <snapshotId>")
  .option("--to <snapshotId>")
  .option("-p, --project <id>", "project id")
  .action(action((id: string, opts: { from?: string; to?: string; project?: string }) => {
    const { ws, endpointId } = endpointOf(id, opts);
    const diff = ws.diff(endpointId, opts.from, opts.to);
    console.log(`Diff ${endpointId}: ${diff.fromId} → ${diff.toId}`);
    printDiff(diff);
    const { matches } = ws.impact(endpointId, diff);
    if (matches.length) {
      console.log(`\nCode using changed fields:`);
      for (const m of matches) console.log(`  ${m.file}:${m.line}  [${m.field}]  ${m.text}`);
    }
    if (diff.breaking) process.exitCode = 2;
  }));

program
  .command("baseline <endpointId> [snapshotId]")
  .description("Accept a response (default: latest) as the baseline")
  .option("-p, --project <id>", "project id")
  .action(action((id: string, snapshotId: string | undefined, opts: { project?: string }) => {
    const { ws, endpointId } = endpointOf(id, opts);
    console.log(`✓ Baseline for ${endpointId} is now ${ws.setBaseline(endpointId, snapshotId)}`);
  }));

program
  .command("history <endpointId>")
  .description("Show the version history of an endpoint's request")
  .option("-p, --project <id>", "project id")
  .action(action((id: string, opts: { project?: string }) => {
    const { ws, endpointId } = endpointOf(id, opts);
    for (const r of ws.revisions(endpointId)) console.log(`  v${r.revision}  ${r.timestamp.slice(0, 19).replace("T", " ")}  ${r.label ? `[${r.label}] ` : ""}${r.summary}`);
  }));

program
  .command("codegen <endpointId>")
  .description(`Generate models + API call (${LANGUAGES.join(" | ")})`)
  .option("-l, --lang <language>", "target language", "dart")
  .option("-o, --out <dir>", "output directory (default: apilot.yaml codegen setting)")
  .option("--flavor <flavor>", "dart: freezed | plain")
  .option("-p, --project <id>", "project id")
  .action(action((id: string, opts: { lang: string; out?: string; flavor?: string; project?: string }) => {
    const { ws, endpointId } = endpointOf(id, opts);
    // A folder typed with --out may be anywhere; one from apilot.yaml stays in the repo.
    const files = generate(ws, endpointId, opts.lang, { outDir: opts.out, flavor: opts.flavor });
    const r = writeGenerated(ws.root, files, { allowOutside: opts.out !== undefined });
    for (const f of r.written) console.log(`✓ wrote ${f}`);
    for (const f of r.unchanged) console.log(`· unchanged ${f}`);
    for (const f of r.skipped) console.log(`⚠ skipped ${f} (hand-written file - no Apilot header)`);
  }));

program
  .command("import <source> <file>")
  .description("Import endpoints: source = curl | postman | openapi")
  .option("-c, --collection <name>", "target collection")
  .option("-e, --env <name>", "environment for imported variables")
  .option("-p, --project <id>", "target project")
  .action(action(async (source: string, file: string, opts: { collection?: string; env?: string; project?: string }) => {
    if (!["curl", "postman", "openapi"].includes(source)) throw new Error("source must be curl, postman, or openapi");
    const content = file === "-" ? readFileSync(0, "utf-8") : readFileSync(file, "utf-8");
    const project = projectOf(opts);
    const r = await importSpec(hub.workspace(project.id), source as ImportSource, content, opts.collection, opts.env);
    for (const id of r.created) console.log(`✓ ${id}`);
    for (const n of r.notes) console.log(`⚠ ${n}`);
  }));

program
  .command("check")
  .description("CI: run everything; fail on errors or breaking changes vs baseline")
  .option("-e, --env <name>", "environment")
  .option("-p, --project <id>", "only this project")
  .option("--var <name=value>", VAR_HELP, collect, [])
  .option("--markdown <file>", "also write a Markdown summary (e.g. $GITHUB_STEP_SUMMARY)")
  .action(action(async (opts: { env?: string; project?: string; markdown?: string; var: string[] }) => {
    useVariables(opts.var);
    const r = await runEverything(undefined, opts);
    const cell = (text: string) => text.replace(/\s*\r?\n\s*/g, " ").replace(/\|/g, "\\|");
    const rows: string[] = [];
    for (const x of r.results) {
      const failures = (x.failures ?? []).map((f) => f.message);
      console.log(`  ${mark(x)} ${x.endpointId} ${x.error ?? x.status}`);
      for (const f of failures) console.log(`      ${f}`);
      const status = x.error ? `error: ${x.error}` : failures.length ? `${x.status}: ${failures.join("; ")}` : String(x.status);
      rows.push(`| ${mark(x)} | \`${x.endpointId}\` | ${x.project} | ${cell(status)} | ${x.summary ? `${x.summary.breaking} breaking, ${x.summary.warning} warning` : "-"} |`);
      if (x.breaking) printDiff(hub.workspace(x.project).diff(x.endpointId));
    }
    for (const e of r.errors) {
      console.log(`  ✗ ${e.project}: ${e.error}`);
      rows.push(`| ✗ | - | ${e.project} | ${cell(`error: ${e.error}`)} | - |`);
    }
    const ok = r.failed === 0 && r.breaking === 0;
    const md = `## Apilot check - ${ok ? "✅ passed" : "❌ failed"}\n\n${r.passed} passed · ${r.failed} failed · ${r.breaking} breaking\n\n| | Endpoint | Project | Status | Changes vs baseline |\n|---|---|---|---|---|\n${rows.join("\n")}\n`;
    if (opts.markdown) (existsSync(opts.markdown) ? appendFileSync : writeFileSync)(opts.markdown, md);
    console.log(ok ? "\n✅ All checks passed." : "\n❌ Checks failed - errors or breaking changes detected.");
    if (!ok) process.exitCode = 1;
  }));

program.parseAsync();
