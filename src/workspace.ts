import { P } from './commands/mapping.ts';
import { isUuid } from './commands/shared.ts';
import type { ConfigStore } from './config.ts';
import type { CredentialVault } from './credentials/vault.ts';
import { CliError, ExitCode, usageError } from './errors.ts';
import type { MeshClient } from './http.ts';
import type { AuthSession } from './session.ts';

export type MeWorkspaces = {
  principalId?: string;
  workspaces: { id: string; name?: string; role?: string; orgState?: string }[];
};

const MAX_PROBES = 10;

/**
 * Credentials are single-workspace bound (D298) but the token response does not name the
 * workspace. Find it: one membership => that workspace; several => probe with a cheap read; the
 * server answers every other workspace with `workspace_mismatch`.
 */
export async function discoverBoundWorkspace(client: MeshClient): Promise<string> {
  const me = (await client.call<MeWorkspaces>(P.meWorkspaces.path, {})) ?? { workspaces: [] };
  const candidates = me.workspaces.map((w) => w.id).filter((id) => typeof id === 'string');
  if (candidates.length === 0) {
    throw new CliError(
      ExitCode.policyDenied,
      'no_workspace',
      'This account has no active workspace memberships.',
      {
        hint: 'Join or create a workspace in the AI Brain app.',
      },
    );
  }
  const only = candidates[0];
  if (candidates.length === 1 && only) {
    return only;
  }
  for (const workspaceId of candidates.slice(0, MAX_PROBES)) {
    try {
      await client.call(P.approvalsList.path, { workspaceId, limit: 1 });
      return workspaceId;
    } catch (error) {
      if (error instanceof CliError && error.code === 'workspace_mismatch') {
        continue;
      }
      throw error;
    }
  }
  throw usageError(
    'Could not determine which workspace this credential is bound to.',
    'Pass --workspace <id> (or set AIBRAIN_WORKSPACE).',
  );
}

export type WorkspaceResolverDeps = {
  flag: string | undefined;
  env: Record<string, string | undefined>;
  config: ConfigStore;
  vault: CredentialVault;
  apiUrl: string;
  session: AuthSession;
  client: MeshClient;
};

/** `--workspace` > `AIBRAIN_WORKSPACE` > stored binding > discovery (then cached for OAuth logins). */
export function createWorkspaceResolver(deps: WorkspaceResolverDeps): () => Promise<string> {
  let cached: string | undefined;
  return async () => {
    if (cached) {
      return cached;
    }
    const explicit = deps.flag ?? deps.env.AIBRAIN_WORKSPACE;
    if (explicit) {
      if (!isUuid(explicit)) {
        throw usageError(`Workspace id must be a UUID (got "${explicit}").`);
      }
      cached = explicit;
      return cached;
    }
    const stored =
      deps.session.boundWorkspaceId ??
      (await deps.config.read()).profiles[deps.apiUrl]?.workspaceId;
    if (deps.session.source === 'oauth' && stored) {
      cached = stored;
      return cached;
    }
    cached = await discoverBoundWorkspace(deps.client);
    if (deps.session.source === 'oauth' && deps.session.credential) {
      await deps.vault.update(deps.apiUrl, { ...deps.session.credential, workspaceId: cached });
      await deps.config.updateProfile(deps.apiUrl, { workspaceId: cached });
    }
    return cached;
  };
}
