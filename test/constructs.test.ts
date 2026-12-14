import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { describe, expect, it } from 'vitest';
import { StripeEventBridgeDestination, StripeWebhookDestination } from '../src';

function testStack(): Stack {
  const app = new App();
  return new Stack(app, 'TestStack', {
    env: { account: '123456789012', region: 'ap-northeast-1' },
  });
}

function apiKey(stack: Stack): ssm.IStringParameter {
  return ssm.StringParameter.fromSecureStringParameterAttributes(stack, 'StripeApiKey', {
    parameterName: '/stripe/api-key',
  });
}

describe('StripeWebhookDestination', () => {
  it('synthesizes a custom resource without embedding secrets in the template', () => {
    const stack = testStack();
    new StripeWebhookDestination(stack, 'Destination', {
      apiKeyParameter: apiKey(stack),
      name: 'orders webhook',
      url: 'https://example.com/webhook',
      enabledEvents: ['v1.billing.meter.error_report_triggered'],
      eventPayload: 'thin',
    });

    const template = Template.fromStack(stack).toJSON();
    const customResources = template.Resources
      ? Object.values(template.Resources).filter((resource) =>
          String((resource as { Type?: string }).Type).startsWith('Custom::StripeEventDestination'),
        )
      : [];

    expect(customResources).toHaveLength(1);
    const properties = (customResources[0] as { Properties: Record<string, unknown> }).Properties;
    expect(properties).toMatchObject({
      ApiKeyParameterName: '/stripe/api-key',
      Type: 'webhook_endpoint',
      Name: 'orders webhook',
      WebhookEndpointUrl: 'https://example.com/webhook',
      EnabledEvents: ['v1.billing.meter.error_report_triggered'],
      EventPayload: 'thin',
      Enabled: true,
      SigningSecretParameterPrefix: '/stripe/event-destinations',
    });
    expect(JSON.stringify(template)).not.toContain('whsec_');
    expect(JSON.stringify(template)).not.toContain('rk_test');
  });

  it('uses an isolated signing-secret namespace without depending on the destination ID', () => {
    const stack = testStack();
    const destination = new StripeWebhookDestination(stack, 'Destination', {
      apiKeyParameter: apiKey(stack),
      name: 'orders webhook',
      url: 'https://example.com/webhook',
      enabledEvents: ['event.one'],
      eventPayload: 'thin',
      signingSecretParameterNamespace: 'orders-webhook',
    });

    const template = Template.fromStack(stack).toJSON();
    const customResource = Object.values(template.Resources).find(
      (resource) => (resource as { Type?: string }).Type === 'Custom::StripeEventDestination',
    ) as { Properties: Record<string, unknown> };

    expect(destination.signingSecretParameterPrefix).toBe(
      '/stripe/event-destinations/orders-webhook',
    );
    expect(customResource.Properties.SigningSecretParameterPrefix).toBe(
      '/stripe/event-destinations/orders-webhook',
    );
    expect(JSON.stringify(customResource.Properties.SigningSecretParameterArnPrefix)).toContain(
      'parameter/stripe/event-destinations/orders-webhook',
    );
  });

  it('rejects a signing-secret namespace that could escape the managed prefix', () => {
    const stack = testStack();

    expect(
      () =>
        new StripeWebhookDestination(stack, 'Destination', {
          apiKeyParameter: apiKey(stack),
          name: 'orders webhook',
          url: 'https://example.com/webhook',
          enabledEvents: ['event.one'],
          eventPayload: 'thin',
          signingSecretParameterNamespace: '../other',
        }),
    ).toThrow('signingSecretParameterNamespace');
  });

  it('grants the provider only the API key parameter and managed signing-secret path', () => {
    const stack = testStack();
    new StripeWebhookDestination(stack, 'Destination', {
      apiKeyParameter: apiKey(stack),
      name: 'orders webhook',
      url: 'https://example.com/webhook',
      enabledEvents: ['event.one'],
      eventPayload: 'thin',
    });

    const templateJson = JSON.stringify(Template.fromStack(stack).toJSON());

    expect(templateJson).toContain('ssm:GetParameter');
    expect(templateJson).toContain('ssm:PutParameter');
    expect(templateJson).toContain('ssm:DeleteParameter');
    expect(templateJson).toContain('parameter/stripe/event-destinations/*');
    expect(templateJson).toContain('parameter/stripe/api-key');
  });

  it('rejects another webhook destination in the same stack when URL and subscribed events overlap', () => {
    const stack = testStack();
    const key = apiKey(stack);
    const props = {
      apiKeyParameter: key,
      url: 'https://example.com/webhook',
      eventPayload: 'thin' as const,
    };

    new StripeWebhookDestination(stack, 'First', {
      ...props,
      name: 'first',
      enabledEvents: ['event.one', 'event.two'],
    });

    expect(
      () =>
        new StripeWebhookDestination(stack, 'Second', {
          ...props,
          name: 'second',
          enabledEvents: ['event.two', 'event.three'],
        }),
    ).toThrow(/overlapping Stripe event subscriptions/);
  });

  it('allows the same URL when subscriptions are disjoint', () => {
    const stack = testStack();
    const key = apiKey(stack);
    const props = {
      apiKeyParameter: key,
      url: 'https://example.com/webhook',
      eventPayload: 'thin' as const,
    };

    new StripeWebhookDestination(stack, 'First', {
      ...props,
      name: 'first',
      enabledEvents: ['event.one'],
    });
    new StripeWebhookDestination(stack, 'Second', {
      ...props,
      name: 'second',
      enabledEvents: ['event.two'],
    });

    expect(() => Template.fromStack(stack)).not.toThrow();
  });

  it('rejects overlapping account scopes even when the scope arrays are not identical', () => {
    const stack = testStack();
    const key = apiKey(stack);
    const props = {
      apiKeyParameter: key,
      url: 'https://example.com/webhook',
      eventPayload: 'thin' as const,
      enabledEvents: ['event.one'],
    };

    new StripeWebhookDestination(stack, 'First', {
      ...props,
      name: 'first',
      eventsFrom: ['@self'],
    });

    expect(
      () =>
        new StripeWebhookDestination(stack, 'Second', {
          ...props,
          name: 'second',
          eventsFrom: ['@self', '@accounts'],
        }),
    ).toThrow(/overlapping Stripe event subscriptions/);
  });
});

