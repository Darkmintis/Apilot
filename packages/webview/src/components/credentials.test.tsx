import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

let definition: any;
let variables: any[] = [];
const call = vi.fn((method: string, args?: any) => {
  if (method === "endpoint") return Promise.resolve({ id: "a.x", file: "f.yaml", definition, snapshots: [], revisions: [], latest: null });
  if (method === "variables") return Promise.resolve({ variables: [...variables] });
  if (method === "setSecret") variables = [...variables.filter((v) => v.name !== args.name), { name: args.name, type: "secret", hasValue: true }];
  return Promise.resolve({ id: "a.x" });
});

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

async function open(def: Record<string, unknown>, tab: string) {
  definition = { name: "X", method: "GET", url: "{{baseUrl}}/x", ...def };
  render(<EndpointView id="a.x" env="dev" version={0} setView={() => {}} />);
  await screen.findByDisplayValue("X");
  fireEvent.click(screen.getByRole("tab", { name: new RegExp(`^${tab}`) }));
}
const sent = (method: string) => call.mock.calls.filter(([m]) => m === method).map(([, a]) => a);
const save = async () => {
  fireEvent.click(screen.getByTitle("Save (Ctrl+S)"));
  await waitFor(() => expect(sent("save")).toHaveLength(1));
  return sent("save")[0];
};

describe("credentials", () => {
  afterEach(() => (cleanup(), call.mockClear(), (variables = [])));

  it("a pasted token goes to the keychain, never into the endpoint", async () => {
    await open({ auth: { type: "bearer", token: "{{authToken}}" } }, "Auth");
    const box = screen.getByLabelText("Token");
    fireEvent.change(box, { target: { value: "sk-PASTED-123456" } });
    fireEvent.blur(box);
    await screen.findByText(/Saved in your OS keychain/);
    expect(sent("setSecret")).toEqual([{ env: "dev", project: undefined, name: "authToken", value: "sk-PASTED-123456" }]);
    expect((screen.getByLabelText("Token") as HTMLInputElement).value).toBe("");
    expect(JSON.stringify(sent("save"))).not.toContain("sk-PASTED");
  });

  it("offers to move a token typed into a header, keeping the scheme", async () => {
    await open({ headers: { Authorization: "Bearer sk-LITERAL-999999" } }, "Headers");
    fireEvent.click(await screen.findByRole("button", { name: "Move to keychain" }));
    await waitFor(() => expect(sent("setSecret")).toHaveLength(1));
    expect(sent("setSecret")[0]).toMatchObject({ name: "authToken", value: "sk-LITERAL-999999" });
    await screen.findByDisplayValue("Bearer {{authToken}}");
    expect((await save()).headers).toEqual({ Authorization: "Bearer {{authToken}}" });
  });

  it("an empty value does not write over a saved secret", async () => {
    variables = [{ name: "basicPassword", type: "secret", hasValue: true }];
    await open({ auth: { type: "basic", username: "u", password: "" } }, "Auth");
    const box = screen.getByLabelText("Password");
    fireEvent.change(box, { target: { value: "new-one-123" } });
    fireEvent.blur(box);
    await waitFor(() => expect(sent("setSecret")[0]).toMatchObject({ name: "basicPassword2" }));
  });

  it("gives custom-header auth a paste box", async () => {
    await open({ auth: { type: "custom", headers: { Authorization: "{{authHeader}}" } } }, "Auth");
    expect(await screen.findByLabelText("authHeader")).toHaveProperty("type", "password");
  });

  it("does not overwrite a secret that already holds something", async () => {
    variables = [{ name: "password", type: "secret", hasValue: true }];
    await open({ method: "POST", body: { user: "a", password: "hunter2-literal" } }, "Body");
    fireEvent.click(await screen.findByRole("button", { name: "Move to keychain" }));
    await waitFor(() => expect(sent("setSecret")[0]).toMatchObject({ name: "password2" }));
    await waitFor(async () => expect(screen.queryByRole("button", { name: "Move to keychain" })).toBeNull());
    expect((await save()).body).toEqual({ user: "a", password: "{{password2}}" });
  });
});
