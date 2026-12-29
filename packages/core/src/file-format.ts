/**
 * File-format layer.
 *
 * Responsibilities:
 *  - Parse .apilot/apilot.yaml
 *  - Parse environments/*.yaml
 *  - Parse collections folder endpoint files
 *  - Build an in-memory ProjectRegistry
 *
 * The core never imports `fs` directly; it takes file-read callbacks so it
 * can run in Node, the webview, or tests.  Only the extension/CLI layer
 * supplies the real filesystem.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  ApilotProject,
  CollectionEntry,
  EndpointEntry,
  EndpointFile,
  EnvironmentEntry,
  EnvironmentFile,
  ProjectRegistry,
  Variable,
} from "./types.js";

export interface FileResolver {
  /** Read a file at a path relative to the project root. */
  read(relPath: string): string | undefined;
  /** Does the path exist? */
  exists(relPath: string): boolean;
  /** List entries in a directory relative to project root. */
  listDir(relPath: string): string[];
  /** Root path of the project. */
  root: string;
}

export class NodeFileResolver implements FileResolver {
  constructor(public root: string) {}

  read(relPath: string): string | undefined {
    try {
      return readFileSync(resolve(this.root, relPath), "utf-8");
    } catch {
      return undefined;
    }
  }

  exists(relPath: string): boolean {
    return existsSync(resolve(this.root, relPath));
  }

  listDir(relPath: string): string[] {
    try {
      return readdirSync(resolve(this.root, relPath));
    } catch {
      return [];
    }
  }
}

/** Parse YAML, naming the file. Only the first line of the error is kept: the rest quotes the file, secrets included. */
export function readYaml(raw: string, file: string): unknown {
  try {
    return parseYaml(raw);
  } catch (err) {
    throw new EndpointParseError(file, `Invalid YAML: ${(err as Error).message.split("\n")[0]!.replace(/:$/, "")}`);
  }
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A `name: value` section. Numbers and booleans are read as text. */
function textMap(value: unknown, field: string, file: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isMap(value) || Object.values(value).some((v) => v !== null && typeof v === "object")) {
    throw new EndpointParseError(file, `"${field}" must be a list of "name: value" lines`);
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, v === null ? "" : String(v)]));
}

const AUTH_FIELDS: Record<string, string[]> = { bearer: ["token"], basic: ["username", "password"], apiKey: ["name", "key"], custom: [], none: [] };

function readAuth(value: unknown, file: string): EndpointFile["auth"] {
  if (value === undefined || value === null) return undefined;
  const given = isMap(value) ? String(value.type ?? "") : "";
  const type = Object.keys(AUTH_FIELDS).find((t) => t.toLowerCase() === given.toLowerCase());
  if (!isMap(value) || !type) throw new EndpointParseError(file, `"auth.type" must be one of ${Object.keys(AUTH_FIELDS).join(", ")}`);
  for (const field of AUTH_FIELDS[type]!) {
    if (typeof value[field] !== "string" && typeof value[field] !== "number") throw new EndpointParseError(file, `"auth.${field}" is required for ${type} auth`);
  }
  const out: Record<string, unknown> = { ...value, type };
  for (const field of AUTH_FIELDS[type]!) out[field] = String(value[field]);
  if (type === "apiKey") out.in = value.in === "query" ? "query" : "header";
  if (type === "custom") out.headers = textMap(value.headers, "auth.headers", file) ?? {};
  return out as unknown as EndpointFile["auth"];
}

function readExpect(value: unknown, file: string): EndpointFile["expect"] {
  if (value === undefined || value === null) return undefined;
  if (!isMap(value)) throw new EndpointParseError(file, '"expect" must look like "status: 200"');
  const out: Record<string, unknown> = { ...value };
  if (out.status !== undefined && out.status !== null) {
    const status = Number(out.status);
    if (!Number.isInteger(status)) throw new EndpointParseError(file, '"expect.status" must be a number');
    out.status = status;
  } else delete out.status;
  return out as EndpointFile["expect"];
}

