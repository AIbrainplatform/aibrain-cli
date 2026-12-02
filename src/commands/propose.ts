import { createHash } from 'node:crypto';
import { usageError } from '../errors.ts';
import { P } from './mapping.ts';
import {
  compact,
  EXPECTED_VERSION_OPTION,
  executeAction,
  INPUT_OPTION,
  OPERATION_ID_OPTION,
  parseIntOpt,
  readJsonObject,
  readJsonValue,
  requireText,
  requireUuid,
  resolveOperationId,
  withApproval,
} from './shared.ts';
import { boolOpt, type CommandSpec, type RunEnv, stringOpt } from './types.ts';

const PROPOSE_NOTE =
  'Writes go through the Actions write path with an idempotency key. Depending on workspace policy the server either applies the change or parks it for human approval; a parked change prints `pending_approval` (approvalId, reviewUrl) and exits 5. You can never approve your own proposal from the CLI.';

function expectedVersion(env: RunEnv, required: boolean): number | undefined {
  const parsed = parseIntOpt(stringOpt(env.args, 'expected-version'), '--expected-version', {
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
  });
  if (required && parsed === undefined) {
    throw usageError(
      '--expected-version is required for updates.',
      'Read the object first and pass its current version.',
    );
  }
  return parsed;
}

async function extraInput(env: RunEnv): Promise<Record<string, unknown>> {
  return readJsonObject(env, stringOpt(env.args, 'input'), '--input');
}

export const taskCreateCommand: CommandSpec = {
  path: ['task', 'create'],
  summary: 'Create a task (proposal under workspace policy).',
  usage: 'task create <title> [--project id] [--operation-id uuid]',
  tool: 'brain_task_create_or_update',
  layer: 1,
  auth: 'required',
  mutates: true,
  positionals: [{ name: 'title', description: 'Task title.', required: true }],
  options: {
    project: {
      type: 'string',
      valueName: 'uuid',
      description: 'Project object id to link the task to.',
    },
    'operation-id': OPERATION_ID_OPTION,
    input: INPUT_OPTION,
  },
  examples: ['aibrain task create "Send Acme the revised quote" --json'],
  details: PROPOSE_NOTE,
  run: async (env) => {
    const title = requireText(env.args.positionals.join(' '), 'title');
    const project = stringOpt(env.args, 'project');
    return executeAction(env, 'task.create', {
      ...(await extraInput(env)),
      title,
      ...(project ? { projectId: requireUuid(project, '--project') } : {}),
    });
  },
};

const TASK_STATUSES = [
  'todo',
  'in_progress',
  'blocked',
  'in_review',
  'done',
  'failed',
  'cancelled',
] as const;

