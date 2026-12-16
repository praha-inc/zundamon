import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';

const ID_TOKEN_LIFETIME = '5m';

const ACCESS_TOKEN_LIFETIME = '3600s';

// 期限切れ間際のトークンで呼び出さないように、残りが5分を切ったら取り直す
const REFRESH_MARGIN_MILLISECONDS = 5 * 60 * 1000;

const StsTokenResponseSchema = z.object({
  access_token: z.string(),
});

const GenerateAccessTokenResponseSchema = z.object({
  accessToken: z.string(),
  expireTime: z.string(),
});

export type GoogleWorkloadIdentity = {
  // projects/<プロジェクト番号>/locations/global/workloadIdentityPools/<プールID>/providers/<プロバイダID>
  workloadIdentityProvider: string;
  serviceAccountEmail: string;
  issuer: string;
  subject: string;
  keyId: string;
  // PKCS#8のPEM
  privateKey: string;
};

type CachedToken = {
  key: string;
  token: string;
  expiresAt: number;
};

// 同じisolateで続けて質問を受けた時に毎回交換しなくて済むように、アクセストークンを使い回す
let cachedToken: CachedToken | undefined;

const fetchJson = async (url: string, init: RequestInit): Promise<unknown> => {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Request to ${url} failed with status ${response.status}: ${body.slice(0, 500)}`);
  }
  return await response.json();
};

const createIdToken = async (identity: GoogleWorkloadIdentity): Promise<string> => {
  // シークレットに改行を\nと書いて登録した場合も読めるようにする
  const privateKey = await importPKCS8(identity.privateKey.replaceAll(String.raw`\n`, '\n'), 'RS256');

  return await new SignJWT()
    .setProtectedHeader({ alg: 'RS256', kid: identity.keyId, typ: 'JWT' })
    .setIssuer(identity.issuer)
    .setSubject(identity.subject)
    .setAudience(`https://iam.googleapis.com/${identity.workloadIdentityProvider}`)
    .setIssuedAt()
    .setExpirationTime(ID_TOKEN_LIFETIME)
    .sign(privateKey);
};

const exchangeIdToken = async (identity: GoogleWorkloadIdentity, idToken: string): Promise<string> => {
  const json = await fetchJson('https://sts.googleapis.com/v1/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      audience: `//iam.googleapis.com/${identity.workloadIdentityProvider}`,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      subject_token: idToken,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    }),
  });

  return StsTokenResponseSchema.parse(json).access_token;
};

const impersonateServiceAccount = async (
  identity: GoogleWorkloadIdentity,
  federatedToken: string,
  scope: string,
): Promise<{ token: string; expiresAt: number }> => {
  const email = encodeURIComponent(identity.serviceAccountEmail);
  const json = await fetchJson(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${email}:generateAccessToken`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${federatedToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      scope: [scope],
      lifetime: ACCESS_TOKEN_LIFETIME,
    }),
  });

  const response = GenerateAccessTokenResponseSchema.parse(json);
  return {
    token: response.accessToken,
    expiresAt: Date.parse(response.expireTime),
  };
};

export const getGoogleAccessToken = async (identity: GoogleWorkloadIdentity, scope: string): Promise<string> => {
  const key = `${identity.serviceAccountEmail} ${scope}`;
  if (cachedToken?.key === key && Date.now() < cachedToken.expiresAt - REFRESH_MARGIN_MILLISECONDS) {
    return cachedToken.token;
  }

  const idToken = await createIdToken(identity);
  const federatedToken = await exchangeIdToken(identity, idToken);
  const { token, expiresAt } = await impersonateServiceAccount(identity, federatedToken, scope);

  cachedToken = { key, token, expiresAt };
  return token;
};

export const clearGoogleAccessTokenCache = (): void => {
  cachedToken = undefined;
};
