// Text, folder, number and choice fields. Each has a visible label (or one named by the row it sits in), its
// help below, and an error that is linked to it and announced. A field never changes what was typed into it on
// its own: a refresh of the data around it keeps the draft (the page owns the draft's state).
import { useId, type InputHTMLAttributes, type ReactNode, type Ref, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { IconButton } from "./Button.tsx";
import { FolderIcon, InfoIcon, MinusIcon, PlusIcon, SearchIcon, WarningIcon, ErrorIcon } from "./icons.tsx";

export type MessageTone = "danger" | "warning" | "info";

/**
 * A line under a field or a control: an error, a warning or a hint, with its icon. An error or a warning is
 * announced politely; `urgent` announces it at once (role="alert"), for input that blocks the next step.
 */
export function FieldMessage({ tone = "danger", id, urgent, children }: { tone?: MessageTone; id?: string; urgent?: boolean; children: ReactNode }) {
  const Icon = tone === "danger" ? ErrorIcon : tone === "warning" ? WarningIcon : InfoIcon;
  return (
    <p
      id={id}
      className={`ui-field-message${tone === "danger" ? "" : ` ui-field-message--${tone}`}`}
      role={urgent ? "alert" : tone === "info" ? undefined : "status"}
    >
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

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "id"> & { ref?: Ref<HTMLInputElement> };

/** An `aria-describedby` of yours, for a description that stands elsewhere, is added to the field's own error and help. */
export function TextField({ label, help, error, className, "aria-describedby": elsewhere, ...input }: FieldFrame & InputProps) {
  return (
    <Field label={label} help={help} error={error} className={className}>
      {({ id, describedBy, invalid }) => (
        <input
          id={id}
          className="ui-input"
          aria-describedby={[describedBy, elsewhere].filter(Boolean).join(" ") || undefined}
          aria-invalid={invalid || undefined}
          {...input}
        />
      )}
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

/** What to look for; the magnifier says what it does. Name it with `label`, or `aria-label` where the group's title already says it. */
export function SearchField({ label, help, error, className, ...input }: FieldFrame & Omit<InputProps, "type">) {
  return (
    <Field label={label} help={help} error={error} className={className}>
      {({ id, describedBy, invalid }) => (
        <span className="ui-input-group">
          <SearchIcon />
          <input id={id} className="ui-input" type="search" autoComplete="off" aria-describedby={describedBy} aria-invalid={invalid || undefined} {...input} />
        </span>
      )}
    </Field>
  );
}

/**
 * A whole number with its unit and the range it allows. `onStep` puts a button on each side that takes one off or adds
 * one: the page changes the number it holds. At an end of the range that button does nothing, and keeps the focus.
 */
export function NumberField({
  label,
  help,
  error,
  unit,
  min,
  max,
  onStep,
  className,
  ...input
}: FieldFrame & Omit<InputProps, "type" | "min" | "max"> & { unit?: string; min: number; max: number; onStep?: (by: 1 | -1) => void }) {
  const typed = input.value === "" ? Number.NaN : Number(input.value);
  const step = (by: 1 | -1, name: string, icon: ReactNode, ends: boolean) =>
    onStep && <IconButton label={name} icon={icon} disabled={input.disabled} aria-disabled={ends || undefined} onClick={() => !ends && onStep(by)} />;
  return (
    <Field label={label} help={help} error={error} className={className}>
      {({ id, describedBy, invalid }) => (
        <span className={onStep ? "ui-number ui-number--steps" : "ui-number"}>
          {step(-1, "Decrease", <MinusIcon />, typed <= min)}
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
          {step(1, "Increase", <PlusIcon />, typed >= max)}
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

/**
 * A checkbox and its label. `multiline` aligns the control with the first line of a wrapping label. `help` adds a line under the label. `consent` is for a sentence or two the person
 * confirms: smaller text, with the box beside its first line. Every other attribute (`checked`, `aria-label`,
 * `value`, `disabled`) goes to the native input.
 */
export function Checkbox({
  label,
  help,
  consent,
  multiline,
  ...input
}: { label: ReactNode; help?: ReactNode; consent?: boolean; multiline?: boolean } & Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  return (
    <label className={consent || help || multiline ? "ui-checkbox ui-checkbox--long" : "ui-checkbox"}>
      <input type="checkbox" {...input} />
      <span className={consent ? "ui-checkbox-consent" : undefined}>
        {label}
        {help && <span className="ui-checkbox-help">{help}</span>}
      </span>
    </label>
  );
}
