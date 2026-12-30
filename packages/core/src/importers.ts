/**
 * Importers: cURL, Postman v2.x collections, OpenAPI 3 / Swagger 2.
 *
 * An imported request must send what the original would have sent, and to the
 * same host. Credentials are never written to endpoint files: they become
 * `{{secret}}` variables whose values go to the keychain when the caller's
 * SecretProvider supports it. Anything that cannot be carried over is reported
 * in `notes` instead of being dropped silently.
 */

import { parse as parseYaml } from "yaml";
import { isSecretBodyKey, isSecretHeader, isSecretQueryKey, isSecretVariable } from "./redaction.js";
import type { EndpointAuth, EndpointFile, HttpMethod } from "./types.js";
import { referencedVars } from "./variables.js";
import { SAMPLE_BASE_URL, slugify, type Workspace } from "./workspace.js";

export type ImportSource = "curl" | "postman" | "openapi";

export interface ImportResult {
  created: string[];
  notes: string[];
}

interface Draft extends EndpointFile {
  collection: string;
}

const SAMPLE_ID = "example.get-todo";
const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

export async function importSpec(ws: Workspace, source: ImportSource, content: string, collection?: string, envName?: string): Promise<ImportResult> {
  const env = ws.envName(envName);
  const ctx = await Ctx.create(ws, env);
  const text = content.replace(/^\uFEFF/, "");

  let drafts: Draft[];
  if (source === "curl") drafts = fromCurl(text, collection ?? "imported", ctx);
  else {
    let doc: any;
    try {
      doc = parseYaml(text);
    } catch (err) {
      // The parser quotes the offending line, which may hold a credential.
      const line = (err as { linePos?: { line: number }[] }).linePos?.[0]?.line;
      throw new Error(`Could not parse ${source} content${line ? ` (line ${line})` : ""}.`);
    }
    if (!doc || typeof doc !== "object") throw new Error(`The ${source} content is empty or not an object.`);
    drafts = source === "postman" ? fromPostman(doc, collection, ctx) : fromOpenApi(doc, collection, ctx);
  }
  if (drafts.length === 0) throw new Error(`No requests found in the ${source} content.`);

  await ctx.write();
  const created = drafts.map(({ collection: coll, ...def }) => ws.saveEndpoint({ ...def, collection: coll, label: `Imported from ${source}` }).id);
  return { created, notes: [...ctx.notes] };
}

// ---------------------------------------------------------------------------
// Variables created by an import
// ---------------------------------------------------------------------------

type Kind = "text" | "secret";

class Ctx {
  readonly notes = new Set<string>();
  private readonly text = new Map<string, string>();
  private readonly secrets = new Map<string, string>();
  private replaceSampleUrl = false;

  private constructor(
    private readonly ws: Workspace,
    private readonly env: string,
    private readonly existing: Map<string, { type: Kind; value?: string }>,
    /** variable name -> endpoints that already use it */
    private readonly used: Map<string, string[]>
  ) {}

  static async create(ws: Workspace, env: string): Promise<Ctx> {
    const existing = new Map<string, { type: Kind; value?: string }>();
    for (const [name, v] of Object.entries(ws.environment(env).variables)) {
      existing.set(name, v.type === "secret" ? { type: "secret", value: await ws.secretValue(env, name) } : { type: "text", value: String(v.value ?? "") });
    }
    const used = new Map<string, string[]>();
    for (const e of ws.registry().endpoints) {
      try {
        for (const n of referencedVars(JSON.stringify(ws.endpoint(e.id).definition))) used.set(n, [...(used.get(n) ?? []), e.id]);
      } catch {
        /* a broken endpoint file is reported when it is run */
      }
    }
    return new Ctx(ws, env, existing, used);
  }

  /** The starter project's `baseUrl` that nothing but the sample request uses. */
  private isUntouchedBaseUrl(name: string): boolean {
    const old = this.existing.get(name);
    return name === "baseUrl" && old?.value === SAMPLE_BASE_URL && (this.used.get(name) ?? []).every((id) => id === SAMPLE_ID);
  }

