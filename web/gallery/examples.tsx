import { useRef, useState } from "react";
import * as UI from "../src/ui/index.ts";

const path = "C:\\Example\\platform\\development\\review\\checkout-with-an-unusually-long-name\\client";
const candidates = Array.from({ length: 32 }, (_, i) => ({
  id: "folder-" + i,
  label: i < 2 ? "client · " + (i ? "mobile" : "platform") : "Sample " + i,
  detail: i < 2 ? "checkout / " + (i ? "mobile" : "platform") : "Synthetic folder",
}));

function Inspector() {
  const [active, select] = useState("open");
  const [index, setIndex] = useState(0);
  const [name, rename] = useState("Review");
  const [draft, edit] = useState(name);
  const [action, setAction] = useState("");
  const [archived, archive] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const close = () => setAction("");
  return (
    <>
      <div className="example-line">
        <h2>Workspace</h2>
        <UI.Menu
          label="Manage sample workspace"
          contextual
          align="end"
          className="ui-context-trigger"
          variant="quiet"
          items={[
            { id: "rename", label: "Rename" },
            { id: "archive", label: "Archive", destructive: true, disabled: archived },
          ]}
          onChoose={(id) => {
            edit(name);
            setAction(id);
          }}
        >
          ···
        </UI.Menu>
      </div>
      <UI.Segmented
        peers
        label="Workspace filter"
        value={active}
        onChange={select}
        options={[
          ["open", "Open"],
          ["review", "Waiting for review"],
        ]}
      />
      <div className="ui-topic">
        <h3>Review permissions for this working directory</h3>
        <UI.InfoHelp label="About review permissions">A reviewer can read the changes in this example. Only the owner can archive it.</UI.InfoHelp>
      </div>
      <div className="ui-subsection">
        <UI.NavRow label={name} summary={active === "open" ? "2 sessions" : "1 waiting"} onOpen={() => setAction("details")} />
        <UI.NavRow label="Working directory" summary={index ? "mobile / client" : "platform / client"} onOpen={() => setAction("directory")} />
      </div>
      <div className="example-group">
        <UI.ListRow level="section" label={<span>Session review</span>} mark="#" onSelect={() => setIndex(0)} />
        <UI.ListRow level="group" label={<span>Codex</span>} mark={<UI.Avatar agent="codex" size="sm" />} end="2" onSelect={() => setIndex(0)} />
        {["platform", "mobile"].map((parent, i) => (
          <UI.ListRow
            key={parent}
            level="item"
            label={<span>client</span>}
            help={parent + " · " + (i ? "Reviewer · Waiting" : "Lead · Ready")}
            selected={i === index}
            onSelect={() => setIndex(i)}
            mark={<UI.StatusDot tone={i ? "warning" : "success"} />}
          />
        ))}
      </div>
      <UI.Disclosure summary="Technical details" chevron="end">
        <UI.CopyField label="Folder" value={path.replace("platform", index ? "mobile" : "platform")} />
      </UI.Disclosure>
      {archived ? (
        <UI.Notice tone="success" live>
          Sample archived.
        </UI.Notice>
      ) : (
        <UI.Actions peers>
          <UI.Button onClick={() => setIndex(0)}>Reset</UI.Button>
          <UI.Button variant="primary" onClick={() => setAction("details")}>
            Review changes
          </UI.Button>
        </UI.Actions>
      )}
      <UI.Dialog
        open={!!action}
        title={
          action === "archive"
            ? "Archive workspace?"
            : action === "rename"
              ? "Rename workspace"
              : action === "directory"
                ? "Working directory"
                : "Review changes"
        }
        initialFocus={cancel}
        onClose={close}
        footer={
          <UI.Actions peers>
            <UI.Button ref={cancel} onClick={close}>
              Cancel
            </UI.Button>
            <UI.Button
              disabled={action === "rename" && !draft.trim()}
              variant={action === "archive" ? "danger" : "primary"}
              onClick={() => {
                if (action === "archive") archive(true);
                if (action === "rename") rename(draft.trim());
                close();
              }}
            >
              {action === "archive" ? "Archive" : "Done"}
            </UI.Button>
          </UI.Actions>
        }
      >
        {action === "archive" ? (
          <UI.Notice tone="warning">Archive the sample workspace “{name}”? The review actions will disappear. Files stay in place.</UI.Notice>
        ) : action === "directory" ? (
          <UI.CopyField label="Working folder" value={path.replace("platform", index ? "mobile" : "platform")} />
        ) : action === "rename" ? (
          <UI.TextField label="Workspace name" value={draft} onChange={(e) => edit(e.target.value)} />
        ) : (
          <>
            <UI.Identity agent="codex" title="Review" meta="Synthetic session" />
            <UI.Disclosure summary="Evidence">Two local checks passed.</UI.Disclosure>
          </>
        )}
      </UI.Dialog>
    </>
  );
}

