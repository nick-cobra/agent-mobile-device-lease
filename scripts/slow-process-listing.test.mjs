import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runLeasedChild } from "./lib/run-leased-child.mjs";

// A stub `ps` makes the process listing slow, broken or late on demand, so
// these tests do not depend on how busy the host is.
const scripts = dirname(fileURLToPath(import.meta.url));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, what, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await predicate()) return; await pause(20); }
  throw new Error(`Timed out waiting for ${what}`);
}

async function bounded(result, timeout = 25000) {
  let timer;
  try { return await Promise.race([result, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The supervised command did not stop")), timeout); })]); }
  finally { clearTimeout(timer); }
}

// Always the host's own ps: the stub is only on the PATH of the code under test.
// ps answers for an absent process with status 1 and no output at all; anything
// else without a state is a failed inspection, which proves nothing.
function stateOf(pid) {
  const { error, status, stdout, stderr } = spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
  const state = stdout?.trim();
  if (error || stderr || (status === 0 ? !state : status !== 1 || state)) throw new Error(`Cannot read the state of process ${pid}: ${error?.message ?? stderr ?? status}`);
  return state;
}
const running = (pid) => { const state = stateOf(pid); return state !== "" && !state.startsWith("Z"); };
const parentAndGroup = (pid) => spawnSync("/bin/ps", ["-p", String(pid), "-o", "ppid=,pgid="], { encoding: "utf8" }).stdout.trim().split(/\s+/).map(Number);

async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), "ml-slow-ps-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    MOBILE_DEVICE_LEASE_DIR: join(root, "leases"),
    MOBILE_DEVICE_OWNER: "/worktree/task",
    MOBILE_DEVICE_FAKE_CAPACITY: "emulator-5554",
  };
  delete env.MOBILE_DEVICE_TOKEN;
  const pids = new Set();
  const cliChildren = new Set();
  const f = {
    root, env, children: cliChildren,
    quickCommand: { file: join(root, "quick.mjs"), pidFile: join(root, "quick.pid") },
    // `body` runs only for the process-tree listing; anything else is passed on.
    stubPs: (body) => writeFile(join(bin, "ps"), `#!/bin/sh\ncase "$*" in *ppid=*) ;; *) exec /bin/ps "$@" ;; esac\n${body}\n`, { mode: 0o755 }),
    // A process that records its pid once it is ready to be signalled.
    async script(name, code) {
      const file = join(root, `${name}.mjs`);
      const pidFile = join(root, `${name}.pid`);
      await writeFile(file, `import {spawn} from 'node:child_process';import {existsSync,renameSync,writeFileSync} from 'node:fs';\n${code}\nwriteFileSync(${JSON.stringify(pidFile + ".tmp")},String(process.pid));renameSync(${JSON.stringify(pidFile + ".tmp")},${JSON.stringify(pidFile)});setInterval(()=>{},100);\n`);
      return { file, pidFile };
    },
    // The same for Perl, which can place processes in groups as Node cannot.
    async perl(name, code) {
      const file = join(root, `${name}.pl`);
      await writeFile(file, `use strict; use POSIX ();\nsub record { my ($name) = @_; my $file = ${JSON.stringify(root)} . "/$name.pid"; open(my $out, ">", "$file.tmp") or die; print $out $$; close $out; rename("$file.tmp", $file) or die; }\n${code}\n`);
      return file;
    },
    pidFile: (name) => ({ pidFile: join(root, `${name}.pid`) }),
    async pid({ pidFile }) {
      await until(() => existsSync(pidFile), pidFile);
      const pid = Number(await readFile(pidFile, "utf8"));
      pids.add(pid);
      return pid;
    },
    async cli(args, extraEnv = {}) {
      const child = spawn(process.execPath, [join(scripts, "device-lease.mjs"), ...args], { env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
      cliChildren.add(child);
      child.once("exit", () => cliChildren.delete(child));
      let stdout = "", stderr = "";
      child.stdout.on("data", (data) => { stdout += data; });
      child.stderr.on("data", (data) => { stderr += data; });
      const result = new Promise((resolve, reject) => {
        child.once("error", reject);
        // A surviving nested process keeps the inherited output pipes open, so
        // "close" alone would turn that failure into a hang.
        child.once("exit", (code, signal) => {
          const done = () => resolve({ code, signal, stdout, stderr });
          child.once("close", done);
          setTimeout(done, 1000).unref();
        });
      });
      return { child, result: bounded(result) };
    },
    async acquire() {
      const acquired = await (await f.cli(["acquire", "--platform", "android", "--no-boot", "--wait-seconds", "0", "--json"])).result;
      assert.equal(acquired.code, 0, acquired.stderr);
      return join(env.MOBILE_DEVICE_LEASE_DIR, "android", `${JSON.parse(acquired.stdout).deviceId}.lock`, "meta.json");
    },
  };
  try { await fn(f); }
  finally {
    for (const child of cliChildren) child.kill("SIGKILL");
    for (const pid of pids) {
      // Only processes started from this fixture's own directory.
      const args = spawnSync("/bin/ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" }).stdout ?? "";
      if (args.includes(root)) { try { process.kill(pid, "SIGKILL"); } catch {} }
    }
    await rm(root, { recursive: true, force: true });
  }
}

async function loseLease(meta) {
  const data = JSON.parse(await readFile(meta, "utf8"));
  await writeFile(`${meta}.next`, JSON.stringify({ ...data, token: "successor" }));
  await rename(`${meta}.next`, meta);
  return readFile(meta, "utf8");
}

const execArgs = ["exec", "--platform", "android", "--"];
const ignoreTerm = "process.on('SIGTERM',()=>{});";

for (const cause of ["SIGINT", "SIGTERM", "lease loss"]) {
  test(`${cause} stops a nested wrapper's process group when ps takes two seconds`, { timeout: 60000 }, () => fixture(async (f) => {
    const listed = join(f.root, "listed");
    await f.stubPs(`sleep 2\n/bin/ps "$@" && : > '${listed}'`);
    const meta = await f.acquire();
    const leaf = await f.script("leaf", ignoreTerm);
    const worker = await f.script("worker", `${ignoreTerm}spawn(process.execPath,[${JSON.stringify(leaf.file)}],{stdio:'ignore'});`);
    // The wrapper runs the worker in its own group and never stops it, so only
    // the outer exec can.
    const wrapper = await f.script("wrapper", `spawn(process.execPath,[${JSON.stringify(worker.file)}],{stdio:'ignore',detached:true}).unref();`);
    const run = await f.cli([...execArgs, process.execPath, wrapper.file]);
    const pids = [await f.pid(wrapper), await f.pid(worker), await f.pid(leaf)];
    assert.equal(existsSync(listed), false);
    let successor = await readFile(meta, "utf8");
    if (cause === "lease loss") successor = await loseLease(meta);
    else run.child.kill(cause);
    const result = await run.result;
    assert.equal(result.code, { SIGINT: 130, SIGTERM: 143 }[cause] ?? 1, result.stderr);
    assert.ok(existsSync(listed), "the slow listing must have completed");
    assert.equal(result.stderr.includes("ps did not answer"), false);
    await until(() => !pids.some(running), "the wrapper and its nested process group to stop");
    assert.equal(await readFile(meta, "utf8"), successor, "the lease must be left as it was");
  }));
}

test("a command that exits during the ps call is reported as a lost lease", { timeout: 60000 }, () => fixture(async (f) => {
  const command = await f.script("command", "");
  const observed = join(f.root, "observed");
  // exec cannot reap its child while it waits for ps, so the group it then
  // signals holds only an exited process. macOS answers that with EPERM.
  await f.stubPs(`pid=$(cat '${command.pidFile}')\nkill -KILL "$pid" && until /bin/ps -p "$pid" -o stat= | grep -q Z; do sleep 0.05; done && echo zombie > '${observed}'\nexec /bin/ps "$@"`);
  const meta = await f.acquire();
  const run = await f.cli([...execArgs, process.execPath, command.file]);
  await f.pid(command);
  const successor = await loseLease(meta);
  const result = await run.result;
  assert.equal(await readFile(observed, "utf8"), "zombie\n", "the command must exit, unreaped, during the listing");
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /lost/i);
  assert.doesNotMatch(result.stderr, /EPERM|could not|ps did not answer|Cannot inspect/i);
  assert.equal(await readFile(meta, "utf8"), successor, "the successor's lease must be kept");
}));

