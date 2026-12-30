import "./fixture.mjs";
import "../../web/src/strip.tsx";
import {createRoot} from "react-dom/client";
import { NotificationSettings } from "../../web/src/NotificationSettings.tsx";
import {Button} from "../../web/src/ui/Button.tsx";
import {setStripPrefs} from "../../web/src/stripPrefs.ts";

const d=window.rehearse;
d.prefs=setStripPrefs;
createRoot(document.querySelector("#choices")).render(<NotificationSettings shortcut={null}/>);
createRoot(document.querySelector("#demo-actions")).render(<>
{[0,1,3,5,7,52].map(n=><Button key={n} onClick={()=>d.show(n)}>{n||"Idle"}</Button>)}
<Button onClick={()=>{setStripPrefs({style:"hud",minimized:false});d.send("observed")}}>Message</Button>
<Button onClick={()=>d.theme(document.documentElement.dataset.theme==="dark"?"light":"dark")}>Theme</Button>
</>);
