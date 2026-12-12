import api, { NeedsAuthenticationError, route } from "@forge/api";
import {
  buildSampleVerdictInput, SAMPLE_DATASET_LABEL,
  type AccountActivity, type EvidenceRole, type EvidenceRow,
} from "./evidence";
import { compareTwgBackup, evaluateVerdict, validTimestamp, type VerdictResult } from "./verdict";
import {
  buildJiraCommentsBatch, parseJiraIssueAri, TWG_QUERIES, toJiraIssueAri, toUserAri,
} from "./twg";

interface Invocation {
  issueRef?: string;
  viewerAccountId?: string;
  promptForConsent?: boolean;
  cloudId?: string;
}

interface Issue {
  id: string;
  key: string;
  summary: string | null;
  status: string | null;
  url: string | null;
}

export interface RelatedIssue {
  key: string;
  summary: string | null;
  status: string | null;
  url: string;
  relation: string;
}

export interface SampleResult {
  label: string;
  verdict: VerdictResult;
  twgChangedBackup: boolean;
  changedBackupEvidence: EvidenceRow | null;
}

export interface CheckResult extends VerdictResult {
  completeness: "complete" | "incomplete";
  completenessReasons: string[];
  issue: Issue | null;
  jiraDiagnostic: string | null;
  evidence: EvidenceRow[];
  evidenceCount: number;
  relatedIssues: RelatedIssue[];
  relatedIssueCount: number;
  twgDiagnostic: string | null;
  twgCommentCount: number;
  twgTeamCount: number;
  twgTeams: string[];
  sample: SampleResult | null;
}

export const MAX_RELATED_ISSUES = 30;
const MAX_JQL_VALUES = 10;
const MAX_LITERAL_LENGTH = 100;
const MAX_USER_LOOKUPS = 20;
const MAX_TEAM_LOOKUPS = 3;
const MAX_REASON_LENGTH = 200;
const MAX_REASONS = 12;
const MAX_SUMMARY_LENGTH = 200;
const COMMENT_BATCH_SIZE = 30;
const ISSUE_FIELDS = "summary,status,assignee,reporter,created,updated,resolutiondate,components,labels,project";

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function issueId(value: unknown): string | undefined {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof id === "string" && /^\d+$/.test(id) ? id : undefined;
}

function issueKey(value: unknown): string | undefined {
  const key = nonEmptyString(value);
  return key && /^[a-z][a-z0-9_]*-\d+$/i.test(key) ? key : undefined;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function reason(text: string): string {
  return clip(text.replace(/\s+/g, " ").trim(), MAX_REASON_LENGTH);
}

function jqlLiteral(value: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, MAX_LITERAL_LENGTH);
  return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function boundedValues(values: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    const clean = value.trim().slice(0, MAX_LITERAL_LENGTH);
    if (clean) seen.add(clean);
    if (seen.size >= MAX_JQL_VALUES) break;
  }
  return [...seen];
}

export function buildRelatedJql(input: {
  projectKey: string; anchorKey: string; components?: readonly string[]; labels?: readonly string[];
}): string {
  const components = boundedValues(input.components ?? []);
  const labels = boundedValues(input.labels ?? []);
  const clauses = [`project = ${jqlLiteral(input.projectKey)}`, `key != ${jqlLiteral(input.anchorKey)}`, "updated >= -365d"];
  const overlap = [
    components.length ? `component in (${components.map(jqlLiteral).join(", ")})` : "",
    labels.length ? `labels in (${labels.map(jqlLiteral).join(", ")})` : "",
  ].filter(Boolean);
  if (overlap.length) clauses.push(`(${overlap.join(" OR ")})`);
  return `${clauses.join(" AND ")} ORDER BY updated DESC`;
}

