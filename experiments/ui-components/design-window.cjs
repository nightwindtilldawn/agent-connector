const { app, BrowserWindow } = require("electron");
const fs = require("node:fs"),
  path = require("node:path");
app.setPath("userData", process.env.DESIGN_PROFILE);
app.disableHardwareAcceleration();
const out = path.resolve("dist/ds");
fs.mkdirSync(out, { recursive: true });
app
  .whenReady()
  .then(async () => {
    const win = new BrowserWindow({
      show: false,
      width: 1150,
      height: 800,
      useContentSize: true,
      webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
    });
    const web = win.webContents;
    web.session.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !/^(file:|data:|blob:)/.test(d.url) }));
    const js = (s) => web.executeJavaScript(s);
    const ready = () => js("document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))");
    const shot = async (name) => {
      const until = Date.now() + 8000;
      do {
        await ready();
        // The compositor may still be replacing its surface after a resize.
        let image;
        try {
          image = await web.capturePage();
        } catch (error) {
          if (error.message === "UnknownVizError") continue;
          throw error;
        }
        const pixels = image.resize({ width: 100 }).toBitmap();
        if (pixels.length && pixels.some((n, i) => i % 4 !== 3 && Math.abs(n - pixels[i % 4]) > 12)) {
          fs.writeFileSync(path.join(out, name + ".png"), image.toPNG());
          return;
        }
      } while (Date.now() < until);
      throw Error("Blank capture " + name);
    };

    const assert = require("node:assert/strict");
    const measure = require("./design-geometry.cjs");
    const load = async (query) => {
      await web.loadFile(path.resolve("dist/gallery-v2/index.html"), { query });
      await ready();
    };
    const until = async (condition) => {
      const deadline = Date.now() + 8000;
      do {
        if (await js(condition)) return;
        await ready();
      } while (Date.now() < deadline);
      throw Error(condition + " failed, size " + (await js("innerWidth")) + " focused " + (await js("document.activeElement.outerHTML.slice(0,180)")));
    };
    const matrix = async (theme) => {
      await load({ matrix: "1", theme });
      await until("!!document.querySelector('#matrix .ui-peers')");
      await js("document.querySelectorAll('details').forEach(d=>d.open=true)");
      await ready();
      await js("Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished)).then(()=>true)");
      for (const zoom of [1, 1.25, 1.5, 2]) {
        web.setZoomFactor(zoom);
        await until("Math.abs(innerWidth-1150/" + zoom + ")<3");
        await ready();
        for (const width of [280, 320, 400, 480, ...(zoom === 1 ? [255, 256, 429, 430, 433, 434] : [])]) {
          await js("document.querySelector('#matrix').style.width='" + width + "px'");
          const issues = await js("(" + measure + ")(" + width + ")");
          assert.deepEqual(issues, [], theme + " " + zoom + "x " + width + "px " + JSON.stringify(issues.slice(0, 7)));
        }
      }
      web.setZoomFactor(1);
    };
    await load({ theme: "light", sample: "controls" });
    web.debugger.attach("1.3");
    const cdp = (method, opts = {}) => web.debugger.sendCommand(method, opts);
    await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
    const query = (selector) => "document.querySelector(" + JSON.stringify(selector) + ")";
    const key = async (keyCode, modifiers = []) => {
      web.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      if (keyCode === "Enter" || keyCode === "Space") web.sendInputEvent({ type: "char", keyCode: keyCode === "Enter" ? "\r" : " ", modifiers });
      web.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      await ready();
    };
    const focus = async (s) => {
      await js(query(s) + ".focus()");
      await focused(s);
    };
    const focused = async (s) => until("document.activeElement===" + query(s));
    const inside = async (s) => {
      await until(query(s) + "?.getBoundingClientRect().height>0");
      const b = await js(
        "(()=>{const e=" +
          query(s) +
          ",b=e.getBoundingClientRect();return [b.left,b.top,innerWidth-b.right,innerHeight-b.bottom,e.clientWidth-e.scrollWidth]})()",
      );
      assert.ok(Math.min(...b) >= -1, s + " off screen " + b);
    };
    let factor = 1;
    const preview = async (sample, theme) => {
      await load({ sample, theme });
      web.setZoomFactor(factor);
      await ready();
      await until("!!document.querySelector('.sample h2')");
      await ready();
      assert.ok(await js("document.documentElement.scrollWidth<=innerWidth+1"), sample + " page spills");
    };
    for (const theme of ["light", "dark"]) {
      console.log("Matrix", theme);
      win.setContentSize(1150, 800);
      await matrix(theme);
      console.log("Names");
      // A wrapping action exchanges its normal glyph for a spinner in the same slot.
      await js("document.querySelector('#matrix').style.width='256px'");
      const actionBoxes = () =>
        js("[...document.querySelectorAll('[data-example=boundary] .ui-peers:first-of-type button')].map(b=>b.getBoundingClientRect().toJSON())");
      const resting = await actionBoxes();
      assert.equal(resting.length, 2);
      assert.ok(resting[1].height > 32, "exercise a wrapped label");
      await js("document.querySelector('[data-example=boundary]>button').click()");
      await until("!!document.querySelector('[data-example=boundary] [aria-busy]')");
      assert.deepEqual(await actionBoxes(), resting, "busy action moved");
      assert.deepEqual(await js("(" + measure + ")(256)"), []);
      const { nodes } = await cdp("Accessibility.getFullAXTree");
      const roles = ["button", "textbox", "radio", "checkbox", "switch", "combobox", "spinbutton", "progressbar", "radiogroup"];
      const controls = nodes.filter((n) => !n.ignored && roles.includes(n.role.value));
      assert.ok(controls.length > 40, "empty accessibility tree");
      assert.deepEqual(
        controls.filter((n) => !n.name?.value.trim()).map((n) => [n.role.value, n.backendDOMNodeId]),
        [],
      );
      for (const value of ["mobile", "platform"])
        assert.ok(
          controls.some((n) => n.name.value.includes("client") && n.name.value.includes(value)),
          "missing " + value,
        );
      for (const zoom of [1, 1.25, 1.5, 2]) {
        console.log("Keyboard", zoom);
        win.setContentSize(640, 720);
        factor = zoom;
        await preview("inspector", theme);
        await until("Math.abs(innerWidth-640/" + zoom + ")<3");
        await key("Tab");
        const menu = ".ui-context-trigger";
        await focused(menu);
        await key("Enter");
        await focused(".ui-menu-item");
        await inside("[role=menu]");
        if (zoom === 1) await shot("menu-" + theme);
        await key("End");
        await focused(".ui-menu-item--danger");
        await key("Home");
        await focused(".ui-menu-item");
        await key("Escape");
        await focused(menu);
        await key("Tab");
        await focused(".ui-segmented button");
        await key("Right");
        await focused(".ui-segmented button:last-child[aria-checked=true]");
        assert.ok(
          await js(
            "document.activeElement.matches(':focus-visible') && parseFloat(getComputedStyle(document.activeElement).outlineWidth)*devicePixelRatio>=Math.floor(2*devicePixelRatio)-0.01",
          ),
        );
        if (zoom === 1) {
          await cdp("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
          await until("matchMedia('(forced-colors:active)').matches && getComputedStyle(document.activeElement).outlineStyle==='dashed'");
          await cdp("Emulation.setEmulatedMedia", { features: [] });
        }
        await key("Tab");
        await focused(".ui-info-trigger");
        await key("Space");
        await inside(".ui-info-note:popover-open");
        await key("Escape");
        await focused(".ui-info-trigger");
        await key("Tab", ["shift"]);
        await focused(".ui-segmented button:last-child");
        await focus(menu);
        await key("Enter");
        await key("Down");
        await focused(".ui-menu-item--danger");
        await key("Enter");
        await focused("dialog footer button");
        await inside("dialog");
        assert.equal(await js("document.activeElement.innerText"), "Cancel");
        if (zoom === 1) await shot("dialog-" + theme);
        await key("Escape");
        await focused(menu);
        await until("!document.querySelector('dialog')");
        await preview("overlays", theme);
        await focus(".ui-peers button");
        await key("Enter");
        await focused("dialog footer button");
        await focus("dialog .ui-info-trigger");
        await key("Enter");
        await inside("dialog .ui-info-note:popover-open");
        await key("Escape");
        await focused("dialog .ui-info-trigger");
        await until("!document.querySelector(':popover-open')");
        await key("Escape");
        await focused(".ui-peers button");
        const remove = ".sample > .ui-button--danger-quiet";
        await focus(remove);
        await key("Enter");
        await focused(".ui-confirm button");
        await key("Escape");
        await focused(remove);
        await preview("fields", theme);
        await focus(".ui-picker");
        await key("Down");
        await focused(".ui-picker-panel input");
        await inside(".ui-picker-panel");
        await web.insertText("mobile");
        await until("document.querySelectorAll('[role=option]').length===1");
        await key("Enter");
        await focused(".ui-picker");
        await until("document.querySelector('.ui-picker').innerText.includes('mobile')");
        await preview("controls", theme);
        await focus(".ui-choices input");
        await key("Right");
        await until("document.activeElement.checked && document.activeElement.value==='ask'");
        assert.ok(
          await js("document.querySelector('.ui-choices--list input').checked && document.querySelector('.ui-choice').getAttribute('aria-checked')==='true'"),
        );
      }
      factor = 1;
      web.setZoomFactor(1);
      win.setContentSize(1150, 840);
      await load({ theme });
      await until(
        "document.querySelectorAll('iframe').length===2 && [...document.querySelectorAll('iframe')].every(e=>e.contentDocument?.querySelector('h2'))",
      );
      await ready();
      await shot("gallery-" + theme);
      const bounds = await js(
        "[...document.querySelectorAll('.toolbar > *')].map(e=>{const b=e.getBoundingClientRect();return [b.left,b.right,b.top,b.bottom,e.scrollWidth-e.clientWidth]})",
      );
      for (const [i, b] of bounds.entries()) {
        assert.ok(b[4] <= 1, "toolbar content overflow " + b);
        if (i && b[2] < bounds[i - 1][3]) assert.ok(b[0] >= bounds[i - 1][1], "toolbar overlap");
      }
      await js("document.querySelector('.sizes button').click()");
      await until("document.querySelector('iframe').clientWidth===280");
      await js("document.querySelector('nav button:nth-child(2)').click()");
      await until("!!document.querySelector('iframe').contentDocument?.querySelector('.ui-choices')");
      win.setContentSize(340, 740);
      await until("innerWidth<=345");
      assert.ok(await js("document.documentElement.scrollWidth<=innerWidth+1"), "developer controls overflow");
      await shot("toolbar-" + theme);
      for (const sample of ["inspector", "controls", "fields", "overlays", "feedback", "compare", "structure", "icons"]) {
        win.setContentSize(sample === "inspector" ? 320 : 480, 820);
        await preview(sample, theme);
        if (sample === "inspector") {
          const levels = await js(`[...document.querySelectorAll(".ui-list-row-label")].map(e => {
            const style = getComputedStyle(e);
            return [style.fontSize, style.fontWeight];
          })`);
          assert.deepEqual(
            levels,
            [
              ["14px", "600"],
              ["14px", "600"],
              ["13px", "600"],
              ["13px", "500"],
            ],
            "navigation hierarchy",
          );
          await focus("summary");
          await key("Enter");
          await until("!!document.querySelector('details[open]')");
        }
        if (sample === "fields" || sample === "controls") {
          const hover = await js(
            "(()=>{const e=document.querySelector('.ui-icon-button');const b=e.getBoundingClientRect();return [Math.round(b.left+b.width/2),Math.round(b.top+b.height/2)]})()",
          );
          web.sendInputEvent({ type: "mouseMove", x: hover[0], y: hover[1] });
          await until("!!document.querySelector('.ui-icon-button:hover')");
        }
        await js("Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished)).then(()=>true)");
        await shot(sample + "-" + theme);
      }
      console.log(theme + " passed");
    }

    console.log("Layout passed");
    app.exit(0);
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
