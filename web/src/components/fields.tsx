import { createContext, useContext, useEffect, useId, useState, type ReactNode } from "react";
import type { Level } from "../domain/client";
import { LEVEL_LABELS } from "../domain/client";
import { formatWholeNumber, parseWholeNumber } from "../domain/numbers";

interface FieldShellProps {
  label: string;
  hint?: string;
  unknown: boolean;
  onUnknownChange?: (unknown: boolean) => void;
  children: (id: string) => ReactNode;
}

// Every nullable field carries an explicit 未知 switch so unknown never collapses into 0 or "".
function FieldShell({ label, hint, unknown, onUnknownChange, children }: FieldShellProps) {
  const id = useId();
  return (
    <div className={`field${unknown ? " is-unknown" : ""}`}>
      <div className="field-head">
        <label htmlFor={id}>{label}</label>
        {onUnknownChange && (
          <button
            type="button"
            className="unknown-toggle"
            aria-pressed={unknown}
            onClick={() => {
              onUnknownChange(!unknown);
              // With no earlier value to restore, the field stays unknown until something is typed.
              if (unknown) document.getElementById(id)?.focus();
            }}
          >
            未知
          </button>
        )}
      </div>
      {children(id)}
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}

interface NumberInputProps {
  label: string;
  value: number | null;
  unit?: string;
  hint?: string;
  onChange: (value: number | null) => void;
}

// Lets the form tell the workspace which fields currently hold rejected input.
export const InvalidFieldContext = createContext<(label: string, invalid: boolean) => void>(() => {});

export function NumberInput({ label, value, unit, hint, onChange }: NumberInputProps) {
  // Remember the last known value so toggling 未知 off restores it instead of inventing 0.
  const [lastKnown, setLastKnown] = useState<number | null>(value);
  const [raw, setRaw] = useState(formatWholeNumber(value));
  const [error, setError] = useState<string | null>(null);
  const [synced, setSynced] = useState(value);
  const reportInvalid = useContext(InvalidFieldContext);
  const errorId = useId();

  // Value changed from outside (未知 toggle, reset): show it and drop any rejected text.
  if (value !== synced) {
    setSynced(value);
    setRaw(formatWholeNumber(value));
    setError(null);
  }

  useEffect(() => {
    reportInvalid(label, error !== null);
    return () => reportInvalid(label, false);
  }, [label, error, reportInvalid]);

  const unknown = value === null;
  const commit = (text: string) => {
    setRaw(text);
    const parsed = parseWholeNumber(text);
    if (!parsed.ok) {
      setError(parsed.error); // keep the last valid value; never coerce the typo
      return;
    }
    setError(null);
    setSynced(parsed.value);
    if (parsed.value !== null) setLastKnown(parsed.value);
    onChange(parsed.value);
  };

  return (
    <FieldShell
      label={label}
      hint={hint}
      unknown={unknown && error === null}
      onUnknownChange={(next) => {
        if (!next) return onChange(lastKnown ?? null);
        setRaw("");
        setError(null);
        setSynced(null);
        onChange(null);
      }}
    >
      {(id) => (
        <>
          <div className={`input-with-unit${error ? " is-invalid" : ""}`}>
            <input
              id={id}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={error !== null}
              aria-describedby={error ? errorId : undefined}
              placeholder={unknown ? "未知" : ""}
              value={raw}
              onChange={(event) => commit(event.target.value)}
              onBlur={() => error === null && setRaw(formatWholeNumber(value))}
            />
            {unit && <span className="unit">{unit}</span>}
          </div>
          {error && (
            <p className="field-error" id={errorId} role="alert">
              {error}此欄仍記錄為{unknown ? "「未知」" : ` ${formatWholeNumber(value)}`}。
            </p>
          )}
        </>
      )}
    </FieldShell>
  );
}

interface TextInputProps {
  label: string;
  value: string | null;
  hint?: string;
  multiline?: boolean;
  onChange: (value: string | null) => void;
}

export function TextInput({ label, value, hint, multiline, onChange }: TextInputProps) {
  const [lastKnown, setLastKnown] = useState<string>(value ?? "");
  const unknown = value === null;
  const handle = (text: string) => {
    setLastKnown(text);
    onChange(text.trim() === "" ? null : text);
  };
  return (
    <FieldShell
      label={label}
      hint={hint}
      unknown={unknown}
      onUnknownChange={(next) => onChange(next ? null : lastKnown || null)}
    >
      {(id) =>
        multiline ? (
          <textarea id={id} rows={2} placeholder={unknown ? "未知" : ""} value={value ?? ""} onChange={(e) => handle(e.target.value)} />
        ) : (
          <input id={id} type="text" placeholder={unknown ? "未知" : ""} value={value ?? ""} onChange={(e) => handle(e.target.value)} />
        )
      }
    </FieldShell>
  );
}

interface ChoiceProps<T extends string> {
  label: string;
  value: T | null;
  options: { value: T; label: string }[];
  hint?: string;
  allowUnknown?: boolean;
  onChange: (value: T | null) => void;
}

// Segmented buttons are easier to hit on a touch screen than a native select.
export function Choice<T extends string>({ label, value, options, hint, allowUnknown = true, onChange }: ChoiceProps<T>) {
  return (
    <FieldShell label={label} hint={hint} unknown={value === null}>
      {(id) => (
        <div className="segmented" role="radiogroup" id={id} aria-label={label}>
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={value === option.value}
              onClick={() => onChange(option.value)}
            >
              {option.label}
            </button>
          ))}
          {allowUnknown && (
            <button type="button" role="radio" aria-checked={value === null} onClick={() => onChange(null)}>
              未知
            </button>
          )}
        </div>
      )}
    </FieldShell>
  );
}

export const levelOptions: { value: Exclude<Level, null>; label: string }[] = (
  ["low", "medium", "high"] as const
).map((value) => ({ value, label: LEVEL_LABELS[value] }));
