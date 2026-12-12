import { useMemo, useState } from 'react';
import type { ConnectionCollection, ConnectionProfile, JdbcDriver } from '@tiger-database-studio/contracts';
import { AlertTriangle, Download, Folder, Loader2, ShieldCheck, Upload } from '../icons';

import { errorMessage } from '../api/client';
import {
  buildConnectionsFile,
  connectionsFileName,
  findExistingConnection,
  matchDriver,
  MAX_CONNECTIONS_FILE_BYTES,
  parseConnectionsFile,
  uniqueName,
  type ImportCandidate,
  type ParsedConnectionsFile,
} from '../lib/connectionTransfer';
import { databases } from '../lib/databases';
import { ENVIRONMENTS } from '../lib/environments';
import { saveTextFile } from '../lib/sqlFile';
import type { ConnectionConfig } from './ConnectionDialog';
import Modal, { primaryButtonClass, secondaryButtonClass } from './Modal';

const checkboxClass = 'h-3.5 w-3.5 shrink-0 accent-blue-500';
const nameInputClass =
  'h-6 w-44 rounded border border-(--c-343a46) bg-(--c-171b24) px-2 text-[11px] text-(--c-d5d8df) outline-none focus:border-blue-500';

function EnvironmentBadge({ environment }: { environment: string | null | undefined }) {
  const info = environment ? ENVIRONMENTS[environment as keyof typeof ENVIRONMENTS] : null;
  if (!info) return null;
  return (
    <span
      className="shrink-0 rounded px-1 text-[9px] font-semibold leading-4 tracking-wide"
      style={{ color: info.color, background: `${info.color}26` }}
    >
      {info.short}
    </span>
  );
}

const environmentOf = (connection: ConnectionProfile) => {
  try {
    return (JSON.parse(connection.options_json) as { environment?: string | null }).environment ?? null;
  } catch {
    return null;
  }
};

const address = (type: ConnectionProfile['type'], host?: string | null, port?: number | null, database?: string) =>
  databases[type].server ? `${host ?? ''}${port ? `:${port}` : ''}${database ? ` / ${database}` : ''}` : (database ?? '');

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

interface ExportProps {
  connections: ConnectionProfile[];
  collections: ConnectionCollection[];
  drivers: JdbcDriver[];
  /** Connections selected when the dialog opens (all when empty). */
  initialSelection?: string[];
  onClose: () => void;
}

