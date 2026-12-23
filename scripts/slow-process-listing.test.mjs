import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
function running(pid) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
  const state = result.stdout?.trim() ?? "";
  return result.status === 0 && state !== "" && !state.startsWith("Z");
}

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
  const f = {
    root, env, bin, pids,
    // `body` runs only for the process-tree listing; anything else is passed on.
    stubPs: (body) => writeFile(join(bin, "ps"), `#!/bin/sh\ncase "$*" in *ppid=*) ;; *) exec /bin/ps "$@" ;; esac\n${body}\n`, { mode: 0o755 }),
    // A process that records its pid once it is ready to be signalled.
    async script(name, code) {
      const file = join(root, `${name}.mjs`);
      const pidFile = join(root, `${name}.pid`);
      await writeFile(file, `import {spawn} from 'node:child_process';import {existsSync,renameSync,writeFileSync} from 'node:fs';\n${code}\nwriteFileSync(${JSON.stringify(pidFile + ".tmp")},String(process.pid));renameSync(${JSON.stringify(pidFile + ".tmp")},${JSON.stringify(pidFile)});setInterval(()=>{},100);\n`);
      return { file, pidFile };
    },
    async pid({ pidFile }) {
      await until(() => existsSync(pidFile), pidFile);
      const pid = Number(await readFile(pidFile, "utf8"));
      pids.add(pid);
      return pid;
    },
    async cli(args, extraEnv = {}) {
      const child = spawn(process.execPath, [join(scripts, "device-lease.mjs"), ...args], { env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
      pids.add(child.pid);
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
    for (const pid of pids) {
      // Only processes started from this fixture's directory or by its CLI calls.
      const args = spawnSync("/bin/ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" }).stdout ?? "";
      if (args.includes(root) || args.includes(join(scripts, "device-lease.mjs"))) { try { process.kill(pid, "SIGKILL"); } catch {} }
    }
    await rm(root, { recursive: true, force: true });
  }
}

async function loseLease(meta) {
  const data = JSON.parse(await readFile(meta, "utf8"));
  await writeFile(`${meta}.next`, JSON.stringify({ ...data, token: "successor" }));
  await rename(`${meta}.next`, meta);
}

const execArgs = ["exec", "--platform", "android", "--"];
const ignoreTerm = "process.on('SIGTERM',()=>{});";

for (const cause of ["SIGINT", "SIGTERM", "lease loss"]) {
  test(`${cause} stops a nested wrapper's process group when ps takes two seconds`, { timeout: 60000 }, () => fixture(async (f) => {
    await f.stubPs('sleep 2\nexec /bin/ps "$@"');
    const meta = await f.acquire();
    const leaf = await f.script("leaf", ignoreTerm);
    const worker = await f.script("worker", `${ignoreTerm}spawn(process.execPath,[${JSON.stringify(leaf.file)}],{stdio:'ignore'});`);
    // The wrapper runs the worker in its own group and never stops it, so only
    // the outer exec can.
    const wrapper = await f.script("wrapper", `spawn(process.execPath,[${JSON.stringify(worker.file)}],{stdio:'ignore',detached:true}).unref();`);
    const run = await f.cli([...execArgs, process.execPath, wrapper.file]);
    await f.pid(wrapper);
    const [workerPid, leafPid] = [await f.pid(worker), await f.pid(leaf)];
    if (cause === "lease loss") await loseLease(meta);
    else run.child.kill(cause);
    const result = await run.result;
    assert.equal(result.code, { SIGINT: 130, SIGTERM: 143 }[cause] ?? 1, result.stderr);
    await until(() => !running(workerPid) && !running(leafPid), "the nested process group to stop");
  }));
}

test("a command that exits during the ps call is reported as a lost lease", { timeout: 60000 }, () => fixture(async (f) => {
  const command = await f.script("command", "");
  // exec cannot reap its child while it waits for ps, so the group it then
  // signals holds only an exited process. macOS answers that with EPERM.
  await f.stubPs(`pid=$(cat '${command.pidFile}')\nkill -KILL "$pid"\nuntil /bin/ps -p "$pid" -o stat= | grep -q Z; do sleep 0.05; done\nexec /bin/ps "$@"`);
  const meta = await f.acquire();
  const run = await f.cli([...execArgs, process.execPath, command.file]);
  await f.pid(command);
  await loseLease(meta);
  const result = await run.result;
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /lost/i);
  assert.doesNotMatch(result.stderr, /EPERM|could not stop|ps did not answer|Cannot inspect/i);
}));

