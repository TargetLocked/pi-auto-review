/**
 * Wiring: load config at `session_start`, keep a handle on the live session so
 * the reviewer can read the transcript at review time, and register the
 * `auto-review` link with pi-permission-system on `permissions:ready`.
 *
 * Registration alone grants nothing: the user opts in by naming
 * `"auto-review"` in pi-permission-system's `authorizerChain`.
 */

// pi-ai's `completeSimple` lives on its `compat` entrypoint; Pi maps the root
// import to the same module for extensions, so this resolves to one object at
// runtime. The "simple" variant takes a provider-neutral `reasoning` level.
import { completeSimple as realComplete } from "@earendil-works/pi-ai/compat";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
  getPermissionsService,
  PERMISSIONS_READY_CHANNEL,
  type PermissionsReadyEvent,
} from "@gotgenes/pi-permission-system";

import {
  type AutoReviewConfig,
  EXTENSION_ID,
  type LoadConfigResult,
  loadConfig as loadConfigFromDisk,
} from "./config";
import { loadBundledPrompts, type PromptFiles } from "./prompt";
import {
  type CompleteFn,
  createReviewer,
  type ModelRegistryLike,
  type SessionView,
} from "./reviewer";

/** The name users put in `authorizerChain`. */
export const LINK_NAME = "auto-review";

export interface ExtensionDeps {
  loadConfig?: (cwd: string, projectTrusted: boolean) => LoadConfigResult;
  complete?: CompleteFn;
  prompts?: PromptFiles;
}

export function createAutoReviewExtension(
  pi: ExtensionAPI,
  deps: ExtensionDeps = {},
): void {
  const loadConfig =
    deps.loadConfig ??
    ((cwd: string, projectTrusted: boolean) =>
      loadConfigFromDisk({ cwd, agentDir: getAgentDir(), projectTrusted }));
  const complete: CompleteFn =
    deps.complete ??
    ((model, context, options) => realComplete(model, context, options));
  const prompts = deps.prompts ?? loadBundledPrompts();

  let config: AutoReviewConfig | undefined;
  let ctx: ExtensionContext | undefined;
  let dispose: (() => void) | undefined;

  const getSession = (): SessionView | undefined => {
    const current = ctx;
    if (!current) return undefined;
    return {
      cwd: current.cwd,
      sessionId: current.sessionManager.getSessionId(),
      registry: current.modelRegistry as unknown as ModelRegistryLike,
      getMessages: () => current.sessionManager.buildSessionProjection().messages,
      notify: current.hasUI
        ? (message) => current.ui.notify(`[${EXTENSION_ID}] ${message}`, "warning")
        : undefined,
    };
  };

  pi.on("session_start", (_event, startCtx) => {
    ctx = startCtx;
    const result = loadConfig(startCtx.cwd, startCtx.isProjectTrusted());
    config = result.config;
    if (result.skippedUntrustedProjectConfig) {
      report(
        startCtx,
        `project is not trusted, so its config at ${result.skippedUntrustedProjectConfig} was skipped. Only the global config applies.`,
      );
    }
    for (const issue of result.issues) {
      report(startCtx, `config issue in ${issue.source}: ${issue.message}`);
    }
  });

  pi.events.on(PERMISSIONS_READY_CHANNEL, (data) => {
    // The ready event may repeat; register once. No config means the user
    // has not set the extension up, so stay out of the chain entirely.
    if (dispose || !config) return;
    const sessionId = (data as Partial<PermissionsReadyEvent> | undefined)
      ?.sessionId;
    const service =
      typeof sessionId === "string" ? getPermissionsService(sessionId) : undefined;
    if (!service) {
      console.warn(
        `[${EXTENSION_ID}] no permission service for this session, so the auto-review link is not registered. Is @gotgenes/pi-permission-system loaded?`,
      );
      return;
    }
    dispose = service.registerAuthorizer(
      LINK_NAME,
      createReviewer({
        getConfig: () => config,
        getSession,
        complete,
        prompts,
      }),
    );
  });

  pi.on("session_shutdown", () => {
    dispose?.();
    dispose = undefined;
    config = undefined;
    ctx = undefined;
  });
}

function report(ctx: Pick<ExtensionContext, "hasUI" | "ui">, message: string) {
  const text = `[${EXTENSION_ID}] ${message}`;
  if (ctx.hasUI) {
    ctx.ui.notify(text, "warning");
  } else {
    console.warn(text);
  }
}
