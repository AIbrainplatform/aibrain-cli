import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockApi, PAT, WORKSPACE_ID } from './mock-api.ts';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let root: string;
let binary: string;
let api: MockApi;

type Run = { code: number | null; stdout: string; stderr: string };

function runBinary(args: string[], env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binary, ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: root,
        AIBRAIN_CONFIG_DIR: path.join(root, 'config'),
        AIBRAIN_API_URL: api.origin,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'aibrain-cli-smoke-'));
  // Build exactly like `pnpm build`, but into a temp dir so the test never races a dist/ rebuild.
  const bundle = await rolldown({
    input: path.join(pkgDir, 'src/index.ts'),
    platform: 'node',
    external: (id: string) => id.startsWith('node:'),
  });
  binary = path.join(root, 'dist', 'aibrain.mjs');
  await bundle.write({
    file: binary,
    format: 'esm',
    codeSplitting: false,
    banner: '#!/usr/bin/env node',
  });
  await bundle.close();
  await copyFile(path.join(pkgDir, 'package.json'), path.join(root, 'package.json'));
  api = await MockApi.start();
}, 60_000);

afterAll(async () => {
  await api?.close();
  if (root) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('built aibrain binary', () => {
  it('prints its version and help, without needing a network or login', async () => {
    const version = await runBinary(['--version']);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const help = await runBinary(['help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('aibrain');
    expect(help.stdout).toContain('Exit codes');
  });

  it('exits 2 on usage errors and 3 when not logged in, with JSON errors on stderr', async () => {
    const usage = await runBinary(['frobnicate', '--json']);
    expect(usage.code).toBe(2);
    expect(JSON.parse(usage.stderr.trim())).toMatchObject({
      ok: false,
      status: 'usage',
      exitCode: 2,
    });
    const auth = await runBinary(['search', 'x', '--json']);
    expect(auth.code).toBe(3);
    expect(JSON.parse(auth.stderr.trim())).toMatchObject({ status: 'auth_required', exitCode: 3 });
  });

  it('talks to an API with a PAT and prints the stable JSON envelope', async () => {
    api.on('/search/query', { body: { hits: [], nextCursor: null } });
    const env = { AIBRAIN_TOKEN: PAT, AIBRAIN_WORKSPACE: WORKSPACE_ID };
    const result = await runBinary(['search', 'renewal', '--json'], env);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      command: 'search',
      workspaceId: WORKSPACE_ID,
    });
    expect(api.meshRequests('/search/query').at(-1)?.headers.authorization).toBe(`Bearer ${PAT}`);
  });

  it('exits 5 for a proposal parked for approval', async () => {
    api.on('/actions/propose', {
      body: {
        status: 'pending_approval',
        approvalId: '55555555-5555-4555-8555-555555555555',
        reviewUrl: 'https://app.example/a',
      },
    });
    const env = { AIBRAIN_TOKEN: PAT, AIBRAIN_WORKSPACE: WORKSPACE_ID };
    const result = await runBinary(['task', 'create', 'Smoke', '--json'], env);
    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      status: 'pending_approval',
      exitCode: 5,
      approval: {
        approvalId: '55555555-5555-4555-8555-555555555555',
        reviewUrl: 'https://app.example/a',
      },
    });
  });

  it('exports the skill pack from the built binary', async () => {
    const result = await runBinary([
      'skills',
      'export',
      '--dir',
      path.join(root, 'skills-out'),
      '--json',
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout.trim()).data.files).toHaveLength(3);
  });
});
