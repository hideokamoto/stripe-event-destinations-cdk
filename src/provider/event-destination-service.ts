import type {
  EventDestinationProperties,
  EventDestinationResult,
  StripeEventDestination,
} from './types';

export interface StripeEventDestinationClient {
  create(input: Record<string, unknown>, idempotencyKey?: string): Promise<StripeEventDestination>;
  retrieve(id: string): Promise<StripeEventDestination | undefined>;
  update(
    id: string,
    input: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<StripeEventDestination>;
  enable(id: string, idempotencyKey?: string): Promise<void>;
  disable(id: string, idempotencyKey?: string): Promise<void>;
  delete(id: string, idempotencyKey?: string): Promise<void>;
}

export interface SecretStore {
  putSecureString(name: string, value: string, tags?: Record<string, string>): Promise<void>;
  deleteParameter(name: string): Promise<void>;
}

export class EventDestinationService {
  constructor(
    private readonly stripe: StripeEventDestinationClient,
    private readonly secrets: SecretStore,
  ) {}

  async create(
    properties: EventDestinationProperties,
    requestId: string,
  ): Promise<EventDestinationResult> {
    const destination = await this.stripe.create(createInput(properties), requestId);

    try {
      const readBack = await this.stripe.retrieve(destination.id);
      if (!readBack) {
        throw new Error(`Stripe event destination ${destination.id} could not be read back`);
      }

      if (destination.type === 'webhook_endpoint') {
        const signingSecret = destination.webhook_endpoint?.signing_secret;
        if (!signingSecret) {
          throw new Error('Stripe did not return webhook_endpoint.signing_secret');
        }
        await this.secrets.putSecureString(
          signingSecretParameterName(properties, destination.id),
          signingSecret,
          { DestinationId: destination.id },
        );
      }

      if (!properties.enabled && destination.status === 'enabled') {
        await this.stripe.disable(destination.id, `${requestId}:disable`);
      }
    } catch (error) {
      await this.compensateFailedCreate(properties, destination.id);
      throw error;
    }

    const finalDestination =
      !properties.enabled && destination.status === 'enabled'
        ? { ...destination, status: 'disabled' as const }
        : destination;

    return {
      physicalResourceId: destination.id,
      data: resourceData(properties, finalDestination),
    };
  }

  async update(
    physicalResourceId: string,
    properties: EventDestinationProperties,
    requestId: string,
  ): Promise<EventDestinationResult> {
    const current = await this.stripe.retrieve(physicalResourceId);
    if (!current) {
      throw new Error(`Stripe event destination ${physicalResourceId} does not exist`);
    }

    if (requiresReplacement(current, properties)) {
      const replacement = await this.create(properties, `${requestId}:replacement`);
      return {
        ...replacement,
        data: {
          ...replacement.data,
          ReplacementOf: physicalResourceId,
        },
      };
    }

    const input = updateInput(properties);
    if (Object.keys(input).length > 0) {
      await this.stripe.update(physicalResourceId, input, requestId);
    }

    const refreshed = await this.stripe.retrieve(physicalResourceId);
    const status = refreshed?.status ?? current.status;
    if (properties.enabled && status === 'disabled') {
      await this.stripe.enable(physicalResourceId, `${requestId}:enable`);
    } else if (!properties.enabled && status === 'enabled') {
      await this.stripe.disable(physicalResourceId, `${requestId}:disable`);
    }

    const final = await this.stripe.retrieve(physicalResourceId);
    return {
      physicalResourceId,
      data: resourceData(
        properties,
        final ?? { ...current, status: properties.enabled ? 'enabled' : 'disabled' },
      ),
    };
  }

  async delete(physicalResourceId: string, properties: EventDestinationProperties): Promise<void> {
    try {
      await this.stripe.delete(physicalResourceId, `delete:${physicalResourceId}`);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }

    await this.secrets.deleteParameter(signingSecretParameterName(properties, physicalResourceId));
  }

