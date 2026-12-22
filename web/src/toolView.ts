// One way to present every agent's tool calls: a category (which picks the
// icon and how a group is summed up), a readable label, and a short target
// (a file's name, a command's first line, a query). Claude Code, Codex (its
// tools, and the commands its scripts run), Grok CLI and DeepSeek Harness all
// go through here; MCP tools are named from their server and tool. When a
// tool's purpose can't be told, the label is its own name made readable,
// never a guess. The raw name and input stay on the step for the expanded view.

export type Category = "command" | "test" | "edit" | "read" | "search" | "browser" | "web" | "mcp" | "question" | "agent" | "wait" | "other";

export interface ToolView {
  category: Category;
  /** "Run command", "Edited ReplyBox.tsx", "Navigate to localhost". */
  label: string;
  /** What it acted on, shown muted after the label: a command, a query, a path. */
  target?: string;
  /** For edits and reads: the file, when known (the full path, for details). */
  path?: string;
  /** The agent's own words for the step (a command's description), for the hover text. */
  detail?: string;
}

/** The input as JSON; a clipped one (cut at 1,500 characters) still gives its leading text fields. */
const parse = (input?: string): any => {
  if (!input) return undefined;
  try {
    return JSON.parse(input);
  } catch {
    if (!input.trimStart().startsWith("{")) return undefined;
    const out: Record<string, string> = {};
    for (const m of input.matchAll(
      /"(file_path|notebook_path|path|target_file|command|cmd|description|pattern|query|url|subject|taskId)"\s*:\s*("(?:[^"\\]|\\.)*")/g,
    )) {
      try {
        out[m[1]] ??= JSON.parse(m[2]);
      } catch {} // a cut-off value: left out
    }
    return Object.keys(out).length ? out : undefined;
  }
};
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const firstLine = (s: string) => s.split("\n")[0].trim();
export const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const hostOf = (url?: string) => {
  try {
    return url ? new URL(url).host : undefined;
  } catch {
    return undefined;
  }
};
/** "web_search" / "tabsContext" → "Web search" / "Tabs context". */
const human = (name: string) => {
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : name;
};

/** Commands that run a test suite or a check (so they read as tests, not just commands). */
const TEST =
  /(^|[\s;&|])(npm|pnpm|yarn|bun)( run)? (test|typecheck|lint)\b|\b(pytest|vitest|jest|mocha|playwright test|cargo test|go test|dotnet test|node --test|tsc( |$)|tsc -p)/i;
const COMMAND = new Set([
  "bash",
  "shell",
  "local_shell",
  "exec_command",
  "powershell",
  "pwsh",
  "run_command",
  "run_shell_command",
  "execute",
  "killshell",
  "bashoutput",
]);
const EDIT = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "apply_patch",
  "str_replace",
  "write_file",
  "create",
  "replace",
  "edit_file",
  "search_replace",
]);
const READ = new Set(["read", "read_file", "view", "cat", "notebookread"]);
const SEARCH = new Set(["grep", "glob", "search", "codebase_search", "file_search", "list_dir", "ls", "find", "grep_search", "search_file_content"]);
const WEB = new Set(["webfetch", "web_fetch", "websearch", "web_search", "fetch", "fetchurl"]);
const ASK = new Set(["askuserquestion", "request_user_input", "request_user_input_async", "ask_user", "user_questions"]);
const AGENT = new Set(["agent", "task", "skill"]);
const WAIT = new Set(["wait", "sleep"]);

