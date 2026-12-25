import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveCliRouting, resolveWorkerEnvironment } from "../scripts/lib/bridge-cli-routing.mjs";
import { workerEnvironment } from "../scripts/lib/tmux-executor.mjs";
import { handleBridgeCommand } from "../scripts/lib/bridge-cli.mjs";
import {
  appendBridgeEvent,
  getBridgeBrokerAuthority,
  readBridgeRequest,
  resolveBridgeJobDir,
  transitionBridgeJob,
  writeBridgeResult
} from "../scripts/lib/bridge-state.mjs";
import { claimDelivery, readWaiterLease } from "../scripts/lib/bridge-messaging.mjs";
import { readBridgeBrokerSpec } from "../scripts/lib/bridge-broker.mjs";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cli-v2-"));
process.env.CODEX_CLAUDE_CONFIG = path.join(base, "absent-config.json");
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
const emptyEnv = { HOME: base, PATH: process.env.PATH };
const configPath = path.join(base, "config.json");
fs.writeFileSync(
  configPath,
  JSON.stringify({
    schemaVersion: 1,
    routing: { coding: { family: "claude", model: "routed", effort: "high" } }
  })
);

test("doctor reports the host catalog on demand without starting a worker", async () => {
  const models = [{ id: "from-vendor", model: "from-vendor", isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: "custom" }] }];
  let payload;
  await handleBridgeCommand("bridge-doctor", [
    "--models", "--json", "--codex", process.execPath, "--claude", process.execPath,
    "--state-dir", path.join(base, "doctor-state")
  ], {
    discoverCodexModels: async ({ codexBinary }) => {
      assert.equal(codexBinary, fs.realpathSync(process.execPath));
      return models;
    },
    write: text => { payload = JSON.parse(text); },
    spawnDetached: () => assert.fail("doctor must not recover jobs")
  });
  assert.deepEqual(payload.codexModels, models);
  assert.equal(payload.claudeVersion, process.version);
  assert.equal(payload.codexVersion, process.version);
});

test("doctor resolves relative overrides against the current directory", async (t) => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(base);
  fs.mkdirSync("bin");
  const relative = "./bin/fixture-node";
  fs.symlinkSync(process.execPath, relative);
  let payload;
  await handleBridgeCommand("bridge-doctor", [
    "--models", "--json", "--claude", relative, "--codex", relative, "--state-dir", base
  ], {
    discoverCodexModels: async () => [],
    write: text => { payload = JSON.parse(text); }
  });
  assert.equal(payload.codexVersion, process.version);
  assert.equal(payload.claudeVersion, process.version);
});

test("a failed Codex probe preserves Claude diagnostics without exposing vendor errors", async () => {
  let payload;
  const status = await handleBridgeCommand("bridge-doctor", [
    "--models", "--json", "--claude", process.execPath, "--codex", process.execPath, "--state-dir", base
  ], {
    discoverCodexModels: async () => { throw new Error("private diagnostic"); },
    write: text => { payload = JSON.parse(text); }
  });
  assert.equal(status, 2);
  assert.equal(payload.ready, false);
  assert.equal(payload.codexModelDiscovery, "failed");
  assert.equal(payload.claudeVersion, process.version);
  assert.ok(payload.claudeCapabilities);
  assert.doesNotMatch(JSON.stringify(payload), /private diagnostic/);
});

test("overriding a route's worker family discards that family's model and effort", async () => {
  const route = await resolveCliRouting({
    config: configPath, "task-family": "coding", "origin-family": "claude", "worker-family": "codex"
  }, emptyEnv);
  assert.equal(route.workerFamily, "codex");
  assert.equal(route.model, null);
  assert.equal(route.effort, null);
});

test("same-family flags and routes fail before creating a job", async () => {
  const state = path.join(base, "same-family");
  for (const args of [
    ["--origin-family", "codex", "--worker-family", "codex"],
    ["--origin-family", "claude", "--config", configPath, "--task-family", "coding"]
  ]) {
    await assert.rejects(
      handleBridgeCommand("delegate", [...args, "--state-dir", state, "--prompt", "work"]),
      /different families/
    );
    assert.equal(fs.existsSync(state), false);
  }
});

