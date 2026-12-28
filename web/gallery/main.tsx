import { createRoot } from "react-dom/client";
import { useState } from "react";
import { Actions, CheckIcon, Badge, Button, NumberField, Segmented } from "../src/ui/index.ts";
import { samples } from "./examples.tsx";
import "../src/styles.css";
import "../src/ui/tokens.css";
import "../src/ui/ui.css";
import "./gallery.css";

const params = new URLSearchParams(location.search);
const names = {
  inspector: "Inspector",
  controls: "Controls",
  fields: "Fields",
  feedback: "Feedback",
  overlays: "Layers",
  structure: "Structure",
  compare: "Do & avoid",
  icons: "Icons",
};
type Sample = keyof typeof names;
const keys = Object.keys(names) as Sample[];
const sample = params.get("sample") as Sample;
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.dataset.theme = theme;

function Gallery() {
  const [example, show] = useState<Sample>("inspector");
  const [width, size] = useState(400);
  const [mode, view] = useState("both");
  const [revision, reset] = useState(0);
  const adjust = (n: number) => size(Math.min(960, Math.max(280, n)));
  const themes = mode === "both" ? ["light", "dark"] : [mode];
  return (
    <main className="catalogue">
      <header>
        <div className="example-line">
          <div>
            <div className="brand">Agent Connector</div>
            <h1>
              Design system <span>v2</span>
            </h1>
          </div>
          <Badge tone="info">Synthetic preview</Badge>
        </div>
        <nav aria-label="Examples">
          {keys.map((key) => (
            <Button key={key} variant={key === example ? "primary" : "quiet"} aria-pressed={key === example} onClick={() => show(key)}>
              {names[key]}
            </Button>
          ))}
        </nav>
      </header>
      <section className="toolbar" aria-label="Preview controls">
        <Segmented
          peers
          label="Theme"
          value={mode}
          onChange={view}
          options={[
            ["light", "Light"],
            ["dark", "Dark"],
            ["both", "Compare"],
          ]}
        />
        <div className="sizes">
          {[280, 320, 400, 480].map((n) => (
            <Button key={n} size="sm" variant={width === n ? "primary" : "quiet"} aria-pressed={width === n} onClick={() => size(n)}>
              {n}
            </Button>
          ))}
        </div>
        <NumberField
          aria-label="Preview width in pixels"
          key={String(width)}
          defaultValue={width}
          min={280}
          max={960}
          unit="px"
          onBlur={(e) => {
            adjust(+e.target.value);
            e.target.value = String(Math.min(960, Math.max(280, +e.target.value)));
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
        <Button onClick={() => reset((n) => n + 1)}>Reset</Button>
      </section>
      <div className="frames">
        {themes.map((value) => (
          <section key={value} style={{ width }}>
            <h2>
              {names[example]} <span>{value}</span>
            </h2>
            <iframe key={revision} title={names[example] + " in " + value} src={"./index.html?sample=" + example + "&theme=" + value} />
          </section>
        ))}
      </div>
      <footer>Previews fit the available space. Hover for tooltips or use Tab, arrows and Escape. Each preview has its own local state.</footer>
    </main>
  );
}
const Example = Object.hasOwn(samples, sample) ? samples[sample] : null;
createRoot(document.querySelector("#gallery")!).render(
  params.has("matrix") ? (
    <main id="matrix">
      {keys.map((key) => {
        const Demo = samples[key];
        return (
          <section key={key} data-example={key} className="ui-inspector">
            <Demo />
          </section>
        );
      })}
      <Boundary />
    </main>
  ) : Example ? (
    <main className="ui-inspector sample">
      <Example />
    </main>
  ) : (
    <Gallery />
  ),
);

function Boundary() {
  const [busy, setBusy] = useState(false);
  return (
    <section data-example="boundary">
      <Button onClick={() => setBusy(!busy)}>Toggle busy</Button>
      <Actions peers>
        <Button disabled>Unavailable</Button>
        <Button busy={busy} icon={<CheckIcon />}>
          Save assignment
        </Button>
      </Actions>
      <Actions peers>
        {[1, 2, 3, 4].map((n) => (
          <Button key={n}>Choice {n}</Button>
        ))}
      </Actions>
    </section>
  );
}
