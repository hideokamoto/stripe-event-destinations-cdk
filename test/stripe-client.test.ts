import { describe, expect, it, vi } from 'vitest';
import { StripeApiError, StripeV2EventDestinationClient } from '../src/provider/stripe-client';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const destination = {
  id: 'ed_test_1',
  object: 'v2.core.event_destination',
  type: 'webhook_endpoint',
  status: 'enabled',
  enabled_events: ['v1.billing.meter.error_report_triggered'],
  event_payload: 'thin',
  events_from: ['@self'],
  name: 'orders webhook',
  description: null,
  metadata: {},
  snapshot_api_version: null,
  webhook_endpoint: {
    url: 'https://example.com/webhook',
    signing_secret: 'whsec_test',
  },
  amazon_eventbridge: null,
};

describe('StripeV2EventDestinationClient', () => {
  it('creates destinations with Stripe v2 form encoding, auth, version, and idempotency key', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response(destination));
    const client = new StripeV2EventDestinationClient({
      apiKey: 'rk_test_secret',
      fetchImpl,
    });

    const result = await client.create(
      {
        enabled_events: ['v1.billing.meter.error_report_triggered'],
        event_payload: 'thin',
        name: 'orders webhook',
        type: 'webhook_endpoint',
        include: ['webhook_endpoint.signing_secret', 'webhook_endpoint.url'],
        webhook_endpoint: { url: 'https://example.com/webhook' },
      },
      'request-1',
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.stripe.com/v2/core/event_destinations');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from('rk_test_secret:').toString('base64')}`,
    );
    expect(headers['Stripe-Version']).toBe('2026-11-18.endive');
    expect(headers['Idempotency-Key']).toBe('request-1');
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({
      enabled_events: ['v1.billing.meter.error_report_triggered'],
      event_payload: 'thin',
      name: 'orders webhook',
      type: 'webhook_endpoint',
      include: ['webhook_endpoint.signing_secret', 'webhook_endpoint.url'],
      webhook_endpoint: { url: 'https://example.com/webhook' },
    });
    expect(result.webhook_endpoint?.signing_secret).toBe('whsec_test');
  });

  it('retrieves webhook destinations with the redacted URL included', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response(destination));
    const client = new StripeV2EventDestinationClient({ apiKey: 'rk_test_secret', fetchImpl });

    await client.retrieve('ed_test_1');

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      'https://api.stripe.com/v2/core/event_destinations/ed_test_1?include%5B0%5D=webhook_endpoint.url',
    );
    expect(init.method).toBe('GET');
  });

  it('returns undefined when retrieving a missing destination', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        response({ error: { code: 'resource_missing', message: 'missing' } }, 404),
      );
    const client = new StripeV2EventDestinationClient({ apiKey: 'rk_test_secret', fetchImpl });

    await expect(client.retrieve('ed_missing')).resolves.toBeUndefined();
  });

  it('throws a typed error for non-404 Stripe failures without echoing secrets', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        response({ error: { code: 'permission_error', message: 'permission denied' } }, 403),
      );
    const client = new StripeV2EventDestinationClient({ apiKey: 'rk_test_secret', fetchImpl });

    const error = await client.delete('ed_test_1').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(StripeApiError);
    expect((error as StripeApiError).statusCode).toBe(403);
    expect((error as Error).message).toContain('permission denied');
    expect((error as Error).message).not.toContain('rk_test_secret');
  });

  it('rejects malformed success responses at the boundary', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response({ id: 42 }));
    const client = new StripeV2EventDestinationClient({ apiKey: 'rk_test_secret', fetchImpl });

    await expect(client.retrieve('ed_test_1')).rejects.toThrow();
  });

  it('accepts the delete response shape returned by the v2 API', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response({ id: 'we_test_1' }));
    const client = new StripeV2EventDestinationClient({ apiKey: 'rk_test_secret', fetchImpl });

    await expect(client.delete('we_test_1')).resolves.toBeUndefined();
  });

  it('parses the real EventBridge object shape, where region is only present in the source ARN', async () => {
    const eventBridgeDestination = {
      ...destination,
      id: 'ed_test_1',
      type: 'amazon_eventbridge',
      webhook_endpoint: null,
      amazon_eventbridge: {
        aws_account_id: '123456789012',
        aws_event_source_arn:
          'arn:aws:events:ap-northeast-1::event-source/aws.partner/stripe.com/ed_test_1',
        aws_event_source_status: 'pending',
      },
    };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response(eventBridgeDestination));
    const client = new StripeV2EventDestinationClient({ apiKey: 'rk_test_secret', fetchImpl });

    const result = await client.retrieve('ed_test_1');

    expect(result?.amazon_eventbridge?.aws_event_source_status).toBe('pending');
    expect(result?.amazon_eventbridge?.aws_event_source_arn).toContain('ap-northeast-1');
  });
});