test("a command that has already been reaped is not looked up by its old pid", { timeout: 60000 }, (t) => fixture(async (f) => {
  const listed = join(f.root, "listed");
  await f.stubPs(`: > '${listed}'\nexec /bin/ps "$@"`);
  const pidFile = join(f.root, "quick.pid");
  const command = join(f.root, "quick.mjs");
  await writeFile(command, `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(pidFile)},String(process.pid));`);
  t.mock.method(process.stderr, "write", () => true);
  const originalPath = process.env.PATH;
  process.env.PATH = f.env.PATH;
  try {
    const result = await bounded(runLeasedChild([process.execPath, command], {
      env: f.env, renewLease: async () => true, heartbeatMs: 60000, ownershipPollMs: 20,
      // The lease is lost only once the command's pid no longer exists.
      ownsLease: () => {
        if (!existsSync(pidFile)) return true;
        const pid = Number(readFileSync(pidFile, "utf8"));
        if (!pid) return true;
        try { process.kill(pid, 0); return true; }
        catch { return false; }
      },
    }));
    assert.deepEqual(result, { code: 1, lost: true });
    assert.equal(existsSync(listed), false, "its pid may already belong to another process");
  } finally { process.env.PATH = originalPath; }
}));

// Runs the supervisor in this process, so a signal's result can be injected.
async function supervise(t, f, command, { deny = () => false, inspectionTimeoutMs = 10000, onStop } = {}) {
  const originalPath = process.env.PATH;
  const kill = process.kill.bind(process);
  let stderr = "", owned = true;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid < 0 && deny(-pid, signal)) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill(pid, signal);
  });
  t.mock.method(process.stderr, "write", (text) => { stderr += text; return true; });
  process.env.PATH = f.env.PATH;
  try {
    const supervised = runLeasedChild([process.execPath, command.file], {
      env: f.env, ownsLease: () => owned, renewLease: async () => true,
      heartbeatMs: 60000, ownershipPollMs: 20, inspectionTimeoutMs,
    });
    const pid = await f.pid(command);
    await onStop?.ready?.();
    owned = false;
    return { result: await bounded(supervised), stderr, pid };
  } finally {
    process.env.PATH = originalPath;
    t.mock.restoreAll();
  }
}

test("a group that cannot be signalled is named and the remaining groups are stopped", { timeout: 60000 }, (t) => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  const nested = await f.script("nested", ignoreTerm);
  const command = await f.script("command", `${ignoreTerm}spawn(process.execPath,[${JSON.stringify(nested.file)}],{stdio:'ignore',detached:true}).unref();`);
  let commandPid, nestedPid;
  const { result, stderr } = await supervise(t, f, command, {
    // The command's own group is signalled first, so this also proves that the
    // loop goes on to the nested group.
    deny: (group) => group === commandPid,
    onStop: {
      ready: async () => { commandPid = await f.pid(command); nestedPid = await f.pid(nested); },
    },
  });
  // The call returns although the denied command never exits.
  assert.deepEqual(result, { code: 1, lost: true });
  assert.equal(running(commandPid), true);
  await until(() => !running(nestedPid), "the nested group to stop");
  assert.match(stderr, new RegExp(`^Could not stop process group ${commandPid}:.*still running.*\\n$`));
}));

test("a denied final signal is silent when only exited processes remain", { timeout: 60000 }, (t) => fixture(async (f) => {
  const command = await f.script("command", "");
  // Keep an exited member of the group in every listing.
  await f.stubPs(`/bin/ps "$@"\npid=$(cat '${command.pidFile}')\necho "$pid 1 $pid Z"`);
  let denied = 0;
  const { result, stderr } = await supervise(t, f, command, { deny: (_group, signal) => signal === "SIGKILL" && ++denied > 0 });
  assert.deepEqual(result, { code: 1, lost: true });
  assert.equal(denied, 1);
  assert.equal(stderr, "");
}));

test("exiting during supervision still names a group that cannot be signalled", { timeout: 60000 }, () => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  const command = await f.script("command", "");
  const supervisor = await f.script("supervisor", `const {runLeasedChild}=await import(${JSON.stringify(new URL("./lib/run-leased-child.mjs", import.meta.url).href)});
process.kill=()=>{throw Object.assign(new Error('kill EPERM'),{code:'EPERM'})};
runLeasedChild([process.execPath,${JSON.stringify(command.file)}],{env:process.env,ownsLease:()=>true,renewLease:async()=>true,heartbeatMs:60000});
setInterval(()=>{if(existsSync(${JSON.stringify(command.pidFile)}))process.exit(0)},20);`);
  const child = spawn(process.execPath, [supervisor.file], { env: f.env, stdio: ["ignore", "ignore", "pipe"] });
  f.pids.add(child.pid);
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  await bounded(new Promise((resolve) => child.once("exit", resolve)));
  const pid = await f.pid(command);
  await until(() => stderr.includes("\n"), "the diagnostic");
  assert.match(stderr, new RegExp(`^Could not stop process group ${pid}:.*still running.*\\n$`));
}));

test("a process supervising a command that cannot be stopped still exits", { timeout: 60000 }, () => fixture(async (f) => {
  await f.stubPs('exec /bin/ps "$@"');
  const command = await f.script("command", "");
  const supervisor = join(f.root, "supervisor.mjs");
  await writeFile(supervisor, `import {existsSync} from 'node:fs';import {runLeasedChild} from ${JSON.stringify(new URL("./lib/run-leased-child.mjs", import.meta.url).href)};
process.kill=()=>{throw Object.assign(new Error('kill EPERM'),{code:'EPERM'})};
const result=await runLeasedChild([process.execPath,${JSON.stringify(command.file)}],{env:process.env,ownsLease:()=>!existsSync(${JSON.stringify(command.pidFile)}),renewLease:async()=>true,heartbeatMs:60000,ownershipPollMs:20});
process.exitCode=result.lost?7:8;`);
  const child = spawn(process.execPath, [supervisor], { env: f.env, stdio: "ignore" });
  f.pids.add(child.pid);
  const exit = new Promise((resolve) => child.once("exit", resolve));
  const pid = await f.pid(command);
  assert.equal(await bounded(exit), 7);
  assert.ok(running(pid), "it must exit while the command is still running");
}));