function Controls() {
  const [filter, choose] = useState("all");
  const [picked, pick] = useState("read");
  const [scope, setScope] = useState("read");
  const [detail, setDetail] = useState("read");
  const [enabled, toggle] = useState(true);
  const [status, setStatus] = useState("Ready");
  return (
    <>
      <h2>Actions & choices</h2>
      <UI.Actions peers>
        <UI.Button onClick={() => setStatus("Cancelled")}>Cancel</UI.Button>
        <UI.Button variant="primary" icon={<UI.CheckIcon />} onClick={() => setStatus("Saved")}>
          Save assignment
        </UI.Button>
      </UI.Actions>
      <UI.Actions peers>
        <UI.Button disabled>Discard</UI.Button>
        <UI.Button variant="primary" busy>
          Save assignment
        </UI.Button>
      </UI.Actions>
      <UI.Actions>
        <UI.Button variant="quiet" size="sm" icon={<UI.PlusIcon />} onClick={() => setStatus("Added")}>
          Add
        </UI.Button>
        <UI.RefreshButton label="Refresh" onClick={() => setStatus("Refreshed")} />
        <UI.RefreshButton label="Updating" busy />
        <UI.RefreshButton label="Refresh unavailable" disabled />
        <UI.Button size="sm" variant="danger-quiet" onClick={() => setStatus("Cleared")}>
          Clear
        </UI.Button>
      </UI.Actions>
      <UI.FieldMessage tone="info">{status}</UI.FieldMessage>
      <UI.Segmented
        peers
        label="Show sessions"
        value={filter}
        onChange={choose}
        options={[
          ["all", "All"],
          ["new", "New"],
          ["seen", "Reviewed"],
        ]}
      />
      <UI.Segmented
        peers
        size="sm"
        disabled
        label="Disabled filter"
        value={filter}
        onChange={choose}
        options={[
          ["all", "All"],
          ["new", "New"],
          ["seen", "Reviewed"],
        ]}
      />
      <UI.RadioChoices
        peers
        label="Example access"
        value={picked}
        onChoose={pick}
        options={[
          { value: "read", label: "Read" },
          { value: "ask", label: "Ask first" },
          { value: "edit", label: "Edit", disabled: true },
        ]}
      />
      <UI.SettingRow label="Notifications" id="alerts">
        <UI.Switch labelledBy="alerts" checked={enabled} state onChange={toggle} />
      </UI.SettingRow>
      <h3 id="scope">Review scope</h3>
      <UI.ChoiceList
        labelledBy="scope"
        value={scope}
        onChange={setScope}
        options={[
          ["read", "Summary", "Read the result."],
          ["ask", "Detailed", "Include evidence."],
        ]}
      />
      <UI.RadioChoices
        stacked
        label="Review detail"
        value={detail}
        onChoose={setDetail}
        options={[
          { value: "read", label: "Summary", description: "One line per item." },
          { value: "ask", label: "Detailed", description: "Include the reviewed revision." },
        ]}
      />
    </>
  );
}