test("exec returns when its command refuses to be stopped", { timeout: 60000 }, () => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  const meta = await f.acquire();
  const command = await f.script("command", "");
  // Refuse every signal that the CLI process sends to a process group.
  const hook = join(f.root, "deny.mjs");
  await writeFile(hook, "const kill=process.kill.bind(process);process.kill=(pid,signal)=>{if(pid<0)throw Object.assign(new Error('kill EPERM'),{code:'EPERM'});return kill(pid,signal)};");
  const run = await f.cli([...execArgs, process.execPath, command.file], { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
  const pid = await f.pid(command);
  await loseLease(meta);
  const result = await run.result;
  assert.equal(result.code, 1, result.stderr);
  assert.ok(running(pid), "it must return while the command is still running");
  assert.match(result.stderr, /lost/i);
  assert.doesNotMatch(result.stderr, /was stopped/, "it must not claim that the command was stopped");
  assert.equal(result.stderr.split(`Could not stop process group ${pid}:`).length, 2, result.stderr);
}));

// Runs the supervisor in this process, so a signal's result can be injected and
// every attempt to signal a group is recorded.
async function supervise(t, f, command, { deny = () => false, kill: onKill, inspectionTimeoutMs = 10000, platform = process.platform, confirmingPs, ready, ownsLease, afterLoss } = {}) {
  const originalPath = process.env.PATH;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const kill = process.kill.bind(process);
  const signalled = [];
  let stderr = "", owned = true, lostAt;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid < 0 && signal !== 0) signalled.push({ group: -pid, signal });
    if (pid < 0 && deny(-pid, signal)) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return onKill ? onKill(kill, pid, signal) : kill(pid, signal);
  });
  t.mock.method(process.stderr, "write", (text) => { stderr += text; return true; });
  process.env.PATH = f.env.PATH;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
  try {
    const supervised = runLeasedChild([process.execPath, command.file], {
      env: f.env, ownsLease: ownsLease ?? (() => owned), renewLease: async () => true,
      heartbeatMs: 60000, ownershipPollMs: 20, inspectionTimeoutMs, confirmingPs,
    });
    const pid = await f.pid(command);
    await ready?.(pid);
    owned = false;
    lostAt = Date.now();
    const result = await bounded(supervised);
    await afterLoss?.();
    return { result, stderr, pid, signalled, elapsedMs: Date.now() - lostAt };
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    process.env.PATH = originalPath;
    t.mock.restoreAll();
  }
}
const lostResult = { code: 1, lost: true };
const groupsIn = (signalled) => [...new Set(signalled.map(({ group }) => group))];

