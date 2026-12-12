# GRILL — Forge handover probe

1. **What proves the wire-up works?** The Jira issue panel and Rovo action both return a live `UNKNOWN` verdict for a readable issue. The panel shows the issue, completeness, probe statuses, and evidence count.
2. **Which surface and stack?** Use Forge native UI Kit for the existing Jira panel, Forge Resolver for the bridge, and the existing TypeScript verdict evaluator for both entry points.
3. **Where does the issue come from?** Use the Jira panel's Forge context or the Rovo action issue input, with the Rovo Jira context as a fallback. Use the issue key and numeric ID returned by Jira to identify the issue after lookup.
4. **Whose permissions apply?** Jira and Teamwork Graph requests run as the invoking user. Read identity and tenant information from Forge invocation context.
5. **Where do citations point?** Resolve the site with Jira `serverInfo.baseUrl` and build an HTTPS `/browse/<issueKey>` link. A failed site lookup leaves issue metadata and probe diagnostics available.
6. **What counts as evidence?** Collect current assignment and reporter rows with available Jira timestamps and comment rows with stable IDs, timestamps, and author account IDs. Use issue `updated` as the assignment row's timestamp proxy. Carry through explicit Jira account activity values.
7. **How much Graph data is collected?** One page each from the existing issue-comments and viewer-team queries. Report counts, pagination, skipped calls, and bounded diagnostics. Retain usable partial comment data.
8. **What verdict is supported?** A single issue yields incomplete service-level evidence, so the evaluator returns `UNKNOWN` even if both Graph queries finish successfully.
9. **How will verification work?** Run local TypeScript and Vitest checks, exercise both entry points with mocked Forge calls, and inspect the panel's loading, result, and error states in a local browser fixture. Tenant verification is deferred for this no-deploy task.
