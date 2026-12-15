import {
  GetParametersByPathCommand,
  type GetParametersByPathCommandOutput,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { lambdaAdapter } from '@kotodayori/lambda';
import {
  createStripeVerifier,
  isStripeSignatureVerificationError,
  StripeWebhookRouter,
  type Verifier,
} from '@kotodayori/stripe';
import Stripe from 'stripe';

export type ListStripeSigningSecrets = () => Promise<readonly string[]>;
export type CreateStripeSecretVerifier = (signingSecret: string) => Verifier<Stripe.Event>;

export interface MultiSecretVerifierOptions {
  readonly listSecrets: ListStripeSigningSecrets;
  readonly createVerifier: CreateStripeSecretVerifier;
}

export function createMultiSecretVerifier(
  options: MultiSecretVerifierOptions,
): Verifier<Stripe.Event> {
  return async (payload, headers) => {
    const secrets = await options.listSecrets();
    let lastSignatureError: unknown;

    for (const signingSecret of secrets) {
      try {
        return await options.createVerifier(signingSecret)(payload, headers);
      } catch (error) {
        if (!isStripeSignatureVerificationError(error)) throw error;
        lastSignatureError = error;
      }
    }

    if (lastSignatureError !== undefined) throw lastSignatureError;
    throw new Error('no Stripe signing secrets are configured');
  };
}

const verificationSafeLogger = {
  warn: (message: string) => console.warn(message),
  error: (message: string) => console.error(message),
};

export function createKotodayoriWebhookHandler(options: MultiSecretVerifierOptions) {
  const router = new StripeWebhookRouter();

  router.on('customer.created', async (event) => {
    console.info(
      JSON.stringify({
        message: 'stripe_event_received',
        eventId: event.id,
        eventType: event.type,
        customerId: event.data.object.id,
      }),
    );
  });

  return lambdaAdapter(router, {
    verifier: createMultiSecretVerifier(options),
    logger: verificationSafeLogger,
  });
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

// createStripeVerifier uses only stripe.webhooks; this key is never used for API calls.
const stripe = new Stripe('rk_test_webhook_verification_only');

export const handler = createKotodayoriWebhookHandler({
  listSecrets: createSsmSigningSecretLister({
    parameterPrefix:
      process.env.STRIPE_SIGNING_SECRET_PARAMETER_PREFIX ?? '/stripe/event-destinations',
  }),
  createVerifier: (signingSecret) => createStripeVerifier(stripe, signingSecret),
});
