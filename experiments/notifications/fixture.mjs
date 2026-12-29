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
window.strip={
 onRoom(fn){room=fn;d.resize();return ()=>{room=null}},
 layout(l){d.layout=l;document.getElementById("root").style.opacity=l.opacity/100},
 open(key){d.opens.push(key);status("Workbench preview · "+key)},
 chime(){d.chimes++},drag(){},dock(edge){room?.(540,460,edge)}
};
window.addEventListener("resize",d.resize);