  /**
   * Pick a variable name for `value` that does not change what anything else
   * sends. An empty value means "the user fills this in", so any existing
   * variable of that name will do.
   */
  claim(kind: Kind, wanted: string, value: string): string {
    const base = varName(wanted);
    const planned = kind === "text" ? this.text : this.secrets;
    const other = kind === "text" ? this.secrets : this.text;
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}${n}`;
      if (other.has(name)) continue;
      const pending = planned.get(name);
      if (pending !== undefined) {
        if (value === "" || pending === value) return name;
        continue;
      }
      const old = this.existing.get(name);
      if (old) {
        if (kind === "text" && this.isUntouchedBaseUrl(name)) this.replaceSampleUrl = true;
        else if (old.type !== kind) continue;
        else if (value === "" || old.value === value) return name;
        else if (old.value || this.used.has(name)) continue;
      }
      planned.set(name, value);
      if (n > 1 && this.existing.has(base)) this.notes.add(`"${base}" already holds something else, so the imported request uses {{${name}}}.`);
      return name;
    }
  }

  /** What `baseUrl` will hold after this import; undefined when it is free to set. */
  private plannedBaseUrl(url: string): string | undefined {
    if (this.existing.get("baseUrl")?.value?.replace(/\/$/, "") === url) return url;
    const value = this.text.get("baseUrl") ?? (this.isUntouchedBaseUrl("baseUrl") ? undefined : this.existing.get("baseUrl")?.value);
    return value?.replace(/\/$/, "");
  }

  /** `{{baseUrl}}` when it can stand for `origin`, else the origin itself. */
  originRef(origin: string): string {
    const value = this.plannedBaseUrl(origin);
    if (value === undefined) return `{{${this.claim("text", "baseUrl", origin)}}}`;
    return value === origin ? "{{baseUrl}}" : origin;
  }

  /** The variable holding this server's URL: `baseUrl` when it can be, else a name of its own. */
  baseUrl(url: string, hint: string): string {
    const value = this.plannedBaseUrl(url);
    if (value === undefined) return this.claim("text", "baseUrl", url);
    if (value === url) return "baseUrl";
    const name = this.claim("text", `${varName(hint)}BaseUrl`, url);
    this.notes.add(`Your baseUrl is different from ${url || "this server"}, so the imported requests use {{${name}}}.`);
    return name;
  }

  has(name: string): boolean {
    return this.existing.has(name) || this.text.has(name) || this.secrets.has(name);
  }

  async write(): Promise<void> {
    for (const [name, value] of this.text) {
      if (this.existing.get(name)?.value !== value) await this.ws.setVariable(this.env, name, "text", value);
    }
    for (const [name, value] of this.secrets) {
      const old = this.existing.get(name);
      if (old && (!value || old.value === value)) continue;
      try {
        await this.ws.setVariable(this.env, name, "secret", value || undefined);
      } catch {
        await this.ws.setVariable(this.env, name, "secret");
        this.notes.add(`Secret "${name}" was declared in "${this.env}" but its value was not saved. Enter it in the Environments panel, or set APILOT_SECRET_${name}.`);
      }
    }
    if (this.replaceSampleUrl && (this.used.get("baseUrl") ?? []).includes(SAMPLE_ID)) {
      const { definition } = this.ws.endpoint(SAMPLE_ID);
      this.ws.saveEndpoint({ ...definition, id: SAMPLE_ID, url: definition.url.replace(/\{\{\s*baseUrl\s*\}\}/, SAMPLE_BASE_URL) });
    }
  }
}

/** `base-url` -> `baseUrl`; variable names allow letters, digits and underscore. */
function varName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : "")).replace(/^[^A-Za-z_]+/, "").replace(/^./, (c) => c.toLowerCase()) || "value";
}

// ---------------------------------------------------------------------------
// cURL
// ---------------------------------------------------------------------------

/** Windows `cmd` quoting, as Chrome's "Copy as cURL (cmd)" writes it. */
function unescapeCmd(input: string): string {
  return input
    .replace(/\^\r?\n\r?\n/g, "\n")
    .replace(/[ \t]*\^[ \t]*\r?\n/g, " ")
    .replace(/\^([\s\S])/g, "$1");
}

/** Bash `$'...'` string starting at `i`; returns its value and the index of the closing quote. */
function readAnsiC(s: string, i: number): [string, number] {
  const plain: Record<string, string> = { n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
  let out = "";
  for (; i < s.length && s[i] !== "'"; i++) {
    const m = s[i] === "\\" ? /^\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|([\s\S]))/.exec(s.slice(i, i + 10)) : null;
    if (!m) {
      out += s[i];
      continue;
    }
    const hex = m[1] ?? m[2] ?? m[3];
    if (hex) out += String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff));
    else if (m[4]) out += String.fromCharCode(parseInt(m[4], 8));
    else out += plain[m[5]!] ?? `\\${m[5]}`;
    i += m[0].length - 1;
  }
  return [out, i];
}

/** Split pasted text into commands, each a list of arguments. */
function tokenizeCommands(input: string): string[][] {
  let s = /(^|\s)\^"|[ \t]\^[ \t]*\r?\n/.test(input) ? unescapeCmd(input) : input;
  s = s.replace(/\\\r?\n/g, " ");
  const commands: string[][] = [[]];
  let cur = "";
  let has = false;
  const push = () => {
    if (has) commands[commands.length - 1]!.push(cur);
    cur = "";
    has = false;
  };
  const cut = () => {
    push();
    if (commands[commands.length - 1]!.length) commands.push([]);
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      cur += s.slice(i + 1, end < 0 ? s.length : end);
      i = end < 0 ? s.length : end;
      has = true;
    } else if (ch === "$" && s[i + 1] === "'") {
      const [value, end] = readAnsiC(s, i + 2);
      cur += value;
      i = end;
      has = true;
    } else if (ch === '"') {
      for (i++; i < s.length && s[i] !== '"'; i++) {
        // Inside double quotes a backslash only escapes these; `C:\Users` stays as typed.
        if (s[i] === "\\" && /[\\"$`]/.test(s[i + 1] ?? "")) i++;
        cur += s[i];
      }
      has = true;
    } else if (ch === "\\" && i + 1 < s.length) {
      cur += s[++i];
      has = true;
    } else if ((ch === ";" || (ch === "&" && s[i + 1] === "&")) && /^(;|&&)\s*($|curl(\.exe)?\s)/i.test(s.slice(i))) {
      cut();
      if (ch === "&") i++;
    } else if (ch === "\n" && /^\s*(\$\s+)?curl(\.exe)?\s/i.test(s.slice(i + 1))) {
      cut();
    } else if (/\s/.test(ch)) {
      push();
    } else {
      cur += ch;
      has = true;
    }
  }
  push();
  return commands.filter((c) => c.length);
}

