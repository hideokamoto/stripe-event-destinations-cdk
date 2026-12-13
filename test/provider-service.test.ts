import { describe, expect, it } from 'vitest';
import {
  EventDestinationService,
  type SecretStore,
  type StripeEventDestinationClient,
} from '../src/provider/event-destination-service';
import type { EventDestinationProperties, StripeEventDestination } from '../src/provider/types';

class FakeSecretStore implements SecretStore {
  readonly values = new Map<string, string>();
  readonly deleted: string[] = [];
  failNextPut = false;

  async putSecureString(name: string, value: string): Promise<void> {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error('put failed');
    }
    this.values.set(name, value);
  }

  async deleteParameter(name: string): Promise<void> {
    this.deleted.push(name);
    this.values.delete(name);
  }
}

class FakeStripeClient implements StripeEventDestinationClient {
  readonly created: Array<Record<string, unknown>> = [];
  readonly updated: Array<{ id: string; input: Record<string, unknown> }> = [];
  readonly deleted: string[] = [];
  readonly disabled: string[] = [];
  readonly enabled: string[] = [];
  private nextId = 1;
  dropCreatedDestinationBeforeReturn = false;
  private readonly destinations = new Map<string, StripeEventDestination>();

  seed(destination: StripeEventDestination): void {
    this.destinations.set(destination.id, destination);
  }

  async create(input: Record<string, unknown>): Promise<StripeEventDestination> {
    this.created.push(input);
    while (this.destinations.has(`ed_test_${this.nextId}`)) this.nextId += 1;
    const id = `ed_test_${this.nextId++}`;
    const type = input.type as 'webhook_endpoint' | 'amazon_eventbridge';
    const destination: StripeEventDestination = {
      id,
      type,
      status: 'enabled',
      enabled_events: input.enabled_events as string[],
      event_payload: input.event_payload as 'thin' | 'snapshot',
      events_from: (input.events_from as string[] | undefined) ?? ['@self'],
      name: input.name as string,
      description: input.description as string | undefined,
      metadata: (input.metadata as Record<string, string> | undefined) ?? {},
      webhook_endpoint:
        type === 'webhook_endpoint'
          ? {
              url: (input.webhook_endpoint as { url: string }).url,
              signing_secret: 'whsec_test',
            }
          : undefined,
      amazon_eventbridge:
        type === 'amazon_eventbridge'
          ? {
              aws_account_id: (input.amazon_eventbridge as { aws_account_id: string })
                .aws_account_id,
              aws_event_source_arn: `arn:aws:events:ap-northeast-1:123456789012:event-source/aws.partner/stripe.com/${id}`,
              aws_event_source_status: 'pending',
            }
          : undefined,
    };
    this.destinations.set(id, destination);
    if (this.dropCreatedDestinationBeforeReturn) this.destinations.delete(id);
    return destination;
  }

  async retrieve(id: string): Promise<StripeEventDestination | undefined> {
    return this.destinations.get(id);
  }

  async update(id: string, input: Record<string, unknown>): Promise<StripeEventDestination> {
    this.updated.push({ id, input });
    const current = this.require(id);
    const next: StripeEventDestination = {
      ...current,
      name: (input.name as string | undefined) ?? current.name,
      description: (input.description as string | undefined) ?? current.description,
      enabled_events: (input.enabled_events as string[] | undefined) ?? current.enabled_events,
      metadata: (input.metadata as Record<string, string> | undefined) ?? current.metadata,
      webhook_endpoint:
        current.webhook_endpoint && input.webhook_endpoint
          ? {
              ...current.webhook_endpoint,
              url: (input.webhook_endpoint as { url: string }).url,
            }
          : current.webhook_endpoint,
    };
    this.destinations.set(id, next);
    return next;
  }

  async enable(id: string): Promise<void> {
    this.enabled.push(id);
    const current = this.require(id);
    this.destinations.set(id, { ...current, status: 'enabled' });
  }

  async disable(id: string): Promise<void> {
    this.disabled.push(id);
    const current = this.require(id);
    this.destinations.set(id, { ...current, status: 'disabled' });
  }

  async delete(id: string): Promise<void> {
    this.deleted.push(id);
    this.destinations.delete(id);
  }

  private require(id: string): StripeEventDestination {
    const destination = this.destinations.get(id);
    if (!destination) throw new Error(`missing ${id}`);
    return destination;
  }
}

