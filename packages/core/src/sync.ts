/**
 * Shared sync: the same endpoints, environments and accepted responses in
 * several code repositories, kept on the `apilot-sync` branch of a git
 * repository everyone can reach. There is no server: it is plain git, with each
 * developer's own credentials.
 *
 * Two repositories are linked without a third one: one of them names the other in
 * `sync: <git address>` in `.apilot/apilot.yaml`, and the branch lives there. The
 * repository that holds the branch just says `sync: origin`, and is offered that
 * as soon as the branch shows up in it. That line is all a code repository
 * commits. The git data of the sync lives in the user's home folder, so nothing
 * a cloned repository contains can reconfigure it.
 *
 * Only Apilot's own delete removes something for everyone. A file that is just
 * missing (branch switch, `git clean`, a fresh clone) is put back.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parse, parseDocument, stringify } from "yaml";

const run = promisify(execFile);
const BRANCH = "apilot-sync";
/** An environment with this name is each developer's own and is never shared. */
const PRIVATE = ["environments/local.yaml", "environments/local.yml"];
const IGNORE = `# local-only Apilot state (never commit)
.local/
# shared through "sync:" in apilot.yaml, not through this repository
collections/
environments/
snapshots/
history/
`;

export interface SyncResult {
  /** files that changed here because of the others */
  received: string[];
  /** files of ours that were published */
  sent: string[];
}

export function syncUrl(root: string): string | undefined {
  try {
    const url = (parse(readFileSync(join(root, ".apilot", "apilot.yaml"), "utf-8")) as { sync?: unknown } | null)?.sync;
    return typeof url === "string" && url.trim() ? url.trim() : undefined;
  } catch {
    return undefined;
  }
}

function syncDir(root: string, url: string): string {
  const home = process.env.APILOT_HOME ?? join(homedir(), ".apilot");
  // The editor says "d:\" and a terminal "D:\". One folder must have one sync state, or an old one could overwrite others.
  let folder = resolve(root);
  if (existsSync(folder)) folder = realpathSync.native(folder);
  if (process.platform === "win32") folder = folder.toLowerCase();
  return join(home, "sync", createHash("sha256").update(`${folder}\n${url}`).digest("hex").slice(0, 16));
}

/** Whether this machine has synced this folder before (the editor asks first if not). */
export function hasSynced(root: string): boolean {
  const url = syncUrl(root);
  return !!url && existsSync(join(syncDir(root, url), "HEAD"));
}

/** Note a delete made through Apilot, so that the next sync deletes it for everyone. */
export function recordDeletion(root: string, path: string): void {
  if (!syncUrl(root)) return;
  mkdirSync(join(root, ".apilot", ".local"), { recursive: true });
  appendFileSync(join(root, ".apilot", ".local", "deleted"), path.replace(/\\/g, "/") + "\n");
}

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const readLines = (file: string) => (existsSync(file) ? lines(readFileSync(file, "utf-8")) : []);

/** A token written into the address must not reach an error message. */
const hideCredentials = (text: string) => text.replace(/\/\/[^/@\s]+@/g, "//");

/** `origin` is the project's own repository. A folder path is meant from the project, not from where git happens to run. */
async function address(root: string, url: string): Promise<string> {
  if (url === "origin") return git(root, ["remote", "get-url", "origin"]);
  return existsSync(resolve(root, url)) ? resolve(root, url) : url;
}

/** Someone linked another repository to this one: the branch is already here. No network. */
export async function isLinkedHere(root: string): Promise<boolean> {
  if (syncUrl(root)) return false;
  return git(root, ["rev-parse", "-q", "--verify", `refs/remotes/origin/${BRANCH}`]).then(() => true, () => false);
}

function checkUrl(url: string): void {
  if (url.startsWith("-")) throw new Error(`"${url}" is not a git address.`);
}

async function git(cwd: string, args: string[], interactive = false): Promise<string> {
  // In the background nothing may wait for a password prompt.
  const env = { ...process.env, GIT_EDITOR: "true", ...(!interactive && { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }) };
  try {
    return (await run("git", ["-c", "protocol.ext.allow=never", "-c", "core.quotePath=false", ...args], { cwd, env, timeout: 90_000, maxBuffer: 20_000_000 })).stdout.trim();
  } catch (err) {
    const e = err as Error & { stderr?: string; code?: unknown };
    if (e.code === "ENOENT") throw new Error("Git is needed to sync, and was not found.");
    throw new Error(hideCredentials((e.stderr || e.message).trim()));
  }
}

