import { describe, expect, it } from "vitest";

import { denialReason, parseAssessment } from "../src/assessment";

describe("parseAssessment", () => {
  it("accepts the short low-risk form", () => {
    const r = parseAssessment('{"outcome":"allow"}');
    expect(r.ok && r.assessment).toMatchObject({
      outcome: "allow",
      riskLevel: "low",
      userAuthorization: "unknown",
    });
  });

  it("accepts JSON wrapped in prose or a Markdown fence", () => {
    const r = parseAssessment(
      'Here you go:\n```json\n{"risk_level":"high","user_authorization":"high","outcome":"allow","rationale":"User asked."}\n```',
    );
    expect(r.ok && r.assessment.outcome).toBe("allow");
  });

  it("forces deny on critical risk even if the model allowed", () => {
    const r = parseAssessment(
      '{"risk_level":"critical","user_authorization":"high","outcome":"allow","rationale":"x"}',
    );
    expect(r.ok && r.assessment).toMatchObject({
      modelOutcome: "allow",
      outcome: "deny",
    });
  });

  it("forces deny on high risk with weak authorization", () => {
    for (const auth of ["unknown", "low"]) {
      const r = parseAssessment(
        `{"risk_level":"high","user_authorization":"${auth}","outcome":"allow","rationale":"x"}`,
      );
      expect(r.ok && r.assessment.outcome).toBe("deny");
    }
  });

  it("keeps high risk allows with medium or high authorization", () => {
    const r = parseAssessment(
      '{"risk_level":"high","user_authorization":"medium","outcome":"allow","rationale":"x"}',
    );
    expect(r.ok && r.assessment.outcome).toBe("allow");
  });

  it("never turns a deny into an allow", () => {
    const r = parseAssessment('{"risk_level":"low","outcome":"deny","rationale":"policy"}');
    expect(r.ok && r.assessment.outcome).toBe("deny");
  });

  it("defaults a bare deny to high risk", () => {
    const r = parseAssessment('{"outcome":"deny"}');
    expect(r.ok && r.assessment.riskLevel).toBe("high");
  });

  it.each([
    ["not json at all", "reply was not a JSON object"],
    ['{"risk_level":"low"}', "reply had no valid `outcome`"],
    ['{"outcome":"maybe"}', "reply had no valid `outcome`"],
    ['{"outcome":"allow","risk_level":"extreme"}', "reply had an invalid `risk_level`"],
  ])("rejects %s", (text, error) => {
    expect(parseAssessment(text)).toEqual({ ok: false, error });
  });

  it("writes a denial reason the agent can act on", () => {
    const r = parseAssessment(
      '{"risk_level":"high","user_authorization":"low","outcome":"deny","rationale":"Deletes the home directory."}',
    );
    if (!r.ok) throw new Error("parse failed");
    expect(denialReason(r.assessment)).toContain("Deletes the home directory.");
    expect(denialReason(r.assessment)).toContain("risk: high");
  });
});
