# HandoverCheck

**Submission:** https://devpost.com/software/handovercheck · **Demo video:** https://youtu.be/tROSL8aDiQY

**Can this work be handed over safely — and who is the evidence-backed backup?**

HandoverCheck is an Atlassian Forge app for Jira and Rovo. It reads the work
evidence already in Atlassian — who was assigned, who reported, and who
commented — and turns it into a handover verdict with cited evidence, instead
of relying on memory or a self-declared skills matrix.

Built for **Codegeist 2026** ("Build with context. Ship with confidence.").
Category: **Apps for Software Teams**. Bonus prize entered: **Best apps with
Teamwork Graph integration**.

> **Honesty note (read first).** Every number in this README is either
> labelled **live** (observed on the demo site below) or **synthetic**
> (deterministic test fixtures). No usage, accuracy, or time-saved metrics are
> claimed — none have been measured with real teams yet.

## What it does

- **Jira issue panel** (`jira:issuePanel`, native UI Kit): opens on any Jira
  issue and shows the verdict, completeness, evidence-row count, and
  Teamwork Graph diagnostics (comment count, team count) for that issue.
- **Rovo agent** (`rovo:agent` + reusable `action`): ask HandoverCheck about
  an issue in Rovo chat. The agent calls the same backend check as the panel,
  reports the returned verdict, cites its evidence, and only suggests a
  backup returned by the action.
- **One shared check**: panel and Rovo run the identical code path
  (`checkHandover`), so the two surfaces cannot disagree.

## The verdict model

Evidence is scored deterministically — the same evidence always produces the
same result:

| Role | Weight |
|---|---|
| Resolved | 4 |
| Assigned | 3 |
| Commented | 2 |
| Reported | 1 |
| Contributed | 1 |

- Scores decay with a **180-day half-life**; one work item counts once per
  person, at its strongest role.
- A contributor counts as an expert only with **≥2 evidence rows** and
  **score ≥2**.
- Verdicts: **COVERED** (≥2 active experts), **SINGLE_POINT** (exactly 1),
  **AT_RISK** (historical experts exist, none active), **UNKNOWN**
  (incomplete, restricted, invalid, or insufficient evidence).
- A person is treated as departed only on an explicit signal: Jira
  `active === false`, or a dated, cited admin-confirmed handover record.
  Unknown activity is reported as unknown — never as departed.
- The viewer counts toward coverage but is never suggested as their own
  backup.
- Incomplete evidence returns **UNKNOWN**, never a guessed verdict. Missing
  data is labelled incomplete, not presented as "nothing there".

## Teamwork Graph integration

HandoverCheck consumes the Teamwork Graph API from the Forge backend
(`api.asUser().requestTeamworkGraph(...)`, so results respect the asking
user's permissions):

- `jiraWorkItemComments` — comment authorship on the issue becomes cited
  "commented" evidence rows (365-day window, first page of 25).
- `atlassianUserInTeams` — the viewer's team memberships, shown in the panel
  as a graph diagnostic.

Graph evidence is not decorative: the verdict engine includes a
TWG-on/TWG-off comparison (`compareTwgBackup`) that only counts the graph as
mattering when a TWG-cited evidence row changes the suggested backup. That
comparison is covered by synthetic tests (see below).

## Verified status (updated 22 Dec 2026; live checks 12–16 Dec)

**Live** — observed on the Forge demo site `one-atlas-exvb.atlassian.net`:

- Deployed as **v2.1.0** (development + production); `forge lint` clean.
- Installed on the demo site (Jira + Confluence), installations up to date,
  all graph scopes granted.
- Teamwork Graph query verified live: `atlassianUserInTeams` returned
  **20 teams** for the viewer on the demo site.
- Rovo agent verified live in Ask Rovo on the demo site; the panel on
  SECOPS-148 honestly shows UNKNOWN with incomplete evidence.

**Synthetic** — deterministic fixtures in `verdict.test.ts` and
`check.test.ts` (all accounts, issues, and dates are synthetic, on
`synthetic.example.invalid` URLs):

- COVERED, SINGLE_POINT, AT_RISK, and UNKNOWN verdict paths, including
  viewer-counted-but-not-self-recommended, unknown-activity handling, and
  the TWG-changes-backup comparison.
- Test suite: **62/62 passing** (49 `it()` + 13 `it.each` cases, re-run
  22 Dec 2026); strict TypeScript typecheck clean.

**Known limitation, stated plainly:** related-issue evidence collection
(component/label/project) is built and completeness can be `complete` when
no incompleteness reasons remain, but on the verified demo issue the live
check reported **UNKNOWN / incomplete** (0 related issues found), so no live
COVERED / SINGLE_POINT / AT_RISK verdict is claimed yet. Those outcomes are
proven on synthetic fixtures through the same verdict engine, not yet on
live service data. The panel shows this state honestly rather than dressing
it up.

## Permissions and privacy

Manifest scopes (read scopes plus `storage:app`; no Jira/Confluence write
scopes, no external egress, no Forge LLM, no API keys):

- `read:jira-work`, `read:jira-user`, `storage:app`
- `read:graph:issue:jira`, `read:graph:issue-comment:jira`,
  `read:graph:issue-status:jira`, `read:graph:user:atlassian`,
  `read:graph:team:atlassian`, `read:graph:page:confluence`

All reads run as the asking user (`api.asUser()`), so HandoverCheck can only
surface evidence that user can already see. Ranking uses work evidence only —
no personal attributes.

## Tech stack

- Atlassian Forge (Node.js 24 runtime), TypeScript (strict)
- Forge UI Kit (`@forge/react`) native issue panel; `@forge/resolver`,
  `@forge/bridge`, `@forge/api`
- Rovo agent + action modules sharing one backend handler
- Teamwork Graph curated queries via `requestTeamworkGraph`
- Vitest for the verdict engine and query builders

## Try it (judges)

Installation link: **judges-only — provided in the Devpost submission's
judge installation-link field** (omitted from this public repo).

Judge setup details are in the Devpost submission. In short: open the
installation link as a site/org admin,
grant the requested scopes, open any Jira issue, and open the HandoverCheck
panel; then enable the HandoverCheck agent under Browse Agents and ask it
about the same issue in Rovo.

## Roadmap (not claimed as built)

- A live project with enough related-issue evidence to reach COVERED /
  SINGLE_POINT / AT_RISK on real data (related-issue collection by
  component/label/project is already built).
- Admin-confirmed handover records as a citable departure signal in the UI.
- Confluence contributor evidence, if the graph query proves cheap enough.

---

*HandoverCheck — knowledge-concentration checks for software teams, with
evidence you can click. Synthetic results are always labelled synthetic;
live results are always labelled live.*
