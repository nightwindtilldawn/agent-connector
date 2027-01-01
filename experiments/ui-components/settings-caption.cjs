// Chromium input injection bypasses Windows non-client hit testing. Check the actual
// hidden preview HWND first, without moving the system pointer or activating a window.
const assert = require("node:assert/strict");
const exec = require("node:util").promisify(require("node:child_process").execFile);

async function hitTests(w, points, viewport) {
  const hwnd = w.getNativeWindowHandle().readUInt32LE();
  const tests = points.map(([x,y]) => `[Hit]::At($h, ${x}, ${y}, ${viewport})`).join("\n");
  const script = `
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Hit {
  [StructLayout(LayoutKind.Sequential)] struct XY { public int x,y; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int l,t,r,b; }
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr w, ref XY p);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr w, out Rect r);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr w, uint msg, IntPtr a, IntPtr b, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  public static int At(IntPtr h, int x, int y, int width) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    Rect r;
    if(!GetClientRect(h,out r)) throw new Exception();
    var p = new XY { x=x*r.r/width, y=y*r.r/width };
    if(!ClientToScreen(h,ref p)) throw new Exception();
    IntPtr result;
    if(SendMessageTimeout(h,0x84,IntPtr.Zero,new IntPtr((p.y<<16)|(p.x&65535)),2,2000,out result)==IntPtr.Zero) throw new Exception();
    return result.ToInt32();
  }
}
'@
$h=[IntPtr]${hwnd}
${tests}`;
  const {stdout}=await exec("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],{windowsHide:true,timeout:15000});
  return stdout.trim().split(/\s+/).map(Number);
}

module.exports = async ({run,wait,w,sleep}) => {
  await wait("document.querySelector('.topbar.titlebar')","Windows title bar");
  await run("document.querySelector('[aria-label=Settings]').click();void 0");
  const baseline=!!process.env.UI_PREVIEW_BASELINE;
  const entry=baseline?"#settings-tab-notifications":"#settings-tab-usage";
  const back=baseline?".settings-origin button":".manage-back";
  await wait("document.querySelector('"+entry+"')");
  await run("document.querySelector('"+entry+"').click();void 0");
  if(!baseline){
    await wait("document.querySelector('[data-return=usage-billing]')");
    await run("document.querySelector('[data-return=usage-billing]').click();void 0");
  }
  await wait("document.querySelector('"+back+"')");
  await sleep(400);
  const [width,bar,points]=await run(`[innerWidth,navigator.windowControlsOverlay.getTitlebarAreaRect().height,
    ['${back}','[aria-label="Close settings"]'].map(s=>{const r=document.querySelector(s).getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})]`);
  const hits=await hitTests(w,points,width);
  console.log("Windows Back, Close", {width,bar,points,hits});
  if(!process.env.UI_PREVIEW_BASELINE) {
    assert.ok(bar>0 && points.every(([,y])=>y>bar));
    assert.deepEqual(hits,[1,1],"both buttons must hit HTCLIENT");
    for (const [i, [x,y]] of points.entries()) {
      for (const type of ["mouseDown","mouseUp"]) w.webContents.sendInputEvent({type,x,y,button:"left",clickCount:1});
      await wait(i===0?"document.querySelector('#settings-tab-usage')?.getAttribute('aria-current')==='page' && !document.querySelector('.manage-back')":"!document.querySelector('.settings-frame')");
    }
  } else {
    await run("document.querySelector('#settings-tab-general').click();void 0");
    await sleep(150);
    await run("document.querySelector('.settings-head-end > button').click();void 0");
  }
};