function readAfter(value: unknown, file: string): EndpointFile["after"] {
  if (value === undefined || value === null) return undefined;
  const steps = Array.isArray(value) ? value : [value];
  return steps.map((step) => {
    const set = isMap(step) ? textMap(step.set, "after.set", file) : undefined;
    if (!set) throw new EndpointParseError(file, '"after" must look like "- set: { name: $.path }"');
    return { set };
  });
}

/**
 * Parses and validates a single endpoint file.
 * Throws `EndpointParseError` on structural problems.
 */
export function parseEndpointFile(
  raw: string,
  file: string
): EndpointFile {
  const doc = readYaml(raw, file) as Partial<EndpointFile> | null;

  if (!isMap(doc)) {
    throw new EndpointParseError(file, "File is empty or not a YAML mapping");
  }

  const required = ["name", "method", "url"];
  for (const field of required) {
    if (doc[field as keyof EndpointFile] === undefined || doc[field as keyof EndpointFile] === null) {
      throw new EndpointParseError(file, `Missing required field: "${field}"`);
    }
  }
  if (typeof doc.url !== "string") throw new EndpointParseError(file, '"url" must be text');

  const method = String(doc.method).toUpperCase();
  if (!isValidMethod(method)) {
    throw new EndpointParseError(
      file,
      `Invalid method "${method}". Must be one of GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS.`
    );
  }

  return {
    name: String(doc.name),
    method: method as EndpointFile["method"],
    url: doc.url,
    auth: readAuth(doc.auth, file),
    query: textMap(doc.query, "query", file),
    headers: textMap(doc.headers, "headers", file),
    body: doc.body ?? null,
    expect: readExpect(doc.expect, file),
    after: readAfter(doc.after, file),
    watch: typeof doc.watch === "boolean" ? doc.watch : undefined,
    mock: doc.mock as EndpointFile["mock"] | undefined,
  };
}

/** `name: value` is shorthand for a text variable. */
function readVariable(name: string, value: unknown, file: string): Variable {
  if (!isMap(value)) return { type: "text", value: value === null || value === undefined ? "" : String(value) };
  const type = String(value.type ?? "text").toLowerCase();
  if (type !== "text" && type !== "secret") throw new EndpointParseError(file, `Variable "${name}": type must be text or secret`);
  return (type === "secret" ? { ...value, type } : { ...value, type, value: String(value.value ?? "") }) as Variable;
}

export function parseEnvironmentFile(
  raw: string,
  file: string
): EnvironmentFile {
  const doc = readYaml(raw, file) as Partial<EnvironmentFile> | null;

  if (!isMap(doc)) {
    throw new EndpointParseError(file, "File is empty or not a YAML mapping");
  }
  return {
    // The file name identifies an environment; `name:` inside is optional.
    name: String(doc.name ?? file.replace(/^.*[\\/]/, "").replace(/\.ya?ml$/, "")),
    variables: Object.fromEntries(Object.entries((doc.variables ?? {}) as Record<string, unknown>).map(([k, v]) => [k, readVariable(k, v, file)])),
  };
}

const VALID_METHODS = new Set([
  "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS",
]);

function isValidMethod(m: string): m is EndpointFile["method"] {
  return VALID_METHODS.has(m) as boolean;
}

export class EndpointParseError extends Error {
  constructor(public readonly file: string, message: string) {
    super(`[${file}] ${message}`);
    this.name = "EndpointParseError";
  }
}

/**
 * Walk the .apilot/collections directory and build a registry of every
 * collection + endpoint.
 */
export class Registry {
  constructor(private files: FileResolver) {}

