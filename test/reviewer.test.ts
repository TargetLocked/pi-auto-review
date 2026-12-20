import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { AutoReviewConfig } from "../src/config";
import { loadBundledPrompts } from "../src/prompt";
import {
  type CompleteFn,
  createReviewer,
  DECISION_EVENT,
  type SessionView,
} from "../src/reviewer";

const config: AutoReviewConfig = {
  model: "openrouter/google/gemma-4-31b-it:free",
  timeoutMs: 1_000,
  maxTranscriptChars: 20_000,
  maxRetries: 2,
  thinkingLevel: "off",
  debug: true,
};

const fakeModel = { id: "google/gemma-4-31b-it:free", provider: "openrouter", api: "openai-completions" };

function session(overrides: Partial<SessionView> = {}): SessionView {
  return {
    cwd: "/work/project",
    sessionId: "sess-1",
    registry: {
      find: (provider, id) =>
        provider === "openrouter" && id === fakeModel.id ? (fakeModel as any) : undefined,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
    },
    getMessages: () => [
      { role: "user", content: "Delete the build folder" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "rm -rf build" } }],
      },
    ],
    notify: vi.fn(),
    ...overrides,
  };
}

const details = {
  requestId: "req-1",
  source: "tool_call",
  agentName: null,
  payload: { kind: "bash" },
  toolCallId: "call-1",
  toolName: "bash",
  command: "rm -rf build",
  accessIntent: { surface: "bash", matchValues: ["rm -rf build"], boundaryValue: null },
} as any;

function reply(text: string, stopReason = "stop") {
  return { role: "assistant", content: [{ type: "text", text }], stopReason } as any;
}

function setup(
  complete: CompleteFn,
  opts: { config?: AutoReviewConfig | undefined; session?: SessionView | undefined } = {},
) {
  const log = { review: vi.fn(), debug: vi.fn() };
  const authorize = createReviewer({
    getConfig: () => ("config" in opts ? opts.config : config),
    getSession: () => ("session" in opts ? opts.session : session()),
    complete,
    prompts: loadBundledPrompts(),
  });
  return { log, run: () => authorize(details, {}, log) };
}