function names(value: unknown, pick: (item: Record<string, unknown>) => unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .map((item) => typeof item === "string" ? item : nonEmptyString(pick(record(item) ?? {})))
    .filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

interface Collected {
  evidence: EvidenceRow[];
  accounts: Map<string, AccountActivity>;
  displayNames: Map<string, string>;
  /** Contributions seen but not usable as evidence; each forces incomplete. */
  dropped: string[];
}

const CLOCK_SKEW_MS = 5 * 60_000;

/** Valid timestamp, clamping small future clock skew to asOf. */
function usableTimestamp(value: unknown, asOf: number): string | undefined {
  if (typeof value !== "string") return undefined;
  if (validTimestamp(value, asOf) !== undefined) return value;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > asOf && at - asOf <= CLOCK_SKEW_MS
    ? new Date(asOf).toISOString()
    : undefined;
}

function collectIssue(
  id: string, key: string, fields: Record<string, unknown> | undefined, url: string | undefined,
  asOf: number, out: Collected,
) {
  const summary = nonEmptyString(fields?.summary);
  const resolved = usableTimestamp(fields?.resolutiondate, asOf);
  const resolvedOk = resolved !== undefined;
  const contributions: { role: EvidenceRole; user?: Record<string, unknown>; timestamp: unknown }[] = [
    resolvedOk
      ? { role: "resolved", user: record(fields?.assignee), timestamp: resolved }
      : { role: "assigned", user: record(fields?.assignee), timestamp: fields?.updated },
    { role: "reported", user: record(fields?.reporter), timestamp: fields?.created },
  ];
  for (const { role, user, timestamp } of contributions) {
    const accountId = nonEmptyString(user?.accountId);
    if (!accountId) continue;
    if (typeof user?.active === "boolean") {
      out.accounts.set(accountId, { active: user.active });
    }
    const displayName = nonEmptyString(user?.displayName);
    if (displayName && !out.displayNames.has(accountId)) out.displayNames.set(accountId, clip(displayName, 100));
    const occurredAt = usableTimestamp(timestamp, asOf);
    if (!occurredAt) {
      out.dropped.push(`A ${role} contribution on ${key} had no usable timestamp and was not counted.`);
    } else if (url) {
      out.evidence.push({
        id: `jira:${id}:${role}`,
        itemId: id,
        source: "jira",
        role,
        accountId,
        occurredAt,
        url,
        itemKey: key,
        ...(summary ? { itemSummary: clip(summary, MAX_SUMMARY_LENGTH) } : {}),
        ...(displayName ? { displayName: clip(displayName, 100) } : {}),
      });
    }
  }
}

async function readJiraIssue({ issueRef, promptForConsent }: Invocation, asOf: number) {
  const out: Collected = { evidence: [], accounts: new Map(), displayNames: new Map(), dropped: [] };
  const failed = (diagnostic: string) => ({
    issue: null, reasons: [reason(diagnostic)], ...out, site: null as URL | null, anchor: null as AnchorMeta | null,
  });
  const ref = issueKey(issueRef) ?? issueId(issueRef);
  if (!ref) {
    return failed(issueRef ? "The Jira issue key is invalid." : "No Jira issue was supplied.");
  }

  let body: Record<string, unknown> | undefined;
  try {
    const response = await api.asUser().requestJira(route`/rest/api/3/issue/${ref}?fields=${ISSUE_FIELDS}`);
    if (!response.ok) {
      return failed(`Jira issue lookup returned HTTP ${response.status}.`);
    }
    body = record(await response.json());
  } catch (error) {
    if (error instanceof NeedsAuthenticationError) {
      if (promptForConsent) throw error;
      return failed("Authorize HandoverCheck in the Jira issue panel and try again.");
    }
    return failed("The Jira issue could not be read.");
  }

  const id = issueId(body?.id);
  const key = issueKey(body?.key);
  if (!id || !key) {
    return failed("Jira did not return a valid issue ID and key.");
  }
  const fields = record(body?.fields);
  const issue: Issue = {
    id,
    key,
    summary: nonEmptyString(fields?.summary) ?? null,
    status: nonEmptyString(record(fields?.status)?.name) ?? null,
    url: null,
  };

  const reasons: string[] = [];
  let site: URL | null = null;
  let diagnostic: string | null = null;
  try {
    const response = await api.asUser().requestJira(route`/rest/api/3/serverInfo`);
    if (response.ok) {
      const baseUrl = nonEmptyString(record(await response.json())?.baseUrl);
      const candidate = baseUrl ? new URL(baseUrl) : null;
      if (candidate?.protocol === "https:" && !candidate.username && !candidate.password) {
        site = candidate;
        issue.url = new URL(`/browse/${key}`, candidate).href;
      }
    } else {
      diagnostic = `Jira site lookup returned HTTP ${response.status}.`;
    }
  } catch {
    diagnostic = "The Jira site could not be read.";
  }
  if (!issue.url) {
    diagnostic ??= "Jira did not return a valid HTTPS site URL.";
  }
  if (diagnostic) reasons.push(diagnostic);

  collectIssue(id, key, fields, issue.url ?? undefined, asOf, out);
  const prefix = key.split("-")[0];
  const rawProject = nonEmptyString(record(fields?.project)?.key);
  const rawComponents = names(fields?.components, (c) => c.name);
  const rawLabels = names(fields?.labels, () => undefined);
  const anchor: AnchorMeta = {
    projectKey: rawProject && /^[A-Za-z][A-Za-z0-9_]*$/.test(rawProject) ? rawProject : prefix,
    components: boundedValues(rawComponents),
    labels: boundedValues(rawLabels),
  };
  const truncated = (raw: string[], kept: string[]) =>
    raw.length > kept.length || raw.some((v) => v.trim().length > MAX_LITERAL_LENGTH);
  if (truncated(rawComponents, anchor.components) || truncated(rawLabels, anchor.labels)) {
    reasons.push(`Only the first ${MAX_JQL_VALUES} components/labels (100 chars each) were used to find related issues.`);
  }
  return { issue, reasons, ...out, site, anchor };
}

interface AnchorMeta {
  projectKey: string;
  components: string[];
  labels: string[];
}

interface RelatedResult {
  related: RelatedIssue[];
  /** Numeric ID per related issue, in the same order as `related`. */
  ids: string[];
  reasons: string[];
}

function relationFor(fields: Record<string, unknown> | undefined, anchor: AnchorMeta): string {
  const components = names(fields?.components, (c) => c.name).map((n) => n.toLowerCase());
  const labels = names(fields?.labels, () => undefined).map((n) => n.toLowerCase());
  const component = anchor.components.find((name) => components.includes(name.toLowerCase()));
  if (component) return `component:${component}`;
  const label = anchor.labels.find((name) => labels.includes(name.toLowerCase()));
  return label ? `label:${label}` : "project";
}

async function readRelated(issue: Issue, anchor: AnchorMeta, site: URL, asOf: number, out: Collected): Promise<RelatedResult> {
  const result: RelatedResult = { related: [], ids: [], reasons: [] };
  const jql = buildRelatedJql({ projectKey: anchor.projectKey, anchorKey: issue.key, components: anchor.components, labels: anchor.labels });
  let body: Record<string, unknown> | undefined;
  try {
    const response = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        jql,
        maxResults: MAX_RELATED_ISSUES + 1,
        fields: ISSUE_FIELDS.split(","),
      }),
    });
    if (!response.ok) {
      result.reasons.push(reason(`Related-issue search returned HTTP ${response.status}.`));
      return result;
    }
    body = record(await response.json());
  } catch {
    result.reasons.push("Related issues could not be searched.");
    return result;
  }
  if (!Array.isArray(body?.issues)) {
    result.reasons.push("Related-issue search returned an unexpected response.");
    return result;
  }
  const seen = new Set([issue.key.toLowerCase()]);
  for (const raw of body.issues.slice(0, MAX_RELATED_ISSUES)) {
    const item = record(raw);
    const id = issueId(item?.id);
    const key = issueKey(item?.key);
    if (!id || !key) {
      result.reasons.push("A related issue in the search response could not be read and was skipped.");
      continue;
    }
    if (seen.has(key.toLowerCase())) continue;
    seen.add(key.toLowerCase());
    const fields = record(item?.fields);
    const url = new URL(`/browse/${key}`, site).href;
    const summary = nonEmptyString(fields?.summary);
    result.related.push({
      key,
      summary: summary ? clip(summary, MAX_SUMMARY_LENGTH) : null,
      status: nonEmptyString(record(fields?.status)?.name) ?? null,
      url,
      relation: relationFor(fields, anchor),
    });
    result.ids.push(id);
    collectIssue(id, key, fields, url, asOf, out);
  }
  if (body.issues.length > MAX_RELATED_ISSUES || body.isLast === false) {
    result.reasons.push(`Related issues were truncated at ${MAX_RELATED_ISSUES}; older matches were not read.`);
  }
  return result;
}

