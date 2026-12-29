import { useEffect, useState, type ReactNode } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS } from "./api.ts";
import { setStripPrefs, STRIP_DEFAULTS, stripPrefsSaved, useStripPrefs, type StripPrefs } from "./stripPrefs.ts";
import {
  Button,
  ChoiceList,
  Confirm,
  Disclosure,
  FieldMessage,
  InfoHelp,
  Notice,
  RefreshButton,
  Segmented,
  Select,
  SettingRow,
  Switch,
  TextField,
} from "./ui/index.ts";
import "./notification-settings.css";

// Illustrations only. No account data or subscriptions in the style picker.
function Preview({ hud = false }: { hud?: boolean }) {
  return (
    <span aria-hidden="true" className="notification-preview">
      <span className={hud ? "notification-icons" : "notification-list"}>
        {Object.keys(AGENTS)
          .slice(0, hud ? 3 : 2)
          .map((agent) => (
            <span key={agent}>
              <AgentLogo agent={agent} size={hud ? 16 : 14} />
              {!hud && <span className="notification-lines" />}
            </span>
          ))}
      </span>
    </span>
  );
}

function Monitor({ value }: { value: string }) {
  const displays = typeof window !== "undefined" && window.agentConnector?.displays;
  const [options, setOptions] = useState<{ id: string; label: string }[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    if (!displays || state !== "loading") return;
    let current = true;
    void displays().then(
      (items) => {
        if (!current) return;
        if (items.length) setOptions(items);
        setState(items.length ? "ready" : "failed");
      },
      () => current && setState("failed"),
    );
    return () => {
      current = false;
    };
  }, [displays, state]);

  const missing = value !== "primary" && !options.some((o) => o.id === value);
  return (
    <SettingRow
      id="set-strip-monitor"
      label="Monitor"
      stack
      help={!displays ? "Choose a monitor in the desktop app." : "Changing the monitor or corner replaces both saved positions."}
    >
      {displays && (
        <>
          <div className="notification-monitor">
            <Select aria-labelledby="set-strip-monitor" value={value} onChange={(e) => setStripPrefs({ monitor: e.target.value })}>
              <option value="primary">Primary display</option>
              {missing && (
                <option disabled value={value}>
                  Saved display
                </option>
              )}
              {options.map((o) => (
                <option value={o.id} key={o.id}>
                  {o.label}
                </option>
              ))}
            </Select>
            <RefreshButton label="Refresh displays" busy={state === "loading"} onClick={() => setState("loading")} />
          </div>
          {state === "failed" && <FieldMessage urgent>Couldn’t refresh displays. Check the connection and retry.</FieldMessage>}
          {missing && state === "ready" && (
            <FieldMessage tone="warning">Saved display disconnected. Check the position on your available displays.</FieldMessage>
          )}
        </>
      )}
    </SettingRow>
  );
}

function QuietTime({ value, label, onChange }: { value: string; label: string; onChange: (t: string) => void }) {
  const [incomplete, setIncomplete] = useState(false);
  return (
    <TextField
      label={label}
      type="time"
      value={incomplete ? "" : value}
      required
      onChange={(e) => {
        const next = e.target.value;
        setIncomplete(!next);
        if (next) onChange(next);
      }}
      onBlur={() => setIncomplete(false)}
      error={incomplete && `Enter a time. Still using ${value}.`}
    />
  );
}

