/**
 * Redaction engine.
 *
 * Rule: every snapshot and MCP response is run through this before it is
 * written to disk or shown to an AI.  We mask:
 *  1. Known secret values (passed in from the resolved variable set).
 *  2. Sensitive URL query parameters by name (token, api_key, etc.).
 *  3. Common secret patterns (JWT, Bearer tokens, AWS keys, password= in forms).
 *  4. Sensitive header and body keys by name.
 *
 * Performance: single pass; O(n) in the number of redaction targets.
 */

import type { EndpointFile } from "./types.js";

export interface RedactionOptions {
  /** secret values keyed by their variable name. Never logged. */
  secretValues: Record<string, string>;
  /** header names to mask (case-insensitive match). */
  maskHeaders?: string[];
  replacement?: string;
}

/** Query parameter names whose values are treated as secrets. */
const SENSITIVE_QUERY_PARAMS = new Set([
  "token", "access_token", "access-token", "refreshtoken", "refresh_token", "refresh-token",
  "apikey", "api_key", "api-key", "secret", "password", "passwd", "pwd",
  "auth", "auth_token", "authtoken", "key", "credentials", "sig", "signature",
]);

/** Header names whose values are credentials. */
export function isSecretHeader(name: string): boolean {
  return /(authorization|cookie|token|secret|password|api[-_]?key|subscription[-_]key|functions[-_]key|auth[-_]key|access[-_]key|session[-_]?id)$/i.test(name);
}

export function isSecretQueryKey(name: string): boolean {
  return SENSITIVE_QUERY_PARAMS.has(name.toLowerCase()) || /(api[-_]?key|access[-_]?token|secret|password|signature)$/i.test(name);
}

/** Request body fields an import turns into secrets. Pagination cursors are not credentials. */
export function isSecretBodyKey(name: string): boolean {
  return /(password|passwd|pwd|secret|secret[-_]?key|token|api[-_]?key|private[-_]?key|access[-_]?key)$/i.test(name) && !/(page|next|continuation|sync|cursor)[-_]?token$/i.test(name);
}

/** Variable or body field names that should be handled as secrets. */
export function isSecretVariable(name: string): boolean {
  return /(password|passwd|pwd|secret|secret[-_]?key|token|api[-_]?key|authorization|credentials|private[-_]?key|access[-_]?key|stripe[-_]?key|session([-_]?id)?|jwt|cookie)$/i.test(name);
}

/** What stands in for a typed-in credential wherever a definition is copied. */
export const MASKED = "⟦REDACTED⟧";

const isSecretField = (name: string) => isSecretBodyKey(name) || /(authorization|credentials|cookie|jwt|session[-_]?id|stripe[-_]?key)$/i.test(name);

/**
 * Visit every place in a request definition that holds a credential. `slot`
 * names the place; `name` is a variable that could hold it.
 */
