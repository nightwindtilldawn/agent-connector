// Used by the click-through window and by the offline component rehearsal.
// All labels are text. No part of a received value becomes markup or a URL.
function svg(name, attributes) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

function route(frame, r, index) {
  const { plane, vertical, reverse, scale: s } = frame;
  const point = (along, depth) => {
    const across = (reverse ? 188 - depth : depth) * s;
    return vertical ? across + " " + along : along + " " + across;
  };
  const { a, b } = r;
  const arc = Math.min(206, (Math.abs(b - a) / s) * 0.6 + 72) - index * 22;
  const d =
    a === b
      ? "M" + point(a - 12 * s, 2) + " C" + point(a - 60 * s, 120) + " " + point(a + 60 * s, 120) + " " + point(a + 12 * s, 2)
      : "M" + point(a, 2) + " Q" + point((a + b) / 2, arc) + " " + point(b, 2);
  const line = svg("path", { d, fill: "none", stroke: "white", "stroke-width": 1.5 * s, "stroke-dasharray": 3 * s + " " + 5 * s, opacity: 0.85 });
  const letter = svg("g", { class: "hud-letter" });
  // CSS motion paths interpolate continuously, even when the view first opens hidden.
  letter.style.offsetPath = 'path("' + d + '")';
  letter.style.offsetRotate = plane ? "auto" : "0deg";
  letter.style.offsetAnchor = "0px 0px";
  const glyph = svg("g", { transform: "scale(" + s + ")", fill: "white", stroke: "#285bc2", "stroke-width": 1, "stroke-linejoin": "round" });
  if (plane) glyph.append(svg("path", { d: "M-13 -11 16 0 -13 11 -8 1 6 0 -8 -1Z" }));
  else glyph.append(svg("rect", { x: -12, y: -9, width: 24, height: 18, rx: 3 }), svg("path", { d: "M-11 -7 0 2 11 -7", fill: "none" }));
  letter.append(glyph);
  return { line, letter, stop: r.state === "observed" ? "100%" : "65%" };
}

export function drawFlight(container, frame) {
  container.replaceChildren();
  if (!frame || matchMedia("(prefers-reduced-motion:reduce)").matches || matchMedia("(forced-colors:active)").matches) return;
  const { routes, scale: s, vertical, reverse } = frame;
  const plot = svg("svg", { width: "100%", height: "100%", class: "hud-flights" });
  plot.style.filter = "drop-shadow(0 0 3px #285bc2) drop-shadow(0 1px 2px #0008)";
  const marks = routes.map((r, i) => route(frame, r, i));
  for (const { line, letter } of marks) plot.append(line, letter);
  container.append(plot);
  for (const { letter, stop } of marks) letter.animate([{ offsetDistance: "0%" }, { offsetDistance: stop }], { duration: 1450, fill: "forwards" });
  const r = routes[0];
  const note = document.createElement("div");
  const title = document.createElement("div");
  title.style.cssText = "display:flex;gap:6px;justify-content:center;font-weight:500";
  for (const [i, endpoint] of [r.from, r.to].entries()) {
    if (i) title.append("→");
    const label = document.createElement("span");
    label.textContent = endpoint;
    label.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;direction:ltr";
    title.append(label);
  }
  const status = document.createElement("div");
  status.textContent = { observed: "Delivered", accepted: "Accepted", queued: "Queued" }[r.state];
  status.style.cssText = "font-size:12px;color:#d7e6ff;margin-top:3px";
  note.append(title, status);
  note.style.cssText =
    'position:absolute;box-sizing:border-box;max-width:94%;width:max-content;min-width:min(94%,152px);padding:10px 14px;border-radius:13px;background:rgba(18,25,41,.92);box-shadow:0 3px 9px #0003;color:white;text-align:center;font:13px/17px "Segoe UI Variable","Segoe UI",sans-serif';
  note.style.zoom = String(s);
  if (vertical) {
    // Keep the route unobstructed on the narrow side of a vertical rail.
    note.style.top = reverse ? "0" : "auto";
    note.style.bottom = reverse ? "auto" : "0";
    note.style.left = "50%";
    note.style.transform = "translateX(-50%)";
  } else {
    note.style.left = "50%";
    note.style.transform = "translateX(-50%)";
    note.style[reverse ? "bottom" : "top"] = "121px";
  }
  container.append(note);
}

window.onFlight?.((frame) => drawFlight(document.body, frame));
