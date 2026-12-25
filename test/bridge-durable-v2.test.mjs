import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildBridgeRequest } from "../scripts/lib/bridge-request.mjs";
import {
  createBridgeJob,
  readBridgeEvents,
  recoverBridgeJob,
  getBridgeBrokerAuthority,
  cancelBridgeJob,
  transitionBridgeJob
} from "../scripts/lib/bridge-state.mjs";

import {
  appendCodexMessage,
  markCodexMessageApplied,
  appendClaudeMessage,
  readBridgeMessages,
  readReceipt,
  claimDelivery
} from "../scripts/lib/bridge-messaging.mjs";

test("v2 accepted event persists its schema and survives recovery in either direction", () => {
  for (const [originFamily, workerFamily] of [
    ["claude", "codex"],
    ["codex", "claude"]
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-v2-events-"));
    try {
      const request = buildBridgeRequest({
        schemaVersion: 2,
        originFamily,
        workerFamily,
        threadId: originFamily === "claude" ? "00000000-0000-4000-8000-0000000000aa" : "thread-origin",
        turnId: null,
        agent: "implementer",
        profile: "host",
        executor: "tmux",
        workspace: "current",
        workspacePath: root,
        permittedRoot: root,
        timeout: 900,
        cwd: root,
        repoRoot: root,
        branch: null,
        head: null,
        resolvedRuntimeVersion: "fixture",
        promptFile: "prompt.md",
        acceptance: ["tests pass"]
      });
      const options = { stateRoot: path.join(root, "state") };
      const created = createBridgeJob(request, options);
      const broker = { ...options, brokerAuthority: getBridgeBrokerAuthority(request.jobId, options) };
      const worker = { ...options, capabilityToken: created.capabilityToken };
      const pending = appendCodexMessage(
        request.jobId,
        { messageId: "m1", deduplicationKey: "d1", text: "hello" },
        broker
      );
      assert.equal(pending.kind, `${originFamily}_message`);
      markCodexMessageApplied(request.jobId, { messageId: "m1", deduplicationKey: "d2" }, worker);
      const ack = appendClaudeMessage(
        request.jobId,
        { messageId: "m2", deduplicationKey: "d3", text: "done", inReplyTo: "m1" },
        worker
      );
      assert.equal(ack.kind, `${workerFamily}_message`);
      assert.equal(readBridgeMessages(request.jobId, options).acknowledged.length, 1);
      assert.equal(readBridgeEvents(request.jobId, options)[0].schemaVersion, 2);
      recoverBridgeJob(request.jobId, {
        ...options,
        brokerAuthority: getBridgeBrokerAuthority(request.jobId, options)
      });
      for (const changed of [{ family: workerFamily }, { threadId: "other" }, { accountHome: root }]) {
        assert.throws(
          () =>
            claimDelivery(
              request.jobId,
              { origin: { ...request.origin, ...changed }, route: "waiter" },
              broker
            ),
          /origin mismatch/i
        );
      }
      cancelBridgeJob(request.jobId, "test", {
        ...options,
        brokerAuthority: getBridgeBrokerAuthority(request.jobId, options)
      });
      assert.equal(readBridgeEvents(request.jobId, options).at(-1).sender, originFamily);
      transitionBridgeJob(request.jobId, "cancelled", {}, broker);
      const receipt = readReceipt(request.jobId, broker);
      assert.equal(receipt.schemaVersion, 2);
      assert.equal(receipt.workerState, "cancelled");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