test("routing keeps v1 by default and allows explicit flags to override config", async () => {
  assert.equal((await resolveCliRouting({}, emptyEnv)).version, 1);
  const r = await resolveCliRouting(
    {
      config: configPath,
      "origin-family": "claude",
      "worker-family": "codex",
      "task-family": "coding",
      model: "chosen"
    },
    emptyEnv
  );
  assert.equal(r.version, 2);
  assert.equal(r.workerFamily, "codex");
  assert.equal(r.model, "chosen");
  assert.equal(r.profile, "host");
  assert.equal(r.routing.source, "flag");
});

test("v2 checks the selected Codex account's efforts after routing and before state creation", async () => {
  const account = fs.mkdtempSync(path.join(base, "worker-home-"));
  const extension = path.join(base, "account.mjs");
  fs.writeFileSync(extension, `export default { apiVersion: 1, name: "account",
    selectAccount() { return { env: { CODEX_HOME: ${JSON.stringify(account)} }, label: "worker" }; }
  };`);
  const config = path.join(base, "worker-config.json");
  fs.writeFileSync(config, JSON.stringify({
    schemaVersion: 1, extensions: [extension],
    routing: { coding: { family: "codex", model: "worker-model", effort: "unavailable" } }
  }));
  const args = [
    "--config", config, "--task-family", "coding", "--origin-family", "claude",
    "--thread-id", "00000000-0000-4000-8000-000000000001", "--verify-command", '["true"]',
    "--prompt", "work", "--path", base, "--repo-root", base,
    "--claude", process.execPath, "--tmux", process.execPath, "--codex", process.execPath, "--json"
  ];
  let count = 0;
  let output;
  const deps = {
    discoverCodexModels: async ({ env, codexBinary }) => {
      count++;
      assert.equal(env.CODEX_HOME, account);
      assert.equal(codexBinary, fs.realpathSync(process.execPath));
      assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
      return [{ id: "worker-model", supportedReasoningEfforts: [{ reasoningEffort: "future-level" }] }];
    },
    write: text => { output = JSON.parse(text); },
    spawnDetached: () => 4242
  };
  const stateRoot = path.join(base, "discovery-state");
  const invoke = (root, ...extra) => handleBridgeCommand("delegate", [...args, "--state-dir", root, ...extra], deps);
  await assert.rejects(invoke(stateRoot, "--effort", "unavailable"), /does not support.*unavailable/);
  assert.equal(fs.existsSync(stateRoot), false);
  await invoke(stateRoot);
  const request = readBridgeRequest(output.jobId, { stateRoot });
  assert.equal(request.worker.effort, null);
  assert.deepEqual(request.routing.warnings, [{
    code: "effort-unsupported", model: "worker-model", effort: "unavailable", supported: ["future-level"]
  }]);
  const explicitRoot = path.join(base, "explicit-effort");
  await invoke(explicitRoot, "--effort", "future-level");
  assert.equal(readBridgeRequest(output.jobId, { stateRoot: explicitRoot }).worker.effort, "future-level");
  assert.equal(count, 3);
});

test("bad config and incompatible v1 flags fail before state creation", async () => {
  const state = path.join(base, "not-created");
  await assert.rejects(
    handleBridgeCommand("delegate", [
      "--config",
      path.join(base, "missing"),
      "--state-dir",
      state,
      "--prompt",
      "work"
    ]),
    /config/i
  );
  assert.equal(fs.existsSync(state), false);
  await assert.rejects(
    resolveCliRouting({ "schema-version": "1", "worker-family": "codex" }, emptyEnv),
    /v2 options/
  );
});

