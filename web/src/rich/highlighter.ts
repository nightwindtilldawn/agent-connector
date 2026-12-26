// The highlighter with the languages agents write most: a file of its own, loaded with the first block of code. Named
// here, so that the build leaves the other 150 languages out.
import dockerfile from "highlight.js/lib/languages/dockerfile";
import dos from "highlight.js/lib/languages/dos";
import powershell from "highlight.js/lib/languages/powershell";
import { common, createLowlight } from "lowlight";

export type Highlighter = ReturnType<typeof createLowlight>;
export const highlighter: Highlighter = createLowlight({ ...common, dockerfile, dos, powershell });