test("a command that has already been reaped is not looked up by its old pid", { timeout: 60000 }, (t) => fixture(async (f) => {
  const listed = join(f.root, "listed");
  await f.stubPs(`: > '${listed}'\nexec /bin/ps "$@"`);
  const command = f.quickCommand;
  await writeFile(command.file, `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(command.pidFile)},String(process.pid));`);
  let reaped = false;
  const { result, signalled } = await supervise(t, f, command, {
    // The lease is lost only once the command's pid no longer exists. From then
    // on, answer as if a newcomer had taken that pid and its group id.
    ownsLease: () => {
      const pid = existsSync(command.pidFile) && Number(readFileSync(command.pidFile, "utf8"));
      if (!pid) return true;
      try { process.kill(pid, 0); return reaped === false; }
      catch { reaped = true; return false; }
    },
    kill: (kill, pid, signal) => {
      if (reaped && signal === 0) return true;
      return kill(pid, signal);
    },
  });
  assert.deepEqual(result, lostResult);
  assert.equal(existsSync(listed), false, "its pid may already belong to another process");
  assert.deepEqual(signalled, [], "a newcomer's group must not be signalled");
}));

for (const refusing of ["the command's own", "the first nested"]) {
  test(`when ${refusing} group refuses a signal, it is named and the later groups are stopped`, { timeout: 60000 }, (t) => fixture(async (f) => {
    await f.stubPs('exec /bin/ps "$@"');
    const nested = [await f.script("nested-one", ignoreTerm), await f.script("nested-two", ignoreTerm)];
    const command = await f.script("command", `${ignoreTerm}for(const file of ${JSON.stringify(nested.map(({ file }) => file))})spawn(process.execPath,[file],{stdio:'ignore',detached:true}).unref();`);
    let groups, denied;
    const { result, stderr, signalled } = await supervise(t, f, command, {
      ready: async (pid) => { groups = [pid, await f.pid(nested[0]), await f.pid(nested[1])]; },
      deny: (group, signal) => {
        if (denied === undefined && signal !== 0 && (group === groups[0]) === (refusing === "the command's own")) denied = group;
        return group === denied;
      },
    });
    assert.deepEqual(result, lostResult);
    const order = groupsIn(signalled);
    assert.equal(order.indexOf(denied), refusing === "the command's own" ? 0 : 1);
    assert.equal(order.length, 3, "a refusal must not end the loop");
    assert.ok(running(denied), "the refusing group is still alive when it is reported");
    await until(() => !groups.some((pid) => pid !== denied && running(pid)), "the other groups to stop");
    assert.match(stderr, new RegExp(`^Could not stop process group ${denied}:.*still running.*\\n$`));
  }));
}

