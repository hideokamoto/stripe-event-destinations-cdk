import { createHmac, timingSafeEqual } from 'node:crypto';

export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

export type StripeSignatureVerificationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | 'missing_header'
        | 'malformed_header'
        | 'missing_secret'
        | 'no_v1_signature'
        | 'signature_mismatch'
        | 'timestamp_outside_tolerance';
    };

export function verifyStripeSignature(input: {
  readonly payload: string | Uint8Array;
  readonly header: unknown;
  readonly secret: string;
  readonly toleranceSeconds?: number | undefined;
  readonly nowSeconds?: number | undefined;
}): StripeSignatureVerificationResult {
  if (input.secret.trim().length === 0) {
    return { ok: false, reason: 'missing_secret' };
  }
  if (typeof input.header !== 'string' || input.header.trim().length === 0) {
    return { ok: false, reason: 'missing_header' };
  }

  const parsed = parseStripeSignatureHeader(input.header);
  if (parsed.timestamp === undefined) {
    return { ok: false, reason: 'malformed_header' };
  }
  if (parsed.signatures.length === 0) {
    return { ok: false, reason: 'no_v1_signature' };
  }

  const payloadBytes =
    typeof input.payload === 'string'
      ? Buffer.from(input.payload, 'utf8')
      : Buffer.from(input.payload);
  const signedPayload = Buffer.concat([Buffer.from(`${parsed.timestamp}.`, 'utf8'), payloadBytes]);
  const expectedSignature = createHmac('sha256', input.secret).update(signedPayload).digest('hex');

  if (!parsed.signatures.some((signature) => signaturesEqual(expectedSignature, signature))) {
    return { ok: false, reason: 'signature_mismatch' };
  }

  const toleranceSeconds = input.toleranceSeconds ?? STRIPE_SIGNATURE_TOLERANCE_SECONDS;
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (toleranceSeconds > 0 && nowSeconds - parsed.timestamp > toleranceSeconds) {
    return { ok: false, reason: 'timestamp_outside_tolerance' };
  }

  return { ok: true };
}

function parseStripeSignatureHeader(header: string): {
  readonly timestamp: number | undefined;
  readonly signatures: string[];
} {
  let timestamp: number | undefined;
  const signatures: string[] = [];

  for (const entry of header.split(',')) {
    const separatorIndex = entry.indexOf('=');
    if (separatorIndex <= 0) continue;

    const key = entry.slice(0, separatorIndex).trim();
    const value = entry.slice(separatorIndex + 1).trim();
    if (key === 't' && /^\d+$/.test(value)) {
      timestamp = Number.parseInt(value, 10);
    }
    if (key === 'v1') {
      signatures.push(value);
    }
  }

  return { timestamp, signatures };
}

function signaturesEqual(expected: string, received: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(received)) return false;
  const expectedBuffer = Buffer.from(expected, 'hex');
  const receivedBuffer = Buffer.from(received, 'hex');
  return (
    expectedBuffer.length === receivedBuffer.length &&
    timingSafeEqual(expectedBuffer, receivedBuffer)
  );
}
