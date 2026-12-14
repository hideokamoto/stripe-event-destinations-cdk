const cdk = require('aws-cdk-lib');
const events = require('aws-cdk-lib/aws-events');
const targets = require('aws-cdk-lib/aws-events-targets');
const logs = require('aws-cdk-lib/aws-logs');
const ssm = require('aws-cdk-lib/aws-ssm');
const { StripeEventBridgeDestination } = require('stripe-event-destinations-cdk');

class StripeEventBridgeExampleStack extends cdk.Stack {
  constructor(scope, id, props) {
    super(scope, id, props);

    const apiKeyParameterName = process.env.STRIPE_API_KEY_PARAMETER_NAME || '/stripe/test/api-key';
    const apiKeyParameter = ssm.StringParameter.fromSecureStringParameterAttributes(
      this,
      'StripeApiKey',
      { parameterName: apiKeyParameterName },
    );

    const destination = new StripeEventBridgeDestination(this, 'StripeEvents', {
      apiKeyParameter,
      name: 'cdk-example-customer-created',
      enabledEvents: ['customer.created'],
      eventPayload: 'snapshot',
    });

    const logGroup = new logs.LogGroup(this, 'StripeEventsLogGroup', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new events.Rule(this, 'StripeCustomerCreatedRule', {
      eventBus: destination.eventBus,
      eventPattern: {
        source: [destination.eventSourceName],
        detailType: ['customer.created'],
      },
      targets: [new targets.CloudWatchLogGroup(logGroup)],
    });

    new cdk.CfnOutput(this, 'DestinationId', { value: destination.destinationId });
    new cdk.CfnOutput(this, 'EventSourceName', { value: destination.eventSourceName });
    new cdk.CfnOutput(this, 'EventBusName', { value: destination.eventBus.eventBusName });
    new cdk.CfnOutput(this, 'LogGroupName', { value: logGroup.logGroupName });
  }
}

const app = new cdk.App();
new StripeEventBridgeExampleStack(app, 'StripeEventBridgeExampleStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
  },
});
app.synth();