function Fields() {
  const [dir, pick] = useState("folder-0");
  const [count, setCount] = useState(3);
  const [turns, setTurns] = useState("12");
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  const [toNote, setToNote] = useState("");
  const [reviewer, setReviewer] = useState("Example reviewer");
  const [denseNote, setDenseNote] = useState("");
  // Who a message goes to: over the field, or in the foot where the window is short (`dense`).
  const to = (
    <>
      <span>To</span>
      <b>{reviewer}</b>
      <UI.Button size="sm" variant="quiet" onClick={() => setReviewer(reviewer === "Example reviewer" ? "Second reviewer" : "Example reviewer")}>
        Change
      </UI.Button>
    </>
  );
  return (
    <>
      <h2>Fields & selection</h2>
      <h3>Directory</h3>
      <UI.Picker label="Directory" name="directory" value={dir} options={candidates} onChange={pick} />
      <UI.TextField label="Title" defaultValue="Review package" help="Visible in this example." />
      <UI.TextField label="Branch" error="Enter a branch name." />
      <UI.FolderField label="Checkout" defaultValue={path} />
      <UI.NumberField
        label="Attempts"
        min={1}
        max={5}
        value={count}
        onChange={(e) => setCount(Math.min(5, Math.max(1, Number(e.target.value))))}
        onStep={(by) => setCount(count + by)}
      />
      <UI.Select label="Role">
        <option>Reviewer</option>
        <option>Lead</option>
      </UI.Select>
      <UI.TextArea label="Note" rows={2} placeholder="Optional feedback" />
      <UI.Checkbox label="Include evidence" help="Attach the local report." />
      <UI.Checkbox multiline consent label="I understand that this is a local example." />
      <UI.Field label="Reference">{({ id }) => <output id={id}>DEMO-042</output>}</UI.Field>
      <div className="ui-soft-fields ui-soft-actions ui-stack">
        <h3>Soft fields, as Settings uses them</h3>
        <UI.SearchField aria-label="Search example records" placeholder="Search records" />
        <UI.Select label="Match">
          <option>Exact phrase</option>
          <option>All words</option>
        </UI.Select>
        <UI.NumberField label="Turn limit" unit="turns" min={1} max={30} value={turns} onChange={(e) => setTurns(e.target.value)} />
        <UI.NumberField label="Turn limit, locked" unit="turns" min={1} max={30} value="12" readOnly disabled />
        <UI.TextField label="Session code" className="ui-field--code" placeholder="xxxx-xxxx-xxxx" />
        <UI.TextField label="Session code, refused" className="ui-field--code" defaultValue="0000-0000-0000" error="Enter a current code." />
        <UI.Actions>
          <UI.Button>Share</UI.Button>
          <UI.Button disabled>Share selected</UI.Button>
          <UI.Button variant="danger-quiet">Delete</UI.Button>
        </UI.Actions>
      </div>
      <UI.Composer
        subject="example"
        value={note}
        onChange={setNote}
        label="Example comment"
        placeholder="Try a local comment"
        onSend={() => {
          setSent(true);
          setNote("");
        }}
        status={sent ? "Added locally" : undefined}
      />
      <h3>Composer with a recipient</h3>
      <UI.Composer
        subject={`example-to:${reviewer}`}
        value={toNote}
        onChange={setToNote}
        label={`Example message to ${reviewer}`}
        placeholder={`Message ${reviewer}…`}
        to={to}
        onSend={() => setToNote("")}
      />
      <h3>Composer in a short window</h3>
      <UI.Composer
        dense
        subject={`example-dense:${reviewer}`}
        value={denseNote}
        onChange={setDenseNote}
        label={`Example short message to ${reviewer}`}
        placeholder={`Message ${reviewer}…`}
        to={to}
        tools={
          <UI.Button size="sm" variant="quiet" onClick={() => setDenseNote(denseNote || "Please check the local example.")}>
            Use a prompt
          </UI.Button>
        }
        onSend={() => setDenseNote("")}
      />
    </>
  );
}

