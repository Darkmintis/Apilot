/**
 * Structural diff engine.
 *
 * Compares the inferred schemas of two responses and classifies every change
 * as breaking, warning, non-breaking, or info (master plan §7.4). Working on
 * schemas rather than raw values means every array item is considered and
 * value-only changes (a different name, a new id) never raise an alarm.
 *
 * One response cannot show which fields are optional, so every response that
 * was accepted as a baseline still counts: the latest one is compared to what
 * all of them allow. A response nobody accepted never widens that.
 */

import type {
  ApilotSchema,
  BreakingLevel,
  ChangeKind,
  DiffChange,
  DiffResult,
  SnapshotRedacted,
} from "./types.js";
import { inferSchema } from "./schema.js";

export interface DiffOptions {
  endpointId: string;
  from: SnapshotRedacted;
  to: SnapshotRedacted;
  /** Earlier baselines, oldest first. What they allowed stays allowed. */
  accepted?: SnapshotRedacted[];
  /** Pre-merged schemas (e.g. learned from many samples). Inferred from the bodies when omitted. */
  fromSchema?: ApilotSchema;
  toSchema?: ApilotSchema;
}

export type DiffClassifier = (kind: ChangeKind) => BreakingLevel;

const DEFAULT_LEVELS: Record<ChangeKind, BreakingLevel> = {
  fieldRemoved: "breaking",
  fieldTypeChanged: "breaking",
  nonNullableToNullable: "breaking",
  enumValueRemoved: "info",
  statusChanged: "breaking",
  errorShapeChanged: "breaking",
  renamed: "breaking",
  enumValueAdded: "warning",
  fieldAdded: "nonBreaking",
  nullableToNonNullable: "nonBreaking",
  unchanged: "info",
};

export class Differ {
  constructor(private readonly classify: DiffClassifier = (k) => DEFAULT_LEVELS[k]) {}

  diff(opts: DiffOptions): DiffResult {
    const changes: DiffChange[] = [];
    const push = (path: string, kind: ChangeKind, description: string, extra: Partial<DiffChange> = {}) =>
      changes.push({ path, kind, level: this.classify(kind), description, ...extra });

    const accepted = (opts.accepted ?? []).filter((s) => isOk(s.status) === isOk(opts.from.status));
    const seenBefore = isOk(opts.to.status) && isOk(opts.from.status) && accepted.some((s) => s.status === opts.to.status);

    if (opts.from.status !== opts.to.status && !seenBefore) {
      push("@status", "statusChanged", `Status changed from ${opts.from.status} to ${opts.to.status}`,
        { fromValue: opts.from.status, toValue: opts.to.status });
      // Crossing the ok↔error boundary changes the response shape by nature:
      // a success body and an error body are structurally different contracts.
      if (isOk(opts.from.status) !== isOk(opts.to.status)) {
        push("@body", "errorShapeChanged", `Response shape changed from ${isOk(opts.from.status) ? "success" : "error"} to ${isOk(opts.to.status) ? "success" : "error"}.`,
          { fromValue: `${opts.from.status} (${isOk(opts.from.status) ? "ok" : "error"}) body`, toValue: `${opts.to.status} (${isOk(opts.to.status) ? "ok" : "error"}) body` });
      }
    }

    // An error response has a different shape by nature; comparing it to a
    // success body would only produce noise on top of the status change.
    if (isOk(opts.from.status) === isOk(opts.to.status)) {
      const fromSchema = opts.fromSchema ?? [...accepted, opts.from].map((s) => inferSchema(s.body)).reduce(learn);
      const toSchema = opts.toSchema ?? inferSchema(opts.to.body);
      compare(fromSchema, toSchema, "$", push, accepted.length > 0);
    }

    const summary: Record<BreakingLevel, number> = { breaking: 0, warning: 0, nonBreaking: 0, info: 0 };
    for (const c of changes) summary[c.level]++;

    return {
      fromId: opts.from.id,
      toId: opts.to.id,
      endpointId: opts.endpointId,
      breaking: summary.breaking > 0,
      changes,
      summary,
    };
  }
}

type Push = (path: string, kind: ChangeKind, description: string, extra?: Partial<DiffChange>) => void;

/**
 * What is expected once `next` is accepted on top of `known`: the shape of
 * `next`, plus what `known` already allowed (a field missing or null, a
 * decimal). A changed type comes from `next`: accepting it means the API changed.
 */
