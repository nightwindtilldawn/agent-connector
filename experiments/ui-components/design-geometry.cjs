// Executed in the isolated gallery document. Measurements use CSS pixels.
module.exports = function measure(width) {
  const issues = [];
  const all = (s, root = document) => [...root.querySelectorAll(s)];
  const one = (s) => document.querySelector(s);
  const box = (e) => e.getBoundingClientRect();
  const check = (ok, reason) => {
    if (!ok) issues.push(reason);
  };
  const near = (a, b, why) => check(Math.abs(a - b) <= 1, why + " " + a + " vs " + b);
  const panel = one("[data-example=inspector]");
  const left = box(panel).left;
  near(box(panel).width, width, "panel");
  for (const e of all(".example-line h2,.ui-topic h3,.ui-segmented,.ui-actions,.example-group h3,.ui-list-row-mark", panel))
    near(box(e).left, left + 20, "outer " + e.className);
  for (const e of all(".ui-nav-text", panel)) near(box(e).left, left + 36, "inner");
  const [first, second] = all(".ui-chevron", panel);
  near(box(first).right, box(second).right, "chevrons");
  const trigger = box(one(".ui-context-trigger"));
  near(trigger.width, 34, "menu width");
  near(trigger.height, 34, "menu height");
  near(trigger.right, left + width - 20, "menu edge");
  const topic = one(".ui-topic"),
    help = box(topic.querySelector("button")),
    icon = box(topic.querySelector("svg"));
  const line = box(topic.firstElementChild);
  near(icon.top + icon.height / 2, line.top + parseFloat(getComputedStyle(topic.firstElementChild).lineHeight) / 2, "label/icon");
  near(help.top + help.height / 2, icon.top + icon.height / 2, "target/icon");
  near(icon.height, 16, "glyph");
  check(help.width >= 24 && help.height >= 24, "help target");
  near(help.left - line.right, 6, "help gap");
  for (const group of all(".ui-peers")) {
    const c = [...group.children].map(box);
    const style = getComputedStyle(group);
    const content = box(group).width - ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"].reduce((sum, k) => sum + parseFloat(style[k]), 0);
    const across = c.length < 4 && content >= c.length * 128 - 0.01;
    for (const [i, r] of c.entries()) {
      near(r.width, c[0].width, "peer width " + group.className);
      near(r.height, c[0].height, "peer height " + group.className);
      check(r.height >= 24 && r.width >= 24, "target size");
      if (i) {
        if (across) near(r.top, c[0].top, "row");
        else near(r.left, c[0].left, "column");
        const gap = across ? r.left - c[i - 1].right : r.top - c[i - 1].bottom;
        check(gap >= 0, "overlap");
        if (group.classList.contains("ui-actions")) near(gap, 8, "action gap");
      }
    }
  }
  for (const element of all("#matrix *")) {
    if (!element.clientWidth || element.closest("svg, input, textarea, select,.ui-visually-hidden,[hidden]") || element.matches("[popover]:not(:popover-open)"))
      continue;
    // The presence dot intentionally protrudes from the avatar into its row gap. Still check the row.
    if (
      (!element.matches(".ui-avatar") && element.scrollWidth > element.clientWidth + 1) ||
      (element.matches("button,label,code,h2,h3") && element.scrollHeight > element.clientHeight + 1)
    )
      issues.push(
        "overflow " +
          element.closest("[data-example]")?.dataset.example +
          " " +
          element.tagName +
          "." +
          element.className +
          " " +
          [element.clientWidth, element.scrollWidth, element.clientHeight, element.scrollHeight] +
          " " +
          element.textContent?.slice(0, 28),
      );
  }
  for (const e of all("button,input,select,textarea,summary,[role=switch]")) {
    if (!box(e).width || e.matches("input[type=radio],input[type=checkbox]")) continue;
    check(
      Boolean(
        e.textContent.trim() || e.labels?.length || e.getAttribute("aria-label") || document.getElementById(e.getAttribute("aria-labelledby"))?.textContent,
      ),
      "missing name " + e.className,
    );
  }
  // Check actual inherited text and selected fill in addition to the theme pair suite.
  const lum = (rgb) =>
    rgb
      .match(/[\d.]+/g)
      .slice(0, 3)
      .reduce((total, n, i) => {
        const c = Number(n) / 255;
        return total + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      }, 0);
  for (const e of [one("h2"), one(".ui-segmented [aria-checked=true]"), one(".ui-button--primary")]) {
    const css = getComputedStyle(e),
      fg = lum(css.color),
      bg = lum(e.matches("h2") ? getComputedStyle(document.body).backgroundColor : css.backgroundColor);
    check((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) >= 4.5, "contrast " + e.className);
  }
  return issues;
};
