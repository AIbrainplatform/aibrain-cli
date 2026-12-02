import { parseArgs } from 'node:util';
import { COMMAND_GROUPS, COMMANDS } from './commands/index.ts';
import type { CommandSpec, OptionSpec, ParsedArgs } from './commands/types.ts';
import { usageError } from './errors.ts';

export const GLOBAL_OPTIONS: Record<string, OptionSpec> = {
  json: {
    type: 'boolean',
    description: 'Print one stable JSON envelope (errors go to stderr as JSON).',
  },
  workspace: {
    type: 'string',
    valueName: 'id',
    description: 'Workspace UUID (default: the workspace your login is bound to).',
  },
  'api-url': {
    type: 'string',
    valueName: 'url',
    description:
      'AI Brain API origin (default: saved login, else https://api.aibrainplatform.com).',
  },
  help: { type: 'boolean', short: 'h', description: 'Show help for the command.' },
  version: { type: 'boolean', short: 'V', description: 'Print the CLI version.' },
};

const STRING_GLOBALS = new Set(
  Object.entries(GLOBAL_OPTIONS)
    .filter(([, spec]) => spec.type === 'string')
    .map(([name]) => name),
);

export type Route =
  | { kind: 'command'; spec: CommandSpec; rest: string[] }
  | { kind: 'group'; words: string[]; rest: string[] }
  | { kind: 'help'; topic: string[] }
  | { kind: 'version' }
  | { kind: 'unknown'; words: string[] }
  | { kind: 'none' };

const pathOf = (spec: CommandSpec) => spec.path.join(' ');

function hasPrefix(words: string[]): boolean {
  return COMMANDS.some((spec) => words.every((word, index) => spec.path[index] === word));
}

/**
 * Command words may be interleaved with global flags (`aibrain --json search x`). Everything that
 * is not part of the command path is handed to the option parser untouched.
 */
export function routeArgv(argv: readonly string[]): Route {
  const words: string[] = [];
  const rest: string[] = [];
  let resolving = true;
  let found: CommandSpec | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (token === '--') {
      rest.push(...argv.slice(i));
      break;
    }
    if (token.startsWith('-')) {
      rest.push(token);
      const name = token.replace(/^--?/, '');
      if (token.startsWith('--') && !token.includes('=') && STRING_GLOBALS.has(name)) {
        const value = argv[i + 1];
        if (value !== undefined) {
          rest.push(value);
          i++;
        }
      }
      continue;
    }
    if (resolving && !found) {
      const next = [...words, token];
      if (words.length === 0 && token === 'help') {
        return { kind: 'help', topic: argv.slice(i + 1).filter((t) => !t.startsWith('-')) };
      }
      if (hasPrefix(next)) {
        words.push(token);
        found = COMMANDS.find((spec) => pathOf(spec) === next.join(' '));
        continue;
      }
      resolving = false;
      if (words.length === 0) {
        return { kind: 'unknown', words: [token] };
      }
      return { kind: 'unknown', words: next };
    }
    rest.push(token);
  }
  const wantsHelp = rest.includes('--help') || rest.includes('-h');
  const wantsVersion = rest.includes('--version') || rest.includes('-V');
  if (found) {
    return { kind: 'command', spec: found, rest };
  }
  if (words.length > 0) {
    return wantsHelp ? { kind: 'help', topic: words } : { kind: 'group', words, rest };
  }
  if (wantsVersion) {
    return { kind: 'version' };
  }
  return wantsHelp ? { kind: 'help', topic: [] } : { kind: 'none' };
}

export function parseCommandArgs(spec: CommandSpec, rest: string[]): ParsedArgs {
  const options: Record<
    string,
    { type: 'string' | 'boolean'; short?: string; multiple?: boolean }
  > = {};
  for (const [name, option] of Object.entries({ ...GLOBAL_OPTIONS, ...spec.options })) {
    options[name] = {
      type: option.type,
      ...(option.short ? { short: option.short } : {}),
      ...(option.multiple ? { multiple: true } : {}),
    };
  }
  try {
    const parsed = parseArgs({ args: rest, options, allowPositionals: true, strict: true });
    return { values: parsed.values as ParsedArgs['values'], positionals: parsed.positionals };
  } catch (error) {
    const message =
      error instanceof Error ? error.message.split('. To specify')[0] : 'Invalid arguments';
    throw usageError(`${message}`, `Run \`aibrain ${pathOf(spec)} --help\` for usage.`);
  }
}

// ---- Help (progressive disclosure: overview -> group -> command -> topic) ----

function wrap(text: string, indent: string, width = 92): string {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line.length + word.length + 1 > width - indent.length) {
      out.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) {
    out.push(line);
  }
  return out.map((l) => `${indent}${l}`).join('\n');
}

export const EXIT_CODES_TEXT = `Exit codes (stable; branch on these):
  0  ok
  1  error            network, server, not found, conflict
  2  usage            bad arguments or input
  3  auth             not logged in / session expired -> run \`aibrain login\`
  4  policy denied    workspace policy, scope or role blocks it; do not retry
  5  pending approval the change was proposed, NOT applied; a human decides in the app`;