export const taskUpdateCommand: CommandSpec = {
  path: ['task', 'update'],
  summary: 'Update a task title, assignee, or status (proposal under workspace policy).',
  usage:
    'task update <taskObjectId> --expected-version n [--title t] [--assignee uuid|none] [--to-status status [--blocked-reason text]]',
  tool: 'brain_task_create_or_update',
  layer: 1,
  auth: 'required',
  mutates: true,
  positionals: [{ name: 'taskObjectId', description: 'Task object id.', required: true }],
  options: {
    'expected-version': EXPECTED_VERSION_OPTION,
    title: { type: 'string', valueName: 'text', description: 'New title.' },
    assignee: {
      type: 'string',
      valueName: 'uuid|none',
      description: 'Assignee principal id, or `none` to unassign.',
    },
    'to-status': {
      type: 'string',
      valueName: 'status',
      description:
        'Move task to status (todo, in_progress, blocked, in_review, done, failed, cancelled); send separately from --title/--assignee.',
    },
    'blocked-reason': {
      type: 'string',
      valueName: 'text',
      description: 'Required when --to-status is blocked.',
    },
    'operation-id': OPERATION_ID_OPTION,
    input: INPUT_OPTION,
  },
  examples: [
    'aibrain task update <id> --expected-version 3 --title "Renew Acme contract"',
    'aibrain task update <id> --expected-version 3 --to-status done',
  ],
  details: PROPOSE_NOTE,
  run: async (env) => {
    const objectId = requireUuid(env.args.positionals[0], 'taskObjectId');
    const assignee = stringOpt(env.args, 'assignee');
    const title = stringOpt(env.args, 'title');
    const toStatus = stringOpt(env.args, 'to-status');
    const blockedReason = stringOpt(env.args, 'blocked-reason');
    if (toStatus !== undefined && (title !== undefined || assignee !== undefined)) {
      throw usageError('Pass either --to-status or --title/--assignee in one command, not both.');
    }
    if (toStatus !== undefined) {
      if (!(TASK_STATUSES as readonly string[]).includes(toStatus)) {
        throw usageError(`--to-status must be one of: ${TASK_STATUSES.join(', ')}.`);
      }
      if (toStatus === 'blocked' && !blockedReason?.trim()) {
        throw usageError('--blocked-reason is required when --to-status is blocked.');
      }
      return executeAction(env, 'task.transition', {
        ...(await extraInput(env)),
        objectId,
        expectedVersion: expectedVersion(env, true),
        toStatus,
        ...compact({ blockedReason: blockedReason?.trim() }),
      });
    }
    if (blockedReason !== undefined) {
      throw usageError('--blocked-reason requires --to-status.');
    }
    if (title === undefined && assignee === undefined) {
      throw usageError('Pass --title/--assignee or --to-status.');
    }
    return executeAction(env, 'task.update', {
      ...(await extraInput(env)),
      objectId,
      expectedVersion: expectedVersion(env, true),
      ...compact({
        title: title?.trim(),
        assigneeId:
          assignee === undefined
            ? undefined
            : assignee === 'none'
              ? null
              : requireUuid(assignee, '--assignee'),
      }),
    });
  },
};

