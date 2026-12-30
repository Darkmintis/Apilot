import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectHub, Redactor, Workspace, matchRoute, mockReply, runAcross, type SecretProvider } from "../src/index";

const SECRET = 'FAKEsk+live/Ab"C\\123==';
let server: Server;
let H = "";
let seen: { url: string; headers: Record<string, unknown>; body: string }[] = [];
let reply: unknown = { ok: true };

vi.setConfig({ testTimeout: 20_000 }); // real files and sockets

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url!, headers: req.headers, body });
      if (req.url === "/login") return res.writeHead(200, { "content-type": "application/json" }).end('{"access_token":"captured-TOKEN-98765"}');
      if (req.url!.startsWith("/echo")) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: req.url, body }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  // A slow machine must not turn an idle connection into ECONNRESET in the next test.
  server.keepAliveTimeout = 0;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  H = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  seen = [];
  reply = { ok: true };
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "apilot-engine-"));
  const vault = new Map<string, string>([["dev:pw", SECRET]]);
  const secrets: SecretProvider = {
    get: async (env, name) => vault.get(`${env}:${name}`),
    set: async (env, name, value) => void vault.set(`${env}:${name}`, value),
  };
  const ws = new Workspace(root, { secrets });
  ws.init("t");
  await ws.setVariable("dev", "baseUrl", "text", H);
  await ws.setVariable("dev", "pw", "secret");
  return { ws, root, vault };
}

const disk = (dir: string): string =>
  readdirSync(dir)
    .map((n) => join(dir, n))
    .map((p) => (statSync(p).isDirectory() ? disk(p) : readFileSync(p, "utf-8")))
    .join("\n");

const file = (root: string, rel: string, text: string) => {
  mkdirSync(join(root, ".apilot", rel, ".."), { recursive: true });
  writeFileSync(join(root, ".apilot", rel), text);
};

describe("secrets never leak", () => {
  it("not in network errors", async () => {
    const { ws } = await setup();
    ws.saveEndpoint({ collection: "a", name: "x", method: "GET", url: "http://127.0.0.1:1/x", query: { appid: "{{pw}}" } });
    const message = await ws.run("a.x").then(() => "", (e: Error) => e.message);
    expect(message).toContain("failed");
    expect(message).not.toMatch(/FAKEsk/);
  });

  it("not URL-encoded, JSON-escaped or as numbers in snapshots", async () => {
    const { ws, root } = await setup();
    ws.saveEndpoint({ collection: "a", name: "x", method: "POST", url: "{{baseUrl}}/echo", query: { sig2: "{{pw}}" }, body: { p: "{{pw}}" } });
    const run = await ws.run("a.x");
    expect(JSON.parse(seen[0]!.body)).toEqual({ p: SECRET });
    expect(JSON.stringify(run.snapshot) + disk(root)).not.toMatch(/FAKEsk/);
  });

  it("not when a captured token is reused under an innocent name", async () => {
    const { ws, root } = await setup();
    ws.saveEndpoint({ collection: "a", name: "login", method: "POST", url: "{{baseUrl}}/login", after: [{ set: { sess: "$.access_token" } }] });
    ws.saveEndpoint({ collection: "a", name: "use", method: "GET", url: "{{baseUrl}}/echo/{{sess}}" });
    const login = await ws.run("a.login");
    await ws.run("a.use");
    expect(JSON.stringify(login.captured)).not.toContain("captured-TOKEN");
    expect(disk(root)).not.toContain("captured-TOKEN");
    expect(seen[1]!.url).toBe("/echo/captured-TOKEN-98765");
  });

  it("not in query parameters written straight into the URL", async () => {
    const { ws, root } = await setup();
    ws.saveEndpoint({ collection: "a", name: "x", method: "GET", url: "{{baseUrl}}/echo?client_secret=LITERAL-abc12345&x-api-key=LITERAL-k1234567&page=2" });
    const run = await ws.run("a.x");
    expect(run.snapshot.request.url).toContain("page=2");
    expect(JSON.stringify(run.snapshot.request)).not.toContain("LITERAL-");
    expect(seen[0]!.url).toContain("LITERAL-abc12345");
  });

  it("not by turning a secret variable into text", async () => {
    const { ws, root } = await setup();
    await expect(ws.setVariable("dev", "pw", "text", "sk-live-1234567")).rejects.toThrow(/secret/);
    await expect(ws.setVariable("dev", "pw", "Secret" as never)).rejects.toThrow(/type/);
    expect(disk(root)).not.toContain("sk-live-1234567");
  });
});