  private async compensateFailedCreate(
    properties: EventDestinationProperties,
    destinationId: string,
  ): Promise<void> {
    try {
      await this.stripe.delete(destinationId, `compensate:${destinationId}`);
    } catch {
      // The original creation failure is more actionable than a best-effort cleanup failure.
    }
    try {
      await this.secrets.deleteParameter(signingSecretParameterName(properties, destinationId));
    } catch {
      // Best-effort cleanup must not hide the original creation failure.
    }
  }
}

function createInput(properties: EventDestinationProperties): Record<string, unknown> {
  const input: Record<string, unknown> = {
    enabled_events: properties.enabledEvents,
    event_payload: properties.eventPayload,
    name: properties.name,
    type: properties.type,
  };

  if (properties.eventsFrom) input.events_from = properties.eventsFrom;
  if (properties.description) input.description = properties.description;
  if (properties.metadata) input.metadata = properties.metadata;
  if (properties.snapshotApiVersion) input.snapshot_api_version = properties.snapshotApiVersion;

  if (properties.type === 'webhook_endpoint') {
    if (!properties.webhookEndpointUrl) {
      throw new Error('webhookEndpointUrl is required for webhook_endpoint destinations');
    }
    input.webhook_endpoint = { url: properties.webhookEndpointUrl };
    input.include = ['webhook_endpoint.signing_secret', 'webhook_endpoint.url'];
  }

  if (properties.type === 'amazon_eventbridge') {
    if (!properties.amazonEventBridge) {
      throw new Error('amazonEventBridge is required for amazon_eventbridge destinations');
    }
    input.amazon_eventbridge = {
      aws_account_id: properties.amazonEventBridge.awsAccountId,
      aws_region: properties.amazonEventBridge.awsRegion,
    };
  }

  return input;
}

function updateInput(properties: EventDestinationProperties): Record<string, unknown> {
  const input: Record<string, unknown> = {
    enabled_events: properties.enabledEvents,
    name: properties.name,
  };

  if (properties.description) input.description = properties.description;
  if (properties.metadata) input.metadata = properties.metadata;
  if (properties.type === 'webhook_endpoint' && properties.webhookEndpointUrl) {
    input.webhook_endpoint = { url: properties.webhookEndpointUrl };
    input.include = ['webhook_endpoint.url'];
  }

  return input;
}

function requiresReplacement(
  current: StripeEventDestination,
  desired: EventDestinationProperties,
): boolean {
  if (current.type !== desired.type) return true;
  if (current.event_payload !== desired.eventPayload) return true;
  if (!sameStrings(current.events_from ?? ['@self'], desired.eventsFrom ?? ['@self'])) return true;
  if ((current.snapshot_api_version ?? undefined) !== desired.snapshotApiVersion) return true;

  if (desired.type === 'amazon_eventbridge' && desired.amazonEventBridge) {
    const currentRegion = current.amazon_eventbridge
      ? regionFromEventSourceArn(current.amazon_eventbridge.aws_event_source_arn)
      : undefined;
    return (
      current.amazon_eventbridge?.aws_account_id !== desired.amazonEventBridge.awsAccountId ||
      currentRegion !== desired.amazonEventBridge.awsRegion
    );
  }

  return false;
}

function regionFromEventSourceArn(arn: string): string | undefined {
  return arn.split(':')[3];
}

function sameStrings(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedRight = [...right].sort();
  return [...left].sort().every((value, index) => value === sortedRight[index]);
}

function signingSecretParameterName(
  properties: EventDestinationProperties,
  destinationId: string,
): string {
  return `${properties.signingSecretParameterPrefix}/${destinationId}/signing-secret`;
}

function resourceData(
  properties: EventDestinationProperties,
  destination: StripeEventDestination,
): Record<string, string> {
  const data: Record<string, string> = {
    DestinationId: destination.id,
    Status: destination.status,
  };

  const eventSourceArn = destination.amazon_eventbridge?.aws_event_source_arn;
  if (eventSourceArn) {
    data.AwsEventSourceArn = eventSourceArn;
    const eventSourceName = eventSourceArn.split(':event-source/')[1];
    if (eventSourceName) data.AwsEventSourceName = eventSourceName;
  }
  if (destination.amazon_eventbridge?.aws_event_source_status) {
    data.AwsEventSourceStatus = destination.amazon_eventbridge.aws_event_source_status;
  }
  if (destination.webhook_endpoint?.url) {
    data.WebhookEndpointUrl = destination.webhook_endpoint.url;
  }
  if (destination.type === 'webhook_endpoint') {
    const parameterName = signingSecretParameterName(properties, destination.id);
    data.SigningSecretParameterName = parameterName;
    data.SigningSecretParameterArn = `${properties.signingSecretParameterArnPrefix}/${destination.id}/signing-secret`;
  }

  return data;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 404
  );
}
