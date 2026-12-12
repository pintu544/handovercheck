import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requestJira, requestTeamworkGraph, twgState } = vi.hoisted(() => ({
  requestJira: vi.fn(),
  requestTeamworkGraph: vi.fn(),
  twgState: { enabled: true },
}));
vi.mock("@forge/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@forge/api")>(),
  default: {
    asUser: () => twgState.enabled ? { requestJira, requestTeamworkGraph } : { requestJira },
  },
  route: (parts: TemplateStringsArray, ...values: string[]) =>
    parts.reduce((path, part, index) => `${path}${part}${encodeURIComponent(values[index] ?? "")}`, ""),
}));

import { NeedsAuthenticationError } from "@forge/api";
import { buildRelatedJql, type CheckResult } from "./src/check";
import { SAMPLE_DATASET_LABEL } from "./src/evidence";
import { handler, handoverCheckAction } from "./src/index";

const issue = {
  id: "10042",
  key: "OPS-7",
  fields: {
    summary: "Review incident handover",
    status: { name: "In Progress" },
    assignee: { accountId: "assignee", active: false },
    reporter: { accountId: "reporter" },
    created: "2025-12-03T02:00:00.000+0000",
    updated: "2025-12-05T03:00:00.000+0000",
  },
};
const browseUrl = "https://example.atlassian.net/browse/OPS-7";

function panel(issueContext: { key?: string; id?: string } = { key: "OLD-7" }, cloudId: string | null = "cloud-1") {
  return handler({
    call: { functionKey: "getVerdict", payload: { issueKey: "UNRELATED-1" } },
    context: { cloudId: cloudId ?? undefined, extension: { issue: issueContext } },
  }, { principal: { accountId: "viewer" } }) as Promise<CheckResult>;
}

interface World {
  anchor: unknown;
  search: () => Response | Promise<Response>;
  users: Record<string, unknown>;
  twg: (operation: string, variables: Record<string, string>) => Response | Promise<Response>;
}

let world: World;
const noTwg = () => Response.json({ data: {} });

function installWorld(overrides: Partial<World> = {}) {
  world = {
    anchor: issue,
    search: () => Response.json({ issues: [], isLast: true }),
    users: {},
    twg: noTwg,
    ...overrides,
  };
}

function searchCall() {
  const call = requestJira.mock.calls.find(([path]) => String(path).includes("/search/jql"));
  return call ? JSON.parse(call[1].body as string) : undefined;
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-12T00:00:00Z"));
  twgState.enabled = true;
  requestJira.mockReset();
  requestTeamworkGraph.mockReset();
  installWorld();
  requestJira.mockImplementation(async (path: string) => {
    if (path.includes("/serverInfo")) return Response.json({ baseUrl: "https://example.atlassian.net/" });
    if (path.includes("/search/jql")) return world.search();
    if (path.includes("/user?accountId=")) {
      const id = decodeURIComponent(path.split("accountId=")[1]);
      return id in world.users ? Response.json(world.users[id]) : new Response(null, { status: 404 });
    }
    return Response.json(world.anchor);
  });
  requestTeamworkGraph.mockImplementation(async (_query: string, variables: Record<string, string>, operation: string) =>
    world.twg(operation, variables));
});

afterEach(() => vi.restoreAllMocks());

