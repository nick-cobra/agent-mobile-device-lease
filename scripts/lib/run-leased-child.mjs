import { spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const INSPECTION_FAILED = "Cannot inspect the command process tree with ps; cancellation requires host process access.";

// Signal 0 only asks whether the target exists. A pid is positive, a group negative.
function exists(target) {
  try { process.kill(target, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

// Synchronous on purpose: while the event loop is blocked, an exited child
// cannot be reaped, so its pid cannot be reused while its ancestry is read.
function listProcesses(timeoutMs, ps = "ps") {
  const result = spawnSync(ps, ["-ax", "-o", "pid=,ppid=,pgid=,stat="], {
    encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error?.code === "ETIMEDOUT") {
    throw new Error(`ps did not answer within ${timeoutMs / 1000} seconds, so exec signals only the command's own process group; commands started in their own process groups may still be running.`);
  }
  if (result.error || result.status !== 0) throw new Error(INSPECTION_FAILED);
  return result.stdout.split("\n").filter((line) => line.trim()).map((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    // A cut-off or unreadable row could hide a descendant.
    if (!row) throw new Error(INSPECTION_FAILED);
    return { pid: Number(row[1]), parent: Number(row[2]), group: Number(row[3]), exited: row[4].startsWith("Z") };
  });
}

function descendantGroups(pid, timeoutMs) {
  const groups = new Set([pid]);
  // Nested wrappers start their own groups. Capture them before signalling the
  // parent, while the ancestry still proves that they belong to this command.
  const rows = listProcesses(timeoutMs);
  // Only a host that hides other users' processes leaves out process 1. It also
  // hides a command that runs as another user, but not that command's visible
  // children. Elsewhere a complete listing has to show the unreaped command.
  const restricted = !rows.some((row) => row.pid === 1);
  if (restricted) process.stderr.write("ps does not show other users' processes on this host; commands started as another user may still be running.\n");
  if (rows.length === 0 || (!restricted && !rows.some((row) => row.pid === pid))) throw new Error(INSPECTION_FAILED);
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

// macOS answers EPERM both for a group that holds only exited, unreaped
// processes and for a live one that may not be signalled. Describe the second.
// Exited members explain a refusal only on macOS. There the caller passes
// /bin/ps, not whichever ps is on PATH. It is set-user-ID root and lists every
// process of every user, and a sandbox stops it from running at all, so a
// listing that shows process 1 has not left out a live member of the group.
// Linux delivers signals to exited processes, so a refusal there means that
// another member may be alive and hidden from the listing.
// `unreaped` is the command's own pid until the command is known to have ended;
// `isPresent` forgets a group that it finds gone.
function describeDeniedGroups(denied, unreaped, timeoutMs, isPresent, ps) {
  if (!denied.some(isPresent)) return new Map();
  let rows = [];
  try { rows = listProcesses(timeoutMs, ps); } catch {}
  const exitedExplainsRefusal = process.platform === "darwin" && rows.some((row) => row.pid === 1);
  const problems = new Map();
  for (const group of denied.filter(isPresent)) {
    const members = rows.filter((row) => row.group === group);
    if (members.some((row) => !row.exited)) problems.set(group, `Could not stop process group ${group}: signalling it was not permitted and it is still running.\n`);
    else if (!exitedExplainsRefusal || members.length === 0 || (group === unreaped && !members.some((row) => row.pid === unreaped))) problems.set(group, `Could not confirm that process group ${group} stopped: signalling it was not permitted and ps could not list its processes.\n`);
  }
  return problems;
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
  confirmingPs = process.platform === "darwin" ? "/bin/ps" : "ps",
}) {
  const [command, ...args] = argv;
  const child = spawn(command, args, { env, stdio: "inherit", detached: true });
  let finished = false, lost = false, interrupted;
  let heartbeat, monitor, renewing = false, stopping;
  let groups;
  const reported = new Set();
  let abandon;
  const abandoned = new Promise((resolve) => { abandon = resolve; });

  const active = () => !finished && !lost && !interrupted;
  const checkOwnership = () => {
    try { return ownsLease() === true; }
    catch { return false; }
  };
  const reaped = () => child.exitCode !== null || child.signalCode !== null;
  // Forget a group once it is gone, so that its id is never signalled again. An
  // id stays reserved while its group has members: after the child is reaped, a
  // process that holds the child's pid can only be a newcomer. Kernels hand out
  // ids in sequence, so with default limits a freed id returns only after at
  // least 32,000 new processes, far more than can start between two checks.
  const isPresent = (group) => {
    if (groups.has(group) && (!exists(-group) || (group === child.pid && reaped() && exists(group)))) groups.delete(group);
    return groups.has(group);
  };
  const forgetGoneGroups = () => { for (const group of groups) isPresent(group); };
  // Returns the groups that refused the signal; one refusal never keeps the
  // remaining groups from being signalled.
  const signalGroups = (signal) => {
    const denied = [];
    if (!child.pid) return denied;
    for (const group of groups) {
      if (!isPresent(group)) continue;
      try { process.kill(-group, signal); }
      catch (error) {
        if (error.code === "EPERM") denied.push(group);
        else if (error.code === "ESRCH") groups.delete(group);
        else throw error;
      }
    }
    return denied;
  };
  const report = (denied) => {
    for (const [group, problem] of describeDeniedGroups(denied, reaped() ? undefined : child.pid, inspectionTimeoutMs, isPresent, confirmingPs)) {
      if (!reported.has(group)) process.stderr.write(problem);
      reported.add(group);
    }
  };
  const stop = (immediate = false) => {
    if (!groups && child.pid) {
      // Once reaped, the child has no ancestry left to read. Its own group can
      // still hold descendants.
      if (reaped()) groups = new Set([child.pid]);
      else {
        try { groups = descendantGroups(child.pid, inspectionTimeoutMs); }
        catch (error) {
          // Stop the known group even if its descendants cannot be listed.
          // The diagnostic makes that protection limit visible to the caller.
          groups = new Set([child.pid]);
          process.stderr.write(`${error.message}\n`);
        }
      }
    }
    if (immediate) report(signalGroups("SIGKILL"));
    if (!stopping) {
      stopping = (async () => {
        if (immediate) return;
        signalGroups("SIGTERM");
        // Keep the escalation even if the group leader exits first: a
        // descendant may ignore SIGTERM and still be using the device.
        for (const end = performance.now() + terminationGraceMs; performance.now() < end;) {
          await delay(Math.min(50, terminationGraceMs));
          if (groups) forgetGoneGroups();
        }
        const denied = signalGroups("SIGKILL");
        // Let an exited child be reaped before judging what is left.
        for (let i = 0; i < 20 && denied.some(isPresent); i++) await delay(25);
        report(denied);
        // Waiting for a child that cannot be stopped could take forever.
        if (reported.has(child.pid)) { child.unref(); abandon({ code: null, signal: null }); }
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
