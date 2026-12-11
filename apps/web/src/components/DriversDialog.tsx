import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CloudDownload,
  Cpu,
  Database,
  ExternalLink,
  FileArchive,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from '../icons';
import type { JdbcDatabaseType, JdbcDriver, JdbcDriverPreset } from '@tiger-database-studio/contracts';

import { errorMessage } from '../api/client';
import { driversApi } from '../api/drivers';
import { databaseGroups, databases, jdbcDatabaseTypes, type DatabaseGroup } from '../lib/databases';
import Modal, { inputClass, labelClass, primaryButtonClass, secondaryButtonClass } from './Modal';

interface DriversDialogProps {
  drivers: JdbcDriver[];
  onClose: () => void;
  /** Reloads the list (a driver was added, changed or deleted). */
  onChanged: () => Promise<void> | void;
  /** When opened, shows the new driver form for this type. */
  initialDbType?: JdbcDatabaseType;
}

type Source = 'maven' | 'files';

const hintClass = 'mt-1.5 text-[11px] text-(--c-737d8d)';
const smallButtonClass =
  'flex shrink-0 items-center gap-1.5 rounded-md border border-(--c-343a46) px-3 py-2 text-xs text-(--c-aab1bd) hover:bg-(--c-252b36) disabled:opacity-50';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface FormState {
  name: string;
  dbType: JdbcDatabaseType;
  driverClass: string;
  urlTemplate: string;
  description: string;
}

function formFor(driver: JdbcDriver): FormState {
  return {
    name: driver.name,
    dbType: driver.db_type,
    driverClass: driver.driver_class ?? '',
    urlTemplate: driver.url_template,
    description: driver.description ?? '',
  };
}

function newForm(dbType: JdbcDatabaseType, preset: JdbcDriverPreset | undefined): FormState {
  return {
    name: `${databases[dbType].label} JDBC`,
    dbType,
    driverClass: preset?.driverClass ?? '',
    urlTemplate: preset?.urlTemplate ?? 'jdbc:',
    description: '',
  };
}

