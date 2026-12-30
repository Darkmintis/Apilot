import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { Workspace, importSpec, type SecretProvider } from "../src/index";

const TOKEN = "tok-super-secret-9f8e7d";
let server: Server;
let baseUrl = "";
let logins = 0;
let orderShape: Record<string, unknown> = { id: 7, total: 12.5, customer: "Ana" };

beforeAll(async () => {
  server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/login") {
      logins++;
      return req.headers["x-pass"] === "pw"
        ? res.end(JSON.stringify({ token: `login-tok-${logins}` }))
        : res.writeHead(401).end(JSON.stringify({ error: "bad" }));
    }
    if (req.url === "/me") {
      return req.headers.authorization === `Bearer login-tok-${logins}` && logins > 0
        ? res.end(JSON.stringify({ id: 1 }))
        : res.writeHead(401).end("{}");
    }
    const authed = req.headers.authorization === `Bearer ${TOKEN}`;
    res.setHeader("content-type", "application/json");
    if (!authed) return res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
    if (req.url?.startsWith("/orders/7")) return res.end(JSON.stringify(orderShape));
    if (req.url?.startsWith("/orders")) return res.end(JSON.stringify([{ id: 7, echo: TOKEN }]));
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => server.close());

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "apilot-"));
  const vault = new Map<string, string>([["dev:authToken", TOKEN]]);
  const secrets: SecretProvider = {
    get: async (env, name) => vault.get(`${env}:${name}`),
    set: async (env, name, value) => void vault.set(`${env}:${name}`, value),
    delete: async (env, name) => void vault.delete(`${env}:${name}`),
  };
  const ws = new Workspace(root, { secrets });
  ws.init("test");
  return { ws, root, vault };
}

