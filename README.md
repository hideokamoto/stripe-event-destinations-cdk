# stripe-event-destinations-cdk

Stripe v2 Event DestinationsをAWS CDKのcustom resourceで宣言的に管理するTypeScript専用ライブラリです。

現在はCDK内蔵custom resource版です。CloudFormation Registry公開版、jsii/multi-language対応、v1 `WebhookEndpoint` APIにはまだ対応していません。

## できること

- `StripeWebhookDestination`: Stripe v2の `webhook_endpoint` destinationを作成する
- `StripeEventBridgeDestination`: Stripe v2の `amazon_eventbridge` destinationを作成し、対応するpartner event busを同じスタックに作成する
- Webhook signing secretを `/stripe/event-destinations/<destination-id>/signing-secret` にSSM SecureStringとして保存する
- signing secret本体をCloudFormationテンプレートやスタック出力に出さず、parameter name/ARNだけを参照する
- 同一スタック内で重複配送になるdestinationの組み合わせをsynth時に拒否する

## 前提

- Node.js 22以降
- pnpm 9以降
- AWS CDK bootstrap済みのAWSアカウント
- Stripe v2 Event Destinationsを操作できるStripe APIキー
- Stripe APIキーを事前にSSM SecureStringへ登録していること

テスト用途なら `rk_test_...` のrestricted keyを使ってください。少なくともEvent Destinationsのwrite権限が必要です。後述の `customer.created` をcurlで発生させる場合は、Customersのwrite権限も必要です。本番用には必要最小限の権限だけを持つrestricted keyを使ってください。

## ライブラリのインストール

npm公開前のため、今はGitHubからインストールします。

```bash
pnpm add github:hideokamoto/stripe-event-destinations-cdk aws-cdk-lib constructs
```

GitHub経由のインストール時に `prepack` が実行され、`dist/` とLambda assetが生成されます。

## Stripe APIキーの登録

CDKはAPIキー本体を受け取りません。SSM SecureStringのparameter名だけを参照します。parameterはdeploy先と同じAWSアカウント/リージョンへ登録してください。

まず次を実行し、画面に表示されない入力へStripeキーを貼り付けてEnterを押します。キーを `export` 行へ直接書くとシェル履歴へ残るため、ここでは対話入力にします。

```bash
read -s STRIPE_TEST_SECRET_KEY
```

続いて次を実行します。

```bash
export AWS_PROFILE=使うAWSプロファイル名
export AWS_REGION=ap-northeast-1
export STRIPE_TEST_SECRET_KEY
aws ssm put-parameter --name /stripe/test/api-key --type SecureString --value "$STRIPE_TEST_SECRET_KEY" --overwrite
```

このキーはGitへコミットしないでください。`--overwrite`を付けているため、既存parameterを同じ名前で更新できます。

## EventBridgeサンプルをdeployして試す

`examples/basic` は `customer.created` をAmazon EventBridgeで受け取り、CloudWatch Logsへ書き込む最小構成です。

### 1. リポジトリを取得して依存関係を入れる

```bash
git clone https://github.com/hideokamoto/stripe-event-destinations-cdk.git
cd stripe-event-destinations-cdk
corepack pnpm install
corepack pnpm build
cd examples/basic
corepack pnpm install
```

### 2. AWS環境を選ぶ

```bash
export AWS_PROFILE=使うAWSプロファイル名
export AWS_REGION=ap-northeast-1
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
```

`aws sts get-caller-identity` が失敗する場合は、先にAWS CLIの認証を済ませてください。

### 3. 必要ならCDK bootstrapする

そのAWSアカウント/リージョンで初めてCDKを使う場合だけ実行します。

```bash
corepack pnpm exec cdk bootstrap aws://$CDK_DEFAULT_ACCOUNT/$AWS_REGION
```

### 4. CloudFormationテンプレートを確認する

```bash
corepack pnpm synth
```

`Custom::StripeEventDestination`、`AWS::Events::EventBus`、`AWS::Events::Rule`、`AWS::Logs::LogGroup` が生成されれば成功です。

### 5. deployする

```bash
corepack pnpm deploy
```

deploy時にStripe側へEventBridge destinationが作成され、AWS側にpartner event busとCloudWatch Logsへのruleが作成されます。

### 6. Stripeでテストイベントを発生させる

テストキーを使っているStripeアカウントでcustomerを作ります。

