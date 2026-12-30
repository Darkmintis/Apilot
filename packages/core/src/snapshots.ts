/**
 * Snapshot store.
 *
 * Layout: .apilot/snapshots/<endpointId>/<timestamp>.<id>.json
 *         .apilot/snapshots/<endpointId>/baseline   (contains the baseline snapshot id)
 *         .apilot/snapshots/<endpointId>/accepted   (earlier baseline ids, oldest first)
 *
 * Retention (master plan §7.3): keep the newest N plus the current and earlier baselines.
 * Everything is redacted before it touches disk.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SnapshotMeta, SnapshotRaw, SnapshotRedacted } from "./types.js";
import { Redactor } from "./redaction.js";

/** How many earlier baselines keep counting. */
const ACCEPTED_KEPT = 10;

export class SnapshotStore {
  constructor(
    /** absolute path of the .apilot folder */
    private readonly apilotDir: string,
    private readonly retention = 20
  ) {}

  dir(endpointId: string): string {
    return join(this.apilotDir, "snapshots", ...endpointId.split("/"));
  }

  /** Redact and persist a run. Returns the stored (redacted) snapshot. */
  save(raw: SnapshotRaw, secretValues: Record<string, string>, revision?: number): SnapshotRedacted {
    const r = new Redactor({ secretValues });
    const redacted: SnapshotRedacted = {
      id: raw.id,
      endpointId: raw.endpointId,
      timestamp: raw.timestamp,
      revision,
      request: {
        method: raw.request.method,
        url: r.redactString(raw.request.url),
        headers: r.redactHeaders(raw.request.headers),
        body: raw.request.body === null ? null : r.redactBody(raw.request.body),
      },
      status: raw.status,
      headers: r.redactHeaders(raw.headers),
      body: r.redactObject(raw.body),
      timeMs: raw.timeMs,
      size: raw.size,
      passed: raw.passed,
      failures: raw.failures,
    };

    const dir = this.dir(raw.endpointId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${raw.timestamp.replace(/[:.]/g, "-")}.${raw.id}.json`), JSON.stringify(redacted, null, 2) + "\n");
    this.applyRetention(raw.endpointId);
    return redacted;
  }

  /** Newest first. */
  list(endpointId: string): SnapshotMeta[] {
    const baseline = this.baselineId(endpointId);
    const accepted = this.acceptedIds(endpointId);
    return this.all(endpointId)
      .map((s) => {
        return {
          id: s.id,
          endpointId: s.endpointId,
          timestamp: s.timestamp,
          status: s.status,
          size: s.size,
          timeMs: s.timeMs,
          passed: s.passed,
          revision: s.revision,
          baseline: s.id === baseline,
          accepted: s.id !== baseline && accepted.includes(s.id),
        };
      });
  }

  load(endpointId: string, id: string): SnapshotRedacted | undefined {
    const file = this.path(endpointId, id);
    return file ? readSnapshot(file) : undefined;
  }

  /** Absolute file path of a snapshot (used for the editor's native diff). */
  path(endpointId: string, id: string): string | undefined {
    return this.files(endpointId).find((f) => f.id === id)?.file;
  }

  latest(endpointId: string): SnapshotRedacted | undefined {
    for (const { file } of this.files(endpointId)) {
      const s = readSnapshot(file);
      if (s) return s;
    }
    return undefined;
  }

  /** How many responses are saved, without reading them. */
  count(endpointId: string): number {
    return this.files(endpointId).length;
  }

  /** Newest first. A file damaged by a merge conflict is skipped, not fatal. */
  all(endpointId: string): SnapshotRedacted[] {
    return this.files(endpointId).flatMap(({ file }) => readSnapshot(file) ?? []);
  }

  baselineId(endpointId: string): string | undefined {
    try {
      const id = readFileSync(join(this.dir(endpointId), "baseline"), "utf-8").trim();
      return this.path(endpointId, id) ? id : undefined;
    } catch {
      return undefined;
    }
  }

  /** The marker's path when it exists but names no readable response. */
  brokenBaseline(endpointId: string): string | undefined {
    const marker = join(this.dir(endpointId), "baseline");
    return existsSync(marker) && !this.baseline(endpointId) ? marker : undefined;
  }

  baseline(endpointId: string): SnapshotRedacted | undefined {
    const id = this.baselineId(endpointId);
    return id ? this.load(endpointId, id) : undefined;
  }

  setBaseline(endpointId: string, id: string): void {
    if (!this.path(endpointId, id)) throw new Error(`Snapshot "${id}" not found for ${endpointId}`);
    const previous = this.baselineId(endpointId);
    writeFileSync(join(this.dir(endpointId), "baseline"), id + "\n");
    if (!previous || previous === id) return;
    const earlier = this.acceptedIds(endpointId).filter((x) => x !== previous && x !== id && this.path(endpointId, x));
    writeFileSync(join(this.dir(endpointId), "accepted"), [...earlier, previous].slice(-ACCEPTED_KEPT).join("\n") + "\n");
  }

  /** Earlier baselines that still exist, oldest first. Deleting one forgets its shape. */
  accepted(endpointId: string): SnapshotRedacted[] {
    const baseline = this.baselineId(endpointId);
    return this.acceptedIds(endpointId).flatMap((id) => (id === baseline ? [] : this.load(endpointId, id) ?? []));
  }

  /** Lines that name no response (merge conflict markers) are ignored by the callers. */
  private acceptedIds(endpointId: string): string[] {
    try {
      return readFileSync(join(this.dir(endpointId), "accepted"), "utf-8").split("\n").map((l) => l.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  delete(endpointId: string, id: string): void {
    const file = this.path(endpointId, id);
    if (file) unlinkSync(file);
    if (this.baselineId(endpointId) === undefined) rmSync(join(this.dir(endpointId), "baseline"), { force: true });
  }

  private files(endpointId: string): { id: string; file: string }[] {
    const dir = this.dir(endpointId);
    if (!existsSync(dir)) return [];
    // File names start with the ISO timestamp, so a reverse sort is newest first.
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse()
      .map((f) => ({ id: f.slice(f.indexOf(".") + 1, -".json".length), file: join(dir, f) }));
  }

  private applyRetention(endpointId: string): void {
    const keep = new Set([this.baselineId(endpointId), ...this.acceptedIds(endpointId)]);
    const extra = this.files(endpointId).filter((f) => !keep.has(f.id)).slice(this.retention);
    for (const f of extra) unlinkSync(f.file);
  }
}

function readSnapshot(file: string): SnapshotRedacted | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as SnapshotRedacted;
  } catch {
    return undefined;
  }
}
