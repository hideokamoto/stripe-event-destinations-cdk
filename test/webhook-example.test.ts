import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createWebhookHandler } from '../examples/webhook/src/handler';
import { verifyStripeSignature } from '../examples/webhook/src/stripe-signature';

const payload = '{"id":"evt_test","object":"v2.core.event","type":"customer.created"}';
const secret = 'whsec_test_secret';
const timestamp = 1_700_000_000;
const fixedSignature = 'c708cec3e48ed04c7e3b34ac1c3ea084eba235be2fd3745a23b192f19a380938';
const fixedHeader = `t=${timestamp},v1=${fixedSignature}`;

function signedHeader(body: string, signingSecret: string, at = timestamp): string {
  const signature = createHmac('sha256', signingSecret).update(`${at}.${body}`).digest('hex');
  return `t=${at},v1=${signature}`;
}

function functionUrlEvent(body: string, header: string) {
  return {
    headers: {
      'stripe-signature': header,
    },
    body,
    isBase64Encoded: false,
  };
}

describe('verifyStripeSignature', () => {
  it('accepts the documented v1 HMAC shape over timestamp dot raw body', () => {
    expect(
      verifyStripeSignature({
        payload,
        header: fixedHeader,
        secret,
        nowSeconds: timestamp + 1,
      }),
    ).toEqual({ ok: true });
  });

  it('ignores unsigned debug metadata and unknown entries', () => {
    expect(
      verifyStripeSignature({
        payload,
        header: `secret=whsec_not_used,${fixedHeader},destination=ed_test,payload=abcdef`,
        secret,
        nowSeconds: timestamp + 1,
      }),
    ).toEqual({ ok: true });
  });

  it('accepts any matching v1 entry', () => {
    expect(
      verifyStripeSignature({
        payload,
        header: `t=${timestamp},v1=deadbeef,v1=${fixedSignature}`,
        secret,
        nowSeconds: timestamp + 1,
      }),
    ).toEqual({ ok: true });
  });

  it('rejects a modified raw body', () => {
    expect(
      verifyStripeSignature({
        payload: `${payload} `,
        header: fixedHeader,
        secret,
        nowSeconds: timestamp + 1,
      }).ok,
    ).toBe(false);
  });

  it('rejects timestamps outside the tolerance', () => {
    expect(
      verifyStripeSignature({
        payload,
        header: fixedHeader,
        secret,
        nowSeconds: timestamp + 301,
      }),
    ).toMatchObject({ ok: false, reason: 'timestamp_outside_tolerance' });
  });

  it('rejects missing signatures', () => {
    expect(
      verifyStripeSignature({
        payload,
        header: `t=${timestamp}`,
        secret,
        nowSeconds: timestamp + 1,
      }),
    ).toMatchObject({ ok: false, reason: 'no_v1_signature' });
  });
});

describe('createWebhookHandler', () => {
  it('returns 200 for a valid signed event and does not expose the secret', async () => {
    const handler = createWebhookHandler({
      listSecrets: async () => [secret],
      nowSeconds: () => timestamp + 1,
    });

    const response = await handler(functionUrlEvent(payload, fixedHeader));

    expect(response.statusCode).toBe(200);
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it('returns 400 for an invalid signature without exposing the secret', async () => {
    const handler = createWebhookHandler({
      listSecrets: async () => [secret],
      nowSeconds: () => timestamp + 1,
    });

    const response = await handler(functionUrlEvent(`${payload} `, fixedHeader));

    expect(response.statusCode).toBe(400);
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it('verifies the exact bytes of a base64 encoded body', async () => {
    const handler = createWebhookHandler({
      listSecrets: async () => [secret],
      nowSeconds: () => timestamp + 1,
    });

    const response = await handler({
      headers: { 'Stripe-Signature': fixedHeader },
      body: Buffer.from(payload, 'utf8').toString('base64'),
      isBase64Encoded: true,
    });

    expect(response.statusCode).toBe(200);
  });

  it('accepts a secret rotation while old and new destination secrets coexist', async () => {
    const handler = createWebhookHandler({
      listSecrets: async () => ['whsec_old_secret', secret],
      nowSeconds: () => timestamp + 1,
    });

    const response = await handler(functionUrlEvent(payload, fixedHeader));

    expect(response.statusCode).toBe(200);
  });

  it('uses the raw body rather than a normalized JSON serialization', async () => {
    const prettyPayload = JSON.stringify(JSON.parse(payload), null, 2);
    const handler = createWebhookHandler({
      listSecrets: async () => [secret],
      nowSeconds: () => timestamp + 1,
    });

    const response = await handler(
      functionUrlEvent(prettyPayload, signedHeader(prettyPayload, secret)),
    );

    expect(response.statusCode).toBe(200);
  });
});
