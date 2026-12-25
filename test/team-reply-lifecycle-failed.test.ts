// The other half of team-reply-lifecycle.test.ts, where the rule is written out: the paths on which the owner's reply
// to a blocked worker never arrives. It is refused, expired, or its channel no longer knows of it. Codex's two
// sequences of round 13 are rows of this half, by their names.
import { table } from "./team-reply-channel.ts";

table([["refused"], ["taken", "refused"], ["expired"], ["removed"], ["taken", "removed"]]);