test("a denied final signal is silent when only exited processes remain", { timeout: 60000 }, (t) => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  // The zombie stays in the command's group. Its parent, the holder, never waits
  // for it and has its own group. The holder reports ready only after its own
  // parent has exited, so it is outside the command's ancestry by then. The
  // zombie reports earlier, so both must be awaited: stopping the holder would
  // let the zombie be reaped.
  const perl = await f.perl("holder", `if (!fork) { my $parent = $$; if (!fork) { if (!fork) { record("zombie"); POSIX::_exit(0); }
  setpgrp(0, 0); select(undef, undef, undef, 0.02) while getppid() == $parent; record("holder"); sleep 1 while 1; } POSIX::_exit(0); }
wait; exec { "sleep" } "sleep", "0";`);
  const command = await f.script("command", `spawn('perl',[${JSON.stringify(perl)}],{stdio:'ignore'});`);
  let zombie;
  const { result, stderr, signalled } = await supervise(t, f, command, {
    ready: async () => { await f.pid(f.pidFile("holder")); zombie = await f.pid(f.pidFile("zombie")); await until(() => stateOf(zombie).startsWith("Z"), "the zombie"); },
    // Only macOS refuses to signal a group because its members have exited.
    platform: "darwin",
    deny: (_group, signal) => signal === "SIGKILL",
    afterLoss: () => { assert.match(stateOf(zombie), /^Z/, "the exited member must still be unreaped"); },
  });
  assert.deepEqual(result, lostResult);
  assert.ok(signalled.some(({ signal }) => signal === "SIGKILL"), "the final signal must have been sent and refused");
  assert.equal(stderr, "");
}));

// This is why process 1 in a /bin/ps listing proves that no live member of a
// group is missing from it: that ps shows all users' processes or does not run.
test("macOS lists every user's processes or none", { skip: process.platform !== "darwin" }, () => {
  const args = ["-ax", "-o", "pid=,uid="];
  const open = spawnSync("/bin/ps", args, { encoding: "utf8" });
  const owners = new Set(open.stdout.trim().split("\n").map((line) => Number(line.trim().split(/\s+/)[1])));
  assert.ok(statSync("/bin/ps").mode & 0o4000 && statSync("/bin/ps").uid === 0, "ps must run as root");
  assert.ok(owners.has(0) && owners.has(process.getuid()) && owners.size > 2, "it must list root, this user and others");
  const sandboxed = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/bin/ps", ...args], { encoding: "utf8" });
  assert.notEqual(sandboxed.status, 0);
  assert.equal(sandboxed.stdout, "");
});

test("a partial listing from another ps on PATH does not hide a running macOS group", { timeout: 60000 }, (t) => fixture(async (f) => {
  const nested = await f.script("nested", ignoreTerm);
  const command = await f.script("command", `spawn(process.execPath,[${JSON.stringify(nested.file)}],{stdio:'ignore',detached:true}).unref();`);
  const listed = join(f.root, "listed");
  await f.stubPs(`pid=$(cat '${nested.pidFile}')\nif [ -e '${listed}' ]; then echo "1 0 1 S"; echo "999999 1 $pid Z"; exit 0; fi\n/bin/ps "$@" && : > '${listed}'`);
  let nestedPid;
  const { result, stderr } = await supervise(t, f, command, {
    platform: "darwin",
    ready: async () => { nestedPid = await f.pid(nested); },
    deny: (group, signal) => group === nestedPid && signal === "SIGKILL",
  });
  assert.deepEqual(result, lostResult);
  assert.ok(running(nestedPid));
  assert.match(stderr, new RegExp(`^Could not stop process group ${nestedPid}:.*still running.*\\n$`));
}));

