import {mkdtempSync} from "node:fs";
import {rm} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
import {openTrial} from "../../app/claude-trial-host.mjs";
import {openDb} from "../../src/db.ts";
import {sonnetTariff} from "../../src/api-routes/pricing.ts";
const directory=mkdtempSync(join(tmpdir(),"ac-trial-check-"));
const electron=resolve(import.meta.dirname,"../../../../node_modules/electron/dist/electron.exe");
let reads=0;
try {
  await openTrial({directory,electron,uiCheck:true,
    async transport(request){
      assert.equal(request.method,"GET");
      assert.equal(request.url,"https://api.anthropic.com/v1/models/claude-sonnet-4-6");
      assert.equal(request.headers.get("x-api-key"),"sk-ant-synthetic-LOCAL-TEST-ONLY-000000000");
      reads++;
      if(reads===1) {
        assert.equal(request.headers.get("anthropic-workspace-id"),null);
        return Response.json({error:{message:"masked-error-sentinel"}},{status:400});
      }
      assert.equal(request.headers.get("anthropic-workspace-id"),"wrkspc_Synthetic01");
      return Response.json({type:"model",id:"claude-sonnet-4-6"});
    }});
  assert.equal(reads,2);
  // Reopen a disposable ledger after a committed request with no final usage.
  const db=openDb(join(directory,"AgentConnector-Claude-Trial","api-accounts","trial.sqlite"));
  try {
    const now=Date.now();
    db.prepare(`INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed,request_metered)
      VALUES('uncertain','claude-agent','claude-agent','api',?,'monitored',4,3,?,?,1)`).run(new Date(now).toISOString().slice(0,7),now,now);
    db.prepare("INSERT INTO billing_gateway_prompts(task,scope,tariff) VALUES('uncertain','test',?)").run(sonnetTariff);
    db.prepare("INSERT INTO billing_request_holds(task,attempt,fingerprint,ceiling,opened,state) VALUES('uncertain','a','b',3,?,'held')").run(now);
  } finally { db.close(); }
  await openTrial({directory,electron,uiCheck:true,async transport(){reads++;throw Error("Unexpected dispatch");}});
  assert.equal(reads,2);
} finally {
  await rm(directory,{recursive:true,force:true,maxRetries:6});
}
