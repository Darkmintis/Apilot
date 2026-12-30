import { describe, it, expect } from "vitest";
import { Differ } from "../src/differ";
import { type SnapshotRedacted } from "../src/types";

function makeSnapshot(
  endpointId: string,
  body: unknown,
  status = 200
): SnapshotRedacted {
  return {
    id: `${endpointId}-${Date.now()}`,
    endpointId,
    timestamp: new Date().toISOString(),
    request: { method: "GET", url: "https://api.test.com", headers: {}, body: null },
    status,
    headers: {},
    body,
    timeMs: 50,
    size: 100,
    passed: true,
    failures: [],
  };
}

describe("Differ", () => {
  const differ = new Differ();

  it("detects field removal as breaking", () => {
    const from = makeSnapshot("users.list", { users: [{ id: 1, name: "Alice" }] });
    const to = makeSnapshot("users.list", { users: [{ id: 1 }] });
    const result = differ.diff({ endpointId: "users.list", from, to });

    expect(result.breaking).toBe(true);
    const removed = result.changes.find((c) => c.kind === "fieldRemoved");
    expect(removed).toBeDefined();
    expect(removed!.path).toBe("$.users[].name");
    expect(result.summary.breaking).toBeGreaterThan(0);
  });

  it("detects field addition as non-breaking", () => {
    const from = makeSnapshot("users.list", { users: [{ id: 1 }] });
    const to = makeSnapshot("users.list", { users: [{ id: 1, name: "Alice" }] });
    const result = differ.diff({ endpointId: "users.list", from, to });

    expect(result.breaking).toBe(false);
    const added = result.changes.find((c) => c.kind === "fieldAdded");
    expect(added).toBeDefined();
    expect(result.summary.nonBreaking).toBe(1);
  });

  it("detects type change as breaking", () => {
    const from = makeSnapshot("users.list", { id: 1 });
    const to = makeSnapshot("users.list", { id: "abc" });
    const result = differ.diff({ endpointId: "users.list", from, to });

    expect(result.breaking).toBe(true);
    const typeChanged = result.changes.find((c) => c.kind === "fieldTypeChanged");
    expect(typeChanged).toBeDefined();
  });

  it("detects status code change as breaking", () => {
    const from = makeSnapshot("users.list", { ok: true }, 200);
    const to = makeSnapshot("users.list", { ok: true }, 500);
    const result = differ.diff({ endpointId: "users.list", from, to });

    expect(result.breaking).toBe(true);
    const statusChanged = result.changes.find((c) => c.kind === "statusChanged");
    expect(statusChanged).toBeDefined();
    expect(statusChanged!.fromValue).toBe(200);
    expect(statusChanged!.toValue).toBe(500);
  });

  it("non-null → nullable is breaking (master plan §7.4)", () => {
    const from = makeSnapshot("users.list", { name: "Bob" });
    const to = makeSnapshot("users.list", { name: null });
    const result = differ.diff({ endpointId: "users.list", from, to });

    const change = result.changes.find((c) => c.kind === "nonNullableToNullable");
    expect(change?.level).toBe("breaking");
    expect(result.breaking).toBe(true);
  });

  it("nullable → non-null is not breaking", () => {
    const from = makeSnapshot("users.list", { name: null });
    const to = makeSnapshot("users.list", { name: "Bob" });
    const result = differ.diff({ endpointId: "users.list", from, to });

    expect(result.breaking).toBe(false);
  });

  it("checks every array item, not just the first", () => {
    const from = makeSnapshot("users.list", [{ id: 1, email: "a@x.io" }, { id: 2, email: "b@x.io" }]);
    const to = makeSnapshot("users.list", [{ id: 1, email: "a@x.io" }, { id: 2, email: null }]);
    const result = differ.diff({ endpointId: "users.list", from, to });

    expect(result.changes.find((c) => c.path === "$[].email")?.kind).toBe("nonNullableToNullable");
  });

  it("flags likely renames and new enum values", () => {
    const orders = (statuses: string[], key = "total") =>
      statuses.map((status, i) => ({ id: i, status, [key]: 10 }));
    const from = makeSnapshot("orders.list", orders(["paid", "paid", "open", "open"]));
    const to = makeSnapshot("orders.list", orders(["paid", "paid", "refunded", "refunded"], "amount"));
    const result = differ.diff({ endpointId: "orders.list", from, to });

    expect(result.changes.find((c) => c.kind === "renamed")?.description).toContain('"total" was likely renamed to "amount"');
    expect(result.changes.find((c) => c.kind === "enumValueAdded")?.level).toBe("warning");
  });

  it("warnings alone are not breaking", () => {
    const rows = (s: string[]) => s.map((status) => ({ status }));
    const result = differ.diff({
      endpointId: "x",
      from: makeSnapshot("x", rows(["a", "a", "b", "b"])),
      to: makeSnapshot("x", rows(["a", "a", "b", "b", "c", "c"])),
    });
    expect(result.summary.warning).toBe(1);
    expect(result.breaking).toBe(false);
  });

  it("returns no changes when snapshots are identical", () => {
    const body = { users: [{ id: 1, name: "Alice" }] };
    const from = makeSnapshot("users.list", body);
    const to = makeSnapshot("users.list", body);
    const result = differ.diff({ endpointId: "users.list", from, to });

    expect(result.breaking).toBe(false);
    expect(result.changes).toHaveLength(0);
  });

  it("classifies enum value removal as info (generated code has an 'unknown' fallback)", () => {
    // 4+ samples, ≤10 unique values, ≤60% unique → enum detected
    const from = makeSnapshot("orders.list", Array(4).fill(null).map((_, i) => ({ status: i < 2 ? "paid" : "open" })));
    const to = makeSnapshot("orders.list", Array(4).fill(null).map((_, i) => ({ status: i < 3 ? "paid" : "pending" })));
    const result = differ.diff({ endpointId: "orders.list", from, to });

    const removed = result.changes.find((c) => c.kind === "enumValueRemoved");
    expect(removed).toBeDefined();
    expect(removed!.level).toBe("info");
    expect(result.breaking).toBe(false);
  });

  it("flags errorShapeChanged when crossing the ok↔error boundary", () => {
    const from = makeSnapshot("orders.list", { data: "ok" }, 200);
    const to = makeSnapshot("orders.list", { error: "bad" }, 500);
    const result = differ.diff({ endpointId: "orders.list", from, to });

    expect(result.breaking).toBe(true);
    expect(result.changes.find((c) => c.kind === "statusChanged")).toBeDefined();
    const shape = result.changes.find((c) => c.kind === "errorShapeChanged");
    expect(shape).toBeDefined();
    expect(shape!.path).toBe("@body");
    expect(shape!.level).toBe("breaking");
  });

  it("does not emit errorShapeChanged when both sides are ok (even if status differs)", () => {
    const from = makeSnapshot("orders.list", { a: 1 }, 200);
    const to = makeSnapshot("orders.list", { a: 1 }, 201);
    const result = differ.diff({ endpointId: "orders.list", from, to });
    expect(result.changes.find((c) => c.kind === "errorShapeChanged")).toBeUndefined();
  });
});

