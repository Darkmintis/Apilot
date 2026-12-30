import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "@darkmintis/apilot-core";
import { callTool } from "./tools.js";

function project() {
  const ws = new Workspace(mkdtempSync(join(tmpdir(), "apilot-tools-")));
  ws.init("t");
  return ws;
}
const call = (ws: Workspace, name: string, args: Record<string, unknown>) => callTool(ws, name, args) as Promise<any>;

describe("tool arguments from a model", () => {
  it("names a missing or mistyped argument instead of failing later", async () => {
    const ws = project();
    await expect(call(ws, "add_endpoint", { name: "x", method: "GET" })).rejects.toThrow(/needs "url"/);
    await expect(call(ws, "add_endpoint", { name: "x", method: "GET", url: "http://a", headers: '{"a":"b"}' })).rejects.toThrow(/"headers" must be an object/);
    await expect(call(ws, "add_endpoint", { name: "x", method: "FETCH", url: "http://a" })).rejects.toThrow(/one of GET/);
    await expect(call(ws, "diff_revisions", { endpointId: "example.get-todo", from: "one" })).rejects.toThrow(/"from" must be a number/);
  });

  it("accepts unambiguous spellings", async () => {
    const ws = project();
    const made = await call(ws, "add_endpoint", { collection: "a", name: "x", method: "post", url: "http://a", body: { n: 1 } });
    expect(ws.endpoint(made.id).definition.method).toBe("POST");
  });

  it("removes fields by name, or with null", async () => {
    const ws = project();
    await call(ws, "update_endpoint", { endpointId: "example.get-todo", remove: ["headers"] });
    await call(ws, "update_endpoint", { endpointId: "example.get-todo", expect: null });
    const def = ws.endpoint("example.get-todo").definition;
    expect(def.headers).toBeUndefined();
    expect(def.expect).toBeUndefined();
    await expect(call(ws, "update_endpoint", { endpointId: "example.get-todo", remove: ["url"] })).rejects.toThrow(/required/);
  });

  it("keeps a variable's type when none is given, and never takes a secret value", async () => {
    const ws = project();
    await expect(call(ws, "set_variable", { name: "authToken", value: "sk-123456" })).rejects.toThrow(/Secret values/);
    expect(ws.environment("dev").variables.authToken).toEqual({ type: "secret" });
  });

  it("reports the environment name that was really created", async () => {
    expect(await call(project(), "create_environment", { name: "My Staging" })).toEqual({ created: "my-staging" });
  });

  it("uses the environment the editor has selected for the endpoint's project", async () => {
    const ws = project();
    ws.createEnvironment("qa", "dev");
    await ws.setVariable("qa", "baseUrl", "text", "http://127.0.0.1:1");
    await expect(callTool(ws, "run_endpoint", { endpointId: "example.get-todo" }, { envFor: () => "qa" })).rejects.toThrow(/127\.0\.0\.1:1/);
  });
});
