// How pictures.cjs gets to each part of the page, pressing what the owner presses.
const top = (label) => `document.querySelector('.topbar [aria-label="${label}"], header [aria-label="${label}"]')`;
const section = "document.querySelector('.dev-overview').scrollIntoView({ block: 'center' })";
module.exports = {
  async project({ click, run, wait, sleep, shot }) {
    await click(top("Task workspace"), "the Workbench");
    await sleep(400);
    const project = `document.querySelector(".projectNav")`;
    if (!(await run(`Boolean(${project})`))) await click(`document.querySelector('[aria-label="Open navigation"]')`, "the navigation");
    await click(`[...document.querySelectorAll('.projectNav button[title]')].find((b) => b.title === ${JSON.stringify(shot.project)})`, "the project");
    await sleep(400);
    // Beside the plan where there is room. In a smaller window it is opened.
    if (!(await run("Boolean(document.querySelector('.dev-overview'))"))) await click(`document.querySelector('[aria-label="Open inspector"]')`, "the details");
    await wait("document.querySelector('.dev-overview')", "the Development section in project details");
    await run(section);
  },
  async team({ click, run, wait, sleep }) {
    await click(top("Team"), "Team");
    await sleep(400);
const show = `document.querySelector('.team [aria-label^="Show the overview"]')`;
    if (await run(`Boolean(${show})`)) await click(show, "the overview");
    await wait("document.querySelector('.team .dev-overview, dialog .dev-overview')", "the Development section in Team");
    await run(section);
  },
  async approvals({ click, button, run, sleep }) {
    await click(top("Task workspace"), "the Workbench");
    await sleep(400);
    if (!(await run("Boolean(document.querySelector('.projectNav'))"))) await click(`document.querySelector('[aria-label="Open navigation"]')`, "the navigation");
    await click(button("Operations"), "the operations waiting for the owner");
  },
};