describe("Forge entry points", () => {
  it("uses the panel issue context and cites Jira's canonical issue", async () => {
    const result = await panel();

    expect(requestJira.mock.calls[0][0]).toMatch(/^\/rest\/api\/3\/issue\/OLD-7\?fields=/);
    expect(result).toMatchObject({
      dataset: "live", verdict: "UNKNOWN", completeness: "incomplete", unknownReason: "incomplete",
      issue: { id: "10042", key: "OPS-7", summary: issue.fields.summary, status: "In Progress", url: browseUrl },
      jiraDiagnostic: "1 account lookup failed; activity stays unknown for those people.",
      evidenceCount: 2,
      evidence: [
        { role: "assigned", itemId: "10042", occurredAt: issue.fields.updated, url: browseUrl },
        { role: "reported", itemId: "10042", occurredAt: issue.fields.created, url: browseUrl },
      ],
      contributors: expect.arrayContaining([
        expect.objectContaining({ accountId: "assignee", availability: { status: "departed", departure: { source: "jira_inactive" } } }),
        expect.objectContaining({ accountId: "reporter", availability: { status: "unknown" } }),
      ]),
    });
  });

  it("uses the explicit Rovo key before the issue context and can fall back to a numeric context ID", async () => {
    const context = { jira: { issueKey: 7, issueId: 10042 } };
    const explicit = await handoverCheckAction({ issueKey: "REQ-4", context });
    const fallback = await handoverCheckAction({ context });

    const issuePaths = requestJira.mock.calls.map(([path]) => String(path)).filter((path) => path.includes("/issue/"));
    expect(issuePaths[0]).toContain("/issue/REQ-4?");
    expect(issuePaths[1]).toContain("/issue/10042?");
    expect(explicit).toMatchObject({ verdict: "UNKNOWN", evidenceCount: 2 });
    expect(fallback).toEqual(explicit);
  });

  it("keeps issue metadata when site lookup fails", async () => {
    requestJira.mockResolvedValueOnce(Response.json(issue)).mockRejectedValueOnce(new Error("upstream"));
    const result = await panel();
    expect(searchCall()).toBeUndefined();

    expect(result).toMatchObject({
      issue: { id: "10042", key: "OPS-7", url: null },
      jiraDiagnostic: "The Jira site could not be read.",
      evidenceCount: 0,
    });
  });

  it("handles an unreadable issue without resolving the site", async () => {
    requestJira.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const result = await panel();

    expect(result).toMatchObject({
      issue: null, jiraDiagnostic: "Jira issue lookup returned HTTP 403.", verdict: "UNKNOWN", evidenceCount: 0,
    });
    expect(requestJira).toHaveBeenCalledTimes(1);
  });

  it("lets Forge prompt for consent in Jira and explains the authorization requirement in Rovo", async () => {
    const error = new NeedsAuthenticationError("Authentication Required", "atlassian-token-service-key");
    requestJira.mockRejectedValue(error);

    await expect(panel()).rejects.toBe(error);
    expect(await handoverCheckAction({ issueKey: "OPS-7" })).toMatchObject({
      verdict: "UNKNOWN", jiraDiagnostic: "Authorize HandoverCheck in the Jira issue panel and try again.",
    });
  });

  it("omits rows with missing or invalid contribution data", async () => {
    world.anchor = {
      id: issue.id, key: issue.key,
      fields: { assignee: issue.fields.assignee, updated: "2025-02-30T00:00:00Z" },
    };

    const result = await panel();
    expect(result).toMatchObject({
      issue: { summary: null, status: null, url: browseUrl }, evidenceCount: 0, completeness: "incomplete",
    });
    expect(result.jiraDiagnostic).toContain("no usable timestamp");
  });

  it("rejects a missing issue or a path supplied as a Rovo issue input", async () => {
    expect(await handoverCheckAction({})).toMatchObject({ jiraDiagnostic: "No Jira issue was supplied." });
    expect(await handoverCheckAction({ issueKey: "../../serverInfo" })).toMatchObject({
      jiraDiagnostic: "The Jira issue key is invalid.",
    });
    expect(requestJira).not.toHaveBeenCalled();
  });
});

const user = (accountId: string, displayName: string, active = true) => ({ accountId, displayName, active });
const NOW = Date.parse("2026-12-12T00:00:00Z");
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString().replace("Z", "+0000");

function jiraIssue(id: string, key: string, fields: Record<string, unknown>) {
  return {
    id, key,
    fields: {
      summary: `Summary of ${key}`, status: { name: "Done" }, project: { key: "OPS" },
      created: ago(40), updated: ago(10), ...fields,
    },
  };
}

const anchorIssue = jiraIssue("10042", "OPS-7", {
  assignee: user("alice", "Alice Anchor"), reporter: user("bob", "Bob Reporter"),
  components: [{ name: "Payments" }], labels: ["checkout", 'say "hi"'], resolutiondate: null,
});
const related = [
  jiraIssue("10043", "OPS-8", {
    assignee: user("alice", "Alice Anchor"), reporter: user("bob", "Bob Reporter"),
    components: [{ name: "Payments" }], labels: ["checkout"], resolutiondate: ago(20),
  }),
  jiraIssue("10044", "OPS-9", {
    assignee: user("bob", "Bob Reporter"), reporter: user("bob", "Bob Reporter"), labels: ["checkout"],
  }),
];

function comment(id: string, accountId: string, createdAt: string, extra: Record<string, unknown> = {}) {
  return { node: { id, createdAt, deleted: false, author: { accountId, name: `TWG ${accountId}` }, ...extra } };
}

function commentsFor(byIssueId: Record<string, unknown[]>, pageInfo: Record<string, boolean> = {}) {
  const ids = Object.keys(byIssueId);
  return (variables: Record<string, string>) => {
    const data: Record<string, unknown> = {};
    Object.entries(variables).forEach(([name, ari]) => {
      const alias = name.replace("issue", "comments");
      const id = ari.split("/").pop() as string;
      data[alias] = { edges: ids.includes(id) ? byIssueId[id] : [], pageInfo: { hasNextPage: pageInfo[id] ?? false } };
    });
    return { data };
  };
}

