import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLAUDE_SKILL, MARKER, SHARED_SKILL, removeAiFiles, writeAiFiles } from "./index";

function project(...dirs: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "apilot-skill-"));
  for (const d of dirs) mkdirSync(join(root, d), { recursive: true });
  return root;
}
const has = (root: string, p: string) => existsSync(join(root, p));
const put = (root: string, p: string, text: string) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), text);
};

describe("AI skill files", () => {
  it("adds one shared skill to a project with no assistant folders", () => {
    const root = project();
    expect(writeAiFiles(root)).toEqual([SHARED_SKILL]);
    for (const dir of [".claude", ".cursor", ".github"]) expect(has(root, dir)).toBe(false);
  });

  it("adds only the Claude copy to a Claude Code project", () => {
    const root = project(".claude");
    expect(writeAiFiles(root)).toEqual([CLAUDE_SKILL]);
    expect(has(root, ".agents")).toBe(false);
  });

  it("never brings back a deleted folder unless asked", () => {
    const root = project();
    writeAiFiles(root);
    rmSync(join(root, ".agents"), { recursive: true });
    expect(writeAiFiles(root)).toEqual([]);
    expect(has(root, ".agents")).toBe(false);
    expect(writeAiFiles(root, { restore: true })).toEqual([SHARED_SKILL]);
  });

  it("respects folders deleted after a 0.2.0 setup, and refreshes what was kept", () => {
    const root = project();
    put(root, CLAUDE_SKILL, `old\n${MARKER}\n`);
    expect(writeAiFiles(root)).toEqual([CLAUDE_SKILL]);
    for (const dir of [".agents", ".cursor", ".github"]) expect(has(root, dir)).toBe(false);
  });

  it("stays removed, and keeps a file the developer took over", () => {
    const root = project(".claude");
    put(root, SHARED_SKILL, "my own notes\n");
    writeAiFiles(root);
    removeAiFiles(root);
    expect(readFileSync(join(root, SHARED_SKILL), "utf-8")).toBe("my own notes\n");
    expect(has(root, ".claude")).toBe(false);
    mkdirSync(join(root, ".claude"));
    expect(writeAiFiles(root)).toEqual([]);
  });
});