export function NotificationSettings({ shortcut }: { shortcut: ReactNode }) {
  const p = useStripPrefs();
  const desktop = typeof window !== "undefined" && !!window.agentConnector;
  const saved = stripPrefsSaved(p);
  function toggle(id: string, key: keyof { [K in keyof StripPrefs as StripPrefs[K] extends boolean ? K : never]: true }, label: string, help?: string) {
    return (
      <SettingRow id={id} label={label} help={help}>
        <Switch state labelledBy={id} describedBy={help ? id + "-help" : undefined} checked={p[key]} onChange={(on) => setStripPrefs({ [key]: on })} />
      </SettingRow>
    );
  }
  return (
    <div className="ui-page notification-settings">
      {!saved && (
        <Notice tone="danger" title="Couldn’t verify saved notification preferences" actions={<Button onClick={() => setStripPrefs({})}>Retry save</Button>}>
          {desktop
            ? "Floating notifications may still show session names and use the previous settings."
            : "Changes may last only until you close this browser."}
        </Notice>
      )}
      {toggle(
        "set-strip",
        "enabled",
        "Floating notifications",
        desktop
          ? "Select a notification to answer in the Workbench."
          : "Saved in this browser only. Open the desktop app to change its floating notifications.",
      )}
      <SettingRow id="set-strip-style" label="Notification style" stack>
        <div className="notification-previews">
          <ChoiceList
            labelledBy="set-strip-style"
            value={p.style}
            onChange={(style) => setStripPrefs({ style })}
            options={[
              ["traditional", "Traditional strip", <Preview key="traditional" />],
              ["hud", "Agent HUD", <Preview key="hud" hud />],
            ]}
          />
        </div>
      </SettingRow>
      <SettingRow id="set-strip-when" label="Show when" stack>
        <Segmented
          peers
          labelledBy="set-strip-when"
          value={p.showWhen}
          onChange={(showWhen) => setStripPrefs({ showWhen })}
          options={[
            ["background", "Activity in background"],
            ["always", "Any activity"],
            ["pinned", "Always visible"],
          ]}
        />
      </SettingRow>
      {shortcut}
      <Disclosure section chevron="end" summary="Traditional strip" meta={p.style === "traditional" ? "Selected" : undefined}>
        <SettingRow id="set-strip-mode" label="Display mode" stack help={p.manual ? `Manually ${p.manual}. Choose a mode to clear this override.` : undefined}>
          <Segmented
            peers
            labelledBy="set-strip-mode"
            value={p.mode}
            onChange={(mode) => setStripPrefs({ mode })}
            options={[
              ["adaptive", "Adaptive"],
              ["compact", "Compact counter"],
              ["expanded", "Expanded list"],
            ]}
          />
        </SettingRow>
        {toggle("set-strip-limits", "showLimits", "Remaining allowance")}
      </Disclosure>
      <Disclosure section chevron="end" summary="Agent HUD" meta={p.style === "hud" ? "Selected" : undefined}>
        <SettingRow id="set-hud-orientation" label="Dock layout" stack>
          <Segmented
            peers
            labelledBy="set-hud-orientation"
            value={p.orientation}
            onChange={(orientation) => setStripPrefs({ orientation })}
            options={[
              ["auto", "Follow edge"],
              ["horizontal", "Horizontal"],
              ["vertical", "Vertical"],
            ]}
          />
        </SettingRow>
        <SettingRow id="set-hud-agents" label="Agent visibility" stack>
          <Segmented
            peers
            labelledBy="set-hud-agents"
            value={p.agents}
            onChange={(agents) => setStripPrefs({ agents })}
            options={[
              ["active", "Active agents"],
              ["all", "All agents"],
            ]}
          />
        </SettingRow>
        {toggle("set-hud-indicators", "indicators", "Allowance rings")}
        {toggle("set-hud-minimized", "minimized", "Minimize to counter")}
        <SettingRow id="set-hud-animation" label="Message animation" stack>
          <Segmented
            peers
            labelledBy="set-hud-animation"
            value={p.animation}
            onChange={(animation) => setStripPrefs({ animation })}
            options={[
              ["plane", "Paper plane"],
              ["envelope", "Envelope"],
              ["off", "Off"],
            ]}
          />
        </SettingRow>
      </Disclosure>
      <Disclosure section chevron="end" summary="Activity and privacy">
        {toggle("set-strip-working", "showWorking", "Working sessions")}
        {toggle("set-strip-finished", "showFinished", "Finished turns")}
        {toggle("set-strip-previews", "previews", "Show session details", p.privacy ? "Hidden while privacy mode is on." : undefined)}
        {toggle("set-strip-privacy", "privacy", "Privacy mode", "Hide session names and workstreams in both styles.")}
        {!saved && p.privacy && <FieldMessage>Privacy changes may not have taken effect. Retry saving above.</FieldMessage>}
      </Disclosure>
      <Disclosure section chevron="end" summary="Appearance and position">
        <SettingRow id="set-strip-size" label="Size" stack>
          <Segmented
            peers
            labelledBy="set-strip-size"
            value={p.size}
            onChange={(size) => setStripPrefs({ size })}
            options={[
              ["small", "Small"],
              ["medium", "Medium"],
              ["large", "Large"],
            ]}
          />
        </SettingRow>
        <SettingRow id="set-strip-opacity" label="Opacity">
          <Select aria-labelledby="set-strip-opacity" value={p.opacity} onChange={(e) => setStripPrefs({ opacity: Number(e.target.value) })}>
            {Array.from({ length: 41 }, (_, i) => 100 - i).map((n) => (
              <option value={n} key={n}>
                {n}%
              </option>
            ))}
          </Select>
        </SettingRow>
        {toggle("set-strip-topmost", "topmost", "Always on top")}
        <Monitor value={p.monitor} />
        <SettingRow id="set-strip-position" label="Screen position">
          <Select
            aria-labelledby="set-strip-position"
            value={p.position}
            onChange={(e) => setStripPrefs({ position: e.target.value as StripPrefs["position"] })}
          >
            <option value="top-left">Top left</option>
            <option value="top-right">Top right</option>
            <option value="bottom-left">Bottom left</option>
            <option value="bottom-right">Bottom right</option>
          </Select>
        </SettingRow>
        {toggle("set-strip-snap", "snap", "Snap to screen edges")}
      </Disclosure>
      <Disclosure section chevron="end" summary="Sound and motion">
        {toggle("set-strip-sounds", "sounds", "Notification sounds")}
        <SettingRow id="set-strip-quiet" label="Quiet hours" help="Silence sounds and message activity. Waiting requests stay visible.">
          <Switch state labelledBy="set-strip-quiet" describedBy="set-strip-quiet-help" checked={p.quiet} onChange={(quiet) => setStripPrefs({ quiet })} />
        </SettingRow>
        {p.quiet && (
          <div className="ui-subsection" key={p.reset}>
            <div className="ui-peers notification-times">
              <QuietTime value={p.quietStart} label="Start" onChange={(quietStart) => setStripPrefs({ quietStart })} />
              <QuietTime value={p.quietEnd} label="End" onChange={(quietEnd) => setStripPrefs({ quietEnd })} />
            </div>
            {p.quietStart === p.quietEnd && <FieldMessage tone="warning">Quiet hours apply all day.</FieldMessage>}
          </div>
        )}
        <SettingRow
          id="set-strip-motion"
          label={
            <span className="ui-topic">
              <span id="notification-motion-label">Reduce motion</span>
              <InfoHelp label="About reduced motion">Your system’s reduced motion setting also turns off animation.</InfoHelp>
            </span>
          }
        >
          <Switch state labelledBy="notification-motion-label" checked={p.reducedMotion} onChange={(reducedMotion) => setStripPrefs({ reducedMotion })} />
        </SettingRow>
      </Disclosure>
      <div id="set-strip-reset" className="notification-reset">
        <Confirm
          label="Reset to defaults"
          question="Turn on the Traditional strip, show session names and reset both styles and positions? Your keyboard shortcut stays unchanged."
          confirmLabel="Reset"
          onConfirm={() => setStripPrefs({ ...STRIP_DEFAULTS, reset: Date.now() })}
        />
      </div>
    </div>
  );
}
