# SPEC — Forge handover probe

Jira users and Rovo users need to see which live work evidence is available before relying on a handover verdict. This probe tests the existing integration paths against one issue at a time.

## Requirements

- **FR-1** The Jira issue panel and Rovo action shall invoke a shared check using the issue and user information available to each surface.
- **FR-2** The check shall retrieve the issue key, ID, summary, and status and collect citable assignee and reporter evidence when those fields are available. It shall pass through explicit account activity values.
- **FR-3** The check shall request the first page of issue comments and viewer team membership when the required identifiers are available. It shall return a count, page status, and bounded diagnostics for each request, and collect citable comment evidence with author account IDs.
- **FR-4** The check shall return the live verdict, incomplete completeness, available evidence, and an evidence count. For this single-issue probe the verdict shall be `UNKNOWN`.
- **FR-5** The native Jira panel shall show loading, result, and error states. Results shall show the verdict, completeness, issue, evidence count, and both Teamwork Graph statuses. Upstream failures shall preserve any usable results.

## Operational requirements

- Run all upstream calls with the current user's permissions and the existing manifest scopes.
- Read at most one issue, one site metadata response, and one page per Graph query during each invocation. Bound displayed error messages to 160 characters.
- Typecheck the backend and frontend and verify the entry points, partial results, and failure states locally.

## Out of scope

Service discovery, service-wide coverage, further Graph pages, persistence, new scopes, tenant installation, and deployment.