function strongWorld(overrides: {
  comments?: Record<string, unknown[]>; pageInfo?: Record<string, boolean>; members?: unknown[];
} = {}): Partial<World> {
  const comments = commentsFor(overrides.comments ?? {
    "10043": [comment("c1", "carol", ago(5))],
    "10044": [comment("c2", "carol", ago(6), { webUrl: "https://example.atlassian.net/browse/OPS-9?focusedCommentId=1" }),
      comment("c3", "carol", ago(7), { deleted: true })],
  }, overrides.pageInfo);
  return {
    anchor: anchorIssue,
    search: () => Response.json({ issues: related, isLast: true }),
    users: { carol: user("carol", "Carol Commenter") },
    twg: (operation, variables) => {
      if (operation === "handovercheck_commentsBatch") return Response.json(comments(variables));
      if (operation === "handovercheck_userTeams") {
        return Response.json({ data: { atlassianUserInTeams: {
          edges: [{ node: { id: "ari:cloud:identity::team/t1", displayName: "Payments Squad" } }],
          pageInfo: { hasNextPage: false },
        } } });
      }
      return Response.json({ data: { atlassianTeamMembers: {
        edges: (overrides.members ?? [
          { node: { accountId: "carol", name: "Carol (team)" } }, { node: { accountId: "viewer", name: "Me" } },
        ]) as unknown[],
        pageInfo: { hasNextPage: false },
      } } });
    },
  };
}

describe("buildRelatedJql", () => {
  it("scopes to the project, excludes the anchor and escapes literals", () => {
    const jql = buildRelatedJql({
      projectKey: "OPS", anchorKey: "OPS-7", components: ["Pay"], labels: ['a"b', "c\\d"],
    });
    expect(jql).toBe(
      'project = "OPS" AND key != "OPS-7" AND updated >= -365d AND (component in ("Pay") OR labels in ("a\\"b", "c\\\\d")) ORDER BY updated DESC',
    );
  });

  it("falls back to same-project only and caps lists at 10 distinct values", () => {
    expect(buildRelatedJql({ projectKey: "OPS", anchorKey: "OPS-7" }))
      .toBe('project = "OPS" AND key != "OPS-7" AND updated >= -365d ORDER BY updated DESC');
    const many = Array.from({ length: 25 }, (_, i) => `l${i % 15}`);
    const jql = buildRelatedJql({ projectKey: "OPS", anchorKey: "OPS-7", labels: many });
    expect(jql.match(/"l\d+"/g)).toHaveLength(10 + 0);
  });
});

describe("related-issue search", () => {
  it("sends a bounded enhanced-search request using the anchor's project, components and labels", async () => {
    installWorld(strongWorld());
    await panel();
    const body = searchCall();
    expect(body.maxResults).toBe(31);
    expect(body.fields).toEqual(expect.arrayContaining(["resolutiondate", "components", "labels", "project"]));
    expect(body.jql).toContain('project = "OPS"');
    expect(body.jql).toContain('key != "OPS-7"');
    expect(body.jql).toContain('component in ("Payments")');
    expect(body.jql).toContain('labels in ("checkout", "say \\"hi\\"")');
    expect(requestJira.mock.calls.find(([path]) => String(path).includes("/search/jql"))?.[1].method).toBe("POST");
  });

  it("keeps 30 of 31 results and reports truncation", async () => {
    const many = Array.from({ length: 31 }, (_, i) => jiraIssue(String(20000 + i), `OPS-${100 + i}`, {}));
    installWorld({ anchor: anchorIssue, search: () => Response.json({ issues: many, isLast: true }) });
    const result = await panel();
    expect(result.relatedIssueCount).toBe(30);
    expect(result.relatedIssues.at(-1)?.key).toBe("OPS-129");
    expect(result.completeness).toBe("incomplete");
    expect(result.completenessReasons.join(" ")).toContain("truncated at 30");
  });

  it("treats isLast: false as truncation", async () => {
    installWorld({ anchor: anchorIssue, search: () => Response.json({ issues: [related[0]], isLast: false }) });
    expect((await panel()).completenessReasons.join(" ")).toContain("truncated");
  });
});

