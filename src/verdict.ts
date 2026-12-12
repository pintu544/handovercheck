import type { AdminHandoverOverride, EvidenceRole, EvidenceRow, VerdictInput } from "./evidence";

export const MIN_EVIDENCE_ROWS = 2;
export const MIN_EXPERT_SCORE = 2;
export const RECENCY_HALF_LIFE_DAYS = 180;

const DAY_MS = 86_400_000;
const ROLE_WEIGHT: Record<EvidenceRole, number> = {
  resolved: 4,
  assigned: 3,
  commented: 2,
  reported: 1,
  contributed: 1,
};

export type Verdict = "COVERED" | "SINGLE_POINT" | "AT_RISK" | "UNKNOWN";
export type UnknownReason =
  | "incomplete"
  | "restricted"
  | "invalid_evidence"
  | "unknown_activity"
  | "insufficient_evidence";

interface RankedContributor {
  readonly accountId: string;
  readonly score: number;
  readonly evidence: readonly EvidenceRow[];
}

type Departure = { readonly source: "jira_inactive" } | {
  readonly source: "admin_override";
  readonly record: AdminHandoverOverride;
};

export interface Contributor extends RankedContributor {
  readonly displayName: string | null;
  readonly sharedTeamWithViewer: boolean;
  readonly availability:
    | { readonly status: "active" | "unknown" }
    | { readonly status: "departed"; readonly departure: Departure };
}

export interface VerdictResult {
  readonly dataset: VerdictInput["dataset"];
  readonly verdict: Verdict;
  readonly unknownReason: UnknownReason | null;
  readonly contributors: readonly Contributor[];
  readonly activeExperts: readonly Contributor[];
  readonly suggestedBackup: Contributor | null;
}

interface ScoredRow {
  readonly row: EvidenceRow;
  readonly weight: number;
  readonly at: number;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareRows(a: ScoredRow, b: ScoredRow): number {
  return b.weight - a.weight
    || b.at - a.at
    || compareText(a.row.source, b.row.source)
    || compareText(a.row.id, b.row.id)
    || compareText(a.row.itemId, b.row.itemId)
    || compareText(a.row.role, b.row.role)
    || compareText(a.row.occurredAt, b.row.occurredAt)
    || compareText(a.row.url, b.row.url);
}

export function validTimestamp(value: string, asOf: number): number | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) {
    return undefined;
  }
  const date = match[1];
  const calendarDate = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== date) {
    return undefined;
  }
  const at = Date.parse(value);
  return Number.isFinite(at) && at <= asOf ? at : undefined;
}

