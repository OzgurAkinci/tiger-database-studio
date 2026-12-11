import { Entry } from '@napi-rs/keyring';

import { CredentialService } from './credential.service';

jest.mock('@napi-rs/keyring', () => {
  const store = new Map<string, string>();
  const key = (service: string, user: string) => `${user}.${service}`;
  const Entry = jest.fn((service: string, user: string) => ({
    setPassword: (secret: string) => store.set(key(service, user), secret),
    getPassword: () => store.get(key(service, user)) ?? null,
    deletePassword: () => store.delete(key(service, user)),
  }));
  (Entry as unknown as { withTarget: jest.Mock }).withTarget = jest.fn();
  return { Entry };
});

const EntryMock = Entry as unknown as jest.Mock & { withTarget: jest.Mock };

describe('CredentialService', () => {
  const platform = process.platform;
  const setPlatform = (value: NodeJS.Platform) =>
    Object.defineProperty(process, 'platform', { value, configurable: true });

  afterEach(() => {
    setPlatform(platform);
    EntryMock.mockClear();
  });

  it('names Windows entries tiger-database-studio.connection-<id>', () => {
    setPlatform('win32');
    const service = new CredentialService();

    service.savePassword('abc', 'secret');
    service.saveSshSecret('abc', 'key');

    expect(EntryMock).toHaveBeenCalledWith('connection-abc', 'tiger-database-studio');
    expect(EntryMock).toHaveBeenCalledWith('connection-abc-ssh', 'tiger-database-studio');
    expect(service.getPassword('abc')).toBe('secret');
    expect(service.getSshSecret('abc')).toBe('key');
  });

  it('keeps the app name as the service on other platforms', () => {
    setPlatform('darwin');
    const service = new CredentialService();

    service.savePassword('def', 'secret');

    expect(EntryMock).toHaveBeenCalledWith('tiger-database-studio', 'connection-def');
    expect(service.getPassword('def')).toBe('secret');
  });

  it('never uses Entry.withTarget, which stores an empty secret on Windows', () => {
    setPlatform('win32');
    const service = new CredentialService();

    service.savePassword('ghi', 'secret');
    service.getPassword('ghi');
    service.deletePassword('ghi');

    expect(EntryMock.withTarget).not.toHaveBeenCalled();
    expect(service.getPassword('ghi')).toBeNull();
  });
});