describe("complete live dataset", () => {
  it("returns a real verdict with display names, relations and TWG-backed evidence", async () => {
    installWorld(strongWorld());
    const result = await panel();

    expect(result).toMatchObject({
      completeness: "complete", completenessReasons: [], verdict: "COVERED", dataset: "live",
      sample: null, twgCommentCount: 2, twgTeamCount: 1, twgTeams: ["Payments Squad"],
      relatedIssueCount: 2,
      relatedIssues: [
        { key: "OPS-8", relation: "component:Payments", url: "https://example.atlassian.net/browse/OPS-8" },
        { key: "OPS-9", relation: "label:checkout", summary: "Summary of OPS-9" },
      ],
    });
    // Carol is a teammate and the viewer-adjacent active expert, so she is preferred over higher-scoring Alice.
    expect(result.suggestedBackup).toMatchObject({
      accountId: "carol", displayName: "Carol Commenter", sharedTeamWithViewer: true,
      availability: { status: "active" },
    });
    expect(result.evidence.some((row) => row.source === "twg" && row.itemKey === "OPS-9")).toBe(true);
    expect(result.evidence.filter((row) => row.source === "twg").map((row) => row.url).sort()).toEqual([
      "https://example.atlassian.net/browse/OPS-8",
      "https://example.atlassian.net/browse/OPS-9?focusedCommentId=1",
    ]);
    expect(JSON.stringify(result.evidence)).not.toContain("sample.invalid");
  });

  it("ignores comment links on another host", async () => {
    installWorld(strongWorld({ comments: {
      "10043": [comment("c1", "carol", ago(5), { webUrl: "https://evil.example/x" })],
      "10044": [comment("c2", "carol", ago(6), { webUrl: "http://example.atlassian.net/x" })],
    } }));
    const urls = (await panel()).evidence.filter((row) => row.source === "twg").map((row) => row.url);
    expect(urls).toEqual(["https://example.atlassian.net/browse/OPS-8", "https://example.atlassian.net/browse/OPS-9"]);
  });

  it("lets team affinity change the backup compared with score order", async () => {
    installWorld(strongWorld());
    const withTeam = await panel();
    installWorld(strongWorld({ members: [] }));
    const withoutTeam = await panel();

    expect(withoutTeam.activeExperts.map((c) => c.accountId)).toContain("carol");
    expect(withoutTeam.suggestedBackup?.accountId).toBe("alice");
    expect(withoutTeam.suggestedBackup?.sharedTeamWithViewer).toBe(false);
    expect(withTeam.suggestedBackup?.accountId).toBe("carol");
  });

  it("lets a TWG commenter on a related issue become an expert and the backup", async () => {
    installWorld(strongWorld());
    const withComments = await panel();
    installWorld(strongWorld({ comments: {}, members: [] }));
    const without = await panel();

    expect(withComments.suggestedBackup?.accountId).toBe("carol");
    expect(withComments.suggestedBackup?.evidence.every((row) => row.source === "twg")).toBe(true);
    expect(without.activeExperts.map((c) => c.accountId)).not.toContain("carol");
    expect(without.suggestedBackup?.accountId).toBe("alice");
  });

  it("never treats commenters as active unless a lookup confirms it", async () => {
    installWorld({ ...strongWorld(), users: {} });
    const result = await panel();
    expect(result.completeness).toBe("incomplete");
    expect(result.contributors.find((c) => c.accountId === "carol")?.availability).toEqual({ status: "unknown" });
  });
});