function learn(known: ApilotSchema, next: ApilotSchema): ApilotSchema {
  const nullable = known.nullable || next.nullable;
  // No type means only null was seen: keep what the other one knows.
  if (!next.type) return { ...known, nullable };
  if (!known.type) return { ...next, nullable };
  if (known.type !== next.type) {
    const numeric = [known.type, next.type].every((t) => t === "integer" || t === "number");
    return { ...next, type: numeric ? "number" : next.type, nullable };
  }
  if (next.type === "array") {
    const items = known.items && next.items ? learn(known.items, next.items) : next.items ?? known.items;
    return { ...next, items, nullable };
  }
  if (next.type !== "object") {
    const values = known.enum && next.enum ? [...new Set([...known.enum, ...next.enum])] : undefined;
    return { ...next, enum: values, nullable };
  }
  const before = known.properties ?? {};
  const after = next.properties ?? {};
  const properties: Record<string, ApilotSchema> = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[k];
    const b = after[k];
    properties[k] = a && b ? { ...learn(a, b), optional: a.optional || b.optional } : a ? { ...a, optional: true } : b!;
  }
  const required = next.required.filter((k) => !(k in before) || known.required.includes(k));
  return { ...next, properties, required, nullable };
}

/** `learned`: `from` is merged from several responses, so null there means "may be null". */
function compare(from: ApilotSchema, to: ApilotSchema, path: string, push: Push, learned = false): void {
  const fromType = from.type;
  const toType = to.type;

  // Nullability. A schema with no type was only ever seen as null.
  if (!from.nullable && to.nullable && fromType) {
    push(path, "nonNullableToNullable", `"${path}" can now be null.`, { fromValue: fromType, toValue: `${toType ?? fromType} | null` });
  } else if (!learned && from.nullable && !to.nullable && toType && fromType) {
    push(path, "nullableToNonNullable", `"${path}" is no longer null.`, { fromValue: `${fromType} | null`, toValue: toType });
  }
  if (!fromType || !toType) return;

  if (fromType !== toType) {
    if (fromType === "number" && toType === "integer") return; // ints are valid numbers
    // Usually ordinary data (a price of 20, then 19.5), but it still breaks a typed int.
    const widened = fromType === "integer" && toType === "number";
    push(path, "fieldTypeChanged", `"${path}" changed type from ${fromType} to ${toType}.`, { fromValue: fromType, toValue: toType, ...(widened && { level: "warning" }) });
    return;
  }

  if (fromType === "object") {
    const fp = from.properties ?? {};
    const tp = to.properties ?? {};
    // Already seen missing, in an accepted response or in some items of a list.
    const optional = (k: string) => fp[k]!.optional || (!from.required.includes(k) && !fp[k]!.nullable);
    const removed = Object.keys(fp).filter((k) => !(k in tp) && !optional(k));
    const added = Object.keys(tp).filter((k) => !(k in fp));

    // ponytail: rename = exactly one removed + one added of the same type in the same object.
    // Upgrade path: compare sample values when snapshots carry them.
    if (removed.length === 1 && added.length === 1 && fp[removed[0]!]!.type === tp[added[0]!]!.type) {
      push(`${path}.${removed[0]}`, "renamed", `"${removed[0]}" was likely renamed to "${added[0]}".`,
        { fromValue: removed[0], toValue: added[0], confidence: 0.6 });
    } else {
      for (const k of removed) push(`${path}.${k}`, "fieldRemoved", `Field "${k}" was removed.`, { fromValue: fp[k]!.type });
      for (const k of added) push(`${path}.${k}`, "fieldAdded", `Field "${k}" was added.`, { toValue: tp[k]!.type });
    }

    for (const k of Object.keys(fp)) {
      if (!(k in tp)) continue;
      const childPath = `${path}.${k}`;
      const wasRequired = from.required.includes(k);
      const isRequired = to.required.includes(k);
      // Only report "became optional" when nullability didn't already explain it.
      if (wasRequired && !isRequired && !tp[k]!.nullable) {
        push(childPath, "nonNullableToNullable", `"${childPath}" is no longer always present.`);
      }
      compare(fp[k]!, tp[k]!, childPath, push, learned);
    }
  } else if (fromType === "array") {
    if (from.items && to.items) compare(from.items, to.items, `${path}[]`, push, learned);
  } else if (from.enum && to.enum) {
    for (const v of to.enum) if (!from.enum.includes(v)) push(path, "enumValueAdded", `New value ${JSON.stringify(v)} for "${path}".`, { toValue: v });
    for (const v of from.enum) if (!to.enum.includes(v)) push(path, "enumValueRemoved", `Value ${JSON.stringify(v)} for "${path}" was not seen in the newer response.`, { fromValue: v });
  }
}

function isOk(status: number): boolean {
  return status >= 200 && status < 400;
}