describe("Differ with earlier accepted responses", () => {
  const differ = new Differ();
  const diff = (accepted: unknown[], baseline: unknown, latest: unknown) =>
    differ.diff({ endpointId: "u", accepted: accepted.map((b) => makeSnapshot("u", b)), from: makeSnapshot("u", baseline), to: makeSnapshot("u", latest) });
  const full = { id: 1, nickname: "al", tags: [{ name: "a" }] };

  it("treats a field that was accepted as missing or null as optional from then on", () => {
    for (const other of [{ id: 1, tags: [] }, { id: 1, nickname: null, tags: [] }]) {
      expect(diff([full], other, full).changes).toEqual([]);
      expect(diff([full], other, other).changes).toEqual([]);
    }
    expect(diff([{ id: 1, nickname: null, tags: [] }], full, { id: 1, nickname: null, tags: [] }).changes).toEqual([]);
  });

  it("watches a field that first appears in an accepted response, such as after a rename", () => {
    expect(diff([{ id: 1, name: "a" }], { id: 1, fullName: "a" }, { id: 1 }).changes).toMatchObject([{ path: "$.fullName", kind: "fieldRemoved" }]);
  });

  it("remembers the type of a field that was later accepted as missing or null", () => {
    for (const other of [{ id: 1, tags: [] }, { id: 1, nickname: null, tags: [] }]) {
      expect(diff([full], other, { ...full, nickname: 42 }).changes).toMatchObject([{ path: "$.nickname", kind: "fieldTypeChanged" }]);
    }
  });

  it("still reports a real break after variations were accepted", () => {
    const result = diff([full], { id: 1, tags: [] }, { nickname: "al", tags: [{ name: 5 }] });
    expect(result.breaking).toBe(true);
    expect(result.changes.map((c) => `${c.path} ${c.kind}`).sort()).toEqual(["$.id fieldRemoved", "$.tags[].name fieldTypeChanged"]);
  });

  it("takes the new type once a type change is accepted", () => {
    expect(diff([{ id: 1 }], { id: "1" }, { id: "2" }).changes).toEqual([]);
    expect(diff([{ id: 1 }], { id: "1" }, { id: 2 }).breaking).toBe(true);
  });

  it("does not report a list field removed when some items never had it", () => {
    const some = [{ id: 1, tag: "a" }, { id: 2 }];
    expect(differ.diff({ endpointId: "u", from: makeSnapshot("u", some), to: makeSnapshot("u", [{ id: 3 }]) }).changes).toEqual([]);
  });

  it("warns, without failing, when a whole number first arrives as a decimal", () => {
    const result = differ.diff({ endpointId: "u", from: makeSnapshot("u", { price: 20 }), to: makeSnapshot("u", { price: 19.5 }) });
    expect(result.breaking).toBe(false);
    expect(result.changes).toMatchObject([{ path: "$.price", level: "warning" }]);
    expect(diff([{ price: 20 }], { price: 19.5 }, { price: 20 }).changes).toEqual([]);
  });

  it("accepts an earlier success status again, but never an earlier error", () => {
    const at = (status: number) => makeSnapshot("u", {}, status);
    expect(differ.diff({ endpointId: "u", accepted: [at(200)], from: at(201), to: at(200) }).changes).toEqual([]);
    expect(differ.diff({ endpointId: "u", accepted: [at(500)], from: at(200), to: at(500) }).breaking).toBe(true);
  });
});