  /** Discover and index all collections and endpoints. */
  build(): ProjectRegistry {
    const projRaw = this.files.read(".apilot/apilot.yaml");
    const project: ApilotProject = (projRaw ? (readYaml(projRaw, ".apilot/apilot.yaml") as ApilotProject | null) : null) ?? {
      name: "apilot-project",
      codegen: {},
    };

    const collections: CollectionEntry[] = [];
    const endpoints: EndpointEntry[] = [];
    const environments: EnvironmentEntry[] = [];

    // --- Collections ---
    const collRoot = ".apilot/collections";
    if (this.files.exists(`${collRoot}/`)) {
      const topDirs = this.files.listDir(collRoot).sort();
      for (const dir of topDirs) {
        this._walkCollection(collRoot, dir, "", collections, endpoints);
      }
    }

    // --- Environments ---
    const envRoot = ".apilot/environments";
    if (this.files.exists(`${envRoot}/`)) {
      for (const file of this.files.listDir(envRoot)) {
        if (file.endsWith(".yaml") || file.endsWith(".yml")) {
          environments.push({
            name: file.replace(/\.(yaml|yml)$/, ""),
            path: `${envRoot}/${file}`,
          });
        }
      }
    }

    return {
      project,
      collections,
      endpoints,
      environments,
    };
  }

  /** Recursively walk collection folders. A folder is a collection if it
   * contains endpoint files or a `_folder.yaml`. */
  private _walkCollection(
    base: string,
    name: string,
    relPrefix: string,
    collections: CollectionEntry[],
    endpoints: EndpointEntry[]
  ): void {
    const path = `${base}/${relPrefix}${name}`;
    const entries = this.files.listDir(path);

    // Is this a collection? (has endpoint files or subfolders)
    // `_folder.yaml` may list `order: [slug, …]` so chained requests run in sequence.
    let order: string[] = [];
    try {
      order = (parseYaml(this.files.read(`${path}/_folder.yaml`) ?? "") as { order?: string[] } | null)?.order ?? [];
    } catch {
      /* invalid folder file - ignore ordering */
    }
    const rank = (f: string) => {
      const i = order.indexOf(f.replace(/\.(yaml|yml)$/, ""));
      return i === -1 ? order.length : i;
    };
    const endpointFiles = entries
      .filter((e) => /\.ya?ml$/.test(e) && !/^_folder\.ya?ml$/.test(e))
      .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const subFolders = entries.filter((e) => !e.includes(".")).sort();

    if (endpointFiles.length > 0 || subFolders.length > 0) {
      const collectionId = (relPrefix + name).replace(/^\//, "");
      collections.push({
        id: collectionId,
        name: name.charAt(0).toUpperCase() + name.slice(1),
        path: path,
      });

      for (const ef of endpointFiles) {
        const epId = `${collectionId}.${ef.replace(/\.(yaml|yml)$/, "")}`;
        const epFile = `${path}/${ef}`;
        const epRaw = this.files.read(epFile);
        let epName = ef.replace(/\.(yaml|yml)$/, "");
        let epMethod: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" = "GET";
        let epUrl = "";
        if (epRaw) {
          try {
            const doc = parseYaml(epRaw) as any;
            epName = doc.name ?? epName;
            epMethod = (doc.method ?? "GET").toUpperCase() as any;
            epUrl = doc.url ?? "";
          } catch {
            /* keep defaults */
          }
        }
        endpoints.push({
          id: epId,
          collectionId,
          name: epName,
          method: epMethod,
          url: epUrl,
          file: epFile,
        });
      }

      for (const sub of subFolders) {
        this._walkCollection(
          base,
          sub,
          `${relPrefix}${name}/`,
          collections,
          endpoints
        );
      }
    }
  }

  /** Load and parse a single endpoint file by its absolute repo path. */
  loadEndpoint(file: string): EndpointEntry {
    const ep = this.build().endpoints.find((e) => e.file === file);
    if (!ep) {
      throw new EndpointParseError(file, "Endpoint not found in registry");
    }
    return ep;
  }
}

export { parseYaml };
