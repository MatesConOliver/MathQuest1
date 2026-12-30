import crypto from 'node:crypto';
import { GM_EMAIL, isGmEmail } from '@/lib/explanations';

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

interface CertCache {
  certs: Record<string, string>;
  expiresAtMs: number;
}

let cachedCerts: CertCache | null = null;

export interface VerifiedFirebaseToken {
  uid: string;
  email: string | null;
  emailVerified: boolean;
}

export type GmAuthCheckResult =
  | { ok: true; token: VerifiedFirebaseToken }
  | { ok: false; status: 401 | 403 | 500; error: string };

interface VerifyTokenOptions {
  projectId?: string;
  nowSec?: number;
  getCerts?: () => Promise<Record<string, string>>;
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 300;
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match) return 300;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) : 300;
}

async function fetchGooglePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedCerts && now < cachedCerts.expiresAtMs) {
    return cachedCerts.certs;
  }

  const res = await fetch(GOOGLE_CERTS_URL, {
    method: 'GET',
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error('Could not retrieve Firebase signing certificates.');
  }
  const certs = (await res.json()) as Record<string, string>;
  const maxAgeSec = parseMaxAgeSeconds(res.headers.get('cache-control'));
  cachedCerts = {
    certs,
    expiresAtMs: now + maxAgeSec * 1000,
  };
  return certs;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const raw = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(raw) as T;
}

/**
 * Verifies a Firebase Auth ID token using Google's official X.509 certificates
 * (RS256 signature + `exp`, `iat`, `aud`, `iss`, and `sub` claims).
 * No external service account secret is required — only the Firebase project ID.
 */
export async function verifyFirebaseIdToken(
  idToken: string,
  options?: VerifyTokenOptions
): Promise<VerifiedFirebaseToken> {
  const projectId = (
    options?.projectId ??
    process.env.FIREBASE_PROJECT_ID ??
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ??
    ''
  ).trim();

  if (!projectId) {
    throw new ConfigMissingError('Server Firebase project ID is not configured.');
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed token.');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Unsupported token header.');
  }

  const certs = await (options?.getCerts ?? fetchGooglePublicCerts)();
  const certPem = certs[header.kid];
  if (!certPem) {
    throw new Error('Unknown token signing key.');
  }

  const signedContent = `${headerB64}.${payloadB64}`;
  const signature = Buffer.from(signatureB64, 'base64url');
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(signedContent);
  verifier.end();
  const isSignatureValid = verifier.verify(certPem, signature);
  if (!isSignatureValid) {
    throw new Error('Invalid token signature.');
  }

  const payload = decodeBase64UrlJson<{
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    auth_time?: number;
    email?: string;
    email_verified?: boolean;
  }>(payloadB64);

  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const clockSkewSec = 30;
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;

  if (payload.aud !== projectId) {
    throw new Error('Invalid token audience.');
  }
  if (payload.iss !== expectedIssuer) {
    throw new Error('Invalid token issuer.');
  }
  if (typeof payload.sub !== 'string' || payload.sub.trim().length === 0 || payload.sub.length > 128) {
    throw new Error('Invalid token subject.');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec - clockSkewSec) {
    throw new Error('Token expired.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + clockSkewSec) {
    throw new Error('Invalid token issued-at time.');
  }
  if (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + clockSkewSec) {
    throw new Error('Invalid token auth time.');
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : null,
    emailVerified: payload.email_verified === true,
  };
}

export class ConfigMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigMissingError';
  }
}

export function extractBearerToken(authorizationHeader: string | null | undefined): string | null {
  if (!authorizationHeader || typeof authorizationHeader !== 'string') return null;
  const match = authorizationHeader.match(/^Bearer\s+(\S+)$/i);
  return match && match[1] ? match[1] : null;
}

/**
 * Authorizes a request strictly for the verified GM Firebase Auth account.
 * Never reads role, email, or uid from request body.
 */
export async function verifyGmAuthorization(
  authorizationHeader: string | null | undefined,
  options?: VerifyTokenOptions
): Promise<GmAuthCheckResult> {
  const token = extractBearerToken(authorizationHeader);
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: 'Authentication required.',
    };
  }

  try {
    const verified = await verifyFirebaseIdToken(token, options);
    if (isGmEmail(verified.email) && !verified.emailVerified) {
      return { ok: false, status: 403, error: 'Verify your GM email in Firebase, then sign in again.' };
    }
    if (!isGmEmail(verified.email)) {
      return {
        ok: false,
        status: 403,
        error: 'GM permissions required.',
      };
    }
    return { ok: true, token: verified };
  } catch (err) {
    if (err instanceof ConfigMissingError) {
      return {
        ok: false,
        status: 500,
        error: 'Server authentication configuration is missing.',
      };
    }
    return {
      ok: false,
      status: 401,
      error: 'Invalid or expired authentication token.',
    };
  }
}

export { GM_EMAIL };
