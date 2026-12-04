import { buildJdbcUrl } from '../drivers/jdbc/generic-jdbc.driver';
import { makeProfile } from '../drivers/test-helpers';
import { safeJarName } from './jdbc-drivers.service';
import { assertCoordinates, jarFileName } from './maven';

describe('JDBC drivers', () => {
  it('fills the URL template from the connection', () => {
    const connection = makeProfile({
      type: 'postgresql',
      host: 'db.local',
      port: 5433,
      database: 'app',
      username: 'admin',
    });

    expect(buildJdbcUrl('jdbc:postgresql://{host}:{port}/{database}?user={user}', connection)).toBe(
      'jdbc:postgresql://db.local:5433/app?user=admin',
    );
  });

  it('keeps uploaded file names inside the driver folder', () => {
    expect(safeJarName('../../evil.jar')).toBe('evil.jar');
    expect(safeJarName(String.raw`C:\temp\ojdbc11.jar`)).toBe('ojdbc11.jar');
    expect(() => safeJarName('notes.txt')).toThrow();
    expect(() => safeJarName('.jar')).toThrow();
  });

  it('rejects Maven coordinates that could escape the repository path', () => {
    expect(() => assertCoordinates({ group: 'org.postgresql', artifact: 'postgresql' }, '42.7.4')).not.toThrow();
    expect(() => assertCoordinates({ group: 'org..evil', artifact: 'x' }, '1')).toThrow();
    expect(() => assertCoordinates({ group: 'org', artifact: 'a/b' }, '1')).toThrow();
  });

  it('names classifier jars like Maven Central', () => {
    expect(jarFileName({ group: 'com.clickhouse', artifact: 'clickhouse-jdbc', classifier: 'all' }, '0.9.0')).toBe(
      'clickhouse-jdbc-0.9.0-all.jar',
    );
  });
});
