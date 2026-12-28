import { useId, useState } from "react";
import { BranchIcon, Button, Disclosure, FolderIcon, InfoHelp, Notice } from "./ui/index.ts";
import { folderLabels } from "./folder-labels.ts";

function SuggestedFolder({ path, name, group, locked, bind }: { path: string; name: string; group: string; locked: boolean; bind: () => void }) {
  const [copied, set] = useState<boolean>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(path);
      set(true);
    } catch {
      set(false);
    }
  }
  return (
    <div data-suggestion={path}>
      <Disclosure
        name={group}
        chevron="end"
        summary={
          <>
            <BranchIcon />
            <strong>{name}</strong>
          </>
        }
      >
        <code dir="ltr">
          {path.split(/(?<=[\\/])/).map((part, i, parts) => (
            <span key={parts.slice(0, i + 1).join("")}>
              {part}
              <wbr />
            </span>
          ))}
        </code>
        <div className="decision-pair">
          <Button wrap onClick={() => void copy()}>
            Copy path
          </Button>
          <Button wrap variant="primary" disabled={locked} subject={path} aria-label={"Bind " + path} onClick={bind}>
            Bind…
          </Button>
        </div>
        {copied === true && <small role="status">Path copied.</small>}
        {copied === false && <Notice tone="warning">Select the path above to copy it manually.</Notice>}
      </Disclosure>
    </div>
  );
}

export function CheckoutFolders({ suggested, locked, bind }: { suggested: { root: string }[]; locked: boolean; bind: (path: string) => void }) {
  const group = useId();
  const parents = new Map<string, string[]>();
  for (const { root } of suggested) {
    const parent = root.replace(/[^\\/]+[\\/]*$/, "");
    const paths = parents.get(parent) ?? [];
    paths.push(root);
    parents.set(parent, paths);
  }
  const labels = folderLabels(parents.keys());
  if (!suggested.length) return null;
  return (
    <section className="checkout-folders">
      <h3 className="ui-topic">
        <span>
          Suggested <span>{suggested.length}</span>
        </span>
        <InfoHelp label="About suggested checkouts">
          A recent session works in each unbound checkout. Binding can place future verified sessions here. Review the effects before confirming.
        </InfoHelp>
      </h3>
      {[...parents].map(([parent, paths]) => {
        const label = labels.get(parent)!;
        return (
          <div key={parent} className="checkout-parent">
            <div title={parent}>
              <FolderIcon />
              {label.duplicate ? (label.parent === parent ? parent : label.parent + "\\" + label.name) : label.name}
            </div>
            {paths.map((path) => (
              <SuggestedFolder
                key={path}
                group={group}
                path={path}
                name={path.split(/[\\/]/).filter(Boolean).at(-1) ?? path}
                locked={locked}
                bind={() => bind(path)}
              />
            ))}
          </div>
        );
      })}
    </section>
  );
}
