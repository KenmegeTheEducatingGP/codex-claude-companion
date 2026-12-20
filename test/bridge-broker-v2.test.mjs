import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildBridgeRequest } from "../scripts/lib/bridge-request.mjs";
import { persistBridgeBrokerSpec, runBridgeBroker } from "../scripts/lib/bridge-broker.mjs";

function setup(family = "codex") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-broker-v2-"));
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
  const spec = {
    schemaVersion: 2,
    jobId: request.jobId,
    prompt: "work",
    workerCapabilityToken: "w".repeat(43),
    stateRoot: root,
    jobDir: root,
    tmuxBinary: "/bin/tmux",
    claudeBinary: "/bin/claude",
    codexBinary: "/bin/codex",
    nodeBinary: process.execPath,
    envBinary: "/usr/bin/env",
    heartbeatFile: path.join(root, "heartbeat"),
    extensions: [],
    liveOrigin: false
  };
  return { root, request, spec };
}

for (const family of ["codex", "claude"]) {
  test(`broker binds ${family} durable request and forwards executor settings`, async () => {
    const { root, request, spec } = setup(family);
    try {
      let received;
      await runBridgeBroker(spec, {
        stateApi: { readBridgeRequest: () => request },
        createRuntime: (options) => {
          received = options;
          return {
            compatibility: { ready: true },
            run: async () => ({ action: "terminal", classification: "settled" })
          };
        }
      });
      assert.equal(received.executorOptions.codexBinary, spec.codexBinary);
      assert.deepEqual(received.executorOptions.extensions, []);
      assert.equal(received.liveOrigin, false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("broker rejects mismatched durable versions and unsafe environment before launch", async () => {
  const { root, request, spec } = setup();
  try {
    await assert.rejects(
      runBridgeBroker({ ...spec, schemaVersion: 1 }, { stateApi: { readBridgeRequest: () => request } }),
      /mismatch/
    );
    assert.throws(
      () => persistBridgeBrokerSpec(path.join(root, "spec"), { ...spec, workerEnv: { PATH: "/tmp" } }),
      /workerEnv/
    );
    assert.throws(
      () => persistBridgeBrokerSpec(path.join(root, "spec"), { ...spec, schemaVersion: 3 }),
      /not supported/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 durable running dispatch survives runtime restart without relaunch", async () => {
  const { root, request } = setup("codex");
  try {
    const { createBridgeJob, getBridgeJob } = await import("../scripts/lib/bridge-state.mjs");
    const { createBridgeRuntime } = await import("../scripts/lib/bridge-runtime.mjs");
    const stateOptions = { stateRoot: path.join(root, "state") };
    createBridgeJob(request, stateOptions);
    const identity = {
      executor: "tmux",
      tmuxSession: request.execution.tmuxSession,
      paneId: "%7",
      panePid: 700,
      workerPid: 701,
      claudeSessionId: request.jobId,
      origin: request.origin,
      recordedAt: new Date().toISOString()
    };
    let launches = 0;
    const executorApi = {
      async launchTmuxClaudeWorker() {
        launches += 1;
        return identity;
      },
      async discover() {
        return [identity];
      },
      async cancel() {},
      async inspectProcess() {
        return { classification: "live" };
      }
    };
    const liveDrains = [];
    const options = {
      stateOptions,
      executorApi,
      liveOrigin: true,
      inboxDrainFn: async (input) => { liveDrains.push(input.liveOrigin); },
      verificationDependencies: {
        captureWorkspace: async () => ({ entries: [] }),
        runRepositoryChecks: async () => ({}),
        runCodexReview: async () => ({}),
        persistVerification: async () => {}
      }
    };
    const first = await createBridgeRuntime(options).run({
      jobId: request.jobId,
      prompt: "work",
      ownerId: "first"
    });
    assert.equal(first.action, "monitoring");
    assert.equal(getBridgeJob(request.jobId, stateOptions).dispatch.claudeSessionId, request.jobId);
    const recovered = await createBridgeRuntime(options).run({
      jobId: request.jobId,
      prompt: "work",
      ownerId: "restart"
    });
    assert.equal(recovered.action, "monitoring");
    assert.equal(launches, 1);
    assert.deepEqual(liveDrains, [true, true]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 extension drift and model denial stop before runtime creation", async () => {
  const { root, request, spec } = setup();
  try {
    const { loadBridgeExtensions, recordBridgeExtensions } =
      await import("../scripts/lib/bridge-extensions.mjs");
    const file = path.join(root, "extension.mjs");
    fs.writeFileSync(file, `export default { apiVersion: 1, name: "policy" };`);
    const recorded = recordBridgeExtensions(await loadBridgeExtensions([file]));
    fs.writeFileSync(file, `export default { apiVersion: 1, name: "policy", observe() {} };`);
    const opts = {
      stateApi: { readBridgeRequest: () => request },
      createRuntime: () => {
        throw new Error("unexpected runtime");
      }
    };
    await assert.rejects(runBridgeBroker({ ...spec, extensions: recorded }, opts), /drift/);
    fs.writeFileSync(
      file,
      `export default { apiVersion: 1, name: "policy", validateResolvedModel() { return { ok: false, reason: "denied" }; } };`
    );
    const denied = recordBridgeExtensions(await loadBridgeExtensions([file]));
    await assert.rejects(runBridgeBroker({ ...spec, extensions: denied }, opts), /model rejected: denied/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
