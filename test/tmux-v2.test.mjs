import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildBridgeRequest } from "../scripts/lib/bridge-request.mjs";
import { cancelTmuxClaudeWorker, launchTmuxClaudeWorker, inspectProcess, isZombieOnlyGroup } from "../scripts/lib/tmux-executor.mjs";

for (const family of ["claude", "codex"]) {
  test(`v2 ${family} dispatch binds its runner and short-lived exit`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccb-tmux-v2-"));
    try {
      const request = buildBridgeRequest({
        schemaVersion: 2,
        originFamily: family === "codex" ? "claude" : "codex",
        workerFamily: family,
        threadId: "11111111-1111-4111-8111-111111111111",
        model: "fixture",
        effort: "high",
        profile: "host",
        executor: "tmux",
        workspace: "current",
        workspacePath: root,
        permittedRoot: root,
        timeout: 30,
        cwd: root,
        repoRoot: root,
        resolvedRuntimeVersion: "fixture",
        promptFile: "prompt.txt",
        acceptance: ["tests pass"]
      });
      const key = request.execution.claudeSessionId ?? request.execution.workerSessionId ?? request.jobId;
      const homeKey = family === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
      const extensions = [{ name: "fixture", path: "/tmp/fixture", sha256: "a".repeat(64) }];
      const runCommand = (_binary, args) => {
        if (args[0] === "has-session") return { status: 1, stdout: "", stderr: "" };
        if (args[0] === "new-session") {
          const spec = JSON.parse(fs.readFileSync(path.join(root, "runtime", "runner-spec.json")));
          assert.equal(spec[`${family}Binary`], fs.realpathSync(process.execPath));
          assert.deepEqual(spec.extensions, extensions);
          assert.equal(JSON.parse(fs.readFileSync(spec.environmentFile))[homeKey], root);
          const identity = {
            workerPid: 4242,
            claudeSessionId: key,
            permissionVerification: "verified",
            requestedPermissionMode: "default",
            effectivePermissionMode: "default"
          };
          fs.writeFileSync(spec.identityFile, JSON.stringify(identity));
          fs.writeFileSync(
            spec.exitFile,
            JSON.stringify({
              workerPid: 4242,
              claudeSessionId: key,
              workerSessionId: family === "codex" ? "native-thread" : key,
              code: 0
            })
          );
          assert.equal(args[args.indexOf("-F") + 1], "#{session_name}_#{pane_id}_#{pane_pid}");
          return { status: 0, stdout: `${request.execution.tmuxSession}_%3_4242\n`, stderr: "" };
        }
        if (args[0] === "display-message") return { status: 1, stdout: "", stderr: "missing" };
        throw new Error(`unexpected command ${args[0]}`);
      };
      const launch = await launchTmuxClaudeWorker({
        request,
        prompt: "work",
        jobDir: root,
        workerCapabilityToken: "w".repeat(43),
        tmuxBinary: process.execPath,
        claudeBinary: process.execPath,
        codexBinary: process.execPath,
        runnerPath: process.execPath,
        workerEnv: { [homeKey]: root },
        environment: {},
        extensions,
        runCommand,
        stateOperations: { recordDispatch: async () => {} }
      });
      assert.equal(launch.claudeSessionId, key);
      const outcome = await inspectProcess(launch, {
        tmuxBinary: process.execPath,
        runCommand,
        exitArtifactGraceMs: 0
      });
      assert.equal(outcome.classification, "dead");
      assert.equal(outcome.exit.workerSessionId, family === "codex" ? "native-thread" : key);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("Codex inspection requires the recorded app-server to remain a direct child", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccb-inspect-codex-"));
  try {
    fs.mkdirSync(path.join(root, "runtime"));
    const jobId = "ccb_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const identity = { jobId, executor: "tmux", tmuxSession: `ccb-${jobId.slice(4)}`,
      paneId: "%3", panePid: 4242, workerPid: 4242, claudeSessionId: jobId };
    fs.writeFileSync(path.join(root, "runtime", "identity.json"), JSON.stringify({
      workerPid: 4242, claudeSessionId: jobId, codexPid: 5252
    }));
    const options = { jobDir: root, tmuxBinary: process.execPath, exitArtifactGraceMs: 0,
      runCommand: () => ({ status: 0, stdout: `${identity.tmuxSession}\t%3\t4242`, stderr: "" }) };
    assert.equal((await inspectProcess(identity, { ...options, parentPid: () => 4242 })).classification, "live");
    assert.equal((await inspectProcess(identity, { ...options, parentPid: () => 1 })).classification, "stale");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Codex inspection waits through the production TERM grace for an attributed timeout", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccb-codex-cleanup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  fs.mkdirSync(runtime);
  const jobId = "ccb_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const identity = { jobId, executor: "tmux", tmuxSession: `ccb-${jobId.slice(4)}`,
    paneId: "%3", panePid: 4242, workerPid: 4242, claudeSessionId: jobId };
  const owner = { workerPid: identity.workerPid, claudeSessionId: jobId };
  fs.writeFileSync(path.join(runtime, "identity.json"), JSON.stringify({ ...owner, codexPid: 5252 }));
  const timer = setTimeout(() => {
    fs.writeFileSync(path.join(runtime, "exit.json"), JSON.stringify({
      ...owner, timedOut: true, treeTerminated: true, error: "timeout"
    }));
  }, 2100);
  t.after(() => clearTimeout(timer));
  const outcome = await inspectProcess(identity, {
    jobDir: root, tmuxBinary: process.execPath, parentPid: () => null,
    runCommand: () => ({ status: 0, stdout: `${identity.tmuxSession}\t%3\t4242`, stderr: "" })
  });
  assert.equal(outcome.classification, "dead");
  assert.equal(outcome.exit.timedOut, true);
});

test("only a positively identified all-zombie process group can be treated as stopped", () => {
  assert.equal(isZombieOnlyGroup(42, "  142 S\n 42 Z\n 42 Z+\n"), true);
  assert.equal(isZombieOnlyGroup(42, "42 Zsl\n42 Ssl\n"), false);
  assert.equal(isZombieOnlyGroup(42, "42 Zsl\n"), false);
  for (const state of ["R", "S", "T", "D", "?", ""]) {
    assert.equal(isZombieOnlyGroup(42, `42 Z\n42 ${state}\n`), false);
  }
  assert.equal(isZombieOnlyGroup(42, "142 Z\n"), false);
  assert.equal(isZombieOnlyGroup(42, ""), false);
});

test("Codex cancellation accepts only an attributed cancellation with verified tree cleanup", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccb-cancel-codex-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const jobId = "ccb_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  for (const [treeTerminated, pid, success] of [[false, 404, false], [true, 405, false], [true, 404, true]]) {
    const cancelFile = path.join(root, `cancel-${treeTerminated}-${pid}`);
    const exitFile = path.join(root, "exit.json");
    const launch = {
      jobId, tmuxSession: `ccb-${jobId.slice(4)}`, workerPid: 404,
      claudeSessionId: jobId, artifacts: { cancelFile, exitFile }
    };
    let confirmed = false;
    const options = {
      tmuxBinary: process.execPath,
      runCommand: () => ({ status: fs.existsSync(cancelFile) ? 1 : 0 }),
      stateOperations: {
        requestCancellation: async () => fs.writeFileSync(exitFile, JSON.stringify({
          cancelled: true, workerPid: pid, claudeSessionId: jobId, workerSessionId: "thread",
          treeTerminated, error: "cancelled"
        }), { mode: 0o600 }),
        confirmCancellation: async () => { confirmed = true; }
      }
    };
    const pending = cancelTmuxClaudeWorker(launch, "cancel fixture", options);
    if (success) await pending;
    else await assert.rejects(pending, /cleanup/);
    assert.equal(confirmed, success);
  }
});