/** Paths the code repository still commits although they are shared. */
async function committedByCode(root: string): Promise<string> {
  const paths = ["collections", "environments", "snapshots"].map((f) => `.apilot/${f}`);
  return git(root, ["ls-files", "--", ...paths, ...PRIVATE.map((p) => `:(exclude).apilot/${p}`)]).catch(() => "");
}

/** The responses that define what an endpoint is expected to return. Everyday ones stay local. */
function expectedResponses(apilot: string, dir = "snapshots"): string[] {
  const full = join(apilot, dir);
  if (!existsSync(full)) return [];
  const entries = readdirSync(full, { withFileTypes: true });
  const out = entries.filter((e) => e.isDirectory()).flatMap((e) => expectedResponses(apilot, `${dir}/${e.name}`));
  const markers = ["baseline", "accepted"].filter((m) => existsSync(join(full, m)));
  const ids = markers.flatMap((m) => readLines(join(full, m)));
  const responses = entries.filter((e) => e.isFile() && ids.some((id) => e.name.endsWith(`.${id}.json`))).map((e) => e.name);
  return [...out, ...[...markers, ...responses].map((n) => `${dir}/${n}`)];
}

const running = new Map<string, Promise<unknown>>();

/** Fetch what the others changed and publish what changed here. */
export async function syncProject(root: string, opts: { interactive?: boolean } = {}): Promise<SyncResult> {
  // One at a time: two syncs of one folder would fight over git's lock.
  const next = (running.get(root) ?? Promise.resolve()).catch(() => {}).then(() => sync(root, opts.interactive));
  running.set(root, next);
  return next;
}