const TOPICS: Record<string, string> = {
  'exit-codes': EXIT_CODES_TEXT,
  auth: `Authentication
  aibrain login            OAuth 2.1 + PKCE in your browser; tokens go to the OS keychain.
  aibrain login --device   RFC 8628 device-code sign-in (SSH, headless, containers).
  aibrain login --no-browser
                           print the URL; paste the redirected URL (or code) back here.
  aibrain login --insecure-storage
                           0600 plaintext file instead of a keychain (loud warning).
  AIBRAIN_TOKEN=aib_pat_...   headless: a workspace-bound personal access token (CI, containers).
  aibrain whoami           workspace, scopes, expiry (--online asks the server).
  aibrain logout           revoke the grant and delete local credentials.

A login binds ONE workspace (chosen on the consent screen). Tokens are never printed or logged.`,
  json: `JSON output (--json)
  stdout (success / pending approval):
    { "schemaVersion": 1, "ok": true, "command": "search", "status": "ok", "exitCode": 0,
      "workspaceId": "...", "operationId": "...", "approval": { "approvalId": "...", "reviewUrl": "..." },
      "data": { ... } }
  stderr (failure): same envelope with "ok": false and "error": { code, message, hint?, traceId? }
  "status" is one of: ok | error | usage | auth_required | policy_denied | pending_approval.
  schemaVersion changes only on breaking changes.`,
  idempotency: `Idempotency
  Every proposal prints an operationId (UUID) and sends it as the idempotency key.
  After a timeout, repeat the SAME command with --operation-id <that id>: the server returns the
  original outcome instead of creating a duplicate. Never reuse an id for a different change.`,
  environment: `Environment
  AIBRAIN_TOKEN        workspace-bound PAT (aib_pat_...) for headless use
  AIBRAIN_API_URL      API origin (default https://api.aibrainplatform.com)
  AIBRAIN_WORKSPACE    workspace UUID override
  AIBRAIN_CONFIG_DIR   config directory (default ~/.config/aibrain)
  AIBRAIN_INSECURE_STORAGE=1   same as login --insecure-storage`,
};

export function overviewHelp(version: string): string {
  const lines = [
    `aibrain ${version} - AI Brain from the shell`,
    '',
    'Usage: aibrain <command> [options]      (add --json for machine output)',
    '',
  ];
  for (const group of COMMAND_GROUPS) {
    lines.push(`${group.title}:`);
    for (const path of group.paths) {
      const spec = COMMANDS.find((s) => pathOf(s) === path);
      if (spec) {
        lines.push(`  ${path.padEnd(20)} ${spec.summary}`);
      }
    }
    lines.push('');
  }
  lines.push(
    'More: aibrain <command> --help | aibrain help auth | exit-codes | json | idempotency | environment',
    '',
    EXIT_CODES_TEXT,
  );
  return `${lines.join('\n')}\n`;
}

export function groupHelp(words: string[]): string {
  const prefix = words.join(' ');
  const specs = COMMANDS.filter((spec) => pathOf(spec).startsWith(`${prefix} `));
  const lines = [`Usage: aibrain ${prefix} <subcommand>`, ''];
  for (const spec of specs) {
    lines.push(`  ${spec.path.slice(words.length).join(' ').padEnd(16)} ${spec.summary}`);
  }
  lines.push('', `Run \`aibrain ${prefix} <subcommand> --help\` for details.`);
  return `${lines.join('\n')}\n`;
}

export function commandHelp(spec: CommandSpec): string {
  const lines = [`aibrain ${spec.usage}`, '', wrap(spec.summary, '')];
  if (spec.tool) {
    lines.push('', `Mirrors the curated tool \`${spec.tool}\`.`);
  }
  if (spec.positionals?.length) {
    lines.push('', 'Arguments:');
    for (const p of spec.positionals) {
      lines.push(
        `  ${`<${p.name}>`.padEnd(22)} ${p.description}${p.required ? '' : ' (optional)'}`,
      );
    }
  }
  const optionLines = Object.entries(spec.options).map(([name, option]) => {
    const flag = `--${name}${option.type === 'string' ? ` <${option.valueName ?? 'value'}>` : ''}`;
    return `  ${flag.padEnd(26)} ${option.description}`;
  });
  if (optionLines.length > 0) {
    lines.push('', 'Options:', ...optionLines);
  }
  lines.push('', 'Global options:');
  for (const [name, option] of Object.entries(GLOBAL_OPTIONS)) {
    const flag = `--${name}${option.type === 'string' ? ` <${option.valueName ?? 'value'}>` : ''}`;
    lines.push(`  ${flag.padEnd(26)} ${option.description}`);
  }
  if (spec.details) {
    lines.push('', wrap(spec.details, ''));
  }
  if (spec.mutates) {
    lines.push(
      '',
      'This may be parked for human approval: exit 5 means "proposed, NOT applied". Use the printed',
      'operationId (or --operation-id) to retry safely.',
    );
  }
  if (spec.examples.length > 0) {
    lines.push('', 'Examples:', ...spec.examples.map((example) => `  ${example}`));
  }
  return `${lines.join('\n')}\n`;
}

export function helpFor(topic: string[], version: string): string | undefined {
  if (topic.length === 0) {
    return overviewHelp(version);
  }
  const key = topic.join(' ');
  const spec = COMMANDS.find((s) => pathOf(s) === key);
  if (spec) {
    return commandHelp(spec);
  }
  if (TOPICS[key]) {
    return `${TOPICS[key]}\n`;
  }
  if (hasPrefix(topic)) {
    return groupHelp(topic);
  }
  return undefined;
}
