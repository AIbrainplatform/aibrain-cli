import {
  commandHelp,
  groupHelp,
  helpFor,
  overviewHelp,
  parseCommandArgs,
  routeArgv,
} from './args.ts';
import type { CommandSpec, RunEnv } from './commands/types.ts';
import { stringOpt } from './commands/types.ts';
import { ConfigStore, configDir, resolveApiUrl } from './config.ts';
import type { CliContext } from './context.ts';
import { CredentialVault } from './credentials/vault.ts';
import { CliError, ExitCode, type ExitCodeValue, usageError } from './errors.ts';
import { MeshClient } from './http.ts';
import {
  type CommandResult,
  errorEnvelope,
  renderHumanError,
  renderHumanSuccess,
  renderJson,
  successEnvelope,
} from './output.ts';
import { openSession } from './session.ts';
import { createWorkspaceResolver } from './workspace.ts';

function toCliError(error: unknown): CliError {
  if (error instanceof CliError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return new CliError(ExitCode.error, 'internal_error', `Unexpected failure: ${message}`, {
    hint: 'Re-run with the same arguments; if it persists, report it with the command (never paste tokens).',
  });
}

async function buildEnv(
  ctx: CliContext,
  spec: CommandSpec,
  args: RunEnv['args'],
  json: boolean,
): Promise<RunEnv> {
  const config = new ConfigStore(configDir(ctx));
  const vault = new CredentialVault(ctx, config);
  let apiUrl: string;
  try {
    apiUrl = (await resolveApiUrl(ctx, await config.read(), stringOpt(args, 'api-url'))).apiUrl;
  } catch (error) {
    throw usageError(
      error instanceof Error ? error.message : 'Invalid API URL',
      'Use an https:// origin (http only for loopback).',
    );
  }
  const log = (line: string) => {
    ctx.stderr.write(`${line}\n`);
  };
  const env: RunEnv = {
    ctx,
    args,
    json,
    config,
    vault,
    apiUrl,
    log,
    resolveWorkspace: async () => {
      throw new CliError(
        ExitCode.error,
        'no_workspace_context',
        'This command does not use a workspace.',
      );
    },
  };
  const wantsClient =
    spec.auth === 'required' || (spec.auth === 'optional' && args.values.online === true);
  if (wantsClient) {
    const session = await openSession(ctx, { apiUrl, config, vault });
    const client = new MeshClient(ctx, session);
    env.session = session;
    env.client = client;
    env.resolveWorkspace = createWorkspaceResolver({
      flag: stringOpt(args, 'workspace'),
      env: ctx.env,
      config,
      vault,
      apiUrl,
      session,
      client,
    });
  }
  return env;
}

function emitError(
  ctx: CliContext,
  command: string,
  error: CliError,
  json: boolean,
): ExitCodeValue {
  ctx.stderr.write(json ? renderJson(errorEnvelope(command, error)) : renderHumanError(error));
  return error.exitCode;
}

/** Runs the CLI. Never calls `process.exit`: returns the exit code. */
export async function runCli(argv: readonly string[], ctx: CliContext): Promise<ExitCodeValue> {
  // `--json` is honoured even when the rest of the arguments are malformed.
  const json = argv.includes('--json');
  let commandName = 'aibrain';
  try {
    const route = routeArgv(argv);
    switch (route.kind) {
      case 'version':
        ctx.stdout.write(`${ctx.version}\n`);
        return ExitCode.ok;
      case 'help': {
        const text = helpFor(route.topic, ctx.version);
        if (text === undefined) {
          throw usageError(
            `Unknown help topic: ${route.topic.join(' ')}.`,
            'Run `aibrain help` for the overview.',
          );
        }
        ctx.stdout.write(text);
        return ExitCode.ok;
      }
      case 'none':
        ctx.stderr.write(overviewHelp(ctx.version));
        return ExitCode.usage;
      case 'group':
        ctx.stderr.write(groupHelp(route.words));
        return ExitCode.usage;
      case 'unknown':
        commandName = route.words.join(' ');
        throw usageError(
          `Unknown command: ${route.words.join(' ')}.`,
          'Run `aibrain help` for the command list.',
        );
      case 'command': {
        const { spec } = route;
        commandName = spec.path.join(' ');
        const args = parseCommandArgs(spec, route.rest);
        if (args.values.help === true) {
          ctx.stdout.write(commandHelp(spec));
          return ExitCode.ok;
        }
        if (args.values.version === true) {
          ctx.stdout.write(`${ctx.version}\n`);
          return ExitCode.ok;
        }
        const env = await buildEnv(ctx, spec, args, json);
        const result: CommandResult = await spec.run(env);
        const envelope = successEnvelope(commandName, result);
        ctx.stdout.write(json ? renderJson(envelope) : renderHumanSuccess(result));
        return envelope.exitCode;
      }
    }
  } catch (error) {
    const cliError = toCliError(error);
    return emitError(ctx, commandName, cliError, json);
  }
}
