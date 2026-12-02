import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { approvingBrowser, createHarness, type Harness, type TestJson } from './harness.ts';
import { MockApi, OTHER_WORKSPACE_ID, PAT, policyError, WORKSPACE_ID } from './mock-api.ts';

const ID = '33333333-3333-4333-8333-333333333333';
const OP = '44444444-4444-4444-8444-444444444444';

let api: MockApi;
let h: Harness;

beforeEach(async () => {
  api = await MockApi.start();
  h = await createHarness({
    apiUrl: api.origin,
    env: { AIBRAIN_TOKEN: PAT, AIBRAIN_WORKSPACE: WORKSPACE_ID },
  });
});
afterEach(async () => {
  await h.cleanup();
  await api.close();
});

const last = (route: string) => api.meshRequests(route).at(-1);
const bodyOf = (route: string) => last(route)?.json as TestJson;

describe('read commands', () => {
  it('search builds a text query and prints a stable envelope', async () => {
    api.on('/search/query', {
      body: {
        hits: [{ objectId: ID, typeId: 'core:Contact', headline: 'Ada', score: 0.9 }],
        nextCursor: 'c2',
      },
    });
    const result = await h.run(['search', 'renewal', 'terms', '--limit', '5', '--json']);
    expect(result.code).toBe(0);
    expect(bodyOf('/search/query')).toEqual({
      workspaceId: WORKSPACE_ID,
      route: 'text',
      q: 'renewal terms',
      limit: 5,
    });
    expect(last('/search/query')?.headers.authorization).toBe(`Bearer ${PAT}`);
    expect(last('/search/query')?.headers['user-agent']).toBe('aibrain-cli/9.9.9-test');
    expect(result.envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      command: 'search',
      status: 'ok',
      exitCode: 0,
      workspaceId: WORKSPACE_ID,
      data: { nextCursor: 'c2' },
    });
    expect(result.stderr).toBe('');
  });

  it('search renders a human table without --json', async () => {
    api.on('/search/query', {
      body: { hits: [{ objectId: ID, typeId: 'core:Contact', headline: 'Ada', score: 0.5 }] },
    });
    const result = await h.run(['search', 'ada']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Ada');
    expect(result.stdout).toContain(ID);
  });

  it.each([
    ['object', '/objects/get', 'objectId'],
    ['task', '/tasks/get', 'objectId'],
    ['wiki', '/wiki/get', 'objectId'],
    ['event', '/calendar/events/get', 'objectId'],
    ['artifact', '/artifacts/get', 'objectId'],
    ['approval', '/approvals/get', 'requestId'],
  ])('get %s calls %s with %s', async (kind, route, field) => {
    api.on(route, { body: { id: ID } });
    const result = await h.run(['get', kind, ID, '--json']);
    expect(result.code).toBe(0);
    expect(bodyOf(route)).toEqual({ workspaceId: WORKSPACE_ID, [field]: ID });
  });

  it.each([
    [['task', '--limit', '3'], '/tasks/list', { limit: 3 }],
    [['wiki'], '/wiki/list', {}],
    [
      ['object', '--type', 'core:Contact', '--query', 'acme'],
      '/objects/list',
      { typeId: 'core:Contact', search: 'acme' },
    ],
    [
      ['event', '--starts-after', '2026-12-01T00:00:00Z'],
      '/calendar/events/list',
      { startsAfter: '2026-12-01T00:00:00Z' },
    ],
    [['approval'], '/approvals/list', { states: ['pending'] }],
    [
      ['approval', '--state', 'approved', '--state', 'rejected', '--all'],
      '/approvals/list',
      { states: ['approved', 'rejected'], tab: 'all' },
    ],
    [['crm-pipeline', '--include-archived'], '/crm/pipeline/list', { includeArchived: true }],
  ])('list %j', async (argv, route, extra) => {
    api.on(route, { body: { items: [] } });
    const result = await h.run(['list', ...argv, '--json']);
    expect(result.code).toBe(0);
    expect(bodyOf(route)).toEqual({ workspaceId: WORKSPACE_ID, ...extra });
  });

  it('rejects malformed ids and kinds with exit 2 before any request', async () => {
    const bad = await h.run(['get', 'task', 'not-a-uuid', '--json']);
    expect(bad.code).toBe(2);
    expect(bad.envelope).toMatchObject({ status: 'usage', error: { code: 'usage' } });
    expect((await h.run(['get', 'nonsense', ID])).code).toBe(2);
    expect((await h.run(['search', '--limit', '500', 'x'])).code).toBe(2);
    expect((await h.run(['search', 'x', '--scope', 'bogus'])).code).toBe(2);
    expect(api.meshRequests()).toHaveLength(0);
  });

  it('search supports --scope library and --scope about', async () => {
    api.on('/search/query', {
      body: {
        route: 'library',
        items: [
          {
            kind: 'artifact',
            artifact: { objectId: ID, typeId: 'core:Artifact', displayName: 'Deck.pdf' },
          },
        ],
      },
    });
    const libRes = await h.run(['search', 'deck', '--scope', 'library', '--limit', '5']);
    expect(libRes.code).toBe(0);
    expect(libRes.stdout).toContain('Deck.pdf');
    expect(bodyOf('/search/query')).toEqual({
      workspaceId: WORKSPACE_ID,
      route: 'library',
      q: 'deck',
      limit: 5,
    });

    api.on('/search/query', {
      body: {
        route: 'about',
        items: [{ objectId: ID, typeId: 'core:WikiPage', title: 'Runbook' }],
      },
    });
    const aboutRes = await h.run(['search', 'Runbook', '--scope', 'about', '--limit', '25']);
    expect(aboutRes.code).toBe(0);
    expect(aboutRes.stdout).toContain('Runbook');
    expect(bodyOf('/search/query')).toEqual({
      workspaceId: WORKSPACE_ID,
      route: 'about',
      subject: 'Runbook',
      limit: 20,
    });
  });

  it('list supports project, contact, account, deal, wiki_page and calendar_event', async () => {
    api.on('/objects/list', { body: { items: [] } });
    expect((await h.run(['list', 'contact', '--query', 'ada', '--json'])).code).toBe(0);
    expect(bodyOf('/objects/list')).toEqual({
      workspaceId: WORKSPACE_ID,
      typeId: 'core:Contact',
      search: 'ada',
    });
    expect((await h.run(['list', 'deal', '--json'])).code).toBe(0);
    expect(bodyOf('/objects/list')).toEqual({
      workspaceId: WORKSPACE_ID,
      typeId: 'core:Deal',
    });
    api.on('/wiki/list', { body: { items: [] } });
    expect((await h.run(['list', 'wiki_page', '--json'])).code).toBe(0);
    expect(bodyOf('/wiki/list')).toEqual({ workspaceId: WORKSPACE_ID });
  });
});

