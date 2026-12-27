// Made-up texts for the Team conversation: a long message as an owner would write it, and the records Claude Code writes
// when something it ran in the background ends or reports. Shared by the tests and by the pictures of
// experiments/team-page/conversation.cjs. Nothing here is taken from a real conversation.

const FENCE = "```";

export interface Notice {
  id?: string;
  status?: string;
  summary?: string;
  /** What the task itself wrote, after everything the client says of it. */
  result?: string;
}

/** The text of a background notification, in the shape and order Claude Code writes it. */
export const notification = ({ id = "b7k2m9x4q", status, summary, result }: Notice): string =>
  [
    "<task-notification>",
    `<task-id>${id}</task-id>`,
    "<tool-use-id>toolu_01Xy7PqRsTuVwXyZaBcDeF</tool-use-id>",
    `<output-file>C:\\Users\\owner\\AppData\\Local\\Temp\\claude\\tasks\\${id}.output</output-file>`,
    ...(status === undefined ? [] : [`<status>${status}</status>`]),
    ...(summary === undefined ? [] : [`<summary>${summary}</summary>`]),
    ...(result === undefined ? [] : [`<result>${result}</result>`]),
    "</task-notification>",
  ].join("\n");

export const COMPLETED = notification({ status: "completed", summary: 'Background command "Wait for main\'s tests" completed (exit code 0)' });
export const FAILED = notification({ id: "b1f8d3c6z", status: "failed", summary: 'Background command "Build the mobile app" failed with exit code 2' });
export const STOPPED = notification({
  id: "b5t0p9w2n",
  status: "killed",
  summary: 'Background command "Watch the login log" was stopped because the system is running low on memory',
});
export const WAITING = notification({ id: "a9e4r7y1u", status: "completed", summary: 'Agent "Check the help pages" is waiting on its own background work' });
export const MALFORMED = "<task-notification>\n<task-id>b3c5v7b9n</task-id>\n<status>completed";

/** Paragraphs, a list right under a line, wrapped items, bold, code, a long file name and a pasted notification. */
export const LONG_MESSAGE = `**Notes on the sign-up page, second look**

I went through the page on a phone and on the small laptop. Most of it reads well now. The list below is what I would still change, in the order I found it, and none of it is urgent.

What I saw, step by step
1. The heading and the first field are both in view on the phone. The hint under the field wraps onto a second line there, which is fine, but the space above it looks too tight.
2. The rule for the password is easier to follow with the **three short lines** you added. I would keep them, and \`docs/sign-up.md\` can say the same in the same words.
3. The button said that the form was being sent while I was still reading the note above it. I had not noticed that I had pressed it.
4. The error for an address that is already taken is long. It wraps under the first word of the sentence, as it should, and every line after the first starts at the same place.
5. One picture is still named \`pictures/sign-up/2026-12/first-visit-on-a-narrow-phone-with-the-keyboard-open-and-the-longest-error-message-shown.png\`, which nobody will find again.
6. The text I pasted at the end of this message is an example of what the build writes. It is part of my message, and nothing has to be done about it.
7. When your second answer came in I was further up the page. I found my way back without losing my place.
8. The last line of the page can be read when the window is low. I scrolled to it twice to be sure.

${FENCE}xml
<task-notification><status>completed</status><summary>An example, pasted</summary></task-notification>
${FENCE}

That is all from this look.`;

/** No Markdown in it: its lines are where its writer ended them. */
export const PLAIN_LINES = "Three things for tomorrow:\nthe hint under the field\nthe picture's name\nthe error for a taken address";
