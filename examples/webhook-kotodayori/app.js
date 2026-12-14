const path = require('node:path');
const cdk = require('aws-cdk-lib');
const iam = require('aws-cdk-lib/aws-iam');
const lambda = require('aws-cdk-lib/aws-lambda');
const nodejs = require('aws-cdk-lib/aws-lambda-nodejs');
const logs = require('aws-cdk-lib/aws-logs');
const ssm = require('aws-cdk-lib/aws-ssm');
const {
  StripeWebhookDestination,
  STRIPE_SIGNING_SECRET_PARAMETER_PREFIX,
} = require('stripe-event-destinations-cdk');

class StripeWebhookKotodayoriExampleStack extends cdk.Stack {
  constructor(scope, id, props) {
    super(scope, id, props);

    const signingSecretParameterNamespace = 'cdk-webhook-kotodayori-example';
    const signingSecretParameterPrefix = `${STRIPE_SIGNING_SECRET_PARAMETER_PREFIX}/${signingSecretParameterNamespace}`;
    const apiKeyParameterName = process.env.STRIPE_API_KEY_PARAMETER_NAME || '/stripe/test/api-key';
    const apiKeyParameter = ssm.StringParameter.fromSecureStringParameterAttributes(
      this,
      'StripeApiKey',
      { parameterName: apiKeyParameterName },
    );

    const logGroup = new logs.LogGroup(this, 'StripeWebhookReceiverLogGroup', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const receiver = new nodejs.NodejsFunction(this, 'StripeWebhookReceiver', {
      entry: path.join(__dirname, 'src', 'handler.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 128,
      timeout: cdk.Duration.seconds(10),
      logGroup,
      environment: {
        STRIPE_SIGNING_SECRET_PARAMETER_PREFIX: signingSecretParameterPrefix,
      },
      bundling: {
        minify: true,
        sourceMap: false,
        bundleAwsSDK: true,
      },
    });

    receiver.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParametersByPath'],
        resources: [
          this.formatArn({
            service: 'ssm',
            resource: 'parameter',
            resourceName: signingSecretParameterPrefix.slice(1),
          }),
        ],
      }),
    );

    const functionUrl = receiver.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
    });

    const destination = new StripeWebhookDestination(this, 'StripeWebhook', {
      apiKeyParameter,
      name: 'cdk-example-kotodayori-customer-created-webhook',
      url: functionUrl.url,
      enabledEvents: ['customer.created'],
      eventPayload: 'snapshot',
      signingSecretParameterNamespace,
    });

    new cdk.CfnOutput(this, 'DestinationId', { value: destination.destinationId });
    new cdk.CfnOutput(this, 'FunctionUrl', { value: functionUrl.url });
    new cdk.CfnOutput(this, 'SigningSecretParameterPrefix', {
      value: signingSecretParameterPrefix,
    });
    new cdk.CfnOutput(this, 'LogGroupName', { value: logGroup.logGroupName });
  }
}

const app = new cdk.App();
new StripeWebhookKotodayoriExampleStack(app, 'StripeWebhookKotodayoriExampleStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
  },
});
app.synth();
