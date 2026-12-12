import { describe, expect, it } from "vitest";
import { buildSampleVerdictInput, SAMPLE_DATASET_LABEL, type EvidenceRow, type VerdictInput } from "./src/evidence";
import {
  accountIdFromUserAri, buildJiraCommentsBatch, completenessFromPageInfos,
  EVIDENCE_WINDOW_DAYS, parseJiraIssueAri, toJiraIssueAri, toUserAri, TWG_QUERIES,
} from "./src/twg";
import { compareTwgBackup, evaluateVerdict } from "./src/verdict";

// All accounts, issues, citations, and dates below are synthetic.
const AS_OF = Date.parse("2026-12-12T00:00:00Z");
const DAY_MS = 86_400_000;

function row(
  accountId: string,
  issue: number,
  options: Partial<Pick<EvidenceRow, "role" | "source">> & { ageDays?: number } = {},
): EvidenceRow {
  const { role = "assigned", source = "jira", ageDays = 0 } = options;
  return {
    id: `synthetic-${source}-${role}-${accountId}-${issue}`,
    itemId: `synthetic-issue-${issue}`,
    url: `https://synthetic.example.invalid/browse/PROBE-${issue}`,
    occurredAt: new Date(AS_OF - ageDays * DAY_MS).toISOString(),
    accountId,
    source,
    role,
  };
}

function input(evidence: readonly EvidenceRow[], rest: Partial<VerdictInput> = {}): VerdictInput {
  return {
    dataset: "synthetic",
    completeness: "complete",
    asOf: AS_OF,
    evidence,
    accounts: new Map([
      ["synthetic-a", { active: true }],
      ["synthetic-b", { active: true }],
      ["synthetic-former", { active: false }],
    ]),
    ...rest,
  };
}

const a = [row("synthetic-a", 1), row("synthetic-a", 2)];
const b = [row("synthetic-b", 3), row("synthetic-b", 4, { role: "reported" })];
const former = [row("synthetic-former", 5), row("synthetic-former", 6)];
const unknown = [row("synthetic-unknown", 7), row("synthetic-unknown", 8)];
const override = {
  accountId: "synthetic-a",
  confirmedBy: "synthetic-admin",
  confirmedAt: new Date(AS_OF).toISOString(),
  citation: "https://synthetic.example.invalid/handover/1",
};

