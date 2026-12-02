import type { ConfigStore } from '../config.ts';
import type { CliContext } from '../context.ts';
import type { CredentialVault } from '../credentials/vault.ts';
import type { MeshClient } from '../http.ts';
import type { CommandResult } from '../output.ts';
import type { AuthSession } from '../session.ts';

export type OptionSpec = {
  type: 'string' | 'boolean';
  description: string;
  /** Placeholder shown in help (`--limit <n>`). */
  valueName?: string;
  multiple?: boolean;
  short?: string;
};

export type PositionalSpec = { name: string; description: string; required?: boolean };

/** Parsed global + command options. */
export type ParsedArgs = {
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  positionals: string[];
};

export type RunEnv = {
  ctx: CliContext;
  args: ParsedArgs;
  json: boolean;
  config: ConfigStore;
  vault: CredentialVault;
  apiUrl: string;
  /** Present for `auth: 'required'` commands. */
  session?: AuthSession;
  client?: MeshClient;
  /** Writes a progress line to stderr (never stdout). */
  log: (line: string) => void;
  /** Resolves the workspace id (flag > env > stored > discovery). Only valid with a client. */
  resolveWorkspace: () => Promise<string>;
};

export type CommandSpec = {
  /** Words, e.g. `['approvals', 'status']`. */
  path: string[];
  summary: string;
  /** One-line usage after `aibrain `, e.g. `search <query> [--limit n]`. */
  usage: string;
  /** D296 curated tool name this command mirrors (`brain_search`), if any. */
  tool?: string;
  /** D296 layer: 1 deterministic primitives and proposals, 2 orchestration/delegation, 0 local. */
  layer: 0 | 1 | 2;
  options: Record<string, OptionSpec>;
  positionals?: PositionalSpec[];
  examples: string[];
  /** `required` commands need a session + API client; `none` never touch the network. */
  auth: 'none' | 'required' | 'optional';
  /** True for commands that can park a change for human approval (exit 5). */
  mutates?: boolean;
  /** Longer help shown only with `--help` on the command itself (progressive disclosure). */
  details?: string;
  run: (env: RunEnv) => Promise<CommandResult>;
};

export function stringOpt(args: ParsedArgs, name: string): string | undefined {
  const value = args.values[name];
  if (Array.isArray(value)) {
    const last = value[value.length - 1];
    return typeof last === 'string' ? last : undefined;
  }
  return typeof value === 'string' ? value : undefined;
}

export function boolOpt(args: ParsedArgs, name: string): boolean {
  return args.values[name] === true;
}

export function listOpt(args: ParsedArgs, name: string): string[] {
  const value = args.values[name];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  return typeof value === 'string' ? [value] : [];
}
