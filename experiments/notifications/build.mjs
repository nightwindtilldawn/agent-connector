// Self-contained preview. This is never part of the production entry points.
import {build} from "vite";
import {resolve} from "node:path";
import {mkdirSync,writeFileSync} from "node:fs";
import react from "@vitejs/plugin-react";
const out=resolve("dist/evidence/notifications");
mkdirSync(out,{recursive:true});
const result=await build({configFile:false,plugins:[react()],define:{"process.env.NODE_ENV":JSON.stringify("production")},build:{write:false,lib:{entry:resolve(import.meta.dirname,"demo.jsx"),name:"preview",formats:["iife"]},cssCodeSplit:false}});
const files=result[0].output;
const script=files.find(f=>f.type==="chunk").code;
const style=files.filter(f=>f.fileName.endsWith(".css")).map(f=>f.source).join("\n");
writeFileSync(resolve(out,"demo.html"),`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'">
<title>Floating notifications · Interactive preview</title>
<style>${style}
body{margin:0;background:var(--color-bg-canvas);color:var(--color-fg-primary);font-family:var(--font-ui);overflow:auto}
main.demo{display:grid;grid-template-columns:minmax(320px,420px) 1fr;height:100dvh}
aside.demo-settings{background:var(--color-bg-raised);overflow:auto;padding:20px}
.demo h1,.demo h2{margin:0;font-size:var(--font-size-xl)}
.demo-stage{display:flex;flex-direction:column;min-width:0;align-items:center;gap:16px;padding:24px;background:radial-gradient(ellipse at bottom,var(--color-bg-canvas),var(--color-bg-selected))}
#play{display:flex;position:relative;width:100%;flex:1 0 auto;min-height:200px}
#root{position:relative;max-width:100%;margin:auto;filter:drop-shadow(0 8px 18px rgb(20 30 50 / .16))}
#demo-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:center}
#status{font-size:13px;color:var(--color-fg-secondary)}
@media(max-width:800px){main.demo{grid-template-columns:1fr;height:auto}.demo-stage{grid-row:1;min-height:420px;padding:12px}}
</style>
<main class="demo"><aside class="demo-settings"><h1>Notifications</h1><div id="choices"></div></aside>
<section class="demo-stage"><h2>Agent Connector · Sample activity</h2><div id="demo-actions"></div><div id="play"><div id="root"></div></div><div id="status" role="status">Choose a session to preview its destination.</div></section></main>
<script>${script.replaceAll(/<\/script/gi,"<\\/script")}</script></html>`);
