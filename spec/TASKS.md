# TASKS — Forge handover probe

## Slice 1 — Jira issue evidence in the panel and action

- [ ] Wire both Forge handlers, read the Jira issue and site metadata, and evaluate the live single-issue evidence. Done when both entry points return `UNKNOWN`, cite the canonical issue browse URL, and handle missing fields and Jira errors.
- [ ] Mount the native panel and include TSX in typechecking. Done when the panel shows loading, result, and error states and the local typecheck and Vitest suite pass. Inspect these states in a browser fixture and obtain fresh adversarial QA and slice confirmation.

## Slice 2 — Teamwork Graph diagnostics and comment evidence

- [ ] Wire both curated queries to the shared check and render their diagnostics in the panel. Done when both surfaces preserve Jira evidence for errors, show pagination and counts, and return citable Graph comment rows for success or usable partial data.
- [ ] Run TypeScript and Vitest, exercise both entry points with success, missing identifiers, pagination, and Graph and REST failure fixtures, and inspect the final panel states in the browser. Obtain fresh adversarial QA and fix critical findings before closing the slice.
