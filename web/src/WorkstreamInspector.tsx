import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { sessionTails } from "./session-labels.ts";
import { directoryGroups, folderLabels } from "./folder-labels.ts";
import { Responsibilities, responsibilities } from "./Responsibilities.tsx";
import type { Review, Task } from "./workspace.ts";
import {
  BranchIcon,
  Button,
  CheckIcon,
  ChevronLeftIcon,
  CopyField,
  Disclosure,
  FolderIcon,
  GearIcon,
  ListIcon,
  NavRow,
  OpenIcon,
  TeamIcon,
  WarningIcon,
} from "./ui/index.ts";

const pages = {
  decisions: "Pending decisions",
  blockers: "Blockers",
  responsibilities: "Responsibilities",
  checkouts: "Checkouts",
  directories: "Working directories",
  manage: "Manage workstream",
};
type Page = keyof typeof pages;
type Member = { key: string; cwd?: string | null };
type Props = {
  name: string;
  project: string;
  openProject: () => void;
  tasks: Task[];
  decisions: Task[];
  blockers: Task[];
  reviews: Review[];
  status?: string;
  team: ReactNode;
  taskLink: (q: Task) => ReactNode;
  inspect: (q: Task, r?: Review) => void;
  identity: (key: string) => string;
  face: (key: string) => ReactNode;
  titleOf: (key: string) => string;
  chat: (key: string) => void;
  members: Member[];
  roles: ReactNode;
  projectRoles: ReactNode;
  management?: ReactNode;
  checkouts?: ReactNode;
  checkoutSummary?: string;
};

function Directories({ members, titleOf, face, chat }: Pick<Props, "members" | "titleOf" | "face" | "chat">) {
  const groups = directoryGroups(members);
  const tails = sessionTails(
    members.map((x) => x.key),
    titleOf,
  );
  const labels = folderLabels(groups.keys());
  return (
    <>
      {!groups.size && <small>No sessions in this workstream</small>}
      {[...groups].map(([path, rows]) => {
        const { name, parent } = labels.get(path)!;
        return (
          <Disclosure
            className="stream-directory"
            key={path}
            chevron="end"
            summary={
              <>
                <strong>{name}</strong>
                {parent && <small>{parent}</small>}
              </>
            }
            meta={rows.length === 1 ? "1 session" : rows.length + " sessions"}
          >
            <div className="ui-subsection">
              {path && <CopyField label="Full path" value={path} />}
              {rows.map(({ key }) => (
                <Button key={key} variant="quiet" wrap icon={face(key)} onClick={() => chat(key)}>
                  {titleOf(key)}
                  {tails.has(key) && " · " + tails.get(key)}
                </Button>
              ))}
            </div>
          </Disclosure>
        );
      })}
    </>
  );
}

export function WorkstreamInspector(props: Props) {
  const { team, tasks, reviews, decisions, blockers, roles, projectRoles, management, checkouts, status, identity, inspect } = props;
  const [page, setPage] = useState<Page | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // On short windows or with a very long name, let the heading scroll away
  // before it can obscure the controls. There is only one scrolling ancestor.
  useLayoutEffect(() => {
    const el = root.current!;
    const header = el.querySelector("header")!;
    const measure = () => {
      const scroll = header.offsetHeight > el.clientHeight * 0.4;
      el.toggleAttribute("data-tall", scroll);
      el.style.scrollPaddingTop = (scroll ? 0 : header.offsetHeight) + "px";
    };
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, []);
  const previous = useRef<{ id: string; scroll: number } | null>(null);
  const prefix = useId();
  const work = responsibilities(tasks, reviews);
  const assigned = work.open.length + work.held.length;
  const row = (key: Page, icon: ReactNode, summary?: string, label = String(pages[key])) => (
    <NavRow
      id={prefix + key}
      label={label}
      icon={icon}
      summary={summary}
      onOpen={() => {
        previous.current = { id: prefix + key, scroll: root.current!.scrollTop };
        setPage(key);
      }}
    />
  );
  useLayoutEffect(() => {
    const el = root.current!;
    if (page) {
      el.scrollTop = 0;
      el.querySelector<HTMLButtonElement>(".stream-back")?.focus({ preventScroll: true });
    } else if (previous.current) {
      el.scrollTop = previous.current.scroll;
      (document.getElementById(previous.current.id) ?? el).focus({ preventScroll: true });
      previous.current = null;
    }
  }, [page]);
  return (
    <div
      className="stream-inspector"
      ref={root}
      tabIndex={-1}
      role="group"
      aria-label="Workstream navigation"
      onKeyDown={(e) => {
        if (page && e.key === "Escape" && !e.defaultPrevented && e.currentTarget.contains(e.target as Node)) {
          e.stopPropagation();
          e.preventDefault();
          setPage(null);
        }
      }}
    >
      <header>
        <Button wrap variant="quiet" icon={<FolderIcon />} onClick={props.openProject} title="Project details">
          {props.project}
          <OpenIcon />
        </Button>
        <h2>{props.name}</h2>
      </header>
      <div className="stream-scroll ui-inspector">
        {page ? (
          <>
            <div className="stream-location">
              <Button variant="quiet" className="stream-back" icon={<ChevronLeftIcon />} onClick={() => setPage(null)}>
                Overview
              </Button>
              <h2>{pages[page]}</h2>
            </div>
            {status && <p role="status">{status}</p>}
            {page === "decisions" && (decisions.length ? decisions.map(props.taskLink) : <small>No pending decisions</small>)}
            {page === "blockers" && (blockers.length ? blockers.map(props.taskLink) : <small>No blockers reported</small>)}
            {page === "responsibilities" && <Responsibilities work={work} inspect={inspect} identity={identity} />}
            {page === "directories" && <Directories {...props} />}
            {page === "checkouts" && (checkouts ?? <small>Checkout information unavailable</small>)}
            {page === "manage" && (management ?? <small>Management unavailable</small>)}
          </>
        ) : (
          <>
            {status && <p role="status">{status}</p>}
            <div className="stream-links stream-overview">
              {decisions.length || blockers.length ? (
                <>
                  {!!decisions.length &&
                    row(
                      "decisions",
                      <ListIcon className="stream-decision" />,
                      "View",
                      decisions.length + " pending decision" + (decisions.length === 1 ? "" : "s"),
                    )}
                  {!!blockers.length &&
                    row("blockers", <WarningIcon className="stream-warning" />, "View", blockers.length + " blocker" + (blockers.length === 1 ? "" : "s"))}
                </>
              ) : (
                !status && (
                  <div className="stream-clear">
                    <CheckIcon />
                    No pending decisions or blockers
                  </div>
                )
              )}
              {row("responsibilities", <TeamIcon />, assigned ? assigned + " active" : "None active")}
            </div>
            {team}
            {roles}
            {projectRoles}
            <section className="stream-folders">
              <h3>Folders</h3>
              <div className="stream-links">
                {checkouts && row("checkouts", <BranchIcon />, props.checkoutSummary)}
                {row("directories", <FolderIcon />, String(directoryGroups(props.members).size))}
              </div>
            </section>
            {tasks.length === 1 && tasks[0].objective && <Disclosure summary="Task objective">{tasks[0].objective}</Disclosure>}
            {management && <div className="stream-manage-link">{row("manage", <GearIcon />)}</div>}
          </>
        )}
      </div>
    </div>
  );
}