describe("handover verdicts with synthetic evidence", () => {
  it("counts the viewer toward COVERED and excludes them from their own recommendation", () => {
    const result = evaluateVerdict(input([...a, ...b], { viewerAccountId: "synthetic-a" }));
    expect(result.dataset).toBe("synthetic");
    expect(result.verdict).toBe("COVERED");
    expect(result.activeExperts.map(({ accountId }) => accountId)).toEqual(["synthetic-a", "synthetic-b"]);
    expect(result.suggestedBackup?.accountId).toBe("synthetic-b");
  });

  it("returns SINGLE_POINT even when the sole expert is the viewer", () => {
    const result = evaluateVerdict(input([...a, ...former], { viewerAccountId: "synthetic-a" }));
    expect(result.verdict).toBe("SINGLE_POINT");
    expect(result.suggestedBackup).toBeNull();
  });

  it("returns AT_RISK for explicitly inactive historical contributors even after strong decay", () => {
    const old = [row("synthetic-former", 5, { ageDays: 720 }), row("synthetic-former", 6, { ageDays: 720 })];
    const result = evaluateVerdict(input(old));
    expect(result.verdict).toBe("AT_RISK");
    expect(result.activeExperts).toEqual([]);
    expect(result.contributors[0].availability).toEqual({
      status: "departed",
      departure: { source: "jira_inactive" },
    });
  });

  it("uses a dated and cited admin override even for an active Jira account", () => {
    const result = evaluateVerdict(input(a, { overrides: [override] }));
    expect(result.verdict).toBe("AT_RISK");
    expect(result.contributors[0].availability).toEqual({
      status: "departed",
      departure: { source: "admin_override", record: override },
    });
  });

  it("ignores incomplete or future-dated overrides", () => {
    const future = new Date(AS_OF + DAY_MS).toISOString();
    const result = evaluateVerdict(input(a, {
      overrides: [{ ...override, citation: "" }, { ...override, confirmedAt: future }],
    }));
    expect(result.verdict).toBe("SINGLE_POINT");
  });

  it("keeps unresolved activity UNKNOWN even when a known former expert exists", () => {
    const result = evaluateVerdict(input([...former, ...unknown]));
    expect(result.verdict).toBe("UNKNOWN");
    expect(result.unknownReason).toBe("unknown_activity");
    expect(result.contributors.find(({ accountId }) => accountId === "synthetic-unknown")?.availability)
      .toEqual({ status: "unknown" });
  });

  it("treats null activity as unknown and refuses a backup on an incomplete lookup", () => {
    const result = evaluateVerdict(input([...a, ...b], {
      accounts: new Map([["synthetic-a", { active: true }], ["synthetic-b", { active: null }]]),
    }));
    expect(result.unknownReason).toBe("unknown_activity");
    expect(result.suggestedBackup).toBeNull();
  });

  it.each(["incomplete", "restricted"] as const)("returns UNKNOWN for %s evidence", (completeness) => {
    const result = evaluateVerdict(input([...a, ...b], { completeness }));
    expect(result.verdict).toBe("UNKNOWN");
    expect(result.unknownReason).toBe(completeness);
    expect(result.suggestedBackup).toBeNull();
  });

  it("requires two distinct work items even when a single issue yields several strong rows", () => {
    const duplicate = row("synthetic-a", 1, { source: "twg", role: "commented" });
    const result = evaluateVerdict(input([a[0], a[0], duplicate]));
    expect(result.verdict).toBe("UNKNOWN");
    expect(result.unknownReason).toBe("insufficient_evidence");
    expect(result.contributors[0].evidence).toEqual([a[0]]);
    expect(evaluateVerdict(input([])).verdict).toBe("UNKNOWN");
  });

  it("applies the 180-day half-life and includes the exact score boundary", () => {
    const comments = (ageDays: number) => [1, 2].map((issue) =>
      row("synthetic-a", issue, { role: "commented", ageDays }));
    const atBoundary = evaluateVerdict(input(comments(180)));
    expect(atBoundary.verdict).toBe("SINGLE_POINT");
    expect(atBoundary.activeExperts[0].score).toBe(2);
    expect(evaluateVerdict(input(comments(181))).verdict).toBe("UNKNOWN");
  });

  it("returns UNKNOWN on invalid, impossible or future contribution dates", () => {
    for (const occurredAt of ["invalid", "2026-02-30T12:00:00Z", new Date(AS_OF + DAY_MS).toISOString()]) {
      expect(evaluateVerdict(input([...a, { ...b[0], occurredAt }])).unknownReason)
        .toBe("invalid_evidence");
    }
  });

  it("accepts a valid leap day with an offset that crosses into the next UTC date", () => {
    const occurredAt = "2024-02-29T23:30:00-01:00";
    expect(evaluateVerdict(input([...a, { ...b[0], occurredAt }])).verdict).toBe("SINGLE_POINT");
  });

  it.each([
    ["unknown role", { role: "synthetic-unknown" as any }],
    ["inherited role", { role: "constructor" as any }],
    ["unknown source", { source: "synthetic-unknown" as any }],
  ] as const)("rejects an %s without scoring the row", (_, fields) => {
    const result = evaluateVerdict(input([...a, { ...a[0], itemId: b[0].itemId, ...fields }]));
    expect(result).toMatchObject({ verdict: "UNKNOWN", unknownReason: "invalid_evidence" });
    expect(result.contributors[0]).toMatchObject({ score: 6, evidence: a });
  });

  it.each(["javascript:void(0)", "https://", "http://synthetic.example.invalid"])(
    "rejects an invalid evidence URL (%s)", (url) => {
      expect(evaluateVerdict(input([...a, { ...b[0], url }])).unknownReason).toBe("invalid_evidence");
    },
  );

  it("requires an exact allowed hostname or a subdomain", () => {
    expect(evaluateVerdict(input(a, { allowedUrlHosts: ["synthetic.example.invalid"] })).verdict)
      .toBe("SINGLE_POINT");
    expect(evaluateVerdict(input(a, { allowedUrlHosts: ["example.invalid"] })).verdict)
      .toBe("SINGLE_POINT");
    expect(evaluateVerdict(input(a, { allowedUrlHosts: ["thetic.example.invalid"] })).unknownReason)
      .toBe("invalid_evidence");
  });

  it("rejects hostnames when the allowlist contains no hostname", () => {
    const evidence = [{ ...a[0], url: "https://synthetic.example.invalid./browse/PROBE-1" }];
    for (const allowedUrlHosts of [[], [""]]) {
      expect(evaluateVerdict(input(evidence, { allowedUrlHosts })).unknownReason).toBe("invalid_evidence");
    }
  });

  it("keeps rankings and citations stable under reordered evidence", () => {
    const equalB = [row("synthetic-b", 3), row("synthetic-b", 4)];
    const evidence = [a[1], equalB[1], a[0], equalB[0]];
    const result = evaluateVerdict(input(evidence));
    expect(result.suggestedBackup?.accountId).toBe("synthetic-a");
    expect(evaluateVerdict(input([...evidence].reverse()))).toEqual(result);
  });
});

