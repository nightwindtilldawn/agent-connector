# The workbench page for designations, guidelines and structured reports

Shared Working State increment 3, milestones 1 to 3, seen in a browser against a running engine, in both themes. This is the part the [runtime acceptance](../README.md) left out: that run drove the owner's routes and never opened the page.

**Checked on 12 December 2026**, at `659b0e4` (the whole stack: M1 `506f07c`, M2 `daf373b`, M3 `659b0e4`). Nothing checked failed. Not every check was made in both themes: the table says, row by row, what was done in each, and the console was read only from part-way through the light pass. Eight things worth knowing were found; none is a fault in what the three milestones were asked to do, and none was fixed here.

## What ran

- A private engine from the clean checkout, on ports 4391 and 4392, with its own data folder and ledger, and the page built from the same checkout. The installed app and its data were not used.
- Three generated repositories as projects: `storefront` (Allow), `docs-site` (Ask) and `legacy-importer` (Off).
- Three real Claude Code processes on the dedicated subscription profile. Each was sent one prompt asking for a one-word reply, so that the workbench lists it by name, and then sat idle. They were started with the built-in tools turned off, no tool on the allow list and the permission mode that refuses instead of asking; the Agent Connector relay was configured for them, so its tools were advertised but not allowed. The script waits for each reply and checks nothing else: it does not count model requests or look for an attempted tool call. Three such prompts were sent in the run that was checked, and three more in a first attempt that stopped on a mistake in the seeding data. Nothing else in the preview prompts a model.
- Through the owner's routes: the task import, the three project settings, every guidelines save, and the roles given to and removed from the three Claude Code sessions.
- **Some owner decisions were also seeded, not sent through the routes.** `seed.mjs` calls the engine's modules directly for the owner's edit of the shipping task, the confirmation of the email proposal, the approval of the troubleshooting claim, and the leader role of the made-up Codex key.
- **What an agent would have written was not written by an agent.** Claims, notes, reports and proposals were written by `seed.mjs` and `seed2.mjs` through the engine's own modules, the same functions the agent tools call, with a caller the script names. One Codex session key is made up: no such thread exists. The agent path itself is what the runtime acceptance covers.
- The page was opened in Chrome through a one-time sign-in link and driven there. Buttons and the typed text below were real clicks and key presses. Choices in the two pickers and the long and empty texts were set by script in the page.

## What was checked

| Area | Check | Dark | Light |
|---|---|---|---|
| Roles | Each project has a roles panel with its count. Live roles show the role, the session's name, agent and short id, when it was designated and when it was last seen. | pass | pass |
| Roles | A leader at routing-level identity is marked "Can't act as leader yet", with the action and the level it needs. A role whose session hasn't called in is marked "Not seen since it was designated": seen on the Reviewer given through the page, since the seeded roles had all been seen. | pass | pass |
| Roles | In the Off project the form is replaced by one line saying to set Ask or Allow first. The setting's tooltip text, read once from the page, says Off ends the project's roles. | pass | pass |
| Roles | The picker's options, read from the page, are the sessions the engine places in the project, then the other sessions. A chosen role shows its summary. Choosing Leader where one is held names the role it would end. | pass | summary and the role it would end |
| Roles | **Give role** (clicked) added a live Reviewer. **Remove role** (clicked) moved it to "Earlier roles" as removed. Replaced and removed roles from before were listed there too. | pass | seen |
| Roles | A typed key that isn't a session key disables the button and shows the expected format. A well-formed key of a session that doesn't exist was refused: "Nothing changed. That session isn't listed by its agent now, so it can't be designated." | pass | format hint seen |
| Guidelines | Each project has an editor, collapsed, with its version or "none saved" and "advice, not enforced". Opened, it shows the saved text, the count out of 4,000, when it was saved and when it was first and last served, or that it hasn't been served. "Versions kept" lists number, time and length. | pass | pass |
| Guidelines | Typing (real keys) marks the editor as having unsaved changes and offers Save and Discard. **Save** (clicked) made version 1 in a project that had none. | pass | seen |
| Guidelines | Text over the limit shows how many characters too many, in the warning colour, and Save is disabled. Clearing a saved text warns that an empty text tells agents there is no guidance. | pass | pass |
| Guidelines | A version saved elsewhere while the editor held unsaved text: the page showed the new version at once, kept the text, disabled Save, said why, and offered "Discard my text and load the latest", which (clicked) loaded it. | pass | not repeated |
| Reports | A progress report on a note: its heading with the revision, summary, each criterion named with its status, and the next step. Also on a blocked task and on a task whose claim the owner approved. | pass | pass |
| Reports | A completion report on a pending proposal: summary, each criterion with status and the evidence it points to, the agent's note, a not-applicable reason, what the agent says it ran with "Agent Connector ran none of it", and limitations. Confirm and Decline follow it. | pass | pass |
| Reports | A progress report against an earlier revision says so and names criteria by position in that revision. Two causes were seen: the owner's edit of the shipping task (dark), and the completion of the troubleshooting task, which also raises the revision (light, and then dark). | pass, both causes | pass, completion only |
| Reports | **Confirm done** (clicked) on a proposal that carried a report completed the task and moved it to Done. | seen | pass |
| Page | No error in the browser console, from when it was first read (during the light pass) to the end. | pass | pass |

