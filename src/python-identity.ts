import { safeFetch } from './http.js';
import { githubIdentity, identityToken } from './npm-identity.js';
import { releaseError } from './release-io.js';
import { record } from './workspace-files.js';

// PyPI trusted publishing accepts GitHub Actions identities.
export const hasPythonIdentity = githubIdentity;

async function exchange(origin: string, endpoint: string, token?: string) {
  const request =
    token === undefined
      ? { method: 'GET' }
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token }),
        };
  const response = await safeFetch(new URL(`/_/oidc/${endpoint}`, origin), {
    ...request,
  });
  if (!response.ok) throw new Error();
  return response;
}

export async function withPythonToken(
  registry: string,
  env: NodeJS.ProcessEnv,
  upload: (token: string) => Promise<void>,
) {
  let token: string;
  try {
    const audience: unknown = await (
      await exchange(registry, 'audience')
    ).json();
    if (
      !record(audience) ||
      typeof audience.audience !== 'string' ||
      !audience.audience ||
      env.GITHUB_ACTIONS !== 'true'
    )
      throw new Error();
    const jwt = await identityToken(
      {
        GITHUB_ACTIONS: 'true',
        ACTIONS_ID_TOKEN_REQUEST_URL: env.ACTIONS_ID_TOKEN_REQUEST_URL,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      },
      audience.audience,
    );
    const result: unknown = await (
      await exchange(registry, 'mint-token', jwt)
    ).json();
    if (
      !record(result) ||
      typeof result.token !== 'string' ||
      !/^[!-~]+$/.test(result.token)
    )
      throw new Error();
    token = result.token;
  } catch {
    return releaseError(
      'Python trusted-publisher exchange failed. Check GitHub Actions identity permissions and PyPI publisher configuration.',
      'EWORKSPACEOIDC',
    );
  }
  try {
    await upload(token);
  } finally {
    try {
      await exchange(registry, 'burn-token', token);
    } catch {
      releaseError(
        'Could not revoke the temporary Python publishing token.',
        'EWORKSPACEOIDC',
      );
    }
  }
}
