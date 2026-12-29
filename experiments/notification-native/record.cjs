// Feed only the strip's own native captures to a private, detached canvas.
// Never request desktopCapture, getDisplayMedia or microphone permission.
const { setTimeout: sleep } = require("node:timers/promises");

module.exports = async ({ wc, save, flight, notify, name }) => {
  const run = (script) => wc.executeJavaScript(script);
  await run(`(() => {
    const canvas=document.createElement("canvas");
    canvas.width=innerWidth;canvas.height=innerHeight+188;
    const ctx=canvas.getContext("2d"), stream=canvas.captureStream(0), track=stream.getVideoTracks()[0];
    const recorder=new MediaRecorder(stream,{mimeType:"video/webm;codecs=vp8",videoBitsPerSecond:1200000});
    const chunks=[];
    const complete=new Promise((resolve,reject)=>{
      recorder.ondataavailable=e=>chunks.push(e.data);
      recorder.onerror=()=>reject(new Error("VP8 encoding failed"));
      recorder.onstop=async()=>{
        track.stop();
        const bytes=new Uint8Array(await new Blob(chunks).arrayBuffer());
        let chars="";
        for(const b of bytes)chars+=String.fromCharCode(b);
        resolve(btoa(chars));
      };
    });
    window.tape={
      draw:async (src,sky,reverse)=>{
        const image=new Image();image.src=src;await image.decode();
        // Transparent HUD pixels must not accumulate from one frame to the next.
        ctx.fillStyle="#394966";
        ctx.fillRect(0,0,canvas.width,canvas.height);
        ctx.drawImage(image,0,reverse?188:0);
        if(sky){const overlay=new Image();overlay.src=sky;await overlay.decode();ctx.drawImage(overlay,0,reverse?0:innerHeight)}
        track.requestFrame();
      },
      end:()=>{recorder.stop();delete window.tape;return complete;}
    };
    recorder.start();
  })()`);
  const start = performance.now();
  const frames = [];
  let launched = false;
  while (performance.now() - start < 2800) {
    const at = Math.round(performance.now() - start);
    if (!launched && at > 200) {
      notify();
      launched = true;
    }
    const pic = await wc.capturePage();
    const glass=flight.window?.isVisible()?flight.window:null;
    const overlay=glass?await glass.webContents.capturePage():null;
    const reverse=glass&&glass.getBounds().y<require("electron").BrowserWindow.fromWebContents(wc).getBounds().y;
    await run("window.tape.draw("+[pic.toDataURL(),overlay?.toDataURL()??null,reverse].map(v=>JSON.stringify(v)).join(",")+")");
    const x=glass?await glass.webContents.executeJavaScript('document.querySelector(".hud-letter")?.getBoundingClientRect().x ?? null'):null;
    frames.push({ at, x });
    await sleep(35);
  }
  const video = Buffer.from(await run("window.tape.end()"), "base64");
  if (video.length < 1000 || new Set(frames.map((f) => f.x).filter((x) => x !== null)).size < 3)
    throw Error("Missing native motion frames: " + JSON.stringify(frames));
  save(name + ".webm", video);
  return frames;
};
