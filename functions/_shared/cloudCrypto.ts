/**
 * Pure Web Crypto helpers for SpacePipe Public Cloud:
 *   - CSPRNG tokens, SHA-256 hex / PKCE S256
 *   - Timing-safe string comparison
 *   - HMAC-SHA256 webhook signing & ±5 minute replay verification
 *   - AWS SigV4 pre-signed R2 PUT URLs with exact Content-Length & Content-Type locked
 */

const textEncoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateRandomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function generateRandomToken(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function generateSlug(length = 12): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array> {
  const data = typeof input === 'string' ? textEncoder.encode(input) : input;
  const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

export async function sha256Base64Url(input: string): Promise<string> {
  return bytesToBase64Url(await sha256Bytes(input));
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSha256Raw(keyData: Uint8Array | string, message: string): Promise<Uint8Array> {
  const rawKey = typeof keyData === 'string' ? textEncoder.encode(keyData) : keyData;
  const keyBuf = rawKey.buffer.slice(rawKey.byteOffset, rawKey.byteOffset + rawKey.byteLength) as ArrayBuffer;
  const key = await crypto.subtle.importKey(
    'raw',
    keyBuf,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const msg = textEncoder.encode(message);
  const msgBuf = msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.byteLength) as ArrayBuffer;
  const sig = await crypto.subtle.sign('HMAC', key, msgBuf);
  return new Uint8Array(sig);
}

export async function signHmacSha256(
  secret: string,
  timestampSec: string | number,
  rawBody: string
): Promise<string> {
  const payload = `${String(timestampSec)}.${rawBody}`;
  return bytesToHex(await hmacSha256Raw(secret, payload));
}

export async function verifyHmacRequest(
  secret: string,
  timestampHeader: string | null,
  signatureHeader: string | null,
  rawBody: string,
  maxSkewSec = 300,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<{ ok: boolean; reason?: string }> {
  if (!secret || !secret.trim()) {
    return { ok: false, reason: 'missing_secret' };
  }
  if (!timestampHeader || !signatureHeader) {
    return { ok: false, reason: 'missing_headers' };
  }
  const rawTs = timestampHeader.trim();
  if (!/^\d+$/.test(rawTs)) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  const ts = Number(rawTs);
  if (!Number.isSafeInteger(ts) || ts <= 0) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  if (Math.abs(nowSec - ts) > maxSkewSec) {
    return { ok: false, reason: 'timestamp_expired' };
  }
  const provided = signatureHeader.trim().toLowerCase().replace(/^sha256=/, '');
  const expected = await signHmacSha256(secret, ts, rawBody);
  if (!timingSafeEqualStr(provided, expected)) {
    return { ok: false, reason: 'invalid_signature' };
  }
  return { ok: true };
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  };
}

export interface R2PresignedPutInput {
  endpoint: string;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  contentLength: number;
  contentType: string;
  expiresInSec?: number;
  now?: Date;
}

/**
 * Generates an AWS SigV4 pre-signed PUT URL for Cloudflare R2 with BOTH
 * `content-length` and `content-type` cryptographically locked into the signature.
 * A client cannot upload more/fewer bytes or a different MIME type than declared.
 */
export async function signR2PresignedPutUrl(input: R2PresignedPutInput): Promise<string> {
  const endpointUrl = new URL(input.endpoint.trim());
  if (endpointUrl.protocol !== 'https:') {
    throw new Error('R2 endpoint must use https://');
  }
  const expiresInSec = Math.min(Math.max(Math.floor(input.expiresInSec ?? 900), 60), 7200);
  const contentLength = Math.floor(input.contentLength);
  if (!Number.isFinite(contentLength) || contentLength <= 0) {
    throw new Error('contentLength must be a positive integer');
  }
  const contentType = input.contentType.trim().toLowerCase();
  if (!contentType || /[\r\n]/.test(contentType)) {
    throw new Error('contentType is required');
  }

  const host = endpointUrl.host;
  const cleanKey = input.key.replace(/^\/+/, '');
  if (!cleanKey) {
    throw new Error('R2 object key is required');
  }
  const cleanBucket = input.bucket.trim().replace(/^\/+|\/+$/g, '');
  const canonicalPath = `/${encodeRfc3986(cleanBucket)}/${cleanKey
    .split('/')
    .map(encodeRfc3986)
    .join('/')}`;

  const region = 'auto';
  const service = 's3';
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date());
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const signedHeaders = 'content-length;content-type;host';

  const queryParams: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${input.accessKeyId.trim()}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresInSec)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  queryParams.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalHeaders =
    `content-length:${contentLength}\n` +
    `content-type:${contentType}\n` +
    `host:${host}\n`;

  const canonicalRequest = [
    'PUT',
    canonicalPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = await hmacSha256Raw(`AWS4${input.secretAccessKey.trim()}`, dateStamp);
  const kRegion = await hmacSha256Raw(kDate, region);
  const kService = await hmacSha256Raw(kRegion, service);
  const kSigning = await hmacSha256Raw(kService, 'aws4_request');
  const signature = bytesToHex(await hmacSha256Raw(kSigning, stringToSign));

  return `${endpointUrl.origin}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