test("exited members do not explain a refusal on Linux, where a live member may be hidden", { timeout: 60000 }, (t) => fixture(async (f) => {
  const nested = await f.script("nested", ignoreTerm);
  const command = await f.script("command", `spawn(process.execPath,[${JSON.stringify(nested.file)}],{stdio:'ignore',detached:true}).unref();`);
  const listed = join(f.root, "listed");
  await f.stubPs(`pid=$(cat '${nested.pidFile}')\nif [ -e '${listed}' ]; then echo "1 0 1 S"; echo "999999 1 $pid Z"; exit 0; fi\n/bin/ps "$@" && : > '${listed}'`);
  let nestedPid;
  const { result, stderr } = await supervise(t, f, command, {
    platform: "linux", confirmingPs: "ps",
    ready: async () => { nestedPid = await f.pid(nested); },
    deny: (group, signal) => group === nestedPid && signal === "SIGKILL",
  });
  assert.deepEqual(result, lostResult);
  assert.ok(running(nestedPid));
  assert.match(stderr, new RegExp(`^Could not confirm that process group ${nestedPid} stopped:.*\\n$`));
}));

// A command started as another user is hidden too, but its visible children
// still name it as their parent.
for (const [name, commandRow] of [["other users' processes", 'echo "$pid 2 $pid S"\n'], ["other users' processes and the command", ""]]) {
  test(`a listing that hides ${name} is reported and its visible groups are stopped`, { timeout: 60000 }, (t) => fixture(async (f) => {
    const [visible, hidden] = [await f.script("visible", ignoreTerm), await f.script("hidden", ignoreTerm)];
    const command = await f.script("command", `${ignoreTerm}for(const file of ${JSON.stringify([visible.file, hidden.file])})spawn(process.execPath,[file],{stdio:'ignore',detached:true}).unref();`);
    await f.stubPs(`pid=$(cat '${command.pidFile}')\nnested=$(cat '${visible.pidFile}')\n${commandRow}echo "$nested $pid $nested S"`);
    let visiblePid, hiddenPid;
    const { result, stderr, pid, signalled } = await supervise(t, f, command, { ready: async () => { visiblePid = await f.pid(visible); hiddenPid = await f.pid(hidden); } });
    assert.deepEqual(result, lostResult);
    assert.match(stderr, /^ps does not show other users' processes on this host.*may still be running\.\n$/);
    assert.deepEqual(groupsIn(signalled), [pid, visiblePid]);
    await until(() => !running(pid) && !running(visiblePid), "the visible groups to stop");
    assert.ok(running(hiddenPid));
  }));
}

test("a listing that hides the whole command is reported and its own group is stopped", { timeout: 60000 }, (t) => fixture(async (f) => {
  const command = await f.script("command", ignoreTerm);
  await f.stubPs('echo "999999 2 999999 S"');
  const { result, stderr, pid, signalled } = await supervise(t, f, command);
  assert.deepEqual(result, lostResult);
  assert.match(stderr, /^ps does not show other users' processes on this host.*may still be running\.\n$/);
  assert.deepEqual(groupsIn(signalled), [pid]);
  await until(() => !running(pid), "the command to stop");
}));

test("an empty listing is reported as restricted and as failed, and the command's own group is stopped", { timeout: 60000 }, (t) => fixture(async (f) => {
  await f.stubPs("exit 0");
  const command = await f.script("command", ignoreTerm);
  const { result, stderr, pid } = await supervise(t, f, command);
  assert.deepEqual(result, lostResult);
  assert.match(stderr, /^ps does not show other users' processes on this host.*\nCannot inspect the command process tree.*\n$/);
  await until(() => !running(pid), "the command to stop");
}));

test("a group that disappears while an earlier group is signalled is not signalled", { timeout: 60000 }, (t) => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  const nested = await f.script("nested", ignoreTerm);
  const command = await f.script("command", `${ignoreTerm}spawn(process.execPath,[${JSON.stringify(nested.file)}],{stdio:'ignore',detached:true}).unref();`);
  let nestedPid, gone = false;
  const { result, signalled, pid } = await supervise(t, f, command, {
    ready: async () => { nestedPid = await f.pid(nested); },
    // Signalling the command, which comes first, coincides with the nested
    // group's end. A signal sent without another check would be delivered.
    kill: (kill, target, signal) => {
      if (target === -nestedPid && signal === 0 && gone) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      if (target < 0 && target !== -nestedPid && signal === "SIGTERM") gone = true;
      return kill(target, signal);
    },
  });
  assert.deepEqual(result, lostResult);
  assert.ok(gone);
  assert.deepEqual(groupsIn(signalled), [pid], "the nested group must not be signalled");
}));

test("a refused group that disappears during the next listing is not reported", { timeout: 60000 }, (t) => fixture(async (f) => {
  const command = await f.script("command", "");
  const nested = await f.script("nested", ignoreTerm);
  await writeFile(command.file, (await readFile(command.file, "utf8")).replace("writeFileSync(", `spawn(process.execPath,[${JSON.stringify(nested.file)}],{stdio:'ignore',detached:true}).unref();\nwriteFileSync(`));
  const listed = join(f.root, "listed");
  // The nested command stops only while the second listing runs.
  await f.stubPs(`pid=$(cat '${nested.pidFile}')\nif [ -e '${listed}' ]; then kill -KILL "$pid"; while /bin/ps -p "$pid" > /dev/null; do sleep 0.05; done; fi\n/bin/ps "$@" && : > '${listed}'`);
  let nestedPid;
  const { result, stderr } = await supervise(t, f, command, {
    ready: async () => { nestedPid = await f.pid(nested); },
    confirmingPs: "ps",
    deny: (_group, signal) => signal === "SIGKILL",
  });
  assert.deepEqual(result, lostResult);
  assert.equal(running(nestedPid), false);
  assert.equal(stderr, "");
}));

test("a nested group seen to be gone during the grace period is not signalled again", { timeout: 60000 }, (t) => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  const nested = await f.script("nested", ignoreTerm);
  const command = await f.script("command", `${ignoreTerm}spawn(process.execPath,[${JSON.stringify(nested.file)}],{stdio:'ignore',detached:true}).unref();`);
  let nestedPid, terminatedAt = Infinity, seenGone = false;
  const { result, signalled } = await supervise(t, f, command, {
    ready: async () => { nestedPid = await f.pid(nested); },
    // The nested group is gone for one check early in the grace period; its id
    // exists again well before the final signal, which must not find it.
    kill: (kill, target, signal) => {
      if (target === -nestedPid && signal === "SIGTERM") terminatedAt = performance.now();
      if (target === -nestedPid && signal === 0 && !seenGone && performance.now() - terminatedAt < 400 && performance.now() > terminatedAt) {
        seenGone = true;
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      }
      return kill(target, signal);
    },
  });
  assert.deepEqual(result, lostResult);
  assert.ok(seenGone, "the grace period must check the nested group");
  assert.deepEqual(signalled.filter(({ group }) => group === nestedPid), [{ group: nestedPid, signal: "SIGTERM" }]);
}));

