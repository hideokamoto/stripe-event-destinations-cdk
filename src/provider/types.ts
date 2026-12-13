export type StripeDestinationType = 'webhook_endpoint' | 'amazon_eventbridge';
export type StripeEventPayload = 'thin' | 'snapshot';
export type StripeDestinationStatus = 'enabled' | 'disabled';
export type AwsEventSourceStatus = 'active' | 'deleted' | 'pending' | 'unknown';
export type StripeEventSourceScope =
  '@self' | '@accounts' | '@organization_members' | '@organization_members/@accounts';

export interface EventDestinationResult {
  physicalResourceId: string;
  data?: Record<string, string>;
}

export interface EventDestinationProperties {
  type: StripeDestinationType;
  name: string;
  enabledEvents: string[];
  eventPayload: StripeEventPayload;
  eventsFrom?: StripeEventSourceScope[] | undefined;
  enabled: boolean;
  description?: string | undefined;
  metadata?: Record<string, string> | undefined;
  snapshotApiVersion?: string | undefined;
  webhookEndpointUrl?: string | undefined;
  amazonEventBridge?:
    | {
        awsAccountId: string;
        awsRegion: string;
      }
    | undefined;
  signingSecretParameterPrefix: string;
  signingSecretParameterArnPrefix: string;
}

export interface StripeEventDestination {
  id: string;
  type: StripeDestinationType;
  status: StripeDestinationStatus;
  enabled_events: string[];
  event_payload: StripeEventPayload;
  events_from?: string[] | undefined;
  name: string;
  description?: string | undefined;
  metadata: Record<string, string>;
  snapshot_api_version?: string | undefined;
  webhook_endpoint?:
    | {
        url?: string | undefined;
        signing_secret?: string | undefined;
      }
    | undefined;
  amazon_eventbridge?:
    | {
        aws_account_id: string;
        aws_event_source_arn: string;
        aws_event_source_status: AwsEventSourceStatus;
      }
    | undefined;
}
