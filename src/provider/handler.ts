import { SSMClient } from '@aws-sdk/client-ssm';
import { z } from 'zod';
import {
  EventDestinationService,
  type StripeEventDestinationClient,
} from './event-destination-service';
import { SsmSecretStore } from './ssm-secret-store';
import { StripeV2EventDestinationClient } from './stripe-client';
import type { EventDestinationProperties, EventDestinationResult } from './types';

export interface EventDestinationLifecycle {
  create(
    properties: EventDestinationProperties,
    requestId: string,
  ): Promise<EventDestinationResult>;
  update(
    physicalResourceId: string,
    properties: EventDestinationProperties,
    requestId: string,
  ): Promise<EventDestinationResult>;
  delete(physicalResourceId: string, properties: EventDestinationProperties): Promise<void>;
}

export type EventDestinationHandler = (event: unknown) => Promise<{
  PhysicalResourceId: string;
  Data?: Record<string, string>;
}>;

type HandlerDependencies =
  | { service: EventDestinationLifecycle }
  | {
      serviceFactory: (
        properties: EventDestinationProperties,
        apiKeyParameterName: string,
      ) => Promise<EventDestinationLifecycle>;
    };

const propertiesSchema = z
  .object({
    ApiKeyParameterName: z.string().min(1),
    Type: z.enum(['webhook_endpoint', 'amazon_eventbridge']),
    Name: z.string().min(1),
    EnabledEvents: z.array(z.string().min(1)).min(1),
    EventPayload: z.enum(['thin', 'snapshot']),
    EventsFrom: z
      .array(
        z.enum(['@self', '@accounts', '@organization_members', '@organization_members/@accounts']),
      )
      .min(1)
      .optional(),
    Enabled: z.preprocess((value) => {
      if (value === 'true') return true;
      if (value === 'false') return false;
      return value;
    }, z.boolean()),
    Description: z.string().optional(),
    Metadata: z.record(z.string(), z.string()).optional(),
    SnapshotApiVersion: z.string().optional(),
    WebhookEndpointUrl: z.url().optional(),
    AmazonEventBridge: z
      .object({
        AwsAccountId: z.string().regex(/^\d{12}$/),
        AwsRegion: z.string().min(1),
      })
      .optional(),
    SigningSecretParameterPrefix: z.string().regex(/^\/[^\s]+/),
    SigningSecretParameterArnPrefix: z.string().min(1),
  })
  .superRefine((value, context) => {
    if (value.Type === 'webhook_endpoint' && !value.WebhookEndpointUrl) {
      context.addIssue({
        code: 'custom',
        path: ['WebhookEndpointUrl'],
        message: 'WebhookEndpointUrl is required for webhook_endpoint',
      });
    }
    if (value.Type === 'amazon_eventbridge' && !value.AmazonEventBridge) {
      context.addIssue({
        code: 'custom',
        path: ['AmazonEventBridge'],
        message: 'AmazonEventBridge is required for amazon_eventbridge',
      });
    }
  });

const eventSchema = z.object({
  RequestType: z.enum(['Create', 'Update', 'Delete']),
  RequestId: z.string().min(1),
  PhysicalResourceId: z.string().optional(),
  ResourceProperties: z.unknown(),
  OldResourceProperties: z.unknown().optional(),
});

export function createEventDestinationHandler(
  dependencies: HandlerDependencies,
): EventDestinationHandler {
  return async (event: unknown) => {
    const request = eventSchema.parse(event);
    const wireProperties = propertiesSchema.parse(request.ResourceProperties);
    const properties = toDomainProperties(wireProperties);
    const service =
      'service' in dependencies
        ? dependencies.service
        : await dependencies.serviceFactory(properties, wireProperties.ApiKeyParameterName);

    if (request.RequestType === 'Create') {
      const result = await service.create(properties, request.RequestId);
      return {
        PhysicalResourceId: result.physicalResourceId,
        ...(result.data ? { Data: result.data } : {}),
      };
    }

    const physicalResourceId = request.PhysicalResourceId;
    if (!physicalResourceId) {
      throw new Error(`${request.RequestType} request did not include PhysicalResourceId`);
    }

    if (request.RequestType === 'Update') {
      if (isSigningSecretNamespaceReplacement(request, wireProperties)) {
        const result = await service.create(
          properties,
          `${request.RequestId}:signing-secret-namespace`,
        );
        return {
          PhysicalResourceId: result.physicalResourceId,
          Data: {
            ...(result.data ?? {}),
            ReplacementOf: physicalResourceId,
          },
        };
      }

      const result = await service.update(physicalResourceId, properties, request.RequestId);
      return {
        PhysicalResourceId: result.physicalResourceId,
        ...(result.data ? { Data: result.data } : {}),
      };
    }

    await service.delete(physicalResourceId, properties);
    return { PhysicalResourceId: physicalResourceId };
  };
}

function isSigningSecretNamespaceReplacement(
  request: z.infer<typeof eventSchema>,
  wireProperties: z.infer<typeof propertiesSchema>,
): boolean {
  if (request.RequestType !== 'Update' || request.OldResourceProperties === undefined) {
    return false;
  }
  const oldWireProperties = propertiesSchema.parse(request.OldResourceProperties);
  return (
    oldWireProperties.SigningSecretParameterPrefix !== wireProperties.SigningSecretParameterPrefix
  );
}

function toDomainProperties(wire: z.infer<typeof propertiesSchema>): EventDestinationProperties {
  return {
    type: wire.Type,
    name: wire.Name,
    enabledEvents: wire.EnabledEvents,
    eventPayload: wire.EventPayload,
    eventsFrom: wire.EventsFrom,
    enabled: wire.Enabled,
    description: wire.Description,
    metadata: wire.Metadata,
    snapshotApiVersion: wire.SnapshotApiVersion,
    webhookEndpointUrl: wire.WebhookEndpointUrl,
    amazonEventBridge: wire.AmazonEventBridge
      ? {
          awsAccountId: wire.AmazonEventBridge.AwsAccountId,
          awsRegion: wire.AmazonEventBridge.AwsRegion,
        }
      : undefined,
    signingSecretParameterPrefix: wire.SigningSecretParameterPrefix,
    signingSecretParameterArnPrefix: wire.SigningSecretParameterArnPrefix,
  };
}

const ssm = new SSMClient({});
const secretStore = new SsmSecretStore(ssm);

export const handler: EventDestinationHandler = createEventDestinationHandler({
  serviceFactory: async (_properties, apiKeyParameterName) => {
    const apiKey = await secretStore.getSecret(apiKeyParameterName);
    const stripe: StripeEventDestinationClient = new StripeV2EventDestinationClient({
      apiKey,
      fetchImpl: fetch,
    });
    return new EventDestinationService(stripe, secretStore);
  },
});
