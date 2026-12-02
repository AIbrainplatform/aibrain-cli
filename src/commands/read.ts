import { usageError } from '../errors.ts';
import { P } from './mapping.ts';
import { compact, parseIntOpt, requireText, requireUuid } from './shared.ts';
import { boolOpt, type CommandSpec, listOpt, stringOpt } from './types.ts';

const LIMIT = {
  type: 'string',
  valueName: 'n',
  description: 'Maximum rows to return (server caps apply).',
} as const;
const CURSOR = {
  type: 'string',
  valueName: 'cursor',
  description: 'Opaque cursor from a previous result (`nextCursor`).',
} as const;

function hitLine(hit: Record<string, unknown>): string {
  const score = typeof hit.score === 'number' ? hit.score.toFixed(2) : '';
  return `${score.padStart(5)}  ${String(hit.typeId ?? '')}  ${String(hit.headline ?? hit.title ?? '')}  (${String(hit.objectId ?? hit.sourceItemId ?? '')})`;
}

const SEARCH_SCOPES = ['workspace', 'library', 'about'] as const;

export const searchCommand: CommandSpec = {
  path: ['search'],
  summary: 'Search authorized workspace knowledge (zero AI Brain model cost).',
  usage:
    'search <query> [--scope workspace|library|about] [--limit n] [--cursor c] [--workspace id]',
  tool: 'brain_search',
  layer: 1,
  auth: 'required',
  positionals: [
    { name: 'query', description: 'Free-text query (quote multi-word queries).', required: true },
  ],
  options: {
    scope: {
      type: 'string',
      valueName: 'workspace|library|about',
      description:
        "'workspace' (default): ranked objects; 'library': uploaded & connected files; 'about': Wiki titles.",
    },
    limit: LIMIT,
    cursor: CURSOR,
  },
  examples: ['aibrain search "Q3 pricing decision" --limit 5 --json'],
  details:
    'Results are ACL-filtered by the server: you only see what your user may read, intersected with the scopes of this credential. Use `aibrain get object <objectId>` to open a hit. Search first, then act.',
  run: async (env) => {
    const query = requireText(env.args.positionals.join(' '), 'query');
    const rawScope = stringOpt(env.args, 'scope');
    const scope = rawScope === undefined ? 'workspace' : kindOf(rawScope, SEARCH_SCOPES, '--scope');
    const workspaceId = await env.resolveWorkspace();
    const limit = parseIntOpt(stringOpt(env.args, 'limit'), '--limit', { min: 1, max: 50 });
    const cursor = stringOpt(env.args, 'cursor');
    const payload =
      scope === 'about'
        ? compact({
            workspaceId,
            route: 'about',
            subject: query,
            limit: limit !== undefined ? Math.min(limit, 20) : undefined,
          })
        : compact({
            workspaceId,
            route: scope === 'library' ? 'library' : 'text',
            q: query,
            limit,
            cursor,
          });
    const data = (await env.client?.call(P.searchQuery.path, payload)) as {
      hits?: Record<string, unknown>[];
      items?: Record<string, unknown>[];
      nextCursor?: string | null;
    };
    const rows =
      data?.hits ??
      (data?.items ?? []).map((item) => {
        if (item.kind === 'artifact' && item.artifact && typeof item.artifact === 'object') {
          const a = item.artifact as Record<string, unknown>;
          return { objectId: a.objectId, typeId: a.typeId, title: a.displayName };
        }
        if (item.kind === 'source' && item.source && typeof item.source === 'object') {
          const s = item.source as Record<string, unknown>;
          return {
            sourceItemId: s.sourceItemId,
            typeId: `source:${String(s.contentKind ?? '')}`,
            title: s.title,
          };
        }
        return item;
      });
    const lines = rows.length > 0 ? rows.map(hitLine) : ['No results.'];
    if (data?.nextCursor) {
      lines.push(`More: --cursor ${data.nextCursor}`);
    }
    return { data, workspaceId, text: lines.join('\n') };
  },
};

const GET_KINDS = {
  object: { spec: P.objectGet, idField: 'objectId' },
  task: { spec: P.taskGet, idField: 'objectId' },
  wiki: { spec: P.wikiGet, idField: 'objectId' },
  event: { spec: P.calendarEventGet, idField: 'objectId' },
  project: { spec: P.objectGet, idField: 'objectId' },
  contact: { spec: P.objectGet, idField: 'objectId' },
  account: { spec: P.objectGet, idField: 'objectId' },
  deal: { spec: P.objectGet, idField: 'objectId' },
  artifact: { spec: P.artifactGet, idField: 'objectId' },
  approval: { spec: P.approvalsGet, idField: 'requestId' },
} as const;

type GetKind = keyof typeof GET_KINDS;

function kindOf<T extends string>(raw: string | undefined, kinds: readonly T[], what: string): T {
  if (!raw || !(kinds as readonly string[]).includes(raw)) {
    throw usageError(`${what} must be one of: ${kinds.join(', ')}.`);
  }
  return raw as T;
}