type TwgRequest = (query: string, variables: Record<string, unknown>, operationName: string) => Promise<Response>;

function twgClient(): TwgRequest | undefined {
  const client = api.asUser() as unknown as { requestTeamworkGraph?: TwgRequest };
  return typeof client.requestTeamworkGraph === "function" ? client.requestTeamworkGraph.bind(client) : undefined;
}

async function twgRun(
  client: TwgRequest, label: string, query: string, variables: Record<string, unknown>, operationName: string,
): Promise<{ data: Record<string, unknown> | undefined; error: string | null }> {
  try {
    const response = await client(query, variables, operationName);
    const body = record(await response.json().catch(() => undefined));
    const data = record(body?.data);
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    if (!response.ok || errors.length) {
      const messages = errors.map((e) => nonEmptyString(record(e)?.message)).filter(Boolean).join("; ");
      return { data, error: reason(`${label}: ${messages || `HTTP ${response.status}`}`) };
    }
    return { data, error: data ? null : reason(`${label}: empty response`) };
  } catch {
    return { data: undefined, error: reason(`${label}: request failed`) };
  }
}

function sameSiteHttps(value: unknown, site: URL): string | undefined {
  const text = nonEmptyString(value);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password && url.hostname === site.hostname ? url.href : undefined;
  } catch {
    return undefined;
  }
}

