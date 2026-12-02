import { CliError, ExitCode } from '../errors.ts';

export type TokenResponse = {
  accessToken: string;
  refreshToken: string;
  /** Seconds. */
  expiresIn: number;
  scopes: string[];
  resource: string | undefined;
};

/** An RFC 6749 error response from the token or revocation endpoint. */
export class OAuthEndpointError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    description: string,
  ) {
    super(description);
    this.name = 'OAuthEndpointError';
  }
}

async function postForm(
  fetchFn: typeof fetch,
  url: string,
  params: Record<string, string | undefined>,
): Promise<Response> {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      body.set(key, value);
    }
  }
  try {
    return await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
  } catch (error) {
    throw new CliError(
      ExitCode.error,
      'network_error',
      `Could not reach ${url}: ${(error as Error).message}`,
      {
        hint: 'Check your network connection and --api-url.',
      },
    );
  }
}

async function parseTokenResponse(response: Response): Promise<TokenResponse> {
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Non-JSON body: fall through to a generic error below.
  }
  if (!response.ok) {
    throw new OAuthEndpointError(
      response.status,
      typeof json.error === 'string' ? json.error : 'server_error',
      typeof json.error_description === 'string'
        ? json.error_description
        : `Token endpoint returned HTTP ${response.status}`,
    );
  }
  const accessToken = json.access_token;
  const refreshToken = json.refresh_token;
  const expiresIn = json.expires_in;
  if (
    typeof accessToken !== 'string' ||
    typeof refreshToken !== 'string' ||
    typeof expiresIn !== 'number'
  ) {
    throw new CliError(
      ExitCode.error,
      'oauth_token_invalid',
      'The token endpoint returned an unexpected response.',
    );
  }
  return {
    accessToken,
    refreshToken,
    expiresIn,
    scopes: typeof json.scope === 'string' ? json.scope.split(/\s+/).filter(Boolean) : [],
    resource: typeof json.resource === 'string' ? json.resource : undefined,
  };
}

export async function exchangeCode(
  fetchFn: typeof fetch,
  tokenEndpoint: string,
  input: {
    code: string;
    redirectUri: string;
    clientId: string;
    verifier: string;
    resource: string;
  },
): Promise<TokenResponse> {
  const response = await postForm(fetchFn, tokenEndpoint, {
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.verifier,
    resource: input.resource,
  });
  return parseTokenResponse(response);
}

export async function exchangeDeviceCode(
  fetchFn: typeof fetch,
  tokenEndpoint: string,
  input: {
    deviceCode: string;
    clientId: string;
    resource: string;
  },
): Promise<TokenResponse> {
  const response = await postForm(fetchFn, tokenEndpoint, {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: input.deviceCode,
    client_id: input.clientId,
    resource: input.resource,
  });
  return parseTokenResponse(response);
}

export async function refreshTokens(
  fetchFn: typeof fetch,
  tokenEndpoint: string,
  input: { refreshToken: string; clientId: string; resource: string },
): Promise<TokenResponse> {
  const response = await postForm(fetchFn, tokenEndpoint, {
    grant_type: 'refresh_token',
    refresh_token: input.refreshToken,
    client_id: input.clientId,
    resource: input.resource,
  });
  return parseTokenResponse(response);
}

/** RFC 7009. Revoking the refresh token revokes the whole grant. Never throws on HTTP errors. */
export async function revokeToken(
  fetchFn: typeof fetch,
  revocationEndpoint: string,
  input: { token: string; clientId: string },
): Promise<boolean> {
  try {
    const response = await postForm(fetchFn, revocationEndpoint, {
      token: input.token,
      client_id: input.clientId,
    });
    return response.ok;
  } catch {
    return false;
  }
}
