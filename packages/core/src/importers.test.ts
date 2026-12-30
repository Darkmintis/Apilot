import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace, importSpec, type SecretProvider } from "../src/index";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

let server: Server;
let H = "";
let seen: Seen[] = [];

vi.setConfig({ testTimeout: 20_000 }); // real files and sockets

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
  // A slow machine must not turn an idle connection into ECONNRESET in the next test.
  server.keepAliveTimeout = 0;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  H = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());
beforeEach(() => void (seen = []));

function setup() {
  const root = mkdtempSync(join(tmpdir(), "apilot-import-"));
  const vault = new Map<string, string>();
  const secrets: SecretProvider = {
    get: async (env, name) => vault.get(`${env}:${name}`),
    set: async (env, name, value) => void vault.set(`${env}:${name}`, value),
    delete: async (env, name) => void vault.delete(`${env}:${name}`),
  };
  const ws = new Workspace(root, { secrets });
  ws.init("t");
  return { ws, root, vault };
}

/** Everything Apilot wrote into the project, as one string. */
function disk(dir: string): string {
  return readdirSync(dir)
    .map((n) => join(dir, n))
    .map((p) => (statSync(p).isDirectory() ? disk(p) : readFileSync(p, "utf-8")))
    .join("\n");
}

async function importAndRun(ws: Workspace, source: "curl" | "postman" | "openapi", content: string) {
  const res = await importSpec(ws, source, content);
  for (const id of res.created) await ws.run(id, "dev");
  return res;
}

const spec = (server: string, path = "/orders") =>
  JSON.stringify({
    openapi: "3.0.0",
    info: { title: "Shop" },
    servers: [{ url: server }],
    components: { securitySchemes: { b: { type: "http", scheme: "bearer" } } },
    security: [{ b: [] }],
    paths: { [path]: { get: { responses: { "200": {} } } } },
  });