interface IssueMeta { key: string; summary: string | null; url: string }

async function readTwgComments(
  client: TwgRequest, cloudId: string, metas: Map<string, IssueMeta>, site: URL, asOf: number, out: Collected,
) {
  const reasons: string[] = [];
  let commentCount = 0;
  let aris: string[];
  try {
    aris = [...metas.keys()].map((id) => toJiraIssueAri(cloudId, id));
  } catch {
    return { reasons: ["TWG comments skipped: invalid cloud or issue ID."], commentCount };
  }
  const chunks: string[][] = [];
  for (let i = 0; i < aris.length; i += COMMENT_BATCH_SIZE) chunks.push(aris.slice(i, i + COMMENT_BATCH_SIZE));
  const responses = await Promise.all(chunks.map(async (chunk) => {
    const batch = buildJiraCommentsBatch(chunk);
    return { batch, ...await twgRun(client, "TWG comments", batch.query, batch.variables, batch.operationName) };
  }));
  let paginated = false;
  let missing = false;
  for (const { batch, data, error } of responses) {
    if (error && !reasons.includes(error)) reasons.push(error);
    for (const [alias, ari] of Object.entries(batch.aliases)) {
      const issueIdValue = parseJiraIssueAri(ari)?.issueId;
      const meta = issueIdValue ? metas.get(issueIdValue) : undefined;
      const comments = record(data?.[alias]);
      if (!issueIdValue || !meta || !comments || !Array.isArray(comments.edges)) {
        missing = true;
        continue;
      }
      const pageInfo = record(comments.pageInfo);
      if (typeof pageInfo?.hasNextPage !== "boolean") missing = true;
      else if (pageInfo.hasNextPage) paginated = true;
      for (const edge of comments.edges) {
        const node = record(record(edge)?.node);
        if (!node || !nonEmptyString(node.id)) { missing = true; continue; }
        if (node.deleted === true) continue;
        commentCount++;
        const author = record(node.author);
        const accountId = nonEmptyString(author?.accountId);
        const created = usableTimestamp(node.createdAt, asOf);
        if (!accountId || !created) {
          out.dropped.push(`A comment on ${meta.key} had no usable author/timestamp and was not counted.`);
          continue;
        }
        const displayName = nonEmptyString(author?.name);
        if (displayName && !out.displayNames.has(accountId)) out.displayNames.set(accountId, clip(displayName, 100));
        out.evidence.push({
          id: String(nonEmptyString(node.id)),
          itemId: issueIdValue,
          source: "twg",
          role: "commented",
          accountId,
          occurredAt: created,
          url: sameSiteHttps(node.webUrl, site) ?? meta.url,
          itemKey: meta.key,
          ...(meta.summary ? { itemSummary: meta.summary } : {}),
          ...(displayName ? { displayName: clip(displayName, 100) } : {}),
        });
      }
    }
  }
  if (paginated) reasons.push("Some issues have more than 25 comments; only the first page was read.");
  if (missing) reasons.push("TWG comments were missing or malformed for some issues.");
  return { reasons, commentCount };
}