```bash
curl https://api.stripe.com/v1/customers -u "$STRIPE_TEST_SECRET_KEY:" -d email=cdk-example@example.com -d name="CDK Example"
```

### 7. CloudWatch Logsを確認する

```bash
LOG_GROUP_NAME=$(aws cloudformation describe-stacks --stack-name StripeEventBridgeExampleStack --query "Stacks[0].Outputs[?OutputKey=='LogGroupName'].OutputValue" --output text)
aws logs filter-log-events --log-group-name "$LOG_GROUP_NAME" --limit 5
```

反映まで数十秒かかることがあります。`detail-type`が `customer.created`、`source`が `aws.partner/stripe.com/...` のイベントが見えれば受信成功です。

### 8. 片付ける

```bash
corepack pnpm destroy
```

スタック削除時にStripe側のdestinationも削除されます。自分で登録した `/stripe/test/api-key` は必要なければ別途削除してください。

```bash
aws ssm delete-parameter --name /stripe/test/api-key
```

## Webhook署名検証サンプルをdeployして試す

`examples/webhook` はLambda Function URLで `customer.created` を受け取ります。Lambdaは `Stripe-Signature` headerの `v1` HMACをraw bodyに対して検証し、検証できたrequestだけevent IDとevent typeをCloudWatch Logsへ書きます。Function URLはpublicですが、署名がないrequestや署名が不正なrequestは400を返します。

destination IDはdeploy中にStripeが発行します。そのため、destination IDを含むparameter名を受信Lambdaの環境変数へ直接入れると、Lambda URLを使うdestinationとの間で循環依存になります。このサンプルは `signingSecretParameterNamespace` で `/stripe/event-destinations/cdk-webhook-example` を指定し、その配下のsecretを `GetParametersByPath` で読みます。destination replacement中も旧secretと新secretを順に試せます。

namespaceは受信Lambdaごとに一意にしてください。deploy後に変更するとdestinationはreplaceされます。受信側の設定変更中は署名検証が一時的に失敗することがあるため、通常は変更しないでください。

### 1. リポジトリを取得して依存関係を入れる

```bash
git clone https://github.com/hideokamoto/stripe-event-destinations-cdk.git
cd stripe-event-destinations-cdk
corepack pnpm install
corepack pnpm build
cd examples/webhook
corepack pnpm install
```

### 2. AWS環境とStripe APIキーを準備する

「Stripe APIキーの登録」とEventBridgeサンプルの「AWS環境を選ぶ」「必要ならCDK bootstrapする」を先に済ませてください。

### 3. CloudFormationテンプレートを確認する

```bash
corepack pnpm synth
```

`Custom::StripeEventDestination`、`AWS::Lambda::Function`、`AWS::Lambda::Url`、`AWS::Logs::LogGroup` が生成されれば成功です。

### 4. deployする

```bash
corepack pnpm deploy
```

deploy時にStripe側へwebhook destinationが作成され、signing secretが `/stripe/event-destinations/cdk-webhook-example/<destination-id>/signing-secret` へ保存されます。

### 5. 不正な署名のrequestを拒否できることを確認する

```bash
FUNCTION_URL=$(aws cloudformation describe-stacks --stack-name StripeWebhookExampleStack --query "Stacks[0].Outputs[?OutputKey=='FunctionUrl'].OutputValue" --output text)
curl -i -X POST "$FUNCTION_URL" -H 'content-type: application/json' -H 'stripe-signature: t=1,v1=invalid' --data '{}'
```

HTTP 400と `invalid stripe signature` が返れば成功です。

### 6. Stripeでテストイベントを発生させる

```bash
curl https://api.stripe.com/v1/customers -u "$STRIPE_TEST_SECRET_KEY:" -d email=cdk-webhook-example@example.com -d name="CDK Webhook Example"
```

### 7. CloudWatch Logsを確認する

```bash
LOG_GROUP_NAME=$(aws cloudformation describe-stacks --stack-name StripeWebhookExampleStack --query "Stacks[0].Outputs[?OutputKey=='LogGroupName'].OutputValue" --output text)
aws logs filter-log-events --log-group-name "$LOG_GROUP_NAME" --limit 10
```

反映まで数十秒かかることがあります。`stripe_event_received` と `customer.created` が見えれば署名検証付き受信は成功です。signing secret本体はログへ出さないでください。

### 8. 片付ける

```bash
corepack pnpm destroy
```

