// Public docs describe these curated fields. Validate them against the demo
// site's Preview schema before using them as a source of verdict evidence.
export const EVIDENCE_WINDOW_DAYS = 365;

const COMMENTS_SINCE_DEFAULT = `$since: String! = "P${EVIDENCE_WINDOW_DAYS}D"`;
const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const COMMENT_FIELDS = `edges {
    node {
      ... on JiraWorkItemComment {
        id
        createdAt
        deleted
        webUrl
        author { name ... on AtlassianUser { accountId } }
      }
    }
  }
  ${PAGE_INFO}`;

export const TWG_QUERIES = {
  userInTeams: {
    operationName: "handovercheck_userTeams",
    query: `query handovercheck_userTeams($userId: ID!, $after: String) {
      atlassianUserInTeams(userId: $userId, first: 25, after: $after) {
        edges { node { ... on AtlassianTeam { id displayName } } }
        ${PAGE_INFO}
      }
    }`,
  },
  teamMembers: {
    operationName: "handovercheck_teamMembers",
    query: `query handovercheck_teamMembers($teamAri: ID!, $after: String) {
      atlassianTeamMembers(teamAri: $teamAri, first: 25, after: $after) {
        edges { node { ... on AtlassianUser { id accountId name } } }
        ${PAGE_INFO}
      }
    }`,
  },
  jiraComments: {
    operationName: "handovercheck_jiraComments",
    query: `query handovercheck_jiraComments($id: ID!, $after: String, ${COMMENTS_SINCE_DEFAULT}) {
      jiraWorkItemComments(id: $id, first: 25, after: $after, since: $since) {
        ${COMMENT_FIELDS}
      }
    }`,
  },
  userAssignedJiraWork: {
    operationName: "handovercheck_assignedWork",
    query: `query handovercheck_assignedWork($userId: ID!, $after: String) {
      atlassianUserAssignedJiraWorkItems(userId: $userId, first: 25, after: $after) {
        edges { node { ... on JiraWorkItem { id title status { name } } } }
        ${PAGE_INFO}
      }
    }`,
  },
  confluenceContributors: {
    operationName: "handovercheck_pageContributors",
    query: `query handovercheck_pageContributors($id: ID!, $after: String) {
      confluencePageContributors(id: $id, first: 25, after: $after) {
        edges { node { ... on AtlassianUser { id accountId name } } }
        ${PAGE_INFO}
      }
    }`,
  },
} as const;

export function completenessFromPageInfos(pageInfos: readonly { hasNextPage: boolean }[]): "incomplete" | "complete" {
  return pageInfos.some(({ hasNextPage }) => hasNextPage) ? "incomplete" : "complete";
}

const USER_ARI_PREFIX = "ari:cloud:identity::user/";
const IDENTITY_ID = /^[a-zA-Z0-9_:-]+$/;
const CLOUD_ID = /^[a-zA-Z0-9_-]+$/;
const NUMERIC_ID = /^\d+$/;

export function toUserAri(accountId: string): string {
  if (!IDENTITY_ID.test(accountId)) {
    throw new TypeError("Expected a raw Atlassian account ID");
  }
  return USER_ARI_PREFIX + accountId;
}

export function accountIdFromUserAri(ari: string): string | undefined {
  if (!ari.startsWith(USER_ARI_PREFIX)) {
    return undefined;
  }
  const accountId = ari.slice(USER_ARI_PREFIX.length);
  return IDENTITY_ID.test(accountId) ? accountId : undefined;
}

export function toJiraIssueAri(cloudId: string, issueId: string): string {
  if (!CLOUD_ID.test(cloudId) || !NUMERIC_ID.test(issueId)) {
    throw new TypeError("Expected a cloud ID and a numeric Jira issue ID from REST");
  }
  return `ari:cloud:jira:${cloudId}:issue/${issueId}`;
}

export function parseJiraIssueAri(ari: string): { cloudId: string; issueId: string } | undefined {
  const match = /^ari:cloud:jira:([a-zA-Z0-9_-]+):issue\/(\d+)$/.exec(ari);
  return match ? { cloudId: match[1], issueId: match[2] } : undefined;
}

export function buildJiraCommentsBatch(issueAris: readonly string[]) {
  if (issueAris.length < 1 || issueAris.length > 30) {
    throw new RangeError("Expected between 1 and 30 Jira issue ARIs");
  }
  if (new Set(issueAris).size !== issueAris.length || issueAris.some((ari) => !parseJiraIssueAri(ari))) {
    throw new TypeError("Expected distinct Jira issue ARIs");
  }

  const operationName = "handovercheck_commentsBatch";
  const variables: Record<string, string> = {};
  const declarations: string[] = [];
  const fields: string[] = [];
  const aliases: Record<string, string> = {};

  for (const [index, ari] of issueAris.entries()) {
    const variable = `issue${index}`;
    const alias = `comments${index}`;
    variables[variable] = ari;
    aliases[alias] = ari;
    declarations.push(`$${variable}: ID!`);
    fields.push(`${alias}: jiraWorkItemComments(id: $${variable}, first: 25, since: $since) {
      ${COMMENT_FIELDS}
    }`);
  }

  const args = [...declarations, COMMENTS_SINCE_DEFAULT].join(", ");
  const query = `query ${operationName}(${args}) {\n${fields.join("\n")}\n}`;
  return { operationName, query, variables, aliases };
}
