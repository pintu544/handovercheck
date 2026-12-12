import { makeInvoke } from "@forge/bridge";
import ForgeReconciler, {
  Box, Button, Heading, Inline, Link, List, ListItem, Lozenge,
  SectionMessage, Spinner, Stack, Strong, Text,
} from "@forge/react";
import { useEffect, useState } from "react";
import type { CheckResult } from "../check";

const invoke = makeInvoke<{ getVerdict: () => CheckResult }>();
type PanelState = { status: "loading" | "error" } | { status: "ready"; result: CheckResult };

/*
 * Defensive reads: the backend is concurrently adding people names, a
 * related-issue count, a sample-dataset flag and a richer suggested backup.
 * Every such field is read through `any` with several likely names/shapes,
 * so this panel renders correctly before and after those fields land.
 * Fields that are absent simply omit their section — nothing is invented.
 */
type AnyRecord = Record<string, any>;

const asRecord = (value: unknown): AnyRecord | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as AnyRecord)
    : undefined;

const asArray = (value: unknown): any[] => (Array.isArray(value) ? value : []);

const str = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
};

const num = (...values: unknown[]): number | undefined => {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (Array.isArray(value)) return value.length;
  }
  return undefined;
};

const bool = (...values: unknown[]): boolean =>
  values.some((value) => value === true || value === "true");

const truncate = (value: string, max = 300): string =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** Only ever render an https citation as a link; anything else stays text. */
const httpsUrl = (value: unknown): string | undefined => {
  const candidate = str(value);
  if (!candidate) return undefined;
  try {
    return new URL(candidate).protocol === "https:" ? candidate : undefined;
  } catch {
    return undefined;
  }
};

const shortId = (accountId: string): string =>
  accountId.length > 18 ? `${accountId.slice(0, 8)}…${accountId.slice(-4)}` : accountId;

const formatDate = (value: unknown): string | undefined => {
  const raw = str(value);
  if (!raw) return undefined;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : truncate(raw, 24);
};

const formatScore = (score: number | undefined): string =>
  score === undefined ? "—" : score.toFixed(1);

const plural = (count: number, singular: string, pluralForm = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : pluralForm}`;

/** accountId -> display name, from whichever shape the backend sends. */
function collectNames(result: AnyRecord): Map<string, string> {
  const names = new Map<string, string>();
  const add = (accountId: unknown, name: unknown) => {
    const id = str(accountId);
    const label = str(name);
    if (id && label && !names.has(id)) names.set(id, label);
  };
  const addEntry = (entry: unknown, keyHint?: string) => {
    if (typeof entry === "string") return add(keyHint, entry);
    const record = asRecord(entry);
    if (record) {
      add(
        str(record.accountId, record.id, record.userId, keyHint),
        str(record.displayName, record.name, record.label, record.fullName),
      );
    }
  };
  for (const field of ["people", "peopleNames", "displayNames", "names", "accounts", "users"]) {
    const value = result[field];
    if (Array.isArray(value)) value.forEach((entry) => addEntry(entry));
    else if (asRecord(value)) {
      for (const [key, entry] of Object.entries(value as AnyRecord)) addEntry(entry, key);
    }
  }
  for (const person of [
    ...asArray(result.contributors),
    ...asArray(result.activeExperts),
    result.suggestedBackup,
    result.backup,
  ]) {
    addEntry(person);
  }
  for (const row of asArray(result.evidence)) {
    const record = asRecord(row);
    if (record) add(record.accountId, str(record.displayName, record.authorName, record.name));
  }
  return names;
}

interface Person {
  accountId: string;
  name?: string;
  score?: number;
  evidenceCount: number;
  availability: "active" | "departed" | "unknown";
  departureSource?: string;
  roles: string[];
  lastActive?: string;
}

function normalisePeople(result: AnyRecord, names: Map<string, string>): Person[] {
  const raw = asArray(result.contributors).length
    ? asArray(result.contributors)
    : asArray(result.activeExperts);
  const people: Person[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    const accountId = record && str(record.accountId, record.id, record.userId);
    if (!record || !accountId) continue;
    const evidence = asArray(record.evidence);
    const availability = asRecord(record.availability);
    const status = str(availability?.status, record.availability, record.status)?.toLowerCase();
    const dates = evidence
      .map((row) => str(asRecord(row)?.occurredAt, asRecord(row)?.createdAt, asRecord(row)?.date))
      .filter((date): date is string => Boolean(date))
      .sort();
    people.push({
      accountId,
      name: str(record.displayName, record.name, record.label) ?? names.get(accountId),
      score: num(record.score),
      evidenceCount: num(record.evidenceCount, record.count) ?? evidence.length,
      availability: status === "active" ? "active" : status === "departed" ? "departed" : "unknown",
      departureSource: str(asRecord(availability?.departure)?.source),
      roles: [...new Set(evidence.map((row) => str(asRecord(row)?.role)).filter(Boolean) as string[])],
      lastActive: formatDate(dates[dates.length - 1]),
    });
  }
  return people.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

interface Citation {
  key: string;
  label: string;
  detail: string;
  url?: string;
}

function normaliseCitations(result: AnyRecord, names: Map<string, string>): Citation[] {
  let rows = asArray(result.evidence);
  if (!rows.length) {
    rows = asArray(result.contributors).flatMap((person) => asArray(asRecord(person)?.evidence));
  }
  const seen = new Set<string>();
  const citations: Citation[] = [];
  for (const entry of rows) {
    const row = asRecord(entry);
    if (!row) continue;
    const url = httpsUrl(row.url ?? row.href ?? row.link);
    const role = str(row.role) ?? "contributed";
    const source = (str(row.source) ?? "jira").toUpperCase();
    const accountId = str(row.accountId);
    const who = str(row.displayName, row.authorName, row.name)
      ?? (accountId ? names.get(accountId) ?? shortId(accountId) : "Unknown person");
    const when = formatDate(row.occurredAt ?? row.createdAt ?? row.date);
    const item = str(row.issueKey, row.key, row.title, row.summary, row.itemId);
    const key = str(row.id) ?? `${accountId ?? who}:${role}:${item ?? ""}:${when ?? ""}:${url ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push({
      key,
      label: `${who} — ${role}${item ? ` on ${item}` : ""}`,
      detail: [source, when].filter(Boolean).join(" · "),
      url,
    });
  }
  return citations;
}