describe("Workspace end-to-end", () => {
  it("runs, chains, redacts, baselines, diffs, versions, and finds impact", async () => {
    const { ws, root } = makeWorkspace();
    await ws.setVariable("dev", "baseUrl", "text", baseUrl);

    ws.saveEndpoint({ collection: "orders", name: "List", method: "GET", url: "{{baseUrl}}/orders", auth: { type: "bearer", token: "{{authToken}}" }, after: [{ set: { orderId: "$[0].id" } }] });
    ws.saveEndpoint({ collection: "orders", name: "Get", method: "GET", url: "{{baseUrl}}/orders/{{orderId}}", auth: { type: "bearer", token: "{{authToken}}" } });
    writeFileSync(join(root, ".apilot/collections/orders/_folder.yaml"), "order: [list, get]\n");

    const all = await ws.runAll("orders");
    expect(all.results.map((r) => [r.endpointId, r.status])).toEqual([["orders.list", 200], ["orders.get", 200]]);

    // Secrets never reach disk, even when the server echoes them back.
    const snapDir = join(root, ".apilot/snapshots/orders.list");
    for (const f of readdirSync(snapDir).filter((f) => f.endsWith(".json"))) {
      expect(readFileSync(join(snapDir, f), "utf-8")).not.toContain(TOKEN);
    }

    // First passing run becomes the baseline; a removed field is a breaking diff.
    expect(ws.snapshots("orders.get")[0]!.baseline).toBe(true);
    expect(() => ws.deleteSnapshot("orders.get", ws.snapshots("orders.get")[0]!.id)).toThrow(/baseline/);
    orderShape = { id: 7, total: 12.5 };
    const second = await ws.run("orders.get");
    expect(second.diff?.breaking).toBe(true);
    expect(second.diff?.changes[0]).toMatchObject({ path: "$.customer", kind: "fieldRemoved" });

    // Impact report finds code that reads the removed field.
    mkdirSync(join(root, "lib"), { recursive: true });
    writeFileSync(join(root, "lib/order.dart"), "final String customer;\n");
    expect(ws.impact("orders.get").matches).toMatchObject([{ file: "lib/order.dart", line: 1, field: "customer" }]);

    // Editing the request creates a revision with a readable summary.
    const { definition } = ws.endpoint("orders.get");
    ws.saveEndpoint({ ...definition, id: "orders.get", query: { expand: "items" } });
    const revs = ws.revisions("orders.get");
    expect(revs.map((r) => r.revision)).toEqual([2, 1]);
    expect(revs[0]!.summary).toBe("added query expand");
    expect(ws.diffRevisions("orders.get").changes).toEqual([{ field: "query.expand", change: "added", to: "items" }]);

    // Schema learns from every successful sample: `customer` is now optional.
    expect(ws.schema("orders.get").required).toEqual(["id", "total"]);
  });

  it("imports cURL without writing the token into the repo", async () => {
    const { ws, root, vault } = makeWorkspace();
    vault.clear(); // a token already stored is never overwritten; see importers.test.ts
    const res = await importSpec(ws, "curl", `curl -X POST 'https://api.shop.io/v1/orders?draft=1' -H 'Authorization: Bearer abc.def.ghi' --json '{"sku":"A1"}'`);
    const file = readFileSync(join(root, ".apilot/collections/imported/post-v1-orders.yaml"), "utf-8");
    expect(res.created).toEqual(["imported.post-v1-orders"]);
    expect(file).not.toContain("abc.def.ghi");
    expect(file).toContain("{{authToken}}");
    expect(vault.get("dev:authToken")).toBe("abc.def.ghi");
    // Deleting a secret variable also forgets its keychain value.
    await ws.deleteVariable("dev", "authToken");
    expect(vault.has("dev:authToken")).toBe(false);
    expect(ws.endpoint(res.created[0]!).definition).toMatchObject({ method: "POST", query: { draft: "1" }, body: { sku: "A1" } });
  });

  it("reports a missing secret clearly", async () => {
    const { ws, vault } = makeWorkspace();
    vault.clear();
    await ws.setVariable("dev", "baseUrl", "text", baseUrl);
    ws.saveEndpoint({ collection: "a", name: "Me", method: "GET", url: "{{baseUrl}}/orders", auth: { type: "bearer", token: "{{authToken}}" } });
    await expect(ws.run("a.me")).rejects.toThrow(/Missing secret value\(s\) for "dev": authToken/);
  });

  it("inherits headers and auth from nested _folder.yaml files", async () => {
    const { ws, root } = makeWorkspace();
    await ws.setVariable("dev", "baseUrl", "text", baseUrl);

    // Create nested folders with _folder.yaml inheritance
    mkdirSync(join(root, ".apilot/collections/orders"), { recursive: true });
    mkdirSync(join(root, ".apilot/collections/orders/items"), { recursive: true });
    writeFileSync(join(root, ".apilot/collections/orders/_folder.yaml"), toYaml({ headers: { Accept: "application/json" }, auth: { type: "bearer", token: "{{authToken}}" } }));
    writeFileSync(join(root, ".apilot/collections/orders/items/_folder.yaml"), toYaml({ headers: { "X-Custom": "inherited", "X-Deep": "yes" } }));

    ws.saveEndpoint({ collection: "orders/items", name: "Deep", method: "GET", url: "{{baseUrl}}/orders" });
    const { snapshot } = await ws.run("orders/items.deep");
    // Inherited headers are in the request
    expect(snapshot.request.headers["Accept"]).toBe("application/json");
    expect(snapshot.request.headers["X-Custom"]).toBe("inherited");
    expect(snapshot.request.headers["X-Deep"]).toBe("yes");
    // Auth from the parent folder is applied (value redacted in snapshot)
    expect(snapshot.request.headers["Authorization"]).toBe("⟦REDACTED⟧");
  });

  it("restoreRevision creates a new revision with the old definition", () => {
    const { ws } = makeWorkspace();
    ws.saveEndpoint({ collection: "orders", name: "Get", method: "GET", url: "{{baseUrl}}/orders" });
    // Modify to v2
    ws.saveEndpoint({ id: "orders.get", name: "Get order", method: "GET", url: "{{baseUrl}}/orders/{{id}}" });
    // Restore v1 - creates a new revision (v3) with v1's definition
    const result = ws.restoreRevision("orders.get", 1);
    const revs = ws.revisions("orders.get");
    expect(revs.map((r) => r.revision)).toEqual([3, 2, 1]);
    expect(result).toBe(3);
    // The label records that this was a restore
    expect(revs[0]!.label).toBe("Restored v1");
    // The definition matches v1's
    const { definition } = ws.endpoint("orders.get");
    expect(definition.url).toBe("{{baseUrl}}/orders");
    expect(definition.name).toBe("Get");
  });

  it("deleteSnapshot removes a non-baseline snapshot from the list", async () => {
    const { ws } = makeWorkspace();
    await ws.setVariable("dev", "baseUrl", "text", baseUrl);
    ws.saveEndpoint({ collection: "orders", name: "Get", method: "GET", url: "{{baseUrl}}/orders/7", auth: { type: "bearer", token: "{{authToken}}" } });

    // First run → baseline
    await ws.run("orders.get");
    // Second run → non-baseline snapshot
    await ws.run("orders.get");
    const snaps = ws.snapshots("orders.get");
    expect(snaps).toHaveLength(2);
    expect(snaps[0]!.baseline).toBe(false); // newest is not baseline
    expect(snaps[1]!.baseline).toBe(true);  // oldest is baseline

    // Delete the non-baseline (newest) snapshot
    ws.deleteSnapshot("orders.get", snaps[0]!.id);
    const after = ws.snapshots("orders.get");
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(snaps[1]!.id);
  });

  it("runAll filters by collection and runs only matching endpoints", async () => {
    const { ws } = makeWorkspace();
    await ws.setVariable("dev", "baseUrl", "text", baseUrl);
    ws.saveEndpoint({ collection: "alpha", name: "A1", method: "GET", url: "{{baseUrl}}/orders", auth: { type: "bearer", token: "{{authToken}}" } });
    ws.saveEndpoint({ collection: "alpha", name: "A2", method: "GET", url: "{{baseUrl}}/orders", auth: { type: "bearer", token: "{{authToken}}" } });
    ws.saveEndpoint({ collection: "beta", name: "B1", method: "GET", url: "{{baseUrl}}/orders", auth: { type: "bearer", token: "{{authToken}}" } });

    const filtered = await ws.runAll("alpha");
    expect(filtered.results.map((r) => r.endpointId)).toEqual(["alpha.a1", "alpha.a2"]);
    expect(filtered.passed).toBe(2);

    const all = await ws.runAll(undefined);
    expect(all.results).toHaveLength(4); // 3 created + 1 default "example" endpoint from init
    expect(all.results.map((r) => r.endpointId)).toEqual(expect.arrayContaining(["alpha.a1", "alpha.a2", "beta.b1"]));
    expect(all.passed).toBe(3);
  });

  it("runAll handles individual endpoint failures without stopping", async () => {
    const { ws } = makeWorkspace();
    await ws.setVariable("dev", "baseUrl", "text", baseUrl);
    ws.saveEndpoint({ collection: "x", name: "Good", method: "GET", url: "{{baseUrl}}/orders", auth: { type: "bearer", token: "{{authToken}}" } });
    ws.saveEndpoint({ collection: "x", name: "Bad", method: "GET", url: "{{baseUrl}}/nonexistent", auth: { type: "bearer", token: "{{authToken}}" } });

    const result = await ws.runAll("x");
    expect(result.results).toHaveLength(2);
    expect(result.passed).toBe(1);
    expect(result.failed).toBe(1);
    // The "Bad" endpoint gets a 404, so it fails its assertion
    expect(result.results.find((r) => r.endpointId === "x.bad")!.passed).toBe(false);
  });

  it("logs in automatically when the token is missing or expired, once", async () => {
    const { ws, root, vault } = makeWorkspace();
    logins = 0;
    vault.set("dev:pass", "pw");
    await ws.setVariable("dev", "baseUrl", "text", baseUrl);
    await ws.setVariable("dev", "pass", "secret");
    await ws.setVariable("dev", "token", "secret");
    ws.saveEndpoint({ collection: "auth", name: "Login", method: "POST", url: "{{baseUrl}}/login", headers: { "X-Pass": "{{pass}}" }, after: [{ set: { token: "$.token" } }] });
    ws.saveEndpoint({ collection: "auth", name: "Me", method: "GET", url: "{{baseUrl}}/me", auth: { type: "bearer", token: "{{token}}" } });
    writeFileSync(join(root, ".apilot/collections/auth/_folder.yaml"), toYaml({ login: "auth.login" }));

    // No token yet: logs in, then the call succeeds.
    expect((await ws.run("auth.me")).snapshot.status).toBe(200);
    expect(logins).toBe(1);
    // Server rotates the token (expiry): 401 -> login again -> retry succeeds.
    logins++;
    expect((await ws.run("auth.me")).snapshot.status).toBe(200);
    expect(logins).toBe(3);
    // Bad credentials: fails clearly and does not loop.
    vault.set("dev:pass", "wrong");
    logins++;
    await expect(ws.run("auth.me")).rejects.toThrow(/Login "auth.login" failed with status 401/);
    expect(logins).toBe(5);
  });

  it("redacts a captured token when a later request reuses it", async () => {
    const { ws } = makeWorkspace();
    logins = 0;
    await ws.setVariable("dev", "baseUrl", "text", baseUrl);
    await ws.setVariable("dev", "pass", "text", "pw");
    ws.saveEndpoint({ collection: "c", name: "Login", method: "POST", url: "{{baseUrl}}/login", headers: { "X-Pass": "{{pass}}" }, after: [{ set: { accessToken: "$.token" } }] });
    ws.saveEndpoint({ collection: "c", name: "Use", method: "POST", url: "{{baseUrl}}/login?t={{accessToken}}", headers: { "X-Ticket": "{{accessToken}}", "X-Pass": "pw" }, body: { ticket: "{{accessToken}}" } });
    await ws.run("c.login");
    const { snapshot } = await ws.run("c.use");
    expect(JSON.stringify(snapshot.request)).not.toContain("login-tok-1");
  });

  it("names mock and watch changes in the version history", () => {
    const { ws } = makeWorkspace();
    const def = { collection: "c", name: "A", method: "GET" as const, url: "{{baseUrl}}/a" };
    const { id } = ws.saveEndpoint(def);
    ws.saveEndpoint({ ...def, id, mock: { status: 201 } });
    ws.saveEndpoint({ ...def, id, mock: { status: 201 }, watch: false });
    expect(ws.revisions(id).map((r) => r.summary)).toEqual(["added watch", "added mock", "First version"]);
  });

  it("runWatched calls only safe endpoints and skips missing secrets without prompting", async () => {
    const { ws, vault } = makeWorkspace();
    await ws.setVariable("dev", "baseUrl", "text", baseUrl);
    ws.deleteEndpoint("example.get-todo");
    const auth = { type: "bearer", token: "{{authToken}}" } as const;
    ws.saveEndpoint({ collection: "w", name: "Read", method: "GET", url: "{{baseUrl}}/orders", auth });
    ws.saveEndpoint({ collection: "w", name: "Create", method: "POST", url: "{{baseUrl}}/orders", auth });
    ws.saveEndpoint({ collection: "w", name: "Muted", method: "GET", url: "{{baseUrl}}/orders", auth, watch: false });
    ws.saveEndpoint({ collection: "w", name: "Opted In", method: "POST", url: "{{baseUrl}}/orders", auth, watch: true });
    const r = await ws.runWatched();
    expect(r.results.map((x) => x.endpointId).sort()).toEqual(["w.opted-in", "w.read"]);
    expect(r.failed).toBe(0);

    vault.clear();
    const skipped = await ws.runWatched();
    expect(skipped.results.every((x) => x.skipped)).toBe(true);
    expect([skipped.passed, skipped.failed]).toEqual([0, 0]);
  });
});
