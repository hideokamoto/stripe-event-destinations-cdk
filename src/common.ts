import { Stack } from 'aws-cdk-lib';
import type * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import type {
  StripeDestinationType,
  StripeEventPayload,
  StripeEventSourceScope,
} from './provider/types';

export interface StripeEventDestinationCommonProps {
  readonly apiKeyParameter: ssm.IParameter;
  readonly name: string;
  readonly enabledEvents: string[];
  readonly eventPayload: StripeEventPayload;
  readonly eventsFrom?: StripeEventSourceScope[];
  readonly enabled?: boolean;
  readonly description?: string;
  readonly metadata?: Record<string, string>;
  readonly snapshotApiVersion?: string;
}

interface DestinationFingerprint {
  readonly type: StripeDestinationType;
  readonly target: string;
  readonly apiKeyParameterName: string;
  readonly eventsFrom: StripeEventSourceScope[];
  readonly enabledEvents: string[];
}

interface ConflictParticipant extends Construct {
  readonly stripeEventDestinationFingerprint: DestinationFingerprint;
}

export function validateCommonProps(props: StripeEventDestinationCommonProps): void {
  if (props.enabledEvents.length === 0) {
    throw new Error('enabledEvents must contain at least one event type');
  }
  if (props.eventPayload === 'thin' && props.snapshotApiVersion !== undefined) {
    throw new Error('snapshotApiVersion cannot be used when eventPayload is thin');
  }
  if (props.eventsFrom !== undefined && props.eventsFrom.length === 0) {
    throw new Error('eventsFrom cannot be empty');
  }
}

export function assertNoOverlappingDestination(self: ConflictParticipant): void {
  for (const child of Stack.of(self).node.findAll()) {
    if (!isConflictParticipant(child) || child === self) continue;
    const other = child.stripeEventDestinationFingerprint;
    const current = self.stripeEventDestinationFingerprint;
    if (!conflicts(current, other)) continue;

    throw new Error(
      `overlapping Stripe event subscriptions in one stack: ${other.type} targets ${other.target} ` +
        `and ${current.target} both subscribe to overlapping enabledEvents`,
    );
  }
}

function isConflictParticipant(value: unknown): value is ConflictParticipant {
  return (
    value instanceof Construct &&
    'stripeEventDestinationFingerprint' in value &&
    typeof value.stripeEventDestinationFingerprint === 'object'
  );
}

function conflicts(left: DestinationFingerprint, right: DestinationFingerprint): boolean {
  return (
    left.type === right.type &&
    left.target === right.target &&
    left.apiKeyParameterName === right.apiKeyParameterName &&
    overlappingScopes(left.eventsFrom, right.eventsFrom) &&
    overlappingEvents(left.enabledEvents, right.enabledEvents)
  );
}

function overlappingScopes(
  left: StripeEventSourceScope[] | undefined,
  right: StripeEventSourceScope[] | undefined,
): boolean {
  const rightScopes = right ?? ['@self'];
  return (left ?? ['@self']).some((scope) => rightScopes.includes(scope));
}

function overlappingEvents(left: string[], right: string[]): boolean {
  if (left.includes('*') || right.includes('*')) return true;
  return left.some((event) => right.includes(event));
}
