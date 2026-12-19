/**
 * Parse the reviewer's JSON reply (tolerating a prose or Markdown wrapper, as
 * Codex does) and derive the final outcome.
 *
 * The model's own `outcome` is honored, but code applies Codex's default
 * thresholds on top so the result can only get stricter: `critical` always
 * denies, and `high` denies unless authorization is at least `medium`.
 */

export const RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export const AUTHORIZATION_LEVELS = ["unknown", "low", "medium", "high"] as const;

export type RiskLevel = (typeof RISK_LEVELS)[number];
export type UserAuthorization = (typeof AUTHORIZATION_LEVELS)[number];
export type Outcome = "allow" | "deny";

export interface Assessment {
  riskLevel: RiskLevel;
  userAuthorization: UserAuthorization;
  /** What the model said. */
  modelOutcome: Outcome;
  /** After the code-side thresholds. */
  outcome: Outcome;
  rationale: string;
  /** Set when the thresholds overrode the model's allow. */
  overridden?: string;
}

export type ParseResult =
  | { ok: true; assessment: Assessment }
  | { ok: false; error: string };

export function parseAssessment(text: string): ParseResult {
  const payload = extractJsonObject(text);
  if (payload === undefined) {
    return { ok: false, error: "reply was not a JSON object" };
  }
  const outcome = payload.outcome;
  if (outcome !== "allow" && outcome !== "deny") {
    return { ok: false, error: "reply had no valid `outcome`" };
  }
  const riskLevel = oneOf(payload.risk_level, RISK_LEVELS);
  if (payload.risk_level !== undefined && riskLevel === undefined) {
    return { ok: false, error: "reply had an invalid `risk_level`" };
  }
  const userAuthorization = oneOf(
    payload.user_authorization,
    AUTHORIZATION_LEVELS,
  );
  if (
    payload.user_authorization !== undefined &&
    userAuthorization === undefined
  ) {
    return { ok: false, error: "reply had an invalid `user_authorization`" };
  }
  const rationale =
    typeof payload.rationale === "string" && payload.rationale.trim()
      ? payload.rationale.trim()
      : undefined;

  const assessment: Assessment = {
    riskLevel: riskLevel ?? (outcome === "allow" ? "low" : "high"),
    userAuthorization: userAuthorization ?? "unknown",
    modelOutcome: outcome,
    outcome,
    rationale:
      rationale ??
      (outcome === "allow"
        ? "Auto-review returned a low-risk allow decision."
        : "Auto-review returned a deny decision without a rationale."),
  };
  applyThresholds(assessment);
  return { ok: true, assessment };
}

function applyThresholds(assessment: Assessment): void {
  if (assessment.outcome === "deny") return;
  if (assessment.riskLevel === "critical") {
    assessment.outcome = "deny";
    assessment.overridden = "critical risk always denies";
    return;
  }
  if (
    assessment.riskLevel === "high" &&
    (assessment.userAuthorization === "unknown" ||
      assessment.userAuthorization === "low")
  ) {
    assessment.outcome = "deny";
    assessment.overridden =
      "high risk needs at least medium user authorization";
  }
}

/** Parse strict JSON, or else the outermost `{...}` slice of the text. */
function extractJsonObject(text: string): Record<string, unknown> | undefined {
  const attempt = (candidate: string) => {
    try {
      const value = JSON.parse(candidate);
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const direct = attempt(text.trim());
  if (direct) return direct;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  return attempt(text.slice(start, end + 1));
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

/** The text the agent sees when a review denies its action. */
export function denialReason(assessment: Assessment): string {
  return [
    `Auto-review denied this action (risk: ${assessment.riskLevel}, user authorization: ${assessment.userAuthorization}): ${assessment.rationale}`,
    "Do not try to work around this denial with a different command that has the same effect. If the action is necessary, explain the risk to the user and ask them to approve it explicitly",
  ].join("\n");
}