describe('StripeEventBridgeDestination', () => {
  it('creates a dedicated partner event bus wired to the custom resource output', () => {
    const stack = testStack();
    const destination = new StripeEventBridgeDestination(stack, 'Destination', {
      apiKeyParameter: apiKey(stack),
      name: 'stripe events',
      enabledEvents: ['event.one'],
      eventPayload: 'thin',
    });

    const template = Template.fromStack(stack).toJSON();
    const buses = Object.values(template.Resources as Record<string, { Type: string }>).filter(
      (resource) => resource.Type === 'AWS::Events::EventBus',
    );

    expect(buses).toHaveLength(1);
    const serializedBus = JSON.stringify(buses[0]);
    expect(serializedBus).toContain('EventSourceName');
    expect(serializedBus).toContain('AwsEventSourceName');
    expect(serializedBus).toContain('Fn::GetAtt');
    expect(destination.eventBus).toBeDefined();
  });

  it('rejects overlapping EventBridge destinations for the same account, region, and events', () => {
    const stack = testStack();
    const key = apiKey(stack);
    const props = {
      apiKeyParameter: key,
      eventPayload: 'thin' as const,
    };

    new StripeEventBridgeDestination(stack, 'First', {
      ...props,
      name: 'first',
      enabledEvents: ['event.one'],
    });

    expect(
      () =>
        new StripeEventBridgeDestination(stack, 'Second', {
          ...props,
          name: 'second',
          enabledEvents: ['event.one'],
        }),
    ).toThrow(/overlapping Stripe event subscriptions/);
  });
});