test("a group that is already gone when signalled is not signalled again", { timeout: 60000 }, (t) => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  const command = await f.script("command", ignoreTerm);
  let gone = false;
  const { result, signalled, pid } = await supervise(t, f, command, {
    // The group ends just before SIGTERM; its id then exists again at once.
    kill: (kill, target, signal) => {
      if (target > 0) return kill(target, signal);
      if (signal === "SIGTERM") { kill(target, "SIGKILL"); gone = true; throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }); }
      return gone ? true : kill(target, signal);
    },
  });
  assert.deepEqual(result, lostResult);
  assert.deepEqual(signalled, [{ group: pid, signal: "SIGTERM" }]);
}));

test("exiting during supervision names a group that cannot be signalled", { timeout: 60000 }, () => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  const command = await f.script("command", "");
  const supervisor = await f.script("supervisor", `const {runLeasedChild}=await import(${JSON.stringify(new URL("./lib/run-leased-child.mjs", import.meta.url).href)});
process.kill=()=>{throw Object.assign(new Error('kill EPERM'),{code:'EPERM'})};
runLeasedChild([process.execPath,${JSON.stringify(command.file)}],{env:process.env,ownsLease:()=>true,renewLease:async()=>true,heartbeatMs:60000});
setInterval(()=>{if(existsSync(${JSON.stringify(command.pidFile)}))process.exit(9)},20);`);
  const child = spawn(process.execPath, [supervisor.file], { env: f.env, stdio: ["ignore", "ignore", "pipe"] });
  f.children.add(child);
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const exit = await bounded(new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal }))));
  assert.deepEqual(exit, { code: 9, signal: null });
  const pid = await f.pid(command);
  await until(() => stderr.includes("\n"), "the diagnostic");
  assert.match(stderr, new RegExp(`^Could not stop process group ${pid}:.*still running.*\\n$`));
}));

