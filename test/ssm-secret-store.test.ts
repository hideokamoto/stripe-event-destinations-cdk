import {
  AddTagsToResourceCommand,
  DeleteParameterCommand,
  GetParameterCommand,
  ParameterNotFound,
  PutParameterCommand,
} from '@aws-sdk/client-ssm';
import { describe, expect, it } from 'vitest';
import { type SsmClientLike, SsmSecretStore } from '../src/provider/ssm-secret-store';

class FakeSsmClient implements SsmClientLike {
  readonly commands: unknown[] = [];
  failWith: unknown;

  async send(command: unknown): Promise<unknown> {
    this.commands.push(command);
    if (this.failWith) {
      const error = this.failWith;
      this.failWith = undefined;
      throw error;
    }
    if (command instanceof GetParameterCommand) {
      return { Parameter: { Value: 'rk_test_secret' } };
    }
    return {};
  }
}

describe('SsmSecretStore', () => {
  it('reads SecureString parameters with decryption', async () => {
    const client = new FakeSsmClient();
    const store = new SsmSecretStore(client);

    await expect(store.getSecret('/stripe/api-key')).resolves.toBe('rk_test_secret');

    expect(client.commands[0]).toBeInstanceOf(GetParameterCommand);
    expect((client.commands[0] as GetParameterCommand).input).toEqual({
      Name: '/stripe/api-key',
      WithDecryption: true,
    });
  });

  it('writes SecureString values before applying ownership tags so overwrite retries remain valid', async () => {
    const client = new FakeSsmClient();
    const store = new SsmSecretStore(client);

    await store.putSecureString(
      '/stripe/event-destinations/ed_test_1/signing-secret',
      'whsec_test',
      { DestinationId: 'ed_test_1' },
    );

    expect(client.commands[0]).toBeInstanceOf(PutParameterCommand);
    expect((client.commands[0] as PutParameterCommand).input).toEqual({
      Name: '/stripe/event-destinations/ed_test_1/signing-secret',
      Value: 'whsec_test',
      Type: 'SecureString',
      Tier: 'Standard',
      Overwrite: true,
    });
    expect(client.commands[1]).toBeInstanceOf(AddTagsToResourceCommand);
    expect((client.commands[1] as AddTagsToResourceCommand).input).toEqual({
      ResourceId: '/stripe/event-destinations/ed_test_1/signing-secret',
      ResourceType: 'Parameter',
      Tags: [
        { Key: 'ManagedBy', Value: 'stripe-event-destinations-cdk' },
        { Key: 'DestinationId', Value: 'ed_test_1' },
      ],
    });
  });

  it('ignores missing parameters when deleting', async () => {
    const client = new FakeSsmClient();
    client.failWith = new ParameterNotFound({ $metadata: {}, message: 'missing' });
    const store = new SsmSecretStore(client);

    await expect(
      store.deleteParameter('/stripe/event-destinations/ed_test_1/signing-secret'),
    ).resolves.toBeUndefined();

    expect(client.commands[0]).toBeInstanceOf(DeleteParameterCommand);
  });
});