describe("TWG changes the backup probe", () => {
  it("requires different named backups and a scored TWG row cited by the new backup", () => {
    const citation = row("synthetic-b", 9, { source: "twg", role: "commented" });
    const extra = row("synthetic-b", 10, { source: "twg", role: "commented", ageDays: 1 });
    const comparison = compareTwgBackup(input([...a, ...b, citation, extra]));
    expect(comparison.off.suggestedBackup?.accountId).toBe("synthetic-a");
    expect(comparison.on.suggestedBackup?.accountId).toBe("synthetic-b");
    expect(comparison.changedBackupEvidence).toEqual(citation);
    expect(comparison.on.suggestedBackup?.evidence).toContainEqual(citation);
  });

  it("rejects irrelevant TWG rows, duplicated Jira evidence and a missing baseline backup", () => {
    const irrelevant = row("synthetic-former", 9, { source: "twg", role: "commented" });
    const duplicate = row("synthetic-a", 1, { source: "twg" });
    expect(compareTwgBackup(input([...a, ...b, irrelevant, duplicate])).changedBackupEvidence).toBeNull();
    const noBaseline = compareTwgBackup(input(a.map((evidence) => ({ ...evidence, source: "twg" }))));
    expect(noBaseline.on.suggestedBackup?.accountId).toBe("synthetic-a");
    expect(noBaseline.changedBackupEvidence).toBeNull();
  });
});

describe("offline TWG draft helpers", () => {
  it("round-trips colon-bearing account IDs and numeric Jira IDs", () => {
    const accountId = "712020:synthetic-account";
    expect(accountIdFromUserAri(toUserAri(accountId))).toBe(accountId);
    expect(parseJiraIssueAri(toJiraIssueAri("synthetic-cloud", "10101")))
      .toEqual({ cloudId: "synthetic-cloud", issueId: "10101" });
    expect(() => toJiraIssueAri("synthetic-cloud", "PROBE-12")).toThrow(TypeError);
    expect(() => toUserAri("ari:cloud:identity::user/example")).toThrow(TypeError);
    expect(accountIdFromUserAri("ari:cloud:identity::team/synthetic-account")).toBeUndefined();
  });

  it("names every curated operation and caps pages at 25", () => {
    for (const { operationName, query } of Object.values(TWG_QUERIES)) {
      expect(operationName).toMatch(/^[a-z]{3,}_[A-Za-z0-9]{4,}$/);
      expect(query).toContain(`query ${operationName}(`);
      expect(query).toContain("first: 25");
      expect(query).toContain("hasNextPage endCursor");
    }
  });

  it("puts batched ARIs in variables with stable aliases and rejects invalid inputs", () => {
    const first = toJiraIssueAri("synthetic-cloud", "10101");
    const second = toJiraIssueAri("synthetic-cloud", "10102");
    const batch = buildJiraCommentsBatch([first, second]);
    expect(batch.variables).toEqual({ issue0: first, issue1: second });
    expect(batch.aliases).toEqual({ comments0: first, comments1: second });
    expect(batch.query).toContain("comments1: jiraWorkItemComments(id: $issue1");
    expect(batch.query).not.toContain(first);
    expect(() => buildJiraCommentsBatch([])).toThrow(RangeError);
    expect(() => buildJiraCommentsBatch(Array.from({ length: 31 }, () => first))).toThrow(RangeError);
    expect(() => buildJiraCommentsBatch([first, first])).toThrow(TypeError);
  });

  it("defaults both Jira comment queries to the 365-day evidence window", () => {
    const batch = buildJiraCommentsBatch([toJiraIssueAri("synthetic-cloud", "10101")]);
    expect(EVIDENCE_WINDOW_DAYS).toBe(365);
    expect(TWG_QUERIES.jiraComments.query).toContain('$since: String! = "P365D"');
    expect(batch.query).toContain('$since: String! = "P365D"');
  });

  it("marks pagination incomplete when any page has a next page", () => {
    expect(completenessFromPageInfos([])).toBe("complete");
    expect(completenessFromPageInfos([{ hasNextPage: false }])).toBe("complete");
    expect(completenessFromPageInfos([{ hasNextPage: false }, { hasNextPage: true }])).toBe("incomplete");
  });
});


