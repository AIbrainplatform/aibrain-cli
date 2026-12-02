---
name: aibrain
description: "Use the aibrain CLI to search, read and (via proposals) change the user's AI Brain workspace from the shell. Covers search-before-act, exit codes, workspace binding and privacy. Use when a task needs company knowledge, tasks, wiki, calendar or CRM data held in AI Brain."
compatibility: Requires the aibrain CLI (Node.js 22+) and network access to an AI Brain API.
metadata:
  generator: aibrain-cli
  generator-version: "0.1.0"
  grants: none (workflow guidance only; server policy always wins)
---

# AI Brain from the shell (`aibrain`)

`aibrain` talks to the user's AI Brain workspace with the user's own, scoped, workspace-bound credential. It is a thin client: the server decides what you may read or change.

## Ground rules

1. **Search before you act.** Start with `aibrain search "<topic>" --json`, then open hits with `aibrain get <object|task|wiki|event|artifact|approval> <id> --json`. Prefer these zero-model-cost reads over asking the assistant.
2. **Always use `--json`** and branch on the exit code, not on prose.
3. **One workspace per login.** The credential is bound to one workspace. Do not guess other workspace ids; `workspace_mismatch` means the credential is for a different workspace.
4. **Writes are proposals.** See the `aibrain-propose-changes` skill. A change may be parked for a human: that is a success state, not an error to work around.
5. **Never bypass approvals.** You cannot approve or reject anything. Do not look for another route, another credential, or ask the user to share one.
6. **Privacy.** Treat results as confidential company data. Quote only what the task needs, do not paste secrets or personal data into other tools, and do not ask for private assistant memory (it is off for external credentials unless the workspace opted in).

## Exit codes

| code | meaning | what to do |
| --- | --- | --- |
| 0 | ok | use `data` |
| 1 | error | read `error.message`/`hint`; conflicts mean re-read and retry with the current version |
| 2 | usage | fix the arguments; do not retry unchanged |
| 3 | auth | not logged in or session expired: ask the user to run `aibrain login` (or `aibrain login --device` on SSH/headless hosts, or set `AIBRAIN_TOKEN`) |
| 4 | policy denied | workspace policy, scope or role blocks this; report it to the user, do not retry |
| 5 | pending approval | proposal parked; give the user `approval.reviewUrl`, poll `aibrain approvals status <approvalId>` if useful |

## Quick reference

```bash
aibrain status --json                      # who/where am I, scopes, token expiry
aibrain search "renewal terms" --json      # text search (ACL-filtered)
aibrain get wiki <pageObjectId> --json     # one record
aibrain list task --limit 20 --json        # cursor-paginated list
aibrain approvals status <approvalId> --json
```

Output envelope: `{ schemaVersion, ok, command, status, exitCode, workspaceId?, operationId?, approval?, data?, error? }`. Errors go to stderr, results to stdout. Tokens are never printed; never echo `AIBRAIN_TOKEN`.