export const calendarProposeCommand: CommandSpec = {
  path: ['calendar', 'propose'],
  summary: 'Propose a calendar event: create, update, move, or resize.',
  usage:
    'calendar propose --title t --starts-at iso --ends-at iso [--timezone tz] [--all-day] [--start-date YYYY-MM-DD --end-date YYYY-MM-DD]\n  calendar propose --event id --expected-version n (--starts-at iso --ends-at iso | --resize --ends-at iso | --title t | --timezone tz | --all-day)',
  tool: 'brain_calendar_propose',
  layer: 1,
  auth: 'required',
  mutates: true,
  options: {
    title: { type: 'string', valueName: 'text', description: 'Event title.' },
    'starts-at': {
      type: 'string',
      valueName: 'iso',
      description: 'ISO 8601 instant in UTC (ends with Z).',
    },
    'ends-at': {
      type: 'string',
      valueName: 'iso',
      description: 'ISO 8601 instant in UTC (ends with Z).',
    },
    timezone: {
      type: 'string',
      valueName: 'tz',
      description: 'IANA timezone, e.g. Europe/Berlin (default UTC).',
    },
    'all-day': { type: 'boolean', description: 'All-day event.' },
    'start-date': {
      type: 'string',
      valueName: 'YYYY-MM-DD',
      description: 'All-day start date (YYYY-MM-DD).',
    },
    'end-date': {
      type: 'string',
      valueName: 'YYYY-MM-DD',
      description: 'All-day end date, exclusive (YYYY-MM-DD).',
    },
    resize: {
      type: 'boolean',
      description: 'Resize an existing event (requires --event, --expected-version, --ends-at).',
    },
    event: {
      type: 'string',
      valueName: 'uuid',
      description: 'Existing event object id (update/move/resize instead of create).',
    },
    'expected-version': EXPECTED_VERSION_OPTION,
    'operation-id': OPERATION_ID_OPTION,
    input: INPUT_OPTION,
  },
  examples: [
    'aibrain calendar propose --title "Acme kickoff" --starts-at 2026-12-03T14:00:00Z --ends-at 2026-12-03T15:00:00Z',
    'aibrain calendar propose --event <id> --expected-version 2 --starts-at 2026-12-04T14:00:00Z --ends-at 2026-12-04T15:00:00Z',
    'aibrain calendar propose --event <id> --expected-version 2 --resize --ends-at 2026-12-04T16:00:00Z',
  ],
  details: `${PROPOSE_NOTE} Native calendar only: no external invites are sent.`,
  run: async (env) => {
    const eventId = stringOpt(env.args, 'event');
    const title = stringOpt(env.args, 'title');
    const startsAt = stringOpt(env.args, 'starts-at');
    const endsAt = stringOpt(env.args, 'ends-at');
    const timezone = stringOpt(env.args, 'timezone');
    const allDay = boolOpt(env.args, 'all-day') ? true : undefined;
    const startDate = stringOpt(env.args, 'start-date');
    const endDate = stringOpt(env.args, 'end-date');
    const resize = boolOpt(env.args, 'resize');
    const extra = await extraInput(env);
    if (!eventId) {
      if (resize) {
        throw usageError('--resize requires --event and --expected-version.');
      }
      if (!title || !startsAt || !endsAt) {
        throw usageError('Creating an event needs --title, --starts-at and --ends-at.');
      }
      return executeAction(env, 'calendar.event.create', {
        ...extra,
        ...compact({
          title: title.trim(),
          startsAt,
          endsAt,
          timezone,
          allDay,
          startDate,
          endDate,
        }),
      });
    }
    const objectId = requireUuid(eventId, '--event');
    const version = expectedVersion(env, true);
    const edits = title !== undefined || timezone !== undefined || allDay !== undefined;
    if (resize) {
      if (edits) {
        throw usageError(
          'Resize (--resize --ends-at) and edit (--title/--timezone/--all-day) are separate proposals.',
          'Run two commands; each gets its own operation id.',
        );
      }
      if (!endsAt) {
        throw usageError('--resize requires --ends-at.');
      }
      return executeAction(env, 'calendar.event.resize', {
        ...extra,
        objectId,
        expectedVersion: version,
        endsAt,
        ...compact({ startsAt, startDate, endDate }),
      });
    }
    const moves = startsAt !== undefined || endsAt !== undefined;
    if (moves && edits) {
      throw usageError(
        'Move (--starts-at/--ends-at) and edit (--title/--timezone/--all-day) are separate proposals.',
        'Run two commands; each gets its own operation id.',
      );
    }
    if (moves) {
      if (!startsAt || !endsAt) {
        throw usageError('Moving an event needs both --starts-at and --ends-at.');
      }
      return executeAction(env, 'calendar.event.move', {
        ...extra,
        objectId,
        expectedVersion: version,
        startsAt,
        endsAt,
        ...compact({ startDate, endDate }),
      });
    }
    if (!edits) {
      throw usageError(
        'Nothing to change: pass --starts-at/--ends-at, --resize --ends-at, or --title/--timezone/--all-day.',
      );
    }
    return executeAction(env, 'calendar.event.update', {
      ...extra,
      objectId,
      expectedVersion: version,
      ...compact({ title: title?.trim(), timezone, allDay }),
    });
  },
};

