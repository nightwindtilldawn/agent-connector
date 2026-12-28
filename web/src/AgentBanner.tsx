import { useId } from "react";
// The approved Architecture C artwork. IDs are local because all draft panels stay mounted.
export function AgentBanner({ agent }: { agent: string }) {
  const id = useId();
  const h = ({ claude: 23, "claude-agent": 23, codex: 164, grok: 208, deepseek: 223, antigravity: 277, muse: 260 } as Record<string, number>)[agent] ?? 223;
  return (
    <svg className="agent-wave" viewBox="0 0 1000 160" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <radialGradient id={id + "a"} cx="83%" cy="53%" r="53%">
          <stop stopColor={`hsl(${h} 78% 36%)`} stopOpacity=".78" />
          <stop offset=".48" stopColor={`hsl(${h} 66% 24%)`} stopOpacity=".86" />
          <stop offset="1" stopColor="#1b1c21" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id + "t"}>
          <stop stopColor={`hsl(${h} 98% 60%)`} stopOpacity="0" />
          <stop offset=".5" stopColor={`hsl(${h} 94% 65%)`} />
          <stop offset=".81" stopColor={`hsl(${h + 17} 95% 82%)`} />
          <stop offset="1" stopColor={`hsl(${h} 92% 58%)`} />
        </linearGradient>
        <linearGradient id={id + "v"}>
          <stop stopColor="#1b1c21" />
          <stop offset=".29" stopColor="#1b1c21" stopOpacity=".98" />
          <stop offset=".68" stopColor="#1b1c21" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect width="1000" height="160" fill="#1b1c21" />
      <rect width="1000" height="160" fill={"url(#" + id + "a)"} />
      <g fill="none" stroke={"url(#" + id + "t)"}>
        {Array.from({ length: 44 }, (_, j) => {
          const p = j / 43;
          return (
            <path
              key={j}
              d={`M 140 ${96 + j * 1.7} C 320 ${-55 + 155 * p}, 440 ${265 - 52 * p}, 635 ${95 + 35 * p} S 830 ${-39 + 210 * p}, 1060 ${101 - 88 * p}`}
              strokeWidth={j === 7 || j === 35 ? 1.9 : 0.78}
              opacity={0.16 + 0.56 * Math.cos(p * 4) ** 4}
            />
          );
        })}
      </g>
      {Array.from({ length: 65 }, (_, j) => (
        <circle key={j} cx={320 + ((j * 177) % 680)} cy={5 + ((j * j * 23) % 150)} r={j % 11 === 0 ? 1.6 : 0.85} fill="#fff" opacity={((j % 6) + 1) / 10} />
      ))}
      <rect width="1000" height="160" fill={"url(#" + id + "v)"} />
    </svg>
  );
}