describe("people and team affinity", () => {
  const withNames = (rows: EvidenceRow[], name: string) => rows.map((r) => ({ ...r, displayName: name }));

  it("propagates display names (map first, then row) and team affinity", () => {
    const evidence = [...withNames(a, "Row A"), ...b];
    const result = evaluateVerdict(input(evidence, {
      displayNames: new Map([["synthetic-a", "Map A"]]),
      teamAffinity: new Set(["synthetic-b"]),
    }));
    const byId = new Map(result.contributors.map((c) => [c.accountId, c]));
    expect(byId.get("synthetic-a")).toMatchObject({ displayName: "Map A", sharedTeamWithViewer: false });
    expect(byId.get("synthetic-b")).toMatchObject({ displayName: null, sharedTeamWithViewer: true });
    expect(evaluateVerdict(input(withNames(a, "Row A"))).contributors[0].displayName).toBe("Row A");
  });

  it("prefers an active expert on the viewer's team, otherwise the top-ranked one", () => {
    const strongA = [...a, row("synthetic-a", 11), row("synthetic-a", 12)];
    const evidence = [...strongA, ...b];
    expect(evaluateVerdict(input(evidence)).suggestedBackup?.accountId).toBe("synthetic-a");
    const affine = evaluateVerdict(input(evidence, { teamAffinity: new Set(["synthetic-b"]) }));
    expect(affine.suggestedBackup).toMatchObject({ accountId: "synthetic-b", sharedTeamWithViewer: true });
    const viewerOnly = evaluateVerdict(input(evidence, {
      teamAffinity: new Set(["synthetic-b"]), viewerAccountId: "synthetic-b",
    }));
    expect(viewerOnly.suggestedBackup?.accountId).toBe("synthetic-a");
    const departedAffine = evaluateVerdict(input([...evidence, ...former], { teamAffinity: new Set(["synthetic-former"]) }));
    expect(departedAffine.suggestedBackup?.accountId).toBe("synthetic-a");
  });
});

describe("sample dataset", () => {
  it("is labelled, synthetic, scores at any date, and TWG changes the backup", () => {
    expect(SAMPLE_DATASET_LABEL).toContain("illustrative only");
    for (const asOf of [AS_OF, Date.parse("2031-03-01T00:00:00Z")]) {
      const sample = buildSampleVerdictInput(asOf);
      expect(sample).toMatchObject({ dataset: "synthetic", completeness: "complete" });
      expect(sample.evidence.every((r) => r.url.startsWith("https://sample.invalid/"))).toBe(true);
      expect(new Set(sample.evidence.map((r) => r.itemId)).size).toBe(6);
      const { off, on, changedBackupEvidence } = compareTwgBackup(sample);
      expect(off.suggestedBackup?.displayName).toBe("Sample: Maya Rao");
      expect(on.suggestedBackup).toMatchObject({ displayName: "Sample: Arjun Mehta", sharedTeamWithViewer: true });
      expect(changedBackupEvidence?.source).toBe("twg");
      expect(on.verdict).toBe("COVERED");
      expect(on.contributors.find((c) => c.accountId === "sample-former")?.availability.status).toBe("departed");
    }
  });
});
