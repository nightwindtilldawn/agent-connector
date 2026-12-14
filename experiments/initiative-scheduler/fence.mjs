// Experiment-only marker in the same synthetic SQLite file as real A2/A3 intake.
// Never open a user ledger, register a tool, or clear a failed generation.
import { hrtime } from "node:process";
import { randomUUID } from "node:crypto";
const now = hrtime.bigint;
export function initialize(db) {
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE experiment_generation (id TEXT PRIMARY KEY, failed INTEGER NOT NULL);
    CREATE TABLE experiment_pending (id TEXT PRIMARY KEY, generation TEXT NOT NULL, deadline INTEGER NOT NULL);
  `);
  db.prepare("INSERT INTO experiment_generation VALUES(?,0)").run(randomUUID());
}
export function fence(db, restart=false){
  // Only a fresh coordinator owns restart. A second concurrent connection does not reset state.
  if(restart) db.exec("UPDATE experiment_generation SET failed=1 WHERE EXISTS (SELECT 1 FROM experiment_pending)");
  const generation=db.prepare("SELECT id FROM experiment_generation").get()?.id;
  if(!generation) throw Error("Missing experiment generation");
  const open=db.prepare(`SELECT 1 FROM experiment_generation WHERE id=? AND failed=0
    AND NOT EXISTS(SELECT 1 FROM experiment_pending WHERE deadline<=?)`);
  const canWrite=()=>!!open.get(generation,now());
  let current;
  db.function("experiment_current",()=>current??"");
  db.function("experiment_now",()=>now());
  // Both checks execute under the domain transaction's write lock. An expired,
  // disconnected or unreserved dispatch cannot begin or advance a W1 effect.
  for(const [name,verb] of [["initiative_intake","INSERT"],["workstream_revision","UPDATE"]]){
    db.exec(`CREATE TEMP TRIGGER check_${name} BEFORE ${verb} ON ${name}
     WHEN NOT EXISTS(SELECT 1 FROM experiment_pending p JOIN experiment_generation g ON g.id=p.generation
       WHERE p.id=experiment_current() AND g.failed=0 AND p.deadline>experiment_now())
       OR EXISTS(SELECT 1 FROM experiment_pending WHERE deadline<=experiment_now())
     BEGIN SELECT RAISE(ABORT,'Unqualified fixture dispatch'); END`);
  }
  function reserve(deadline){
    const id=randomUUID();
    const row=db.prepare(`INSERT INTO experiment_pending SELECT ?,id,? FROM experiment_generation
      WHERE id=? AND failed=0 AND ? > experiment_now() AND NOT EXISTS
      (SELECT 1 FROM experiment_pending WHERE deadline<=experiment_now())`).run(id,deadline,generation,deadline);
    return row.changes===1?id:null;
  }
  const fail=()=>db.prepare("UPDATE experiment_generation SET failed=1 WHERE id=?").run(generation);
  // Test harness has no production success/requalification path. Leave every
  // unresolved row in place, including after server-side release.
  async function execute(id, work){
    if(current) throw Error("Only one operation per engine connection at a time");
    current=id;
    try { return await work() } finally { current=undefined }
  }
  return {reserve,fail,canWrite,execute};
}