test("a group seen to be gone while a refused group is checked is not signalled on exit", { timeout: 60000 }, () => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  const nested = [await f.script("first", ignoreTerm), await f.script("second", ignoreTerm)];
  const command = await f.script("command", `for(const file of ${JSON.stringify(nested.map(({ file }) => file))})spawn(process.execPath,[file],{stdio:'ignore',detached:true}).unref();`);
  // Both nested groups refuse the final signal. The first one checked after
  // that is gone once, its id exists again, and then the supervisor exits.
  const supervisor = await f.script("supervisor", `import {readFileSync} from 'node:fs';
const {runLeasedChild}=await import(${JSON.stringify(new URL("./lib/run-leased-child.mjs", import.meta.url).href)});
const files=${JSON.stringify([command, ...nested].map(({ pidFile }) => pidFile))};const ready=()=>files.every(existsSync);
const kill=process.kill.bind(process);const refused=new Set();let gone;
const fail=(code)=>{throw Object.assign(new Error('kill '+code),{code})};
process.kill=(target,signal)=>{
  if(!files.slice(1).some((file)=>existsSync(file)&&-target===Number(readFileSync(file,'utf8'))))return kill(target,signal);
  if(signal==='SIGKILL'){process.stdout.write('SIGKILL '+-target+'\\n');refused.add(target);fail('EPERM');}
  if(signal===0&&refused.has(target)&&gone===undefined){gone=target;process.stdout.write('gone '+-target+'\\n');setTimeout(()=>process.exit(9),60);fail('ESRCH');}
  return signal===0?true:kill(target,signal);
};
runLeasedChild([process.execPath,${JSON.stringify(command.file)}],{env:process.env,ownsLease:()=>!ready(),renewLease:async()=>true,heartbeatMs:60000,ownershipPollMs:20});`);
  const child = spawn(process.execPath, [supervisor.file], { env: f.env, stdio: ["ignore", "pipe", "ignore"] });
  f.children.add(child);
  let stdout = "";
  child.stdout.on("data", (data) => { stdout += data; });
  const exited = bounded(new Promise((resolve) => child.once("exit", (code) => resolve(code))));
  for (const file of [command, ...nested]) await f.pid(file);
  assert.equal(await exited, 9);
  await until(() => (stdout.match(/SIGKILL/g) ?? []).length >= 3, "the signals sent on exit");
  const gone = stdout.match(/gone (\d+)/)?.[1];
  assert.ok(gone, stdout);
  assert.equal(stdout.split(`SIGKILL ${gone}\n`).length, 2, stdout);
}));

for (const [name, output] of [["truncated", '/bin/ps "$@"\nyes "1 0 1 S" | head -c 5000000'], ["unreadable", '/bin/ps "$@"\necho "12 34"'], ["missing the command", 'echo "1 0 1 S"']]) {
  test(`a listing that is ${name} is reported and the command's own group is stopped`, { timeout: 60000 }, (t) => fixture(async (f) => {
    await f.stubPs(output);
    const leaf = await f.script("leaf", ignoreTerm);
    const command = await f.script("command", `${ignoreTerm}spawn(process.execPath,[${JSON.stringify(leaf.file)}],{stdio:'ignore'});`);
    let leafPid;
    const { result, stderr, pid } = await supervise(t, f, command, { ready: async () => { leafPid = await f.pid(leaf); } });
    assert.deepEqual(result, lostResult);
    assert.match(stderr, /^Cannot inspect the command process tree.*\n$/);
    await until(() => !running(pid) && !running(leafPid), "the command's group to stop");
  }));
}

// What the listing after the refused SIGKILL shows, while the command lives on.
for (const [name, second] of [
  ["fails", "exit 1"],
  ["times out", "exec sleep 30"],
  ["does not show the group", 'echo "1 0 1 S"; exit 0'],
  ["shows only an exited member on a host that hides processes", 'echo "$pid 2 $pid Z"; exit 0'],
  ["shows an exited member but not the command", 'echo "1 0 1 S"; echo "999999 2 $pid Z"; exit 0'],
]) {
  test(`a group that refuses to stop is reported once when the next listing ${name}`, { timeout: 60000 }, (t) => fixture(async (f) => {
    const command = await f.script("command", ignoreTerm);
    const listed = join(f.root, "listed");
    await f.stubPs(`pid=$(cat '${command.pidFile}')\nif [ -e '${listed}' ]; then ${second}; fi\n/bin/ps "$@" && : > '${listed}'`);
    const { result, stderr, pid, elapsedMs } = await supervise(t, f, command, {
      deny: (_group, signal) => signal === "SIGKILL", inspectionTimeoutMs: 5000, confirmingPs: "ps",
      afterLoss: async () => { assert.ok(running(await f.pid(command)), "the command must still be running"); },
    });
    assert.deepEqual(result, lostResult);
    assert.ok(existsSync(listed), "the first listing must have completed");
    assert.match(stderr, new RegExp(`^Could not confirm that process group ${pid} stopped:.*\\n$`));
    assert.ok(elapsedMs < 20000, `the 30-second ps must be cut short, took ${elapsedMs} ms`);
  }));
}