describe("honest completeness", () => {
  const cases: [string, Partial<World>, (r: CheckResult) => void][] = [
    ["search HTTP 500", { search: () => new Response(null, { status: 500 }) }, (r) => {
      expect(r.completenessReasons.join(" ")).toContain("Related-issue search returned HTTP 500");
      expect(r.jiraDiagnostic).toContain("HTTP 500");
    }],
    ["TWG GraphQL errors with partial data", { twg: (op, vars) => {
      if (op !== "handovercheck_commentsBatch") return noTwg();
      return Response.json({ ...commentsFor({ "10043": [comment("c1", "carol", ago(5))] })(vars), errors: [{ message: "partial failure" }] });
    } }, (r) => {
      expect(r.twgDiagnostic).toContain("partial failure");
      expect(r.evidence.some((row) => row.source === "twg")).toBe(true);
    }],
    ["comment pagination", { twg: (op, vars) => op === "handovercheck_commentsBatch"
      ? Response.json(commentsFor({ "10043": [comment("c1", "carol", ago(5))] }, { "10043": true })(vars)) : noTwg() }, (r) => {
      expect(r.twgDiagnostic).toContain("more than 25 comments");
    }],
    ["user lookup failure", { users: {} }, (r) => {
      expect(r.completenessReasons.join(" ")).toContain("account lookup");
    }],
    ["TWG HTTP failure", { twg: () => new Response("secret upstream body", { status: 503 }) }, (r) => {
      expect(r.twgDiagnostic).toContain("HTTP 503");
      expect(JSON.stringify(r)).not.toContain("secret upstream body");
    }],
  ];

  it.each(cases)("is incomplete and UNKNOWN on %s while keeping Jira evidence", async (_name, override, check) => {
    installWorld({ ...strongWorld(), ...override });
    const result = await panel();
    expect(result).toMatchObject({ completeness: "incomplete", verdict: "UNKNOWN", unknownReason: "incomplete" });
    expect(result.evidence.some((row) => row.source === "jira")).toBe(true);
    expect(result.completenessReasons.length).toBeGreaterThan(0);
    expect(result.completenessReasons.every((text) => text.length <= 200)).toBe(true);
    check(result);
  });

  it("is incomplete without a cloudId and skips TWG comments", async () => {
    installWorld(strongWorld());
    const result = await panel({ key: "OLD-7" }, null);
    expect(result).toMatchObject({ completeness: "incomplete", twgCommentCount: 0 });
    expect(result.twgDiagnostic).toContain("missing cloudId");
    expect(requestTeamworkGraph.mock.calls.some(([, , op]) => op === "handovercheck_commentsBatch")).toBe(false);
  });

  it("reports Teamwork Graph as unavailable when the runtime lacks it, without throwing", async () => {
    twgState.enabled = false;
    installWorld(strongWorld());
    expect(await panel()).toMatchObject({
      completeness: "incomplete", twgDiagnostic: "Teamwork Graph is unavailable in this runtime.",
    });
  });

  it("does not crash on an invalid viewer account ID", async () => {
    installWorld(strongWorld());
    const result = await handler({
      call: { functionKey: "getVerdict", payload: {} },
      context: { cloudId: "cloud-1", extension: { issue: { key: "OPS-7" } } },
    }, { principal: { accountId: "bad id!" } }) as CheckResult;
    expect(result.twgDiagnostic).toContain("viewer account ID is not valid");
    const live = await handoverCheckAction({ issueKey: "OPS-7" }) as CheckResult;
    expect(live.twgDiagnostic).toContain("viewer account is unknown");
  });
});

describe("labelled sample fallback", () => {
  it("attaches a synthetic sample whose TWG evidence changes the backup when live evidence is thin", async () => {
    const result = await panel();
    expect(result.verdict).toBe("UNKNOWN");
    expect(result.sample).toMatchObject({
      label: SAMPLE_DATASET_LABEL, twgChangedBackup: true,
      verdict: { dataset: "synthetic", verdict: "COVERED" },
      changedBackupEvidence: { source: "twg" },
    });
    expect(result.sample?.verdict.suggestedBackup?.displayName).toBe("Sample: Arjun Mehta");
    expect(result.dataset).toBe("live");
    expect(JSON.stringify(result.evidence)).not.toContain("sample");
  });

  it("is null when the live verdict is strong", async () => {
    installWorld(strongWorld());
    expect((await panel()).sample).toBeNull();
  });
});

describe("review must-fixes: silent drops force incomplete", () => {
  it("treats a null TWG teams field as malformed, not zero teams", async () => {
    const world = strongWorld();
    installWorld({
      ...world,
      twg: (operation, variables) => operation === "handovercheck_userTeams"
        ? Response.json({ data: { atlassianUserInTeams: null } })
        : world.twg!(operation, variables),
    });
    const result = await panel();
    expect(result.completeness).toBe("incomplete");
    expect(result.twgDiagnostic).toContain("missing or malformed");
  });

  it("treats missing comment pagination info as incomplete", async () => {
    const world = strongWorld();
    installWorld({
      ...world,
      twg: async (operation, variables) => {
        const response = await world.twg!(operation, variables);
        if (operation !== "handovercheck_commentsBatch") return response;
        const body = await response.json() as { data: Record<string, Record<string, unknown>> };
        for (const page of Object.values(body.data)) delete page.pageInfo;
        return Response.json(body);
      },
    });
    const result = await panel();
    expect(result.completeness).toBe("incomplete");
    expect(result.twgDiagnostic).toContain("missing or malformed");
  });

  it("discloses when anchor labels exceed the JQL cap", async () => {
    installWorld({
      ...strongWorld(),
      anchor: jiraIssue("10042", "OPS-7", {
        assignee: user("alice", "Alice Anchor"), reporter: user("bob", "Bob Reporter"),
        labels: Array.from({ length: 14 }, (_, i) => `label-${i}`),
      }),
    });
    const result = await panel();
    expect(result.completeness).toBe("incomplete");
    expect(result.completenessReasons.join(" ")).toContain("first 10 components/labels");
  });
});
