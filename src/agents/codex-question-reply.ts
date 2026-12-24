// The message Codex reads as the answers to a question set, written when a
// question is answered here and read back to show that reply in the conversation.
const OPEN = "<send_user_message_question_reply>";
const CLOSE = "</send_user_message_question_reply>";

export interface QuestionReply {
  questionItemId: string;
  question: string;
  answer: string;
}

/** The answers as the text Codex expects. */
export const questionReplyMessage = (replies: QuestionReply[]) => `${OPEN}\n${JSON.stringify(replies)}\n${CLOSE}`;

/** A question reply's answers, for showing it in the conversation; undefined when the text isn't one. */
export function questionReplyText(text: string): string | undefined {
  const t = text.trim();
  if (!t.startsWith(OPEN) || !t.endsWith(CLOSE)) return undefined;
  try {
    const value = JSON.parse(t.slice(OPEN.length, -CLOSE.length));
    const list = Array.isArray(value) ? value : [value];
    const lines = list.filter((r) => typeof r?.question === "string" && typeof r?.answer === "string").map((r) => `${r.question}\n→ ${r.answer}`);
    return lines.length ? lines.join("\n\n") : undefined;
  } catch {
    return undefined;
  }
}
