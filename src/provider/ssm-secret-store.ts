import {
  AddTagsToResourceCommand,
  DeleteParameterCommand,
  GetParameterCommand,
  PutParameterCommand,
  type Tag,
} from '@aws-sdk/client-ssm';
import type { SecretStore } from './event-destination-service';

export interface SsmClientLike {
  send(command: unknown): Promise<unknown>;
}

export class SsmSecretStore implements SecretStore {
  constructor(private readonly client: SsmClientLike) {}

  async getSecret(name: string): Promise<string> {
    const response = (await this.client.send(
      new GetParameterCommand({ Name: name, WithDecryption: true }),
    )) as { Parameter?: { Value?: string } };

    const value = response.Parameter?.Value;
    if (!value) throw new Error(`SSM parameter ${name} has no value`);
    return value;
  }

  async putSecureString(
    name: string,
    value: string,
    tags: Record<string, string> = {},
  ): Promise<void> {
    const tagList: Tag[] = [
      { Key: 'ManagedBy', Value: 'stripe-event-destinations-cdk' },
      ...Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
    ];

    await this.client.send(
      new PutParameterCommand({
        Name: name,
        Value: value,
        Type: 'SecureString',
        Tier: 'Standard',
        Overwrite: true,
      }),
    );
    await this.client.send(
      new AddTagsToResourceCommand({
        ResourceType: 'Parameter',
        ResourceId: name,
        Tags: tagList,
      }),
    );
  }

  async deleteParameter(name: string): Promise<void> {
    try {
      await this.client.send(new DeleteParameterCommand({ Name: name }));
    } catch (error) {
      if (!isParameterNotFound(error)) throw error;
    }
  }
}

function isParameterNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'ParameterNotFound'
  );
}
