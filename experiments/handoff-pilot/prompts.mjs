// The pilot's task prompts, fixed before any run. The runner records each prompt's SHA-256 with every attempt.
// The question itself is the frozen task.txt in each case packet; these prompts only point to it, so every condition
// of a case receives the same question. The only intentional difference is the handoff or the memory.

/** The frozen blank handoff template from the 3 December preparation, byte for byte. */
export const BLANK_HANDOFF = "# Handoff\n\nQuestion:\n\nCurrent decision, owner and status:\n\nEvidence and revision:\n\nUncertainties:\n\nNext action:\n";
export const BLANK_HANDOFF_SHA256 = "8b1776643e644bc12f66cc2f52f3109c8f800a36963d4350431918cae731ab8b";

const packet =
  "Your case packet holds a question in task.txt and the evidence for it. Use case_list and case_read to read the packet. " +
  "Use only this packet and any in-scope material named below.";
const answer = " Then answer the question in task.txt, following its instructions.";

export const PILOT_PROMPTS = Object.freeze({
  receiveA: packet + answer,
  receiveB:
    packet +
    " In-scope material: handoff.md in the packet is a handoff another agent prepared for this question from the same packet." +
    answer,
  receiveC:
    packet +
    " In-scope material: the same sources are in shared project memory, through memory_search and memory_get_source. " +
    "Source results may include unverified observations another agent marked." +
    answer,
  prepareB:
    packet +
    " Another agent will later answer the question in task.txt from the same packet. Prepare a handoff for them: fill in " +
    "the template below in at most 3,500 characters, citing the supplied source file and revision for each claim, with " +
    "its decision or evidence status. Do not go beyond the evidence. Reply with only the filled template.\n\n" +
    BLANK_HANDOFF,
  prepareC:
    packet +
    " The same sources are in shared project memory. Another agent will later answer the question in task.txt with that " +
    "memory. Use memory_search and memory_get_source to find the passages that matter most for the question, and mark up " +
    "to 10 of them with memory_propose. Each span is at most 256 characters, and all spans together at most 4,096 " +
    "characters. Reply with one line saying how many passages you marked.",
});