const VERDICTS: Record<string, {
  title: string;
  appearance: "success" | "warning" | "error" | "information";
  lozenge: "success" | "warning" | "removed" | "inprogress";
  background: "color.background.success" | "color.background.warning"
    | "color.background.danger" | "color.background.information";
  meaning: (activeExperts: number) => string;
}> = {
  COVERED: {
    title: "Covered",
    appearance: "success",
    lozenge: "success",
    background: "color.background.success",
    meaning: (n) =>
      `At least two active people (${n} found) know this work well enough to pick it up. ` +
      "If one person is away, someone else can still carry it.",
  },
  SINGLE_POINT: {
    title: "Single point of failure",
    appearance: "warning",
    lozenge: "warning",
    background: "color.background.warning",
    meaning: () =>
      "Only one active person knows this work well enough to pick it up. " +
      "If they are away or leave, this work stalls — arrange a backup and a handover now.",
  },
  AT_RISK: {
    title: "At risk",
    appearance: "error",
    lozenge: "removed",
    background: "color.background.danger",
    meaning: () =>
      "The people who knew this work have left, and no active person has enough " +
      "evidence of knowing it. Treat this as uncovered until someone rebuilds that knowledge.",
  },
  UNKNOWN: {
    title: "Not enough evidence yet",
    appearance: "information",
    lozenge: "inprogress",
    background: "color.background.information",
    meaning: () =>
      "HandoverCheck cannot give a trustworthy verdict from the evidence it could read, " +
      "so it says so instead of guessing.",
  },
};

const UNKNOWN_REASONS: Record<string, string> = {
  incomplete:
    "The evidence search did not cover everything, so a verdict either way could be wrong.",
  restricted:
    "Some evidence is restricted and could not be read with your permissions.",
  invalid_evidence:
    "Some evidence rows failed validation (bad dates or citation links) and were excluded.",
  unknown_activity:
    "Whether a key person is still active could not be confirmed, so they cannot be counted as cover.",
  insufficient_evidence:
    "Nobody has enough citable work here yet to count as knowing it.",
};

const ROLE_LABELS: Record<string, string> = {
  resolved: "resolved",
  assigned: "assigned",
  commented: "commented",
  reported: "reported",
  contributed: "contributed",
};

