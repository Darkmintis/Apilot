import type { ApilotProject, CollectionEntry, EndpointEntry } from "@darkmintis/apilot-core";

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void; getState(): any; setState(s: unknown): void };

const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : { postMessage: () => {}, getState: () => undefined, setState: () => {} };

let nextId = 1;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
const listeners = new Set<(msg: any) => void>();

window.addEventListener("message", (e: MessageEvent) => {
  const msg = e.data;
  if (msg?.type === "result") {
    const p = pending.get(msg.reqId);
    pending.delete(msg.reqId);
    if (msg.error) p?.reject(new Error(msg.error));
    else p?.resolve(msg.result);
  } else {
    listeners.forEach((l) => l(msg));
  }
});

/** Ask the extension host. `tool:<name>` runs the same tool the AI uses. */
export function call<T = any>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  const reqId = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(reqId, { resolve, reject });
    vscode.postMessage({ type: "call", reqId, method, args });
  });
}

export function onHostMessage(fn: (msg: any) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const persisted = { get: () => vscode.getState() ?? {}, set: (s: unknown) => vscode.setState(s) };

/** Native modal (webviews can't use window.confirm). */
export const confirm = (message: string, action: string, detail?: string): Promise<boolean> => call<boolean>("confirm", { message, action, detail });

/** Set by the endpoint editor so navigation can warn before dropping unsaved edits. */
export const unsaved = { current: false };

export type Health = { status?: number; state: "none" | "passed" | "failed" | "breaking" | "changed" };

export const HEALTH_LABEL: Record<Health["state"], string> = {
  none: "Never run",
  passed: "Matches baseline",
  failed: "Last run failed",
  breaking: "Breaking change",
  changed: "Changed (safe)",
};

/** One Apilot project found in the workspace. */
export interface ProjectInfo {
  id: string;
  name: string;
  root: string;
  relPath: string;
  hasApilot: boolean;
}

export interface AppState {
  hasProject: boolean;
  hasFolder: boolean;
  /** The active project's apilot.yaml. */
  project?: ApilotProject;
  /** Id of the project the panel is showing. */
  activeProject?: string;
  /** Every project in the workspace, including ones without `.apilot` yet. */
  projects?: ProjectInfo[];
  env?: string;
  environments?: string[];
  /** Environment per project - each project has its own environments. */
  projectEnvs?: Record<string, { env?: string; environments: string[] }>;
  /** The active project's collections. */
  collections?: CollectionEntry[];
  projectCollections?: Record<string, CollectionEntry[]>;
  /** Projects that could not be read. */
  errors?: string[];
  /** Set while the mock server runs. */
  mock?: { project: string; name: string; port: number; local: string; network: string[]; emulator: string } | null;
  endpoints?: (EndpointEntry & { health: Health; project: string })[];
}

export const pretty = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v, null, 2));

export const timeAgo = (iso: string): string => {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
};
