import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspectBrokerProcessIdentity } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";

const runner = fileURLToPath(new URL("../scripts/run-tests.mjs", import.meta.url));

// A probe suite that leaves a temporary directory behind on purpose and reports the temp root it saw.
function probeSuite(t, extraAssertion = "") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-fixture-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, "probe.test.mjs"), `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("probe", () => {
  fs.mkdtempSync(path.join(os.tmpdir(), "left-behind-"));
  fs.writeFileSync(process.env.RUN_TESTS_REPORT, os.tmpdir());
  ${extraAssertion}
});
`);
  return { directory, report: path.join(directory, "report.txt") };
}

// Drop the parent runner's NODE_TEST_CONTEXT: with it, the nested `node --test` treats itself as a
// recursive call and skips every file, which is not what `npm test` sees.
function runnerEnv(report, overrides = {}) {
  const { NODE_TEST_CONTEXT: _parentContext, ...env } = process.env;
  return { ...env, RUN_TESTS_REPORT: report, ...overrides };
}

function run(args, { cwd, report, env = {} }) {
  return spawnSync(process.execPath, [runner, ...args], { cwd, encoding: "utf8", env: runnerEnv(report, env) });
}

async function waitFor(condition, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// One-letter process state ("R", "S", "Z", ...), or "" when it cannot be read.
function processState(pid) {
  try {
    // /proc/<pid>/stat is "pid (comm) S ...", and comm may itself contain ") ", so read after the last ")".
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.charAt(stat.lastIndexOf(")") + 2);
  } catch {
    const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim().charAt(0) : "";
  }
}

// An exited process that its new parent has not reaped yet (a zombie, e.g. under a container init that
// does not reap orphans) still answers kill(pid, 0), but it is not running. An unreadable state counts
// as running, so the check can only err towards failing.
function isRunning(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return processState(pid) !== "Z";
}

for (const [target, signal] of [
  ["test file", "SIGKILL"], ["node --test", "SIGHUP"],
  ["run-tests", "SIGTERM"], ["run-tests", "SIGINT"], ["run-tests", "SIGHUP"]
]) {
  const wrapped = target === "run-tests";
  test(`interrupted ${target} (${signal}) leaves no detached broker or app-server`, {
    skip: process.platform === "win32" ? "POSIX process signals" : false
  }, async t => {
    const fixture = fileURLToPath(new URL("../tests/fixtures/interrupt-broker.mjs", import.meta.url));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "br-"));
    const report = path.join(dir, "ready.json");
    const child = spawn(process.execPath, [wrapped ? runner : "--test", fixture], {
      cwd: dir,
      env: runnerEnv(report, { TMPDIR: dir, TMP: dir, TEMP: dir }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    let probe;
    t.after(async () => {
      if (!exited()) child.kill("SIGKILL");
      // Even when the regression fails, only reap the exact fixture group.
      if (probe?.session && inspectBrokerProcessIdentity(probe.session, probe.repo).exact) {
        process.kill(-probe.session.pid, "SIGTERM");
        await waitFor(() => !isRunning(probe.session.pid) && !isRunning(probe.server), "fixture cleanup");
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await waitFor(() => fs.existsSync(report) || exited(), "broker fixture startup");
    assert.ok(fs.existsSync(report), output);
    probe = JSON.parse(fs.readFileSync(report, "utf8"));
    assert.ok(probe.session, output);
    for (const pid of [probe.owner, probe.session.pid, probe.server]) {
      assert.ok(Number.isInteger(pid) && pid > 1 && pid !== process.pid);
    }
    assert.equal(probe.parent, probe.session.pid);
    assert.ok(inspectBrokerProcessIdentity(probe.session, probe.repo).exact);
    assert.ok(isRunning(probe.server));
    if (target === "test file") process.kill(probe.owner, signal); // No exit handlers can run.
    else child.kill(signal);
    await waitFor(exited, "interrupted test runner");
    assert.notEqual(child.exitCode, 0, output);
    await waitFor(() => !isRunning(probe.owner) && !isRunning(probe.session.pid) &&
      !isRunning(probe.server), "test owner, broker and fake app-server to exit", 5000);
    if (wrapped) assert.equal(fs.existsSync(path.dirname(probe.repo)), false);
  });
}

test("run-tests lets node --test discover the suite and removes the private temporary root", (t) => {
  const { directory, report } = probeSuite(t);
  const result = run([], { cwd: directory, report });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  const temporaryRoot = fs.readFileSync(report, "utf8");
  assert.equal(path.dirname(temporaryRoot), os.tmpdir());
  assert.match(path.basename(temporaryRoot), /^cct-/);
  assert.equal(fs.existsSync(temporaryRoot), false, "the per-run temporary root must be removed");
});

test("run-tests propagates a failing suite and still removes the private temporary root", (t) => {
  const { directory, report } = probeSuite(t, 'throw new Error("expected probe failure");');
  const result = run([path.join(directory, "probe.test.mjs")], { cwd: directory, report });

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /expected probe failure/);
  const temporaryRoot = fs.readFileSync(report, "utf8");
  assert.equal(fs.existsSync(temporaryRoot), false, "the per-run temporary root must be removed");
});

test("run-tests exports an absolute temporary root when TMPDIR is relative", (t) => {
  const { directory, report } = probeSuite(t);
  fs.mkdirSync(path.join(directory, "relative-tmp"));
  const result = run([path.join(directory, "probe.test.mjs")], {
    cwd: directory,
    report,
    env: { TMPDIR: "relative-tmp", TMP: "relative-tmp", TEMP: "relative-tmp" }
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  const temporaryRoot = fs.readFileSync(report, "utf8");
  assert.ok(path.isAbsolute(temporaryRoot), `temporary root must be absolute: ${temporaryRoot}`);
  assert.equal(path.dirname(temporaryRoot), path.join(fs.realpathSync(directory), "relative-tmp"));
  assert.equal(fs.existsSync(temporaryRoot), false, "the per-run temporary root must be removed");
});

test("run-tests fails a passing run when it cannot remove the private temporary root", {
  skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs POSIX permissions and a non-root user" : false
}, (t) => {
  const { directory, report } = probeSuite(t, `
  const locked = path.join(os.tmpdir(), "locked");
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, "file"), "x");
  fs.chmodSync(locked, 0o500);`);
  // This assertion consumes TAP; select it explicitly across Node versions.
  const result = run(["--test-reporter=tap", path.join(directory, "probe.test.mjs")], { cwd: directory, report });
  const temporaryRoot = fs.readFileSync(report, "utf8");
  t.after(() => {
    fs.chmodSync(path.join(temporaryRoot, "locked"), 0o700);
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  });

  assert.match(result.stdout, /# pass 1/);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /could not remove temporary root/);
});

test("run-tests forwards SIGTERM, ends the suite, removes the root, and does not report success", {
  skip: process.platform === "win32" ? "POSIX signals" : false
}, async (t) => {
  const { directory, report } = probeSuite(t, `
  fs.writeFileSync(process.env.RUN_TESTS_REPORT + ".pid", String(process.pid));
  setInterval(() => {}, 1000);`);
  const child = spawn(process.execPath, [runner, path.join(directory, "probe.test.mjs")], {
    cwd: directory,
    env: runnerEnv(report),
    stdio: "ignore"
  });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  let probePid = null;
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (probePid !== null && isRunning(probePid)) process.kill(probePid, "SIGKILL");
  });

  await waitFor(() => fs.existsSync(`${report}.pid`), "the probe to start");
  const temporaryRoot = fs.readFileSync(report, "utf8");
  probePid = Number(fs.readFileSync(`${report}.pid`, "utf8"));
  child.kill("SIGTERM");
  // Bounded, so a runner that ignores SIGTERM fails this test instead of hanging it.
  let deadline;
  const { code, signal } = await Promise.race([
    exited,
    new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("the runner did not exit within 15 s of SIGTERM")), 15_000);
    })
  ]).finally(() => clearTimeout(deadline));

  assert.ok(signal === "SIGTERM" || (code !== null && code !== 0), `interrupted run reported code ${code}, signal ${signal}`);
  assert.equal(fs.existsSync(temporaryRoot), false, "the per-run temporary root must be removed");
  await waitFor(() => !isRunning(probePid), "the interrupted suite's test process to exit");
});
