import { CliError, ExitCode, usageError } from '../errors.ts';
import { P } from './mapping.ts';
import {
  compact,
  OPERATION_ID_OPTION,
  parseIntOpt,
  requireText,
  requireUuid,
  resolveOperationId,
} from './shared.ts';
import { boolOpt, type CommandSpec, stringOpt } from './types.ts';

export const approvalsStatusCommand: CommandSpec = {
  path: ['approvals', 'status'],
  summary: 'Check the state of a proposal awaiting human approval.',
  usage: 'approvals status [approvalId]',
  tool: 'brain_approval_status',
  layer: 1,
  auth: 'required',
  positionals: [
    {
      name: 'approvalId',
      description:
        'Approval request id (from a pending_approval result). Omit to list your pending approvals.',
    },
  ],
  options: {},
  examples: ['aibrain approvals status 8d1c0b0e-... --json', 'aibrain approvals status'],
  details:
    'Read only: external credentials can never approve or reject. Exit codes for a single id: pending => 5, approved => 0, rejected/expired/superseded => 1 (code approval_<state>). Humans decide in the AI Brain approvals inbox or via the signed email link.',
  run: async (env) => {
    const workspaceId = await env.resolveWorkspace();
    const id = env.args.positionals[0];
    if (!id) {
      const data = await env.client?.call(P.approvalsList.path, {
        workspaceId,
        states: ['pending'],
      });
      return { data, workspaceId };
    }
    const requestId = requireUuid(id, 'approvalId');
    const data = (await env.client?.call(P.approvalsGet.path, { workspaceId, requestId })) as
      | { state?: string; requestId?: string; approval?: { state?: string } }
      | undefined;
    const state = data?.state ?? data?.approval?.state;
    if (state === 'pending') {
      return {
        data,
        workspaceId,
        approval: { approvalId: requestId, reviewUrl: null },
        text: `Approval ${requestId}: pending`,
      };
    }
    if (state === 'rejected' || state === 'expired' || state === 'superseded') {
      throw new CliError(
        ExitCode.error,
        `approval_${state}`,
        `Approval ${requestId} was ${state}; the change was NOT applied.`,
        {
          details: { requestId, state },
        },
      );
    }
    return { data, workspaceId, text: `Approval ${requestId}: ${state ?? 'unknown'}` };
  },
};

export const assistantAskCommand: CommandSpec = {
  path: ['assistant', 'ask'],
  summary: 'Ask AI Brain a question; answers cite company-authorized knowledge.',
  usage: 'assistant ask <question> [--evidence-limit n]',
  tool: 'brain_assistant_ask',
  layer: 2,
  auth: 'required',
  positionals: [{ name: 'question', description: 'The question (<= 500 chars).', required: true }],
  options: {
    'evidence-limit': { type: 'string', valueName: 'n', description: 'Max cited sources (1-10).' },
    'include-private-memory': {
      type: 'boolean',
      description:
        'Not available yet: needs workspace opt-in AND the ext:assistant_private scope (D298).',
    },
  },
  examples: ['aibrain assistant ask "What did we decide about Q3 pricing?" --json'],
  details:
    'Uses AI Brain synthesis (Layer 2) over company-authorized knowledge only; private assistant memory is never included by default. Prefer `aibrain search` when you only need records.',
  run: async (env) => {
    if (boolOpt(env.args, 'include-private-memory')) {
      throw usageError(
        '--include-private-memory is not supported by this CLI build.',
        'Private memory needs workspace policy opt-in and the ext:assistant_private scope; the current server contract does not expose it to the CLI.',
      );
    }
    const question = requireText(env.args.positionals.join(' '), 'question');
    if (question.length > 500) {
      throw usageError('question must be at most 500 characters for company-scope answers.');
    }
    const workspaceId = await env.resolveWorkspace();
    const data = await env.client?.call(
      P.assistantAsk.path,
      compact({
        workspaceId,
        question,
        evidenceLimit: parseIntOpt(stringOpt(env.args, 'evidence-limit'), '--evidence-limit', {
          min: 1,
          max: 10,
        }),
      }),
    );
    const record = data as { answer?: string; answerText?: string } | undefined;
    const answer = record?.answer ?? record?.answerText;
    return { data, workspaceId, ...(answer ? { text: answer } : {}) };
  },
};

