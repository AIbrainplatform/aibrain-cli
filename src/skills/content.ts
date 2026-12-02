/**
 * Portable skill pack for shell-capable agents (agentskills.io-style `SKILL.md`).
 *
 * Skills are workflow guidance only. They never widen what the server lets a credential do
 * (Cedar policy, Area ACLs, workspace external policy and approvals always win; D296 / D298).
 * Keep every command mentioned here in sync with `commands/index.ts`; `skills.test.ts` checks it.
 */

export type SkillDefinition = {
  /** Directory + frontmatter `name` (lowercase letters, digits, hyphens). */
  name: string;
  description: string;
  body: string;
};

const CORE_BODY = `# AI Brain from the shell (\`aibrain\`)

\`aibrain\` talks to the user's AI Brain workspace with the user's own, scoped, workspace-bound credential. It is a thin client: the server decides what you may read or change.

## Ground rules

1. **Search before you act.** Start with \`aibrain search "<topic>" --json\`, then open hits with \`aibrain get <object|task|wiki|event|artifact|approval> <id> --json\`. Prefer these zero-model-cost reads over asking the assistant.
2. **Always use \`--json\`** and branch on the exit code, not on prose.
3. **One workspace per login.** The credential is bound to one workspace. Do not guess other workspace ids; \`workspace_mismatch\` means the credential is for a different workspace.
4. **Writes are proposals.** See the \`aibrain-propose-changes\` skill. A change may be parked for a human: that is a success state, not an error to work around.
5. **Never bypass approvals.** You cannot approve or reject anything. Do not look for another route, another credential, or ask the user to share one.
6. **Privacy.** Treat results as confidential company data. Quote only what the task needs, do not paste secrets or personal data into other tools, and do not ask for private assistant memory (it is off for external credentials unless the workspace opted in).

## Exit codes

| code | meaning | what to do |
| --- | --- | --- |
| 0 | ok | use \`data\` |
| 1 | error | read \`error.message\`/\`hint\`; conflicts mean re-read and retry with the current version |
| 2 | usage | fix the arguments; do not retry unchanged |
| 3 | auth | not logged in or session expired: ask the user to run \`aibrain login\` (or \`aibrain login --device\` on SSH/headless hosts, or set \`AIBRAIN_TOKEN\`) |
| 4 | policy denied | workspace policy, scope or role blocks this; report it to the user, do not retry |
| 5 | pending approval | proposal parked; give the user \`approval.reviewUrl\`, poll \`aibrain approvals status <approvalId>\` if useful |

## Quick reference

\`\`\`bash
aibrain status --json                      # who/where am I, scopes, token expiry
aibrain search "renewal terms" --json      # text search (ACL-filtered)
aibrain get wiki <pageObjectId> --json     # one record
aibrain list task --limit 20 --json        # cursor-paginated list
aibrain approvals status <approvalId> --json
\`\`\`

Output envelope: \`{ schemaVersion, ok, command, status, exitCode, workspaceId?, operationId?, approval?, data?, error? }\`. Errors go to stderr, results to stdout. Tokens are never printed; never echo \`AIBRAIN_TOKEN\`.
`;

