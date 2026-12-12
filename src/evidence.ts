export type Dataset = "live" | "synthetic";
export type EvidenceSource = "jira" | "twg";
export type EvidenceRole = "resolved" | "assigned" | "commented" | "reported" | "contributed";
export type EvidenceCompleteness = "complete" | "incomplete" | "restricted";

export interface EvidenceRow {
  readonly accountId: string;
  /** Stable ID of this evidence row, such as the comment ARI. */
  readonly id: string;
  /** Canonical underlying issue or page ID, shared by Jira and TWG rows. */
  readonly itemId: string;
  readonly source: EvidenceSource;
  readonly role: EvidenceRole;
  /** ISO timestamp of the contribution, with a time zone. */
  readonly occurredAt: string;
  readonly url: string;
  /** Display name captured from the source system, when it supplied one. */
  readonly displayName?: string;
  /** Human key of the underlying issue, such as PAY-12. */
  readonly itemKey?: string;
  readonly itemSummary?: string;
}

export interface AccountActivity {
  /** Missing or null means the lookup could not confirm activity. */
  readonly active?: boolean | null;
}

/** A trusted, service-scoped record supplied by the backend after authorization. */
export interface AdminHandoverOverride {
  readonly accountId: string;
  readonly confirmedBy: string;
  readonly confirmedAt: string;
  readonly citation: string;
}

export interface VerdictInput {
  readonly dataset: Dataset;
  readonly completeness: EvidenceCompleteness;
  /** Fixed epoch milliseconds for both live replay and synthetic fixtures. */
  readonly asOf: number;
  readonly evidence: readonly EvidenceRow[];
  /** Allowed HTTPS citation hostnames and their subdomains, when provided. */
  readonly allowedUrlHosts?: readonly string[];
  readonly accounts: ReadonlyMap<string, AccountActivity>;
  readonly overrides?: readonly AdminHandoverOverride[];
  readonly viewerAccountId?: string;
  /** Preferred display names by account ID. */
  readonly displayNames?: ReadonlyMap<string, string>;
  /** Account IDs that share a team with the viewer. */
  readonly teamAffinity?: ReadonlySet<string>;
}

export const SAMPLE_DATASET_LABEL = "Sample dataset — illustrative only, not your Jira data";

const DAY_MS = 86_400_000;

/** Fully synthetic payments-handover input. Timestamps are relative to asOf. */
export function buildSampleVerdictInput(asOf: number): VerdictInput {
  const at = (ageDays: number) => new Date(asOf - ageDays * DAY_MS).toISOString();
  const issues = [
    { n: 1, summary: "Payment retries double-charge on timeout" },
    { n: 2, summary: "Migrate card tokenisation to the new vault" },
    { n: 3, summary: "Settlement report off by one day" },
    { n: 4, summary: "Refund webhook signature rotation" },
    { n: 5, summary: "Checkout latency regression after release" },
    { n: 6, summary: "Ledger reconciliation job fails nightly" },
  ].map(({ n, summary }) => ({
    itemId: `sample-${n}`, itemKey: `SAMPLE-${n}`, itemSummary: summary, url: `https://sample.invalid/browse/SAMPLE-${n}`,
  }));
  const names = { former: "Sample: Dev Former", maya: "Sample: Maya Rao", dev: "Sample: Arjun Mehta" };
  const ids = { former: "sample-former", maya: "sample-maya", dev: "sample-arjun" };
  const make = (
    who: keyof typeof ids, n: number, role: EvidenceRow["role"], source: EvidenceRow["source"], ageDays: number,
  ): EvidenceRow => ({
    id: `sample:${source}:${role}:${ids[who]}:${n}`,
    accountId: ids[who],
    source,
    role,
    occurredAt: at(ageDays),
    displayName: names[who],
    ...issues[n - 1],
  });
  const evidence: EvidenceRow[] = [
    make("former", 1, "resolved", "jira", 200),
    make("former", 2, "resolved", "jira", 230),
    make("maya", 1, "assigned", "jira", 60),
    make("maya", 2, "assigned", "jira", 90),
    make("dev", 3, "reported", "jira", 20),
    make("dev", 4, "reported", "jira", 40),
    make("dev", 3, "commented", "twg", 5),
    make("dev", 4, "commented", "twg", 8),
    make("dev", 5, "commented", "twg", 10),
    make("dev", 6, "commented", "twg", 12),
  ];
  return {
    dataset: "synthetic",
    completeness: "complete",
    asOf,
    evidence,
    accounts: new Map([
      [ids.former, { active: false }],
      [ids.maya, { active: true }],
      [ids.dev, { active: true }],
    ]),
    displayNames: new Map(Object.entries(ids).map(([who, id]) => [id, names[who as keyof typeof ids]])),
    teamAffinity: new Set([ids.dev]),
  };
}
