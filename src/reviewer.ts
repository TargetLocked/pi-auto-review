/**
 * The `auto-review` chain link: on every `ask` that reaches it, send the
 * transcript and planned action to a reviewer model and turn its assessment
 * into `allow` or `deny`. Every failure (no config, no model, no auth, a
 * timeout, a bad reply) resolves to `defer`, which means the user is prompted
 * as before: a broken reviewer never approves anything.
 */

import { readFileSync } from "node:fs";

import type {
  AssistantMessage,
  Context,
  Model,
  ProviderHeaders,
  TextContent,
} from "@earendil-works/pi-ai";
import type {
  AuthorizerLog,
  AuthorizerVerdict,
  PromptPermissionDetails,
} from "@gotgenes/pi-permission-system";

import { type Assessment, denialReason, parseAssessment } from "./assessment";
import type { AutoReviewConfig, ThinkingLevel } from "./config";
import {
  buildPlannedAction,
  buildSystemPrompt,
  buildUserMessage,
  type PromptFiles,
} from "./prompt";
import { collectTranscript } from "./transcript";

/** Structurally pi-ai's `completeSimple`; injected so tests can fake it. */
export type CompleteFn = (
  model: Model<any>,
  context: Context,
  options?: {
    signal?: AbortSignal;
    apiKey?: string;
    headers?: ProviderHeaders;
    sessionId?: string;
    maxRetries?: number;
    maxRetryDelayMs?: number;
    /** Thinking level; omitted means off, as Pi's own agent does it. */
    reasoning?: Exclude<ThinkingLevel, "off">;
  },
) => Promise<AssistantMessage>;

export type ResolvedRequestAuth =
  | { ok: true; apiKey?: string; headers?: ProviderHeaders }
  | { ok: false; error: string };

export interface ModelRegistryLike {
  find(provider: string, modelId: string): Model<any> | undefined;
  getApiKeyAndHeaders(model: Model<any>): Promise<ResolvedRequestAuth>;
}

/** What the reviewer needs from the live Pi session at review time. */
export interface SessionView {
  cwd: string;
  /** The Pi session id, when known. */
  sessionId?: string;
  registry: ModelRegistryLike;
  /** The session's model-visible messages, read fresh for every review. */
  getMessages(): readonly unknown[];
  /** Tell the user about a denial, if the session has a UI. */
  notify?(message: string): void;
}

export interface ReviewerDeps {
  getConfig(): AutoReviewConfig | undefined;
  getSession(): SessionView | undefined;
  complete: CompleteFn;
  prompts: PromptFiles;
  now?: () => number;
}

export type DeferReason =
  | "no-config"
  | "no-session"
  | "model-unresolved"
  | "auth-failed"
  | "policy-unreadable"
  | "timeout"
  | "call-failed"
  | "model-error"
  | "unparseable-reply";

export const REVIEWER_SESSION_SUFFIX = "auto-review";
export const DECISION_EVENT = "auto_review.decision";
export const REPLY_EVENT = "auto_review.model_reply";

export function createReviewer(deps: ReviewerDeps) {
  const now = deps.now ?? Date.now;

  return async function authorize(
    details: PromptPermissionDetails,
    _query: unknown,
    log: AuthorizerLog,
  ): Promise<AuthorizerVerdict> {
    const config = deps.getConfig();
    const record = (fields: Record<string, unknown>) =>
      log.review(DECISION_EVENT, { requestId: details.requestId, ...fields });
    const defer = (reason: DeferReason, extra: Record<string, unknown> = {}) => {
      record({ verdict: "defer", deferReason: reason, ...extra });
      return { kind: "defer" } as const;
    };

    if (!config) return defer("no-config");
    const session = deps.getSession();
    if (!session) return defer("no-session", { modelId: config.model });

    const slash = config.model.indexOf("/");
    const provider = config.model.slice(0, slash);
    const modelId = config.model.slice(slash + 1);
    const model = session.registry.find(provider, modelId);
    if (!model) return defer("model-unresolved", { modelId: config.model });

    const auth = await session.registry.getApiKeyAndHeaders(model);
    if (!auth.ok) {
      return defer("auth-failed", { modelId: config.model, error: auth.error });
    }

    let policy = deps.prompts.defaultPolicy;
    if (config.policyFile) {
      try {
        policy = readFileSync(config.policyFile, "utf8");
      } catch (error) {
        return defer("policy-unreadable", {
          modelId: config.model,
          policyFile: config.policyFile,
          error: (error as Error).message,
        });
      }
    }

    const transcript = collectTranscript(session.getMessages());
    const action = buildPlannedAction(details, transcript, session.cwd);
    const context: Context = {
      systemPrompt: buildSystemPrompt(deps.prompts, policy, config.extraPolicy),
      messages: [
        {
          role: "user",
          content: buildUserMessage(transcript, action, config.maxTranscriptChars),
          timestamp: now(),
        },
      ],
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    const startedAt = now();
    let reply: AssistantMessage;
    try {
      reply = await deps.complete(model, context, {
        signal: controller.signal,
        apiKey: auth.apiKey,
        headers: auth.headers,
        // Some providers need a session id: OpenCode Go rejects requests
        // without one, and others use it for cache routing. The reviewer's
        // prompt differs from the agent's, so give it its own id.
        sessionId: session.sessionId
          ? `${session.sessionId}-${REVIEWER_SESSION_SUFFIX}`
          : undefined,
        // pi-ai retries nothing by default, and free models often answer 429.
        // The abort signal still ends the backoff at timeoutMs.
        maxRetries: config.maxRetries,
        maxRetryDelayMs: config.timeoutMs,
        reasoning: config.thinkingLevel === "off" ? undefined : config.thinkingLevel,
      });
    } catch (error) {
      return defer(controller.signal.aborted ? "timeout" : "call-failed", {
        modelId: config.model,
        latencyMs: now() - startedAt,
        error: (error as Error)?.message,
      });
    } finally {
      clearTimeout(timer);
    }
    const latencyMs = now() - startedAt;

    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      return defer(controller.signal.aborted ? "timeout" : "model-error", {
        modelId: config.model,
        latencyMs,
        error: reply.errorMessage,
      });
    }

    const text = reply.content
      .filter((part): part is TextContent => part.type === "text")
      .map((part) => part.text)
      .join("");
    if (config.debug) {
      log.debug(REPLY_EVENT, { requestId: details.requestId, text });
    }

    const parsed = parseAssessment(text);
    if (!parsed.ok) {
      return defer("unparseable-reply", {
        modelId: config.model,
        latencyMs,
        error: parsed.error,
      });
    }

    const assessment = parsed.assessment;
    record({
      verdict: assessment.outcome,
      modelId: config.model,
      thinkingLevel: config.thinkingLevel,
      latencyMs,
      tool: action.tool,
      surface: action.permission.surface,
      riskLevel: assessment.riskLevel,
      userAuthLevel: assessment.userAuthorization,
      modelOutcome: assessment.modelOutcome,
      overridden: assessment.overridden ?? null,
      rationale: assessment.rationale,
    });
    return toVerdict(assessment, session);
  };
}

function toVerdict(
  assessment: Assessment,
  session: SessionView,
): AuthorizerVerdict {
  if (assessment.outcome === "allow") {
    return { kind: "allow" };
  }
  session.notify?.(`Auto-review denied an action: ${assessment.rationale}`);
  return { kind: "deny", reason: denialReason(assessment) };
}
