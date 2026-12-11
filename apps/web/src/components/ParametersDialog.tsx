import { useState } from 'react';
import type { DatabaseType } from '@tiger-database-studio/contracts';
import { Terminal } from '../icons';

import {
  parameterLiteral,
  type ParameterType,
  type ParameterValue,
  type QueryParameter,
} from '../lib/queryParameters';
import { readStorage, writeStorage } from '../lib/storage';
import Modal, { inputClass, primaryButtonClass, secondaryButtonClass } from './Modal';

const STORAGE_KEY = 'tiger.queryParameters';
const MAX_REMEMBERED = 200;

const TYPES: Array<[ParameterType, string]> = [
  ['auto', 'Auto'],
  ['text', 'Text'],
  ['number', 'Number'],
  ['null', 'NULL'],
  ['raw', 'SQL'],
];

const TYPE_HINTS: Record<ParameterType, string> = {
  auto: 'Numbers are used as is, anything else is quoted as text',
  text: 'Always quoted as text',
  number: 'Must be a number',
  null: 'NULL',
  raw: 'Inserted as an SQL expression, e.g. CURRENT_DATE',
};

/** Recently entered values (by parameter name). */
function remembered(): Record<string, ParameterValue> {
  const stored = readStorage<unknown>(STORAGE_KEY, {});
  return typeof stored === 'object' && stored !== null ? (stored as Record<string, ParameterValue>) : {};
}

function remember(values: Record<string, ParameterValue>) {
  // Recently used values go last; the oldest are dropped past the limit.
  const merged = { ...remembered() };
  for (const [key, value] of Object.entries(values)) {
    delete merged[key];
    merged[key] = value;
  }
  writeStorage(STORAGE_KEY, Object.fromEntries(Object.entries(merged).slice(-MAX_REMEMBERED)));
}

interface ParametersDialogProps {
  parameters: QueryParameter[];
  databaseType: DatabaseType | null;
  onSubmit: (values: Record<string, ParameterValue>) => void;
  onCancel: () => void;
}

export default function ParametersDialog({
  parameters,
  databaseType,
  onSubmit,
  onCancel,
}: ParametersDialogProps) {
  const [values, setValues] = useState<Record<string, ParameterValue>>(() => {
    const previous = remembered();
    return Object.fromEntries(
      parameters.map((parameter) => [
        parameter.key,
        previous[parameter.key] ?? { type: 'auto', value: '' },
      ]),
    );
  });

  const errors = Object.fromEntries(
    parameters.map((parameter) => {
      try {
        parameterLiteral(values[parameter.key], databaseType, parameter.label);
        return [parameter.key, null];
      } catch (error) {
        return [parameter.key, error instanceof Error ? error.message : 'Invalid value'];
      }
    }),
  );
  const valid = Object.values(errors).every((error) => error === null);

  const update = (key: string, patch: Partial<ParameterValue>) =>
    setValues((current) => ({ ...current, [key]: { ...current[key], ...patch } }));

  const submit = () => {
    if (!valid) return;
    remember(values);
    onSubmit(values);
  };

  return (
    <Modal
      title="Query Parameters"
      subtitle="Values are inserted into the SQL before it runs"
      icon={<Terminal size={18} />}
      onClose={onCancel}
      widthClass="max-w-[560px]"
      footer={
        <>
          <button type="button" onClick={onCancel} className={secondaryButtonClass}>
            Cancel
          </button>
          <button type="submit" form="query-parameters-form" disabled={!valid} className={primaryButtonClass}>
            Run
          </button>
        </>
      }
    >
      <form
        id="query-parameters-form"
        className="max-h-[60vh] space-y-3 overflow-y-auto p-5"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {parameters.map((parameter, index) => {
          const value = values[parameter.key];
          const error = value.value || value.type === 'null' ? errors[parameter.key] : null;
          return (
            <div key={parameter.key}>
              <div className="flex items-center gap-2">
                <label
                  htmlFor={`parameter-${index}`}
                  className="w-28 shrink-0 truncate font-mono text-xs text-(--c-d1d5db)"
                  title={`${parameter.label} (${parameter.ranges.length}×)`}
                >
                  {parameter.label}
                </label>
                <select
                  value={value.type}
                  onChange={(event) => update(parameter.key, { type: event.target.value as ParameterType })}
                  aria-label={`${parameter.label} type`}
                  title={TYPE_HINTS[value.type]}
                  className="w-24 shrink-0 rounded-md border border-(--c-343a46) bg-(--c-1c2029) px-2 py-2 text-xs text-gray-200 outline-none"
                >
                  {TYPES.map(([type, label]) => (
                    <option key={type} value={type}>
                      {label}
                    </option>
                  ))}
                </select>
                <input
                  id={`parameter-${index}`}
                  autoFocus={index === 0}
                  value={value.type === 'null' ? '' : value.value}
                  disabled={value.type === 'null'}
                  placeholder={value.type === 'null' ? 'NULL' : 'Value'}
                  onChange={(event) => update(parameter.key, { value: event.target.value })}
                  onFocus={(event) => event.target.select()}
                  className={`${inputClass} font-mono disabled:opacity-50`}
                />
              </div>
              {error && <p className="mt-1 text-right text-[11px] text-red-400">{error}</p>}
            </div>
          );
        })}
        <p className="pt-1 text-[11px] text-gray-500">
          Last used values are remembered. Enter runs the query.
        </p>
      </form>
    </Modal>
  );
}