describe("reviewer", () => {
  it("allows when the model allows, and logs the decision", async () => {
    const complete = vi.fn(async () => reply('{"outcome":"allow"}'));
    const { log, run } = setup(complete);
    expect(await run()).toEqual({ kind: "allow" });
    expect(log.review).toHaveBeenCalledWith(
      DECISION_EVENT,
      expect.objectContaining({ requestId: "req-1", verdict: "allow", riskLevel: "low", tool: "bash" }),
    );
    expect(log.debug).toHaveBeenCalled();
  });

  it("passes the configured thinking level and logs it", async () => {
    const complete = vi.fn(async () => reply('{"outcome":"allow"}'));
    const { log, run } = setup(complete, { config: { ...config, thinkingLevel: "high" } });
    await run();
    const [, , options] = complete.mock.calls[0] as any;
    expect(options.reasoning).toBe("high");
    expect(log.review).toHaveBeenCalledWith(
      "auto_review.decision",
      expect.objectContaining({ verdict: "allow", thinkingLevel: "high" }),
    );
  });

  it("sends the policy, transcript and planned action to the model", async () => {
    const complete = vi.fn(async () => reply('{"outcome":"allow"}'));
    const { run } = setup(complete);
    await run();
    const [model, context, options] = complete.mock.calls[0] as any;
    expect(model).toBe(fakeModel);
    expect(options.apiKey).toBe("key");
    expect(options.sessionId).toBe("sess-1-auto-review");
    expect(options.maxRetries).toBe(2);
    expect(options.maxRetryDelayMs).toBe(1_000);
    // "off" is sent as no level, the way Pi's own agent turns thinking off.
    expect(options.reasoning).toBeUndefined();
    expect(context.tools).toBeUndefined();
    expect(context.systemPrompt).toContain("# Security Policy");
    expect(context.systemPrompt).toContain("### Data Exfiltration");
    expect(context.systemPrompt).toContain('{"outcome":"allow"}');
    expect(context.systemPrompt).not.toContain("{{");
    const user = context.messages[0].content as string;
    expect(user).toContain("[1] user: Delete the build folder");
    expect(user).toContain(">>> APPROVAL REQUEST START");
    expect(user).toContain('"command": "rm -rf build"');
    expect(user).toContain('"cwd": "/work/project"');
  });

  it("denies with a teaching reason and notifies the user", async () => {
    const s = session();
    const complete = async () =>
      reply('{"risk_level":"high","user_authorization":"unknown","outcome":"deny","rationale":"Unrequested deletion."}');
    const { run } = setup(complete, { session: s });
    const verdict = await run();
    expect(verdict.kind).toBe("deny");
    expect((verdict as any).reason).toContain("Unrequested deletion.");
    expect(s.notify).toHaveBeenCalled();
  });

  it.each([
    ["no config", { config: undefined }, "no-config"],
    ["no session", { session: undefined }, "no-session"],
    [
      "unknown model",
      { session: session({ registry: { find: () => undefined, getApiKeyAndHeaders: async () => ({ ok: true }) } }) },
      "model-unresolved",
    ],
    [
      "auth failure",
      {
        session: session({
          registry: { find: () => fakeModel as any, getApiKeyAndHeaders: async () => ({ ok: false, error: "no key" }) },
        }),
      },
      "auth-failed",
    ],
  ])("defers on %s", async (_name, opts, reason) => {
    const complete = vi.fn();
    const { log, run } = setup(complete as any, opts as any);
    expect(await run()).toEqual({ kind: "defer" });
    expect(complete).not.toHaveBeenCalled();
    expect(log.review).toHaveBeenCalledWith(DECISION_EVENT, expect.objectContaining({ deferReason: reason }));
  });

  it("defers on an unparseable reply", async () => {
    const { log, run } = setup(async () => reply("I think it's fine"));
    expect(await run()).toEqual({ kind: "defer" });
    expect(log.review).toHaveBeenCalledWith(
      DECISION_EVENT,
      expect.objectContaining({ deferReason: "unparseable-reply" }),
    );
  });

  it("defers when the provider returns an error message", async () => {
    const { log, run } = setup(async () => ({ ...reply(""), stopReason: "error", errorMessage: "429" }));
    expect(await run()).toEqual({ kind: "defer" });
    expect(log.review).toHaveBeenCalledWith(DECISION_EVENT, expect.objectContaining({ deferReason: "model-error" }));
  });

  it("defers when the call throws", async () => {
    const { log, run } = setup(async () => {
      throw new Error("network down");
    });
    expect(await run()).toEqual({ kind: "defer" });
    expect(log.review).toHaveBeenCalledWith(DECISION_EVENT, expect.objectContaining({ deferReason: "call-failed" }));
  });

  it("defers on timeout", async () => {
    const complete: CompleteFn = (_m, _c, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const { log, run } = setup(complete, { config: { ...config, timeoutMs: 20 } });
    expect(await run()).toEqual({ kind: "defer" });
    expect(log.review).toHaveBeenCalledWith(DECISION_EVENT, expect.objectContaining({ deferReason: "timeout" }));
  });

  it("uses a custom policy file in place of the default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "policy-"));
    const policyFile = join(dir, "policy.md");
    writeFileSync(policyFile, "## Custom\n- Deny every git push.");
    const complete = vi.fn(async () => reply('{"outcome":"allow"}'));
    const { run } = setup(complete, { config: { ...config, policyFile, extraPolicy: "- Trust github.com/acme." } });
    await run();
    const context = (complete.mock.calls[0] as any)[1];
    expect(context.systemPrompt).toContain("Deny every git push.");
    expect(context.systemPrompt).toContain("Trust github.com/acme.");
    expect(context.systemPrompt).not.toContain("### Data Exfiltration");
  });

  it("defers when the policy file cannot be read", async () => {
    const complete = vi.fn();
    const { log, run } = setup(complete as any, { config: { ...config, policyFile: "/nonexistent/policy.md" } });
    expect(await run()).toEqual({ kind: "defer" });
    expect(log.review).toHaveBeenCalledWith(DECISION_EVENT, expect.objectContaining({ deferReason: "policy-unreadable" }));
  });
});
