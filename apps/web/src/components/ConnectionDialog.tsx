import { useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Database,
  FilePlus2,
  FolderOpen,
  Loader2,
  X,
  Zap,
} from '../icons';

import type {
  ConnectionCollection,
  ConnectionEnvironment,
  ConnectionOptions,
  JdbcDatabaseType,
  MongoConnectionOptions,
  DatabaseType,
  JdbcDriver,
  SshTunnelConfig,
  SslMode,
} from '@tiger-database-studio/contracts';

import { errorMessage } from '../api/client';
import { connectionsApi } from '../api/connections';
import { serverFields } from '../hooks/useConnections';
import { databaseGroups, databases, databaseTypes, type DatabaseGroup } from '../lib/databases';
import { ENVIRONMENT_ORDER, ENVIRONMENTS } from '../lib/environments';

export type { DatabaseType, SslMode };

const sslModes: ReadonlyArray<[SslMode, string, string]> = [
  ['disable', 'Disable', 'Never use SSL.'],
  ['prefer', 'Prefer', 'Use SSL if the server supports it, otherwise connect without it. The certificate is not validated.'],
  ['require', 'Require', 'Always use SSL, but do not validate the server certificate.'],
  ['verify-ca', 'Verify CA', 'Always use SSL and validate the certificate chain (host name is not checked).'],
  ['verify-full', 'Verify Full', 'Always use SSL and validate both the certificate chain and the host name.'],
];

function toSslMode(value: string | undefined): SslMode {
  return sslModes.some(([mode]) => mode === value) ? (value as SslMode) : 'prefer';
}

export interface ConnectionConfig {
  name: string;
  type: DatabaseType;
  host?: string;
  port?: number;
  database: string;
  username?: string;
  password?: string;
  sslMode?: SslMode;
  /** SSH tunnel settings; `enabled: false` when off. */
  ssh?: SshTunnelConfig;
  /** SSH password or private key passphrase (unchanged when empty). */
  sshSecret?: string;
  /** Collection; null means ungrouped. */
  collectionId?: string | null;
  /** JDBC driver (Drivers); null means the built-in driver. */
  driverId?: string | null;
  /** Environment label (Production, Test…); null for none. */
  environment?: ConnectionEnvironment | null;
  /** Allow read statements only. */
  readOnly?: boolean;
  /** MongoDB settings (auth database, DNS seed list). */
  mongo?: MongoConnectionOptions;
}

interface ConnectionDialogProps {
  onClose: () => void;
  onSave: (config: ConnectionConfig) => void;
  /** Collections available for selection. */
  collections?: ConnectionCollection[];
  /** Default collection for a new connection. */
  defaultCollectionId?: string | null;
  /** Defined JDBC drivers (Drivers section). */
  drivers?: JdbcDriver[];
  /** Opens the Drivers section (with the new driver form for the given type). */
  onManageDrivers?: (type: JdbcDatabaseType) => void;
  initialConfig?: {
    /** Id of the edited connection; its saved secrets are used when testing with empty fields. */
    id?: string;
    collection_id?: string | null;
    driver_id?: string | null;
    name: string;
    type: DatabaseType;
    host?: string | null;
    port?: number | null;
    database: string;
    username?: string | null;
    ssl_mode?: string;
    options_json?: string;
  };
}

function parseOptions(json: string | undefined): ConnectionOptions {
  try {
    return json ? (JSON.parse(json) as ConnectionOptions) : {};
  } catch {
    return {};
  }
}

const inputClass =
  'w-full rounded-md border border-(--c-343a46) bg-(--c-171b24) px-3 py-2 text-sm text-(--c-d5d8df) outline-none transition focus:border-blue-500';
const labelClass = 'mb-1.5 block text-xs font-medium text-(--c-9ca3af)';
const hintClass = 'mt-1.5 text-[11px] text-(--c-737d8d)';
const sideButtonClass =
  'flex shrink-0 items-center gap-1.5 rounded-md border border-(--c-343a46) px-3 text-xs text-gray-300 hover:bg-(--c-252b36)';

