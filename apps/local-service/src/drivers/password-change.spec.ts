import { BadRequestException } from '@nestjs/common';

import type { CredentialService } from '../credentials/credential.service';
import type { ConnectionContextService } from './connection-context.service';
import {
  describeClickHousePasswordError,
  describeIbmiPasswordError,
  describeMySqlPasswordError,
  describeOraclePasswordError,
  describePostgresPasswordError,
  describeSqlServerPasswordError,
  PasswordChangeError,
} from './password-change';
import { PasswordChangeService } from './password-change.service';
import { makeProfile } from './test-helpers';

describe('SQL Server password change errors', () => {
  it('explains a wrong current password', () => {
    const body = describeSqlServerPasswordError(
      { code: 'ELOGIN', message: "Login failed for user 'app'." },
      'app',
    );
    expect(body).toMatchObject({ title: 'Current password is incorrect', errorNumber: null });
    expect(body.serverMessage).toBe("Login failed for user 'app'.");
  });

  it('recognizes sign-in errors from their text when there is no number', () => {
    const expired = describeSqlServerPasswordError(
      { code: 'ELOGIN', message: "Login failed for user 'app'. Reason: The password of the account has expired." },
      'app',
    );
    expect(expired).toMatchObject({ title: 'Password has expired', errorNumber: 18487 });
  });

  it('explains permission and policy errors with the server message', () => {
    const denied = describeSqlServerPasswordError(
      { number: 15151, message: "Cannot alter the login 'app', because it does not exist or you do not have permission." },
      'app',
    );
    expect(denied).toMatchObject({ title: 'Not allowed to change this password', errorNumber: 15151 });

    const policy = describeSqlServerPasswordError(
      {
        number: 15118,
        message: 'Password validation failed. The password does not meet the operating system policy requirements because it is not complex enough.',
      },
      'app',
    );
    expect(policy).toMatchObject({
      title: 'New password does not meet the password policy',
      message: 'The new password is not complex enough.',
    });
    expect(policy.hint).toMatch(/upper and lower case/);
  });
});

describe('password change errors of other databases', () => {
  it('explains PostgreSQL, MySQL and Oracle sign-in and policy errors', () => {
    expect(
      describePostgresPasswordError({ code: '28P01', message: 'password authentication failed for user "app"' }, 'app').title,
    ).toBe('Current password is incorrect');
    expect(describeMySqlPasswordError({ errno: 1819, message: 'Your password does not satisfy the current policy requirements' }, 'app')).toMatchObject({
      title: 'New password does not meet the password policy',
      errorNumber: 1819,
    });
    expect(describeMySqlPasswordError({ errno: 3891, message: 'Incorrect current password.' }, 'app').title).toBe(
      'Current password is incorrect',
    );
    expect(describeOraclePasswordError({ message: 'ORA-28007: the password cannot be reused' }, 'APP')).toMatchObject({
      title: 'Password was used recently',
      errorNumber: 28007,
    });
  });

  it('explains ClickHouse configuration users and IBM i security messages', () => {
    expect(
      describeClickHousePasswordError({ code: '495', message: 'Cannot update user `default` in users_xml because this storage is readonly' }, 'default').title,
    ).toBe('User is defined in the server configuration');
    expect(describeIbmiPasswordError({ message: 'Password is not correct. (return code 15)' }, 'DEVUSER').title).toBe(
      'Current password is incorrect',
    );
    expect(describeIbmiPasswordError({ message: 'Password was used previously. (return code 31)' }, 'DEVUSER').title).toBe(
      'Password was used recently',
    );
  });
});

describe('PasswordChangeService', () => {
  const connection = makeProfile({ type: 'mssql', name: 'Prod', username: 'app' });

  const setup = (changePassword?: jest.Mock) => {
    const driver = { changePassword };
    const resolve = jest.fn().mockResolvedValue({ connection, password: 'old', driver });
    const savePassword = jest.fn();
    const service = new PasswordChangeService(
      { resolve } as unknown as ConnectionContextService,
      { savePassword } as unknown as CredentialService,
    );
    return { service, resolve, savePassword };
  };

  it('changes the password with the typed current password and saves the new one', async () => {
    const changePassword = jest.fn().mockResolvedValue(undefined);
    const { service, resolve, savePassword } = setup(changePassword);

    await expect(service.change('c1', { currentPassword: 'old', newPassword: 'N3w!pass' })).resolves.toMatchObject({
      success: true,
    });
    expect(resolve).toHaveBeenCalledWith('c1', 'old');
    expect(changePassword).toHaveBeenCalledWith(connection, 'old', 'N3w!pass');
    expect(savePassword).toHaveBeenCalledWith('c1', 'N3w!pass');
  });

  it('keeps the saved password and returns the explanation when the server refuses', async () => {
    const refusal = new PasswordChangeError({
      title: 'Permission denied',
      message: 'No permission.',
      hint: null,
      serverMessage: 'denied',
      errorNumber: 15247,
    });
    const { service, savePassword } = setup(jest.fn().mockRejectedValue(refusal));

    const error = await service.change('c1', { currentPassword: 'old', newPassword: 'new' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual(refusal.body);
    expect(savePassword).not.toHaveBeenCalled();
  });

  it('rejects an unchanged password and unsupported databases', async () => {
    const { service, resolve } = setup(jest.fn());
    await expect(service.change('c1', { currentPassword: 'same', newPassword: 'same' })).rejects.toThrow(
      'must be different',
    );
    expect(resolve).not.toHaveBeenCalled();

    await expect(setup().service.change('c1', { currentPassword: 'a', newPassword: 'b' })).rejects.toThrow(
      'not supported',
    );
  });
});
