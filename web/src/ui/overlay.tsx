// What opens over the page: a dialog for something done now and then (a form, a longer explanation), and a menu
// for choosing one of a few things from a button. Both are named, close with Escape, and give the focus back.
//
// A menu's rows act for the owner like buttons do, and the page under an open menu is read again like any other: each
// row follows its press (`subject`, press-state.ts), so a press that began on a row while it stood for one thing
// chooses nothing once it stands for another.
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, type ButtonProps, IconButton, usePress } from "./Button.tsx";
import { shiftInto } from "./fit.ts";
import { CheckIcon, ChevronDownIcon, CloseIcon } from "./icons.tsx";

const cls = (...names: Array<string | false | undefined>) => names.filter(Boolean).join(" ");

interface DialogProps {
  title: string;
  titleHelp?: ReactNode;
  /** Intercept Escape before Chromium can cancel multiple nested dialogs in the same close group. */
  stepEscape?: boolean;
  onClose: () => void;
  /** true and "right" open at the right edge. */
  side?: boolean | "left" | "right" | "details";
  /** Responsive pane. While docked, draw its children in the page as ordinary landmarks. */
  docked?: boolean;
  /** The children fill the dialog and supply their own heading and close control. */
  panel?: boolean;
  /** Close the native dialog temporarily, keeping the form mounted while Settings is on top. */
  suspended?: boolean;
  /** A preferred starting control and the fallback if the original opener is gone. */
  initialFocus?: RefObject<HTMLElement | null>;
  returnFocus?: RefObject<HTMLElement | null>;
  className?: string;
  wide?: boolean;
  /** The dialog's actions, at its foot. */
  footer?: ReactNode;
  children: ReactNode;
}

/** Native modal isolation. Close while the element is still connected so the browser can restore the opener. */
export function Dialog({ open, ...props }: DialogProps & { open: boolean }) {
  return open ? <OpenDialog {...props} /> : null;
}

function tabStops(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>("button, a[href], input, textarea, select, summary, [tabindex], [contenteditable=true]")].filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.matches(":disabled") &&
      !el.closest("[inert], details:not([open]) > :not(summary)") &&
      el.getClientRects().length &&
      getComputedStyle(el).visibility === "visible",
  );
}

// Chromium includes overflowing regions without controls in the Tab order. Look only
// beyond the outer controls. The browser handles everything between them, including
// nested forms. Standard dialogs, custom panels and drawers can all have such regions.
function tabEdge(root: HTMLElement, control: HTMLElement | undefined, start: boolean) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  if (control) walker.currentNode = control;
  const next = () => (start && control ? walker.previousNode() : walker.nextNode());
  let edge = control;
  for (let el = next(); el; el = next()) {
    if (!(el instanceof HTMLElement) || el.hasAttribute("tabindex") || (control && el.contains(control))) continue;
    if (el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth) continue;
    if (el.closest("[inert], details:not([open]) > :not(summary)")) continue;
    const { overflowX, overflowY, visibility } = getComputedStyle(el);
    const scrolls = (value: string) => value === "auto" || value === "scroll";
    if (visibility !== "visible") continue;
    if ((scrolls(overflowY) && el.scrollHeight > el.clientHeight) || (scrolls(overflowX) && el.scrollWidth > el.clientWidth)) {
      edge = el;
      if (!control && start) break;
    }
  }
  return edge;
}

