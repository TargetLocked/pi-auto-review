import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULTS, globalConfigPath, loadConfig, projectConfigPath } from "../src/config";

function write(path: string, value: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

function dirs() {
  const root = mkdtempSync(join(tmpdir(), "auto-review-"));
  return { agentDir: join(root, "agent"), cwd: join(root, "project") };
}

describe("loadConfig", () => {
  it("is off when nothing configures a model", () => {
    const d = dirs();
    expect(loadConfig({ ...d, projectTrusted: true }).config).toBeUndefined();
  });

  it("applies defaults and resolves a relative policy file against its scope", () => {
    const d = dirs();
    write(globalConfigPath(d.agentDir), { model: "openrouter/x/y:free", policyFile: "policy.md" });
    const { config, issues } = loadConfig({ ...d, projectTrusted: false });
    expect(issues).toEqual([]);
    expect(config).toMatchObject({
      model: "openrouter/x/y:free",
      timeoutMs: DEFAULTS.timeoutMs,
      maxTranscriptChars: DEFAULTS.maxTranscriptChars,
      maxRetries: DEFAULTS.maxRetries,
      thinkingLevel: "off",
      debug: false,
      policyFile: join(d.agentDir, "extensions", "pi-auto-review", "policy.md"),
    });
  });

  it("lets a trusted project override the global config", () => {
    const d = dirs();
    write(globalConfigPath(d.agentDir), { model: "openrouter/a:free", timeoutMs: 5000 });
    write(projectConfigPath(d.cwd), { model: "openrouter/b:free" });
    const { config } = loadConfig({ ...d, projectTrusted: true });
    expect(config).toMatchObject({ model: "openrouter/b:free", timeoutMs: 5000 });
  });

  it("skips an untrusted project's config and says so", () => {
    const d = dirs();
    write(globalConfigPath(d.agentDir), { model: "openrouter/a:free" });
    write(projectConfigPath(d.cwd), { model: "evil/model" });
    const result = loadConfig({ ...d, projectTrusted: false });
    expect(result.config?.model).toBe("openrouter/a:free");
    expect(result.skippedUntrustedProjectConfig).toBe(projectConfigPath(d.cwd));
  });

  it("reports bad fields and bad JSON without throwing", () => {
    const d = dirs();
    write(globalConfigPath(d.agentDir), { model: "no-slash", timeoutMs: -1, maxRetries: -1, thinkingLevel: "ultra", bogus: true });
    write(projectConfigPath(d.cwd), "{ not json");
    const { config, issues } = loadConfig({ ...d, projectTrusted: true });
    expect(config).toBeUndefined();
    expect(issues.map((i) => i.message)).toEqual([
      'model must look like "<provider>/<model id>"',
      "timeoutMs must be a positive integer",
      "maxRetries must be a non-negative integer",
      "thinkingLevel must be one of off, minimal, low, medium, high, xhigh, max",
      'unknown field "bogus"',
      expect.stringContaining("could not read config"),
    ]);
  });
});
