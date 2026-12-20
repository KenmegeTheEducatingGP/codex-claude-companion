import test from "node:test";
import assert from "node:assert/strict";
import { buildBridgeRequest } from "../scripts/lib/bridge-request.mjs";
import {
  createBridgeReceipt,
  updateBridgeWorkerReceipt,
  updateBridgeVerificationReceipt
} from "../scripts/lib/bridge-receipt.mjs";
import { deliverBridgeResult, ORIGIN_BUSY } from "../scripts/lib/bridge-delivery.mjs";

function request(originFamily) {
  return buildBridgeRequest({
    schemaVersion: 2,
    originFamily,
    workerFamily: originFamily === "codex" ? "claude" : "codex",
    threadId: originFamily === "claude" ? "00000000-0000-4000-8000-0000000000aa" : "thread-origin",
    agent: "implementer",
    profile: "host",
    executor: "tmux",
    workspace: "current",
    workspacePath: process.cwd(),
    permittedRoot: process.cwd(),
    cwd: process.cwd(),
    repoRoot: process.cwd(),
    timeout: 900,
    resolvedRuntimeVersion: "fixture",
    promptFile: "prompt.md",
    acceptance: ["tests pass"]
  });
}
const effective = {
  sandbox: null,
  approvalPolicy: null,
  permissionMode: null,
  model: "actual",
  effort: null
};
function result(req) {
  return {
    schemaVersion: 2,
    jobId: req.jobId,
    workerFamily: req.worker.family,
    status: "completed",
    summary: "done",
    filesChanged: [],
    commandsRun: [],
    testsRun: [],
    findings: [],
    blockers: [],
    plan: null,
    workerSessionId: req.worker.family === "claude" ? req.execution.workerSessionId : "worker-thread",
    exitStatus: { code: 0, signal: null },
    artifactPaths: []
  };
}
for (const family of ["codex", "claude"]) {
  test(`v2 ${family} receipt and verification preserve effective metadata`, () => {
    const req = request(family);
    const extensions = [{ name: "example", sha256: "a".repeat(64) }];
    const receipt = createBridgeReceipt(req, { extensions });
    assert.throws(() => updateBridgeWorkerReceipt(receipt, "completed"), /effective settings/);
    const done = updateBridgeWorkerReceipt(receipt, "completed", null, effective);
    const verified = updateBridgeVerificationReceipt(done, {
      state: "passed",
      verifiedAt: new Date(Date.now() + 1000).toISOString(),
      evidence: ["tests"],
      verifierFamily: req.verification.family,
      effective,
      integrity: { mutated: false }
    });
    assert.deepEqual(verified.worker.effective, effective);
    assert.deepEqual(verified.extensions, extensions);
    assert.equal(receipt.worker.effective, null);
    assert.ok(Object.isFrozen(verified.extensions[0]));
  });
  test(`v2 ${family} live waiter confirms write before acknowledgement`, async () => {
    const req = request(family);
    const receipt = updateBridgeWorkerReceipt(createBridgeReceipt(req), "completed", null, effective);
    const calls = [];
    const stateOperations = {
      claimDelivery: async () => ({ accepted: true, claimId: "claim" }),
      acknowledgeDelivery: async () => calls.push("ack")
    };
    const output = await deliverBridgeResult({
      result: result(req),
      receipt,
      origin: req.origin,
      liveOrigin: true,
      stateOperations,
      waiter: async () => {
        calls.push("write");
        return { acknowledged: true };
      }
    });
    assert.equal(output.route, "waiter");
    assert.deepEqual(calls, ["write", "ack"]);
  });
  test(`v2 ${family} live origin without waiter queues without a resume`, async () => {
    const req = request(family);
    const receipt = updateBridgeWorkerReceipt(createBridgeReceipt(req), "completed", null, effective);
    let queued;
    const stateOperations = {
      claimDelivery: async () => ({ accepted: true, claimId: "claim" }),
      acknowledgeDelivery: async () => assert.fail(),
      failDeliveryToInbox: async (_job, _claim, item) => {
        queued = item;
      }
    };
    const outcome = await deliverBridgeResult({
      result: result(req),
      receipt,
      origin: req.origin,
      liveOrigin: true,
      stateOperations,
      originAdapter: async () => assert.fail("must not resume")
    });
    assert.equal(outcome.reason, ORIGIN_BUSY);
    assert.equal(queued.error, ORIGIN_BUSY);
    assert.equal(queued.attempt, 0);
  });
}
test("v2 idle Codex resumes, idle Claude queues", async () => {
  for (const family of ["codex", "claude"]) {
    const req = request(family);
    const receipt = updateBridgeWorkerReceipt(createBridgeReceipt(req), "completed", null, effective);
    let resumed = false;
    const stateOperations = {
      claimDelivery: async () => ({ accepted: true, claimId: "claim" }),
      acknowledgeDelivery: async () => {},
      failDeliveryToInbox: async () => {}
    };
    const outcome = await deliverBridgeResult({
      result: result(req),
      receipt,
      origin: req.origin,
      liveOrigin: false,
      stateOperations,
      originAdapter: async ({ resumeThreadId }) => {
        resumed = true;
        return { acknowledged: true, threadId: resumeThreadId };
      }
    });
    assert.equal(resumed, family === "codex");
    assert.equal(outcome.state, family === "codex" ? "acknowledged" : "queued");
  }
});