export const wikiProposePatchCommand: CommandSpec = {
  path: ['wiki', 'propose-patch'],
  summary: 'Propose a patch to a wiki page (always proposal mode).',
  usage:
    'wiki propose-patch <pageObjectId> --patches <json|@file|@-> --summary text --expected-base-revision n [--expected-page-version n] [--rationale text]',
  tool: 'brain_wiki_propose_patch',
  layer: 1,
  auth: 'required',
  mutates: true,
  positionals: [{ name: 'pageObjectId', description: 'Wiki page object id.', required: true }],
  options: {
    patches: {
      type: 'string',
      valueName: 'json|@file|@-',
      description: 'JSON array of patch ops (replace_block | insert_block | delete_block).',
    },
    summary: {
      type: 'string',
      valueName: 'text',
      description: 'One-line summary of the change (<= 400 chars).',
    },
    rationale: { type: 'string', valueName: 'text', description: 'Why (<= 1000 chars).' },
    'expected-base-revision': {
      type: 'string',
      valueName: 'n',
      description: 'Accepted revision number you read (0 if none).',
    },
    'expected-page-version': {
      type: 'string',
      valueName: 'n',
      description: 'Page version you read (optional).',
    },
    'operation-id': OPERATION_ID_OPTION,
  },
  examples: [
    'aibrain wiki propose-patch <pageId> --patches @patch.json --summary "Update pricing table" --expected-base-revision 4',
  ],
  details: `${PROPOSE_NOTE} Read the page first (\`aibrain get wiki <id>\`) to obtain the base revision and block ids; a stale base is rejected, never overwritten. Always sends applyMode "propose".`,
  run: async (env) => {
    const pageObjectId = requireUuid(env.args.positionals[0], 'pageObjectId');
    const rawPatches = stringOpt(env.args, 'patches');
    if (!rawPatches) {
      throw usageError('--patches is required.');
    }
    const patches = await readJsonValue(env, rawPatches, '--patches');
    if (!Array.isArray(patches) || patches.length === 0) {
      throw usageError('--patches must be a non-empty JSON array.');
    }
    const summary = requireText(stringOpt(env.args, 'summary'), '--summary');
    const baseRaw = stringOpt(env.args, 'expected-base-revision');
    if (baseRaw === undefined) {
      throw usageError(
        '--expected-base-revision is required.',
        'Use the revision number from `aibrain get wiki <id>` (0 for a page with no accepted revision).',
      );
    }
    const workspaceId = await env.resolveWorkspace();
    const operationId = resolveOperationId(env);
    const data = await env.client?.call(
      P.wikiProposePatch.path,
      compact({
        workspaceId,
        pageObjectId,
        expectedBaseRevision: parseIntOpt(baseRaw, '--expected-base-revision', {
          min: 0,
          max: Number.MAX_SAFE_INTEGER,
        }),
        expectedPageVersion: parseIntOpt(
          stringOpt(env.args, 'expected-page-version'),
          '--expected-page-version',
          {
            min: 1,
            max: Number.MAX_SAFE_INTEGER,
          },
        ),
        patches,
        summary,
        rationale: stringOpt(env.args, 'rationale'),
        applyMode: 'propose',
        operationId,
      }),
      { idempotencyKey: operationId },
    );
    return withApproval({ data, workspaceId, operationId });
  },
};

const CRM_KINDS = ['contact', 'account', 'deal'] as const;
type CrmKind = (typeof CRM_KINDS)[number];

