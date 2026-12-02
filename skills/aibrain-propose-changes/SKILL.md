---
name: aibrain-propose-changes
description: "Propose tasks, calendar events, wiki patches and CRM changes in AI Brain with idempotency keys and approval handling (exit 5 pending approval). Use after reading the relevant records with the aibrain skill."
compatibility: Requires the aibrain CLI (Node.js 22+) and network access to an AI Brain API.
metadata:
  generator: aibrain-cli
  generator-version: "0.1.0"
  grants: none (workflow guidance only; server policy always wins)
---

# Proposing changes with `aibrain`

Every write goes through the same audited Actions path as the app, with an idempotency key and, for edits, the version you read. Depending on workspace policy the server applies it or parks it for a human.

## Workflow

1. **Search/read first** (`aibrain search`, `aibrain get`) to find the record and its current `version`.
2. **Propose** with the matching command (below). Each prints an `operationId`.
3. **Handle the result**:
   - exit 0: applied; `data` has the receipt.
   - exit 5: **pending approval**. The change is NOT applied. Tell the user and share `approval.reviewUrl` (or `approvalId`). Check later with `aibrain approvals status <approvalId> --json` (0 approved, 5 pending, 1 rejected/expired).
   - exit 4: policy denies it (for example read-only mode). Report it; never retry or reroute.
4. **Retry safely**: if a call timed out or the connection dropped, repeat the SAME command with the SAME `--operation-id <uuid>`. A fresh id could create a duplicate. Do not reuse an id for a different change.
5. **Conflicts** (exit 1, code `conflict`): someone changed it. Re-read, reconcile, and propose again with the new version. There is no last-write-wins.

## Commands

```bash
aibrain task create "Send Acme the revised quote" --json
aibrain task update <taskObjectId> --expected-version 3 --title "Renew Acme contract" --json
aibrain calendar propose --title "Acme kickoff" --starts-at 2026-12-03T14:00:00Z --ends-at 2026-12-03T15:00:00Z --json
aibrain calendar propose --event <eventId> --expected-version 2 --starts-at <iso> --ends-at <iso> --json
aibrain wiki propose-patch <pageObjectId> --patches @patch.json --summary "Update pricing" --expected-base-revision 4 --json
aibrain crm propose contact create --name "Ada Lovelace" --json
aibrain crm propose deal update --object <id> --expected-version 2 --input '{"closeDate":"2026-12-31"}' --json
aibrain gap flag "Checked wiki for Q4 SLA tiers; page missing" --gap-kind missing --json
```

Wiki patches always use proposal mode: read the page first for its base revision and block ids; a stale base is rejected. Calendar is native only (no external invitations are sent). Keep summaries factual and cite the source records you used.

## Never

- Never claim a change is done when the result is exit 5.
- Never try to approve, reject, or edit an approval yourself.
- Never put secrets, vault values or tokens in task titles, wiki text or CRM fields.