export function ExportConnectionsDialog({ connections, collections, drivers, initialSelection, onClose }: ExportProps) {
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(initialSelection?.length ? initialSelection : connections.map((connection) => connection.id)),
  );
  const [includeUsernames, setIncludeUsernames] = useState(true);
  const [includeKeyPaths, setIncludeKeyPaths] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Collections in their order, then ungrouped connections.
  const groups = useMemo(() => {
    const known = new Set(collections.map((collection) => collection.id));
    const list = [...collections]
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((collection) => ({
        id: collection.id,
        name: collection.name,
        color: collection.color,
        items: connections.filter((connection) => connection.collection_id === collection.id),
      }));
    list.push({
      id: '',
      name: 'No collection',
      color: null,
      items: connections.filter((connection) => !connection.collection_id || !known.has(connection.collection_id)),
    });
    return list.filter((group) => group.items.length > 0);
  }, [connections, collections]);

  const toggle = (ids: string[], on: boolean) =>
    setSelected((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  const chosen = connections.filter((connection) => selected.has(connection.id));
  const hasSsh = chosen.some((connection) => connection.options_json.includes('"privateKeyPath"'));
  const hasLocalFiles = chosen.some((connection) => !databases[connection.type].server);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const file = buildConnectionsFile(chosen, collections, drivers, {
        includeUsernames,
        includeKeyPaths,
        appVersion: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : undefined,
      });
      const saved = await saveTextFile(connectionsFileName(), `${JSON.stringify(file, null, 2)}\n`, {
        description: 'Connection list',
        mime: 'application/json',
        extensions: ['.json'],
      });
      if (saved) onClose();
    } catch (saveError) {
      setError(errorMessage(saveError, 'The file could not be saved.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Export Connections"
      subtitle="Share connection settings with your team; everyone uses their own password."
      icon={<Upload size={18} />}
      widthClass="max-w-[560px]"
      onClose={onClose}
      footer={
        <>
          <span className="mr-auto text-xs text-(--c-858d9b)">
            {chosen.length} of {connections.length} selected
          </span>
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            Cancel
          </button>
          <button type="button" disabled={chosen.length === 0 || busy} onClick={() => void save()} className={primaryButtonClass}>
            {busy ? 'Saving…' : `Export ${chosen.length} connection${chosen.length === 1 ? '' : 's'}…`}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex items-start gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-(--c-d5d8df)">
          <ShieldCheck size={14} className="mt-0.5 shrink-0 text-emerald-400" />
          <span>
            Passwords and SSH passwords/passphrases are never exported. Environment labels and read-only settings
            are kept, so a production connection stays protected for whoever imports it.
          </span>
        </div>

        <div className="max-h-[300px] overflow-y-auto rounded-md border border-(--c-2b303b)">
          {groups.map((group) => {
            const ids = group.items.map((item) => item.id);
            const all = ids.every((id) => selected.has(id));
            const some = !all && ids.some((id) => selected.has(id));
            return (
              <div key={group.id || 'none'} className="border-b border-(--c-2b303b) last:border-b-0">
                <label className="flex cursor-pointer items-center gap-2 bg-(--c-171a21) px-3 py-1.5 text-xs font-semibold text-(--c-aab1bd)">
                  <input
                    type="checkbox"
                    className={checkboxClass}
                    checked={all}
                    ref={(element) => {
                      if (element) element.indeterminate = some;
                    }}
                    onChange={(event) => toggle(ids, event.target.checked)}
                  />
                  <Folder size={13} className="text-amber-300" style={group.color ? { color: group.color } : undefined} />
                  {group.name}
                  <span className="font-normal text-(--c-737d8d)">{group.items.length}</span>
                </label>
                {group.items.map((connection) => (
                  <label
                    key={connection.id}
                    className="flex cursor-pointer items-center gap-2 px-3 py-1.5 pl-8 text-xs text-(--c-d5d8df) hover:bg-(--c-252a34)"
                  >
                    <input
                      type="checkbox"
                      className={checkboxClass}
                      checked={selected.has(connection.id)}
                      onChange={(event) => toggle([connection.id], event.target.checked)}
                    />
                    <span className="max-w-[55%] shrink-0 truncate">{connection.name}</span>
                    <EnvironmentBadge environment={environmentOf(connection)} />
                    <span className="ml-auto min-w-0 truncate text-[11px] text-(--c-737d8d)" dir="rtl" title={address(connection.type, connection.host, connection.port, connection.database)}>
                      {/* Right-to-left box with left-to-right text: long paths are cut at the start, keeping the file name. */}
                      <bdi dir="ltr">
                        {databases[connection.type].label} · {address(connection.type, connection.host, connection.port, connection.database)}
                      </bdi>
                    </span>
                  </label>
                ))}
              </div>
            );
          })}
          {groups.length === 0 && <p className="px-3 py-6 text-center text-xs text-(--c-737d8d)">No connections yet.</p>}
        </div>

        <div className="space-y-2 text-xs text-(--c-d5d8df)">
          <label className="flex cursor-pointer items-start gap-2">
            <input type="checkbox" className={`${checkboxClass} mt-0.5`} checked={includeUsernames} onChange={(event) => setIncludeUsernames(event.target.checked)} />
            <span>
              Include usernames
              <span className="block text-[11px] text-(--c-858d9b)">
                Turn off when everyone signs in with their own user; they enter it while importing.
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2">
            <input type="checkbox" className={`${checkboxClass} mt-0.5`} checked={includeKeyPaths} disabled={!hasSsh} onChange={(event) => setIncludeKeyPaths(event.target.checked)} />
            <span className={hasSsh ? '' : 'opacity-50'}>
              Include SSH private key file paths
              <span className="block text-[11px] text-(--c-858d9b)">Paths are specific to this computer and show local folder names.</span>
            </span>
          </label>
        </div>

        {hasLocalFiles && (
          <p className="flex items-start gap-2 text-[11px] text-(--c-858d9b)">
            <AlertTriangle size={13} className="mt-px shrink-0 text-amber-400" />
            SQLite connections point to a file on this computer; teammates may need to change the path.
          </p>
        )}
        {error && <p className="text-xs text-red-400">{error}</p>}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

type ImportStatus = 'new' | 'duplicate' | 'renamed';

interface PlannedImport {
  candidate: ImportCandidate;
  status: ImportStatus;
  /** Name it gets (renamed when the name is taken). */
  name: string;
  duplicateOf: ConnectionProfile | null;
  /** Local JDBC driver; missing when the file names one this computer does not have. */
  driver: JdbcDriver | null;
  driverMissing: boolean;
  /** The server requires a user name the file does not have (exported without usernames). */
  needsUsername: boolean;
  needsSshUsername: boolean;
}

interface ImportProps {
  connections: ConnectionProfile[];
  collections: ConnectionCollection[];
  drivers: JdbcDriver[];
  createCollection: (payload: { name: string; color: string | null }) => Promise<ConnectionCollection>;
  createConnection: (config: ConnectionConfig) => Promise<ConnectionProfile>;
  onClose: () => void;
  /** After the import: number of connections created. */
  onImported?: (count: number) => void;
}

/** Collection choice for imported connections: from the file, none, or an existing one. */
type Target = { kind: 'file' } | { kind: 'none' } | { kind: 'existing'; id: string };

export function ImportConnectionsDialog({
  connections,
  collections,
  drivers,
  createCollection,
  createConnection,
  onClose,
  onImported,
}: ImportProps) {
  /** The parsed file, with the connection list as it was when the file was read (the plan does not shift while importing). */
  const [file, setFile] = useState<{ name: string; parsed: ParsedConnectionsFile; baseline: ConnectionProfile[] } | null>(null);
  /** User names typed in for connections whose file has none. */
  const [usernames, setUsernames] = useState<Record<number, string>>({});
  const [sshUsernames, setSshUsernames] = useState<Record<number, string>>({});
  const [fileError, setFileError] = useState<string | null>(null);
  const [excluded, setExcluded] = useState<Set<number> | null>(null);
  const [target, setTarget] = useState<Target>({ kind: 'file' });
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; failed: Array<{ name: string; error: string }> } | null>(null);
  const [dragging, setDragging] = useState(false);

  const plan = useMemo((): PlannedImport[] => {
    if (!file) return [];
    const taken = file.baseline.map((connection) => connection.name);
    return file.parsed.candidates.map((candidate) => {
      const duplicateOf = findExistingConnection(candidate.connection, file.baseline);
      const name = uniqueName(candidate.connection.name, taken);
      taken.push(name);
      const driver = candidate.driver ? matchDriver(candidate.driver, drivers) : null;
      return {
        candidate,
        status: duplicateOf ? 'duplicate' : name !== candidate.connection.name ? 'renamed' : 'new',
        name,
        duplicateOf,
        driver,
        driverMissing: Boolean(candidate.driver) && !driver,
        needsUsername:
          databases[candidate.connection.type].server &&
          candidate.connection.type !== 'mongodb' &&
          !candidate.connection.username,
        needsSshUsername: Boolean(candidate.connection.options?.ssh?.enabled && !candidate.connection.options.ssh.username),
      };
    });
  }, [file, drivers]);

  // Duplicates start unselected.
  const isSelected = (item: PlannedImport) =>
    excluded ? !excluded.has(item.candidate.index) : item.status !== 'duplicate';
  const chosen = plan.filter(isSelected);
  const missingNames = chosen.filter(
    (item) =>
      (item.needsUsername && !usernames[item.candidate.index]?.trim()) ||
      (item.needsSshUsername && !sshUsernames[item.candidate.index]?.trim()),
  ).length;

  const toggle = (item: PlannedImport, on: boolean) =>
    setExcluded((previous) => {
      const next = new Set(previous ?? plan.filter((entry) => entry.status === 'duplicate').map((entry) => entry.candidate.index));
      if (on) next.delete(item.candidate.index);
      else next.add(item.candidate.index);
      return next;
    });

  const readFile = async (picked: File | null | undefined) => {
    if (!picked) return;
    setFileError(null);
    setProgress(null);
    setExcluded(null);
    try {
      if (picked.size > MAX_CONNECTIONS_FILE_BYTES) throw new Error('The file is too large for a connection list.');
      setFile({ name: picked.name, parsed: parseConnectionsFile(await picked.text()), baseline: connections });
      setUsernames({});
      setSshUsernames({});
    } catch (readError) {
      setFile(null);
      setFileError(errorMessage(readError, 'The file could not be read.'));
    }
  };

  const pick = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', () => void readFile(input.files?.[0]), { once: true });
    input.click();
  };

  const runImport = async () => {
    setBusy(true);
    const failed: Array<{ name: string; error: string }> = [];
    let done = 0;
    // Collections from the file are matched by name, created once when missing.
    const collectionIds = new Map(collections.map((collection) => [collection.name.toLowerCase(), collection.id]));
    const collectionFor = async (item: PlannedImport): Promise<string | null> => {
      if (target.kind === 'none') return null;
      if (target.kind === 'existing') return target.id;
      const name = item.candidate.collectionName;
      if (!name) return null;
      const known = collectionIds.get(name.toLowerCase());
      if (known) return known;
      const created = await createCollection({ name, color: item.candidate.collectionColor });
      collectionIds.set(name.toLowerCase(), created.id);
      return created.id;
    };

    for (const item of chosen) {
      try {
        const { connection } = item.candidate;
        const ssh = connection.options?.ssh;
        await createConnection({
          name: item.name,
          type: connection.type,
          database: connection.database,
          host: connection.host,
          port: connection.port ?? (databases[connection.type].server ? databases[connection.type].defaultPort : undefined),
          username: connection.username || usernames[item.candidate.index]?.trim() || undefined,
          sslMode: connection.sslMode,
          ssh: ssh && { ...ssh, username: ssh.username || sshUsernames[item.candidate.index]?.trim() || '' },
          mongo: connection.options?.mongo,
          environment: connection.options?.environment ?? null,
          readOnly: connection.options?.readOnly ?? false,
          collectionId: await collectionFor(item),
          driverId: item.driver?.id ?? null,
        });
        done++;
      } catch (importError) {
        failed.push({ name: item.name, error: errorMessage(importError, 'Could not be created.') });
      }
      setProgress({ done, failed: [...failed] });
    }
    setBusy(false);
    onImported?.(done);
    if (failed.length === 0) onClose();
  };

  const counts = {
    duplicate: plan.filter((item) => item.status === 'duplicate').length,
    driverMissing: chosen.filter((item) => item.driverMissing).length,
    production: chosen.filter((item) => item.candidate.connection.options?.environment === 'production').length,
  };

  return (
    <Modal
      title="Import Connections"
      subtitle="Add connections from a file exported by a teammate."
      icon={<Download size={18} />}
      widthClass="max-w-[640px]"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          {file && (
            <span className="mr-auto text-xs text-(--c-858d9b)">
              {chosen.length} of {plan.length} selected
            </span>
          )}
          <button type="button" onClick={onClose} disabled={busy} className={secondaryButtonClass}>
            {progress && progress.failed.length ? 'Close' : 'Cancel'}
          </button>
          {file && (
            <button
              type="button"
              disabled={chosen.length === 0 || missingNames > 0 || busy || Boolean(progress)}
              title={missingNames > 0 ? 'Enter the missing user names first' : undefined}
              onClick={() => void runImport()}
              className={primaryButtonClass}
            >
              {busy ? (
                <span className="flex items-center gap-2">
                  <Loader2 size={14} className="animate-spin" /> Importing {progress?.done ?? 0}/{chosen.length}
                </span>
              ) : (
                `Import ${chosen.length} connection${chosen.length === 1 ? '' : 's'}`
              )}
            </button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            void readFile(event.dataTransfer.files[0]);
          }}
          className={`flex items-center gap-3 rounded-md border border-dashed px-4 py-3 text-xs ${
            dragging ? 'border-blue-500 bg-blue-500/10' : 'border-(--c-343a46)'
          }`}
        >
          <Download size={16} className="shrink-0 text-(--c-737d8d)" />
          <span className="flex-1 truncate text-(--c-aab1bd)">
            {file ? (
              <>
                <span className="font-medium text-(--c-e5e7eb)">{file.name}</span>
                {file.parsed.exportedAt && ` · exported ${new Date(file.parsed.exportedAt).toLocaleString()}`}
              </>
            ) : (
              'Drop a connections file (.json) here, or choose one.'
            )}
          </span>
          <button type="button" onClick={pick} disabled={busy} className={secondaryButtonClass}>
            {file ? 'Choose another…' : 'Choose file…'}
          </button>
        </div>

        {fileError && <p className="text-xs text-red-400">{fileError}</p>}

        {file && (
          <>
            <div className="max-h-[300px] overflow-y-auto rounded-md border border-(--c-2b303b)">
              {plan.map((item) => {
                const { connection } = item.candidate;
                return (
                  <label
                    key={item.candidate.index}
                    className="flex cursor-pointer items-center gap-2 border-b border-(--c-2b303b) px-3 py-2 text-xs last:border-b-0 hover:bg-(--c-252a34)"
                  >
                    <input
                      type="checkbox"
                      className={checkboxClass}
                      checked={isSelected(item)}
                      disabled={busy || Boolean(progress)}
                      onChange={(event) => toggle(item, event.target.checked)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        {/* A duplicate keeps its name unless it is imported anyway (then it is renamed). */}
                        <span className="truncate text-(--c-e5e7eb)">
                          {item.status === 'duplicate' && !isSelected(item) ? connection.name : item.name}
                        </span>
                        <EnvironmentBadge environment={connection.options?.environment} />
                        {connection.options?.readOnly && (
                          <span className="shrink-0 text-[10px] text-(--c-858d9b)">read-only</span>
                        )}
                      </span>
                      <span className="block truncate text-[11px] text-(--c-737d8d)">
                        {databases[connection.type].label} · {address(connection.type, connection.host, connection.port, connection.database)}
                        {connection.username ? ` · ${connection.username}` : ''}
                        {item.candidate.collectionName && target.kind === 'file' ? ` · ${item.candidate.collectionName}` : ''}
                      </span>
                      {isSelected(item) && (item.needsUsername || item.needsSshUsername) && !progress && (
                        <span className="mt-1.5 flex flex-wrap gap-2" onClick={(event) => event.preventDefault()}>
                          {item.needsUsername && (
                            <input
                              value={usernames[item.candidate.index] ?? ''}
                              onChange={(event) =>
                                setUsernames((previous) => ({ ...previous, [item.candidate.index]: event.target.value }))
                              }
                              placeholder="Your database user"
                              aria-label={`Database user for ${item.name}`}
                              maxLength={255}
                              className={nameInputClass}
                            />
                          )}
                          {item.needsSshUsername && (
                            <input
                              value={sshUsernames[item.candidate.index] ?? ''}
                              onChange={(event) =>
                                setSshUsernames((previous) => ({ ...previous, [item.candidate.index]: event.target.value }))
                              }
                              placeholder="Your SSH user"
                              aria-label={`SSH user for ${item.name}`}
                              maxLength={255}
                              className={nameInputClass}
                            />
                          )}
                        </span>
                      )}
                    </span>
                    {item.status === 'duplicate' && (
                      <span className="shrink-0 rounded bg-(--c-292e39) px-1.5 py-0.5 text-[10px] text-(--c-aab1bd)" title={`Same server and database as "${item.duplicateOf?.name}"`}>
                        Already added
                      </span>
                    )}
                    {item.status === 'renamed' && (
                      <span className="shrink-0 rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] text-blue-400" title={`"${connection.name}" is taken`}>
                        Renamed
                      </span>
                    )}
                    {item.driverMissing && (
                      <span
                        className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-400"
                        title={`Driver "${item.candidate.driver?.name}" is not installed; add it in Drivers.`}
                      >
                        Driver missing
                      </span>
                    )}
                  </label>
                );
              })}
            </div>

            <div className="flex items-center gap-2 text-xs text-(--c-d5d8df)">
              <span className="shrink-0 text-(--c-9ca3af)">Put into</span>
              <select
                value={target.kind === 'existing' ? target.id : target.kind}
                disabled={busy}
                onChange={(event) => {
                  const value = event.target.value;
                  setTarget(value === 'file' || value === 'none' ? { kind: value } : { kind: 'existing', id: value });
                }}
                className="rounded-md border border-(--c-343a46) bg-(--c-171b24) px-2 py-1 text-xs text-(--c-d5d8df) outline-none focus:border-blue-500"
              >
                <option value="file">Collections from the file</option>
                <option value="none">No collection</option>
                {collections.map((collection) => (
                  <option key={collection.id} value={collection.id}>
                    {collection.name}
                  </option>
                ))}
              </select>
            </div>

            <ul className="space-y-1 text-[11px] text-(--c-858d9b)">
              <li>Passwords are not in the file; each connection asks for one the first time it connects.</li>
              {missingNames > 0 && (
                <li className="text-(--c-d5d8df)">
                  The file has no user names: enter yours for {missingNames} connection{missingNames === 1 ? '' : 's'}.
                </li>
              )}
              {counts.duplicate > 0 && (
                <li>
                  {counts.duplicate} connection{counts.duplicate === 1 ? ' is' : 's are'} already in your list (same server and
                  database) and {counts.duplicate === 1 ? 'is' : 'are'} not selected.
                </li>
              )}
              {counts.production > 0 && (
                <li className="text-(--c-d5d8df)">
                  {counts.production} production connection{counts.production === 1 ? '' : 's'}: labels and read-only
                  settings are kept.
                </li>
              )}
              {counts.driverMissing > 0 && (
                <li className="text-amber-400">
                  {counts.driverMissing} connection{counts.driverMissing === 1 ? ' uses a driver' : 's use drivers'} not
                  installed here; add {counts.driverMissing === 1 ? 'it' : 'them'} in Drivers before connecting.
                </li>
              )}
              {file.parsed.skipped.map((item) => (
                <li key={item.index} className="text-amber-400">
                  Skipped “{item.name}”: {item.reason}
                </li>
              ))}
            </ul>

            {progress && progress.failed.length > 0 && (
              <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                Imported {progress.done}; {progress.failed.length} failed:
                <ul className="mt-1 list-disc pl-4">
                  {progress.failed.map((item) => (
                    <li key={item.name}>
                      {item.name}: {item.error}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
