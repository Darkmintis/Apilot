/**
 * Mock server controller: starts a project's mock API on this machine's
 * network address so a phone or emulator can call it like a real backend.
 */

import * as vscode from "vscode";
import * as os from "node:os";
import { startMockServer, type MockHandle, type ProjectEntry, type ProjectHub } from "@darkmintis/apilot-core";

export function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((i) => i.family === "IPv4" && !i.internal)
    .map((i) => i.address);
}

/** What the panel shows while the mock server runs. */
export interface MockInfo {
  project: string;
  name: string;
  port: number;
  local: string;
  /** addresses other devices on the network can use */
  network: string[];
  emulator: string;
}

export class MockController implements vscode.Disposable {
  private handle: MockHandle | undefined;
  private running: MockInfo | undefined;
  /** Starts and stops run one after another, so a double click cannot leave a server behind. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly log = vscode.window.createOutputChannel("Apilot Mock");
  private readonly bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);

  constructor(private readonly hub: ProjectHub, private readonly changed: () => void = () => {}) {
    this.bar.command = "apilot.mock.stop";
  }

  info(): MockInfo | undefined {
    return this.running;
  }

  showLog(): void {
    this.log.show(true);
  }

  private set(info: MockInfo | undefined): void {
    this.running = info;
    void vscode.commands.executeCommand("setContext", "apilot.mockRunning", !!info);
    this.changed();
  }

  /** `quiet` skips the notification: the panel already shows the addresses. */
  async start(project: ProjectEntry, opts: { quiet?: boolean } = {}): Promise<void> {
    const launch = this.queue.then(() => this.launch(project));
    this.queue = launch.catch(() => {});
    const info = await launch;
    if (opts.quiet) return;
    const pick = await vscode.window.showInformationMessage(
      `Apilot mock server running on port ${info.port}.${info.network[0] ? ` Phones on your network: ${info.network[0]}` : ""}`,
      "Copy URL",
      "Show Log"
    );
    if (pick === "Copy URL") await vscode.env.clipboard.writeText(info.network[0] ?? info.local);
    if (pick === "Show Log") this.showLog();
  }

  stop(): Promise<void> {
    const done = this.queue.then(() => this.shutDown());
    this.queue = done.catch(() => {});
    return done;
  }

  private async launch(project: ProjectEntry): Promise<MockInfo> {
    await this.shutDown();
    const cfg = vscode.workspace.getConfiguration("apilot.mock");
    const host = cfg.get<boolean>("lan") === false ? "127.0.0.1" : "0.0.0.0";
    const ws = this.hub.workspace(project.id);
    const options = { host, onRequest: (e: { method: string; path: string; status: number; endpointId?: string }) => this.log.appendLine(`${e.status} ${e.method} ${e.path}${e.endpointId ? `  → ${e.endpointId}` : ""}`) };
    const wanted = cfg.get<number>("port") ?? 4010;
    try {
      this.handle = await startMockServer(ws, { ...options, port: wanted });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
      this.handle = await startMockServer(ws, { ...options, port: 0 });
    }
    const { port, routes } = this.handle;
    const info: MockInfo = {
      project: project.id,
      name: project.name,
      port,
      local: `http://localhost:${port}`,
      network: host === "0.0.0.0" ? lanAddresses().map((a) => `http://${a}:${port}`) : [],
      emulator: `http://10.0.2.2:${port}`,
    };
    this.log.appendLine(`Mock server for "${project.name}" is running (${routes.length} routes).`);
    this.log.appendLine(`  This machine:      ${info.local}`);
    for (const u of info.network) this.log.appendLine(`  Phone, same Wi-Fi: ${u}`);
    this.log.appendLine(`  Android emulator:  ${info.emulator}`);
    this.log.appendLine("Set your app's base URL to one of these. Responses come from each endpoint's mock: block, else its baseline.");
    this.bar.text = `$(radio-tower) Mock :${port}`;
    this.bar.tooltip = "Apilot mock server running - click to stop";
    this.bar.show();
    this.set(info);
    return info;
  }

  private async shutDown(): Promise<void> {
    const h = this.handle;
    this.handle = undefined;
    this.bar.hide();
    if (!h) return;
    this.set(undefined);
    await h.close();
    this.log.appendLine("Mock server stopped.");
  }

  dispose(): void {
    void this.shutDown();
    this.log.dispose();
    this.bar.dispose();
  }
}
