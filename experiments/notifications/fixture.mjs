import { dragEdge, grabPoint } from "../../app/notification-drag.mjs";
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
 resize(){room?.(d.limit,Math.max(180,stage.clientWidth),pose()?.side);place()}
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
const stage=document.getElementById("play");
const saved=new Map();
let pointer,drag;
for (const type of ["pointerdown","pointermove"]) window.addEventListener(type,e=>{
 if(e.isPrimary)pointer={x:e.clientX,y:e.clientY};
},true);
const pose=()=>drag??saved.get(d.layout?.style);
function place(){
 const p=pose();
 if(!p){root.style.left=root.style.top="";return}
 const a=stage.getBoundingClientRect(),b=root.getBoundingClientRect();
 const grab=p.grab(b,d.layout.vertical);
 const x=p.snap==="left"?0:p.snap==="right"?a.width-b.width:p.point.x-a.x-grab.x;
 const y=p.snap==="top"?0:p.snap==="bottom"?a.height-b.height:p.point.y-a.y-grab.y;
 root.style.left=(parseFloat(root.style.left)||0)+a.left-b.left+Math.max(0,Math.min(a.width-b.width,x))+"px";
 root.style.top=(parseFloat(root.style.top)||0)+a.top-b.top+Math.max(0,Math.min(a.height-b.height,y))+"px";
}
function gesture(phase){
 if(phase==="start"){
   if(pointer)drag={point:pointer,grab:grabPoint(root.getBoundingClientRect(),pointer,d.layout.vertical),side:pose()?.side};
   return;
 }
 if(!drag)return;
 if(phase==="move"){
   const snap=d.layout.snap?dragEdge(stage.getBoundingClientRect(),pointer,drag.snap):undefined;
   Object.assign(drag,{point:pointer,snap,moved:true});
   if(snap&&drag.side!==snap){drag.side=snap;d.resize()}
 }else{
   if(phase==="end"&&drag.moved)saved.set(d.layout.style,drag);
   drag=null;
   d.resize();
 }
 place();
 positionFlight();
}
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
 layout(l){
   const old=d.layout;
   const reset=l.reset!==old?.reset||l.position!==old?.position||l.monitor!==old?.monitor;
   if(reset)saved.clear();
   d.layout=l;
   if(reset||l.style!==old?.style){drag=null;d.resize()}else place();
   positionFlight();root.style.opacity=l.opacity/100;
 },
 open(key){d.opens.push(key);status("Workbench preview · "+key)},
 chime(){d.chimes++},drag:gesture,dock(edge){
   const b=root.getBoundingClientRect();
   const point={x:b.x+b.width/2,y:b.y+b.height/2};
   drag=null;
   saved.set(d.layout.style,{point,grab:grabPoint(b,point,d.layout.vertical),side:edge,snap:edge});
   d.resize();
 }
};
window.addEventListener("resize",d.resize);
