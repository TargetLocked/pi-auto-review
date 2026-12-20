/**
 * Configuration: one JSON file per scope, merged global → project.
 *
 *   ~/.pi/agent/extensions/pi-auto-review/config.json   (global)
 *   <cwd>/.pi/extensions/pi-auto-review/config.json     (project, trusted only)
 *
 * A project file is read only when Pi reports the project as trusted, so an
 * untrusted repository cannot point the reviewer at a model or policy of its
 * choosing.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const EXTENSION_ID = "pi-auto-review";

/** Pi's thinking levels, as its `defaultThinkingLevel` setting takes them. */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface AutoReviewConfig {
  /** `<provider>/<model id>`, e.g. `openrouter/google/gemma-4-31b-it:free`. */
  model: string;
  /** Abort the reviewer call after this long and defer to the user. */
  timeoutMs: number;
  /** Character budget for the transcript sent to the reviewer. */
  maxTranscriptChars: number;
  /**
   * Retries of a transient reviewer failure (429, 5xx, network), with backoff
   * and the provider's Retry-After, all within `timeoutMs`.
   */
  maxRetries: number;
  /**
   * How hard the reviewer model thinks. pi-ai maps the level onto each
   * provider's own setting and clamps it to what the model supports; models
   * without thinking ignore it.
   */
  thinkingLevel: ThinkingLevel;
  /** A Markdown file that replaces the bundled default security policy. */
  policyFile?: string;
  /** Extra policy text appended after the security policy. */
  extraPolicy?: string;
  /** Write the reviewer's raw reply to pi-permission-system's debug log. */
  debug: boolean;
}

export const DEFAULTS = {
  timeoutMs: 60_000,
  maxTranscriptChars: 60_000,
  maxRetries: 2,
  thinkingLevel: "off",
  debug: false,
} as const;

export interface ConfigIssue {
  source: string;
  message: string;
}

export interface LoadConfigResult {
  /** Undefined when no scope configured a model: the extension stays off. */
  config?: AutoReviewConfig;
  issues: ConfigIssue[];
  /** Set when an untrusted project had a config file that was skipped. */
  skippedUntrustedProjectConfig?: string;
}

export interface LoadConfigOptions {
  cwd: string;
  agentDir: string;
  projectTrusted: boolean;
}

export function globalConfigPath(agentDir: string): string {
  return join(agentDir, "extensions", EXTENSION_ID, "config.json");
}

export function projectConfigPath(cwd: string): string {
  return join(cwd, ".pi", "extensions", EXTENSION_ID, "config.json");
}

export function loadConfig(options: LoadConfigOptions): LoadConfigResult {
  const issues: ConfigIssue[] = [];
  const merged: Record<string, unknown> = {};
  const result: LoadConfigResult = { issues };

  const scopes: { path: string; baseDir: string }[] = [
    {
      path: globalConfigPath(options.agentDir),
      baseDir: join(options.agentDir, "extensions", EXTENSION_ID),
    },
  ];
  const projectPath = projectConfigPath(options.cwd);
  if (options.projectTrusted) {
    scopes.push({ path: projectPath, baseDir: options.cwd });
  } else if (existsSync(projectPath)) {
    result.skippedUntrustedProjectConfig = projectPath;
  }

  for (const scope of scopes) {
    const raw = readJsonFile(scope.path, issues);
    if (raw === undefined) continue;
    const validated = validate(raw, scope.path, issues);
    if (typeof validated.policyFile === "string") {
      validated.policyFile = resolvePath(validated.policyFile, scope.baseDir);
    }
    Object.assign(merged, validated);
  }

  if (typeof merged.model !== "string") {
    return result;
  }
  result.config = {
    model: merged.model,
    timeoutMs: (merged.timeoutMs as number | undefined) ?? DEFAULTS.timeoutMs,
    maxTranscriptChars:
      (merged.maxTranscriptChars as number | undefined) ??
      DEFAULTS.maxTranscriptChars,
    maxRetries: (merged.maxRetries as number | undefined) ?? DEFAULTS.maxRetries,
    thinkingLevel:
      (merged.thinkingLevel as ThinkingLevel | undefined) ??
      DEFAULTS.thinkingLevel,
    policyFile: merged.policyFile as string | undefined,
    extraPolicy: merged.extraPolicy as string | undefined,
    debug: (merged.debug as boolean | undefined) ?? DEFAULTS.debug,
  };
  return result;
}

function readJsonFile(path: string, issues: ConfigIssue[]): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    issues.push({
      source: path,
      message: `could not read config: ${(error as Error).message}`,
    });
    return undefined;
  }
}

/** Keep only well-typed known fields; report everything else. */
function validate(
  raw: unknown,
  source: string,
  issues: ConfigIssue[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    issues.push({ source, message: "config must be a JSON object" });
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case "$schema":
        break;
      case "model":
        if (typeof value === "string" && /^[^/\s]+\/\S+$/.test(value)) {
          out.model = value;
        } else {
          issues.push({
            source,
            message: `model must look like "<provider>/<model id>"`,
          });
        }
        break;
      case "timeoutMs":
      case "maxTranscriptChars":
        if (typeof value === "number" && Number.isInteger(value) && value > 0) {
          out[key] = value;
        } else {
          issues.push({ source, message: `${key} must be a positive integer` });
        }
        break;
      case "maxRetries":
        if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
          out.maxRetries = value;
        } else {
          issues.push({ source, message: "maxRetries must be a non-negative integer" });
        }
        break;
      case "thinkingLevel":
        if (THINKING_LEVELS.includes(value as ThinkingLevel)) {
          out.thinkingLevel = value;
        } else {
          issues.push({
            source,
            message: `thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}`,
          });
        }
        break;
      case "policyFile":
      case "extraPolicy":
        if (typeof value === "string") {
          out[key] = value;
        } else {
          issues.push({ source, message: `${key} must be a string` });
        }
        break;
      case "debug":
        if (typeof value === "boolean") {
          out.debug = value;
        } else {
          issues.push({ source, message: "debug must be a boolean" });
        }
        break;
      default:
        issues.push({ source, message: `unknown field "${key}"` });
    }
  }
  return out;
}

function resolvePath(path: string, baseDir: string): string {
  if (path === "~" || path.startsWith("~/")) {
    return join(homedir(), path.slice(1));
  }
  return isAbsolute(path) ? path : resolve(baseDir, path);
}
