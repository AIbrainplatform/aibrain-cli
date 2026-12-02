import { CliError, ExitCode } from '../errors.ts';

export type AuthorizationServerMetadata = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint: string;
  code_challenge_methods_supported?: string[];
  grant_types_supported?: string[];
  scopes_supported?: string[];
  /** RFC 8628 device authorization endpoint advertised by the AS. */
  device_authorization_endpoint?: string;
};

export type DiscoveredServer = {
  metadata: AuthorizationServerMetadata;
  /** RFC 8707 resource identifier for the CLI/API transport. */
  resource: string;
};

function isLoopback(hostname: string): boolean {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
}

/** Every endpoint the CLI will send credentials to must be https (or loopback http for local dev). */
export function assertSecureEndpoint(label: string, raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CliError(
      ExitCode.error,
      'oauth_metadata_invalid',
      `Authorization server metadata is missing ${label}.`,
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(
      ExitCode.error,
      'oauth_metadata_invalid',
      `Authorization server ${label} is not a URL.`,
    );
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new CliError(
      ExitCode.error,
      'oauth_metadata_insecure',
      `Authorization server ${label} must use https (got ${url.protocol}//${url.host}).`,
    );
  }
  return raw;
}

async function getJson(fetchFn: typeof fetch, url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchFn(url, { headers: { accept: 'application/json' } });
  } catch (error) {
    throw new CliError(
      ExitCode.error,
      'network_error',
      `Could not reach ${url}: ${(error as Error).message}`,
      {
        hint: 'Check --api-url / AIBRAIN_API_URL and your network connection.',
      },
    );
  }
  if (!response.ok) {
    throw new CliError(
      ExitCode.error,
      'oauth_discovery_failed',
      `OAuth discovery at ${url} returned HTTP ${response.status}.`,
      {
        hint: 'Is --api-url the AI Brain API origin? The server may not have external access enabled yet.',
      },
    );
  }
  try {
    return await response.json();
  } catch {
    throw new CliError(
      ExitCode.error,
      'oauth_metadata_invalid',
      `OAuth discovery at ${url} is not JSON.`,
    );
  }
}

/** RFC 8414 + RFC 9728 discovery against the API origin. */
export async function discoverServer(
  fetchFn: typeof fetch,
  apiUrl: string,
): Promise<DiscoveredServer> {
  const asm = (await getJson(
    fetchFn,
    `${apiUrl}/.well-known/oauth-authorization-server`,
  )) as Partial<AuthorizationServerMetadata>;
  const metadata: AuthorizationServerMetadata = {
    ...(asm as AuthorizationServerMetadata),
    issuer: assertSecureEndpoint('issuer', asm.issuer),
    authorization_endpoint: assertSecureEndpoint(
      'authorization_endpoint',
      asm.authorization_endpoint,
    ),
    token_endpoint: assertSecureEndpoint('token_endpoint', asm.token_endpoint),
    registration_endpoint: assertSecureEndpoint('registration_endpoint', asm.registration_endpoint),
    revocation_endpoint: assertSecureEndpoint('revocation_endpoint', asm.revocation_endpoint),
    ...(asm.device_authorization_endpoint !== undefined
      ? {
          device_authorization_endpoint: assertSecureEndpoint(
            'device_authorization_endpoint',
            asm.device_authorization_endpoint,
          ),
        }
      : {}),
  };
  if (!metadata.code_challenge_methods_supported?.includes('S256')) {
    throw new CliError(
      ExitCode.error,
      'oauth_pkce_unsupported',
      'The authorization server does not support PKCE S256.',
    );
  }
  let resource = metadata.issuer.replace(/\/+$/, '');
  try {
    const prm = (await getJson(fetchFn, `${apiUrl}/.well-known/oauth-protected-resource`)) as {
      resource?: unknown;
    };
    if (typeof prm.resource === 'string' && prm.resource.length > 0) {
      resource = prm.resource.replace(/\/+$/, '');
    }
  } catch {
    // Older servers: the issuer is the API resource (D298).
  }
  return { metadata, resource };
}