async function sync(root: string, interactive?: boolean): Promise<SyncResult> {
  const url = syncUrl(root);
  if (!url) throw new Error('This project is not shared: there is no "sync:" address in .apilot/apilot.yaml.');
  checkUrl(url);
  if (await committedByCode(root)) {
    throw new Error("This branch still commits the shared .apilot folders, so sync is paused. Run: git rm -r --cached .apilot/collections .apilot/environments .apilot/snapshots - then commit.");
  }
  const apilot = join(root, ".apilot");
  const dir = syncDir(root, url);
  mkdirSync(apilot, { recursive: true });
  const remoteAddress = await address(root, url);
  const repo = (...args: string[]) => git(apilot, ["--git-dir", dir, "--work-tree", apilot, ...args], interactive);
  const has = (ref: string) => repo("rev-parse", "-q", "--verify", ref).then(() => true, () => false);
  const tracked = (path: string) => repo("ls-files", "--", path).then(Boolean);

  // Keyed on the remote, which is set last: a setup that was interrupted runs again.
  const remoteUrl = await repo("config", "remote.origin.url").catch(() => "");
  if (!remoteUrl) {
    mkdirSync(dir, { recursive: true });
    await repo("init", "-q");
    writeFileSync(join(dir, "info", "exclude"), ".local/\n");
    writeFileSync(join(dir, "info", "attributes"), "accepted merge=union\n"); // two accepts at once both count
    const settings = [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["core.hooksPath", join(dir, "hooks")]];
    if (!(await repo("config", "user.email").catch(() => ""))) settings.push(["user.name", "Apilot"], ["user.email", "apilot@localhost"]);
    for (const [key, value] of settings) await repo("config", key!, value!);
    await repo("remote", "add", "origin", remoteAddress);
  } else if (remoteUrl !== remoteAddress) {
    await repo("remote", "set-url", "origin", remoteAddress);
  }
  if (existsSync(join(dir, "rebase-merge"))) await repo("rebase", "--abort"); // a sync that was killed

  const remoteRef = `refs/remotes/origin/${BRANCH}`;
  const deletedFile = join(apilot, ".local", "deleted");
  const sent = new Set<string>();
  const received = new Set<string>();
  const handled = new Set<string>();

  for (let attempt = 1; ; attempt++) {
    await repo("fetch", "-q", "--prune", "origin");
    const remote = await has(remoteRef);

    if (!(await has("HEAD"))) {
      // Joining: what is shared wins. Keep a copy of anything it replaces.
      if (remote) {
        for (const f of ["collections", "environments", "snapshots"]) {
          if (existsSync(join(apilot, f))) cpSync(join(apilot, f), join(apilot, ".local", "before-sync", f), { recursive: true });
        }
        await repo("checkout", "-q", "-f", "-B", BRANCH, remoteRef);
        (await repo("ls-files")).split("\n").filter(Boolean).forEach((f) => received.add(f));
      } else {
        await repo("symbolic-ref", "HEAD", `refs/heads/${BRANCH}`);
      }
    }

    // Put back what is missing, unless Apilot deleted it.
    const deleted = readLines(deletedFile);
    deleted.forEach((d) => handled.add(d));
    const missing = lines(await repo("ls-files", "--deleted")).filter((f) => !deleted.some((d) => f === d || f.startsWith(`${d}/`)));
    if (missing.length) await repo("checkout", "-q", "--", ...missing);

    for (const folder of ["collections", "environments"]) {
      if (existsSync(join(apilot, folder)) || (await tracked(folder))) {
        await repo("add", "-A", "-f", "--", folder, ":(exclude,glob)**/.*", ...PRIVATE.map((p) => `:(exclude)${p}`));
      }
    }
    if (await tracked("snapshots")) await repo("add", "-u", "--", "snapshots");
    const expected = expectedResponses(apilot);
    if (expected.length) await repo("add", "-f", "--", ...expected);
    const staged = lines(await repo("diff", "--cached", "--name-only"));
    // The branch holds no code, so CI in that repository must not try to build it.
    if (staged.length || !(await has("HEAD"))) await repo("commit", "-q", "--allow-empty", "-m", "apilot sync [skip ci]");
    staged.forEach((f) => sent.add(f));

    if (remote) {
      const before = await repo("rev-parse", "HEAD");
      await rebase(repo, dir, remoteRef);
      lines(await repo("diff", "--name-only", before, "HEAD")).forEach((f) => received.add(f));
    }

    if (remote && (await repo("rev-parse", "HEAD")) === (await repo("rev-parse", remoteRef))) break;
    try {
      await repo("push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
      break;
    } catch (err) {
      if (attempt >= 3) throw err; // someone else kept pushing, or no write access
    }
  }
  const later = readLines(deletedFile).filter((d) => !handled.has(d)); // deleted while this ran
  if (later.length) writeFileSync(deletedFile, later.join("\n") + "\n");
  else rmSync(deletedFile, { force: true });
  return { received: [...received], sent: [...sent] };
}

/** Replay our changes on top of the others'. Where both changed the same lines, ours win. */
async function rebase(repo: (...args: string[]) => Promise<string>, dir: string, onto: string): Promise<void> {
  let step = ["rebase", "-q", "-X", "theirs", onto]; // "theirs" is the commit being replayed: ours
  for (let i = 0; i < 20; i++) {
    try {
      await repo(...step);
      return;
    } catch (err) {
      // One side edited what the other deleted: keep the edited file.
      const unmerged = existsSync(join(dir, "rebase-merge")) ? lines(await repo("diff", "--name-only", "--diff-filter=U")) : [];
      if (!unmerged.length) {
        await repo("rebase", "--abort").catch(() => {});
        throw err;
      }
      await repo("add", "-A", "-f", "--", ...unmerged);
      step = ["rebase", "--continue"];
    }
  }
  await repo("rebase", "--abort");
  throw new Error("Could not combine your changes with the shared ones.");
}

/**
 * Share this folder through a git address: write it to apilot.yaml, stop the
 * code repository committing what is now shared, and sync.
 */
export async function connectSync(root: string, url: string): Promise<SyncResult & { untracked: boolean }> {
  url = url.trim();
  checkUrl(url);
  mkdirSync(root, { recursive: true });
  await git(root, ["ls-remote", await address(root, url)], true); // fail here, before anything is changed

  const apilot = join(root, ".apilot");
  const file = join(apilot, "apilot.yaml");
  mkdirSync(apilot, { recursive: true });
  if (existsSync(file)) {
    const doc = parseDocument(readFileSync(file, "utf-8"));
    doc.set("sync", url);
    writeFileSync(file, doc.toString());
  } else {
    writeFileSync(file, stringify({ name: basename(resolve(root)), defaultEnvironment: "dev", sync: url }));
  }
  writeFileSync(join(apilot, ".gitignore"), IGNORE);

  const untracked = !!(await committedByCode(root));
  if (untracked) {
    const paths = ["collections", "environments", "snapshots", "history"].map((f) => `.apilot/${f}`);
    await git(root, ["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ...paths]); // --cached: files stay
  }
  return { ...(await syncProject(root, { interactive: true })), untracked };
}
