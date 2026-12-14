import {
  GetParametersByPathCommand,
  type GetParametersByPathCommandOutput,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { verifyStripeSignature } from './stripe-signature';

export type ListStripeSigningSecrets = () => Promise<readonly string[]>;

export interface WebhookHandlerOptions {
  readonly listSecrets: ListStripeSigningSecrets;
  readonly nowSeconds?: () => number;
}

export interface WebhookResponse {
  readonly statusCode: number;
  readonly headers: { readonly 'content-type': 'application/json' };
  readonly body: string;
}

export function createWebhookHandler(
  options: WebhookHandlerOptions,
): (event: unknown) => Promise<WebhookResponse> {
  return async (event: unknown) => {
    const request = extractFunctionUrlRequest(event);
    if (!request) {
      return jsonResponse(400, { message: 'missing request body' });
    }

    const secrets = await options.listSecrets();
    const verified = secrets.some(
      (secret) =>
        verifyStripeSignature({
          payload: request.body,
          header: request.stripeSignatureHeader,
          secret,
          nowSeconds: options.nowSeconds?.(),
        }).ok,
    );

    if (!verified) {
      console.info(JSON.stringify({ message: 'stripe_signature_rejected' }));
      return jsonResponse(400, { message: 'invalid stripe signature' });
    }

    const eventSummary = parseEventSummary(request.body.toString('utf8'));
    console.info(JSON.stringify({ message: 'stripe_event_received', ...eventSummary }));
    return jsonResponse(200, { message: 'received' });
  };
}

export function createSsmSigningSecretLister(input: {
  readonly parameterPrefix: string;
  readonly client?: SSMClient;
}): ListStripeSigningSecrets {
  const client = input.client ?? new SSMClient({});
  return async () => {
    const secrets: string[] = [];
    let nextToken: string | undefined;

    do {
      const response: GetParametersByPathCommandOutput = await client.send(
        new GetParametersByPathCommand({
          Path: input.parameterPrefix,
          Recursive: true,
          WithDecryption: true,
          MaxResults: 10,
          ...(nextToken ? { NextToken: nextToken } : {}),
        }),
      );
      for (const parameter of response.Parameters ?? []) {
        if (parameter.Value) secrets.push(parameter.Value);
      }
      nextToken = response.NextToken;
    } while (nextToken);

    return secrets;
  };
}

function extractFunctionUrlRequest(
  event: unknown,
): { readonly body: Buffer; readonly stripeSignatureHeader: unknown } | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const record = event as Record<string, unknown>;
  if (typeof record.body !== 'string') return undefined;

  return {
    body:
      record.isBase64Encoded === true
        ? Buffer.from(record.body, 'base64')
        : Buffer.from(record.body, 'utf8'),
    stripeSignatureHeader: findHeader(record.headers, 'stripe-signature'),
  };
}

function findHeader(headers: unknown, wantedName: string): unknown {
  if (typeof headers !== 'object' || headers === null) return undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === wantedName) return value;
  }
  return undefined;
}

function parseEventSummary(rawBody: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const record = parsed as Record<string, unknown>;
    const summary: Record<string, string> = {};
    if (typeof record.id === 'string') summary.eventId = record.id;
    if (typeof record.type === 'string') summary.eventType = record.type;
    if (typeof record.object === 'string') summary.eventObject = record.object;
    return summary;
  } catch {
    return {};
  }
}

function jsonResponse(statusCode: number, body: Record<string, string>): WebhookResponse {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export const handler = createWebhookHandler({
  listSecrets: createSsmSigningSecretLister({
    parameterPrefix:
      process.env.STRIPE_SIGNING_SECRET_PARAMETER_PREFIX ?? '/stripe/event-destinations',
  }),
});