function mapCredentials(def: EndpointFile, visit: (value: string, slot: string, name: string) => string): EndpointFile {
  const seen = new Map<string, number>();
  const at = (value: string, slot: string, name: string) => {
    if (!value) return value;
    const n = seen.get(slot) ?? 0;
    seen.set(slot, n + 1);
    return visit(value, `${slot}#${n}`, name.replace(/\W+(\w)/g, (_, c: string) => c.toUpperCase()));
  };
  const record = (map: Record<string, string>, kind: string, secret: (key: string) => boolean) =>
    Object.fromEntries(Object.entries(map).map(([k, v]) => [k, secret(k) && typeof v === "string" ? at(v, `${kind}:${k.toLowerCase()}`, k) : v]));
  const walk = (node: unknown, slot: string, key: string): unknown => {
    if (Array.isArray(node)) return node.map((v, i) => walk(v, `${slot}.${i}`, key));
    if (node && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, `${slot}.${k}`, k)]));
    return typeof node === "string" && isSecretField(key) ? at(node, slot, key) : node;
  };

  const out: EndpointFile = { ...def };
  out.url = (def.url ?? "")
    .replace(/(\/\/[^/?#:]*:)([^/?#]+)@/, (_, head: string, password: string) => `${head}${at(password, "url:@", "password")}@`)
    .replace(/([?&])([^=&#]+)=([^&#]*)/g, (whole, sep: string, key: string, value: string) =>
      isSecretQueryKey(key) ? `${sep}${key}=${at(value, `url:${key}`, key)}` : whole
    );
  if (def.query) out.query = record(def.query, "query", isSecretQueryKey);
  if (def.headers) out.headers = record(def.headers, "header", isSecretHeader);

  const auth = def.auth;
  if (auth?.type === "bearer") out.auth = { ...auth, token: at(auth.token, "auth:bearer", "authToken") };
  else if (auth?.type === "apiKey") out.auth = { ...auth, key: at(auth.key, "auth:apiKey", "apiKey") };
  else if (auth?.type === "basic") {
    // `-u sk_live_x:` - with no password, the user name is the key
    out.auth = auth.password
      ? { ...auth, password: at(auth.password, "auth:basic", "basicPassword") }
      : { ...auth, username: at(auth.username, "auth:user", "basicUser") };
  } else if (auth?.type === "custom") out.auth = { ...auth, headers: record(auth.headers ?? {}, "auth", isSecretHeader) };

  if (typeof def.body === "string") {
    let body = def.body.replace(/"((?:[^"\\]|\\.)*)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (whole, key: string, colon: string, value: string) =>
      isSecretField(key) ? `"${key}"${colon}"${at(value, `body:${key}`, key)}"` : whole
    );
    if (/^[^=&\s{<"]+=/.test(body)) {
      body = body.replace(/(^|&)([^=&]+)=([^&]*)/g, (whole, sep: string, key: string, value: string) =>
        isSecretField(key) ? `${sep}${key}=${at(value, `body:${key}`, key)}` : whole
      );
    }
    out.body = body;
  } else if (def.body) out.body = walk(def.body, "body", "") as EndpointFile["body"];
  return out;
}

/** A definition that is safe to copy into history: `{{references}}` stay, typed-in credentials don't. */
export function maskDefinition(def: EndpointFile): EndpointFile {
  return mapCredentials(def, (value) => (value.includes("{{") ? value : MASKED));
}

/** An old revision, with the credentials the current definition uses. */
export function unmaskDefinition(old: EndpointFile, current?: EndpointFile): EndpointFile {
  const now = new Map<string, string>();
  if (current) mapCredentials(current, (value, slot) => (now.set(slot, value), value));
  return mapCredentials(old, (value, slot, name) => (value === MASKED ? now.get(slot) ?? `{{${name}}}` : value));
}

/** A secret as it can appear on the wire: raw, URL encoded, form encoded or inside JSON. */
function encodings(value: string): string[] {
  const out = [value, JSON.stringify(value).slice(1, -1), new URLSearchParams({ v: value }).toString().slice(2)];
  try {
    out.push(encodeURIComponent(value));
  } catch {
    /* lone surrogate: no URL form */
  }
  return out;
}

export class Redactor {
  private readonly secretValues: string[];
  private readonly patterns: RegExp[];
  private readonly maskHeaders: Set<string>;
  private readonly replacement: string;

  constructor(opts: RedactionOptions) {
    // Longest first, so a secret that contains another is masked whole.
    this.secretValues = [...new Set(Object.values(opts.secretValues).filter((v) => v && v.length > 3).flatMap(encodings))].sort(
      (a, b) => b.length - a.length
    );
    this.maskHeaders = new Set((opts.maskHeaders ?? []).map((h) => h.toLowerCase()));
    this.replacement = opts.replacement ?? "⟦REDACTED⟧";

    // Patterns for things that *look* like secrets even if we don't know
    // the exact value.
    this.patterns = [
      // JWT
      /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
      // Bearer ...
      /Bearer\s+[\w.-]+/gi,
      // AWS-style keys
      /AKIA[0-9A-Z]{16}/g,
      // Generic password=<value> in form bodies
      /(password|passwd|pwd)(\s*[:=]\s*)\S+/gi,
    ];
  }

  redactString(value: string): string {
    let out = this.redactUrl(value);
    // 1. Exact secret substrings
    for (const secret of this.secretValues) {
      if (out.includes(secret)) {
        out = out.split(secret).join(this.replacement);
      }
    }
    // 2. Pattern-based masking
    for (const pattern of this.patterns) {
      out = out.replace(pattern, this.replacement);
    }
    return out;
  }

  /**
   * If the string looks like a URL, redact sensitive query parameters by name.
   * This catches cases where a secret value is not known exactly (e.g. a
   * redirect URL echoing a token) but the param name reveals it.
   */
  redactUrl(value: string): string {
    // Cheap test first: parsing every string of a large response as a URL takes seconds.
    // `scheme://...`, or an app link such as `com.example.app:/callback?access_token=...`
    if (!/^[a-z][a-z0-9+.-]*:(\/\/|\S*\?)/i.test(value)) return value;
    if (/^[^/?#]*\/\/[^/?#]*:[^/?#]*@/.test(value)) value = value.replace(/(\/\/[^/?#:]*:)[^/?#]*@/, `$1${this.replacement}@`);
    if (!value.includes("?")) return value;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return value;
    }
    if (!url.searchParams.toString()) return value;

    const parts: string[] = [];
    let changed = false;
    for (const [key, val] of url.searchParams) {
      const isSensitive = isSecretQueryKey(key) && val;
      if (isSensitive) {
        parts.push(`${encodeURIComponent(key)}=${this.replacement}`);
        changed = true;
      } else {
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(val)}`);
      }
    }
    if (!changed) return value;
    // Keep everything before the query as written; `URL` drops the scheme of app links.
    return `${value.slice(0, value.indexOf("?"))}?${parts.join("&")}${url.hash}`;
  }

  redactHeaders(headers: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      if (isSecretHeader(key) || this.maskHeaders.has(key.toLowerCase())) {
        // Sensitive headers are fully masked
        result[key] = this.replacement;
      } else {
        result[key] = this.redactString(value);
      }
    }
    return result;
  }

  redactObject(value: unknown): unknown {
    if (value === null || value === undefined) {
      return value;
    }
    if (typeof value === "string") {
      return this.redactString(value);
    }
    if (typeof value === "number") {
      return this.secretValues.includes(String(value)) ? this.replacement : value;
    }
    if (typeof value === "boolean") {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((v) => this.redactObject(v));
    }
    if (typeof value === "object") {
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        // mask sensitive keys by name
        if (typeof val === "string" && val.length > 0 && this.isSensitiveKey(key)) {
          result[key] = this.replacement;
        } else {
          result[key] = this.redactObject(val);
        }
      }
      return result;
    }
    return value;
  }

  /** An error message: URLs inside it get the query and password treatment too. */
  redactMessage(message: string): string {
    return this.redactString(message.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, (url) => this.redactUrl(url)));
  }

  /** A request body as stored: JSON and form fields are masked by name too. */
  redactBody(body: string): string {
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === "object") {
        const masked = JSON.stringify(this.redactObject(parsed));
        // Keep the text as sent when nothing needed masking.
        return masked === JSON.stringify(parsed) ? this.redactString(body) : masked;
      }
    } catch {
      /* not JSON */
    }
    if (/^[^=&\s{<]+=[^&\s]*(&[^&\s]*)*$/.test(body)) {
      const pairs = body.split("&").map((pair) => {
        const [key] = [...new URLSearchParams(pair)][0] ?? [""];
        return isSecretBodyKey(key) && pair.includes("=") ? `${pair.slice(0, pair.indexOf("="))}=${this.replacement}` : pair;
      });
      return this.redactString(pairs.join("&"));
    }
    return this.redactString(body);
  }

  isSensitiveKey(key: string): boolean {
    return isSecretVariable(key);
  }
}