export const getCommand: CommandSpec = {
  path: ['get'],
  summary: 'Fetch one authorized record by id.',
  usage: 'get <object|task|wiki|event|artifact|approval> <id>',
  tool: 'brain_get',
  layer: 1,
  auth: 'required',
  positionals: [
    {
      name: 'kind',
      description: 'object, task, wiki, event, artifact or approval.',
      required: true,
    },
    {
      name: 'id',
      description: 'Record UUID (objectId, or requestId for approvals).',
      required: true,
    },
  ],
  options: {},
  examples: ['aibrain get task 3f2c9a52-... --json', 'aibrain get wiki <pageObjectId>'],
  run: async (env) => {
    const kind = kindOf<GetKind>(
      env.args.positionals[0],
      Object.keys(GET_KINDS) as GetKind[],
      'kind',
    );
    const id = requireUuid(env.args.positionals[1], 'id');
    const workspaceId = await env.resolveWorkspace();
    const { spec, idField } = GET_KINDS[kind];
    const data = await env.client?.call(spec.path, { workspaceId, [idField]: id });
    return { data, workspaceId };
  },
};

const LIST_KINDS = [
  'object',
  'task',
  'wiki',
  'wiki_page',
  'event',
  'calendar_event',
  'project',
  'contact',
  'account',
  'deal',
  'artifact',
  'approval',
  'crm-pipeline',
] as const;
type ListKind = (typeof LIST_KINDS)[number];

const OBJECT_KIND_TYPES: Partial<Record<ListKind, string>> = {
  project: 'core:Project',
  contact: 'core:Contact',
  account: 'core:Account',
  deal: 'core:Deal',
};

export const listCommand: CommandSpec = {
  path: ['list'],
  summary: 'List authorized records of one kind (cursor paginated).',
  usage:
    'list <object|task|wiki|wiki_page|event|calendar_event|project|contact|account|deal|artifact|approval|crm-pipeline> [--limit n] [--cursor c]',
  tool: 'brain_list',
  layer: 1,
  auth: 'required',
  positionals: [{ name: 'kind', description: 'What to list.', required: true }],
  options: {
    limit: LIMIT,
    cursor: CURSOR,
    type: {
      type: 'string',
      valueName: 'typeId',
      description: '(object) filter by object type id, e.g. core:Contact.',
    },
    query: {
      type: 'string',
      valueName: 'text',
      description: '(object/contact/account/project/deal) name search.',
    },
    state: {
      type: 'string',
      valueName: 'state',
      multiple: true,
      description: '(approval) pending, approved or rejected; repeatable. Default: pending.',
    },
    all: {
      type: 'boolean',
      description: '(approval) include requests assigned to others you can see.',
    },
    'starts-after': {
      type: 'string',
      valueName: 'iso',
      description: '(event) ISO instant (UTC, Z).',
    },
    'starts-before': {
      type: 'string',
      valueName: 'iso',
      description: '(event) ISO instant (UTC, Z).',
    },
    'include-archived': {
      type: 'boolean',
      description: '(crm-pipeline) include archived pipelines.',
    },
  },
  examples: [
    'aibrain list task --limit 20',
    'aibrain list object --type core:Contact --query acme',
  ],
  run: async (env) => {
    const kind = kindOf<ListKind>(env.args.positionals[0], LIST_KINDS, 'kind');
    const workspaceId = await env.resolveWorkspace();
    const limit = parseIntOpt(stringOpt(env.args, 'limit'), '--limit', { min: 1, max: 100 });
    const cursor = stringOpt(env.args, 'cursor');
    const call = (path: string, input: Record<string, unknown>) => env.client?.call(path, input);
    switch (kind) {
      case 'object':
      case 'project':
      case 'contact':
      case 'account':
      case 'deal':
        return {
          workspaceId,
          data: await call(
            P.objectList.path,
            compact({
              workspaceId,
              limit,
              cursor,
              typeId: OBJECT_KIND_TYPES[kind] ?? stringOpt(env.args, 'type'),
              search: stringOpt(env.args, 'query'),
            }),
          ),
        };
      case 'task':
        return {
          workspaceId,
          data: await call(P.taskList.path, compact({ workspaceId, limit, cursor })),
        };
      case 'wiki':
      case 'wiki_page':
        return {
          workspaceId,
          data: await call(P.wikiList.path, compact({ workspaceId, limit, cursor })),
        };
      case 'artifact':
        return {
          workspaceId,
          data: await call(P.artifactList.path, compact({ workspaceId, limit, cursor })),
        };
      case 'event':
      case 'calendar_event':
        return {
          workspaceId,
          data: await call(
            P.calendarEventList.path,
            compact({
              workspaceId,
              limit,
              cursor,
              startsAfter: stringOpt(env.args, 'starts-after'),
              startsBefore: stringOpt(env.args, 'starts-before'),
            }),
          ),
        };
      case 'approval': {
        const states = listOpt(env.args, 'state');
        return {
          workspaceId,
          data: await call(
            P.approvalsList.path,
            compact({
              workspaceId,
              limit,
              cursor,
              states: states.length > 0 ? states : ['pending'],
              tab: boolOpt(env.args, 'all') ? 'all' : undefined,
            }),
          ),
        };
      }
      case 'crm-pipeline':
        return {
          workspaceId,
          data: await call(
            P.crmPipelineList.path,
            compact({
              workspaceId,
              includeArchived: boolOpt(env.args, 'include-archived') ? true : undefined,
            }),
          ),
        };
    }
  },
};