/** Codex runs most steps as a small script: the tool call inside it says what it does. */
function codexScript(code: string): { tool: string; input: any } | undefined {
  const cmd = /tools\.exec_command\(\s*\{[\s\S]*?\bcmd:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)/.exec(code);
  if (cmd) {
    let command = cmd[1];
    try {
      command = command.startsWith('"') ? JSON.parse(command) : command.slice(1, -1);
    } catch {
      command = command.slice(1, -1);
    }
    return { tool: "exec_command", input: { command } };
  }
  if (/tools\.apply_patch\(/.test(code)) {
    const file = /\*\*\* (?:Add|Update|Delete) File: ([^\\\n"]+)/.exec(code);
    return { tool: "apply_patch", input: { path: file?.[1].trim() } };
  }
  const call = /tools\.(\w+)\(/.exec(code);
  return call ? { tool: call[1], input: {} } : undefined;
}

/** Claude in Chrome's tools (MCP server claude-in-chrome), as plain actions. */
function browserTool(tool: string, input: any): ToolView {
  const host = hostOf(str(input?.url));
  switch (tool) {
    case "navigate":
      return str(input?.url) === "back" || str(input?.url) === "forward"
        ? { category: "browser", label: `Go ${input.url}` }
        : { category: "browser", label: "Navigate to page", target: host };
    case "tabs_context_mcp":
      return { category: "browser", label: "Get browser tabs" };
    case "tabs_create_mcp":
      return { category: "browser", label: "Open a tab" };
    case "tabs_close_mcp":
      return { category: "browser", label: "Close browser tabs" };
    case "javascript_tool":
      return { category: "browser", label: "Execute JavaScript" };
    case "computer": {
      const action = str(input?.action);
      const what: Record<string, string> = {
        screenshot: "Take a screenshot",
        zoom: "Zoom into the page",
        left_click: "Click",
        double_click: "Double-click",
        right_click: "Right-click",
        type: "Type text",
        key: "Press a key",
        scroll: "Scroll",
        hover: "Hover",
        left_click_drag: "Drag",
        wait: "Wait",
      };
      return { category: "browser", label: "Browser interaction", target: action ? (what[action] ?? human(action)) : undefined };
    }
    case "read_page":
      return { category: "browser", label: "Read the page" };
    case "get_page_text":
      return { category: "browser", label: "Read page text" };
    case "find":
      return { category: "browser", label: "Find on the page", target: str(input?.query) };
    case "form_input":
      return { category: "browser", label: "Fill a form field" };
    case "read_console_messages":
      return { category: "browser", label: "Read the console" };
    case "read_network_requests":
      return { category: "browser", label: "Read network requests" };
    case "browser_batch":
      return { category: "browser", label: `Browser actions${Array.isArray(input?.actions) ? ` · ${input.actions.length}` : ""}` };
    default:
      return { category: "browser", label: human(tool.replace(/_mcp$/, "")) };
  }
}

/** How a tool call reads. `name` is the agent's raw tool name, `input` its raw input. */
export function viewTool(name: string, input?: string): ToolView {
  let tool = name;
  let value = parse(input);
  // Codex's script tools: look inside for the call they make.
  if ((tool === "exec" || tool === "js") && input) {
    const code = str(value?.code) ?? (value === undefined ? input : undefined);
    const inner = code ? codexScript(code) : undefined;
    if (inner) {
      tool = inner.tool;
      value = inner.input;
    } else if (tool === "js") return { category: "browser", label: str(value?.title) ?? "Run a browser script" };
    else return { category: "command", label: "Run a script" };
  }
  // MCP tools: mcp__<server>__<tool>.
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) {
    const [, server, inner] = mcp;
    if (server === "claude-in-chrome" || server.includes("browser")) return browserTool(inner, value);
    return { category: "mcp", label: human(inner), target: human(server.replace(/^codex_apps_*/, "")) };
  }
  const t = tool.toLowerCase();
  const path = str(value?.file_path) ?? str(value?.notebook_path) ?? str(value?.path) ?? str(value?.target_file) ?? str(value?.file);
  const command = Array.isArray(value?.command) ? value.command.join(" ") : (str(value?.command) ?? str(value?.cmd));

  if (COMMAND.has(t)) {
    const line = command ? firstLine(command) : undefined;
    const test = !!line && TEST.test(line);
    return {
      category: test ? "test" : "command",
      label: test ? "Ran tests" : "Ran",
      target: line ?? (str(value?.description) ? undefined : "a command"),
      detail: str(value?.description),
    };
  }
  if (EDIT.has(t)) {
    // Codex's patches name their files inside.
    const patchFile = /\*\*\* (?:Add|Update|Delete) File: (.+)/.exec(typeof input === "string" ? input : "")?.[1]?.trim();
    const file = path ?? patchFile;
    const verb = t === "write" || t === "write_file" || t === "create" ? "Wrote" : "Edited";
    return { category: "edit", label: verb, target: file ? baseName(file) : "a file", path: file };
  }
  if (READ.has(t)) return { category: "read", label: "Read", target: path ? baseName(path) : "a file", path };
  if (SEARCH.has(t)) {
    if (t === "list_dir" || t === "ls") {
      const dir = str(value?.target_directory) ?? path;
      return { category: "search", label: "Listed", target: dir ? baseName(dir) : "a folder", path: dir };
    }
    const what = str(value?.pattern) ?? str(value?.query) ?? str(value?.glob);
    return { category: "search", label: what ? "Searched for" : "Searched", target: what };
  }
  if (WEB.has(t)) {
    if (t.includes("search")) return { category: "web", label: "Searched the web for", target: str(value?.query) };
    return { category: "web", label: "Fetched", target: hostOf(str(value?.url)) ?? "a page" };
  }
  if (ASK.has(t))
    return { category: "question", label: "Asked you a question", target: str(value?.questions?.[0]?.question) ?? str(value?.questions?.[0]?.title) };
  if (AGENT.has(t))
    return {
      category: "agent",
      label: t === "skill" ? `Use skill${str(value?.skill) ? ` ${value.skill}` : ""}` : "Run a subagent",
      target: str(value?.description),
    };
  if (WAIT.has(t)) return { category: "wait", label: t === "sleep" ? "Wait" : "Wait for output" };
  if (t === "toolsearch") return { category: "other", label: "Load tools" };
  // Parallel task calls would otherwise have identical names when the Plan panel moves focus here.
  if (t === "taskcreate" || t === "taskupdate") {
    const subject = str(value?.subject);
    const id = t === "taskupdate" && str(value?.taskId);
    const target = [id && "#" + id, subject && firstLine(subject)].filter(Boolean).join(" ");
    return { category: "other", label: t === "taskcreate" ? "Create task" : "Update task", target: target || undefined };
  }
  if (t === "todowrite" || t === "update_plan") return { category: "other", label: "Update the plan" };
  return { category: "other", label: human(tool) };
}

/** How a category is counted in a group's summary: "3 commands", "2 files". */
const NOUN: Record<Category, [string, string, string]> = {
  command: ["Ran", "command", "commands"],
  test: ["Ran", "test run", "test runs"],
  mcp: ["Used", "tool", "tools"],
  edit: ["Edited", "file", "files"],
  read: ["Read", "file", "files"],
  search: ["Searched", "time", "times"],
  browser: ["Browser", "action", "actions"],
  web: ["Web", "lookup", "lookups"],
  question: ["Asked", "question", "questions"],
  agent: ["Ran", "subagent", "subagents"],
  wait: ["Waited", "time", "times"],
  other: ["Used", "tool", "tools"],
};

/** A group's summary from its steps: "Ran 3 commands, edited 2 files". Files count once each. */
export function summarize(views: ToolView[]): string {
  const order: Category[] = [];
  const counts = new Map<Category, number>();
  const files = new Map<Category, Set<string>>();
  for (const v of views) {
    if (!counts.has(v.category)) order.push(v.category);
    counts.set(v.category, (counts.get(v.category) ?? 0) + 1);
    if ((v.category === "edit" || v.category === "read") && v.path) {
      const set = files.get(v.category) ?? new Set();
      set.add(v.path.toLowerCase());
      files.set(v.category, set);
    }
  }
  const parts = order.map((c, i) => {
    const n = c === "edit" || c === "read" ? files.get(c)?.size || counts.get(c)! : counts.get(c)!;
    const [verb, one, many] = NOUN[c];
    const words =
      c === "browser"
        ? `Browser verification · ${n} ${n === 1 ? one : many}`
        : c === "web"
          ? `${verb} · ${n} ${n === 1 ? one : many}`
          : c === "search"
            ? n > 1
              ? `Searched ${n} times`
              : "Searched project"
            : c === "wait"
              ? `${verb}${n > 1 ? ` ${n} ${many}` : ""}`
              : `${verb} ${n} ${n === 1 ? one : many}`;
    return i === 0 ? words : words[0].toLowerCase() + words.slice(1);
  });
  return parts.join(", ");
}

/**
 * Whether a tool's result says it failed. Only clear signs count (an error
 * tag or prefix, a rejection, an abort); anything else isn't called a failure.
 */
export function failed(result?: string): boolean {
  if (!result) return false;
  const head = result.trimStart().slice(0, 200).toLowerCase();
  return (
    head.startsWith("<tool_use_error>") ||
    head.startsWith("error:") ||
    head.startsWith("error ") ||
    head.includes("aborted by user") ||
    head.startsWith("the user doesn't want to proceed") ||
    head.includes("permission denied") ||
    /exit code [1-9]/.test(head)
  );
}
