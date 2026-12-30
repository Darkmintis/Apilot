import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace, connectSync, hasSynced, isLinkedHere, syncProject } from "../src/index";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 }); // many real git calls

let server: Server;
let url = "";
let reply: unknown = { id: 1, email: "a@x.test" };

beforeAll(async () => {
  process.env.APILOT_HOME = mkdtempSync(join(tmpdir(), "apilot-home-"));
  server = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply)));
  server.keepAliveTimeout = 0;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/me`;
});
afterAll(() => {
  delete process.env.APILOT_HOME;
  server.close();
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf-8" });
const read = (root: string, rel: string) => readFileSync(join(root, ".apilot", rel), "utf-8");

/** A shared git repository plus a web and an app code repository. */
function company() {
  const base = mkdtempSync(join(tmpdir(), "apilot-sync-"));
  const [shared, web, app] = ["shared.git", "web", "app"].map((n) => join(base, n)) as [string, string, string];
  for (const dir of [shared, web, app]) mkdirSync(dir);
  git(shared, "init", "-q", "--bare");
  for (const dir of [web, app]) git(dir, "init", "-q");
  return { base, shared, web, app };
}

/** The web repository with one endpoint and its baseline, already connected. */
async function connected() {
  const c = company();
  reply = { id: 1, email: "a@x.test" };
  const ws = new Workspace(c.web, { secrets: { get: async () => "TOP-SECRET-VALUE", set: async () => {} } });
  ws.init("web");
  const { id } = ws.saveEndpoint({ collection: "users", name: "me", method: "GET", url, headers: { Authorization: "Bearer {{authToken}}" } });
  await ws.run(id);
  await ws.run(id); // an everyday response
  git(c.web, "add", "-A");
  git(c.web, "commit", "-q", "-m", "init");
  await connectSync(c.web, c.shared);
  await connectSync(c.app, c.shared);
  // Each developer enters their own token; it is never shared.
  const appWs = new Workspace(c.app, { secrets: { get: async () => "APP-DEVS-OWN-TOKEN", set: async () => {} } });
  return { ...c, ws, id, appWs, file: "collections/users/me.yaml" };
}

describe("shared sync", () => {
  it("links two repositories with no third one, and offers the other side the sync", async () => {
    const { base, web, shared: appRemote } = company();
    // The app repository as it is on the server, with its code on a branch.
    const seed = join(base, "seed");
    mkdirSync(seed);
    git(seed, "init", "-q");
    writeFileSync(join(seed, "main.dart"), "void main() {}\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "app code");
    git(seed, "push", "-q", appRemote, "HEAD:refs/heads/main");

    reply = { id: 1 };
    const ws = new Workspace(web);
    ws.init("web");
    const { id } = ws.saveEndpoint({ collection: "users", name: "me", method: "GET", url });
    await connectSync(web, appRemote); // the web developer pastes the app repository's address

    const app = join(base, "app-clone");
    git(base, "clone", "-q", appRemote, app);
    expect(await isLinkedHere(app)).toBe(true);
    expect(await isLinkedHere(seed)).toBe(false);
    await connectSync(app, "origin"); // what "Turn On Sync" does
    expect(await isLinkedHere(app)).toBe(false);
    expect(read(app, "apilot.yaml")).toContain("sync: origin");

    const appWs = new Workspace(app);
    appWs.saveEndpoint({ ...appWs.endpoint(id).definition, id, name: "Me from app" });
    await syncProject(app);
    await syncProject(web);
    expect(ws.endpoint(id).definition.name).toBe("Me from app");
    // The app's own code branch is untouched, and CI is told to ignore the other one.
    expect(git(appRemote, "log", "--format=%s", "main").trim()).toBe("app code");
    expect(git(appRemote, "log", "-1", "--format=%s", "apilot-sync")).toContain("[skip ci]");
  });

  it("gives the other repository the endpoints and accepted responses, and nothing else", async () => {
    const { shared, web, app, appWs, id, file } = await connected();
    expect(read(app, file)).toBe(read(web, file));
    if (process.platform === "win32") expect(hasSynced(web.toUpperCase())).toBe(true);
    expect(appWs.snapshots(id)).toMatchObject([{ baseline: true }]);
    expect(git(shared, "log", "-p", "apilot-sync")).not.toContain("TOP-SECRET-VALUE");
    // The code repository keeps only the address; the rest is no longer committed there.
    expect(git(web, "ls-files", ".apilot").split("\n").filter(Boolean)).toEqual([".apilot/.gitignore", ".apilot/apilot.yaml"]);
    expect(git(app, "status", "--porcelain", "-uall")).not.toContain("collections");

    // Impact now searches the repository the developer is working in.
    mkdirSync(join(app, "lib"));
    writeFileSync(join(app, "lib", "user.dart"), "final email = user.email;\n");
    reply = { id: 1 };
    const run = await appWs.run(id);
    expect(run.diff?.breaking).toBe(true);
    expect(appWs.impact(id, run.diff).matches).toMatchObject([{ file: "lib/user.dart" }]);
  });

  it("carries changes both ways, and the last to sync wins the same line", async () => {
    const { web, app, id, ws, appWs } = await connected();
    appWs.saveEndpoint({ ...appWs.endpoint(id).definition, id, name: "Me from app" });
    await syncProject(app);
    expect((await syncProject(web)).received).toContain("collections/users/me.yaml");
    expect(ws.endpoint(id).definition.name).toBe("Me from app");

    ws.saveEndpoint({ ...ws.endpoint(id).definition, id, name: "web wrote this" });
    appWs.saveEndpoint({ ...appWs.endpoint(id).definition, id, name: "app wrote this" });
    await syncProject(web);
    await syncProject(app);
    await syncProject(web);
    expect(ws.endpoint(id).definition.name).toBe("app wrote this");
    expect(appWs.endpoint(id).definition.name).toBe("app wrote this");
  });

  it("keeps both responses when two people accept at the same time", async () => {
    const { web, app, id, ws, appWs } = await connected();
    reply = { id: 1 };
    await ws.run(id);
    ws.setBaseline(id);
    reply = { id: 1, email: null };
    await appWs.run(id);
    appWs.setBaseline(id);
    await syncProject(web);
    await syncProject(app);
    await syncProject(web);
    const marker = `snapshots/${id}/accepted`;
    expect(read(web, marker)).toBe(read(app, marker));
    expect(read(web, marker)).not.toMatch(/^[<=>]{7}/m);
    writeFileSync(join(web, ".apilot", "collections", ".DS_Store"), "junk");
    await syncProject(web);
    await syncProject(app);
    expect(existsSync(join(app, ".apilot", "collections", ".DS_Store"))).toBe(false);
  });

  it("puts back files that just went missing, and deletes only what Apilot deleted", async () => {
    const { web, app, id, ws, appWs, file } = await connected();
    rmSync(join(web, ".apilot", "collections"), { recursive: true });
    rmSync(join(web, ".apilot", "snapshots"), { recursive: true });
    await syncProject(web);
    await syncProject(app);
    expect(existsSync(join(web, ".apilot", file))).toBe(true);
    expect(existsSync(join(app, ".apilot", file))).toBe(true);
    expect(ws.snapshots(id).some((s) => s.baseline)).toBe(true);

    ws.deleteEndpoint(id);
    await syncProject(web);
    await syncProject(app);
    expect(appWs.registry().endpoints.map((e) => e.id)).not.toContain(id);
  });

  it("keeps an edited endpoint that someone else deleted, without getting stuck", async () => {
    const { web, app, id, ws, appWs, file } = await connected();
    ws.deleteEndpoint(id);
    appWs.saveEndpoint({ ...appWs.endpoint(id).definition, id, name: "still wanted" });
    await syncProject(web);
    await syncProject(app);
    await syncProject(web);
    expect(read(web, file)).toContain("still wanted");
    expect(read(app, file)).toContain("still wanted");
  });

  it("restores a fresh clone, and leaves the local environment alone", async () => {
    const { web, app, shared, file } = await connected();
    writeFileSync(join(web, ".apilot", "environments", "local.yaml"), "name: local\nvariables: {}\n");
    await syncProject(web);
    await syncProject(app);
    expect(existsSync(join(app, ".apilot", "environments", "local.yaml"))).toBe(false);
    expect(git(shared, "ls-tree", "-r", "--name-only", "apilot-sync")).not.toContain("local.yaml");

    rmSync(join(web, ".apilot", "collections"), { recursive: true });
    rmSync(join(web, ".apilot", ".local"), { recursive: true, force: true });
    await syncProject(web);
    expect(existsSync(join(web, ".apilot", file))).toBe(true);
  });

  it("pauses on a branch that still commits the shared folders", async () => {
    const { web, file } = await connected();
    git(web, "add", "-f", `.apilot/${file}`);
    await expect(syncProject(web)).rejects.toThrow(/sync is paused/);
  });

  it("reads a folder path from the project, and works in a repository with no .apilot yet", async () => {
    const { web, app, id } = await connected();
    await connectSync(app, "../shared.git");
    await syncProject(app);
    expect(new Workspace(app).endpoint(id).definition.name).toBe("me");
    expect(existsSync(join(web, ".apilot", "apilot.yaml"))).toBe(true);
  });

  it("changes nothing when the address cannot be reached", async () => {
    const { base, web } = company();
    new Workspace(web).init("web");
    const before = read(web, "apilot.yaml");
    await expect(connectSync(web, join(base, "nowhere.git"))).rejects.toThrow();
    expect(read(web, "apilot.yaml")).toBe(before);
    await expect(connectSync(web, "--upload-pack=x")).rejects.toThrow(/not a git address/);
  });
});
