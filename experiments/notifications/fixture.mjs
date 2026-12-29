import {drawFlight} from "../../app/flight-view.mjs";
import { sample } from "../notification-native/fixture.mjs";
// No contact with any server. Even a new API call fails closed via CSP.
const values=new Map();
Object.defineProperty(window,"localStorage",{value:{getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)}});
let stream,room,seq=0;
const data=sample(3);
const status=message=>document.getElementById("status").textContent=message;
const dispatch=type=>stream.dispatchEvent(new Event(type));
const d=window.rehearse={
 data,opens:[],chimes:0,connections:0,reads:0,limit:540,layout:null,
 theme(value){localStorage.setItem("theme",value);window.dispatchEvent(new StorageEvent("storage",{key:"theme"}))},
 show(n){
 Object.assign(data,sample(n));
 if(n===3){
 const extra=sample(7).sessions.slice(3,6);
 extra[0].state=extra[1].state="running";extra[2].state="idle";
 data.sessions.push(...extra);
 localStorage.setItem("agent-connector.finished",JSON.stringify({[extra[2].key]:Date.now()}));
 window.dispatchEvent(new StorageEvent("storage",{key:"agent-connector.finished"}));
 }
 if(stream)dispatch("change");
 status(n?n+" waiting sessions · Synthetic data":"No waiting sessions");
 },
 change:()=>dispatch("change"),disconnect:()=>dispatch("error"),reconnect:()=>dispatch("open"),
 send(type="queued",id="sample-"+(++seq),index=0,target=2){
 const event={schema:"message-event/1",from:data.sessions[index]??{agent:"codex",sessionId:"left"},to:data.sessions[target]??{agent:"grok",sessionId:"right"},messageId:id,type,at:Date.now()};
 stream.dispatchEvent(new MessageEvent("domain",{data:JSON.stringify(event)}));
 status("Sample message · "+type);
 },
 resize(){room?.(d.limit,Math.max(180,document.querySelector(".demo-stage").clientWidth-48),"top")}
};
d.show(3);
window.EventSource=class extends EventTarget{
 constructor(){super();stream=this;d.connections++}
 close(){d.connections--}
};
window.fetch=async path=>{
 d.reads++;
 if(path==="/api/v1/workbench/session")return Response.json({});
 const key=String(path).split("/").pop();
 if(!Object.hasOwn(data,key)||data[key]===null)throw Error("No synthetic response");
 return Response.json(data[key]);
};
window.agentConnector={displays:async()=>[{id:"1",label:"Sample display"}]};
// Simulate moving the preview inside the stage. Native persistence and hit
// testing use the separate Windows harness, never a browser pointer proxy.
const root=document.getElementById("root");
const stage=document.querySelector(".demo-stage");
let drag=null;
root.addEventListener("pointerdown",e=>{
 if(e.button!==0||!e.target.closest("[data-strip-grip]"))return;
 drag={x:e.clientX,y:e.clientY};
});
root.addEventListener("pointermove",e=>{
 if(!drag)return;
 const box=root.getBoundingClientRect(),area=stage.getBoundingClientRect();
 const dx=Math.max(area.left-box.left,Math.min(area.right-box.right,e.clientX-drag.x));
 const dy=Math.max(area.top-box.top,Math.min(area.bottom-box.bottom,e.clientY-drag.y));
 root.style.left=(parseFloat(root.style.left)||0)+dx+"px";
 root.style.top=(parseFloat(root.style.top)||0)+dy+"px";
 root.style.position="relative";
 drag={x:e.clientX,y:e.clientY};
});
root.addEventListener("lostpointercapture",()=>{
 if(!drag)return;
 drag=null;
 const b=root.getBoundingClientRect(),a=stage.getBoundingClientRect();
 const [edge,gap]=Object.entries({top:b.top-a.top,right:a.right-b.right,bottom:a.bottom-b.bottom,left:b.left-a.left}).sort((x,y)=>x[1]-y[1])[0];
 if(d.layout.snap&&gap<24)window.strip.dock(edge);
});
const sky=document.createElement("div");
sky.style.cssText="position:fixed;pointer-events:none;overflow:hidden;z-index:1";
sky.setAttribute("aria-hidden","true");
document.body.append(sky);
let state="";
function positionFlight(){
 const frame=d.layout?.flight;
 if(!frame){sky.replaceChildren();state="";return}
 const {vertical,scale}=frame, box=root.getBoundingClientRect(),depth=188*scale;
 const reverse=vertical ? box.right+depth>innerWidth : box.bottom+depth>innerHeight;
 const x=vertical ? reverse?box.left-depth:box.right:box.left;
 const y=vertical ? box.top:reverse?box.top-depth:box.bottom;
 Object.assign(sky.style,{top:y+"px",left:x+"px",width:(vertical?depth:box.width)+"px",height:(vertical?box.height:depth)+"px"});
 const value={...frame,reverse};
 if(state!==JSON.stringify(value)){state=JSON.stringify(value);drawFlight(sky,value)}
}
window.addEventListener("scroll",positionFlight,true);
window.strip={
 onRoom(fn){room=fn;d.resize();return ()=>{room=null}},
 layout(l){if(!drag&&(l.style!==d.layout?.style||l.width!==d.layout?.width||l.height!==d.layout?.height||l.reset!==d.layout?.reset)){root.style.left=root.style.top=""}d.layout=l;positionFlight();document.getElementById("root").style.opacity=l.opacity/100},
 open(key){d.opens.push(key);status("Workbench preview · "+key)},
 chime(){d.chimes++},drag(){},dock(edge){room?.(d.limit,Math.max(180,stage.clientWidth-48),edge)}
};
window.addEventListener("resize",d.resize);
