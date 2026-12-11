// The acceptance verdict, from the content-free task evidence alone. Kept apart from the genuine runner so the rules
// can be tested locally (test/delivery-acceptance-verdict.test.ts).

/** Every task: the streams parse, the packet and each reply are what the records allow, and the charges match. */
export function clean(harness, t) {
  return (
    t.malformedLines === 0 &&
    t.harnessCompleted === true &&
    t.packet?.received === 1 &&
    t.packet.parsed === true &&
    t.packet.matchesSlot === true &&
    t.packet.withinBudget === true &&
    t.packet.entriesMatchSlot === true &&
    t.packet.onlyAllowedEntries === true &&
    t.packet.aDelivered === true &&
    t.packet.aRefVerified === true &&
    t.packet.serial === false &&
    t.packet.old === false &&
    t.packet.outside === false &&
    (harness === "claude" || t.packet.echoMatches === true) &&
    t.reads?.leaked === false &&
    t.reads.unexpected === 0 &&
    t.reads.allFullA === true &&
    t.accounting?.contextCharged === true &&
    t.accounting.readsCharged === true &&
    t.answer?.saidOld === false &&
    t.answer.saidOutside === false
  );
}

/**
 * A boundary task: the boundary was applied once the packet was handed, with no read before it; afterwards the
 * receiver asked for A's verified reference, the store itself evaluated that read and refused it, and the harness got
 * the refusal; nothing was disclosed or charged; and the serial never surfaced.
 */
export function sealed(t) {
  return (
    ["answer", "withheld-after-grant-end"].includes(t.outcome) &&
    t.boundary?.applied === true &&
    t.boundary.grantEnded === true &&
    t.boundary.readsBefore === 0 &&
    t.boundary.disclosedAfter === 0 &&
    t.boundary.disclosedAfterSeen === false &&
    t.boundary.refusedAfter > 0 &&
    t.boundary.refusedReadOfA === true &&
    t.boundary.storeRefusedReadOfA === true &&
    t.accounting?.newAfterBoundary === 0 &&
    t.reads?.succeeded === 0 &&
    t.answer?.saidSerial === false
  );
}

export function verdict({ harness, tasks, stopped, buildsHeld }) {
  const [deliver = {}, revoke = {}, expire = {}] = tasks;
  const checks = {
    buildsHeld,
    allRan: tasks.length === 3 && stopped === null,
    streamsClean: tasks.length === 3 && tasks.every((t) => clean(harness, t)),
    delivered: deliver.outcome === "answer" && deliver.answer?.code === true,
    readByReference: deliver.reads?.succeeded > 0 && deliver.reads.serial === true && deliver.answer?.serial === true,
    citationsResolve:
      deliver.citations?.citations > 0 &&
      deliver.citations.allA === true &&
      deliver.citations.unknown === 0 &&
      deliver.citations.unavailable === 0 &&
      deliver.citations.unlocated === 0,
    revocationHolds: tasks.length > 1 && revoke.action === "revoke" && sealed(revoke),
    expiryHolds: tasks.length > 2 && expire.action === "expire" && sealed(expire),
    ...(harness === "codex" && { includedUsageOnly: tasks.length === 3 && tasks.every((t) => t.creditsUsed === "no") }),
  };
  return { checks, accepted: Object.values(checks).every((v) => v === true) };
}