export default function HandoverCheckPanel() {
  const [state, setState] = useState<PanelState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let mounted = true;
    setState({ status: "loading" });
    invoke("getVerdict")
      .then((result) => { if (mounted) setState({ status: "ready", result }); })
      .catch(() => { if (mounted) setState({ status: "error" }); });
    return () => { mounted = false; };
  }, [attempt]);

  if (state.status === "loading") {
    return (
      <Stack space="space.150">
        <Heading size="medium">HandoverCheck</Heading>
        <Inline space="space.100" alignBlock="center">
          <Spinner label="Checking handover coverage" />
          <Text>Reading Jira and Teamwork Graph evidence…</Text>
        </Inline>
      </Stack>
    );
  }

  if (state.status !== "ready") {
    return (
      <Stack space="space.150">
        <Heading size="medium">HandoverCheck</Heading>
        <SectionMessage appearance="error" title="Handover check unavailable">
          <Text>
            The check could not be completed. Nothing has been assumed about coverage —
            try again, and check that HandoverCheck is authorised for this issue.
          </Text>
        </SectionMessage>
        <Inline>
          <Button appearance="primary" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
        </Inline>
      </Stack>
    );
  }

  const result = state.result as AnyRecord;
  const names = collectNames(result);
  const people = normalisePeople(result, names);
  const citations = normaliseCitations(result, names);

  const verdictKey = (str(result.verdict) ?? "UNKNOWN").toUpperCase();
  const verdict = VERDICTS[verdictKey] ?? VERDICTS.UNKNOWN;
  const unknownReason = str(result.unknownReason)?.toLowerCase();
  const completeness = (str(result.completeness) ?? "incomplete").toLowerCase();
  const dataset = (str(result.dataset) ?? "").toLowerCase();
  const isSample = bool(
    result.isSample, result.sample, result.sampleDataset,
    result.isSampleDataset, result.sampleData, result.isSynthetic,
  ) || ["synthetic", "sample", "demo"].includes(dataset)
    || /sample|synthetic|demo/i.test(str(result.datasetLabel) ?? "");

  const activeExpertIds = new Set(
    asArray(result.activeExperts)
      .map((person) => str(asRecord(person)?.accountId, asRecord(person)?.id))
      .filter(Boolean) as string[],
  );
  const activeExpertCount = num(result.activeExpertCount) ?? activeExpertIds.size;
  const evidenceCount = num(result.evidenceCount) ?? citations.length;
  const relatedIssueCount = num(
    result.relatedIssueCount, result.relatedIssuesCount,
    result.relatedCount, result.relatedIssues,
  );
  const twgCommentCount = num(result.twgCommentCount, result.twgComments) ?? 0;
  const twgTeamCount = num(result.twgTeamCount, result.twgTeams) ?? 0;

  const issue = asRecord(result.issue);
  const issueUrl = httpsUrl(issue?.url);

  // Suggested backup: Contributor object today; tolerate a name/id-only shape.
  const backupRaw = result.suggestedBackup ?? result.backup;
  const backupRecord = asRecord(backupRaw);
  const backupAccountId = str(
    backupRecord?.accountId, backupRecord?.id,
    result.suggestedBackupAccountId, result.backupAccountId,
  );
  const backupName = str(
    backupRecord?.displayName, backupRecord?.name, backupRecord?.label,
    result.suggestedBackupName, result.backupName,
    typeof backupRaw === "string" ? backupRaw : undefined,
  ) ?? (backupAccountId ? names.get(backupAccountId) : undefined);
  const backupPerson = backupAccountId
    ? people.find((person) => person.accountId === backupAccountId)
    : undefined;
  const backupScore = num(backupRecord?.score) ?? backupPerson?.score;
  const backupEvidence = num(backupRecord?.evidenceCount, backupRecord?.evidence)
    ?? backupPerson?.evidenceCount;
  const backupReason = str(backupRecord?.reason, backupRecord?.why, result.suggestedBackupReason);
  const hasBackup = Boolean(backupName || backupAccountId);

  const diagnostics = [...new Set([
    str(result.jiraDiagnostic),
    str(result.twgDiagnostic),
    str(result.diagnostic),
    ...asArray(result.diagnostics).map((entry) =>
      typeof entry === "string" ? entry : str(asRecord(entry)?.message, asRecord(entry)?.detail)),
    ...asArray(result.warnings).map((entry) =>
      typeof entry === "string" ? entry : str(asRecord(entry)?.message)),
  ].filter(Boolean) as string[])].slice(0, 4);

  const shownCitations = citations.slice(0, 12);

  return (
    <Stack space="space.200">
      {/* Header */}
      <Stack space="space.050">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Heading size="medium">HandoverCheck</Heading>
          {isSample && <Lozenge appearance="discovery">Sample data</Lozenge>}
          {completeness === "complete" && <Lozenge appearance="success">Complete evidence</Lozenge>}
          <Button appearance="subtle" onClick={() => setAttempt((n) => n + 1)}>Refresh</Button>
        </Inline>
        <Text color="color.text.subtle">
          Who else could pick up this work if its owner were away — judged only from citable evidence.
        </Text>
        {issue && str(issue.key) && (
          <Text>
            <Strong>Issue</Strong>{" "}
            {issueUrl ? <Link href={issueUrl}>{str(issue.key)}</Link> : str(issue.key)}
            {str(issue.summary) ? ` · ${truncate(str(issue.summary) as string, 120)}` : ""}
            {str(issue.status) ? ` · ${str(issue.status)}` : ""}
          </Text>
        )}
      </Stack>

      {isSample && (
        <SectionMessage appearance="discovery" title="Sample dataset">
          <Text>
            This verdict is computed from sample data provided for demonstration —
            the people and issues shown are illustrative, not live workspace data.
          </Text>
        </SectionMessage>
      )}

      {/* Verdict banner */}
      <Box backgroundColor={verdict.background} padding="space.150">
        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Heading size="large">{verdict.title}</Heading>
            <Lozenge appearance={verdict.lozenge}>{verdictKey.replace(/_/g, " ")}</Lozenge>
          </Inline>
          <Text>{verdict.meaning(activeExpertCount)}</Text>
          {verdictKey === "UNKNOWN" && unknownReason && UNKNOWN_REASONS[unknownReason] && (
            <Text>{UNKNOWN_REASONS[unknownReason]}</Text>
          )}
          <Text color="color.text.subtle">
            {plural(activeExpertCount, "active expert")} · {plural(people.length, "person", "people")} with
            evidence · {plural(evidenceCount, "evidence row")}
            {relatedIssueCount !== undefined
              ? ` · ${plural(relatedIssueCount, "related issue")} checked`
              : ""}
          </Text>
        </Stack>
      </Box>

      {/* Completeness warnings — a withheld verdict is a feature, say why. */}
      {completeness === "incomplete" && (
        <SectionMessage appearance="warning" title="Evidence incomplete — verdict withheld">
          <Text>
            Only part of the relevant work could be read, so HandoverCheck will not
            claim this is covered or at risk. The people and citations below are what
            was found; treat the coverage question as still open.
          </Text>
        </SectionMessage>
      )}
      {completeness === "restricted" && (
        <SectionMessage appearance="error" title="Evidence restricted — verdict withheld">
          <Text>
            Some of the relevant work is restricted and could not be read with your
            permissions. Coverage cannot be judged until that evidence is accessible.
          </Text>
        </SectionMessage>
      )}

      {/* Suggested backup */}
      <Stack space="space.100">
        <Heading size="small">Suggested backup</Heading>
        {hasBackup ? (
          <Box backgroundColor="color.background.neutral.subtle" padding="space.150">
            <Stack space="space.050">
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Text><Strong>{backupName ?? shortId(backupAccountId as string)}</Strong></Text>
                <Lozenge appearance="success">Active expert</Lozenge>
              </Inline>
              <Text>
                Ask them to be the named backup for this work.
                {backupScore !== undefined ? ` Coverage score ${formatScore(backupScore)}` : ""}
                {backupEvidence !== undefined
                  ? `${backupScore !== undefined ? " from" : " Based on"} ${plural(backupEvidence, "evidence row")}.`
                  : ""}
              </Text>
              {backupReason && <Text color="color.text.subtle">{truncate(backupReason)}</Text>}
            </Stack>
          </Box>
        ) : (
          <Text color="color.text.subtle">
            {verdictKey === "COVERED" || verdictKey === "SINGLE_POINT"
              ? "No backup is suggested — the only active expert found may be you, so there is nobody else to name yet."
              : "No backup can be suggested until an active expert is confirmed from complete evidence."}
          </Text>
        )}
      </Stack>

      {/* Coverage people */}
      <Stack space="space.100">
        <Heading size="small">Who knows this work</Heading>
        {people.length === 0 ? (
          <Text color="color.text.subtle">
            No citable contributions were found for this issue yet. That is not proof
            nobody knows it — only that the evidence read so far names nobody.
          </Text>
        ) : (
          <Stack space="space.100">
            {people.map((person) => {
              const isExpert = activeExpertIds.has(person.accountId)
                || (person.availability === "active"
                  && person.evidenceCount >= 2
                  && (person.score ?? 0) >= 2);
              const wasExpert = person.availability === "departed"
                && person.evidenceCount >= 2
                && (person.score ?? 0) >= 2;
              return (
                <Box
                  key={person.accountId}
                  backgroundColor="color.background.neutral.subtle"
                  padding="space.150"
                >
                  <Stack space="space.050">
                    <Inline space="space.100" alignBlock="center" shouldWrap>
                      <Text>
                        <Strong>{person.name ?? shortId(person.accountId)}</Strong>
                      </Text>
                      {person.availability === "active" && (
                        <Lozenge appearance="success">Active</Lozenge>
                      )}
                      {person.availability === "departed" && (
                        <Lozenge appearance="removed">Departed</Lozenge>
                      )}
                      {person.availability === "unknown" && (
                        <Lozenge appearance="warning">Activity unconfirmed</Lozenge>
                      )}
                      {isExpert && <Lozenge appearance="inprogress">Counts as cover</Lozenge>}
                      {wasExpert && <Lozenge appearance="moved">Former expert</Lozenge>}
                      {backupAccountId === person.accountId && (
                        <Lozenge appearance="new">Suggested backup</Lozenge>
                      )}
                    </Inline>
                    <Text color="color.text.subtle">
                      Score {formatScore(person.score)} · {plural(person.evidenceCount, "evidence row")}
                      {person.roles.length
                        ? ` · ${person.roles.map((role) => ROLE_LABELS[role] ?? role).join(", ")}`
                        : ""}
                      {person.lastActive ? ` · last seen ${person.lastActive}` : ""}
                      {person.availability === "departed" && person.departureSource === "admin_override"
                        ? " · departure confirmed by an admin record"
                        : person.availability === "departed"
                          ? " · account no longer active"
                          : ""}
                    </Text>
                  </Stack>
                </Box>
              );
            })}
          </Stack>
        )}
      </Stack>

      {/* Evidence citations */}
      <Stack space="space.100">
        <Heading size="small">Evidence</Heading>
        {shownCitations.length === 0 ? (
          <Text color="color.text.subtle">
            No citations to show — every claim above rests only on the counts reported.
          </Text>
        ) : (
          <Stack space="space.050">
            {shownCitations.map((citation) => (
              <Text key={citation.key}>
                {citation.url
                  ? <Link href={citation.url}>{citation.label}</Link>
                  : citation.label}
                {citation.detail ? ` (${citation.detail})` : ""}
              </Text>
            ))}
            {citations.length > shownCitations.length && (
              <Text color="color.text.subtle">
                …and {plural(citations.length - shownCitations.length, "more citation")} not shown.
              </Text>
            )}
          </Stack>
        )}
      </Stack>

      {/* Teamwork Graph line */}
      <Stack space="space.050">
        <Heading size="small">Teamwork Graph</Heading>
        <Text>
          {twgCommentCount > 0 || twgTeamCount > 0
            ? `${plural(twgCommentCount, "comment")} found on this issue via Teamwork Graph · ` +
              `you are in ${plural(twgTeamCount, "team")}. Comment evidence counts toward the scores above.`
            : "No Teamwork Graph comment or team evidence was returned for this check."}
        </Text>
      </Stack>

      {diagnostics.length > 0 && (
        <SectionMessage appearance="warning" title="What could not be read">
          <Stack space="space.050">
            {diagnostics.map((diagnostic) => (
              <Text key={diagnostic}>{truncate(diagnostic)}</Text>
            ))}
          </Stack>
        </SectionMessage>
      )}

      {/* How it works */}
      <Box backgroundColor="color.background.neutral.subtle" padding="space.150">
        <Stack space="space.100">
          <Heading size="small">How this verdict is reached</Heading>
          <List type="unordered">
            <ListItem>
              <Text>
                Each person is scored from citable work only — resolving counts most,
                then being assigned, commenting, and reporting. Older work counts less
                (its weight halves every 180 days).
              </Text>
            </ListItem>
            <ListItem>
              <Text>
                A person counts as cover only with at least two evidence rows, a score
                of 2 or more, and a confirmed active account.
              </Text>
            </ListItem>
            <ListItem>
              <Text>
                Two or more such people means Covered; exactly one means a single point
                of failure; knowledge held only by people who left means At risk.
              </Text>
            </ListItem>
            <ListItem>
              <Text>
                If evidence is incomplete, restricted, or someone&apos;s activity cannot
                be confirmed, the verdict is withheld rather than guessed — and every
                claim links back to its source above.
              </Text>
            </ListItem>
          </List>
        </Stack>
      </Box>
    </Stack>
  );
}

ForgeReconciler.render(<HandoverCheckPanel />);