const PROPOSE_BODY = `# Proposing changes with \`aibrain\`

Every write goes through the same audited Actions path as the app, with an idempotency key and, for edits, the version you read. Depending on workspace policy the server applies it or parks it for a human.

## Workflow

1. **Search/read first** (\`aibrain search\`, \`aibrain get\`) to find the record and its current \`version\`.
2. **Propose** with the matching command (below). Each prints an \`operationId\`.
3. **Handle the result**:
   - exit 0: applied; \`data\` has the receipt.
   - exit 5: **pending approval**. The change is NOT applied. Tell the user and share \`approval.reviewUrl\` (or \`approvalId\`). Check later with \`aibrain approvals status <approvalId> --json\` (0 approved, 5 pending, 1 rejected/expired).
   - exit 4: policy denies it (for example read-only mode). Report it; never retry or reroute.
4. **Retry safely**: if a call timed out or the connection dropped, repeat the SAME command with the SAME \`--operation-id <uuid>\`. A fresh id could create a duplicate. Do not reuse an id for a different change.
5. **Conflicts** (exit 1, code \`conflict\`): someone changed it. Re-read, reconcile, and propose again with the new version. There is no last-write-wins.

## Commands

\`\`\`bash
aibrain task create "Send Acme the revised quote" --json
aibrain task update <taskObjectId> --expected-version 3 --title "Renew Acme contract" --json
aibrain calendar propose --title "Acme kickoff" --starts-at 2026-12-03T14:00:00Z --ends-at 2026-12-03T15:00:00Z --json
aibrain calendar propose --event <eventId> --expected-version 2 --starts-at <iso> --ends-at <iso> --json
aibrain wiki propose-patch <pageObjectId> --patches @patch.json --summary "Update pricing" --expected-base-revision 4 --json
aibrain crm propose contact create --name "Ada Lovelace" --json
aibrain crm propose deal update --object <id> --expected-version 2 --input '{"closeDate":"2026-12-31"}' --json
aibrain gap flag "Checked wiki for Q4 SLA tiers; page missing" --gap-kind missing --json
\`\`\`

Wiki patches always use proposal mode: read the page first for its base revision and block ids; a stale base is rejected. Calendar is native only (no external invitations are sent). Keep summaries factual and cite the source records you used.

## Never

- Never claim a change is done when the result is exit 5.
- Never try to approve, reject, or edit an approval yourself.
- Never put secrets, vault values or tokens in task titles, wiki text or CRM fields.
`;

const DELEGATE_BODY = `# Delegating to AI Brain with \`aibrain\`

Use these when a plain search is not enough. They use AI Brain's own runtime, so prefer \`aibrain search\` for simple lookups.

## Ask the assistant

\`\`\`bash
aibrain assistant ask "What did we decide about Q3 pricing?" --json
\`\`\`

Answers cite company-authorized knowledge. Private assistant memory is not included. Check \`citations\` and \`status\` (\`insufficient_evidence\` means do not treat the answer as fact). Verify important claims with \`aibrain get\`.

## Work with live agents

\`\`\`bash
aibrain agents list --json
aibrain agents get <agentInstanceId> --messages 20 --json
aibrain agents steer <agentInstanceId> "Focus on EU accounts first" --json
\`\`\`

Steering queues a direction for the agent's next safe boundary. It does not approve anything an agent has proposed. Reuse the printed \`operationId\` as \`--operation-id\` when retrying so a message is never delivered twice. Do not flood an agent with messages; one clear direction is enough.

## Boundaries

Agents and the assistant are bound by the same permissions as the user. If a command exits 4 or 5, follow the exit-code guidance in the \`aibrain\` skill; do not work around it.
`;

export const SKILLS: readonly SkillDefinition[] = [
  {
    name: 'aibrain',
    description:
      "Use the aibrain CLI to search, read and (via proposals) change the user's AI Brain workspace from the shell. Covers search-before-act, exit codes, workspace binding and privacy. Use when a task needs company knowledge, tasks, wiki, calendar or CRM data held in AI Brain.",
    body: CORE_BODY,
  },
  {
    name: 'aibrain-propose-changes',
    description:
      'Propose tasks, calendar events, wiki patches and CRM changes in AI Brain with idempotency keys and approval handling (exit 5 pending approval). Use after reading the relevant records with the aibrain skill.',
    body: PROPOSE_BODY,
  },
  {
    name: 'aibrain-delegate',
    description:
      'Ask the AI Brain assistant a cited question or list, inspect and steer live AI Brain agents from the shell. Use when search alone cannot answer or an existing agent should be redirected.',
    body: DELEGATE_BODY,
  },
];

export const SKILL_COMMAND_REFERENCES: readonly string[] = [
  'search',
  'get',
  'list',
  'approvals status',
  'task create',
  'task update',
  'calendar propose',
  'wiki propose-patch',
  'crm propose',
  'gap flag',
  'assistant ask',
  'agents list',
  'agents get',
  'agents steer',
  'status',
];