export const crmProposeCommand: CommandSpec = {
  path: ['crm', 'propose'],
  summary: 'Propose a CRM contact, account or deal (create or update).',
  usage:
    'crm propose <contact|account|deal> <create|update> [--name n] [--object id --expected-version n] [--account id]',
  tool: 'brain_crm_propose',
  layer: 1,
  auth: 'required',
  mutates: true,
  positionals: [
    { name: 'kind', description: 'contact, account or deal.', required: true },
    { name: 'verb', description: 'create or update.', required: true },
  ],
  options: {
    name: {
      type: 'string',
      valueName: 'text',
      description: 'Contact display name, account name or deal name.',
    },
    object: { type: 'string', valueName: 'uuid', description: '(update) record object id.' },
    'expected-version': EXPECTED_VERSION_OPTION,
    account: {
      type: 'string',
      valueName: 'uuid|none',
      description: '(contact/deal) linked account id.',
    },
    'lifecycle-status': {
      type: 'string',
      valueName: 'status',
      description: '(contact) lifecycle status.',
    },
    amount: {
      type: 'string',
      valueName: 'decimal|none',
      description: '(deal update) deal amount as a decimal string, or `none` to clear.',
    },
    currency: {
      type: 'string',
      valueName: 'code|none',
      description: '(deal update) ISO currency code, or `none` to clear.',
    },
    'close-date': {
      type: 'string',
      valueName: 'YYYY-MM-DD|none',
      description: '(deal update) close date (YYYY-MM-DD), or `none` to clear.',
    },
    outcome: {
      type: 'string',
      valueName: 'won|lost|none',
      description: '(deal update) terminal outcome (`won`, `lost`, or `none` to clear).',
    },
    'operation-id': OPERATION_ID_OPTION,
    input: INPUT_OPTION,
  },
  examples: [
    'aibrain crm propose contact create --name "Ada Lovelace" --account <accountId>',
    'aibrain crm propose deal update --object <id> --expected-version 2 --close-date 2026-12-31',
  ],
  details: `${PROPOSE_NOTE} Pipeline stage moves and admin changes are not part of this surface.`,
  run: async (env) => {
    const kindRaw = env.args.positionals[0];
    if (!kindRaw || !(CRM_KINDS as readonly string[]).includes(kindRaw)) {
      throw usageError(`kind must be one of: ${CRM_KINDS.join(', ')}.`);
    }
    const kind = kindRaw as CrmKind;
    const verb = env.args.positionals[1];
    if (verb !== 'create' && verb !== 'update') {
      throw usageError('verb must be create or update.');
    }
    const name = stringOpt(env.args, 'name')?.trim();
    const account = stringOpt(env.args, 'account');
    const lifecycle = stringOpt(env.args, 'lifecycle-status');
    const nullableOpt = (flag: string): string | null | undefined => {
      const raw = stringOpt(env.args, flag);
      if (raw === undefined) {
        return undefined;
      }
      const trimmed = raw.trim();
      return trimmed === 'none' ? null : trimmed;
    };
    const amountOriginal = nullableOpt('amount');
    const currencyOriginal = nullableOpt('currency');
    const closeDate = nullableOpt('close-date');
    const outcomeRaw = nullableOpt('outcome');
    if (
      outcomeRaw !== undefined &&
      outcomeRaw !== null &&
      outcomeRaw !== 'won' &&
      outcomeRaw !== 'lost'
    ) {
      throw usageError('--outcome must be won, lost, or none.');
    }
    const terminalOutcome = outcomeRaw as 'won' | 'lost' | null | undefined;
    const hasDealFields =
      amountOriginal !== undefined ||
      currencyOriginal !== undefined ||
      closeDate !== undefined ||
      terminalOutcome !== undefined;
    if (hasDealFields && (kind !== 'deal' || verb !== 'update')) {
      throw usageError(
        '--amount, --currency, --close-date and --outcome only apply to `crm propose deal update`.',
      );
    }
    const extra = await extraInput(env);
    const nameField = kind === 'contact' ? 'displayName' : 'name';
    const accountId =
      account === undefined
        ? undefined
        : account === 'none'
          ? null
          : requireUuid(account, '--account');
    if (verb === 'create') {
      if (!name) {
        throw usageError('--name is required for create.');
      }
      return executeAction(env, `crm.${kind}.create`, {
        ...extra,
        [nameField]: name,
        ...(kind !== 'account' && accountId ? { accountId } : {}),
        ...(kind === 'contact' && lifecycle ? { lifecycleStatus: lifecycle } : {}),
      });
    }
    const objectId = requireUuid(stringOpt(env.args, 'object'), '--object');
    return executeAction(env, `crm.${kind}.update`, {
      ...extra,
      objectId,
      expectedVersion: expectedVersion(env, true),
      ...compact({ [nameField]: name }),
      ...(kind === 'contact' && accountId !== undefined ? { accountId } : {}),
      ...(kind === 'contact' && lifecycle ? { lifecycleStatus: lifecycle } : {}),
      ...(kind === 'deal'
        ? compact({ amountOriginal, currencyOriginal, closeDate, terminalOutcome })
        : {}),
    });
  },
};

const GAP_KINDS = ['missing', 'wrong', 'stale'] as const;
const GAP_TARGET_KINDS = [
  'wiki_page',
  'object',
  'source_item',
  'blueprint',
  'ontology',
  'metric',
  'other',
] as const;

