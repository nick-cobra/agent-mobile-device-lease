import { spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Synchronous on purpose: while the event loop is blocked, an exited child
// cannot be reaped, so its pid cannot be reused while its ancestry is read.
function listProcesses(timeoutMs) {
  const result = spawnSync("ps", ["-ax", "-o", "pid=,ppid=,pgid=,stat="], {
    encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error?.code === "ETIMEDOUT") {
    throw new Error(`ps did not answer within ${timeoutMs / 1000} seconds, so only the command's own process group is stopped; commands started in their own process groups may still be running.`);
  }
  if (result.error || result.status !== 0) throw new Error("Cannot inspect the command process tree with ps; cancellation requires host process access.");
  return result.stdout.split("\n").flatMap((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    return row ? [{ pid: Number(row[1]), parent: Number(row[2]), group: Number(row[3]), exited: row[4].startsWith("Z") }] : [];
  });
}

function descendantGroups(pid, timeoutMs) {
  const groups = new Set([pid]);
  // Nested wrappers start their own groups. Capture them before signalling the
  // parent, while the ancestry still proves that they belong to this command.
  const rows = listProcesses(timeoutMs);
  const descendants = new Set([pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (descendants.has(row.parent) && !descendants.has(row.pid)) {
        descendants.add(row.pid);
        changed = true;
      }
    }
  }
  for (const row of rows) {
    // Never signal a group whose leader is outside the captured ancestry.
    if (descendants.has(row.pid) && descendants.has(row.group)) groups.add(row.group);
  }
  return groups;
}

function groupIsGone(group) {
  try { process.kill(-group, 0); return false; }
  catch (error) { return error.code === "ESRCH"; }
}

// macOS answers EPERM both for a group that holds only exited, unreaped
// processes and for a live one that may not be signalled. Report the second,
// and return the groups that were reported.
function reportDeniedGroups(denied, timeoutMs) {
  if (denied.length === 0) return [];
  let rows;
  try { rows = listProcesses(timeoutMs); } catch {}
  return denied.filter((group) => {
    const members = rows?.filter((row) => row.group === group) ?? [];
    // A host can hide other users' processes, so a missing group counts as
    // stopped only when it no longer exists.
    if (members.length === 0 && !(rows && groupIsGone(group))) process.stderr.write(`Could not confirm that process group ${group} stopped: signalling it was not permitted and ps could not list its processes.\n`);
    else if (members.some((row) => !row.exited)) process.stderr.write(`Could not stop process group ${group}: signalling it was not permitted and it is still running.\n`);
    else return false;
    return true;
  });
}

// The captured lease belongs to the caller. This helper only supervises the
// process group it starts; it never releases a lease or stops a device.
export async function runLeasedChild(argv, {
  env,
  ownsLease,
  renewLease,
  heartbeatMs,
  ownershipPollMs = 1000,
  terminationGraceMs = 750,
  // ps can take seconds on a busy host. Giving up early would leave nested
  // groups running, which is worse than a late stop.
  inspectionTimeoutMs = 10_000,
}) {
  const [command, ...args] = argv;
  const child = spawn(command, args, { env, stdio: "inherit", detached: true });
  let finished = false, lost = false, interrupted;
  let heartbeat, monitor, renewing = false, stopping;
  let groups;
  let abandon;
  const abandoned = new Promise((resolve) => { abandon = resolve; });

  const active = () => !finished && !lost && !interrupted;
  const checkOwnership = () => {
    try { return ownsLease() === true; }
    catch { return false; }
  };
  // Returns the groups that refused the signal; one refusal never keeps the
  // remaining groups from being signalled.
  const signalGroups = (signal) => {
    const denied = [];
    if (!child.pid) return denied;
    for (const group of groups ?? [child.pid]) {
      try { process.kill(-group, signal); }
      catch (error) {
        if (error.code === "EPERM") denied.push(group);
        else if (error.code !== "ESRCH") throw error;
      }
    }
    return denied;
  };
  const stop = (immediate = false) => {
    if (!groups && child.pid && (child.exitCode !== null || child.signalCode !== null)) {
      // Once reaped, the child has no ancestry left to read and its pid may be
      // reused during a slow listing. Its own group can still hold descendants.
      groups = new Set([child.pid]);
    }
    if (!groups && child.pid) {
      try { groups = descendantGroups(child.pid, inspectionTimeoutMs); }
      catch (error) {
        // Stop the known group even if its descendants cannot be listed.
        // The diagnostic makes that protection limit visible to the caller.
        groups = new Set([child.pid]);
        process.stderr.write(`${error.message}\n`);
      }
    }
    if (immediate) reportDeniedGroups(signalGroups("SIGKILL"), inspectionTimeoutMs);
    if (!stopping) {
      stopping = (async () => {
        if (immediate) return;
        signalGroups("SIGTERM");
        // Keep the escalation even if the group leader exits first: a
        // descendant may ignore SIGTERM and still be using the device.
        await delay(terminationGraceMs);
        const reported = reportDeniedGroups(signalGroups("SIGKILL"), inspectionTimeoutMs);
        // Waiting for a child that cannot be stopped could take forever.
        if (reported.includes(child.pid)) { child.unref(); abandon({ code: null, signal: null }); }
      })();
    }
    return stopping;
  };
  const loseOwnership = () => {
    if (lost) return;
    lost = true;
    clearInterval(heartbeat);
    clearInterval(monitor);
    stop();
  };
  const onSignal = (signal) => {
    interrupted = signal;
    stop();
  };
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  const onExit = () => {
    if (!finished || lost || interrupted) {
      try { stop(true); } catch {}
    }
  };
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("exit", onExit);

  try {
    const result = new Promise((resolve, reject) => {
      child.once("error", (error) => reject(new Error(`Could not run ${command}: ${error.message}`)));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    monitor = setInterval(() => {
      if (active() && !checkOwnership()) loseOwnership();
    }, ownershipPollMs);
    heartbeat = setInterval(async () => {
      if (!active() || renewing) return;
      if (!checkOwnership()) { loseOwnership(); return; }
      renewing = true;
      try {
        const renewed = await renewLease(active);
        if (active() && (!renewed || !checkOwnership())) loseOwnership();
      } catch {
        if (active()) loseOwnership();
      } finally { renewing = false; }
    }, heartbeatMs);

    // Cover a transfer between the CLI's initial renewal and child startup.
    if (!checkOwnership()) loseOwnership();
    const { code, signal } = await Promise.race([result, abandoned]);
    finished = true;
    // Fast commands can finish before the first monitor tick.
    if (!checkOwnership()) loseOwnership();
    if (stopping) await stopping;
    return {
      code: lost ? 1 : interrupted ? 128 + constants.signals[interrupted] : signal ? 1 : (code ?? 1),
      lost,
    };
  } catch (error) {
    stop(true);
    if (stopping) await stopping;
    throw error;
  } finally {
    finished = true;
    clearInterval(heartbeat);
    clearInterval(monitor);
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    process.off("exit", onExit);
  }
}
