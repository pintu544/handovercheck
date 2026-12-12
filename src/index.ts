import Resolver from "@forge/resolver";
import { checkHandover, issueId, nonEmptyString, record } from "./check";

const resolver = new Resolver();

resolver.define("getVerdict", ({ context }) => {
  const issue = record(record(context.extension)?.issue);
  return checkHandover({
    issueRef: nonEmptyString(issue?.key) ?? issueId(issue?.id),
    viewerAccountId: nonEmptyString(context.accountId),
    promptForConsent: true,
    cloudId: nonEmptyString((context as any).cloudId),
  });
});

export const handler = resolver.getDefinitions();

export function handoverCheckAction(payload: unknown, invocation?: unknown) {
  const input = record(payload);
  const jira = record(record(input?.context)?.jira);
  const principal = record(record(invocation)?.principal);
  // Rovo may supply a numeric issueKey in context. Its issueId is usable in Jira REST.
  return checkHandover({
    issueRef: nonEmptyString(input?.issueKey) ?? nonEmptyString(jira?.issueKey) ?? issueId(jira?.issueId),
    viewerAccountId: nonEmptyString(principal?.accountId),
  });
}
