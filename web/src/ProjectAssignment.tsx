import { useState } from "react";
import type { DesignationView } from "../../src/api-types.ts";
import { type Session, timeAgo } from "./api.ts";
import { providerName } from "./settingsParts.tsx";
import { Badge, Disclosure, Menu, Notice, OpenIcon } from "./ui/index.ts";

export function ProjectAssignment({
  role,
  session,
  description,
  disabled,
  open,
  remove,
  warning,
}: {
  role: DesignationView;
  session?: Session;
  description: string;
  disabled: boolean;
  open?: () => void;
  remove: () => void;
  warning: string | null;
}) {
  const [copied, report] = useState<boolean>();
  const sessionId = session?.sessionId ?? role.session.slice(role.session.indexOf(":") + 1);
  const canOpen = !!session && !!open;
  return (
    <article className="project-assignment" data-assignment={role.id}>
      <div className="assignment-head">
        <Badge>{role.label}</Badge>
        <Menu
          contextual
          align="end"
          variant="quiet"
          className="assignment-more"
          label={"Actions for " + role.label + " · " + description}
          disabled={disabled}
          items={[
            {
              id: "open",
              label: "Open session",
              mark: <OpenIcon />,
              disabled: !canOpen,
              help: canOpen ? undefined : "This session is not in the Workbench list.",
            },
            { id: "copy", label: "Copy session ID", subject: sessionId },
            { id: "remove", label: "Remove role", destructive: true, subject: JSON.stringify([role.project, role.id, role.session, role.role]) },
          ]}
          onChoose={(action) => {
            if (action === "open") {
              if (canOpen) open();
              return;
            }
            if (action === "remove") {
              remove();
              return;
            }
            void (async () => {
              try {
                await navigator.clipboard.writeText(sessionId);
                report(true);
              } catch {
                report(false);
              }
            })();
          }}
        >
          <span aria-hidden="true">⋯</span>
        </Menu>
      </div>
      <div className="assignment-info">
        <strong>{session?.title || (session ? "Untitled session" : "Session not in the list")}</strong>
        <div className="decision-context">
          {providerName(session?.agent ?? role.session.split(":")[0])} · {role.lastSeenAt === null ? "Not seen yet" : "Last seen " + timeAgo(role.lastSeenAt)}
        </div>
        {warning && <small>{warning}</small>}
        {copied === true && <span role="status">Session ID copied.</span>}
        {copied === false && (
          <Notice tone="warning">
            Copy this session ID manually <code>{sessionId}</code>
          </Notice>
        )}
        <Disclosure className="assignment-meta" summary="Session details" chevron="end">
          <dl>
            <dt>Session ID</dt>
            <dd>
              <code>{sessionId}</code>
            </dd>
            <dt>Session key</dt>
            <dd>
              <code>{role.session}</code>
            </dd>
            <dt>Assigned</dt>
            <dd>{timeAgo(role.createdAt)}</dd>
          </dl>
        </Disclosure>
      </div>
    </article>
  );
}