export const agentsListCommand: CommandSpec = {
  path: ['agents', 'list'],
  summary: 'List agent sessions you may see.',
  usage: 'agents list [--agent id] [--limit n] [--cursor c]',
  tool: 'brain_agents_list',
  layer: 2,
  auth: 'required',
  options: {
    agent: { type: 'string', valueName: 'uuid', description: 'Filter to one agent instance.' },
    limit: { type: 'string', valueName: 'n', description: 'Maximum rows (1-100).' },
    cursor: { type: 'string', valueName: 'cursor', description: 'Cursor from a previous result.' },
  },
  examples: ['aibrain agents list --json'],
  run: async (env) => {
    const workspaceId = await env.resolveWorkspace();
    const agent = stringOpt(env.args, 'agent');
    const data = await env.client?.call(
      P.agentSessionList.path,
      compact({
        workspaceId,
        agentInstanceId: agent ? requireUuid(agent, '--agent') : undefined,
        limit: parseIntOpt(stringOpt(env.args, 'limit'), '--limit', { min: 1, max: 100 }),
        cursor: stringOpt(env.args, 'cursor'),
      }),
    );
    return { data, workspaceId };
  },
};

export const agentsGetCommand: CommandSpec = {
  path: ['agents', 'get'],
  summary: 'Open one agent session (run summary and recent messages).',
  usage: 'agents get <agentInstanceId> [--messages n]',
  tool: 'brain_agent_session_get',
  layer: 2,
  auth: 'required',
  positionals: [{ name: 'agentInstanceId', description: 'Agent instance id.', required: true }],
  options: {
    messages: {
      type: 'string',
      valueName: 'n',
      description: 'Recent messages to include (1-100).',
    },
  },
  examples: ['aibrain agents get <agentInstanceId> --messages 20'],
  run: async (env) => {
    const workspaceId = await env.resolveWorkspace();
    const data = await env.client?.call(
      P.agentSessionGet.path,
      compact({
        workspaceId,
        agentInstanceId: requireUuid(env.args.positionals[0], 'agentInstanceId'),
        messageLimit: parseIntOpt(stringOpt(env.args, 'messages'), '--messages', {
          min: 1,
          max: 100,
        }),
      }),
    );
    return { data, workspaceId };
  },
};

export const agentsSteerCommand: CommandSpec = {
  path: ['agents', 'steer'],
  summary: 'Send a direction to a running agent (delivered at its next safe boundary).',
  usage: 'agents steer <agentInstanceId> <message> [--run id] [--operation-id uuid]',
  tool: 'brain_agent_steer',
  layer: 2,
  auth: 'required',
  positionals: [
    { name: 'agentInstanceId', description: 'Agent instance id.', required: true },
    { name: 'message', description: 'Direction text (<= 16000 chars).', required: true },
  ],
  options: {
    run: {
      type: 'string',
      valueName: 'uuid',
      description: 'Only deliver if this run is still the bound run.',
    },
    'operation-id': OPERATION_ID_OPTION,
  },
  examples: ['aibrain agents steer <agentInstanceId> "Focus on the EU accounts first"'],
  details:
    'The operation id is sent as the submission id, so retrying with the same --operation-id never double-delivers.',
  run: async (env) => {
    const agentInstanceId = requireUuid(env.args.positionals[0], 'agentInstanceId');
    const body = requireText(env.args.positionals.slice(1).join(' '), 'message');
    const run = stringOpt(env.args, 'run');
    const workspaceId = await env.resolveWorkspace();
    const operationId = resolveOperationId(env);
    const data = await env.client?.call(
      P.agentSessionMessage.path,
      compact({
        workspaceId,
        agentInstanceId,
        body,
        submissionId: operationId,
        runId: run ? requireUuid(run, '--run') : undefined,
      }),
      { idempotencyKey: operationId },
    );
    return { data, workspaceId, operationId };
  },
};
