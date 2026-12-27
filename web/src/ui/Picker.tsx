import "./picker.css";
import { useState, useLayoutEffect, useRef, useId, type ReactNode, type KeyboardEvent } from "react";
import { Button } from "./Button.tsx";
import { TextField } from "./fields.tsx";
import { ChevronDownIcon, CheckIcon } from "./icons.tsx";

interface Option {
  id: string;
  label: string;
  detail?: string;
  icon?: ReactNode;
}
export function Picker({
  label,
  name,
  value,
  options,
  onChange,
  disabled,
  placeholder = "Choose…",
}: {
  label: string;
  name: string;
  value: string;
  options: Option[];
  onChange: (id: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null),
    box = useRef<HTMLFieldSetElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const current = options.find((o) => o.id === value);
  const filtered = options.filter((o) => (o.label + " " + o.id).toLowerCase().includes(query.trim().toLowerCase()));
  const searchable = options.length > 4;
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  function move(index: number) {
    const rows = box.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    if (rows?.length) rows[(index + rows.length) % rows.length]?.focus();
  }
  function keys(e: KeyboardEvent) {
    const search = e.target instanceof HTMLInputElement;
    const index = Array.from(box.current?.querySelectorAll('[role="option"]') ?? []).indexOf(e.target as Element);
    if (e.key === "Escape") close();
    else if (e.key === "Tab") {
      setOpen(false);
      trigger.current?.focus();
      return;
    } else if (e.key === "ArrowDown") move(index + 1);
    else if (e.key === "ArrowUp") move(search ? -1 : index - 1);
    else if (!search && e.key === "Home") move(0);
    else if (!search && e.key === "End") move(-1);
    else if (search && e.key === "Enter" && filtered[0] && !e.nativeEvent.isComposing) {
      onChange(filtered[0].id);
      close();
    } else return;
    e.preventDefault();
  }
  useLayoutEffect(() => {
    const t = trigger.current,
      p = box.current;
    if (!open || !t || !p) return;
    if (disabled) {
      setOpen(false);
      return;
    }
    function position() {
      if (!t || !p) return;
      const r = t.getBoundingClientRect(),
        below = innerHeight - r.bottom - 12;
      const up = below < 255 && r.top > below;
      p.style.width = Math.min(innerWidth - 24, Math.max(288, r.width)) + "px";
      p.style.left = Math.max(12, Math.min(r.left, innerWidth - p.offsetWidth - 12)) + "px";
      p.style.maxHeight = Math.min(340, Math.max(90, up ? r.top - 12 : below)) + "px";
      const desired = up ? r.top - p.offsetHeight - 4 : r.bottom + 4;
      p.style.top = Math.max(4, Math.min(innerHeight - p.offsetHeight - 4, desired)) + "px";
    }
    p.showPopover();
    position();
    (p.querySelector<HTMLElement>("input,[aria-selected=true]") ?? p.querySelector<HTMLElement>("[role=option]"))?.focus({ preventScroll: true });
    const resize = new ResizeObserver(position);
    resize.observe(p);
    const outside = (e: Event) => {
      if (!p.contains(e.target as Node) && !t.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => {
      resize.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
      p.hidePopover();
    };
  }, [open, disabled]);
  return (
    <>
      <Button
        className="ui-picker"
        name={name}
        value={value}
        ref={trigger}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label + ", " + (current?.label ?? placeholder)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setQuery("");
            setOpen(true);
          }
        }}
        onClick={() => {
          setQuery("");
          setOpen(!open);
        }}
      >
        {current?.icon}
        <span>{current?.label ?? placeholder}</span>
        <ChevronDownIcon />
      </Button>
      {open && (
        <fieldset className="ui-picker-panel" popover="manual" ref={box} onKeyDown={keys} aria-label={label}>
          {searchable && <TextField label={"Search " + label.toLowerCase()} value={query} onChange={(e) => setQuery(e.target.value)} />}
          <div role="listbox" id={id} aria-label={label}>
            {filtered.map((o) => (
              <Button
                key={o.id}
                variant="quiet"
                role="option"
                tabIndex={-1}
                aria-selected={o.id === value}
                value={o.id}
                subject={o.id}
                onClick={() => {
                  onChange(o.id);
                  close();
                }}
              >
                {o.icon}
                <span>
                  {o.label}
                  {o.detail && <small>{o.detail}</small>}
                </span>
                {o.id === value && <CheckIcon />}
              </Button>
            ))}
          </div>
          {!filtered.length && <div role="status">No matches</div>}
        </fieldset>
      )}
    </>
  );
}