スタック削除時にStripe側のdestinationとsigning secret parameterも削除されます。自分で登録した `/stripe/test/api-key` は必要なければ別途削除してください。


## Kotodayori版Webhookサンプルをdeployして試す

`examples/webhook-kotodayori` は、`examples/webhook` と同じ構成をKotodayoriで実装したサンプルです。`@kotodayori/lambda` がLambda Function URLのrequestを受け取り、`@kotodayori/stripe` が署名検証とevent parsingを行い、`customer.created` のhandlerへroutingします。

使い分けは次のとおりです。

| サンプル | 用途 |
| --- | --- |
| `examples/webhook` | Constructがsigning secretを正しく配置し、受信側がraw bodyを検証できることを確認する最小構成 |
| `examples/webhook-kotodayori` | Kotodayoriのverifier/routerを使うアプリケーション側実装の例 |

このサンプルは `eventPayload: 'snapshot'` 前提です。Kotodayori 2.xの `createStripeVerifier` はStripe SDKの `constructEventAsync` を使うため、v2 thin event notificationには対応していません。thin eventsを使う場合は `parseEventNotification` ベースの実装が必要です。

Kotodayoriのverifier自体は単一secretを受け取ります。このサンプルはnamespace配下のsecretを毎回読み、旧secretと新secretを順に試すadapterを挟んでいます。destination replacement中の検証失敗を減らすためです。署名検証ではStripe APIを呼ばないため、受信LambdaにはStripe APIキーの読み取り権限を付けていません。SDK初期化用のdummy keyだけをコードへ埋め込んでいます。

### 1. リポジトリを取得して依存関係を入れる

```bash
git clone https://github.com/hideokamoto/stripe-event-destinations-cdk.git
cd stripe-event-destinations-cdk
corepack pnpm install
corepack pnpm build
cd examples/webhook-kotodayori
corepack pnpm install
```

### 2. AWS環境とStripe APIキーを準備する

「Stripe APIキーの登録」とEventBridgeサンプルの「AWS環境を選ぶ」「必要ならCDK bootstrapする」を先に済ませてください。

### 3. CloudFormationテンプレートを確認する

```bash
corepack pnpm synth
```

`Custom::StripeEventDestination`、`AWS::Lambda::Function`、`AWS::Lambda::Url`、`AWS::Logs::LogGroup` が生成されれば成功です。

### 4. deployする

```bash
corepack pnpm deploy
```

deploy時にStripe側へwebhook destinationが作成され、signing secretが `/stripe/event-destinations/cdk-webhook-kotodayori-example/<destination-id>/signing-secret` へ保存されます。

### 5. 不正な署名のrequestを拒否できることを確認する

```bash
FUNCTION_URL=$(aws cloudformation describe-stacks --stack-name StripeWebhookKotodayoriExampleStack --query "Stacks[0].Outputs[?OutputKey=='FunctionUrl'].OutputValue" --output text)
curl -i -X POST "$FUNCTION_URL" -H 'content-type: application/json' -H 'stripe-signature: t=1,v1=invalid' --data '{}'
```

HTTP 400と `Verification failed` が返れば成功です。

### 6. Stripeでテストイベントを発生させる

```bash
curl https://api.stripe.com/v1/customers -u "$STRIPE_TEST_SECRET_KEY:" -d email=cdk-kotodayori-example@example.com -d name="CDK Kotodayori Example"
```

### 7. CloudWatch Logsを確認する

```bash
LOG_GROUP_NAME=$(aws cloudformation describe-stacks --stack-name StripeWebhookKotodayoriExampleStack --query "Stacks[0].Outputs[?OutputKey=='LogGroupName'].OutputValue" --output text)
aws logs filter-log-events --log-group-name "$LOG_GROUP_NAME" --limit 10
```

反映まで数十秒かかることがあります。`stripe_event_received`、`customer.created`、`customerId` が見えれば、Kotodayori経由の署名検証付き受信は成功です。signing secret本体はログへ出さないでください。

### 8. 片付ける

```bash
corepack pnpm destroy
```

スタック削除時にStripe側のdestinationとsigning secret parameterも削除されます。自分で登録した `/stripe/test/api-key` は必要なければ別途削除してください。

## 自分のCDKスタックで使う

### Amazon EventBridgeに送る

