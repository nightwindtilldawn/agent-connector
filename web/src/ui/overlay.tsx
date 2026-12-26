// What opens over the page: a dialog for something done now and then (a form, a longer explanation), and a menu
// for choosing one of a few things from a button. Both are named, close with Escape, and give the focus back.
//
// A menu's rows act for the owner like buttons do, and the page under an open menu is read again like any other: each
// row follows its press (`subject`, press-state.ts), so a press that began on a row while it stood for one thing
// chooses nothing once it stands for another.
import { type KeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, type ButtonProps, IconButton, usePress } from "./Button.tsx";
import { shiftInto } from "./fit.ts";
import { CheckIcon, ChevronDownIcon, CloseIcon } from "./icons.tsx";

const cls = (...names: Array<string | false | undefined>) => names.filter(Boolean).join(" ");

/**
 * A modal dialog. The browser keeps the focus inside it and gives it back on closing. `side` draws it as a panel
 * at the window's right edge, for something read beside the page. Nothing is drawn while it is closed.
 */
export function Dialog({
  open,
  title,
  onClose,
  side = false,
  wide = false,
  footer,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  side?: boolean;
  wide?: boolean;
  /** The dialog's actions, at its foot. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);
  if (!open) return null;
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes a dialog natively; the click is on its backdrop only
    <dialog
      ref={ref}
      className={cls("ui-dialog", side && "ui-dialog--side", wide && "ui-dialog--wide")}
      aria-labelledby={heading}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className="ui-dialog-box">
        <header className="ui-dialog-head">
          <h2 id={heading}>{title}</h2>
          <IconButton label="Close" icon={<CloseIcon />} onClick={onClose} />
        </header>
        <div className="ui-dialog-body">{children}</div>
        {footer && <footer className="ui-dialog-foot">{footer}</footer>}
      </div>
    </dialog>
  );
}

export interface MenuItem<T extends string> {
  id: T;
  /** Two lines of it are shown at most. Give the whole name as `title` where it can be longer. */
  label: string;
  /** The end of the name that tells this item from another with the same label. It is never cut, however long the label is. */
  tail?: string;
  /** The item's whole name, shown on hover: for a label that may be cut. */
  title?: string;
  /**
   * What choosing it does and to what, where the page can come to show another under it: a press acts only if this
   * is the same at its release as at its start (press-state.ts). Its `id` where nothing is given.
   */
  subject?: string;
  /** A second line: what choosing it does, or why it can't be chosen. */
  help?: string;
  /** Drawn before the label: an agent's mark, an icon. */
  mark?: ReactNode;
  /** One of a set of which one is chosen: drawn with a check. Leave out for a plain action. */
  checked?: boolean;
  disabled?: boolean;
  /** A heading above this item, starting a group. */
  group?: string;
}

/** One row of a menu: a button that follows its press, by pointer, touch, Space or Enter, like the shared Button. */
function MenuRow<T extends string>({ item, onChoose }: { item: MenuItem<T>; onChoose: () => void }) {
  const pressed = usePress(item.subject ?? item.id, false, { onClick: onChoose });
  return (
    <button
      type="button"
      {...(item.checked === undefined ? { role: "menuitem" } : { role: "menuitemradio", "aria-checked": item.checked })}
      tabIndex={-1}
      disabled={item.disabled}
      className="ui-menu-item"
      title={item.title}
      {...pressed}
    >
      {item.mark && <span className="ui-menu-mark">{item.mark}</span>}
      <span className="ui-menu-text">
        <span className="ui-menu-label">
          <span className="ui-menu-label-text">{item.label}</span>
          {item.tail && <span className="ui-menu-tail">{item.tail}</span>}
        </span>
        {item.help && <span className="ui-menu-help">{item.help}</span>}
      </span>
      {item.checked && <CheckIcon className="ui-menu-check" />}
    </button>
  );
}

/**
 * A button that opens a short list to choose from. Arrow keys move, Enter or Space chooses, Escape closes and
 * returns to the button. `up` opens it above the button, for one at the foot of the page. While its button is
 * disabled nothing can be chosen: a list that was open closes.
 */
export function Menu<T extends string>({
  label,
  items,
  onChoose,
  children,
  align = "start",
  up = false,
  footer,
  ...button
}: {
  /** The menu's accessible name. */
  label: string;
  items: ReadonlyArray<MenuItem<T>>;
  onChoose: (id: T) => void;
  /** The button's content. */
  children: ReactNode;
  align?: "start" | "end";
  up?: boolean;
  /**
   * A last row under the items: one more action, as a button. Receives what closes the menu. Give the button
   * `role="menuitem"` and `tabIndex={-1}`: the arrow keys then reach it as they reach the items.
   */
  footer?: (close: () => void) => ReactNode;
} & Pick<ButtonProps, "variant" | "size" | "icon" | "disabled" | "className">) {
  const [wanted, setOpen] = useState(false);
  const off = button.disabled === true;
  // Told while rendering, so no frame offers a choice that can't be made.
  if (off && wanted) setOpen(false);
  const open = wanted && !off;
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = (focus = true) => {
    setOpen(false);
    if (focus) trigger.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    const rows = list.current?.querySelectorAll<HTMLElement>("[role^=menuitem]:not(:disabled)");
    (([...(rows ?? [])].find((r) => r.getAttribute("aria-checked") === "true") ?? rows?.[0]) as HTMLElement | undefined)?.focus();
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  // The list opens beside its button, which can stand anywhere in a narrow window: it is moved until all of it is in
  // the window, each time it is drawn and when the window's size changes.
  const fit = () => {
    const el = list.current;
    if (!el) return;
    el.style.translate = "";
    const box = el.getBoundingClientRect();
    const by = Math.round(shiftInto(box.left, box.right, document.documentElement.clientWidth));
    if (by) el.style.translate = `${by}px 0`;
  };
  useLayoutEffect(() => {
    if (open) fit();
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: fit reads only refs, which are the same for the menu's life
  useEffect(() => {
    if (!open) return;
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open]);
  const keys = (e: KeyboardEvent) => {
    const rows = [...(list.current?.querySelectorAll<HTMLElement>("[role^=menuitem]:not(:disabled)") ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (to !== undefined && rows.length) {
      e.preventDefault();
      rows[(to + rows.length) % rows.length].focus();
    } else if (e.key === "Tab") setOpen(false);
  };
  return (
    <div className="ui-menu" ref={root}>
      <Button ref={trigger} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} {...button}>
        {children}
        <ChevronDownIcon className="ui-menu-caret" />
      </Button>
      {open && (
        <div
          ref={list}
          role="menu"
          aria-label={label}
          className={cls("ui-menu-list", align === "end" && "ui-menu-list--end", up && "ui-menu-list--up")}
          onKeyDown={keys}
        >
          {items.map((item) => (
            <div key={item.id} role="none">
              {item.group && (
                <div className="ui-menu-group" role="presentation">
                  {item.group}
                </div>
              )}
              <MenuRow
                item={item}
                onChoose={() => {
                  close();
                  onChoose(item.id);
                }}
              />
            </div>
          ))}
          {footer && (
            <div className="ui-menu-foot" role="none">
              {footer(() => close(false))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
