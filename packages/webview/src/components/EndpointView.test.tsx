import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

const definition = { name: "Get order", method: "GET", url: "{{baseUrl}}/orders/1", mock: { status: 201, body: { id: 7 } }, watch: false };
const call = vi.fn((method: string, _args?: any) =>
  Promise.resolve(method === "endpoint" ? { id: "orders.get", file: "f.yaml", definition, snapshots: [], revisions: [], latest: null } : { id: "orders.get" })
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

describe("EndpointView save", () => {
  afterEach(cleanup);

  it("keeps the fields the panel has no editor for", async () => {
    render(<EndpointView id="orders.get" env="dev" version={0} setView={() => {}} />);
    fireEvent.change(await screen.findByDisplayValue("Get order"), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByTitle("Save (Ctrl+S)"));
    await waitFor(() => expect(call.mock.calls.some(([m]) => m === "save")).toBe(true));
    const sent = call.mock.calls.find(([m]) => m === "save")![1];
    expect(sent).toMatchObject({ name: "Renamed", mock: definition.mock, watch: false });
  });
});
