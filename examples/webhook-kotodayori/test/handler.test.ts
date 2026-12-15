import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { createStripeVerifier, type Verifier } from '@kotodayori/stripe';
import type { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import { createKotodayoriWebhookHandler, createMultiSecretVerifier } from '../src/handler';

const timestamp = 1_700_000_000;
const secret = 'whsec_test_secret';
const payload = JSON.stringify({
  id: 'evt_test',
  object: 'event',
  api_version: '2020-08-27',
  created: timestamp,
  data: {
    object: {
      id: 'cus_test',
      object: 'customer',
    },
  },
  livemode: false,
  pending_webhooks: 0,
  request: {
    id: 'req_test',
    idempotency_key: null,
  },
  type: 'customer.created',
});

function signedHeader(
  body: string,
  signingSecret: string,
  at = Math.floor(Date.now() / 1000),
): string {
  const signature = createHmac('sha256', signingSecret).update(`${at}.${body}`).digest('hex');
  return `t=${at},v1=${signature}`;
}

function functionUrlEvent(body: string, header: string): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: '/',
    rawQueryString: '',
    headers: {
      'stripe-signature': header,
    },
    requestContext: {
      accountId: '123456789012',
      apiId: 'lambda-url',
      domainName: 'example.lambda-url.local',
      domainPrefix: 'example',
      http: {
        method: 'POST',
        path: '/',
        protocol: 'HTTP/1.1',
        sourceIp: '127.0.0.1',
        userAgent: 'Stripe/1.0',
      },
      requestId: 'request_test',
      routeKey: '$default',
      stage: '$default',
      time: '14/Nov/2023:00:00:00 +0000',
      timeEpoch: timestamp * 1000,
    },
    body,
    isBase64Encoded: false,
  };
}

const lambdaContext: Context = {
  callbackWaitsForEmptyEventLoop: false,
  functionName: 'stripe-webhook-test',
  functionVersion: '$LATEST',
  invokedFunctionArn: 'arn:aws:lambda:ap-northeast-1:123456789012:function:stripe-webhook-test',
  memoryLimitInMB: '128',
  awsRequestId: 'aws_request_test',
  logGroupName: '/aws/lambda/stripe-webhook-test',
  logStreamName: '2023/11/14/[$LATEST]test',
  getRemainingTimeInMillis: () => 3000,
  done: () => undefined,
  fail: () => undefined,
  succeed: () => undefined,
};

function stripeVerifierFactory(): (signingSecret: string) => Verifier<Stripe.Event> {
  const stripe = new Stripe('verification-only');
  return (signingSecret) => createStripeVerifier(stripe, signingSecret);
}

describe('createMultiSecretVerifier', () => {
  it('accepts an event signed by a newer secret while an old secret remains', async () => {
    const verifier = createMultiSecretVerifier({
      listSecrets: async () => ['whsec_old_secret', secret],
      createVerifier: stripeVerifierFactory(),
    });

    const result = await verifier(payload, {
      'stripe-signature': signedHeader(payload, secret),
    });

    expect(result.event.id).toBe('evt_test');
    expect(result.event.type).toBe('customer.created');
  });

  it('does not try later secrets after a verifier runtime error', async () => {
    const runtimeError = new Error('crypto runtime unavailable');
    const attemptedSecrets: string[] = [];
    const verifier = createMultiSecretVerifier({
      listSecrets: async () => ['whsec_first', 'whsec_second'],
      createVerifier: (signingSecret) => async () => {
        attemptedSecrets.push(signingSecret);
        throw runtimeError;
      },
    });

    await expect(
      verifier(payload, { 'stripe-signature': signedHeader(payload, 'whsec_first') }),
    ).rejects.toBe(runtimeError);
    expect(attemptedSecrets).toEqual(['whsec_first']);
  });
});

describe('createKotodayoriWebhookHandler', () => {
  it('returns 200 for a valid signed customer.created event without exposing the secret', async () => {
    const handler = createKotodayoriWebhookHandler({
      listSecrets: async () => [secret],
      createVerifier: stripeVerifierFactory(),
    });

    const response = await handler(
      functionUrlEvent(payload, signedHeader(payload, secret)),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(JSON.stringify({ received: true }));
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it('returns 400 for a modified raw body without exposing the secret', async () => {
    const handler = createKotodayoriWebhookHandler({
      listSecrets: async () => [secret],
      createVerifier: stripeVerifierFactory(),
    });

    const response = await handler(
      functionUrlEvent(`${payload} `, signedHeader(payload, secret)),
      lambdaContext,
    );

    expect(response.statusCode).toBe(400);
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it('does not write the raw payload or signature header to logs when verification fails', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handler = createKotodayoriWebhookHandler({
      listSecrets: async () => [secret],
      createVerifier: stripeVerifierFactory(),
    });
    const header = signedHeader(payload, secret);

    try {
      const response = await handler(functionUrlEvent(`${payload} `, header), lambdaContext);

      expect(response.statusCode).toBe(400);
      const writtenLogs = errorLog.mock.calls
        .map((args) =>
          args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 5 }))).join(' '),
        )
        .join('\n');
      expect(writtenLogs).not.toContain(payload);
      expect(writtenLogs).not.toContain(header);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('verifies the exact bytes of a base64 encoded body', async () => {
    const handler = createKotodayoriWebhookHandler({
      listSecrets: async () => [secret],
      createVerifier: stripeVerifierFactory(),
    });
    const event = functionUrlEvent(payload, signedHeader(payload, secret));
    const base64Event: APIGatewayProxyEventV2 = {
      ...event,
      body: Buffer.from(payload, 'utf8').toString('base64'),
      isBase64Encoded: true,
    };

    const response = await handler(base64Event, lambdaContext);

    expect(response.statusCode).toBe(200);
  });

  it('uses the raw body rather than a normalized JSON serialization', async () => {
    const prettyPayload = JSON.stringify(JSON.parse(payload), null, 2);
    const handler = createKotodayoriWebhookHandler({
      listSecrets: async () => [secret],
      createVerifier: stripeVerifierFactory(),
    });

    const response = await handler(
      functionUrlEvent(prettyPayload, signedHeader(prettyPayload, secret)),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
  });
});
