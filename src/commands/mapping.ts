/**
 * Command -> mesh procedure mapping for the curated D296 external surface.
 *
 * This table is the CLI's own contract with the public HTTP API: every command is a thin adapter
 * over an existing `/v1` mesh route (the OpenAPI snapshot in `@brain/contracts`). The CLI never
 * calls a procedure that is not listed here, and every write goes through `action.propose` or a
 * dedicated proposal route (no second write path).
 *
 * Tool names match D296 (`brain_search` => `aibrain search`). The Remote MCP surface lives in
 * `packages/brain/src/external-surface.ts`; `packages/cli/test/mapping.test.ts` checks that
 * both surfaces stay aligned.
 */

export type ProcedureRef = {
  /** Mesh procedure name from the `@brain/brain` catalogue. */
  procedure: string;
  /** Path under `/v1` (OpenAPI operation). */
  path: string;
};

export type CommandMapping = {
  /** `aibrain` command (space separated). */
  command: string;
  /** D296 curated tool name this command mirrors. */
  tool: string;
  layer: 1 | 2;
  kind: 'read' | 'propose' | 'delegate';
  /** Mesh procedures the command may invoke. */
  procedures: readonly ProcedureRef[];
  /** Action names sent through `action.propose` (writes). */
  actions?: readonly string[];
  /** Notes for maintainers (interim mappings, known server gaps). */
  note?: string;
};

export const P = {
  searchQuery: { procedure: 'search.query', path: '/search/query' },
  assistantAsk: { procedure: 'assistant.ask', path: '/assistant/ask' },
  objectGet: { procedure: 'object.get', path: '/objects/get' },
  objectList: { procedure: 'object.list', path: '/objects/list' },
  taskGet: { procedure: 'task.get', path: '/tasks/get' },
  taskList: { procedure: 'task.list', path: '/tasks/list' },
  wikiGet: { procedure: 'wiki.get', path: '/wiki/get' },
  wikiList: { procedure: 'wiki.list', path: '/wiki/list' },
  wikiProposePatch: { procedure: 'wiki.propose_patch', path: '/wiki/propose-patch' },
  calendarEventGet: { procedure: 'calendar.event.get', path: '/calendar/events/get' },
  calendarEventList: { procedure: 'calendar.event.list', path: '/calendar/events/list' },
  crmPipelineList: { procedure: 'crm.pipeline.list', path: '/crm/pipeline/list' },
  crmPipelineBoard: { procedure: 'crm.pipeline.board', path: '/crm/pipeline/board' },
  artifactGet: { procedure: 'artifact.get', path: '/artifacts/get' },
  artifactList: { procedure: 'artifact.list', path: '/artifacts/list' },
  approvalsGet: { procedure: 'approvals.get', path: '/approvals/get' },
  approvalsList: { procedure: 'approvals.list', path: '/approvals/list' },
  actionPropose: { procedure: 'action.propose', path: '/actions/propose' },
  agentSessionList: { procedure: 'agent.session.list', path: '/agent/sessions/list' },
  agentSessionGet: { procedure: 'agent.session.get', path: '/agent/sessions/get' },
  agentSessionMessage: { procedure: 'agent.session.message', path: '/agent/sessions/message' },
  meWorkspaces: { procedure: 'me.workspaces', path: '/me/workspaces' },
} as const satisfies Record<string, ProcedureRef>;

export const COMMAND_MAPPINGS: readonly CommandMapping[] = [
  {
    command: 'search',
    tool: 'brain_search',
    layer: 1,
    kind: 'read',
    procedures: [P.searchQuery],
  },
  {
    command: 'get',
    tool: 'brain_get',
    layer: 1,
    kind: 'read',
    procedures: [
      P.objectGet,
      P.taskGet,
      P.wikiGet,
      P.calendarEventGet,
      P.artifactGet,
      P.approvalsGet,
    ],
  },
  {
    command: 'list',
    tool: 'brain_list',
    layer: 1,
    kind: 'read',
    procedures: [
      P.objectList,
      P.taskList,
      P.wikiList,
      P.calendarEventList,
      P.artifactList,
      P.approvalsList,
      P.crmPipelineList,
    ],
  },
  {
    command: 'approvals status',
    tool: 'brain_approval_status',
    layer: 1,
    kind: 'read',
    procedures: [P.approvalsGet, P.approvalsList],
    note: 'Read only. External credentials can never decide approvals (D298 denylist).',
  },
  {
    command: 'task create',
    tool: 'brain_task_create_or_update',
    layer: 1,
    kind: 'propose',
    procedures: [P.actionPropose],
    actions: ['task.create'],
  },
  {
    command: 'task update',
    tool: 'brain_task_create_or_update',
    layer: 1,
    kind: 'propose',
    procedures: [P.actionPropose],
    actions: ['task.update', 'task.transition'],
  },
  {
    command: 'calendar propose',
    tool: 'brain_calendar_propose',
    layer: 1,
    kind: 'propose',
    procedures: [P.actionPropose],
    actions: [
      'calendar.event.create',
      'calendar.event.update',
      'calendar.event.move',
      'calendar.event.resize',
    ],
  },
  {
    command: 'wiki propose-patch',
    tool: 'brain_wiki_propose_patch',
    layer: 1,
    kind: 'propose',
    procedures: [P.wikiProposePatch],
    note: 'Always sends applyMode "propose".',
  },
  {
    command: 'crm propose',
    tool: 'brain_crm_propose',
    layer: 1,
    kind: 'propose',
    procedures: [P.actionPropose],
    actions: [
      'crm.contact.create',
      'crm.contact.update',
      'crm.account.create',
      'crm.account.update',
      'crm.deal.create',
      'crm.deal.update',
    ],
  },
  {
    command: 'gap flag',
    tool: 'brain_knowledge_gap_flag',
    layer: 1,
    kind: 'propose',
    procedures: [P.actionPropose],
    actions: ['knowledge.gap_flag'],
  },
  {
    command: 'assistant ask',
    tool: 'brain_assistant_ask',
    layer: 2,
    kind: 'delegate',
    procedures: [P.assistantAsk],
    note: 'Company-only synthesis endpoint sharing E1 brain_assistant_ask sensitivity-ceiling logic.',
  },
  {
    command: 'agents list',
    tool: 'brain_agents_list',
    layer: 2,
    kind: 'read',
    procedures: [P.agentSessionList],
  },
  {
    command: 'agents get',
    tool: 'brain_agent_session_get',
    layer: 2,
    kind: 'read',
    procedures: [P.agentSessionGet],
  },
  {
    command: 'agents steer',
    tool: 'brain_agent_steer',
    layer: 2,
    kind: 'delegate',
    procedures: [P.agentSessionMessage],
  },
];

export function mappingFor(command: string): CommandMapping {
  const found = COMMAND_MAPPINGS.find((entry) => entry.command === command);
  if (!found) {
    throw new Error(`No procedure mapping for command: ${command}`);
  }
  return found;
}