const webhookProperties: EventDestinationProperties = {
  type: 'webhook_endpoint',
  name: 'orders webhook',
  enabledEvents: ['v1.billing.meter.error_report_triggered'],
  eventPayload: 'thin',
  eventsFrom: ['@self'],
  enabled: true,
  webhookEndpointUrl: 'https://example.com/webhook',
  signingSecretParameterPrefix: '/stripe/event-destinations',
  signingSecretParameterArnPrefix:
    'arn:aws:ssm:ap-northeast-1:123456789012:parameter/stripe/event-destinations',
};

describe('EventDestinationService', () => {
  it('creates a webhook destination and stores its signing secret without exposing it', async () => {
    const stripe = new FakeStripeClient();
    const secrets = new FakeSecretStore();
    const service = new EventDestinationService(stripe, secrets);

    const result = await service.create(webhookProperties, 'request-1');

    expect(result.physicalResourceId).toBe('ed_test_1');
    expect(stripe.created[0]).toMatchObject({
      type: 'webhook_endpoint',
      enabled_events: ['v1.billing.meter.error_report_triggered'],
      event_payload: 'thin',
      webhook_endpoint: { url: 'https://example.com/webhook' },
      include: expect.arrayContaining(['webhook_endpoint.signing_secret', 'webhook_endpoint.url']),
    });
    expect(secrets.values.get('/stripe/event-destinations/ed_test_1/signing-secret')).toBe(
      'whsec_test',
    );
    expect(result.data).toMatchObject({
      DestinationId: 'ed_test_1',
      SigningSecretParameterName: '/stripe/event-destinations/ed_test_1/signing-secret',
      SigningSecretParameterArn:
        'arn:aws:ssm:ap-northeast-1:123456789012:parameter/stripe/event-destinations/ed_test_1/signing-secret',
    });
    expect(JSON.stringify(result.data)).not.toContain('whsec_test');
  });

  it('creates an EventBridge destination and exposes source attributes', async () => {
    const stripe = new FakeStripeClient();
    const secrets = new FakeSecretStore();
    const service = new EventDestinationService(stripe, secrets);

    const result = await service.create(
      {
        ...webhookProperties,
        type: 'amazon_eventbridge',
        webhookEndpointUrl: undefined,
        amazonEventBridge: { awsAccountId: '123456789012', awsRegion: 'ap-northeast-1' },
      },
      'request-1',
    );

    expect(result.data).toMatchObject({
      DestinationId: 'ed_test_1',
      AwsEventSourceArn:
        'arn:aws:events:ap-northeast-1:123456789012:event-source/aws.partner/stripe.com/ed_test_1',
      AwsEventSourceName: 'aws.partner/stripe.com/ed_test_1',
      AwsEventSourceStatus: 'pending',
    });
    expect(secrets.values.size).toBe(0);
  });

  it('compensates by deleting the Stripe destination when storing the signing secret fails', async () => {
    const stripe = new FakeStripeClient();
    const secrets = new FakeSecretStore();
    secrets.failNextPut = true;
    const service = new EventDestinationService(stripe, secrets);

    await expect(service.create(webhookProperties, 'request-1')).rejects.toThrow('put failed');

    expect(stripe.deleted).toEqual(['ed_test_1']);
  });

  it('updates mutable fields and synchronizes enabled state', async () => {
    const stripe = new FakeStripeClient();
    stripe.seed({
      id: 'ed_test_1',
      type: 'webhook_endpoint',
      status: 'enabled',
      enabled_events: ['old.event'],
      event_payload: 'thin',
      events_from: ['@self'],
      name: 'old',
      metadata: {},
      webhook_endpoint: { url: 'https://old.example.com', signing_secret: undefined },
    });
    const service = new EventDestinationService(stripe, new FakeSecretStore());

    const result = await service.update(
      'ed_test_1',
      {
        ...webhookProperties,
        name: 'new',
        enabledEvents: ['new.event'],
        webhookEndpointUrl: 'https://new.example.com',
        enabled: false,
      },
      'request-2',
    );

    expect(stripe.updated).toEqual([
      {
        id: 'ed_test_1',
        input: expect.objectContaining({
          name: 'new',
          enabled_events: ['new.event'],
          webhook_endpoint: { url: 'https://new.example.com' },
        }),
      },
    ]);
    expect(stripe.disabled).toEqual(['ed_test_1']);
    expect(result.physicalResourceId).toBe('ed_test_1');
  });

  it('replaces the destination when a create-only field changes', async () => {
    const stripe = new FakeStripeClient();
    stripe.seed({
      id: 'ed_test_old',
      type: 'webhook_endpoint',
      status: 'enabled',
      enabled_events: ['event.one'],
      event_payload: 'thin',
      events_from: ['@self'],
      name: 'old',
      metadata: {},
      webhook_endpoint: { url: 'https://example.com/webhook', signing_secret: undefined },
    });
    const secrets = new FakeSecretStore();
    const service = new EventDestinationService(stripe, secrets);

    const result = await service.update(
      'ed_test_old',
      { ...webhookProperties, eventPayload: 'snapshot' },
      'request-3',
    );

    expect(result.physicalResourceId).not.toBe('ed_test_old');
    expect(stripe.created).toHaveLength(1);
    expect(result.data?.ReplacementOf).toBe('ed_test_old');
  });

  it('deletes the Stripe destination and then deletes the signing secret even when already deleted in Stripe', async () => {
    const stripe = new FakeStripeClient();
    const secrets = new FakeSecretStore();
    secrets.values.set('/stripe/event-destinations/ed_test_1/signing-secret', 'whsec_test');
    const service = new EventDestinationService(stripe, secrets);

    await service.delete('ed_test_1', webhookProperties);

    expect(stripe.deleted).toEqual(['ed_test_1']);
    expect(secrets.deleted).toEqual(['/stripe/event-destinations/ed_test_1/signing-secret']);
  });

  it('does not replace an existing destination when eventsFrom is omitted and Stripe returns the default @self scope', async () => {
    const stripe = new FakeStripeClient();
    stripe.seed({
      id: 'ed_test_1',
      type: 'webhook_endpoint',
      status: 'enabled',
      enabled_events: ['event.one'],
      event_payload: 'thin',
      events_from: ['@self'],
      name: 'old',
      metadata: {},
      webhook_endpoint: { url: 'https://example.com/webhook', signing_secret: undefined },
    });
    const service = new EventDestinationService(stripe, new FakeSecretStore());
    const properties = { ...webhookProperties, eventsFrom: undefined, name: 'new' };

    const result = await service.update('ed_test_1', properties, 'request-default-scope');

    expect(result.physicalResourceId).toBe('ed_test_1');
    expect(stripe.created).toHaveLength(0);
  });

  it('detects an EventBridge region change by parsing the region from the source ARN', async () => {
    const stripe = new FakeStripeClient();
    stripe.seed({
      id: 'ed_test_1',
      type: 'amazon_eventbridge',
      status: 'enabled',
      enabled_events: ['event.one'],
      event_payload: 'thin',
      events_from: ['@self'],
      name: 'old',
      metadata: {},
      amazon_eventbridge: {
        aws_account_id: '123456789012',
        aws_event_source_arn:
          'arn:aws:events:ap-northeast-1::event-source/aws.partner/stripe.com/ed_test_1',
        aws_event_source_status: 'active',
      },
    });
    const service = new EventDestinationService(stripe, new FakeSecretStore());

    const result = await service.update(
      'ed_test_1',
      {
        ...webhookProperties,
        type: 'amazon_eventbridge',
        webhookEndpointUrl: undefined,
        eventsFrom: undefined,
        amazonEventBridge: { awsAccountId: '123456789012', awsRegion: 'us-east-1' },
      },
      'request-region-change',
    );

    expect(result.physicalResourceId).not.toBe('ed_test_1');
    expect(stripe.created).toHaveLength(1);
  });

  it('removes a partially written signing secret when post-create setup fails', async () => {
    const stripe = new FakeStripeClient();
    const secrets = new FakeSecretStore();
    secrets.failNextPut = true;
    const service = new EventDestinationService(stripe, secrets);

    await expect(service.create(webhookProperties, 'request-create-failure')).rejects.toThrow(
      'put failed',
    );

    expect(stripe.deleted).toEqual(['ed_test_1']);
    expect(secrets.deleted).toEqual(['/stripe/event-destinations/ed_test_1/signing-secret']);
  });

  it('reports disabled status when a destination is created in disabled state', async () => {
    const stripe = new FakeStripeClient();
    const service = new EventDestinationService(stripe, new FakeSecretStore());

    const result = await service.create(
      { ...webhookProperties, enabled: false },
      'request-disabled',
    );

    expect(result.data?.Status).toBe('disabled');
  });

  it('fails instead of reporting success when a created destination cannot be read back', async () => {
    const stripe = new FakeStripeClient();
    stripe.dropCreatedDestinationBeforeReturn = true;
    const service = new EventDestinationService(stripe, new FakeSecretStore());

    await expect(service.create(webhookProperties, 'request-vanished-create')).rejects.toThrow(
      'could not be read back',
    );
  });
});
