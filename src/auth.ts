import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const COOKIE_NAME = 'gmod_radio_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function signPayload(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) {
    return cookies;
  }

  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const name = part.slice(0, eq).trim();
    if (!name || Object.prototype.hasOwnProperty.call(cookies, name)) {
      continue;
    }
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }

  return cookies;
}

export class AdminAuth {
  private readonly adminPasswordHash: Buffer;

  constructor(
    private readonly adminPassword: string,
    private readonly sessionSecret: string,
  ) {
    this.adminPasswordHash = sha256(adminPassword);
  }

  isEnabled(): boolean {
    return this.adminPassword.length > 0;
  }

  verifyPassword(candidate: string): boolean {
    if (!this.isEnabled()) {
      return false;
    }
    if (typeof candidate !== 'string' || candidate.length === 0) {
      return false;
    }
    const candidateHash = sha256(candidate);
    return crypto.timingSafeEqual(this.adminPasswordHash, candidateHash);
  }

  createSessionCookie(isSecure = false): string {
    const exp = Date.now() + SESSION_TTL_MS;
    const payload = String(exp);
    const signature = signPayload(this.sessionSecret, payload);
    const parts = [
      `${COOKIE_NAME}=${payload}.${signature}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
    ];
    if (isSecure) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }

  clearSessionCookie(): string {
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  isAuthorized(req: IncomingMessage): boolean {
    if (!this.isEnabled()) {
      return true;
    }

    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (match && this.verifyPassword(match[1].trim())) {
        return true;
      }
    }

    const cookies = parseCookies(req.headers.cookie);
    const rawCookie = cookies[COOKIE_NAME];
    if (!rawCookie) {
      return false;
    }

    const dot = rawCookie.indexOf('.');
    if (dot <= 0 || dot === rawCookie.length - 1) {
      return false;
    }

    const payload = rawCookie.slice(0, dot);
    const signature = rawCookie.slice(dot + 1);

    if (!/^\d+$/.test(payload) || !/^[0-9a-f]+$/i.test(signature)) {
      return false;
    }

    const expected = signPayload(this.sessionSecret, payload);
    const expectedBuf = Buffer.from(expected, 'utf8');
    const providedBuf = Buffer.from(signature.toLowerCase(), 'utf8');
    if (expectedBuf.length !== providedBuf.length) {
      return false;
    }
    if (!crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      return false;
    }

    const exp = Number.parseInt(payload, 10);
    return Number.isFinite(exp) && exp > Date.now();
  }
}
