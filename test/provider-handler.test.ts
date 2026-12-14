import { describe, expect, it } from 'vitest';
import { createEventDestinationHandler } from '../src/provider/handler';
import type { EventDestinationResult } from '../src/provider/types';

const resourceProperties = {
  ApiKeyParameterName: '/stripe/api-key',
  Type: 'webhook_endpoint',
  Name: 'orders webhook',
  EnabledEvents: ['v1.billing.meter.error_report_triggered'],
  EventPayload: 'thin',
  EventsFrom: ['@self'],
  Enabled: true,
  WebhookEndpointUrl: 'https://example.com/webhook',
  SigningSecretParameterPrefix: '/stripe/event-destinations',
  SigningSecretParameterArnPrefix:
    'arn:aws:ssm:ap-northeast-1:123456789012:parameter/stripe/event-destinations',
};

describe('createEventDestinationHandler', () => {
  it('handles Create requests and returns physical ID plus non-secret attributes', async () => {
    const calls: string[] = [];
    const handler = createEventDestinationHandler({
      service: {
        async create(): Promise<EventDestinationResult> {
          calls.push('create');
          return {
            physicalResourceId: 'ed_test_1',
            data: {
              DestinationId: 'ed_test_1',
              SigningSecretParameterName: '/stripe/event-destinations/ed_test_1/signing-secret',
            },
          };
        },
        async update(): Promise<EventDestinationResult> {
          throw new Error('not used');
        },
        async delete(): Promise<void> {
          throw new Error('not used');
        },
      },
    });

    const result = await handler({
      RequestType: 'Create',
      RequestId: 'request-1',
      ResourceProperties: resourceProperties,
    });

    expect(calls).toEqual(['create']);
    expect(result).toEqual({
      PhysicalResourceId: 'ed_test_1',
      Data: {
        DestinationId: 'ed_test_1',
        SigningSecretParameterName: '/stripe/event-destinations/ed_test_1/signing-secret',
      },
    });
    expect(JSON.stringify(result)).not.toContain('whsec');
    expect(JSON.stringify(result)).not.toContain('rk_test');
  });

  it('handles Delete requests using the physical resource ID', async () => {
    const deleted: string[] = [];
    const handler = createEventDestinationHandler({
      service: {
        async create(): Promise<EventDestinationResult> {
          throw new Error('not used');
        },
        async update(): Promise<EventDestinationResult> {
          throw new Error('not used');
        },
        async delete(id: string): Promise<void> {
          deleted.push(id);
        },
      },
    });

    const result = await handler({
      RequestType: 'Delete',
      RequestId: 'request-2',
      PhysicalResourceId: 'ed_test_1',
      ResourceProperties: resourceProperties,
    });

    expect(deleted).toEqual(['ed_test_1']);
    expect(result).toEqual({ PhysicalResourceId: 'ed_test_1' });
  });

  it('accepts boolean properties stringified by CloudFormation custom resources', async () => {
    let enabled: boolean | undefined;
    const handler = createEventDestinationHandler({
      service: {
        async create(properties): Promise<EventDestinationResult> {
          enabled = properties.enabled;
          return { physicalResourceId: 'ed_test_1' };
        },
        async update(): Promise<EventDestinationResult> {
          throw new Error('not used');
        },
        async delete(): Promise<void> {
          throw new Error('not used');
        },
      },
    });

    await handler({
      RequestType: 'Create',
      RequestId: 'request-stringified',
      ResourceProperties: { ...resourceProperties, Enabled: 'true' },
    });

    expect(enabled).toBe(true);

    await handler({
      RequestType: 'Create',
      RequestId: 'request-stringified-false',
      ResourceProperties: { ...resourceProperties, Enabled: 'false' },
    });

    expect(enabled).toBe(false);
  });

  it('replaces the destination when the signing-secret namespace changes', async () => {
    const createdPrefixes: string[] = [];
    const handler = createEventDestinationHandler({
      service: {
        async create(properties): Promise<EventDestinationResult> {
          createdPrefixes.push(properties.signingSecretParameterPrefix);
          return {
            physicalResourceId: 'we_test_new',
            data: { DestinationId: 'we_test_new' },
          };
        },
        async update(): Promise<EventDestinationResult> {
          throw new Error('update must not run');
        },
        async delete(): Promise<void> {
          throw new Error('not used');
        },
      },
    });

    const result = await handler({
      RequestType: 'Update',
      RequestId: 'request-namespace-change',
      PhysicalResourceId: 'we_test_old',
      ResourceProperties: {
        ...resourceProperties,
        SigningSecretParameterPrefix: '/stripe/event-destinations/new-namespace',
      },
      OldResourceProperties: resourceProperties,
    });

    expect(createdPrefixes).toEqual(['/stripe/event-destinations/new-namespace']);
    expect(result).toEqual({
      PhysicalResourceId: 'we_test_new',
      Data: {
        DestinationId: 'we_test_new',
        ReplacementOf: 'we_test_old',
      },
    });
  });

  it('rejects malformed custom resource properties at the boundary', async () => {
    const handler = createEventDestinationHandler({
      service: {
        async create(): Promise<EventDestinationResult> {
          throw new Error('not used');
        },
        async update(): Promise<EventDestinationResult> {
          throw new Error('not used');
        },
        async delete(): Promise<void> {
          throw new Error('not used');
        },
      },
    });

    await expect(
      handler({
        RequestType: 'Create',
        RequestId: 'request-1',
        ResourceProperties: { ...resourceProperties, EnabledEvents: 'not-an-array' },
      }),
    ).rejects.toThrow();
  });
});