test("a truncated listing is reported instead of being treated as complete", { timeout: 60000 }, (t) => fixture(async (f) => {
  await f.stubPs('/bin/ps "$@"\nyes "1 0 1 S" | head -c 5000000');
  const command = await f.script("command", "");
  const { result, stderr } = await supervise(t, f, command);
  assert.deepEqual(result, { code: 1, lost: true });
  assert.match(stderr, /Cannot inspect the command process tree/);
}));

for (const [name, failure] of [["fails", "exit 1"], ["times out", "exec sleep 30"]]) {
  test(`a denied final signal is reported once when the next listing ${name}`, { timeout: 60000 }, (t) => fixture(async (f) => {
    const command = await f.script("command", "");
    const listed = join(f.root, "listed");
    await f.stubPs(`if [ -e '${listed}' ]; then ${failure}; fi\n: > '${listed}'\nexec /bin/ps "$@"`);
    const { result, stderr, pid } = await supervise(t, f, command, { deny: (_group, signal) => signal === "SIGKILL", inspectionTimeoutMs: 5000 });
    assert.deepEqual(result, { code: 1, lost: true });
    assert.match(stderr, new RegExp(`^Could not confirm that process group ${pid} stopped:.*\\n$`));
  }));
}

for (const gone of [false, true]) {
  test(`a denied group missing from the listing is ${gone ? "silent once it no longer exists" : "reported while it still exists"}`, { timeout: 60000 }, (t) => fixture(async (f) => {
    const command = await f.script("command", "");
    // Some hosts hide other users' processes from a successful listing.
    const listed = join(f.root, "listed");
    await f.stubPs(`if [ -e '${listed}' ]; then echo "1 0 1 S"; exit 0; fi\n: > '${listed}'\nexec /bin/ps "$@"`);
    const { result, stderr, pid } = await supervise(t, f, command, { deny: (_group, signal) => signal === "SIGKILL" || (!gone && signal === 0) });
    assert.deepEqual(result, { code: 1, lost: true });
    if (gone) assert.equal(stderr, "");
    else assert.match(stderr, new RegExp(`^Could not confirm that process group ${pid} stopped:.*\\n$`));
  }));
}

test("a ps that misses its deadline is reported and the command's own group is stopped", { timeout: 60000 }, (t) => fixture(async (f) => {
  // Ignoring SIGTERM must not extend the deadline.
  await f.stubPs("trap '' TERM\nn=0\nwhile [ $n -lt 150 ]; do sleep 0.2; n=$((n+1)); done");
  const leaf = await f.script("leaf", ignoreTerm);
  const command = await f.script("command", `${ignoreTerm}spawn(process.execPath,[${JSON.stringify(leaf.file)}],{stdio:'ignore'});`);
  let leafPid;
  const { result, stderr, pid } = await supervise(t, f, command, {
    // Long enough for the stub to start ignoring SIGTERM first.
    inspectionTimeoutMs: 1500,
    onStop: { ready: async () => { leafPid = await f.pid(leaf); } },
  });
  assert.deepEqual(result, { code: 1, lost: true });
  assert.match(stderr, /ps did not answer within 1\.5 seconds.*own process groups may still be running/);
  await until(() => !running(pid) && !running(leafPid), "the command's group to stop");
}));

test("a slow listing never signals an unrelated process or a group led from outside the command", { timeout: 60000 }, () => fixture(async (f) => {
  const unrelated = await f.script("unrelated", "");
  const outsideLeader = await f.script("outside-leader", "");
  for (const { file } of [unrelated, outsideLeader]) spawn(process.execPath, [file], { stdio: "ignore", detached: true }).unref();
  const [unrelatedPid, leaderPid] = [await f.pid(unrelated), await f.pid(outsideLeader)];
  const command = await f.script("command", "");
  // Report a child of the command as a member of the outside leader's group.
  await f.stubPs(`sleep 2\n/bin/ps "$@"\necho "999999 $(cat '${command.pidFile}') ${leaderPid} S"`);
  const meta = await f.acquire();
  const run = await f.cli([...execArgs, process.execPath, command.file]);
  const commandPid = await f.pid(command);
  await loseLease(meta);
  const result = await run.result;
  assert.equal(result.code, 1);
  // The listing was read, so the outside group was seen and left alone.
  assert.doesNotMatch(result.stderr, /ps did not answer|Cannot inspect/);
  await until(() => !running(commandPid), "the command to stop");
  assert.ok(running(unrelatedPid), "an unrelated process must keep running");
  assert.ok(running(leaderPid), "a group led from outside the command must keep running");
}));
