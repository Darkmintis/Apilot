import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

const definition = { name: "Create order", method: "POST", url: "{{baseUrl}}/orders", body: { qty: 1 }, expect: { status: 201, schema: "s.json" } };
const call = vi.fn((method: string, _args?: any) =>
  Promise.resolve(
    method === "endpoint" ? { id: "orders.create", file: "f.yaml", definition, snapshots: [], revisions: [], latest: null }
    : method === "run" ? { snapshot: { id: "s1", status: 201, headers: {}, body: {}, failures: [], timeMs: 1, size: 2, timestamp: "2026-01-01T00:00:00Z", request: { method: "POST", url: "u" } }, captured: {} }
    : { id: "orders.create" }
  )
);

vi.mock("../api", () => ({
  __esModule: true,
  call: (method: string, args?: any) => call(method, args),
  confirm: () => Promise.resolve(true),
  unsaved: { current: false },
  persisted: { get: () => ({}), set: () => {} },
  pretty: (v: unknown) => String(v),
  timeAgo: () => "now",
}));

import { EndpointView } from "./EndpointView";

const open = async () => {
  render(<EndpointView id="orders.create" env="dev" version={0} setView={() => {}} />);
  await screen.findByDisplayValue("Create order");
};
const sent = (method: string) => call.mock.calls.filter(([m]) => m === method).map(([, a]) => a);

describe("EndpointView editors", () => {
  afterEach(() => (cleanup(), call.mockClear()));

  it("never sends the previous body while the JSON on screen is broken, and keeps the typed text", async () => {
    await open();
    fireEvent.click(screen.getByRole("tab", { name: "Body" }));
    fireEvent.change(screen.getByLabelText("Request body"), { target: { value: '{"qty": 2,' } });
    fireEvent.click(screen.getByRole("tab", { name: "Params" }));
    fireEvent.click(screen.getByTitle("Send (Ctrl+Enter)"));
    await screen.findByText(/not valid JSON/);
    expect(sent("run")).toHaveLength(0);
    expect(sent("save")).toHaveLength(0);
    expect((screen.getByLabelText("Request body") as HTMLTextAreaElement).value).toBe('{"qty": 2,');

    fireEvent.change(screen.getByLabelText("Request body"), { target: { value: '{"qty": 2}' } });
    fireEvent.click(screen.getByTitle("Send (Ctrl+Enter)"));
    await waitFor(() => expect(sent("run")).toHaveLength(1));
    expect(sent("save")[0].body).toEqual({ qty: 2 });
  });

  it("clearing the expected status keeps the schema assertion", async () => {
    await open();
    fireEvent.click(screen.getByRole("tab", { name: "Tests" }));
    fireEvent.change(screen.getByLabelText("Expected status"), { target: { value: "" } });
    fireEvent.click(screen.getByTitle("Save (Ctrl+S)"));
    await waitFor(() => expect(sent("save")).toHaveLength(1));
    expect(sent("save")[0].expect).toEqual({ schema: "s.json" });
  });
});