async function readTwgTeams(client: TwgRequest, viewerAccountId: string | undefined, out: Collected) {
  const reasons: string[] = [];
  const teams: string[] = [];
  const affinity = new Set<string>();
  let teamCount = 0;
  if (!viewerAccountId) return { reasons: ["TWG teams skipped: viewer account is unknown."], teams, affinity, teamCount };
  let userId: string;
  try {
    userId = toUserAri(viewerAccountId);
  } catch {
    return { reasons: ["TWG teams skipped: viewer account ID is not valid."], teams, affinity, teamCount };
  }
  const { operationName, query } = TWG_QUERIES.userInTeams;
  const result = await twgRun(client, "TWG teams", query, { userId }, operationName);
  if (result.error) reasons.push(result.error);
  const page = record(result.data?.atlassianUserInTeams);
  const edges = Array.isArray(page?.edges) ? page.edges : [];
  if (!page || !Array.isArray(page.edges)) reasons.push("TWG teams response was missing or malformed.");
  teamCount = edges.length;
  const teamPageInfo = record(page?.pageInfo);
  if (page && typeof teamPageInfo?.hasNextPage !== "boolean") reasons.push("TWG teams pagination info was missing.");
  else if (teamPageInfo?.hasNextPage === true) reasons.push("The viewer belongs to more than 25 teams; only the first page was read.");
  const nodes = edges.map((edge) => record(record(edge)?.node)).filter((node) => node !== undefined);
  for (const node of nodes) {
    const name = nonEmptyString(node.displayName);
    if (name && teams.length < 25) teams.push(clip(name, 100));
  }
  const withIds = nodes.filter((node) => nonEmptyString(node.id));
  if (withIds.length > MAX_TEAM_LOOKUPS) reasons.push(`Members of only the first ${MAX_TEAM_LOOKUPS} teams were read.`);
  const members = TWG_QUERIES.teamMembers;
  const pages = await Promise.all(withIds.slice(0, MAX_TEAM_LOOKUPS).map((node) =>
    twgRun(client, "TWG team members", members.query, { teamAri: String(nonEmptyString(node.id)) }, members.operationName)));
  for (const { data, error } of pages) {
    if (error && !reasons.includes(error)) reasons.push(error);
    const memberPage = record(data?.atlassianTeamMembers);
    if (!memberPage || !Array.isArray(memberPage.edges)) reasons.push("A TWG team-members response was missing or malformed.");
    const memberPageInfo = record(memberPage?.pageInfo);
    if (memberPage && typeof memberPageInfo?.hasNextPage !== "boolean") reasons.push("TWG team-members pagination info was missing.");
    else if (memberPageInfo?.hasNextPage === true) reasons.push("A team has more than 25 members; only the first page was read.");
    for (const edge of Array.isArray(memberPage?.edges) ? memberPage.edges : []) {
      const member = record(record(edge)?.node);
      const accountId = nonEmptyString(member?.accountId);
      if (!accountId || accountId === viewerAccountId) continue;
      affinity.add(accountId);
      const name = nonEmptyString(member?.name);
      if (name && !out.displayNames.has(accountId)) out.displayNames.set(accountId, clip(name, 100));
    }
  }
  return { reasons, teams, affinity, teamCount };
}

async function lookupUsers(out: Collected): Promise<string[]> {
  const reasons: string[] = [];
  const unknown = [...new Set(out.evidence.map(({ accountId }) => accountId))]
    .filter((id) => typeof out.accounts.get(id)?.active !== "boolean");
  if (unknown.length > MAX_USER_LOOKUPS) {
    reasons.push(`Account status was looked up for ${MAX_USER_LOOKUPS} of ${unknown.length} people.`);
  }
  const settled = await Promise.allSettled(unknown.slice(0, MAX_USER_LOOKUPS).map(async (accountId) => {
    const response = await api.asUser().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { accountId, body: record(await response.json()) };
  }));
  let failures = 0;
  for (const item of settled) {
    if (item.status === "rejected") { failures++; continue; }
    const { accountId, body } = item.value;
    if (typeof body?.active !== "boolean") { failures++; continue; }
    out.accounts.set(accountId, { active: body.active });
    const displayName = nonEmptyString(body.displayName);
    if (displayName) out.displayNames.set(accountId, clip(displayName, 100));
  }
  if (failures) reasons.push(`${failures} account lookup${failures === 1 ? "" : "s"} failed; activity stays unknown for those people.`);
  return reasons;
}