function Feedback() {
  const [added, add] = useState(false);
  return (
    <>
      <h2>Feedback</h2>
      <UI.Spinner label="Loading checkouts" />
      {added ? (
        <UI.Button onClick={() => add(false)}>Clear selection</UI.Button>
      ) : (
        <UI.EmptyState
          action={
            <UI.Button size="sm" onClick={() => add(true)}>
              Add example
            </UI.Button>
          }
        >
          No checkout selected.
        </UI.EmptyState>
      )}
      {(["info", "success", "warning", "danger"] as const).map((tone, i) => (
        <UI.Notice key={tone} tone={tone} title={["Ready to review", "Changes saved", "Access expires soon", "Save failed"][i]}>
          {["Two files changed.", "Your draft is up to date.", "Finish this review before closing.", "The folder moved. Choose it again."][i]}
        </UI.Notice>
      ))}
      <UI.Actions>
        {(["neutral", "info", "success", "warning", "danger"] as const).map((tone, i) => (
          <UI.Badge key={tone} tone={tone} icon>
            {["Idle", "Running", "Saved", "Paused", "Failed"][i]}
          </UI.Badge>
        ))}
      </UI.Actions>
      <UI.StatusList wrap>
        <UI.StatusItem label="Files" tone="neutral" value="125,892" />
        <UI.StatusItem label="Checks" tone="success" value="12 passed" />
      </UI.StatusList>
      <div className="example-line">
        <span>Review · 70%</span>
        <UI.ProgressRing value={7} max={10} />
      </div>
      <UI.ProgressBar label="Review" value={7} max={10} />
      <UI.ProgressBar label="Checks" segments={10} tone="warning" value={8} max={10} />
    </>
  );
}

function Overlays() {
  const [panel, setPanel] = useState("");
  const [result, setResult] = useState("Review");
  const close = () => setPanel("");
  const focus = useRef<HTMLButtonElement>(null);
  return (
    <>
      <h2>Layers & keyboard</h2>
      <UI.Menu
        label="Sort"
        items={[
          { id: "Recent", label: "Recent", checked: result === "Recent" },
          { id: "Review", label: "Review", checked: result === "Review" },
          { id: "Locked", label: "Locked", disabled: true },
        ]}
        onChoose={setResult}
      >
        {result}
      </UI.Menu>
      <UI.Actions peers>
        {["Dialog", "Side panel", "Wide"].map((label) => (
          <UI.Button key={label} onClick={() => setPanel(label)}>
            {label}
          </UI.Button>
        ))}
      </UI.Actions>
      <UI.Confirm
        danger
        subject="synthetic"
        label="Remove example"
        question="Remove the sample from this view?"
        confirmLabel="Remove"
        onConfirm={() => setResult("Removed")}
      />
      <UI.Footnote>Use Tab to reach a trigger, arrows to move and Escape to return.</UI.Footnote>
      <UI.Dialog
        open={!!panel}
        side={panel === "Side panel" ? "details" : false}
        wide={panel === "Wide"}
        title="Review folder"
        onClose={close}
        initialFocus={focus}
        footer={
          <UI.Actions peers>
            <UI.Button ref={focus} onClick={close}>
              Cancel
            </UI.Button>
            <UI.Button variant="primary" onClick={close}>
              Done
            </UI.Button>
          </UI.Actions>
        }
      >
        <div className="ui-topic">
          <span>Access</span>
          <UI.InfoHelp label="About access">Only the example changes.</UI.InfoHelp>
        </div>
        <UI.TextField label="Name" defaultValue="client" />
        <UI.Disclosure summary="Evidence" meta="2 files">
          Read-only fixtures
        </UI.Disclosure>
      </UI.Dialog>
    </>
  );
}