"Seen" means the result of an action taken in the other theme was looked at in this one.

## Found, and left as it is

None of these stops the three features from working as designed. They are listed for the owner and for the planned redesign of the page.

1. **A Done card doesn't show the completion report the owner confirmed.** It shows the proposal's evidence and who reported it. The report stays in the ledger.
2. **On a Done card every earlier progress report reads as written against an old revision**, with criteria named by position, because completing a task raises its revision. The criteria themselves had not changed. This comes from M3's rule for a report whose revision differs from the task's.
3. **A proposal sent without a note leaves an empty dated line** among the notes. This is how increment 2 lists notes; M1 to M3 didn't change it.
4. **A refused Give role is reported at the top of the board**, which is out of view when the roles panel is scrolled down.
5. **The picker and the roles list can name one session differently.** The picker's first group uses the name in Claude Code's own session registry; the roles list uses the workbench's title, which here was the first prompt (the workbench prefers a custom or generated title where there is one). The short id is the same in both.
6. **A Claude Code session that has not been prompted yet is offered by the picker but isn't in the workbench's session list**, so a role given to it would be listed as "A session not in the list now" for as long as that lasts. The first half was observed once, on one idle session; the code doesn't promise it, since the two lists have different sources. The label was seen only on the made-up Codex key.
7. **A completion report is long in a board column.** In the window used (about 1,700 pixels wide, five columns) a report with three criteria filled more than a screen. Other window sizes were not tried.
8. **Projects are named by their full folder path** in the panels' headings, as elsewhere on the board.

## Not checked

- The desktop app's own window. The page is the same build, served by the same engine, but it was seen in Chrome.
- The line shown when the page is newer than the running engine ("Roles aren't available yet…"). The unit tests cover it.
- A real Codex or Grok session in the picker, and the "System" theme setting.
- The two pickers' drop-down lists as they look when open. Their options were read from the page.
- Narrow windows, keyboard-only use and a screen reader.
- No screenshot is kept: each shows this machine's folder names.

## Running it again

Copy this folder somewhere outside the repository and run it there; it writes `state.json` and nothing else beside itself.

    node preview.mjs <clean checkout with the page built> . > preview.log 2>&1     # stays running; prints READY
    node link.mjs                                                                   # a one-time sign-in link
    node preview.mjs <checkout> . --dry                                             # tries the seeding with no Claude Code session

Two steps of the check are separate commands, run while the preview is up, with the checkout as the working directory for the first:

    node <this folder>/seed2.mjs <generated folder>/seed.json     # a second proposal with a report, for trying Confirm done
    node owner.mjs stale-save                                      # saves a newer storefront version, for the stale-text check

`--dry` starts no Claude Code session and gives none a role. It still starts the engine, imports the tasks and runs `seed.mjs` on a generated ledger, then stops before the engine is started again.

Creating a file named `stop` beside the scripts ends the preview and stops the engine and the Claude Code processes it started, nothing else. The generated folder under the temporary directory and the `stop` file are left behind. The Claude Code sessions' transcripts stay in the qualification profile.

Since the check, only comments in `preview.mjs` and `owner.mjs` were corrected (the second review of this record).
