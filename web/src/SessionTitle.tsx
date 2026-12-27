/**
 * Keep the distinguishing word in its original place. The ending yields first,
 * then the common prefix. When the whole title fits it reads exactly as written.
 * A separate id remains necessary for sessions with the same title.
 */
export function SessionTitle({ title, cue, className }: { title: string; cue?: string; className: string }) {
  const at = cue ? title.lastIndexOf(cue) : -1;
  if (at < 0 || !cue) return <span className={className}>{title}</span>;
  return (
    <span className={className + " session-words"}>
      <span>{title.slice(0, at)}</span>
      <span className="session-cue">{cue}</span>
      <span>{title.slice(at + cue.length)}</span>
    </span>
  );
}
