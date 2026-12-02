import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { usageError } from '../errors.ts';
import { type CommandResult, detectPendingApproval } from '../output.ts';
import { P } from './mapping.ts';
import { type OptionSpec, type RunEnv, stringOpt } from './types.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function requireUuid(value: string | undefined, label: string): string {
  if (!value) {
    throw usageError(`${label} is required.`);
  }
  if (!isUuid(value)) {
    throw usageError(`${label} must be a UUID (got "${value}").`);
  }
  return value;
}

export function parseIntOpt(
  value: string | undefined,
  label: string,
  bounds: { min: number; max: number },
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
    throw usageError(`${label} must be an integer between ${bounds.min} and ${bounds.max}.`);
  }
  return parsed;
}

export function requireText(value: string | undefined, label: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw usageError(`${label} is required.`);
  }
  return trimmed;
}

/** `--flag @file.json`, `--flag @-` (stdin) or inline JSON. */
export async function readJsonValue(env: RunEnv, raw: string, label: string): Promise<unknown> {
  let text = raw;
  if (raw === '@-') {
    text = await env.ctx.readStdin();
  } else if (raw.startsWith('@')) {
    try {
      text = await readFile(path.resolve(env.ctx.cwd, raw.slice(1)), 'utf8');
    } catch {
      throw usageError(`${label}: could not read file ${raw.slice(1)}.`);
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    throw usageError(
      `${label} is not valid JSON.`,
      'Pass inline JSON, @file.json, or @- to read stdin.',
    );
  }
}

export async function readJsonObject(
  env: RunEnv,
  raw: string | undefined,
  label: string,
): Promise<Record<string, unknown>> {
  if (raw === undefined) {
    return {};
  }
  const value = await readJsonValue(env, raw, label);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw usageError(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

export const OPERATION_ID_OPTION: OptionSpec = {
  type: 'string',
  valueName: 'uuid',
  description:
    'Idempotency key (UUID). Reuse it to retry safely; omitted => a new one is generated and printed.',
};

export const EXPECTED_VERSION_OPTION: OptionSpec = {
  type: 'string',
  valueName: 'n',
  description: 'Version of the object you last read (optimistic concurrency; no last-write-wins).',
};

export const INPUT_OPTION: OptionSpec = {
  type: 'string',
  valueName: 'json|@file|@-',
  description: 'Extra Action input fields as a JSON object; explicit flags win on conflict.',
};

export function resolveOperationId(env: RunEnv): string {
  const supplied = stringOpt(env.args, 'operation-id');
  if (supplied !== undefined) {
    return requireUuid(supplied, '--operation-id');
  }
  return randomUUID();
}

export function compact<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      out[key] = item;
    }
  }
  return out as T;
}

/** Runs one curated Action through `action.propose` with an explicit idempotency key (D297). */
export async function executeAction(
  env: RunEnv,
  actionName: string,
  input: Record<string, unknown>,
): Promise<CommandResult> {
  if (!env.client) {
    throw new Error('executeAction requires an API client');
  }
  const workspaceId = await env.resolveWorkspace();
  const operationId = resolveOperationId(env);
  const data = await env.client.call(
    P.actionPropose.path,
    { workspaceId, actionName, operationId, input },
    { idempotencyKey: operationId },
  );
  return withApproval({ data, workspaceId, operationId });
}

export function withApproval(result: CommandResult): CommandResult {
  const approval = detectPendingApproval(result.data);
  return approval ? { ...result, approval } : result;
}

export function pickObjectIds(data: unknown): string[] {
  if (!data || typeof data !== 'object') {
    return [];
  }
  const objects = (data as { objects?: unknown }).objects;
  if (!Array.isArray(objects)) {
    return [];
  }
  return objects
    .map((entry) => {
      const record = entry as { id?: unknown; objectId?: unknown };
      return typeof record.id === 'string' ? record.id : record.objectId;
    })
    .filter((id): id is string => typeof id === 'string');
}
