import { type CustomResource, Stack } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import { Construct } from 'constructs';
import {
  assertNoOverlappingDestination,
  type StripeEventDestinationCommonProps,
  validateCommonProps,
} from './common';
import { createStripeEventDestinationResource } from './internal-provider';
import type { StripeDestinationType, StripeEventSourceScope } from './provider/types';

export interface StripeEventBridgeDestinationProps extends StripeEventDestinationCommonProps {
  readonly account?: string;
  readonly region?: string;
}

export class StripeEventBridgeDestination extends Construct {
  readonly customResource: CustomResource;
  readonly destinationId: string;
  readonly status: string;
  readonly eventSourceArn: string;
  readonly eventSourceName: string;
  readonly eventSourceStatus: string;
  readonly eventBus: events.EventBus;
  readonly stripeEventDestinationFingerprint: {
    readonly type: StripeDestinationType;
    readonly target: string;
    readonly apiKeyParameterName: string;
    readonly eventsFrom: StripeEventSourceScope[];
    readonly enabledEvents: string[];
  };

  constructor(scope: Construct, id: string, props: StripeEventBridgeDestinationProps) {
    super(scope, id);
    validateCommonProps(props);

    const stack = Stack.of(this);
    const awsAccountId = props.account ?? stack.account;
    const awsRegion = props.region ?? stack.region;

    this.customResource = createStripeEventDestinationResource(this, {
      apiKeyParameter: props.apiKeyParameter,
      type: 'amazon_eventbridge',
      name: props.name,
      enabledEvents: props.enabledEvents,
      eventPayload: props.eventPayload,
      eventsFrom: props.eventsFrom,
      enabled: props.enabled ?? true,
      description: props.description,
      metadata: props.metadata,
      snapshotApiVersion: props.snapshotApiVersion,
      amazonEventBridge: {
        awsAccountId,
        awsRegion,
      },
    });

    this.destinationId = this.customResource.getAttString('DestinationId');
    this.status = this.customResource.getAttString('Status');
    this.eventSourceArn = this.customResource.getAttString('AwsEventSourceArn');
    this.eventSourceName = this.customResource.getAttString('AwsEventSourceName');
    this.eventSourceStatus = this.customResource.getAttString('AwsEventSourceStatus');
    this.eventBus = new events.EventBus(this, 'EventBus', {
      eventSourceName: this.eventSourceName,
    });
    this.stripeEventDestinationFingerprint = {
      type: 'amazon_eventbridge',
      target: `${awsAccountId}/${awsRegion}`,
      apiKeyParameterName: props.apiKeyParameter.parameterName,
      eventsFrom: props.eventsFrom ?? ['@self'],
      enabledEvents: props.enabledEvents,
    };

    assertNoOverlappingDestination(this);
  }
}