export const gapFlagCommand: CommandSpec = {
  path: ['gap', 'flag'],
  summary: 'Flag missing, wrong, or stale workspace knowledge for its owner.',
  usage:
    'gap flag <whatTried> [--gap-kind missing|wrong|stale] [--target-kind k] [--target-object-id uuid | --target-ref ref] [--target-title t] [--suggested-fix text]',
  tool: 'brain_knowledge_gap_flag',
  layer: 1,
  auth: 'required',
  mutates: true,
  positionals: [
    {
      name: 'whatTried',
      description: 'What knowledge is missing, wrong, or stale and what you checked.',
      required: true,
    },
  ],
  options: {
    'gap-kind': {
      type: 'string',
      valueName: 'missing|wrong|stale',
      description: 'Kind of knowledge gap (`missing`, `wrong`, or `stale`). Default: `missing`.',
    },
    'target-kind': {
      type: 'string',
      valueName: 'kind',
      description:
        'Related target kind (`wiki_page`, `object`, `source_item`, `blueprint`, `ontology`, `metric`, `other`).',
    },
    'target-object-id': {
      type: 'string',
      valueName: 'uuid',
      description: 'Optional related workspace object id.',
    },
    'target-ref': {
      type: 'string',
      valueName: 'ref',
      description: 'Optional related ref or slug (for example `wiki:pricing`).',
    },
    'target-title': {
      type: 'string',
      valueName: 'title',
      description: 'Optional human-readable title of the related target.',
    },
    'suggested-fix': {
      type: 'string',
      valueName: 'text',
      description: 'Optional suggested correction, source, or citation.',
    },
    'operation-id': OPERATION_ID_OPTION,
    input: INPUT_OPTION,
  },
  examples: [
    'aibrain gap flag "Checked wiki for Q4 SLA tiers; page missing"',
    'aibrain gap flag "Pricing page shows old 2025 rates" --gap-kind wrong --target-kind wiki_page --target-object-id <uuid> --suggested-fix "Use 2026 rate card"',
  ],
  details: `${PROPOSE_NOTE} Records a deduplicated gap flag without editing company truth directly.`,
  run: async (env) => {
    const extra = await extraInput(env);
    const whatTriedArg = env.args.positionals.join(' ').trim();
    const whatTried =
      whatTriedArg || (typeof extra.whatTried === 'string' ? extra.whatTried.trim() : '');
    if (!whatTried) {
      throw usageError('whatTried is required (pass an argument or --input).');
    }
    const gapKind = (stringOpt(env.args, 'gap-kind') ??
      (typeof extra.gapKind === 'string' ? extra.gapKind : undefined) ??
      'missing') as (typeof GAP_KINDS)[number];
    if (!(GAP_KINDS as readonly string[]).includes(gapKind)) {
      throw usageError(`--gap-kind must be one of: ${GAP_KINDS.join(', ')}.`);
    }
    const targetKind =
      stringOpt(env.args, 'target-kind') ??
      (typeof extra.targetKind === 'string' ? extra.targetKind : undefined);
    if (targetKind !== undefined && !(GAP_TARGET_KINDS as readonly string[]).includes(targetKind)) {
      throw usageError(`--target-kind must be one of: ${GAP_TARGET_KINDS.join(', ')}.`);
    }
    const rawTargetObjectId = stringOpt(env.args, 'target-object-id');
    const targetObjectId =
      rawTargetObjectId !== undefined
        ? requireUuid(rawTargetObjectId, '--target-object-id')
        : undefined;
    const rawTargetRef = stringOpt(env.args, 'target-ref')?.trim();
    const hasExtraRef =
      Boolean(extra.targetObjectId) ||
      (typeof extra.targetRef === 'string' && extra.targetRef.trim().length > 0);
    const fallbackRef =
      !targetObjectId && !rawTargetRef && !hasExtraRef
        ? `topic:${createHash('sha256').update(whatTried.toLowerCase()).digest('hex').slice(0, 16)}`
        : undefined;
    const targetRef = rawTargetRef || fallbackRef;
    const targetTitle = stringOpt(env.args, 'target-title')?.trim();
    const suggestedFix = stringOpt(env.args, 'suggested-fix')?.trim();

    return executeAction(env, 'knowledge.gap_flag', {
      ...extra,
      ...compact({
        gapKind,
        whatTried,
        targetKind,
        targetObjectId,
        targetRef,
        targetTitle,
        suggestedFix,
      }),
    });
  },
};
