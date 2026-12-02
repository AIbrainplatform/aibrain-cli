---
name: aibrain-delegate
description: "Ask the AI Brain assistant a cited question or list, inspect and steer live AI Brain agents from the shell. Use when search alone cannot answer or an existing agent should be redirected."
compatibility: Requires the aibrain CLI (Node.js 22+) and network access to an AI Brain API.
metadata:
  generator: aibrain-cli
  generator-version: "0.1.0"
  grants: none (workflow guidance only; server policy always wins)
---

# Delegating to AI Brain with `aibrain`

Use these when a plain search is not enough. They use AI Brain's own runtime, so prefer `aibrain search` for simple lookups.

## Ask the assistant

```bash
aibrain assistant ask "What did we decide about Q3 pricing?" --json
```

Answers cite company-authorized knowledge. Private assistant memory is not included. Check `citations` and `status` (`insufficient_evidence` means do not treat the answer as fact). Verify important claims with `aibrain get`.

## Work with live agents

```bash
aibrain agents list --json
aibrain agents get <agentInstanceId> --messages 20 --json
aibrain agents steer <agentInstanceId> "Focus on EU accounts first" --json
```

Steering queues a direction for the agent's next safe boundary. It does not approve anything an agent has proposed. Reuse the printed `operationId` as `--operation-id` when retrying so a message is never delivered twice. Do not flood an agent with messages; one clear direction is enough.

## Boundaries

Agents and the assistant are bound by the same permissions as the user. If a command exits 4 or 5, follow the exit-code guidance in the `aibrain` skill; do not work around it.
