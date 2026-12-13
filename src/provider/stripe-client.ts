import { z } from 'zod';
import type { StripeEventDestination } from './types';

const nullableString = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined);

const eventDestinationSchema = z
  .object({
    id: z.string(),
    type: z.enum(['webhook_endpoint', 'amazon_eventbridge']),
    status: z.enum(['enabled', 'disabled']),
    enabled_events: z.array(z.string()),
    event_payload: z.enum(['thin', 'snapshot']),
    events_from: z
      .array(z.string())
      .nullish()
      .transform((value) => value ?? undefined),
    name: z.string(),
    description: nullableString,
    metadata: z
      .record(z.string(), z.string())
      .nullish()
      .transform((value) => value ?? {}),
    snapshot_api_version: nullableString,
    webhook_endpoint: z
      .object({
        url: nullableString,
        signing_secret: nullableString,
      })
      .nullish()
      .transform((value) => value ?? undefined),
    amazon_eventbridge: z
      .object({
        aws_account_id: z.string(),
        aws_event_source_arn: z.string(),
        aws_event_source_status: z.enum(['active', 'deleted', 'pending', 'unknown']),
      })
      .nullish()
      .transform((value) => value ?? undefined),
  })
  .transform((value) => value satisfies StripeEventDestination);

export class StripeApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly stripeCode?: string,
  ) {
    super(message);
    this.name = 'StripeApiError';
  }
}

export interface StripeV2EventDestinationClientOptions {
  apiKey: string;
  fetchImpl: typeof fetch;
  apiVersion?: string;
  baseUrl?: string;
}

export class StripeV2EventDestinationClient {
  private readonly apiVersion: string;
  private readonly baseUrl: string;
  private readonly authorization: string;

  constructor(private readonly options: StripeV2EventDestinationClientOptions) {
    this.apiVersion = options.apiVersion ?? '2026-11-18.endive';
    this.baseUrl = options.baseUrl ?? 'https://api.stripe.com';
    this.authorization = `Basic ${Buffer.from(`${options.apiKey}:`).toString('base64')}`;
  }

  async create(
    input: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<StripeEventDestination> {
    return this.mutate('POST', '/v2/core/event_destinations', input, idempotencyKey);
  }

  async retrieve(id: string): Promise<StripeEventDestination | undefined> {
    const query = encodeForm({ include: ['webhook_endpoint.url'] });
    return this.request('GET', `/v2/core/event_destinations/${encodeURIComponent(id)}?${query}`);
  }

  async update(
    id: string,
    input: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<StripeEventDestination> {
    return this.mutate(
      'POST',
      `/v2/core/event_destinations/${encodeURIComponent(id)}`,
      input,
      idempotencyKey,
    );
  }

  async enable(id: string, idempotencyKey?: string): Promise<void> {
    await this.mutate(
      'POST',
      `/v2/core/event_destinations/${encodeURIComponent(id)}/enable`,
      {},
      idempotencyKey,
    );
  }

  async disable(id: string, idempotencyKey?: string): Promise<void> {
    await this.mutate(
      'POST',
      `/v2/core/event_destinations/${encodeURIComponent(id)}/disable`,
      {},
      idempotencyKey,
    );
  }

  async delete(id: string, idempotencyKey?: string): Promise<void> {
    await this.requestPayload(
      'DELETE',
      `/v2/core/event_destinations/${encodeURIComponent(id)}`,
      undefined,
      idempotencyKey,
    );
  }

  private async mutate(
    method: 'POST' | 'DELETE',
    path: string,
    input: Record<string, unknown> | undefined,
    idempotencyKey?: string,
  ): Promise<StripeEventDestination> {
    const result = await this.request(method, path, input, idempotencyKey);
    if (!result) {
      throw new Error(`Stripe ${method} ${path} did not return a destination`);
    }
    return result;
  }

  private async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    input?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<StripeEventDestination | undefined> {
    const payload = await this.requestPayload(method, path, input, idempotencyKey);
    if (payload === undefined) return undefined;
    return eventDestinationSchema.parse(payload);
  }

  private async requestPayload(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    input?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Authorization: this.authorization,
      'Stripe-Version': this.apiVersion,
    };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    let body: string | undefined;
    if (input !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(input);
    }

    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = body;
    const response = await this.options.fetchImpl(`${this.baseUrl}${path}`, init);

    const payload: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 404 && method === 'GET') return undefined;
      throw stripeError(response.status, payload);
    }

    return payload;
  }
}

function stripeError(statusCode: number, payload: unknown): StripeApiError {
  const parsed = z
    .object({
      error: z.object({
        message: z.string().optional(),
        code: z.string().optional(),
      }),
    })
    .safeParse(payload);

  const message = parsed.success
    ? (parsed.data.error.message ?? `Stripe API request failed with status ${statusCode}`)
    : `Stripe API request failed with status ${statusCode}`;
  return new StripeApiError(
    statusCode,
    message,
    parsed.success ? parsed.data.error.code : undefined,
  );
}

function encodeForm(
  input: Record<string, unknown>,
  prefix?: string,
  params = new URLSearchParams(),
): string {
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const encodedKey = prefix ? `${prefix}[${key}]` : key;
    encodeValue(encodedKey, value, params);
  }
  return params.toString();
}

function encodeValue(key: string, value: unknown, params: URLSearchParams): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      encodeValue(`${key}[${index}]`, item, params);
    });
    return;
  }
  if (typeof value === 'object') {
    encodeForm(value as Record<string, unknown>, key, params);
    return;
  }
  params.append(key, String(value));
}