export function tokenizeShell(input: string): string[] {
  return tokenizeCommands(input).flat();
}

const SHORT_WITH_VALUE = "AbcCdDeEFHKmoPQrtTuUwxXyYz";
const SHORT_NAMES: Record<string, string> = {
  A: "--user-agent", b: "--cookie", d: "--data", e: "--referer", F: "--form", G: "--get", H: "--header",
  I: "--head", k: "--insecure", T: "--upload-file", u: "--user", X: "--request",
};
const LONG_WITH_VALUE = new Set(
  ("header request data data-raw data-binary data-ascii data-urlencode json user url cookie user-agent referer form form-string oauth2-bearer " +
    "output max-time connect-timeout proxy write-out retry retry-delay retry-max-time cacert capath cert cert-type key key-type pass dump-header " +
    "cookie-jar upload-file range resolve interface connect-to limit-rate max-redirs ciphers pinnedpubkey unix-socket request-target aws-sigv4 config proxy-user")
    .split(" ")
    .map((n) => `--${n}`)
);
/** Options that change nothing about what is sent. */
const HARMLESS = new Set(
  ("--compressed --silent --show-error --location --verbose --include --fail --fail-with-body --globoff --no-buffer --http1.1 --http2 --progress-bar " +
    "--output --max-time --connect-timeout --write-out --retry --retry-delay --retry-max-time --dump-header --cookie-jar --max-redirs --limit-rate " +
    "-s -S -L -v -i -f -g -N -n -O -J -# -o -m -w -D -c").split(" ")
);

/** `-sSXPOST`, `-H'A: 1'` and friends, as [option, value] pairs. */
function curlOptions(args: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--") && a.length > 2) out.push([a, LONG_WITH_VALUE.has(a) ? args[++i] ?? "" : ""]);
    else if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        const name = SHORT_NAMES[c] ?? `-${c}`;
        if (SHORT_WITH_VALUE.includes(c)) {
          out.push([name, a.slice(j + 1) || (args[++i] ?? "")]);
          break;
        }
        out.push([name, ""]);
      }
    } else out.push(["--url", a]);
  }
  return out;
}

function fromCurl(input: string, collection: string, ctx: Ctx): Draft[] {
  const commands = tokenizeCommands(input.trim());
  if (!commands.length) throw new Error("No URL found in the cURL command.");
  return commands.map((t) => curlRequest(t, collection, ctx));
}