export async function checkHandover(invocation: Invocation): Promise<CheckResult> {
  const asOf = Date.now();
  const jira = await readJiraIssue(invocation, asOf);
  const { issue, site, anchor, evidence, accounts, displayNames } = jira;
  const out: Collected = { evidence, accounts, displayNames, dropped: jira.dropped };
  const jiraReasons = [...jira.reasons];

  let related: RelatedResult = { related: [], ids: [], reasons: [] };
  if (issue && anchor && site) {
    related = await readRelated(issue, anchor, site, asOf, out);
    jiraReasons.push(...related.reasons);
  }

  const twgReasons: string[] = [];
  let commentCount = 0;
  let teamCount = 0;
  let teams: string[] = [];
  let affinity = new Set<string>();
  const client = twgClient();
  if (!client) {
    twgReasons.push("Teamwork Graph is unavailable in this runtime.");
  } else {
    const metas = new Map<string, IssueMeta>();
    if (issue && issue.url && site && invocation.cloudId) {
      metas.set(issue.id, { key: issue.key, summary: issue.summary ? clip(issue.summary, MAX_SUMMARY_LENGTH) : null, url: issue.url });
      related.related.forEach((item, index) => metas.set(related.ids[index], { key: item.key, summary: item.summary, url: item.url }));
    } else {
      twgReasons.push("TWG comments skipped: missing cloudId, issue or site URL.");
    }
    const [comments, teamResult] = await Promise.all([
      metas.size && site && invocation.cloudId
        ? readTwgComments(client, invocation.cloudId, metas, site, asOf, out)
        : Promise.resolve({ reasons: [] as string[], commentCount: 0 }),
      readTwgTeams(client, invocation.viewerAccountId, out),
    ]);
    twgReasons.push(...comments.reasons, ...teamResult.reasons);
    commentCount = comments.commentCount;
    teamCount = teamResult.teamCount;
    teams = teamResult.teams;
    affinity = teamResult.affinity;
  }

  let userReasons: string[] = [];
  if (issue) userReasons = await lookupUsers(out);
  jiraReasons.push(...userReasons);

  jiraReasons.push(...out.dropped);
  const completenessReasons = [...new Set([...jiraReasons, ...twgReasons].map(reason))].slice(0, MAX_REASONS);
  const completeness: "complete" | "incomplete" =
    completenessReasons.length === 0 ? "complete" : "incomplete";
  const live = evaluateVerdict({
    dataset: "live", completeness, asOf, evidence, accounts, viewerAccountId: invocation.viewerAccountId,
    displayNames, teamAffinity: affinity,
    ...(site ? { allowedUrlHosts: [site.hostname] } : {}),
  });

  let sample: SampleResult | null = null;
  if (live.verdict === "UNKNOWN" || live.suggestedBackup === null) {
    const comparison = compareTwgBackup(buildSampleVerdictInput(asOf));
    sample = {
      label: SAMPLE_DATASET_LABEL,
      verdict: comparison.on,
      twgChangedBackup: comparison.changedBackupEvidence !== null,
      changedBackupEvidence: comparison.changedBackupEvidence,
    };
  }

  const join = (items: string[], sep: string) => items.length ? [...new Set(items.map(reason))].join(sep) : null;
  return {
    ...live,
    completeness,
    completenessReasons,
    issue,
    jiraDiagnostic: join(jiraReasons, " "),
    evidence,
    evidenceCount: evidence.length,
    relatedIssues: related.related,
    relatedIssueCount: related.related.length,
    twgDiagnostic: join(twgReasons, " | "),
    twgCommentCount: commentCount,
    twgTeamCount: teamCount,
    twgTeams: teams,
    sample,
  };
}