export default function DriversDialog({
  drivers,
  onClose,
  onChanged,
  initialDbType,
}: DriversDialogProps) {
  const [presets, setPresets] = useState<JdbcDriverPreset[]>([]);
  const [selectedId, setSelectedId] = useState<string | 'new' | null>(
    initialDbType ? 'new' : (drivers[0]?.id ?? 'new'),
  );
  const [form, setForm] = useState<FormState>(() =>
    initialDbType
      ? newForm(initialDbType, undefined)
      : drivers[0]
        ? formFor(drivers[0])
        : newForm('postgresql', undefined),
  );
  const [nameTouched, setNameTouched] = useState(false);
  const [filter, setFilter] = useState('');

  const [source, setSource] = useState<Source>('maven');
  /** Versions of the recommended artifact (loaded automatically when the type changes). */
  const [autoVersions, setAutoVersions] = useState<{
    key: string;
    versions: string[];
    error: string | null;
  } | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  /** Versions loaded manually for "Use another Maven artifact". */
  const [manualVersions, setManualVersions] = useState<string[]>([]);
  const [manualLoading, setManualLoading] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);
  const [selectedVersion, setVersion] = useState('');
  const [customArtifact, setCustomArtifact] = useState(false);
  const [artifact, setArtifact] = useState({ group: '', artifact: '', classifier: '' });
  const [replaceFiles, setReplaceFiles] = useState(true);
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [detected, setDetected] = useState<string[] | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const fileInput = useRef<HTMLInputElement>(null);

  const isNew = selectedId === 'new';
  const selected = isNew ? null : drivers.find((driver) => driver.id === selectedId) ?? null;
  const preset = presets.find((item) => item.dbType === form.dbType);

  useEffect(() => {
    driversApi
      .presets()
      .then((list) => {
        setPresets(list);
        // Fill the new driver form with the recommended values.
        setForm((current) =>
          selectedId === 'new' && current.urlTemplate === 'jdbc:'
            ? newForm(current.dbType, list.find((item) => item.dbType === current.dbType))
            : current,
        );
      })
      .catch(() => undefined);
    // On open only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const autoMode = source === 'maven' && !customArtifact;
  const autoKey = `${form.dbType}#${reloadToken}`;

  // Versions of the recommended driver: loaded when the type changes or on refresh.
  useEffect(() => {
    if (!autoMode) return;

    let cancelled = false;

    driversApi
      .versions(form.dbType)
      .then((result) => {
        if (cancelled) return;
        setAutoVersions({ key: autoKey, versions: result.versions, error: null });
        setVersion(result.latest ?? '');
      })
      .catch((loadError: unknown) => {
        if (cancelled) return;
        setAutoVersions({
          key: autoKey,
          versions: [],
          error: errorMessage(loadError, 'Versions could not be loaded.'),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [autoMode, autoKey, form.dbType]);

  const loadManualVersions = async () => {
    if (!artifact.group || !artifact.artifact) return;

    setManualLoading(true);
    setManualError(null);

    try {
      const result = await driversApi.versions(form.dbType, artifact);
      setManualVersions(result.versions);
      setVersion(result.latest ?? '');
    } catch (loadError) {
      setManualVersions([]);
      setManualError(errorMessage(loadError, 'Versions could not be loaded.'));
    } finally {
      setManualLoading(false);
    }
  };

  const autoCurrent = autoVersions?.key === autoKey ? autoVersions : null;
  const versions = autoMode ? (autoCurrent?.versions ?? []) : manualVersions;
  const versionsLoading = autoMode ? autoCurrent === null : manualLoading;
  const versionsError = autoMode ? (autoCurrent?.error ?? null) : manualError;
  const version = versions.includes(selectedVersion) ? selectedVersion : '';
  const loadVersions = () =>
    autoMode ? setReloadToken((token) => token + 1) : void loadManualVersions();

  const resetTransient = () => {
    setError(null);
    setNotice(null);
    setDetected(null);
    setPendingFiles([]);
  };

  const selectDriver = (driver: JdbcDriver) => {
    setSelectedId(driver.id);
    setForm(formFor(driver));
    setReplaceFiles(true);
    resetTransient();
  };

  const startNew = (dbType: JdbcDatabaseType = form.dbType) => {
    setSelectedId('new');
    setForm(newForm(dbType, presets.find((item) => item.dbType === dbType)));
    setNameTouched(false);
    setSource('maven');
    setCustomArtifact(false);
    resetTransient();
  };

  const changeType = (dbType: JdbcDatabaseType) => {
    const next = presets.find((item) => item.dbType === dbType);
    setForm((current) => ({
      ...current,
      dbType,
      driverClass: next?.driverClass ?? '',
      urlTemplate: next?.urlTemplate ?? 'jdbc:',
      name: nameTouched ? current.name : `${databases[dbType].label} JDBC`,
    }));
    setCustomArtifact(false);
    setDetected(null);
  };

  const update = (patch: Partial<FormState>) => setForm((current) => ({ ...current, ...patch }));

  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setNotice(null);

    try {
      await action();
    } catch (actionError) {
      setError(errorMessage(actionError, `${label} failed.`));
    } finally {
      setBusy(null);
    }
  };

  const downloadPayload = (replace: boolean) => ({
    version,
    replace,
    ...(customArtifact && {
      group: artifact.group.trim(),
      artifact: artifact.artifact.trim(),
      ...(artifact.classifier.trim() && { classifier: artifact.classifier.trim() }),
    }),
  });

  const create = () =>
    run('Creating driver', async () => {
      if (source === 'maven' && !version) {
        throw new Error('Choose a version to download, or switch to "Add jar files".');
      }
      if (source === 'files' && pendingFiles.length === 0) {
        throw new Error('Choose the driver .jar file(s) to add.');
      }

      let driver = await driversApi.create({
        name: form.name.trim(),
        dbType: form.dbType,
        driverClass: form.driverClass.trim() || null,
        urlTemplate: form.urlTemplate.trim(),
        description: form.description.trim() || null,
      });

      // If the files cannot be added, the definition stays so the user can edit and retry.
      setSelectedId(driver.id);

      try {
        if (source === 'maven') {
          setBusy(`Downloading ${version}`);
          driver = await driversApi.download(driver.id, downloadPayload(false));
        } else {
          for (const file of pendingFiles) {
            setBusy(`Uploading ${file.name}`);
            driver = await driversApi.uploadFile(driver.id, file);
          }
        }
      } finally {
        await onChanged();
      }

      setForm(formFor(driver));
      setPendingFiles([]);
      setNotice('Driver created. You can now select it in the connection settings.');
    });

  const save = () =>
    run('Saving driver', async () => {
      if (!selected) return;

      const driver = await driversApi.update(selected.id, {
        name: form.name.trim(),
        driverClass: form.driverClass.trim() || null,
        urlTemplate: form.urlTemplate.trim(),
        description: form.description.trim() || null,
      });
      await onChanged();
      setForm(formFor(driver));
      setNotice('Driver saved.');
    });

  const download = () =>
    run(`Downloading ${version}`, async () => {
      if (!selected || !version) return;
      const driver = await driversApi.download(selected.id, downloadPayload(replaceFiles));
      await onChanged();
      setForm((current) => ({ ...current, driverClass: driver.driver_class ?? current.driverClass }));
      setNotice(`Downloaded ${driver.maven_coordinates ?? version} from Maven Central (checksum verified).`);
    });

  const upload = (files: File[]) => {
    if (files.length === 0) return;

    if (isNew) {
      setPendingFiles((current) => [
        ...current.filter((file) => !files.some((added) => added.name === file.name)),
        ...files,
      ]);
      return;
    }

    void run('Uploading', async () => {
      if (!selected) return;
      for (const file of files) {
        setBusy(`Uploading ${file.name}`);
        await driversApi.uploadFile(selected.id, file);
      }
      await onChanged();
      setNotice(`${files.length} file(s) added.`);
    });
  };

  const removeFile = (name: string) =>
    run('Removing file', async () => {
      if (!selected) return;
      await driversApi.removeFile(selected.id, name);
      await onChanged();
    });

  const detect = () =>
    run('Detecting driver class', async () => {
      if (!selected) return;
      const { classes } = await driversApi.detect(selected.id);

      if (classes.length === 0) {
        setNotice('No driver class is declared in the files. Enter the class name manually.');
      } else if (classes.length === 1) {
        update({ driverClass: classes[0] });
        setNotice(`Found ${classes[0]}. Save the driver to keep it.`);
      } else {
        setDetected(classes);
      }
    });

  const removeDriver = () => {
    if (!selected) return;

    const usage =
      selected.connection_count > 0
        ? ` ${selected.connection_count} connection(s) use it and will switch back to the built-in driver.`
        : '';

    if (!window.confirm(`Delete the driver "${selected.name}" and its files?${usage}`)) return;

    void run('Deleting driver', async () => {
      await driversApi.remove(selected.id);
      await onChanged();
      const rest = drivers.filter((driver) => driver.id !== selected.id);
      if (rest[0]) selectDriver(rest[0]);
      else startNew();
    });
  };

  const visibleDrivers = useMemo(() => {
    const query = filter.trim().toLowerCase();
    return drivers.filter(
      (driver) =>
        !query ||
        driver.name.toLowerCase().includes(query) ||
        databases[driver.db_type].label.toLowerCase().includes(query),
    );
  }, [drivers, filter]);

  const files = isNew
    ? pendingFiles.map((file) => ({ name: file.name, size: file.size, pending: true }))
    : (selected?.files ?? []).map((file) => ({ ...file, pending: false }));

  const formValid = form.name.trim() !== '' && /^jdbc:/i.test(form.urlTemplate.trim());

  return (
    <Modal
      title="Drivers"
      subtitle="JDBC drivers you can choose when configuring a connection"
      icon={<Cpu size={18} />}
      onClose={onClose}
      widthClass="max-w-[1040px]"
      footer={
        <>
          {busy && (
            <span className="mr-auto flex items-center gap-2 text-xs text-(--c-9ca3af)">
              <Loader2 size={13} className="animate-spin" />
              {busy}…
            </span>
          )}
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            Close
          </button>
          {isNew ? (
            <button
              type="button"
              disabled={!formValid || Boolean(busy)}
              onClick={() => void create()}
              className={primaryButtonClass}
            >
              Create Driver
            </button>
          ) : (
            <button
              type="button"
              disabled={!formValid || Boolean(busy) || !selected}
              onClick={() => void save()}
              className={primaryButtonClass}
            >
              Save Changes
            </button>
          )}
        </>
      }
    >
      <div className="flex h-[min(640px,70vh)] min-h-0">
        {/* Driver list */}
        <div className="flex w-[280px] shrink-0 flex-col border-r border-(--c-2b303b)">
          <div className="flex items-center gap-2 p-3">
            <div className="flex h-8 flex-1 items-center gap-2 rounded-md border border-(--c-303541) bg-(--c-111318) px-2.5">
              <Search size={13} className="text-gray-500" />
              <input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Search drivers..."
                aria-label="Search drivers"
                className="w-full bg-transparent text-xs text-gray-200 outline-none placeholder:text-gray-600"
              />
            </div>
            <button
              type="button"
              title="New driver"
              onClick={() => startNew()}
              className="rounded-md p-2 text-gray-400 hover:bg-(--c-292e39)"
            >
              <Plus size={15} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {isNew && (
              <div className="mb-1 flex items-center gap-2 rounded-md bg-blue-600/20 px-2.5 py-2 text-xs text-blue-300">
                <Plus size={13} />
                New driver
              </div>
            )}

            {visibleDrivers.length === 0 && !isNew && (
              <p className="px-2 py-6 text-center text-xs text-(--c-737d8d)">No drivers found.</p>
            )}

            {drivers.length === 0 && (
              <p className="px-2 py-4 text-[11px] leading-relaxed text-(--c-737d8d)">
                Connections use the built-in drivers by default. Define a JDBC driver here to use a
                specific driver version or vendor driver instead.
              </p>
            )}

            {visibleDrivers.map((driver) => {
              const active = driver.id === selectedId;
              const info = databases[driver.db_type];

              return (
                <button
                  key={driver.id}
                  type="button"
                  onClick={() => selectDriver(driver)}
                  className={`mb-0.5 flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left ${
                    active ? 'bg-(--c-292e39)' : 'hover:bg-(--c-252a34)'
                  }`}
                >
                  <Database size={14} className={`mt-0.5 shrink-0 ${info.color}`} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs text-(--c-d5d8df)">{driver.name}</span>
                    <span className="block truncate text-[11px] text-(--c-737d8d)">
                      {info.label}
                      {driver.files.length === 0
                        ? ' · no files'
                        : driver.maven_coordinates
                          ? ` · ${driver.maven_coordinates.split(':')[2] ?? ''}`
                          : ` · ${driver.files.length} file(s)`}
                    </span>
                  </span>
                  {driver.connection_count > 0 && (
                    <span
                      title={`${driver.connection_count} connection(s)`}
                      className="mt-0.5 rounded bg-(--c-252b36) px-1.5 text-[10px] text-(--c-9ca3af)"
                    >
                      {driver.connection_count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Definition */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          {error && (
            <div className="whitespace-pre-wrap rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}
          {notice && (
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
              {notice}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass} htmlFor="driver-name">Driver Name</label>
              <input
                id="driver-name"
                required
                value={form.name}
                onChange={(event) => {
                  setNameTouched(true);
                  update({ name: event.target.value });
                }}
                placeholder="PostgreSQL 42.7"
                className={inputClass}
              />
              <p className={hintClass}>Shown in the connection settings.</p>
            </div>

            <div>
              <label className={labelClass} htmlFor="driver-type">Database</label>
              <select
                id="driver-type"
                value={form.dbType}
                disabled={!isNew}
                onChange={(event) => changeType(event.target.value as JdbcDatabaseType)}
                className={`${inputClass} disabled:cursor-not-allowed disabled:opacity-70`}
              >
                {(Object.keys(databaseGroups) as DatabaseGroup[])
                  .filter((group) => jdbcDatabaseTypes.some((value) => databases[value].group === group))
                  .map((group) => (
                  <optgroup key={group} label={databaseGroups[group]}>
                    {jdbcDatabaseTypes
                      .filter((value) => databases[value].group === group)
                      .map((value) => (
                        <option key={value} value={value}>
                          {databases[value].label}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
              <p className={hintClass}>
                {isNew
                  ? 'Only connections of this type can use the driver.'
                  : 'The database of an existing driver cannot be changed.'}
              </p>
            </div>
          </div>

          <div>
            <label className={labelClass} htmlFor="driver-class">Driver Class</label>
            <div className="flex gap-2">
              <input
                id="driver-class"
                value={form.driverClass}
                onChange={(event) => update({ driverClass: event.target.value })}
                placeholder={preset?.driverClass ?? 'com.example.jdbc.Driver'}
                className={`${inputClass} font-mono`}
              />
              {!isNew && (
                <button
                  type="button"
                  disabled={Boolean(busy) || !selected?.files.length}
                  onClick={() => void detect()}
                  title="Find the driver class declared in the jar files"
                  className={smallButtonClass}
                >
                  <Search size={13} />
                  Detect
                </button>
              )}
            </div>
            {detected && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {detected.map((name) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => {
                      update({ driverClass: name });
                      setDetected(null);
                    }}
                    className="rounded border border-(--c-343a46) px-2 py-1 font-mono text-[11px] text-(--c-d5d8df) hover:border-blue-500"
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}
            <p className={hintClass}>Leave empty to use the class declared in the jar files.</p>
          </div>

          <div>
            <label className={labelClass} htmlFor="driver-url">URL Template</label>
            <input
              id="driver-url"
              required
              value={form.urlTemplate}
              onChange={(event) => update({ urlTemplate: event.target.value })}
              placeholder="jdbc:postgresql://{host}:{port}/{database}"
              className={`${inputClass} font-mono`}
            />
            <p className={hintClass}>
              {form.dbType === 'db2i' || form.dbType === 'db2'
                ? 'IBM i and Db2 connections build the URL and properties themselves; this template is not used.'
                : 'Placeholders {host}, {port}, {database} and {user} are filled from the connection. Add driver options such as SSL settings here.'}
            </p>
          </div>

          <div>
            <label className={labelClass} htmlFor="driver-description">Description (optional)</label>
            <input
              id="driver-description"
              value={form.description}
              onChange={(event) => update({ description: event.target.value })}
              className={inputClass}
            />
          </div>

          {/* Files */}
          <div className="rounded-md border border-(--c-2b303b)">
            <div className="flex items-center justify-between border-b border-(--c-2b303b) px-3 py-2.5">
              <span className="text-xs font-medium text-(--c-d5d8df)">Driver Files</span>
              {preset && (
                <a
                  href={preset.homepage}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-1 text-[11px] text-(--c-858d9b) hover:text-blue-400"
                >
                  Driver website
                  <ExternalLink size={11} />
                </a>
              )}
            </div>

            <div className="space-y-3 p-3">
              <div className="flex gap-1 rounded-md bg-(--c-111318) p-1" role="tablist">
                {(
                  [
                    ['maven', 'Download automatically', CloudDownload],
                    ['files', 'Add jar files', Upload],
                  ] as const
                ).map(([value, label, Icon]) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    aria-selected={source === value}
                    onClick={() => setSource(value)}
                    className={`flex flex-1 items-center justify-center gap-1.5 rounded px-3 py-1.5 text-xs ${
                      source === value
                        ? 'bg-(--c-292e39) text-(--c-e5e7eb)'
                        : 'text-(--c-858d9b) hover:text-(--c-d5d8df)'
                    }`}
                  >
                    <Icon size={13} />
                    {label}
                  </button>
                ))}
              </div>

              {source === 'maven' ? (
                <div className="space-y-3">
                  <p className="text-[11px] text-(--c-858d9b)">
                    Downloads the official driver from Maven Central and verifies its checksum.
                    {!customArtifact && preset && (
                      <>
                        {' '}
                        Artifact:{' '}
                        <span className="font-mono text-(--c-aab1bd)">
                          {preset.maven.group}:{preset.maven.artifact}
                          {preset.maven.classifier ? `:${preset.maven.classifier}` : ''}
                        </span>
                      </>
                    )}
                  </p>

                  {preset?.notes && !customArtifact && (
                    <p className="text-[11px] text-amber-300/80">{preset.notes}</p>
                  )}

                  <label className="flex items-center gap-2 text-[11px] text-(--c-9ca3af)">
                    <input
                      type="checkbox"
                      checked={customArtifact}
                      onChange={(event) => {
                        setCustomArtifact(event.target.checked);
                        setManualVersions([]);
                        setManualError(null);
                      }}
                    />
                    Use another Maven artifact
                  </label>

                  {customArtifact && (
                    <div className="grid grid-cols-[1fr_1fr_110px_auto] items-end gap-2">
                      <div>
                        <label className={labelClass} htmlFor="maven-group">Group</label>
                        <input
                          id="maven-group"
                          value={artifact.group}
                          onChange={(event) => setArtifact({ ...artifact, group: event.target.value })}
                          placeholder="com.example"
                          className={`${inputClass} font-mono`}
                        />
                      </div>
                      <div>
                        <label className={labelClass} htmlFor="maven-artifact">Artifact</label>
                        <input
                          id="maven-artifact"
                          value={artifact.artifact}
                          onChange={(event) => setArtifact({ ...artifact, artifact: event.target.value })}
                          placeholder="example-jdbc"
                          className={`${inputClass} font-mono`}
                        />
                      </div>
                      <div>
                        <label className={labelClass} htmlFor="maven-classifier">Classifier</label>
                        <input
                          id="maven-classifier"
                          value={artifact.classifier}
                          onChange={(event) => setArtifact({ ...artifact, classifier: event.target.value })}
                          placeholder="optional"
                          className={`${inputClass} font-mono`}
                        />
                      </div>
                      <button
                        type="button"
                        disabled={versionsLoading || !artifact.group || !artifact.artifact}
                        onClick={loadVersions}
                        className={`${smallButtonClass} h-[38px]`}
                      >
                        Load versions
                      </button>
                    </div>
                  )}

                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <label className={labelClass} htmlFor="maven-version">Version</label>
                      <select
                        id="maven-version"
                        value={version}
                        disabled={versionsLoading || versions.length === 0}
                        onChange={(event) => setVersion(event.target.value)}
                        className={`${inputClass} disabled:opacity-60`}
                      >
                        {versionsLoading && <option value="">Loading versions…</option>}
                        {!versionsLoading && versions.length === 0 && (
                          <option value="">No versions loaded</option>
                        )}
                        {versions.map((item, index) => (
                          <option key={item} value={item}>
                            {item}
                            {index === 0 ? ' (latest)' : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                    <button
                      type="button"
                      title="Reload versions"
                      disabled={versionsLoading}
                      onClick={loadVersions}
                      className={`${smallButtonClass} h-[38px]`}
                    >
                      <RefreshCw size={13} className={versionsLoading ? 'animate-spin' : ''} />
                    </button>
                    {!isNew && (
                      <button
                        type="button"
                        disabled={!version || Boolean(busy)}
                        onClick={() => void download()}
                        className={`${smallButtonClass} h-[38px] border-blue-500/50 text-blue-300`}
                      >
                        <CloudDownload size={13} />
                        Download
                      </button>
                    )}
                  </div>

                  {versionsError && (
                    <p className="text-[11px] text-red-300">
                      {versionsError} You can also switch to "Add jar files".
                    </p>
                  )}

                  {!isNew && (selected?.files.length ?? 0) > 0 && (
                    <label className="flex items-center gap-2 text-[11px] text-(--c-9ca3af)">
                      <input
                        type="checkbox"
                        checked={replaceFiles}
                        onChange={(event) => setReplaceFiles(event.target.checked)}
                      />
                      Replace the current files (uncheck to add an extra library)
                    </label>
                  )}

                  {isNew && (
                    <p className={hintClass}>The selected version is downloaded when you create the driver.</p>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  <p className="text-[11px] text-(--c-858d9b)">
                    Add the driver .jar file and any libraries it needs (for example a vendor driver
                    downloaded from the database's website).
                  </p>
                  <input
                    ref={fileInput}
                    type="file"
                    accept=".jar,application/java-archive"
                    multiple
                    hidden
                    onChange={(event) => {
                      upload([...(event.target.files ?? [])]);
                      event.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => fileInput.current?.click()}
                    className={smallButtonClass}
                  >
                    <Upload size={13} />
                    Choose .jar files…
                  </button>
                </div>
              )}

              <div className="rounded-md border border-(--c-2b303b) bg-(--c-171b24)">
                {files.length === 0 ? (
                  <p className="px-3 py-3 text-[11px] text-(--c-737d8d)">
                    {isNew ? 'No files chosen yet.' : 'This driver has no files yet; connections using it cannot connect.'}
                  </p>
                ) : (
                  files.map((file) => (
                    <div
                      key={file.name}
                      className="flex items-center gap-2 border-b border-(--c-2b303b) px-3 py-2 last:border-b-0"
                    >
                      <FileArchive size={13} className="shrink-0 text-(--c-858d9b)" />
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-(--c-d5d8df)">
                        {file.name}
                      </span>
                      <span className="text-[11px] text-(--c-737d8d)">
                        {formatBytes(file.size)}
                        {file.pending && ' · pending'}
                      </span>
                      <button
                        type="button"
                        title="Remove file"
                        disabled={Boolean(busy)}
                        onClick={() =>
                          file.pending
                            ? setPendingFiles((current) => current.filter((item) => item.name !== file.name))
                            : void removeFile(file.name)
                        }
                        className="rounded p-1 text-(--c-737d8d) hover:bg-(--c-252b36) hover:text-red-400"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))
                )}
              </div>

              {!isNew && selected?.maven_coordinates && (
                <p className={hintClass}>
                  Maven: <span className="font-mono">{selected.maven_coordinates}</span>
                </p>
              )}
            </div>
          </div>

          {!isNew && selected && (
            <div className="flex items-center justify-between border-t border-(--c-2b303b) pt-4">
              <span className="text-[11px] text-(--c-737d8d)">
                {selected.connection_count > 0
                  ? `Used by ${selected.connection_count} connection(s).`
                  : 'Not used by any connection.'}
              </span>
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={removeDriver}
                className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs text-red-400 hover:bg-red-500/10"
              >
                <Trash2 size={13} />
                Delete driver
              </button>
            </div>
          )}

          <p className="text-[11px] leading-relaxed text-(--c-737d8d)">
            JDBC drivers run in the bundled Java runtime. With a custom driver, browsing uses standard
            JDBC metadata: EXPLAIN, table DDL and routine definitions are only available with the
            built-in driver
            {form.dbType === 'db2i'
              ? ' (IBM i keeps all of its features)'
              : form.dbType === 'db2'
                ? ' (Db2 for LUW always uses a driver from here and keeps all of its features)'
                : ''}
            .
          </p>
        </div>
      </div>
    </Modal>
  );
}