for (const [family, key] of [["codex", "CODEX_HOME"], ["claude", "CLAUDE_CONFIG_DIR"]]) {
  test(`v2 pins the ${family} worker home across recovery, including default and extension selection`, async () => {
    const request = { worker: { family } };
    const inherited = path.join(base, "inherited");
    const selected = path.join(base, "selected");
    const environment = { [key]: path.join(base, "recovery"), CLAUDE_CODE_OAUTH_TOKEN: "recovery" };
    const extension = { name: "account", hooks: {
      selectAccount: () => ({ label: "selected", env: { [key]: selected } })
    } };
    for (const [source, extensions, home] of [
      [{}, [], null], [{ [key]: inherited }, [], inherited], [{ [key]: inherited }, [extension], selected]
    ]) {
      const workerEnv = await resolveWorkerEnvironment(extensions, request, source);
      assert.deepEqual(workerEnv, { [key]: home });
      const restored = workerEnvironment({ environment, workerEnv }, family);
      assert.equal(restored[key], home ?? undefined);
      assert.equal(restored.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    }
    assert.equal(workerEnvironment({ environment }, family)[key], environment[key]);
  });
}

for (const originFamily of ["codex", "claude"]) {
  test(`delegate persists v2 ${originFamily} origin with opposite worker`, async () => {
    const stateRoot = fs.mkdtempSync(path.join(base, `state-${originFamily}-`));
    let output = "";
    await handleBridgeCommand(
      "delegate",
      [
        "--schema-version",
        "2",
        "--origin-family",
        originFamily,
        "--thread-id",
        "00000000-0000-4000-8000-000000000001",
        "--prompt",
        "work",
        "--verify-command",
        '["true"]',
        "--path",
        base,
        "--repo-root",
        base,
        "--state-dir",
        stateRoot,
        "--claude",
        process.execPath,
        "--codex",
        process.execPath,
        "--tmux",
        process.execPath,
        "--json"
      ],
      {
        write: (text) => {
          output += text;
        },
        spawnDetached: () => 4242
      }
    );
    const jobId = JSON.parse(output).jobId;
    const request = readBridgeRequest(jobId, { stateRoot });
    const spec = readBridgeBrokerSpec(
      path.join(resolveBridgeJobDir(jobId, { stateRoot }), "broker-spec.json")
    );
    assert.equal(JSON.parse(output).schemaVersion, 2);
    assert.equal(JSON.parse(output).containment, "host settings");
    assert.equal(request.schemaVersion, 2);
    assert.equal(request.origin.family, originFamily);
    assert.equal(request.worker.family, originFamily === "codex" ? "claude" : "codex");
    assert.notEqual(request.worker.family, request.verification.family);
    assert.equal(spec.schemaVersion, 2);
    assert.deepEqual(spec.extensions, []);
    assert.deepEqual(spec.workerEnv, { [request.worker.family === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: null });
    assert.equal(spec.liveOrigin, false);
    let status = "";
    await handleBridgeCommand(
      "status",
      [
        jobId,
        "--state-dir",
        stateRoot,
        "--thread-id",
        request.origin.threadId,
        "--origin-family",
        originFamily,
        "--json"
      ],
      {
        write: (text) => {
          status += text;
        },
        autoRecoveryGuarded: true
      }
    );
    const observed = JSON.parse(status);
    assert.equal(observed.jobId, jobId);
    assert.equal(observed.schemaVersion, 2);
    assert.equal(observed.workerFamily, request.worker.family);
    assert.equal(Object.hasOwn(observed, "claudeSessionId"), false);
  });
}

for (const originFamily of ["codex", "claude"]) {
  for (const inline of [true, false]) {
    test(`${inline ? "delegate --wait" : "wait"} names the ${originFamily} origin in plain text`, async () => {
      const stateRoot = fs.mkdtempSync(path.join(base, "delivery-"));
      const scope = ["--state-dir", stateRoot, "--thread-id", "00000000-0000-4000-8000-000000000001"];
      const output = [];
      let jobId;
      const deps = {
        write: (text) => output.push(text),
        discoverBrokerPid: () => null,
        spawnDetached: () => 4242,
        afterBrokerSpawn: (spawn) => {
          jobId = spawn.jobId;
          const { origin, worker } = readBridgeRequest(jobId, { stateRoot });
          const broker = { stateRoot, brokerAuthority: getBridgeBrokerAuthority(jobId, { stateRoot }) };
          // A launch failure gives the waiter a terminal result without running a vendor CLI.
          transitionBridgeJob(jobId, "failed", { error: "Launch failed" }, broker);
          writeBridgeResult(jobId, {
            schemaVersion: 2, jobId, workerFamily: worker.family, workerSessionId: null,
            status: "failed", summary: "Launch failed", plan: null, filesChanged: [],
            commandsRun: [], testsRun: [], findings: [], blockers: [], artifactPaths: [],
            exitStatus: { code: 1, signal: null }
          }, broker);
          assert.equal(claimDelivery(jobId, { origin, route: "waiter" }, broker).accepted, true);
        }
      };
      const delegated = await handleBridgeCommand("delegate", [
        ...scope, "--schema-version", "2", "--origin-family", originFamily,
        "--path", base, "--repo-root", base, "--prompt", "work", "--verify-command", '["true"]',
        "--claude", process.execPath, "--codex", process.execPath, "--tmux", process.execPath,
        ...(inline ? ["--wait"] : ["--live-origin"])
      ], deps);
      assert.equal(delegated, inline ? 3 : 0);
      if (!inline) assert.equal(await handleBridgeCommand("wait", [jobId, ...scope], deps), 3);
      assert.equal(output.at(-1).split("\n")[0], originFamily === "claude"
        ? "Bridge results delivered to this Claude session:"
        : "Bridge results delivered to this Codex thread:");
    });
  }

  for (const matches of [true, false]) {
    test(`wait ${originFamily} ${matches ? "matching" : "different"} origin ${matches ? "holds" : "does not hold"} waiter lease`, async () => {
      const stateRoot = fs.mkdtempSync(path.join(base, "wait-"));
      let output = "";
      const threadId = "00000000-0000-4000-8000-000000000001";
      await handleBridgeCommand(
        "delegate",
        [
          "--schema-version",
          "2",
          "--origin-family",
          originFamily,
          "--thread-id",
          threadId,
          "--prompt",
          "work",
          "--verify-command",
          '["true"]',
          "--path",
          base,
          "--repo-root",
          base,
          "--state-dir",
          stateRoot,
          "--claude",
          process.execPath,
          "--codex",
          process.execPath,
          "--tmux",
          process.execPath,
          "--json"
        ],
        {
          write: (text) => {
            output += text;
          },
          spawnDetached: () => 4242
        }
      );
      const jobId = JSON.parse(output).jobId;
      const spec = readBridgeBrokerSpec(
        path.join(resolveBridgeJobDir(jobId, { stateRoot }), "broker-spec.json")
      );
      let leased = false;
      const code = await handleBridgeCommand(
        "wait",
        [
          jobId,
          "--state-dir",
          stateRoot,
          "--thread-id",
          matches ? threadId : "00000000-0000-4000-8000-000000000002",
          "--origin-family",
          originFamily,
          "--json"
        ],
        {
          autoRecoveryGuarded: true,
          discoverBrokerPid: () => null,
          write: () => {},
          spawnDetached: () => {
            leased = Boolean(
              readWaiterLease(jobId, {
                stateRoot,
                brokerAuthority: getBridgeBrokerAuthority(jobId, { stateRoot })
              })?.live
            );
            appendBridgeEvent(
              jobId,
              {
                type: "question",
                deduplicationKey: "wait-question",
                payload: { questionId: "q", text: "Question?" }
              },
              { stateRoot, capabilityToken: spec.workerCapabilityToken }
            );
            return 4242;
          }
        }
      );
      assert.equal(code, 4);
      assert.equal(leased, matches);
    });
  }
}