export default function ConnectionDialog({
  onClose,
  onSave,
  collections = [],
  defaultCollectionId = null,
  drivers = [],
  onManageDrivers,
  initialConfig,
}: ConnectionDialogProps) {
  const isEditMode = Boolean(initialConfig);
  const initialType = initialConfig?.type ?? 'postgresql';
  const initialOptions = parseOptions(initialConfig?.options_json);
  const initialSsh = initialOptions.ssh;

  const [type, setType] = useState<DatabaseType>(initialType);
  const [name, setName] = useState(initialConfig?.name ?? `Local ${databases[initialType].label}`);
  const [host, setHost] = useState(initialConfig?.host ?? 'localhost');
  const [port, setPort] = useState(String(initialConfig?.port ?? databases[initialType].defaultPort));
  const [database, setDatabase] = useState(
    initialConfig?.database ?? databases[initialType].defaultDatabase,
  );
  const [username, setUsername] = useState(
    initialConfig?.username ?? databases[initialType].defaultUsername,
  );
  const [password, setPassword] = useState('');
  const [collectionId, setCollectionId] = useState<string | null>(
    initialConfig ? (initialConfig.collection_id ?? null) : defaultCollectionId,
  );
  const [sslMode, setSslMode] = useState<SslMode>(toSslMode(initialConfig?.ssl_mode));
  const [driverId, setDriverId] = useState<string | null>(initialConfig?.driver_id ?? null);
  const [environment, setEnvironment] = useState<ConnectionEnvironment | null>(
    initialOptions.environment && initialOptions.environment in ENVIRONMENTS
      ? initialOptions.environment
      : null,
  );
  const [readOnly, setReadOnly] = useState(initialOptions.readOnly === true);
  const [authSource, setAuthSource] = useState(initialOptions.mongo?.authSource ?? '');
  const [srv, setSrv] = useState(initialOptions.mongo?.srv === true);

  const [sshOpen, setSshOpen] = useState(Boolean(initialSsh?.enabled));
  const [ssh, setSsh] = useState<SshTunnelConfig>(
    initialSsh ?? {
      enabled: false,
      host: '',
      port: 22,
      username: '',
      authMethod: 'password',
      privateKeyPath: '',
    },
  );
  const [sshSecret, setSshSecret] = useState('');
  const [hostKeyMessage, setHostKeyMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<
    { state: 'running' } | { state: 'done'; success: boolean; message: string } | null
  >(null);
  const formRef = useRef<HTMLFormElement>(null);

  const forgetHostKey = async () => {
    if (
      !window.confirm(
        `Forget the saved host key for ${ssh.host}:${ssh.port}? The next connection will trust whatever key the server presents.`,
      )
    ) {
      return;
    }

    try {
      const result = await connectionsApi.forgetSshHostKey(ssh.host, ssh.port);
      setHostKeyMessage(result.message);
    } catch (error) {
      setHostKeyMessage(errorMessage(error, 'Host key could not be removed.'));
    }
  };

  const info = databases[type];
  const desktop = window.desktopAPI;

  const typeDrivers = drivers.filter((driver) => driver.db_type === type);
  const selectedDriver = drivers.find((driver) => driver.id === driverId) ?? null;
  // With a generic JDBC driver, SSL settings are part of the URL template (except IBM i and Db2,
  // whose built-in catalog queries also build the URL).
  const sslFromTemplate = Boolean(selectedDriver) && type !== 'db2i' && type !== 'db2';
  // Db2 for LUW has no bundled driver: it always uses one from Drivers.
  const needsDriver = type === 'db2';

  const handleTypeChange = (newType: DatabaseType) => {
    const next = databases[newType];
    setType(newType);
    setPort(String(next.defaultPort));
    setDatabase(next.defaultDatabase);
    setUsername(next.defaultUsername);
    setSslMode('prefer');
    setName(`Local ${next.label}`);
    setDriverId(null);
    setTestResult(null);
  };

  const updateSsh = (patch: Partial<SshTunnelConfig>) =>
    setSsh((previous) => ({ ...previous, ...patch }));

  const pickFile = async (kind: 'sqlite' | 'sqlite-new' | 'ssh-key') => {
    const path = await desktop?.selectFile?.(kind);
    if (!path) return;

    if (kind === 'ssh-key') updateSsh({ privateKeyPath: path });
    else setDatabase(path);
  };

  const buildConfig = (): ConnectionConfig => ({
    name,
    type,
    database,
    collectionId,
    driverId,
    environment,
    readOnly,
    ...(info.server && {
      host,
      port: Number(port),
      username,
      ...(password && { password }),
      sslMode,
      ssh: { ...ssh, enabled: ssh.enabled && Boolean(ssh.host && ssh.username) },
      ...(sshSecret && { sshSecret }),
    }),
    ...(type === 'mongodb' && { mongo: { authSource: authSource.trim(), srv } }),
  });

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSave(buildConfig());
  };

  /** Tests the settings as entered, without saving them. */
  const testConnection = async () => {
    // Same required-field checks as saving.
    if (formRef.current && !formRef.current.reportValidity()) return;

    const config = buildConfig();
    setTestResult({ state: 'running' });

    try {
      const result = await connectionsApi.testDraft({
        name: config.name || 'Connection test',
        type: config.type,
        database: config.database,
        driverId: config.driverId ?? null,
        ...serverFields(config),
        ...(config.password && { password: config.password }),
        ...(config.sshSecret && { sshSecret: config.sshSecret }),
        ...(initialConfig?.id && { connectionId: initialConfig.id }),
      });
      setTestResult({ state: 'done', success: result.success, message: result.message });
    } catch (error) {
      setTestResult({ state: 'done', success: false, message: errorMessage(error, 'The connection test failed.') });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
      <div className="flex max-h-[92vh] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-(--c-343a46) bg-(--c-1a1e27) shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-(--c-2b303b) px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-500/10 text-blue-400">
              <Database size={18} />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-(--c-e5e7eb)">
                {isEditMode ? 'Edit Connection' : 'New Connection'}
              </h2>
              <p className="mt-0.5 text-xs text-(--c-858d9b)">
                {isEditMode ? 'Update your database connection' : 'Configure your database connection'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            title="Close"
            className="rounded-md p-2 text-(--c-858d9b) hover:bg-(--c-2b303b) hover:text-white"
          >
            <X size={17} />
          </button>
        </div>

        <form ref={formRef} onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
            <div>
              <label className={labelClass} htmlFor="connection-type">Database Type</label>
              <div className="flex items-center gap-2">
                <Database size={16} className={`shrink-0 ${info.color}`} aria-hidden />
                <select
                  id="connection-type"
                  value={type}
                  disabled={isEditMode}
                  onChange={(event) => handleTypeChange(event.target.value as DatabaseType)}
                  className={`${inputClass} disabled:cursor-not-allowed disabled:opacity-70`}
                >
                  {(Object.keys(databaseGroups) as DatabaseGroup[]).map((group) => (
                    <optgroup key={group} label={databaseGroups[group]}>
                      {databaseTypes
                        .filter((value) => databases[value].group === group)
                        .map((value) => (
                          <option key={value} value={value}>
                            {databases[value].label}
                          </option>
                        ))}
                    </optgroup>
                  ))}
                </select>
              </div>
              <p className={hintClass}>
                {info.description}
                {isEditMode && ' The type of an existing connection cannot be changed.'}
              </p>
            </div>

            {type !== 'mongodb' && (
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className={`${labelClass} mb-0`} htmlFor="connection-driver">Driver</label>
                {onManageDrivers && (
                  <button
                    type="button"
                    onClick={() => onManageDrivers(type)}
                    className="flex items-center gap-1 text-[11px] text-(--c-858d9b) hover:text-blue-400"
                  >
                    <Cpu size={11} />
                    Manage drivers…
                  </button>
                )}
              </div>
              <select
                id="connection-driver"
                value={driverId ?? ''}
                onChange={(event) => setDriverId(event.target.value || null)}
                className={inputClass}
              >
                <option value="">
                  {needsDriver ? `Most recent ${info.label} driver in Drivers` : 'Built-in driver'}
                </option>
                {typeDrivers.map((driver) => (
                  <option key={driver.id} value={driver.id}>
                    {driver.name}
                    {driver.files.length === 0 ? ' (no files)' : ''}
                  </option>
                ))}
                {/* Kept visible so a deleted or mismatched driver does not stay silently selected. */}
                {driverId && !typeDrivers.some((driver) => driver.id === driverId) && (
                  <option value={driverId}>Unknown driver</option>
                )}
              </select>
              <p className={needsDriver && typeDrivers.length === 0 ? `${hintClass} text-amber-400` : hintClass}>
                {needsDriver && typeDrivers.length === 0
                  ? 'The IBM Data Server Driver for JDBC is not bundled. Use "Manage drivers…" to download it from Maven Central (com.ibm.db2:jcc) or to add db2jcc4.jar from a Db2 client.'
                  : selectedDriver
                  ? `JDBC · ${selectedDriver.maven_coordinates ?? (selectedDriver.files.map((file) => file.name).join(', ') || 'no files')} · ${selectedDriver.url_template}`
                  : typeDrivers.length > 0
                    ? `Or choose one of your ${info.label} drivers.`
                    : `No ${info.label} drivers defined. Use "Manage drivers…" to add one (download it automatically or add its .jar files).`}
              </p>
            </div>
            )}

            <div>
              <label className={labelClass} htmlFor="connection-name">Connection Name</label>
              <input
                id="connection-name"
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="My Database"
                className={inputClass}
              />
            </div>

            <div>
              <span className={labelClass}>Environment</span>
              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Environment">
                <button
                  type="button"
                  role="radio"
                  aria-checked={environment === null}
                  onClick={() => setEnvironment(null)}
                  className={`rounded-md border px-2.5 py-1 text-xs transition ${
                    environment === null
                      ? 'border-(--c-737d8d) bg-(--c-252b36) text-(--c-e5e7eb)'
                      : 'border-(--c-343a46) text-(--c-858d9b) hover:bg-(--c-252b36)'
                  }`}
                >
                  None
                </button>
                {ENVIRONMENT_ORDER.map((key) => {
                  const env = ENVIRONMENTS[key];
                  const active = environment === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => {
                        setEnvironment(key);
                        // Read-only is recommended for production (default for new connections).
                        if (key === 'production' && !isEditMode) setReadOnly(true);
                      }}
                      className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition ${
                        active ? 'text-(--c-e5e7eb)' : 'border-(--c-343a46) text-(--c-858d9b) hover:bg-(--c-252b36)'
                      }`}
                      style={active ? { borderColor: env.color, background: `${env.color}22` } : undefined}
                    >
                      <span className="h-2 w-2 rounded-full" style={{ background: env.color }} />
                      {env.label}
                    </button>
                  );
                })}
              </div>
              <label className="mt-2.5 flex cursor-pointer items-start gap-2 text-xs text-(--c-d1d5db)">
                <input
                  type="checkbox"
                  checked={readOnly}
                  onChange={(event) => setReadOnly(event.target.checked)}
                  className="mt-0.5 accent-blue-500"
                />
                <span>
                  Read-only connection
                  <span className="block text-[11px] text-(--c-737d8d)">
                    Only SELECT, WITH, SHOW, DESCRIBE and EXPLAIN run; INSERT, UPDATE, DELETE, DDL and
                    procedure calls are refused, and table data cannot be edited.
                  </span>
                </span>
              </label>
            </div>

            {collections.length > 0 && (
              <div>
                <label className={labelClass} htmlFor="connection-collection">Collection</label>
                <select
                  id="connection-collection"
                  value={collectionId ?? ''}
                  onChange={(event) => setCollectionId(event.target.value || null)}
                  className={inputClass}
                >
                  <option value="">No collection</option>
                  {collections.map((collection) => (
                    <option key={collection.id} value={collection.id}>
                      {collection.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {!info.server ? (
              <div>
                <label className={labelClass} htmlFor="connection-file">Database File Path</label>
                <div className="flex gap-2">
                  <input
                    id="connection-file"
                    required
                    value={database}
                    onChange={(event) => setDatabase(event.target.value)}
                    placeholder="/Users/username/database.sqlite"
                    className={inputClass}
                  />
                  {desktop?.selectFile && (
                    <>
                      <button
                        type="button"
                        title="Choose an existing database file"
                        onClick={() => void pickFile('sqlite')}
                        className={sideButtonClass}
                      >
                        <FolderOpen size={14} />
                        Browse…
                      </button>
                      <button
                        type="button"
                        title="Create a new empty database file"
                        onClick={() => void pickFile('sqlite-new')}
                        className={sideButtonClass}
                      >
                        <FilePlus2 size={14} />
                        New…
                      </button>
                    </>
                  )}
                </div>
                <p className={hintClass}>
                  {desktop?.selectFile
                    ? 'Choose an existing SQLite file or create a new one.'
                    : 'Enter the path to your SQLite database file.'}
                </p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-[1fr_120px] gap-3">
                  <div>
                    <label className={labelClass} htmlFor="connection-host">Host</label>
                    <input
                      id="connection-host"
                      required
                      value={host}
                      onChange={(event) => setHost(event.target.value)}
                      placeholder="localhost"
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label className={labelClass} htmlFor="connection-port">Port</label>
                    <input
                      id="connection-port"
                      required={!(type === 'mongodb' && srv)}
                      disabled={type === 'mongodb' && srv}
                      title={type === 'mongodb' && srv ? 'The DNS seed list provides the ports' : undefined}
                      type="number"
                      min="1"
                      max="65535"
                      value={port}
                      onChange={(event) => setPort(event.target.value)}
                      className={inputClass}
                    />
                  </div>
                </div>

                {info.portHint && <p className={`${hintClass} -mt-2`}>{info.portHint}</p>}

                <div>
                  <label className={labelClass} htmlFor="connection-database">
                    {info.databaseLabel}
                  </label>
                  <input
                    id="connection-database"
                    required
                    value={database}
                    onChange={(event) => setDatabase(event.target.value)}
                    placeholder={info.databasePlaceholder}
                    className={inputClass}
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={labelClass} htmlFor="connection-username">Username</label>
                    <input
                      id="connection-username"
                      required={!info.credentialsOptional}
                      value={username}
                      onChange={(event) => setUsername(event.target.value)}
                      placeholder={info.credentialsOptional ? 'None (no authentication)' : 'Database username'}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label className={labelClass} htmlFor="connection-password">Password</label>
                    <input
                      id="connection-password"
                      type="password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder={isEditMode ? 'Unchanged' : 'Database password'}
                      className={inputClass}
                    />
                  </div>
                </div>

                {type === 'mongodb' && (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelClass} htmlFor="connection-auth-source">Auth database</label>
                      <input
                        id="connection-auth-source"
                        value={authSource}
                        onChange={(event) => setAuthSource(event.target.value)}
                        placeholder="admin"
                        disabled={!username}
                        className={`${inputClass} disabled:opacity-50`}
                      />
                      <p className={hintClass}>Database the user is defined in.</p>
                    </div>
                    <label className="flex items-start gap-2 pt-6 text-xs text-gray-300">
                      <input
                        type="checkbox"
                        checked={srv}
                        onChange={(event) => setSrv(event.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        DNS seed list (mongodb+srv)
                        <span className={`${hintClass} block`}>For MongoDB Atlas clusters.</span>
                      </span>
                    </label>
                  </div>
                )}

                {info.supports.ssl && sslFromTemplate && (
                  <p className={hintClass}>
                    SSL for this driver is configured in its URL template (Drivers).
                  </p>
                )}

                {info.supports.ssl && !sslFromTemplate && (
                  <div>
                    <label className={labelClass} htmlFor="connection-ssl">SSL Mode</label>
                    <select
                      id="connection-ssl"
                      value={sslMode}
                      onChange={(event) => setSslMode(event.target.value as SslMode)}
                      className={inputClass}
                    >
                      {sslModes.map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                    <p className={hintClass}>
                      {sslMode === 'prefer' && info.sslNoNegotiation
                        ? `${info.label} does not negotiate SSL automatically, so Prefer connects without SSL. Choose Require to use TLS.`
                        : sslModes.find(([value]) => value === sslMode)?.[2]}
                    </p>
                  </div>
                )}

                {/* SSH tunnel */}
                <div className="rounded-md border border-(--c-2b303b)">
                  <button
                    type="button"
                    onClick={() => setSshOpen((open) => !open)}
                    className="flex w-full items-center justify-between px-3 py-2.5 text-xs text-gray-300"
                  >
                    <span className="flex items-center gap-2">
                      {sshOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      SSH tunnel
                    </span>
                    <span className={ssh.enabled ? 'text-emerald-400' : 'text-gray-600'}>
                      {ssh.enabled ? 'Enabled' : 'Off'}
                    </span>
                  </button>

                  {sshOpen && (
                    <div className="space-y-3 border-t border-(--c-2b303b) p-3">
                      <label className="flex items-center gap-2 text-xs text-gray-300">
                        <input
                          type="checkbox"
                          checked={ssh.enabled}
                          onChange={(event) => updateSsh({ enabled: event.target.checked })}
                        />
                        Connect through an SSH server
                      </label>

                      {ssh.enabled && (
                        <>
                          <div className="grid grid-cols-[1fr_100px] gap-3">
                            <div>
                              <label className={labelClass} htmlFor="ssh-host">SSH host</label>
                              <input
                                id="ssh-host"
                                required
                                value={ssh.host}
                                onChange={(event) => updateSsh({ host: event.target.value })}
                                placeholder="bastion.example.com"
                                className={inputClass}
                              />
                            </div>
                            <div>
                              <label className={labelClass} htmlFor="ssh-port">Port</label>
                              <input
                                id="ssh-port"
                                required
                                type="number"
                                min="1"
                                max="65535"
                                value={ssh.port}
                                onChange={(event) => updateSsh({ port: Number(event.target.value) })}
                                className={inputClass}
                              />
                            </div>
                          </div>

                          <div className="grid grid-cols-2 gap-3">
                            <div>
                              <label className={labelClass} htmlFor="ssh-username">SSH user</label>
                              <input
                                id="ssh-username"
                                required
                                value={ssh.username}
                                onChange={(event) => updateSsh({ username: event.target.value })}
                                className={inputClass}
                              />
                            </div>
                            <div>
                              <label className={labelClass} htmlFor="ssh-auth">Authentication</label>
                              <select
                                id="ssh-auth"
                                value={ssh.authMethod}
                                onChange={(event) =>
                                  updateSsh({
                                    authMethod: event.target.value as SshTunnelConfig['authMethod'],
                                  })
                                }
                                className={inputClass}
                              >
                                <option value="password">Password</option>
                                <option value="privateKey">Private key</option>
                              </select>
                            </div>
                          </div>

                          {ssh.authMethod === 'privateKey' && (
                            <div>
                              <label className={labelClass} htmlFor="ssh-key">Private key file</label>
                              <div className="flex gap-2">
                                <input
                                  id="ssh-key"
                                  required
                                  value={ssh.privateKeyPath ?? ''}
                                  onChange={(event) => updateSsh({ privateKeyPath: event.target.value })}
                                  placeholder="~/.ssh/id_ed25519"
                                  className={inputClass}
                                />
                                {desktop?.selectFile && (
                                  <button
                                    type="button"
                                    onClick={() => void pickFile('ssh-key')}
                                    className={sideButtonClass}
                                  >
                                    <FolderOpen size={14} />
                                    Browse…
                                  </button>
                                )}
                              </div>
                            </div>
                          )}

                          <div>
                            <label className={labelClass} htmlFor="ssh-secret">
                              {ssh.authMethod === 'password' ? 'SSH password' : 'Key passphrase (optional)'}
                            </label>
                            <input
                              id="ssh-secret"
                              type="password"
                              value={sshSecret}
                              onChange={(event) => setSshSecret(event.target.value)}
                              placeholder={isEditMode ? 'Unchanged' : ''}
                              className={inputClass}
                            />
                            <p className={hintClass}>
                              Stored in the system keychain. The database host and port above are
                              reached from the SSH server.
                            </p>
                          </div>

                          {isEditMode && ssh.host && (
                            <div className="text-[11px]">
                              <button
                                type="button"
                                onClick={() => void forgetHostKey()}
                                className="text-gray-500 underline-offset-2 hover:text-amber-400 hover:underline"
                              >
                                Forget saved server host key…
                              </button>
                              {hostKeyMessage && (
                                <span className="ml-2 text-gray-400">{hostKeyMessage}</span>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {testResult?.state === 'done' && (
            <div
              role="status"
              className={`flex max-h-28 shrink-0 items-start gap-2 overflow-y-auto border-t px-5 py-2.5 text-xs select-text ${
                testResult.success
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-red-500/30 bg-red-500/10 text-red-300'
              }`}
            >
              {testResult.success ? (
                <CheckCircle2 size={14} className="mt-px shrink-0" />
              ) : (
                <AlertTriangle size={14} className="mt-px shrink-0" />
              )}
              <span className="min-w-0 whitespace-pre-wrap break-words">{testResult.message}</span>
            </div>
          )}

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-(--c-2b303b) bg-(--c-171b24) px-5 py-4">
            <button
              type="button"
              onClick={() => void testConnection()}
              disabled={testResult?.state === 'running'}
              title={
                isEditMode
                  ? 'Connect with these settings without saving them. Empty password fields use the saved password.'
                  : 'Connect with these settings without saving them'
              }
              className="mr-auto flex items-center gap-1.5 rounded-md border border-(--c-343a46) px-3 py-2 text-sm text-(--c-aab1bd) hover:bg-(--c-252b36) disabled:opacity-60"
            >
              {testResult?.state === 'running' ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Zap size={14} />
              )}
              {testResult?.state === 'running' ? 'Testing…' : 'Test Connection'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-(--c-343a46) px-4 py-2 text-sm text-(--c-aab1bd) hover:bg-(--c-252b36)"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-[white] transition hover:bg-blue-500"
            >
              {isEditMode ? 'Update Connection' : 'Save Connection'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