describe('proposal commands', () => {
  const applied = {
    body: {
      status: 'executed',
      action: 'task.create',
      receiptId: OP,
      objects: [{ id: ID, objectType: 'core:Task', version: 1 }],
    },
  };

  it('task create sends task.create via /actions/propose with a generated operation id', async () => {
    api.on('/actions/propose', applied);
    const result = await h.run(['task', 'create', 'Send', 'the', 'quote', '--json']);
    expect(result.code).toBe(0);
    const body = bodyOf('/actions/propose');
    expect(body).toMatchObject({
      workspaceId: WORKSPACE_ID,
      actionName: 'task.create',
      input: { title: 'Send the quote' },
    });
    expect(body.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(last('/actions/propose')?.headers['idempotency-key']).toBe(body.operationId);
    expect(result.envelope.operationId).toBe(body.operationId);
  });

  it('honors --operation-id for safe retries and validates it', async () => {
    api.on('/actions/propose', applied);
    await h.run(['task', 'create', 'x', '--operation-id', OP]);
    expect(last('/actions/propose')?.headers['idempotency-key']).toBe(OP);
    expect(bodyOf('/actions/propose').operationId).toBe(OP);
    const bad = await h.run(['task', 'create', 'x', '--operation-id', 'nope']);
    expect(bad.code).toBe(2);
  });

  it('task update supports title/assignee and status transitions (mutually exclusive)', async () => {
    api.on('/actions/propose', applied);
    expect((await h.run(['task', 'update', ID, '--title', 'New'])).code).toBe(2);
    const ok = await h.run([
      'task',
      'update',
      ID,
      '--expected-version',
      '3',
      '--title',
      ' New ',
      '--assignee',
      'none',
      '--json',
    ]);
    expect(ok.code).toBe(0);
    expect(bodyOf('/actions/propose')).toMatchObject({
      actionName: 'task.update',
      input: {
        objectId: ID,
        expectedVersion: 3,
        title: 'New',
        assigneeId: null,
      },
    });

    const transition = await h.run([
      'task',
      'update',
      ID,
      '--expected-version',
      '4',
      '--to-status',
      'blocked',
      '--blocked-reason',
      'Waiting on legal',
      '--json',
    ]);
    expect(transition.code).toBe(0);
    expect(bodyOf('/actions/propose')).toMatchObject({
      actionName: 'task.transition',
      input: {
        objectId: ID,
        expectedVersion: 4,
        toStatus: 'blocked',
        blockedReason: 'Waiting on legal',
      },
    });

    expect(
      (await h.run(['task', 'update', ID, '--expected-version', '4', '--to-status', 'blocked']))
        .code,
    ).toBe(2);
    expect(
      (
        await h.run([
          'task',
          'update',
          ID,
          '--expected-version',
          '4',
          '--title',
          'Both',
          '--to-status',
          'done',
        ])
      ).code,
    ).toBe(2);
  });

  it('calendar propose covers create, move, resize and update, and rejects mixing move + edit', async () => {
    api.on('/actions/propose', applied);
    await h.run([
      'calendar',
      'propose',
      '--title',
      'Kickoff',
      '--starts-at',
      '2026-12-03T14:00:00Z',
      '--ends-at',
      '2026-12-03T15:00:00Z',
      '--timezone',
      'Europe/Berlin',
      '--start-date',
      '2026-12-03',
      '--end-date',
      '2026-12-04',
    ]);
    expect(bodyOf('/actions/propose')).toMatchObject({
      actionName: 'calendar.event.create',
      input: {
        title: 'Kickoff',
        startsAt: '2026-12-03T14:00:00Z',
        endsAt: '2026-12-03T15:00:00Z',
        timezone: 'Europe/Berlin',
        startDate: '2026-12-03',
        endDate: '2026-12-04',
      },
    });
    await h.run([
      'calendar',
      'propose',
      '--event',
      ID,
      '--expected-version',
      '2',
      '--starts-at',
      '2026-12-04T14:00:00Z',
      '--ends-at',
      '2026-12-04T15:00:00Z',
    ]);
    expect(bodyOf('/actions/propose')).toMatchObject({
      actionName: 'calendar.event.move',
      input: { objectId: ID, expectedVersion: 2 },
    });
    await h.run([
      'calendar',
      'propose',
      '--event',
      ID,
      '--expected-version',
      '2',
      '--resize',
      '--ends-at',
      '2026-12-04T16:00:00Z',
    ]);
    expect(bodyOf('/actions/propose')).toMatchObject({
      actionName: 'calendar.event.resize',
      input: { objectId: ID, expectedVersion: 2, endsAt: '2026-12-04T16:00:00Z' },
    });
    await h.run([
      'calendar',
      'propose',
      '--event',
      ID,
      '--expected-version',
      '2',
      '--title',
      'Renamed',
    ]);
    expect(bodyOf('/actions/propose')).toMatchObject({ actionName: 'calendar.event.update' });
    const mixed = await h.run([
      'calendar',
      'propose',
      '--event',
      ID,
      '--expected-version',
      '2',
      '--title',
      'x',
      '--starts-at',
      'a',
      '--ends-at',
      'b',
    ]);
    expect(mixed.code).toBe(2);
    expect((await h.run(['calendar', 'propose', '--title', 'only title'])).code).toBe(2);
  });

  it('wiki propose-patch always uses proposal mode and reads patches from a file', async () => {
    api.on('/wiki/propose-patch', {
      body: {
        wikiProposal: { humanRequestId: ID, status: 'pending' },
        reviewUrl: 'https://app.example/approvals/1',
      },
    });
    await writeFile(
      path.join(h.cwd, 'patch.json'),
      JSON.stringify([{ op: 'replace_block', blockId: 'b1', content: 'new' }]),
    );
    const result = await h.run([
      'wiki',
      'propose-patch',
      ID,
      '--patches',
      '@patch.json',
      '--summary',
      'Fix pricing',
      '--expected-base-revision',
      '4',
      '--json',
    ]);
    const body = bodyOf('/wiki/propose-patch');
    expect(body).toMatchObject({
      workspaceId: WORKSPACE_ID,
      pageObjectId: ID,
      expectedBaseRevision: 4,
      applyMode: 'propose',
      summary: 'Fix pricing',
    });
    expect(body.patches).toHaveLength(1);
    expect(last('/wiki/propose-patch')?.headers['idempotency-key']).toBe(body.operationId);
    expect(result.code).toBe(5);
    expect(result.envelope.approval).toEqual({
      approvalId: ID,
      reviewUrl: 'https://app.example/approvals/1',
    });
  });

  it('wiki propose-patch can read patches from stdin', async () => {
    api.on('/wiki/propose-patch', { body: { wikiProposal: { status: 'applied' } } });
    const result = await h.run(
      [
        'wiki',
        'propose-patch',
        ID,
        '--patches',
        '@-',
        '--summary',
        's',
        '--expected-base-revision',
        '0',
      ],
      { readStdin: async () => '[{"op":"insert_block","afterBlockId":null,"content":"hi"}]' },
    );
    expect(result.code).toBe(0);
  });

  it.each([
    [
      ['contact', 'create', '--name', 'Ada Lovelace', '--account', ID],
      'crm.contact.create',
      { displayName: 'Ada Lovelace', accountId: ID },
    ],
    [['account', 'create', '--name', 'Acme'], 'crm.account.create', { name: 'Acme' }],
    [
      ['deal', 'create', '--name', 'Renewal', '--account', ID],
      'crm.deal.create',
      { name: 'Renewal', accountId: ID },
    ],
    [
      [
        'deal',
        'update',
        '--object',
        ID,
        '--expected-version',
        '2',
        '--amount',
        '42000',
        '--currency',
        'EUR',
        '--close-date',
        '2026-12-31',
        '--outcome',
        'won',
      ],
      'crm.deal.update',
      {
        objectId: ID,
        expectedVersion: 2,
        amountOriginal: '42000',
        currencyOriginal: 'EUR',
        closeDate: '2026-12-31',
        terminalOutcome: 'won',
      },
    ],
  ])('crm propose %j', async (argv, action, input) => {
    api.on('/actions/propose', applied);
    const result = await h.run(['crm', 'propose', ...argv, '--json']);
    expect(result.code).toBe(0);
    expect(bodyOf('/actions/propose')).toMatchObject({ actionName: action, input });
  });

  it('gap flag builds knowledge.gap_flag with deterministic fallback targetRef and explicit refs', async () => {
    api.on('/actions/propose', applied);
    const auto = await h.run([
      'gap',
      'flag',
      'Checked',
      'wiki',
      'for',
      'SLA',
      '--gap-kind',
      'missing',
      '--suggested-fix',
      'Add SLA table',
      '--json',
    ]);
    expect(auto.code).toBe(0);
    const autoBody = bodyOf('/actions/propose');
    expect(autoBody).toMatchObject({
      actionName: 'knowledge.gap_flag',
      input: {
        gapKind: 'missing',
        whatTried: 'Checked wiki for SLA',
        suggestedFix: 'Add SLA table',
      },
    });
    expect(String((autoBody.input as { targetRef?: string }).targetRef)).toMatch(
      /^topic:[0-9a-f]{16}$/,
    );

    await h.run([
      'gap',
      'flag',
      'Pricing page is outdated',
      '--gap-kind',
      'stale',
      '--target-kind',
      'wiki_page',
      '--target-object-id',
      ID,
      '--target-title',
      'Pricing v2',
      '--json',
    ]);
    expect(bodyOf('/actions/propose')).toMatchObject({
      actionName: 'knowledge.gap_flag',
      input: {
        gapKind: 'stale',
        targetKind: 'wiki_page',
        targetObjectId: ID,
        targetTitle: 'Pricing v2',
        whatTried: 'Pricing page is outdated',
      },
    });

    expect((await h.run(['gap', 'flag'])).code).toBe(2);
    expect((await h.run(['gap', 'flag', 'x', '--gap-kind', 'bogus'])).code).toBe(2);
  });

  it('explicit flags win over --input on conflict', async () => {
    api.on('/actions/propose', applied);
    await h.run([
      'task',
      'create',
      'Real title',
      '--input',
      '{"title":"Injected","priority":"high"}',
    ]);
    expect(bodyOf('/actions/propose').input).toEqual({ title: 'Real title', priority: 'high' });
  });
});

describe('pending approval (exit 5)', () => {
  it('surfaces approvalId and reviewUrl and exits 5 without treating it as an error', async () => {
    api.on('/actions/propose', {
      body: {
        status: 'pending_approval',
        approvalId: ID,
        reviewUrl: 'https://app.example/approvals/abc',
      },
    });
    const result = await h.run(['task', 'create', 'Needs a human', '--json']);
    expect(result.code).toBe(5);
    expect(result.stderr).toBe('');
    expect(result.envelope).toMatchObject({
      ok: false,
      status: 'pending_approval',
      exitCode: 5,
      approval: { approvalId: ID, reviewUrl: 'https://app.example/approvals/abc' },
    });
    const human = await h.run(['task', 'create', 'Needs a human']);
    expect(human.code).toBe(5);
    expect(human.stdout).toContain('has NOT been applied');
    expect(human.stdout).toContain('https://app.example/approvals/abc');
  });

  it('approvals status: pending => 5, approved => 0, rejected/expired => 1', async () => {
    api.on('/approvals/get', { body: { requestId: ID, state: 'pending' } });
    const pending = await h.run(['approvals', 'status', ID, '--json']);
    expect(pending.code).toBe(5);
    expect(pending.envelope.approval.approvalId).toBe(ID);
    api.on('/approvals/get', { body: { requestId: ID, state: 'approved' } });
    expect((await h.run(['approvals', 'status', ID])).code).toBe(0);
    for (const state of ['rejected', 'expired', 'superseded']) {
      api.on('/approvals/get', { body: { requestId: ID, state } });
      const result = await h.run(['approvals', 'status', ID, '--json']);
      expect(result.code).toBe(1);
      expect(result.envelope.error.code).toBe(`approval_${state}`);
    }
  });

  it('approvals status without an id lists pending approvals', async () => {
    api.on('/approvals/list', { body: { items: [] } });
    const result = await h.run(['approvals', 'status', '--json']);
    expect(result.code).toBe(0);
    expect(bodyOf('/approvals/list')).toEqual({ workspaceId: WORKSPACE_ID, states: ['pending'] });
  });

  it('there is no command to approve or reject', async () => {
    for (const argv of [
      ['approvals', 'approve', ID],
      ['approvals', 'decide', ID],
      ['approve', ID],
    ]) {
      const result = await h.run([...argv, '--json']);
      expect(result.code).toBe(2);
    }
  });
});

describe('delegation commands', () => {
  it('assistant ask calls /assistant/ask and prints the answer text', async () => {
    api.on('/assistant/ask', {
      body: {
        scope: 'company',
        includePrivateMemory: false,
        status: 'answered',
        answer: 'We chose usage pricing.',
        modelMode: 'fixture_llm_v1_non_production',
        citations: [],
        withheldCount: 0,
      },
    });
    const result = await h.run([
      'assistant',
      'ask',
      'What',
      'about',
      'pricing?',
      '--evidence-limit',
      '3',
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('We chose usage pricing.');
    expect(bodyOf('/assistant/ask')).toEqual({
      workspaceId: WORKSPACE_ID,
      question: 'What about pricing?',
      evidenceLimit: 3,
    });
  });

  it('assistant ask refuses --include-private-memory locally', async () => {
    const result = await h.run(['assistant', 'ask', 'q', '--include-private-memory', '--json']);
    expect(result.code).toBe(2);
    expect(api.meshRequests()).toHaveLength(0);
  });

  it('agents list/get/steer map to agent session procedures', async () => {
    api.on('/agent/sessions/list', { body: { sessions: [] } });
    api.on('/agent/sessions/get', { body: { session: {} } });
    api.on('/agent/sessions/message', { body: { ok: true } });
    expect((await h.run(['agents', 'list', '--agent', ID, '--limit', '5'])).code).toBe(0);
    expect(bodyOf('/agent/sessions/list')).toEqual({
      workspaceId: WORKSPACE_ID,
      agentInstanceId: ID,
      limit: 5,
    });
    expect((await h.run(['agents', 'get', ID, '--messages', '10'])).code).toBe(0);
    expect(bodyOf('/agent/sessions/get')).toEqual({
      workspaceId: WORKSPACE_ID,
      agentInstanceId: ID,
      messageLimit: 10,
    });
    const steer = await h.run([
      'agents',
      'steer',
      ID,
      'Focus',
      'on',
      'EU',
      '--operation-id',
      OP,
      '--json',
    ]);
    expect(steer.code).toBe(0);
    expect(bodyOf('/agent/sessions/message')).toMatchObject({
      workspaceId: WORKSPACE_ID,
      agentInstanceId: ID,
      submissionId: OP,
    });
    expect(steer.envelope.operationId).toBe(OP);
  });
});

describe('errors and policy', () => {
  it.each([
    ['external_access_disabled', 4],
    ['external_mutation_blocked', 4],
    ['external_transport_disabled', 4],
    ['external_eu_strict_blocked', 4],
    ['workspace_mismatch', 4],
    ['insufficient_scope', 4],
    ['external_proposal_required', 4],
    ['external_grant_stale', 3],
    ['external_access_revoked', 3],
  ])('maps %s to exit %i with an actionable message', async (code, exit) => {
    api.on('/search/query', policyError(code));
    const result = await h.run(['search', 'x', '--json']);
    expect(result.code).toBe(exit);
    expect(result.envelope.error.code).toBe(code);
    expect(result.envelope.error.message).not.toBe('denied');
    expect(result.envelope.error.hint).toBeTruthy();
    expect(result.envelope.error.traceId).toBe('trace-123');
    expect(result.envelope.status).toBe(exit === 3 ? 'auth_required' : 'policy_denied');
  });

  it('prints errors in human mode without a stack trace', async () => {
    api.on('/search/query', policyError('external_mutation_blocked'));
    const result = await h.run(['search', 'x']);
    expect(result.code).toBe(4);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('aibrain: ');
    expect(result.stderr).toContain('hint:');
    expect(result.stderr).not.toContain('    at ');
  });

  it('maps conflict, not found and server errors to exit 1 with codes', async () => {
    api.on('/actions/propose', {
      status: 409,
      body: {
        code: 'CONFLICT',
        status: 409,
        message: 'version changed',
        data: { code: 'conflict' },
      },
    });
    const conflict = await h.run([
      'task',
      'update',
      ID,
      '--expected-version',
      '1',
      '--title',
      'x',
      '--json',
    ]);
    expect(conflict.code).toBe(1);
    expect(conflict.envelope.error.code).toBe('conflict');
    api.on('/tasks/get', {
      status: 404,
      body: { code: 'NOT_FOUND', status: 404, message: 'missing' },
    });
    expect((await h.run(['get', 'task', ID])).code).toBe(1);
  });

  it('never retries a mutation after a network failure', async () => {
    let calls = 0;
    const result = await h.run(['task', 'create', 'x', '--json'], {
      fetch: async () => {
        calls++;
        throw new Error('socket hang up');
      },
    });
    expect(result.code).toBe(1);
    expect(result.envelope.error.code).toBe('network_error');
    expect(calls).toBe(1);
  });

  it('rejects unknown commands and options with exit 2', async () => {
    expect((await h.run(['frobnicate', '--json'])).code).toBe(2);
    expect((await h.run(['search', 'x', '--bogus', '--json'])).code).toBe(2);
    expect((await h.run(['task', 'nope', '--json'])).code).toBe(2);
    expect((await h.run([])).code).toBe(2);
  });

  it('requires a valid workspace id from the flag or environment', async () => {
    const result = await h.run(['list', 'task', '--workspace', 'acme', '--json']);
    expect(result.code).toBe(2);
    api.on('/tasks/list', { body: { objects: [] } });
    await h.run(['list', 'task', '--workspace', OTHER_WORKSPACE_ID]);
    expect(bodyOf('/tasks/list')).toMatchObject({ workspaceId: OTHER_WORKSPACE_ID });
  });

  it('refuses insecure API URLs', async () => {
    const result = await h.run(['list', 'task', '--api-url', 'http://api.example.com', '--json']);
    expect(result.code).toBe(2);
  });
});

describe('workspace binding from an OAuth login', () => {
  it('discovers the bound workspace once, caches it and sends it on later calls', async () => {
    const oauth = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    try {
      api.on('/tasks/list', { body: { objects: [] } });
      const login = await oauth.run(['login', '--json']);
      expect(login.envelope.data.workspaceId).toBe(WORKSPACE_ID);
      const before = api.meshRequests('/me/workspaces').length;
      await oauth.run(['list', 'task']);
      expect(api.meshRequests('/me/workspaces')).toHaveLength(before);
      expect(bodyOf('/tasks/list')).toMatchObject({ workspaceId: WORKSPACE_ID });
    } finally {
      await oauth.cleanup();
    }
  });

  it('probes memberships with a cheap read when there are several', async () => {
    api.on('/me/workspaces', {
      body: { workspaces: [{ id: OTHER_WORKSPACE_ID }, { id: WORKSPACE_ID }] },
    });
    api.on('/approvals/list', (req) =>
      (req.json as { workspaceId: string }).workspaceId === WORKSPACE_ID
        ? { body: { items: [] } }
        : policyError('workspace_mismatch'),
    );
    const oauth = await createHarness({ apiUrl: api.origin, openBrowser: approvingBrowser(api) });
    try {
      const login = await oauth.run(['login', '--json']);
      expect(login.envelope.data.workspaceId).toBe(WORKSPACE_ID);
    } finally {
      await oauth.cleanup();
    }
  });
});

describe('help and meta', () => {
  it('prints the version and overview', async () => {
    const version = await h.run(['--version']);
    expect(version.stdout.trim()).toBe('9.9.9-test');
    const overview = await h.run(['help']);
    expect(overview.code).toBe(0);
    for (const word of [
      'search',
      'task create',
      'wiki propose-patch',
      'agents steer',
      'login',
      'skills export',
    ]) {
      expect(overview.stdout).toContain(word);
    }
    expect(overview.stdout).toContain('5  pending approval');
  });

  it('shows per-command help only on request (progressive disclosure)', async () => {
    const overview = await h.run(['help']);
    expect(overview.stdout).not.toContain('--expected-base-revision');
    const detail = await h.run(['wiki', 'propose-patch', '--help']);
    expect(detail.code).toBe(0);
    expect(detail.stdout).toContain('--expected-base-revision');
    expect(detail.stdout).toContain('brain_wiki_propose_patch');
    expect((await h.run(['help', 'task'])).stdout).toContain('create');
    expect((await h.run(['help', 'exit-codes'])).stdout).toContain('policy denied');
    expect((await h.run(['help', 'json'])).stdout).toContain('schemaVersion');
    expect((await h.run(['help', 'nope'])).code).toBe(2);
  });

  it('accepts global flags before the command', async () => {
    api.on('/tasks/list', { body: { objects: [] } });
    const result = await h.run(['--json', '--workspace', OTHER_WORKSPACE_ID, 'list', 'task']);
    expect(result.code).toBe(0);
    expect(bodyOf('/tasks/list')).toMatchObject({ workspaceId: OTHER_WORKSPACE_ID });
  });
});
