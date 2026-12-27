import { useLayoutEffect, useRef } from "react";

// Artwork from the owner's reference. Only redraw when theme or geometry changes.
export function AgentBanner() {
  const art = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = art.current;
    if (!canvas) return;
    const system = window.matchMedia("(prefers-color-scheme: light)");
    function draw() {
      const mode = document.documentElement.dataset.theme;
      if (canvas) paint(canvas, mode === "light" || (mode !== "dark" && system.matches));
    }
    const resize = new ResizeObserver(draw);
    resize.observe(canvas);
    const theme = new MutationObserver(draw);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    system.addEventListener("change", draw);
    return () => {
      resize.disconnect();
      theme.disconnect();
      system.removeEventListener("change", draw);
    };
  }, []);
  return <canvas ref={art} />;
}
function paint(c: HTMLCanvasElement, light: boolean) {
  const w = c.clientWidth,
    h = c.clientHeight;
  if (!w || !h) return;
  const factor = Math.min(3, Math.max(2, window.devicePixelRatio || 1)),
    ctx = c.getContext("2d");
  if (!ctx) return;
  c.width = w * factor;
  c.height = h * factor;
  ctx.scale((factor * w) / 680, (factor * h) / 126);
  let seed = 54;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const glow = (x: number, y: number, r: number, col: string) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, col);
    g.addColorStop(1, col.slice(0, 7) + "00");
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  };
  glow(494, 100, 215, light ? "#b7d1ff" : "#143b8c");
  glow(655, 80, 162, light ? "#d7d7ff" : "#30236d");
  for (let k = 0; k < 165; k++) {
    const x = 190 + random() * 490,
      y = random() * 126,
      r = 0.18 + random() ** 4 * 0.84;
    ctx.fillStyle = light ? "rgba(55,92,180,.43)" : "rgba(204,223,255," + (0.15 + random() * 0.78) + ")";
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  const wave = (x: number, u: number, k: number) =>
    k === 0
      ? 77 + 32 * Math.sin((x - 254) / 80 + u * 1.8) + 21 * Math.sin(x / 52 - u * 0.88) + u * 35 - (24 * (x - 440)) / 230
      : 84 + 39 * Math.sin(x / 87 + u * 1.6 - 2.5) + 26 * Math.sin(x / 50 + u * 0.27 - 1.5) + u * 32 - (20 * (x - 440)) / 230;
  for (let k = 0; k < 2; k++) {
    for (let j = 0; j < 62; j++) {
      const u = j / 61;
      const g = ctx.createLinearGradient(255, 0, 685, 0);
      const intensity = (0.12 + 0.55 * (1 - u) ** 2 + 0.11 * Math.cos(18 * u)) * (k ? 0.95 : 1);
      const colors = light
        ? ["42,95,219", "33,94,229", "76,60,231"]
        : k
          ? ["108,169,255", "135,203,255", "176,155,255"]
          : ["61,119,242", "104,152,255", "104,97,255"];
      [0, 0.5, 1].forEach((v, i) => {
        g.addColorStop(v, "rgba(" + colors[i] + "," + Math.max(0.04, intensity) + ")");
      });
      ctx.strokeStyle = g;
      ctx.lineWidth = j === 0 ? 1.35 : 0.65;
      ctx.beginPath();
      for (let x = 100; x <= 684; x += 1.5) ctx.lineTo(x, wave(x, u, k));
      if (j < 2) {
        ctx.shadowBlur = 12;
        ctx.shadowColor = "#77c0ff";
      }
      ctx.stroke();
      ctx.shadowBlur = 0;
    }
  }
  for (const [x, y] of [
    [407, 32],
    [577, 19],
    [634, 74],
    [485, 57],
  ]) {
    glow(x, y, 8, "#82c2ff9c");
    ctx.fillStyle = light ? "#4664cb" : "#e1efff";
    ctx.beginPath();
    ctx.moveTo(x - 4, y);
    ctx.quadraticCurveTo(x, y, x, y - 5);
    ctx.quadraticCurveTo(x, y, x + 4, y);
    ctx.quadraticCurveTo(x, y, x, y + 5);
    ctx.quadraticCurveTo(x, y, x - 4, y);
    ctx.fill();
  }
}
