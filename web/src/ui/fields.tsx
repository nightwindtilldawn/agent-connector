// Text, folder, number and choice fields. Each has a visible label (or one named by the row it sits in), its
// help below, and an error that is linked to it and announced. A field never changes what was typed into it on
// its own: a refresh of the data around it keeps the draft (the page owns the draft's state).
import { useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { FolderIcon, InfoIcon, WarningIcon, ErrorIcon } from "./icons.tsx";

export type MessageTone = "danger" | "warning" | "info";

/** A line under a field or a control: an error, a warning or a hint, with its icon. */
export function FieldMessage({ tone = "danger", id, children }: { tone?: MessageTone; id?: string; children: ReactNode }) {
  const Icon = tone === "danger" ? ErrorIcon : tone === "warning" ? WarningIcon : InfoIcon;
  return (
    <p id={id} className={`ui-field-message${tone === "danger" ? "" : ` ui-field-message--${tone}`}`} role={tone === "info" ? undefined : "status"}>
      <Icon />
      <span>{children}</span>
    </p>
  );
}

interface FieldFrame {
  label?: ReactNode;
  help?: ReactNode;
  error?: ReactNode;
}

/** The label, control, help and error of one field. `children` gets the ids to link. */
export function Field({
  label,
  help,
  error,
  children,
  className,
}: FieldFrame & { children: (ids: { id: string; describedBy?: string; invalid: boolean }) => ReactNode; className?: string }) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, helpId].filter(Boolean).join(" ") || undefined;
  return (
    <div className={`ui-field${className ? ` ${className}` : ""}`}>
      {label && (
        <label className="ui-field-label" htmlFor={id}>
          {label}
        </label>
      )}
      {children({ id, describedBy, invalid: !!error })}
      {help && (
        <span id={helpId} className="ui-field-help">
          {help}
        </span>
      )}
      {error && (
        <FieldMessage id={errorId} tone="danger">
          {error}
        </FieldMessage>
      )}
    </div>
  );
}

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "id">;

export function TextField({ label, help, error, className, ...input }: FieldFrame & InputProps) {
  return (
    <Field label={label} help={help} error={error} className={className}>
      {({ id, describedBy, invalid }) => <input id={id} className="ui-input" aria-describedby={describedBy} aria-invalid={invalid || undefined} {...input} />}
    </Field>
  );
}

/** A folder, typed as a full path; the folder icon says what it takes. */
export function FolderField({ label, help, error, className, ...input }: FieldFrame & InputProps) {
  return (
    <Field label={label} help={help} error={error} className={className}>
      {({ id, describedBy, invalid }) => (
        <span className="ui-input-group">
          <FolderIcon />
          <input
            id={id}
            className="ui-input"
            spellCheck={false}
            autoComplete="off"
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            {...input}
          />
        </span>
      )}
    </Field>
  );
}

/** A whole number with its unit and the range it allows. */
export function NumberField({
  label,
  help,
  error,
  unit,
  min,
  max,
  className,
  ...input
}: FieldFrame & Omit<InputProps, "type" | "min" | "max"> & { unit?: string; min: number; max: number }) {
  return (
    <Field label={label} help={help} error={error} className={className}>
      {({ id, describedBy, invalid }) => (
        <span className="ui-number">
          <input
            id={id}
            className="ui-input"
            type="number"
            inputMode="numeric"
            min={min}
            max={max}
            aria-describedby={[unit && `${id}-unit`, `${id}-range`, describedBy].filter(Boolean).join(" ")}
            aria-invalid={invalid || undefined}
            {...input}
          />
          {unit && (
            <span className="ui-number-unit" id={`${id}-unit`}>
              {unit}
            </span>
          )}
          <span className="ui-number-range" id={`${id}-range`}>
            <span className="ui-visually-hidden">Allowed: </span>
            {min}–{max}
          </span>
        </span>
      )}
    </Field>
  );
}

export function Select({ label, help, error, className, children, ...select }: FieldFrame & Omit<SelectHTMLAttributes<HTMLSelectElement>, "id">) {
  return (
    <Field label={label} help={help} error={error} className={className}>
      {({ id, describedBy, invalid }) => (
        <select id={id} className="ui-input" aria-describedby={describedBy} aria-invalid={invalid || undefined} {...select}>
          {children}
        </select>
      )}
    </Field>
  );
}

export function TextArea({ label, help, error, className, ...area }: FieldFrame & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "id">) {
  return (
    <Field label={label} help={help} error={error} className={className}>
      {({ id, describedBy, invalid }) => <textarea id={id} className="ui-input" aria-describedby={describedBy} aria-invalid={invalid || undefined} {...area} />}
    </Field>
  );
}

export function Checkbox({ label, ...input }: { label: ReactNode } & Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  return (
    <label className="ui-checkbox">
      <input type="checkbox" {...input} />
      <span>{label}</span>
    </label>
  );
}
