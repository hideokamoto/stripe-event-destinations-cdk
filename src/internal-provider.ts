import * as path from 'node:path';
import { CustomResource, Duration, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import type { EventDestinationProperties } from './provider/types';

const PROVIDER_ID = 'StripeEventDestinationsProvider';
const HANDLER_ID = 'StripeEventDestinationsProviderHandler';
export const SIGNING_SECRET_PARAMETER_PREFIX = '/stripe/event-destinations';

interface ProviderResources {
  provider: cr.Provider;
  onEventHandler: lambda.IFunction;
}

export function providerFor(scope: Construct): ProviderResources {
  const stack = Stack.of(scope);
  const existingProvider = stack.node.tryFindChild(PROVIDER_ID) as cr.Provider | undefined;
  const existingHandler = stack.node.tryFindChild(HANDLER_ID) as lambda.IFunction | undefined;
  if (existingProvider && existingHandler) {
    return { provider: existingProvider, onEventHandler: existingHandler };
  }

  const onEventHandler = new lambda.Function(stack, HANDLER_ID, {
    runtime: lambda.Runtime.NODEJS_22_X,
    handler: 'index.handler',
    code: lambda.Code.fromAsset(path.resolve(__dirname, '..', 'assets', 'provider')),
    timeout: Duration.seconds(30),
    memorySize: 256,
    description: 'Stripe v2 Event Destination custom resource provider',
  });

  const provider = new cr.Provider(stack, PROVIDER_ID, {
    onEventHandler,
  });

  return { provider, onEventHandler };
}

export function grantProviderPermissions(
  scope: Construct,
  onEventHandler: lambda.IFunction,
  apiKeyParameter: { grantRead(grantee: iam.IGrantable): iam.Grant },
): void {
  apiKeyParameter.grantRead(onEventHandler);

  const stack = Stack.of(scope);
  onEventHandler.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ['ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:AddTagsToResource'],
      resources: [
        stack.formatArn({
          service: 'ssm',
          resource: 'parameter',
          resourceName: 'stripe/event-destinations/*',
        }),
      ],
    }),
  );
}

export function signingSecretArnPrefix(
  stack: Stack,
  parameterPrefix = SIGNING_SECRET_PARAMETER_PREFIX,
): string {
  return stack.formatArn({
    service: 'ssm',
    resource: 'parameter',
    resourceName: parameterPrefix.replace(/^\//, ''),
  });
}

export function customResourceProperties(
  scope: Construct,
  input: Omit<
    EventDestinationProperties,
    'signingSecretParameterPrefix' | 'signingSecretParameterArnPrefix'
  > & {
    apiKeyParameter: { parameterName: string };
    signingSecretParameterPrefix?: string | undefined;
  },
): Record<string, unknown> {
  const signingSecretParameterPrefix =
    input.signingSecretParameterPrefix ?? SIGNING_SECRET_PARAMETER_PREFIX;
  const properties: Record<string, unknown> = {
    ApiKeyParameterName: input.apiKeyParameter.parameterName,
    Type: input.type,
    Name: input.name,
    EnabledEvents: input.enabledEvents,
    EventPayload: input.eventPayload,
    Enabled: input.enabled,
    SigningSecretParameterPrefix: signingSecretParameterPrefix,
    SigningSecretParameterArnPrefix: signingSecretArnPrefix(
      Stack.of(scope),
      signingSecretParameterPrefix,
    ),
  };

  if (input.eventsFrom !== undefined) properties.EventsFrom = input.eventsFrom;
  if (input.description !== undefined) properties.Description = input.description;
  if (input.metadata !== undefined) properties.Metadata = input.metadata;
  if (input.snapshotApiVersion !== undefined)
    properties.SnapshotApiVersion = input.snapshotApiVersion;
  if (input.webhookEndpointUrl !== undefined)
    properties.WebhookEndpointUrl = input.webhookEndpointUrl;
  if (input.amazonEventBridge !== undefined) {
    properties.AmazonEventBridge = {
      AwsAccountId: input.amazonEventBridge.awsAccountId,
      AwsRegion: input.amazonEventBridge.awsRegion,
    };
  }

  return properties;
}

export function createStripeEventDestinationResource(
  scope: Construct,
  input: Omit<
    EventDestinationProperties,
    'signingSecretParameterPrefix' | 'signingSecretParameterArnPrefix'
  > & {
    apiKeyParameter: {
      parameterName: string;
      grantRead(grantee: iam.IGrantable): iam.Grant;
    };
    signingSecretParameterPrefix?: string | undefined;
  },
): CustomResource {
  const { provider, onEventHandler } = providerFor(scope);
  grantProviderPermissions(scope, onEventHandler, input.apiKeyParameter);
  return new CustomResource(scope, 'Resource', {
    serviceToken: provider.serviceToken,
    resourceType: 'Custom::StripeEventDestination',
    serviceTimeout: Duration.seconds(60),
    properties: customResourceProperties(scope, input),
  });
}
