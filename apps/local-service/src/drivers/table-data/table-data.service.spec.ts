import { BadGatewayException } from '@nestjs/common';

import type { ConnectionContextService } from '../connection-context.service';
import { isMissingMemberError } from '../db2i.driver';
import { explainBridgeError, JdbcBridgeError } from '../jdbc/jdbc-bridge';
import { db2iDialect } from '../sql-dialects';
import { makeProfile } from '../test-helpers';
import { TableDataService } from './table-data.service';

const NO_MEMBER =
  '[SQL0204] *FIRST in *N type *MEM not found. Cause . . . . . :   *FIRST in *N type *MEM was not found.';

function serviceWith(executeQuery: () => Promise<unknown>) {
  const driver = {
    dialect: db2iDialect,
    getColumns: async () => [
      { name: 'SRCSEQ', dataType: 'NUMERIC(6,2)', nullable: false, defaultValue: null, isPrimaryKey: false, isForeignKey: false },
      { name: 'SRCDTA', dataType: 'CHAR(80)', nullable: false, defaultValue: null, isPrimaryKey: false, isForeignKey: false },
    ],
    executeQuery: jest.fn(executeQuery),
    isEmptyTableError: isMissingMemberError,
  };

  const context = {
    resolve: async () => ({ connection: makeProfile({ type: 'db2i' }), password: null, driver }),
  } as unknown as ConnectionContextService;

  return { service: new TableDataService(context), driver };
}

describe('TableDataService on IBM i files without members', () => {
  it('shows an empty table instead of SQL0204 *MEM not found', async () => {
    const { service, driver } = serviceWith(async () => {
      throw new JdbcBridgeError(explainBridgeError(NO_MEMBER), '42704', -204);
    });

    const result = await service.getRows('c1', 'RU9201', 'QDDSSRC', {});

    expect(result).toMatchObject({
      columns: ['SRCSEQ', 'SRCDTA'],
      rows: [],
      totalCount: 0,
      hasMore: false,
    });
    expect(driver.executeQuery).toHaveBeenCalledTimes(2);
  });

  it('still reports other errors', async () => {
    const { service } = serviceWith(async () => {
      throw new JdbcBridgeError('[SQL0551] Not authorized to object QDDSSRC.', '42501', -551);
    });

    await expect(service.getRows('c1', 'RU9201', 'QDDSSRC', {})).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('explains the error when the file is queried directly', () => {
    expect(explainBridgeError(NO_MEMBER)).toMatch(/^This file has no members.*\[SQL0204\]/);
  });
});