// At the ends of a drawer keep Tab in the window as well as out of the underlying page. Leave movement
// between controls (radio groups, menu rows, etc.) to the browser and to the controls themselves.
function wrapTab(this: HTMLDialogElement, event: globalThis.KeyboardEvent) {
  if (event.key !== "Tab" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  const active = document.activeElement;
  if (active?.closest("dialog") !== this) return;
  const controls = tabStops(this);
  const first = tabEdge(this, controls[0], true),
    last = tabEdge(this, controls.at(-1), false);
  if (active === this || active === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

// A trigger may be rendered again only after this update. Don't override native return to a task
// row, a new modal, or an explicit focus destination chosen by the page in the same update.
function restoreIfLost(opener?: RefObject<HTMLElement | null>) {
  if (opener)
    queueMicrotask(() => {
      if (document.activeElement === document.body) opener.current?.focus();
    });
}

function focusDocked(host: HTMLElement, retained: HTMLElement | null) {
  // The modal's Close button and footer disappear when the content docks. A read-only details pane
  // may have no controls at all, in which case land on the pane without adding a Tab stop.
  retained?.focus();
  if (host.contains(document.activeElement)) return;
  const target = tabStops(host)[0] ?? host.querySelector<HTMLElement>("nav, aside, [role=region], :scope > *");
  if (!target) return;
  if (target.tabIndex < 0) target.tabIndex = -1;
  target.focus();
}

function OpenDialog({
  title,
  titleHelp,
  stepEscape,
  onClose,
  side = false,
  docked,
  panel,
  suspended,
  initialFocus,
  returnFocus,
  className,
  wide,
  footer,
  children,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const resume = useRef<HTMLElement | null>(null);
  const invoker = useRef<HTMLElement | null>(null);
  const opener = useRef(returnFocus);
  opener.current = returnFocus;
  const heading = useId();
  // A portal's destination stays the same across resizes. Move just its host between the ordinary page and
  // the top layer, preserving component state, text selections, open disclosures and scroll positions.
  const [host] = useState(() => {
    if (docked === undefined || typeof document === "undefined") return null;
    const node = document.createElement("div");
    node.className = "ui-dialog-host";
    return node;
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.addEventListener("keydown", wrapTab);
    return () => {
      el.removeEventListener("keydown", wrapTab);
      const wasInside = el.open || dock.current?.contains(document.activeElement);
      if (el.open) el.close();
      if (wasInside) restoreIfLost(opener.current);
    };
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const current = document.activeElement;
    const wasInside = el.contains(current);
    const retained = current instanceof HTMLElement && host?.contains(current) ? current : null;
    // A drawer becoming modal must sit *behind* any decision already open in its pane.
    // Preserve the native opener chain and the mounted controls across the top-layer reorder.
    const nested: { dialog: HTMLDialogElement; trigger: HTMLElement | null }[] = [];
    if (host && !docked && !suspended && !el.open) {
      for (const dialog of [...host.querySelectorAll<HTMLDialogElement>("dialog:modal")].reverse()) {
        dialog.close();
        const trigger = document.activeElement;
        nested.unshift({ dialog, trigger: trigger instanceof HTMLElement && host.contains(trigger) ? trigger : null });
      }
    }
    const destination = docked ? dock.current : panel ? el : body.current;
    if (host && destination && host.parentNode !== destination) {
      if (host.isConnected && destination.moveBefore) destination.moveBefore(host, null);
      else destination.append(host);
    }
    if (docked || suspended) {
      if (el.open) {
        if (!docked && wasInside && current instanceof HTMLElement) resume.current = current;
        el.close();
        if (docked && wasInside && host) focusDocked(host, retained);
        else restoreIfLost(opener.current);
      } else if (!docked && retained) restoreIfLost(opener.current);
    } else if (!el.open) {
      // Settings can suspend a drawer and the dialog opened from it together. When the drawer
      // reopens, its initial control has focus. Restore the original button before showModal
      // remembers where to return. A dockable pane can have a different opener on each showing.
      if (!host) {
        if (invoker.current?.isConnected) invoker.current.focus({ preventScroll: true });
        else invoker.current = current instanceof HTMLElement ? current : null;
      }
      el.showModal();
      for (const { dialog, trigger } of nested) {
        trigger?.focus({ preventScroll: true });
        dialog.showModal();
      }
      (retained ?? resume.current ?? initialFocus?.current)?.focus();
      resume.current = null;
    }
  }, [host, docked, suspended, panel, initialFocus]);
  if (!host && docked) return children;
  const content = host ? null : children;
  return (
    <>
      {host && <div className="ui-dialog-host" ref={dock} />}
      {host && createPortal(children, host)}
      <dialog
        ref={ref}
        className={cls(
          "ui-dialog",
          side && "ui-dialog--side",
          side === "left" && "ui-dialog--left",
          side === "details" && "ui-dialog--details",
          wide && "ui-dialog--wide",
          className,
        )}
        aria-label={panel ? title : undefined}
        aria-labelledby={panel ? undefined : heading}
        onKeyDown={(e) => {
          if (stepEscape && e.key === "Escape" && !e.defaultPrevented && (e.target as Element).closest("dialog") === e.currentTarget) {
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) onClose();
          }
        }}
        onCancel={(e) => {
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          onClose();
        }}
        onClick={(e) => {
          if (e.target === ref.current) onClose();
        }}
      >
        {panel ? (
          content
        ) : (
          <div className="ui-dialog-box">
            <header className="ui-dialog-head">
              {titleHelp ? (
                <div className="ui-topic">
                  <h2 id={heading}>{title}</h2>
                  {titleHelp}
                </div>
              ) : (
                <h2 id={heading}>{title}</h2>
              )}
              <IconButton label="Close" icon={<CloseIcon />} onClick={onClose} />
            </header>
            <div className="ui-dialog-body" ref={body}>
              {content}
            </div>
            {footer && <footer className="ui-dialog-foot">{footer}</footer>}
          </div>
        )}
      </dialog>
    </>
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
  destructive?: boolean;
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
      className={cls("ui-menu-item", item.destructive && "ui-menu-item--danger")}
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
  contextual = false,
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
  /** Icon-only administrative menu, anchored above scroll containers. */
  contextual?: boolean;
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
    if (contextual && trigger.current) {
      if (!el.matches(":popover-open")) el.showPopover();
      const b = trigger.current.getBoundingClientRect();
      el.style.left = Math.max(6, Math.min(b.right - el.offsetWidth, innerWidth - el.offsetWidth - 6)) + "px";
      const top = b.bottom + 4 + el.offsetHeight <= innerHeight - 6 ? b.bottom + 4 : b.top - 4 - el.offsetHeight;
      el.style.top = Math.max(6, Math.min(top, innerHeight - el.offsetHeight - 6)) + "px";
      return;
    }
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
    // A dialog can reflow around a stationary menu without a window resize
    // (including when the inspector changes width or zoom). Follow its host.
    const host = contextual && trigger.current?.closest("dialog");
    const resize = host ? new ResizeObserver(fit) : null;
    if (host) resize?.observe(host);
    if (contextual) document.addEventListener("scroll", fit, true);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", fit);
      document.removeEventListener("scroll", fit, true);
    };
  }, [open, contextual]);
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
      <Button
        ref={trigger}
        aria-label={contextual ? label : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        {...button}
      >
        {children}
        {!contextual && <ChevronDownIcon className="ui-menu-caret" />}
      </Button>
      {open && (
        <div
          ref={list}
          popover={contextual ? "manual" : undefined}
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