describe("import: requests go where the source said", () => {
  it("OpenAPI on a fresh project uses the spec server, not the init placeholder", async () => {
    const { ws } = setup();
    const res = await importSpec(ws, "openapi", spec(`${H}/api`));
    await ws.setVariable("dev", "authToken", "secret", "tok-AAAA1111");
    await ws.run(res.created[0]!, "dev");
    expect(seen[0]!.url).toBe("/api/orders");
    // the sample endpoint still points at its own host
    expect(ws.endpoint("example.get-todo").definition.url).toBe("https://jsonplaceholder.typicode.com/todos/1");
  });

  it("a second spec keeps its own server", async () => {
    const { ws } = setup();
    await importSpec(ws, "openapi", spec(`${H}/one`, "/a"));
    const second = await importSpec(ws, "openapi", spec(`${H}/two`, "/b"), "other");
    await ws.setVariable("dev", "authToken", "secret", "tok-AAAA1111");
    await ws.setVariable("dev", "otherAuthToken", "secret", "tok-BBBB2222");
    await ws.run(second.created[0]!, "dev");
    expect(seen[0]!.url).toBe("/two/b");
    expect(seen[0]!.headers.authorization).toBe("Bearer tok-BBBB2222"); // not the first API's token
    expect(second.notes.join(" ")).toContain("{{otherAuthToken}}");
  });

  it("accepts hyphenated path parameters", async () => {
    const { ws } = setup();
    const res = await importSpec(ws, "openapi", JSON.stringify({ openapi: "3.0.0", servers: [{ url: H }], paths: { "/users/{user-id}": { get: { parameters: [{ name: "user-id", in: "path", example: "7" }] } } } }));
    await ws.run(res.created[0]!, "dev");
    expect(seen[0]!.url).toBe("/users/7");
  });

  it("follows a $ref request body and sends form bodies", async () => {
    const { ws } = setup();
    const doc = {
      openapi: "3.0.0",
      servers: [{ url: H }],
      components: { requestBodies: { New: { content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" } } } } } } } },
      paths: {
        "/a": { post: { requestBody: { $ref: "#/components/requestBodies/New" } } },
        "/b": { post: { requestBody: { content: { "application/x-www-form-urlencoded": { schema: { type: "object", properties: { q: { type: "string", example: "x y" } } } } } } } },
      },
    };
    await importAndRun(ws, "openapi", JSON.stringify(doc));
    expect(seen.find((s) => s.url === "/a")!.body).toBe('{"name":"string"}');
    expect(seen.find((s) => s.url === "/b")!.body).toBe("q=x+y");
  });
});

describe("import: cURL as browsers copy it", () => {
  it("reads bash $'…' quoting", async () => {
    const { ws, root } = setup();
    await importAndRun(ws, "curl", `curl '${H}/a' -H $'cookie: sid=SECRETSID; n=hi\\u0021' --data-raw $'{"note":"it\\'s urgent\\u0021"}'`);
    expect(seen[0]!.headers.cookie).toBe("sid=SECRETSID; n=hi!");
    expect(JSON.parse(seen[0]!.body)).toEqual({ note: "it's urgent!" });
    expect(disk(root)).not.toContain("SECRETSID");
  });

  it("reads Windows cmd format", async () => {
    const { ws } = setup();
    await importAndRun(ws, "curl", `curl ^"${H}/a?x=1^" ^\r\n  -H ^"accept: application/json^" ^\r\n  --data-raw ^"{^\\^"name^\\^":^\\^"50^%^\\^"}^"`);
    expect(seen[0]!.url).toBe("/a?x=1");
    expect(seen[0]!.headers.accept).toBe("application/json");
    expect(JSON.parse(seen[0]!.body)).toEqual({ name: "50%" });
  });

  it("splits several copied commands, keeping each token with its own host", async () => {
    const { ws } = setup();
    const res = await importAndRun(ws, "curl", `curl '${H}/first' -H 'authorization: Bearer one-11111' ;\ncurl '${H}/second' -H 'authorization: Bearer two-22222'`);
    expect(res.created).toHaveLength(2);
    expect(seen.map((s) => [s.url, s.headers.authorization])).toEqual([
      ["/first", "Bearer one-11111"],
      ["/second", "Bearer two-22222"],
    ]);
  });

  it("a later import does not overwrite an earlier secret", async () => {
    const { ws } = setup();
    const a = await importSpec(ws, "curl", `curl ${H}/a -H 'Authorization: Bearer AAAA-1111'`);
    await importSpec(ws, "curl", `curl ${H}/b -H 'Authorization: Bearer BBBB-2222'`);
    await ws.run(a.created[0]!, "dev");
    expect(seen[0]!.headers.authorization).toBe("Bearer AAAA-1111");
  });

  it.each([
    ["-d without a content type is a form", `curl ${"H"}/a -d 'grant_type=x'`, (s: Seen) => expect(s.headers["content-type"]).toBe("application/x-www-form-urlencoded")],
    ["--data-urlencode encodes the value", `curl H/a --data-urlencode 'q=a b&c=d'`, (s: Seen) => expect(s.body).toBe("q=a%20b%26c%3Dd")],
    ["-G moves data to the query", `curl -G H/a -d 'x=1'`, (s: Seen) => expect([s.method, s.url, s.body]).toEqual(["GET", "/a?x=1", ""])],
    ["-I is HEAD", `curl -I H/a`, (s: Seen) => expect(s.method).toBe("HEAD")],
    ["attached values", `curl -XPUT H/a -H'X-One: 1' -d'{"a":1}'`, (s: Seen) => expect([s.method, s.headers["x-one"], s.body]).toEqual(["PUT", "1", '{"a":1}'])],
    ["clustered flags", `curl -sSXPOST H/a`, (s: Seen) => expect([s.method, s.url]).toEqual(["POST", "/a"])],
    ["flags with values before the URL", `curl -w '%{http_code}' -o out.json -sX DELETE H/a`, (s: Seen) => expect([s.method, s.url]).toEqual(["DELETE", "/a"])],
    ["user agent and referer", `curl H/a -A agent/1 -e https://ref.test`, (s: Seen) => expect([s.headers["user-agent"], s.headers.referer]).toEqual(["agent/1", "https://ref.test"])],
    ["-b cookies are sent", `curl H/a -b 'session=abc12345'`, (s: Seen) => expect(s.headers.cookie).toBe("session=abc12345")],
    ["repeated query keys", `curl 'H/a?id=1&id=2&tag[]=a&tag[]=b'`, (s: Seen) => expect(decodeURIComponent(s.url)).toBe("/a?id=1&id=2&tag[]=a&tag[]=b")],
    ["large integers keep every digit", `curl H/a -H 'content-type: application/json' -d '{"id":1234567890123456789}'`, (s: Seen) => expect(s.body).toBe('{"id":1234567890123456789}')],
    ["backslashes inside double quotes", `curl H/a -H "content-type: text/plain" -d "C:\\Users\\me"`, (s: Seen) => expect(s.body).toBe("C:\\Users\\me")],
    ["userinfo becomes basic auth", `curl ${"http://"}bob:pa55word@HOST/a`, (s: Seen) => expect(s.headers.authorization).toBe(`Basic ${Buffer.from("bob:pa55word").toString("base64")}`)],
  ])("%s", async (_name, command, check) => {
    const { ws } = setup();
    await importAndRun(ws, "curl", command.replace("HOST", H.slice(7)).replace(/\bH\//, `${H}/`));
    check(seen[0]!);
  });

  it("defaults localhost to http", async () => {
    const { ws } = setup();
    const res = await importSpec(ws, "curl", "curl localhost:3000/api");
    expect(ws.environment("dev").variables.baseUrl!.value === "http://localhost:3000" || ws.endpoint(res.created[0]!).definition.url.startsWith("http://localhost:3000")).toBe(true);
  });

  it.each(["$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession\nInvoke-WebRequest -Uri 'https://x.test'", 'fetch("https://x.test", { "method": "GET" });'])("rejects pastes that are not cURL", async (text) => {
    const { ws } = setup();
    await expect(importSpec(ws, "curl", text)).rejects.toThrow(/cURL/);
  });
});

describe("import: credentials never reach files", () => {
  it("query, body, form and vendor header credentials", async () => {
    const { ws, root } = setup();
    await importAndRun(ws, "curl", `curl '${H}/a?key=QKEY-123456&access_token=QTOK-123456' -H 'Ocp-Apim-Subscription-Key: HSUB-123456' -H 'x-functions-key: HFUN-123456'`);
    await importAndRun(ws, "curl", `curl ${H}/b -H 'content-type: application/json' --data-raw '{"user":"u","password":"pa\\"ss-JSON-123"}'`);
    await importAndRun(ws, "curl", `curl ${H}/c -d 'client_id=app&client_secret=FORM&SEC+123456'`.replace("FORM&SEC+123456", "FORMSEC123456"));
    await importAndRun(ws, "curl", `curl ${H}/d -u sk_test_STRIPE123456:`);
    for (const secret of ["QKEY-123456", "QTOK-123456", "HSUB-123456", "HFUN-123456", "ss-JSON-123", "FORMSEC123456", "sk_test_STRIPE123456"]) {
      expect(disk(root), secret).not.toContain(secret);
    }
    expect(seen[0]!.url).toBe("/a?key=QKEY-123456&access_token=QTOK-123456");
    expect(seen[0]!.headers["ocp-apim-subscription-key"]).toBe("HSUB-123456");
    expect(JSON.parse(seen[1]!.body)).toEqual({ user: "u", password: 'pa"ss-JSON-123' });
    expect(seen[2]!.body).toBe("client_id=app&client_secret=FORMSEC123456");
    expect(seen[3]!.headers.authorization).toBe(`Basic ${Buffer.from("sk_test_STRIPE123456:").toString("base64")}`);
  });
});

describe("import: Postman", () => {
  const bearer = (token: string) => ({ type: "bearer", bearer: [{ key: "token", value: token }] });
  const get = (name: string, auth?: unknown, url = `{{base-url}}/${name}`) => ({ name, request: { method: "GET", url, ...(auth ? { auth } : {}) } });

  it("keeps each auth level separate and honours No Auth", async () => {
    const { ws } = setup();
    await importAndRun(ws, "postman", JSON.stringify({
      info: { name: "c" },
      variable: [{ key: "base-url", value: H }],
      auth: bearer("COLL-111111"),
      item: [
        get("a"),
        { name: "f", auth: bearer("FOLD-222222"), item: [get("b")] },
        get("c", bearer("REQ-333333")),
        get("d", { type: "noauth" }),
        { name: "open", auth: { type: "noauth" }, item: [get("e")] },
      ],
    }));
    const auth = Object.fromEntries(seen.map((s) => [s.url, s.headers.authorization]));
    expect(auth).toEqual({ "/a": "Bearer COLL-111111", "/b": "Bearer FOLD-222222", "/c": "Bearer REQ-333333", "/d": undefined, "/e": undefined });
  });

  it("keeps credentials in path and GraphQL variables out of files", async () => {
    const { ws, root } = setup();
    await importAndRun(ws, "postman", JSON.stringify({
      info: { name: "c" },
      item: [
        { name: "r", request: { method: "GET", url: { raw: `${H}/reset/:token`, variable: [{ key: "token", value: "PATH-SECRET-1" }] } } },
        { name: "g", request: { method: "POST", url: `${H}/graphql`, body: { mode: "graphql", graphql: { query: "query { me }", variables: '{"password":"GQL-SECRET-2","who":"ann"}' } } } },
      ],
    }));
    expect(seen.map((s) => s.url)).toContain("/reset/PATH-SECRET-1");
    expect(seen.find((s) => s.url === "/graphql")!.body).toContain("GQL-SECRET-2");
    expect(disk(root)).not.toMatch(/PATH-SECRET-1|GQL-SECRET-2/);
  });

  it("fills :path variables and keeps secret variables out of files", async () => {
    const { ws, root } = setup();
    await importAndRun(ws, "postman", JSON.stringify({
      info: { name: "c" },
      variable: [
        { key: "secretKey", value: "VAR-SECRET-1" },
        { key: "jwt", value: "VAR-SECRET-2" },
        { key: "pwd", value: "VAR-SECRET-3" },
        { key: "whatever", value: "VAR-SECRET-4", type: "secret" },
      ],
      item: [{ name: "u", request: { method: "GET", url: { raw: `${H}/users/:userId`, variable: [{ key: "userId", value: "42" }] } } }],
    }));
    expect(seen[0]!.url).toBe("/users/42");
    expect(disk(root)).not.toContain("VAR-SECRET");
  });
});
