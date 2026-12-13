import type { CustomResource } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import {
  assertNoOverlappingDestination,
  type StripeEventDestinationCommonProps,
  validateCommonProps,
} from './common';
import { createStripeEventDestinationResource } from './internal-provider';
import type { StripeDestinationType, StripeEventSourceScope } from './provider/types';

export interface StripeWebhookDestinationProps extends StripeEventDestinationCommonProps {
  readonly url: string;
}

export class StripeWebhookDestination extends Construct {
  readonly customResource: CustomResource;
  readonly destinationId: string;
  readonly status: string;
  readonly webhookEndpointUrl: string;
  readonly signingSecretParameterName: string;
  readonly signingSecretParameterArn: string;
  readonly stripeEventDestinationFingerprint: {
    readonly type: StripeDestinationType;
    readonly target: string;
    readonly apiKeyParameterName: string;
    readonly eventsFrom: StripeEventSourceScope[];
    readonly enabledEvents: string[];
  };

  constructor(scope: Construct, id: string, props: StripeWebhookDestinationProps) {
    super(scope, id);
    validateCommonProps(props);

    this.customResource = createStripeEventDestinationResource(this, {
      apiKeyParameter: props.apiKeyParameter,
      type: 'webhook_endpoint',
      name: props.name,
      enabledEvents: props.enabledEvents,
      eventPayload: props.eventPayload,
      eventsFrom: props.eventsFrom,
      enabled: props.enabled ?? true,
      description: props.description,
      metadata: props.metadata,
      snapshotApiVersion: props.snapshotApiVersion,
      webhookEndpointUrl: props.url,
    });

    this.destinationId = this.customResource.getAttString('DestinationId');
    this.status = this.customResource.getAttString('Status');
    this.webhookEndpointUrl = this.customResource.getAttString('WebhookEndpointUrl');
    this.signingSecretParameterName = this.customResource.getAttString(
      'SigningSecretParameterName',
    );
    this.signingSecretParameterArn = this.customResource.getAttString('SigningSecretParameterArn');
    this.stripeEventDestinationFingerprint = {
      type: 'webhook_endpoint',
      target: props.url,
      apiKeyParameterName: props.apiKeyParameter.parameterName,
      eventsFrom: props.eventsFrom ?? ['@self'],
      enabledEvents: props.enabledEvents,
    };

    assertNoOverlappingDestination(this);
  }

  grantSigningSecretRead(grantee: iam.IGrantable): iam.Grant {
    return iam.Grant.addToPrincipal({
      grantee,
      actions: ['ssm:GetParameter'],
      resourceArns: [this.signingSecretParameterArn],
    });
  }
}
