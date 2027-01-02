// The top-level tests a test file declares, read from its source without running it. The register of the 36 scenarios
// (test/team/scenarios.ts) is held to them by test/team/scenarios.test.ts.
import "./homes.ts";
import { parseSync } from "vite";

export interface Declared {
  /** Its title as it is written, with … for each part the source fills in. */
  title: string;
  matches: (name: string) => boolean;
  /** Whether the title is written out in full. */
  exact: boolean;
  /** It says that it is skipped or still to do, always or under some condition. */
  skipped: boolean;
}

/** The parts of the syntax tree this reads (ESTree). */
interface Node {
  type: string;
  [field: string]: unknown;
}

const isNode = (value: unknown): value is Node => typeof (value as Node | null)?.type === "string";
const OFF = ["skip", "todo"];

function title(node: Node | undefined): Pick<Declared, "matches" | "title" | "exact"> | null {
  if (node?.type === "Literal" && typeof node.value === "string") {
    const { value } = node;
    return { title: value, matches: (name) => name === value, exact: true };
  }
  if (node?.type !== "TemplateLiteral") return null;
  const parts = (node.quasis as Array<{ value: { cooked: string } }>).map((q) => q.value.cooked);
  const pattern = new RegExp(`^${parts.map((p) => p.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("[^]*")}$`);
  return { title: parts.join("…"), matches: (name) => pattern.test(name), exact: false };
}

/** Options that turn a test off, in any form: `{ skip: true }`, `{ skip: reason }`, or a call that answers them. */
function turnsOff(option: Node | undefined, source: string) {
  if (!option || /Function/.test(option.type)) return false;
  if (option.type !== "ObjectExpression") return true;
  return (option.properties as Node[]).some((p) => p.type !== "Property" || OFF.some((off) => source.slice(Number(p.start), Number(p.end)).startsWith(off)));
}

/** Every `test(…)` of a file but those inside another test. `skipped` errs on the side of saying so. */
export function declared(file: string, source: string): Declared[] {
  const parsed = parseSync(file, source);
  if (parsed.errors.length) throw new Error(`Cannot read the tests of ${file}.`);
  const found: Declared[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isNode(node)) return;
    if (node.type === "CallExpression") {
      const callee = node.callee as Node;
      const member = callee.type === "MemberExpression" ? callee : null;
      const of = (member?.object as Node | undefined) ?? callee;
      if (of.type === "Identifier" && of.name === "test") {
        const [name, option] = node.arguments as Node[];
        const how = (member?.property as Node | undefined)?.name;
        const said = title(name);
        // What is inside it is its own subtests', and no test of the file.
        if (said) {
          found.push({ ...said, skipped: OFF.includes(String(how)) || turnsOff(option, source) });
          return;
        }
      }
    }
    for (const value of Object.values(node)) if (value && typeof value === "object") walk(value);
  };
  walk(parsed.program);
  return found;
}