```ts
import { Stack } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { StripeEventBridgeDestination } from 'stripe-event-destinations-cdk';

const apiKeyParameter = ssm.StringParameter.fromSecureStringParameterAttributes(
  stack,
  'StripeApiKey',
  { parameterName: '/stripe/test/api-key' },
);

const destination = new StripeEventBridgeDestination(stack, 'StripeEvents', {
  apiKeyParameter,
  name: 'customer-created',
  enabledEvents: ['customer.created'],
  eventPayload: 'snapshot',
});

const logGroup = new logs.LogGroup(stack, 'StripeEventsLogGroup');

new events.Rule(stack, 'StripeCustomerCreatedRule', {
  eventBus: destination.eventBus,
  eventPattern: {
    source: [destination.eventSourceName],
    detailType: ['customer.created'],
  },
  targets: [new targets.CloudWatchLogGroup(logGroup)],
});
```

`region`と`account`を省略するとCDK stackの値を使います。通常は省略で問題ありません。

### Webhook URLに送る

```ts
import { Stack } from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { StripeWebhookDestination } from 'stripe-event-destinations-cdk';

const apiKeyParameter = ssm.StringParameter.fromSecureStringParameterAttributes(
  stack,
  'StripeApiKey',
  { parameterName: '/stripe/test/api-key' },
);

const destination = new StripeWebhookDestination(stack, 'StripeWebhook', {
  apiKeyParameter,
  name: 'customer-created-webhook',
  url: 'https://example.com/stripe/webhook',
  enabledEvents: ['customer.created'],
  eventPayload: 'snapshot',
  signingSecretParameterNamespace: 'customer-webhook',
});
```

signing secretは作成時だけStripeから返されます。このライブラリはそれをSSM SecureStringへ保存し、secret本体はテンプレートに出しません。`signingSecretParameterNamespace`を指定すると、保存先は `/stripe/event-destinations/<namespace>/<destination-id>/signing-secret` になります。namespaceは受信側ごとに一意にし、deploy後は通常変更しないでください。

受信Lambdaを同じスタックで作り、そのLambda Function URLをdestinationへ渡す場合は、`examples/webhook`のようにnamespace配下を `GetParametersByPath`で読んでください。`destination.signingSecretParameterName`をLambdaの環境変数へ入れると、destination IDとLambda URLの間で循環依存になります。

受信側が既存URLなどdestinationへ依存しない場合は、特定のparameterだけを読む権限を付けられます。

```ts
destination.grantSigningSecretRead(lambdaFunction);
lambdaFunction.addEnvironment(
  'STRIPE_SIGNING_SECRET_PARAMETER_NAME',
  destination.signingSecretParameterName,
);
```

Lambda内ではsecret値を環境変数へ直接入れず、実行時にSSMから読んで署名検証してください。

## 共通プロパティ

| プロパティ | 必須 | 意味 |
| --- | --- | --- |
| `apiKeyParameter` | 必須 | Stripe APIキーを入れた既存SSM SecureString parameter |
| `name` | 必須 | Stripe destination名 |
| `enabledEvents` | 必須 | 購読するStripe event type |
| `eventPayload` | 必須 | `snapshot` または `thin` |
| `eventsFrom` | 任意 | `@self`などのscope。省略時は `@self` |
| `enabled` | 任意 | `false`なら作成後にdisabledへする。既定は `true` |
| `description` | 任意 | Stripe destinationの説明 |
| `metadata` | 任意 | Stripe metadata |
| `snapshotApiVersion` | 任意 | `snapshot`時のStripe API version |

`StripeWebhookDestination`は `url`が必須です。`signingSecretParameterNamespace`は任意で、受信側ごとのsecret保存namespaceを作ります。`StripeEventBridgeDestination`は必要な場合だけ `account`と`region`を指定できます。

## ローカル開発

```bash
corepack pnpm install
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
```

サンプルのsynthは次で確認できます。

```bash
cd examples/basic
corepack pnpm install
corepack pnpm synth

cd ../webhook
corepack pnpm install
corepack pnpm synth
```

## 現在の制限

- Stripe v2 Event Destinations専用です
- TypeScript CDK専用です
- CloudFormation Registry公開版はまだありません
- CDK custom resourceのため、CloudFormation Registry native typeほど強いdrift検知はありません
- Stripeの作成上限やイベント種別の制約はStripe側の仕様に従います
- Webhook URLはHTTPSの公開到達可能URLを使ってください。`example.com`でもdestination作成はできますが、実際のイベント処理はできません