test("a ps that misses its deadline is reported and only the command's own group is stopped", { timeout: 60000 }, (t) => fixture(async (f) => {
  // Ignoring SIGTERM must not extend the deadline.
  await f.stubPs("trap '' TERM\nn=0\nwhile [ $n -lt 150 ]; do sleep 0.2; n=$((n+1)); done");
  const leaf = await f.script("leaf", ignoreTerm);
  const nested = await f.script("nested", ignoreTerm);
  const command = await f.script("command", `${ignoreTerm}spawn(process.execPath,[${JSON.stringify(leaf.file)}],{stdio:'ignore'});spawn(process.execPath,[${JSON.stringify(nested.file)}],{stdio:'ignore',detached:true}).unref();`);
  let leafPid, nestedPid;
  const { result, stderr, pid, signalled, elapsedMs } = await supervise(t, f, command, {
    // Long enough for the stub to start ignoring SIGTERM first.
    inspectionTimeoutMs: 1500,
    ready: async () => { leafPid = await f.pid(leaf); nestedPid = await f.pid(nested); },
  });
  assert.deepEqual(result, lostResult);
  assert.ok(elapsedMs < 20000, `the 30-second ps must be cut short, took ${elapsedMs} ms`);
  assert.match(stderr, /^ps did not answer within 1\.5 seconds.*own process groups may still be running\.\n$/);
  await until(() => !running(pid) && !running(leafPid), "the command's group to stop");
  assert.deepEqual(groupsIn(signalled), [pid]);
  assert.ok(running(nestedPid), "a group that was never captured is not signalled");
}));

test("a missed deadline does not claim that a command which refuses to stop was stopped", { timeout: 60000 }, (t) => fixture(async (f) => {
  await f.stubPs("exec sleep 30");
  const command = await f.script("command", ignoreTerm);
  const { result, stderr, pid } = await supervise(t, f, command, { inspectionTimeoutMs: 1000, confirmingPs: "ps", deny: () => true });
  assert.deepEqual(result, lostResult);
  assert.ok(running(pid), "the command must still be running");
  assert.doesNotMatch(stderr, /is stopped|was stopped/);
  assert.match(stderr, new RegExp(`^ps did not answer within 1 seconds.*\\nCould not confirm that process group ${pid} stopped:.*\\n$`));
}));

test("a slow listing never signals an unrelated process or a group led from outside the command", { timeout: 60000 }, (t) => fixture(async (f) => {
  const listed = join(f.root, "listed");
  await f.stubPs(`sleep 2\n/bin/ps "$@" && : > '${listed}'`);
  const unrelated = await f.script("unrelated", "");
  spawn(process.execPath, [unrelated.file], { stdio: "ignore", detached: true }).unref();
  const unrelatedPid = await f.pid(unrelated);
  // The leader's parent exits, so the leader is outside the command's ancestry.
  // A real child of the command then joins the leader's group.
  const perl = await f.perl("member", `pipe(my $read, my $write);
if (!fork) { my $parent = $$; if (!fork) { setpgrp(0, 0); select(undef, undef, undef, 0.02) while getppid() == $parent; record("leader"); syswrite($write, "$$\\n"); sleep 1 while 1; } POSIX::_exit(0); }
wait; my $leader = <$read>; chomp $leader; setpgrp(0, $leader) or die; record("member"); sleep 1 while 1;`);
  const command = await f.script("command", `spawn('perl',[${JSON.stringify(perl)}],{stdio:'ignore'});`);
  let leaderPid, memberPid;
  const { result, stderr, pid, signalled } = await supervise(t, f, command, {
    ready: async (commandPid) => {
      leaderPid = await f.pid(f.pidFile("leader")); memberPid = await f.pid(f.pidFile("member"));
      assert.deepEqual(parentAndGroup(memberPid), [commandPid, leaderPid]);
      assert.notEqual(parentAndGroup(leaderPid)[0], commandPid);
    },
  });
  assert.deepEqual(result, lostResult);
  assert.ok(existsSync(listed), "the slow listing must have completed");
  assert.equal(stderr, "", "the listing must have been read, not replaced by the fallback");
  assert.deepEqual(groupsIn(signalled), [pid], "only the command's own group may be signalled");
  await until(() => !running(pid), "the command to stop");
  for (const outside of [unrelatedPid, leaderPid, memberPid]) assert.ok(running(outside));
}));