function Anatomy() {
  const [requirements, showRequirements] = useState(false);
  const [visible, toggle] = useState(true);
  return (
    <>
      <h2>Structure</h2>
      <UI.Footnote intro>One subject and one decision per section.</UI.Footnote>
      <UI.Card title="Review" mark={<UI.Avatar agent="codex" tone="success" presence="Ready" />} status={<UI.Badge tone="success">Ready</UI.Badge>}>
        <UI.CardHelp>Local example</UI.CardHelp>
        <UI.CardSection>
          <UI.Identity agent="claude" title="Reviewer" meta="Assigned" />
        </UI.CardSection>
        <UI.CardSection>
          <UI.Identity agent="codex" title="Former lead" missing />
        </UI.CardSection>
      </UI.Card>
      <UI.SettingsGroup id="options" title="Options">
        <UI.SettingRow id="results" label="Show results" stack>
          <UI.Switch labelledBy="results" checked={visible} onChange={toggle} state />
        </UI.SettingRow>
      </UI.SettingsGroup>
      <UI.SettingsGroup id="destinations" title="Related" framed>
        <UI.NavRow label="Access rules" onOpen={() => toggle((v) => !v)} />
        <UI.NavRow label="Diagnostics" onOpen={() => toggle((v) => !v)} />
        <UI.NavRow opensDialog label="API requirements" summary="Preview" onOpen={() => showRequirements(true)} />
      </UI.SettingsGroup>
      <UI.Dialog open={requirements} title="API requirements" onClose={() => showRequirements(false)}>
        Live requests are off.
      </UI.Dialog>
      <UI.SettingsGroup id="opens" title="Rows that open" about="A longer explanation, for someone who asks." framed>
        <UI.DisclosureRow label="History" meta="2">
          <UI.Footnote>Two local entries.</UI.Footnote>
        </UI.DisclosureRow>
        <UI.DisclosureRow label="Checks" help="Local example" meta="Needs a new read" tone="warning" open>
          <p>One check is older than seven days.</p>
        </UI.DisclosureRow>
      </UI.SettingsGroup>
      <UI.SettingsGroup id="alert" title="Attention" tone="warning">
        <UI.FieldMessage tone="warning">Verify the target before removing it.</UI.FieldMessage>
      </UI.SettingsGroup>
      <UI.Disclosure summary="Activity" section open>
        {visible ? "12 local checks passed" : "Hidden"}
      </UI.Disclosure>
    </>
  );
}

function Compare() {
  const [v, set] = useState("1");
  return (
    <>
      <h2>Peer sizing</h2>
      {[false, true].map((peers) => (
        <div key={String(peers)} className="example-group">
          <UI.Badge tone={peers ? "success" : "warning"}>{peers ? "Use · equal tracks" : "Avoid · uneven peers"}</UI.Badge>
          <UI.Segmented
            peers={peers}
            label={peers ? "Equal widths" : "Unequal widths"}
            value={v}
            onChange={set}
            options={[
              ["1", "Open"],
              ["2", "In review"],
            ]}
          />
          <UI.Actions peers={peers}>
            <UI.Button onClick={() => set("1")}>Cancel</UI.Button>
            <UI.Button variant="primary" busy>
              Save assignment
            </UI.Button>
          </UI.Actions>
          <UI.Footnote>{peers ? "Both choices reflow together." : "Natural widths are for mixed tools."}</UI.Footnote>
        </div>
      ))}
      <h3>Content economy</h3>
      <UI.Footnote>Avoid repeating a path in every row. Show the distinct folder first.</UI.Footnote>
      <UI.Disclosure summary="client · platform">
        <UI.CopyField label="Path" value={path} />
      </UI.Disclosure>
    </>
  );
}

function Marks() {
  return (
    <>
      <h2>Shared icons</h2>
      <div className="marks">
        {Object.entries(UI).map(([key, Component]) => {
          if (!key.endsWith("Icon")) return null;
          const Glyph = Component as typeof UI.InfoIcon;
          return (
            <span key={key}>
              <Glyph />
              {key.slice(0, -4)}
            </span>
          );
        })}
      </div>
      <h3>Providers</h3>
      <UI.Actions>
        {["claude", "codex", "grok", "antigravity", "deepseek"].map((agent) => (
          <UI.Avatar key={agent} agent={agent} />
        ))}
      </UI.Actions>
    </>
  );
}
export const samples = {
  inspector: Inspector,
  controls: Controls,
  fields: Fields,
  feedback: Feedback,
  overlays: Overlays,
  structure: Anatomy,
  compare: Compare,
  icons: Marks,
};