describe("nothing is lost", () => {
  it("a panel or AI update keeps comments, unknown keys and the hand-written version", async () => {
    const { ws, root } = await setup();
    file(root, "collections/a/x.yaml", "# why this exists\nname: x\nmethod: GET\nurl: '{{baseUrl}}/one' # keep\ndescription: hello\n");
    ws.saveEndpoint({ id: "a.x", name: "x", method: "GET", url: "{{baseUrl}}/two" });
    const text = readFileSync(join(root, ".apilot/collections/a/x.yaml"), "utf-8");
    expect(text).toContain("# why this exists");
    expect(text).toContain("description: hello");
    expect(text).toContain("/two");
    expect(ws.revisions("a.x").map((r) => r.definition.url)).toContain("{{baseUrl}}/one");
    ws.deleteEndpoint("a.x");
    expect(ws.revisions("a.x").length).toBe(2);
  });

  it("variable edits keep comments and write the environment that was asked for", async () => {
    const { ws, root } = await setup();
    file(root, "environments/prod.yaml", "# production\nname: dev\nvariables:\n  baseUrl: https://prod.test\n");
    await ws.setVariable("prod", "timeout", "text", "5");
    expect(readFileSync(join(root, ".apilot/environments/prod.yaml"), "utf-8")).toMatch(/# production[\s\S]*timeout/);
    expect(ws.environment("prod").variables.baseUrl).toMatchObject({ type: "text", value: "https://prod.test" });
    expect(ws.environment("dev").variables.baseUrl).toMatchObject({ value: H });
  });

  it("a new endpoint does not inherit a deleted one's baseline", async () => {
    const { ws } = await setup();
    ws.saveEndpoint({ collection: "a", name: "x", method: "GET", url: "{{baseUrl}}/x" });
    reply = { a: 1 };
    await ws.run("a.x");
    ws.deleteEndpoint("a.x");
    ws.saveEndpoint({ collection: "a", name: "x", method: "GET", url: "{{baseUrl}}/other" });
    reply = { b: 1 };
    expect((await ws.run("a.x")).diff).toBeUndefined();
  });
});

describe("run engine", () => {
  async function ran() {
    const s = await setup();
    s.ws.saveEndpoint({ collection: "a", name: "x", method: "GET", url: "{{baseUrl}}/x" });
    reply = { a: 1 };
    await s.ws.run("a.x");
    return s;
  }

  it("reports nothing after the change was accepted as baseline", async () => {
    const { ws } = await ran();
    reply = { b: 1 };
    expect((await ws.run("a.x")).diff!.breaking).toBe(true);
    ws.setBaseline("a.x");
    expect(ws.diff("a.x").changes).toEqual([]);
  });

  it("refuses to re-baseline over a damaged marker", async () => {
    const { ws, root } = await ran();
    file(root, "snapshots/a.x/baseline", "<<<<<<< HEAD\nabc\n");
    if (!existsSync(join(root, ".apilot/snapshots/a.x/baseline"))) throw new Error("layout changed");
    await expect(ws.run("a.x")).rejects.toThrow(/baseline marker/);
  });

  it("survives a damaged snapshot file", async () => {
    const { ws, root } = await ran();
    file(root, "snapshots/a.x/9999-conflict.zzz.json", "<<<<<<< HEAD");
    expect(ws.snapshots("a.x")).toHaveLength(1);
    await expect(ws.run("a.x")).resolves.toBeDefined();
  });

  it("fails on an unknown collection instead of passing with nothing run", async () => {
    const { ws } = await ran();
    await expect(ws.runAll("apii")).rejects.toThrow(/not found/);
    expect((await ws.runAll("a/")).results).toHaveLength(1);
  });

  it("logs in when the folder also sets auth", async () => {
    const { ws, root } = await setup();
    file(root, "collections/api/_folder.yaml", "login: api.login\nauth:\n  type: bearer\n  token: '{{token}}'\n");
    file(root, "collections/api/login.yaml", "name: login\nmethod: POST\nurl: '{{baseUrl}}/login'\nafter:\n  set:\n    token: $.access_token\n");
    file(root, "collections/api/me.yml", "name: me\nmethod: GET\nurl: '{{baseUrl}}/me'\n");
    await ws.run("api.me");
    expect(seen[1]!.headers.authorization).toBe("Bearer captured-TOKEN-98765");
  });

  it("names the file and field when a hand edit is wrong", async () => {
    const { ws, root } = await setup();
    file(root, "collections/a/bad.yaml", "name: x\nmethod: GET\nurl: http://x.test\nheaders: nope\n");
    file(root, "environments/s.yaml", "variables:\n  baseUrl: http://short.test\n  n: 5\n");
    await expect(ws.run("a.bad")).rejects.toThrow(/bad\.yaml.*headers/);
    expect(() => new ProjectHub([{ id: "t", name: "t", root, folder: root, relPath: "", hasApilot: true }]).resolveEndpoint("a.bad")).toThrow(/headers/);
    expect(ws.environment("s").variables).toMatchObject({ baseUrl: { type: "text", value: "http://short.test" }, n: { value: "5" } });
  });

  it("will not send DELETE with an empty id", async () => {
    const { ws } = await setup();
    await ws.setVariable("dev", "userId", "text", "");
    ws.saveEndpoint({ collection: "a", name: "del", method: "DELETE", url: "{{baseUrl}}/users/{{userId}}" });
    await expect(ws.run("a.del")).rejects.toThrow(/userId/);
    expect(seen).toHaveLength(0);
  });
});

describe("variable overrides and runs across projects", () => {
  it("--var replaces a variable, and an overridden secret is still masked", async () => {
    const { ws, root } = await setup();
    ws.saveEndpoint({ collection: "a", name: "x", method: "GET", url: "{{baseUrl}}/echo", headers: { "X-Thing": "{{pw}}" } });
    const preview = new Workspace(root, { variables: { baseUrl: `${H}/preview`, pw: "override-SECRET-1" }, secrets: { get: async () => undefined, set: async () => {} } });
    const run = await preview.run("a.x");
    expect(seen[0]!.url).toBe("/preview/echo");
    expect(seen[0]!.headers["x-thing"]).toBe("override-SECRET-1");
    expect(JSON.stringify(run.snapshot) + disk(root)).not.toContain("override-SECRET-1");
  });

  it("runs a collection in every project that has it, and reports the ones that cannot run", async () => {
    const top = mkdtempSync(join(tmpdir(), "apilot-multi-"));
    for (const [name, collection, env] of [["one", "orders", "dev"], ["two", "orders", "qa"], ["three", "users", "dev"]] as const) {
      const ws = new Workspace(join(top, name));
      ws.init(name);
      await ws.setVariable("dev", "baseUrl", "text", H);
      ws.saveEndpoint({ collection, name: "list", method: "GET", url: "{{baseUrl}}/x" });
      if (env === "qa") ws.createEnvironment("qa", "dev");
    }
    const hub = ProjectHub.forRoot(top);
    const all = await runAcross(hub, { collectionId: "orders" });
    expect(all.results.map((r) => r.project).sort()).toEqual(["one", "two"]);
    const qa = await runAcross(hub, { collectionId: "orders", env: "qa" });
    expect(qa.results.map((r) => r.project)).toEqual(["two"]);
    expect(qa.errors).toMatchObject([{ project: "one" }]);
    expect(qa.failed).toBeGreaterThan(0);
    await expect(runAcross(hub, { collectionId: "nope" })).rejects.toThrow(/not found/);
  });
});

describe("history, captures and baselines", () => {
  it("never copies a typed-in credential into history", async () => {
    const { ws, root } = await setup();
    const def = { collection: "a", name: "x", method: "POST" as const, url: "{{baseUrl}}/echo?api_key=URLKEY-1", headers: { Authorization: "Bearer HEADER-2" }, body: { password: "BODY-3", name: "Ann" } };
    const { id } = ws.saveEndpoint(def);
    await ws.run(id);
    const history = () => disk(join(root, ".apilot", "history"));
    expect(history()).toContain("Ann");
    expect(history()).not.toMatch(/URLKEY-1|HEADER-2|BODY-3/);
    // Restoring keeps the credentials the endpoint uses today.
    ws.saveEndpoint({ ...def, id, name: "y", headers: { Authorization: "Bearer {{pw}}" } });
    ws.restoreRevision(id, 1);
    expect(ws.endpoint(id).definition).toMatchObject({ name: "x", url: def.url, headers: { Authorization: "Bearer {{pw}}" }, body: def.body });
    ws.deleteEndpoint(id);
    expect(history()).not.toMatch(/URLKEY-1|HEADER-2|BODY-3/);
  });

  it("keeps captures that are waiting for their endpoint to be defined", async () => {
    const { ws, root } = await setup();
    file(root, "snapshots/users.get/capture.json", "{}");
    ws.saveEndpoint({ collection: "users", name: "get", method: "GET", url: "{{baseUrl}}/users" });
    expect(existsSync(join(root, ".apilot/snapshots/users.get/capture.json"))).toBe(true);
  });

  it("stops rather than replacing a damaged baseline", async () => {
    const { ws, root } = await setup();
    const { id } = ws.saveEndpoint({ collection: "a", name: "x", method: "GET", url: "{{baseUrl}}/x" });
    await ws.run(id);
    const dir = join(root, ".apilot", "snapshots", id);
    writeFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!), "<<<<<<< HEAD\n");
    await expect(ws.run(id)).rejects.toThrow(/damaged/);
  });

  it("remembers every accepted response, and forgets one when it is deleted", async () => {
    const { ws } = await setup();
    const { id } = ws.saveEndpoint({ collection: "a", name: "x", method: "GET", url: "{{baseUrl}}/x" });
    const run = async (body: unknown) => ((reply = body), (await ws.run(id)).diff);
    const full = { id: 1, nickname: "al" };
    await run(full);
    // Not accepted: it must keep being reported, however often it comes back.
    expect((await run({ id: 1 }))?.breaking).toBe(true);
    expect((await run({ id: 1 }))?.breaking).toBe(true);
    const first = ws.snapshots(id).find((s) => s.baseline)!.id;
    ws.setBaseline(id);
    expect((await run(full))?.changes).toEqual([]);
    for (let i = 0; i < 25; i++) await run({ id: 1 }); // more than the history keeps
    expect(ws.snapshots(id).find((s) => s.id === first)?.accepted).toBe(true);
    expect((await run(full))?.changes).toEqual([]);
    expect(ws.diff(id).changes).toEqual([]);

    ws.deleteSnapshot(id, first);
    expect((await run(full))?.changes).toMatchObject([{ path: "$.nickname", kind: "fieldAdded" }]);
  });

  it("masks tokens in app links and keeps the link readable", () => {
    const redact = (v: string) => new Redactor({ secretValues: {} }).redactString(v);
    expect(redact("com.example.app:/redirect?access_token=abc&s=1")).toBe("com.example.app:/redirect?access_token=\u27e6REDACTED\u27e7&s=1");
    expect(redact("myapp://host/path?token=abc")).toBe("myapp://host/path?token=\u27e6REDACTED\u27e7");
    expect(redact("Note: is this ok?")).toBe("Note: is this ok?");
  });
});

describe("mock routes", () => {
  it("matches placeholders inside a segment and prefers literal text", () => {
    const routes = [
      { id: "any", method: "GET" as const, segments: ["files", "{{name}}"] },
      { id: "json", method: "GET" as const, segments: ["files", "{{name}}.json"] },
      { id: "index", method: "GET" as const, segments: ["files", "index.json"] },
    ];
    expect(matchRoute(routes, "GET", "/files/a.json")!.id).toBe("json");
    expect(matchRoute(routes, "GET", "/files/index.json")!.id).toBe("index");
    expect(matchRoute(routes, "GET", "/files/a.txt")!.id).toBe("any");
    expect(mockReply({ name: "m", method: "GET", url: "/x", mock: { delay: "1.5s" as never } }, undefined)!.delay).toBe(1500);
  });
});