function curlRequest(t: string[], collection: string, ctx: Ctx): Draft {
  if (t[0] === "$") t.shift();
  if (/^curl(\.exe)?$/i.test(t[0] ?? "")) t.shift();
  else if (!/^(-|https?:\/\/|localhost([:/?]|$)|[\w-]+(\.[\w-]+)+([:/?]|$))/i.test(t[0] ?? "")) {
    throw new Error("This doesn't look like a cURL command. In the browser's DevTools, use “Copy as cURL”.");
  }

  let method: string | undefined;
  let url: string | undefined;
  let user: string | undefined;
  let form = false;
  let asQuery = false;
  let head = false;
  const headers: Record<string, string> = {};
  const data: string[] = [];
  const setDefault = (name: string, value: string) => {
    if (!hasHeader(headers, name)) headers[name] = value;
  };
  const fromFile = (file: string) => ctx.notes.add(`The body read from "${file}" was not imported. Paste it into the request's Body tab.`);

  for (const [flag, value] of curlOptions(t)) {
    if (flag === "--request") method = value.toUpperCase();
    else if (flag === "--header") {
      const idx = value.indexOf(":");
      if (idx > 0) headers[value.slice(0, idx).trim()] = value.slice(idx + 1).trim();
    } else if (flag === "--data-raw") data.push(value);
    else if (flag === "--data" || flag === "--data-binary" || flag === "--data-ascii") {
      if (value.startsWith("@")) fromFile(value.slice(1));
      else data.push(value);
    } else if (flag === "--data-urlencode") {
      const m = /^([^=@]*)([=@])?([\s\S]*)$/.exec(value)!;
      if (m[2] === "@") fromFile(m[3]!);
      else if (m[2] === "=") data.push(`${m[1] ? `${m[1]}=` : ""}${encodeURIComponent(m[3]!)}`);
      else data.push(encodeURIComponent(value));
    } else if (flag === "--json") {
      if (value.startsWith("@")) fromFile(value.slice(1));
      else data.push(value);
      setDefault("Content-Type", "application/json");
      setDefault("Accept", "application/json");
    } else if (flag === "--form" || flag === "--form-string") {
      form = true;
      ctx.notes.add("Multipart form fields (-F) are not supported yet, so the body was not imported.");
    } else if (flag === "--user") user = value;
    else if (flag === "--url") {
      if (url === undefined) url = value;
      else ctx.notes.add("Only the first URL of each cURL command is imported.");
    } else if (flag === "--user-agent") headers["User-Agent"] = value;
    else if (flag === "--referer") headers.Referer = value;
    else if (flag === "--oauth2-bearer") headers.Authorization = `Bearer ${value}`;
    else if (flag === "--cookie") {
      if (value.includes("=")) headers.Cookie = value;
      else fromFile(value);
    } else if (flag === "--get") asQuery = true;
    else if (flag === "--head") head = true;
    else if (flag === "--insecure") ctx.notes.add("Apilot always checks TLS certificates (-k is ignored), so a self-signed certificate will fail.");
    else if (!HARMLESS.has(flag)) ctx.notes.add(`The cURL option ${flag} was ignored.`);
  }

  if (!url) throw new Error("No URL found in the cURL command.");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = withScheme(url);
  const parsed = new URL(url);

  for (const name of Object.keys(headers)) if (/^(content-length|host)$/i.test(name)) delete headers[name];

  let body: string | null = data.length ? data.join("&") : null;
  let search = parsed.search.slice(1);
  if (asQuery && body !== null) {
    search = [search, body].filter(Boolean).join("&");
    body = null;
  }
  const verb = method ?? (head ? "HEAD" : (body !== null || form) && !asQuery ? "POST" : "GET");
  if (!METHODS.includes(verb.toLowerCase())) throw new Error(`The HTTP method "${verb}" is not supported.`);
  if (body !== null && (verb === "GET" || verb === "HEAD")) ctx.notes.add(`${verb} requests are sent without a body.`);

  const jsonLike = body !== null && /^\s*[[{]/.test(body) && parses(body);
  if (body !== null && !jsonLike) setDefault("Content-Type", "application/x-www-form-urlencoded");
  if (jsonLike) setDefault("Content-Type", "application/json");

  const origin = parsed.origin;
  const pathname = parsed.pathname.replace(/%7B%7B(.*?)%7D%7D/gi, "{{$1}}");
  const prefix = ctx.originRef(origin);
  const pairs: [string, string][] = search
    .split("&")
    .filter(Boolean)
    .map((p) => [...new URLSearchParams(p)][0]!);
  const { query, suffix } = splitQuery(pairs, ctx);

  const def: Draft = {
    collection,
    name: `${verb} ${parsed.pathname}`,
    method: verb as HttpMethod,
    url: prefix + pathname + suffix,
    query,
    headers,
    body: null,
  };
  def.body = secretBody(body, headers, ctx);
  extractAuth(def, ctx);

  const basic = user ?? (parsed.username ? `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}` : undefined);
  if (basic !== undefined) def.auth = basicAuth(basic, ctx);
  return def;
}

function basicAuth(userAndPassword: string, ctx: Ctx): EndpointAuth {
  const colon = userAndPassword.indexOf(":");
  const username = colon < 0 ? userAndPassword : userAndPassword.slice(0, colon);
  const password = colon < 0 ? "" : userAndPassword.slice(colon + 1);
  // `-u sk_live_xxx:` puts the key in the user name.
  if (colon >= 0 && !password) return { type: "basic", username: `{{${ctx.claim("secret", "basicUser", username)}}}`, password: "" };
  return { type: "basic", username, password: `{{${ctx.claim("secret", "basicPassword", password)}}}` };
}

// ---------------------------------------------------------------------------
// Postman v2.x
// ---------------------------------------------------------------------------

const REF = /\{\{\s*([^{}]+?)\s*\}\}/g;

function fromPostman(doc: any, collection: string | undefined, ctx: Ctx): Draft[] {
  if (!Array.isArray(doc.item)) throw new Error("Not a Postman v2 collection (missing `item`).");
  const root = collection ?? (slugify(doc.info?.name ?? "postman") || "postman");
  const renamed = new Map<string, string>();
  for (const v of doc.variable ?? []) {
    if (!v?.key || v.disabled) continue;
    const value = String(v.value ?? "");
    const secret = v.type === "secret" || isSecretVariable(v.key);
    const isBase = /^base[-_]?url$/i.test(v.key);
    renamed.set(v.key, secret ? ctx.claim("secret", v.key, value) : isBase ? ctx.baseUrl(value.replace(/\/$/, ""), root) : ctx.claim("text", v.key, value));
  }

  /** Point `{{references}}` at the names actually created. */
  const refs = (s: string) =>
    s.replace(REF, (whole, name: string) => {
      if (name.startsWith("$")) {
        ctx.notes.add(`Postman's ${whole} has no equivalent; replace it with a variable of your own.`);
        return whole;
      }
      return `{{${renamed.get(name) ?? varName(name)}}}`;
    });

  /** undefined = inherit, null = explicitly no auth. */
  const auth = (source: any): EndpointAuth | null | undefined => {
    if (!source?.type) return undefined;
    if (source.type === "noauth") return null;
    const get = (key: string) => {
      const list = source[source.type];
      const v = Array.isArray(list) ? list.find((x: any) => x.key === key)?.value : list?.[key];
      return v === undefined ? "" : String(v);
    };
    const secret = (name: string, value: string) => (value.includes("{{") ? refs(value) : `{{${ctx.claim("secret", name, value)}}}`);
    if (source.type === "bearer") return { type: "bearer", token: secret("authToken", get("token")) };
    if (source.type === "basic") return { type: "basic", username: refs(get("username")), password: secret("basicPassword", get("password")) };
    if (source.type === "apikey") return { type: "apiKey", in: get("in") === "query" ? "query" : "header", name: get("key") || "X-API-Key", key: secret("apiKey", get("value")) };
    ctx.notes.add(`Postman auth type "${source.type}" is not supported; add auth to those requests by hand.`);
    return null;
  };

  const drafts: Draft[] = [];
  const walk = (items: any[], path: string[], inherited: EndpointAuth | null | undefined) => {
    for (const item of items) {
      if (Array.isArray(item.item)) {
        const own = auth(item.auth);
        walk(item.item, [...path, slugify(item.name ?? "folder") || "folder"], own !== undefined ? own : inherited);
        continue;
      }
      const r = item.request;
      if (!r) continue;
      const method = String(r.method ?? "GET").toUpperCase();
      if (!METHODS.includes(method.toLowerCase())) {
        ctx.notes.add(`"${item.name}" uses the unsupported method ${method} and was skipped.`);
        continue;
      }
      const rawUrl = String((typeof r.url === "string" ? r.url : r.url?.raw) ?? "");
      const q = rawUrl.indexOf("?");
      let urlPart = refs(q < 0 ? rawUrl : rawUrl.slice(0, q));
      if (urlPart && !urlPart.startsWith("{{") && !/^[a-z][a-z0-9+.-]*:\/\//i.test(urlPart)) urlPart = withScheme(urlPart);
      urlPart = urlPart.replace(/\/:([A-Za-z_][\w-]*)/g, (_, name: string) => {
        const value = String(r.url?.variable?.find((v: any) => v.key === name)?.value ?? "");
        const kind = isSecretVariable(name) ? "secret" : "text";
        return `/{{${ctx.has(varName(name)) && !value ? varName(name) : ctx.claim(kind, name, value)}}}`;
      });

      const listed: [string, string][] = ((typeof r.url === "object" ? r.url?.query : undefined) ?? [])
        .filter((p: any) => !p.disabled && p.key)
        .map((p: any) => [p.key, refs(String(p.value ?? ""))]);
      const pairs: [string, string][] = listed.length || q < 0 ? listed : [...new URLSearchParams(rawUrl.slice(q + 1))].map(([k, v]) => [k, refs(v)]);
      const { query, suffix } = splitQuery(pairs, ctx);

      const headers: Record<string, string> = {};
      for (const h of r.header ?? []) if (!h.disabled && h.key) headers[h.key] = refs(String(h.value ?? ""));

      let body: EndpointFile["body"] = null;
      const mode = r.body?.mode;
      if (mode === "raw") {
        const types: Record<string, string> = { json: "application/json", xml: "application/xml", html: "text/html", javascript: "application/javascript", text: "text/plain" };
        const type = types[r.body.options?.raw?.language];
        const raw = refs(String(r.body.raw ?? ""));
        if (type && raw && !hasHeader(headers, "content-type")) headers["Content-Type"] = type;
        body = secretBody(raw || null, headers, ctx);
      } else if (mode === "urlencoded") {
        const form = (r.body.urlencoded ?? [])
          .filter((p: any) => !p.disabled)
          .map((p: any) => `${encodeForm(String(p.key))}=${encodeForm(refs(String(p.value ?? "")))}`)
          .join("&");
        if (!hasHeader(headers, "content-type")) headers["Content-Type"] = "application/x-www-form-urlencoded";
        body = secretBody(form, headers, ctx);
      } else if (mode === "graphql") {
        const variables = secretBody(refs(r.body.graphql?.variables ?? "") || null, {}, ctx);
        body = { query: refs(r.body.graphql?.query ?? ""), variables: (typeof variables === "string" ? tryJson(variables) : variables) ?? {} };
      } else if (mode) ctx.notes.add(`"${item.name}": ${mode} bodies are not supported yet; body skipped.`);

      const own = auth(r.auth);
      const effective = own !== undefined ? own : inherited;
      const def: Draft = {
        collection: [root, ...path].join("/"),
        name: item.name ?? `${method} ${urlPart}`,
        method: method as HttpMethod,
        url: urlPart + suffix,
        query,
        headers,
        body,
        auth: effective ?? undefined,
      };
      extractAuth(def, ctx);
      drafts.push(def);
    }
  };
  const rootAuth = auth(doc.auth);
  walk(doc.item, [], rootAuth);
  return drafts;
}

// ---------------------------------------------------------------------------
// OpenAPI 3 / Swagger 2
// ---------------------------------------------------------------------------

function fromOpenApi(doc: any, collection: string | undefined, ctx: Ctx): Draft[] {
  if (!doc.paths || (!doc.openapi && !doc.swagger)) throw new Error("Not an OpenAPI 3 / Swagger 2 document (missing `openapi`/`swagger` or `paths`).");
  const hint = collection ?? (slugify(doc.info?.title ?? "") || "api");

  let server: string = doc.servers?.[0]?.url ?? (doc.host ? `${doc.schemes?.[0] ?? "https"}://${doc.host}${doc.basePath ?? ""}` : doc.basePath ?? "");
  server = server.replace(/\{([^}]+)\}/g, (whole, name: string) => doc.servers?.[0]?.variables?.[name]?.default ?? whole).replace(/\/$/, "");
  let base: string;
  let prefix: string;
  if (/^https?:\/\//i.test(server)) {
    base = ctx.baseUrl(server, hint);
    prefix = `{{${base}}}`;
  } else {
    base = ctx.claim("text", "baseUrl", "");
    prefix = `{{${base}}}${server}`;
    ctx.notes.add(`The spec doesn't name a full server URL. Check ${base} in Environments before running.`);
  }
  // A second API gets its own credentials, so one server never receives another's token.
  const credential = (name: string) => {
    if (base === "baseUrl") return name;
    const own = `${varName(hint)}${name[0]!.toUpperCase()}${name.slice(1)}`;
    ctx.notes.add(`This API has its own credentials: set {{${own}}} in Environments.`);
    return own;
  };

  const deref = (node: any): any => (node?.$ref ? resolveRef(doc, node.$ref) : node);
  const schemes = doc.components?.securitySchemes ?? doc.securityDefinitions ?? {};
  const secure = (security: any[] | undefined, headers: Record<string, string>): EndpointAuth | undefined => {
    let auth: EndpointAuth | undefined;
    const requirement = (security ?? doc.security ?? [])[0];
    for (const name of Object.keys(requirement ?? {})) {
      const s = schemes[name];
      if (!s) continue;
      const bearer = (s.type === "http" && s.scheme === "bearer") || s.type === "oauth2" || s.type === "openIdConnect";
      const basic = (s.type === "http" && s.scheme === "basic") || s.type === "basic";
      if (bearer && !auth) auth = { type: "bearer", token: `{{${ctx.claim("secret", credential("authToken"), "")}}}` };
      else if (basic && !auth) auth = { type: "basic", username: `{{${ctx.claim("text", credential("basicUser"), "")}}}`, password: `{{${ctx.claim("secret", credential("basicPassword"), "")}}}` };
      else if (s.type === "apiKey" && s.in !== "cookie") {
        const key = `{{${ctx.claim("secret", credential("apiKey"), "")}}}`;
        if (!auth) auth = { type: "apiKey", in: s.in === "query" ? "query" : "header", name: s.name, key };
        else if (s.in === "header") headers[s.name] = key;
        else ctx.notes.add(`Security scheme "${name}" could not be combined with another; add it by hand.`);
      } else ctx.notes.add(`Security scheme "${name}" is not supported; add auth by hand.`);
    }
    return auth;
  };

  const drafts: Draft[] = [];
  for (const [path, rawItem] of Object.entries<any>(doc.paths)) {
    const item = deref(rawItem);
    for (const m of METHODS) {
      const op = item?.[m];
      if (!op) continue;
      // An operation's parameter replaces the path-level one with the same name and place.
      const params = [...new Map([...(item.parameters ?? []), ...(op.parameters ?? [])].map(deref).filter(Boolean).map((p: any) => [`${p.in}:${p.name}`, p])).values()] as any[];
      const query: Record<string, string> = {};
      const headers: Record<string, string> = { Accept: "application/json" };
      const sample = (p: any) => {
        const schema = deref(p.schema);
        return String(p.example ?? deref(firstValue(p.examples))?.value ?? schema?.example ?? schema?.default ?? p.default ?? schema?.enum?.[0] ?? p.enum?.[0] ?? "");
      };
      for (const p of params) {
        if (p.in === "path" && !ctx.has(varName(p.name))) ctx.claim(isSecretVariable(p.name) ? "secret" : "text", p.name, sample(p));
        if (p.in === "query" && p.required) query[p.name] = sample(p);
        if (p.in === "header" && p.required && !/^(authorization|content-type|accept)$/i.test(p.name)) headers[p.name] = sample(p);
        if (p.in === "cookie" && p.required) ctx.notes.add(`Cookie parameter "${p.name}" was not imported; add a Cookie header.`);
      }

      let body: EndpointFile["body"] = null;
      const content: Record<string, any> = deref(op.requestBody)?.content ?? {};
      const types = Object.keys(content);
      const jsonType = types.find((t) => /^application\/json\b/i.test(t)) ?? types.find((t) => /json/i.test(t));
      const formType = types.find((t) => /x-www-form-urlencoded/i.test(t));
      const media = content[jsonType ?? formType ?? ""];
      const bodyParam = params.find((p: any) => p.in === "body");
      const formParams = params.filter((p: any) => p.in === "formData" && p.type !== "file");
      let example: any = media?.example ?? deref(firstValue(media?.examples))?.value ?? exampleFromSchema(doc, media?.schema ?? bodyParam?.schema);
      if (example === undefined && formParams.length) example = Object.fromEntries(formParams.map((p: any) => [p.name, sample(p)]));
      if (example !== undefined && (formType && !jsonType ? true : formParams.length > 0)) {
        headers["Content-Type"] = "application/x-www-form-urlencoded";
        body = Object.entries(example as Record<string, unknown>)
          .map(([k, v]) => `${encodeForm(k)}=${encodeForm(typeof v === "object" ? JSON.stringify(v) : String(v ?? ""))}`)
          .join("&");
      } else if (example !== undefined) {
        headers["Content-Type"] = jsonType?.split(";")[0] ?? "application/json";
        body = example;
      } else if (types.length) ctx.notes.add(`Some request bodies (${types.join(", ")}) are not supported and were left empty.`);

      const okStatus = Object.keys(op.responses ?? {}).find((c) => /^2\d\d$/.test(c));
      const auth = secure(op.security, headers);
      drafts.push({
        collection: collection ?? (slugify(op.tags?.[0] ?? "api") || "api"),
        name: op.summary ?? op.operationId ?? `${m.toUpperCase()} ${path}`,
        method: m.toUpperCase() as HttpMethod,
        url: `${prefix}${path.replace(/\{([^}]+)\}/g, (_: string, n: string) => `{{${varName(n)}}}`)}`,
        query,
        headers,
        body,
        auth,
        expect: okStatus ? { status: Number(okStatus) } : undefined,
      });
    }
  }
  return drafts;
}

function resolveRef(doc: any, ref: string): any {
  if (!ref.startsWith("#/")) return undefined;
  return ref.slice(2).split("/").reduce((o: any, k) => o?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], doc);
}

function firstValue(map: any): any {
  return map ? Object.values<any>(map)[0] : undefined;
}

function exampleFromSchema(doc: any, schema: any, depth = 0): unknown {
  if (!schema || depth > 6) return undefined;
  if (schema.$ref) return exampleFromSchema(doc, resolveRef(doc, schema.$ref), depth + 1);
  if (schema.example !== undefined) return schema.example;
  if (schema.allOf) {
    const { allOf, ...own } = schema;
    const parts = [...allOf, ...(own.properties ? [{ type: "object", properties: own.properties }] : [])]
      .map((s: any) => exampleFromSchema(doc, s, depth + 1))
      .filter((p) => p !== undefined);
    const objects = parts.every((p) => p !== null && typeof p === "object" && !Array.isArray(p));
    return objects ? Object.assign({}, ...(parts as object[])) : parts[0];
  }
  const variant = schema.oneOf?.[0] ?? schema.anyOf?.[0];
  if (variant) return exampleFromSchema(doc, variant, depth + 1);
  const type = Array.isArray(schema.type) ? schema.type.find((t: string) => t !== "null") : schema.type;
  switch (type) {
    case "object":
    case undefined: {
      if (!schema.properties) return schema.enum?.[0] ?? (type ? {} : undefined);
      const out: Record<string, unknown> = {};
      for (const [k, s] of Object.entries<any>(schema.properties)) {
        if (s?.readOnly) continue;
        out[k] = exampleFromSchema(doc, s, depth + 1) ?? null;
      }
      return out;
    }
    case "array":
      return [exampleFromSchema(doc, schema.items, depth + 1)].filter((x) => x !== undefined);
    case "string":
      return schema.enum?.[0] ?? (schema.format === "date-time" ? "2026-01-01T00:00:00Z" : schema.format === "email" ? "user@example.com" : "string");
    case "integer":
    case "number":
      return schema.enum?.[0] ?? 0;
    case "boolean":
      return false;
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

/** curl defaults to http; here only addresses on this machine or network do. */
function withScheme(url: string): string {
  const local = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/i.test(url);
  return `${local ? "http" : "https"}://${url}`;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((h) => h.toLowerCase() === name.toLowerCase());
}

/** Form encoding that leaves `{{variables}}` readable. */
function encodeForm(s: string): string {
  return s
    .split(/(\{\{[^{}]*\}\})/)
    .map((part, i) => (i % 2 ? part : encodeURIComponent(part).replace(/%20/g, "+")))
    .join("");
}

/** Repeated keys stay in the URL, since a query map holds one value per key. */
function splitQuery(pairs: [string, string][], ctx: Ctx): { query: Record<string, string>; suffix: string } {
  const count = new Map<string, number>();
  for (const [k] of pairs) count.set(k, (count.get(k) ?? 0) + 1);
  const query: Record<string, string> = {};
  const inline: string[] = [];
  for (const [k, value] of pairs) {
    const v = value && !value.includes("{{") && isSecretQueryKey(k) ? `{{${ctx.claim("secret", k, value)}}}` : value;
    if (count.get(k) === 1) query[k] = v;
    else inline.push(`${encodeForm(k)}=${encodeForm(v)}`);
  }
  return { query, suffix: inline.length ? `?${inline.join("&")}` : "" };
}

/** A request body with its credentials swapped for secret variables. */
function secretBody(raw: string | null, headers: Record<string, string>, ctx: Ctx): EndpointFile["body"] {
  if (raw === null || raw === "") return null;
  const secret = (key: string, value: string) => (value && !value.includes("{{") && isSecretBodyKey(key) ? `{{${ctx.claim("secret", key, value)}}}` : undefined);

  const type = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
  if (/x-www-form-urlencoded/i.test(type)) {
    return raw
      .split("&")
      .map((pair) => {
        const eq = pair.indexOf("=");
        if (eq < 0) return pair;
        const [key, value] = [...new URLSearchParams(pair)][0]!;
        const ref = secret(key, value);
        return ref ? `${pair.slice(0, eq)}=${ref}` : pair;
      })
      .join("&");
  }

  const parsed = tryJson(raw);
  // Re-serialising would round numbers beyond 2^53, so keep those bodies as text.
  if (typeof parsed === "string" || parsed === null || /[:[,]\s*-?\d{16,}/.test(raw)) {
    return raw.replace(/"((?:[^"\\]|\\.)*)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (whole, key: string, colon: string, value: string) => {
      const ref = secret(key, tryString(value));
      return ref ? `"${key}"${colon}"${ref}"` : whole;
    });
  }

  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, typeof v === "string" ? secret(k, v) ?? v : walk(v)]));
  };
  return walk(parsed) as EndpointFile["body"];
}

/** Move credentials out of headers into secret variables. */
function extractAuth(def: Draft, ctx: Ctx): void {
  for (const [name, value] of Object.entries(def.headers ?? {})) {
    if (!value || /\{\{[^{}]+\}\}/.test(value)) continue;
    if (/^authorization$/i.test(name)) {
      const bearer = /^Bearer\s+(.+)$/i.exec(value);
      if (bearer) {
        def.auth = { type: "bearer", token: `{{${ctx.claim("secret", "authToken", bearer[1]!)}}}` };
        delete def.headers![name];
      } else def.headers![name] = `{{${ctx.claim("secret", "authHeader", value)}}}`;
    } else if (isSecretHeader(name)) {
      def.headers![name] = `{{${ctx.claim("secret", name.toLowerCase(), value)}}}`;
    }
  }
}

function parses(raw: string): boolean {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

function tryString(escaped: string): string {
  try {
    return JSON.parse(`"${escaped}"`) as string;
  } catch {
    return escaped;
  }
}

function tryJson(raw: string | null): EndpointFile["body"] {
  if (raw === null || raw === "") return null;
  try {
    const v = JSON.parse(raw);
    return typeof v === "object" && v !== null ? v : raw;
  } catch {
    return raw;
  }
}