function validEvidenceUrl(value: string, allowedHosts: VerdictInput["allowedUrlHosts"]): boolean {
  if (typeof value !== "string") {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && (allowedHosts === undefined || allowedHosts.some((allowed) => {
    const host = allowed.toLowerCase();
    return host !== "" && (url.hostname === host || url.hostname.endsWith(`.${host}`));
  }));
}

function availability(accountId: string, input: VerdictInput): Contributor["availability"] {
  const override = input.overrides?.find((record) =>
    record.accountId === accountId
    && record.confirmedBy.trim()
    && record.citation.trim()
    && validTimestamp(record.confirmedAt, input.asOf) !== undefined
  );
  if (override) {
    return { status: "departed", departure: { source: "admin_override", record: override } };
  }

  const active = input.accounts.get(accountId)?.active;
  if (active === false) {
    return { status: "departed", departure: { source: "jira_inactive" } };
  }
  return { status: active === true ? "active" : "unknown" };
}

export function evaluateVerdict(input: VerdictInput): VerdictResult {
  if (!Number.isFinite(input.asOf)) {
    throw new RangeError("asOf must be finite epoch milliseconds");
  }

  const rowsByAccount = new Map<string, Map<string, ScoredRow>>();
  let invalidEvidence = false;

  for (const row of input.evidence) {
    const at = validTimestamp(row.occurredAt, input.asOf);
    if (at === undefined
      || !row.accountId.trim() || !row.id.trim() || !row.itemId.trim()
      || typeof row.role !== "string" || !Object.hasOwn(ROLE_WEIGHT, row.role)
      || (row.source !== "jira" && row.source !== "twg")
      || !validEvidenceUrl(row.url, input.allowedUrlHosts)
    ) {
      invalidEvidence = true;
      continue;
    }

    let rowsByItem = rowsByAccount.get(row.accountId);
    if (!rowsByItem) {
      rowsByItem = new Map();
      rowsByAccount.set(row.accountId, rowsByItem);
    }

    const ageDays = (input.asOf - at) / DAY_MS;
    const scored = { row, at, weight: ROLE_WEIGHT[row.role] * 2 ** (-ageDays / RECENCY_HALF_LIFE_DAYS) };
    const previous = rowsByItem.get(row.itemId);
    if (!previous || compareRows(scored, previous) < 0) {
      rowsByItem.set(row.itemId, scored);
    }
  }

  const contributors = Array.from(rowsByAccount, ([accountId, rowsByItem]): Contributor => {
    const rows = Array.from(rowsByItem.values()).sort(compareRows);
    return {
      accountId,
      evidence: rows.map(({ row }) => row),
      score: rows.reduce((total, row) => total + row.weight, 0),
      displayName: input.displayNames?.get(accountId)?.trim()
        || rows.find(({ row }) => row.displayName?.trim())?.row.displayName?.trim()
        || null,
      sharedTeamWithViewer: input.teamAffinity?.has(accountId) ?? false,
      availability: availability(accountId, input),
    };
  }).sort((a, b) => b.score - a.score || compareText(a.accountId, b.accountId));

  const historical = contributors.filter(({ evidence }) => evidence.length >= MIN_EVIDENCE_ROWS);
  const experts = historical.filter(({ score }) => score >= MIN_EXPERT_SCORE);
  const activeExperts = experts.filter(({ availability }) => availability.status === "active");
  const base = { dataset: input.dataset, contributors, activeExperts };

  const unknown = (reason: UnknownReason): VerdictResult => ({
    ...base, verdict: "UNKNOWN", unknownReason: reason, suggestedBackup: null,
  });

  if (input.completeness !== "complete") {
    return unknown(input.completeness);
  }
  if (invalidEvidence) {
    return unknown("invalid_evidence");
  }
  if (experts.some(({ availability }) => availability.status === "unknown")) {
    return unknown("unknown_activity");
  }

  if (activeExperts.length > 0) {
    const candidates = activeExperts.filter(({ accountId }) => accountId !== input.viewerAccountId);
    return {
      ...base,
      verdict: activeExperts.length >= 2 ? "COVERED" : "SINGLE_POINT",
      unknownReason: null,
      suggestedBackup: candidates.find(({ sharedTeamWithViewer }) => sharedTeamWithViewer) ?? candidates[0] ?? null,
    };
  }

  if (historical.some(({ availability }) => availability.status === "unknown")) {
    return unknown("unknown_activity");
  }
  if (historical.some(({ availability }) => availability.status === "departed")) {
    return { ...base, verdict: "AT_RISK", unknownReason: null, suggestedBackup: null };
  }
  return unknown("insufficient_evidence");
}

export interface TwgBackupComparison {
  readonly off: VerdictResult;
  readonly on: VerdictResult;
  /** A scoring row cited by the new backup. Null means the probe criterion failed. */
  readonly changedBackupEvidence: EvidenceRow | null;
}

export function compareTwgBackup(input: VerdictInput): TwgBackupComparison {
  const off = evaluateVerdict({ ...input, evidence: input.evidence.filter(({ source }) => source !== "twg") });
  const on = evaluateVerdict(input);
  const before = off.suggestedBackup;
  const after = on.suggestedBackup;
  const changedBackupEvidence = before && after && before.accountId !== after.accountId
    ? after.evidence.find(({ source }) => source === "twg") ?? null
    : null;
  return { off, on, changedBackupEvidence };
}
