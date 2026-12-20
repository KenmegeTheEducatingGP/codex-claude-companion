import test from "node:test";
import assert from "node:assert/strict";
import { buildBridgeRequest } from "../scripts/lib/bridge-request.mjs";
import {
  buildBridgeWorkerPrompt,
  normalizeClaudeWorkerResult,
  BRIDGE_RESULT_MARKER
} from "../scripts/lib/bridge-worker-protocol.mjs";
import { buildClaudeRunnerArgs } from "../scripts/lib/claude-runner.mjs";

function request(workerFamily) {
  const originFamily = workerFamily === "claude" ? "codex" : "claude";
  return buildBridgeRequest({
    schemaVersion: 2,
    originFamily,
    workerFamily,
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
const report = {
  summary: "done",
  filesChanged: [],
  commandsRun: [],
  testsRun: [],
  findings: [],
  blockers: []
};
for (const family of ["claude", "codex"]) {
  test(`v2 ${family} binds terminal identity and fails malformed reports`, () => {
    const r = request(family);
    const id = family === "claude" ? r.execution.workerSessionId : "thread-actual";
    const exit = { code: 0, workerSessionId: id };
    const stream = (result) => JSON.stringify({ type: "result", session_id: id, result, is_error: false });
    assert.match(buildBridgeWorkerPrompt({ request: r, userPrompt: "work" }), /Required final response/);
    const normalize = (value) =>
      normalizeClaudeWorkerResult({ request: r, stdout: stream(value), exit, artifactPaths: [] });
    assert.equal(normalize(`${BRIDGE_RESULT_MARKER}\n${JSON.stringify(report)}`).status, "completed");
    assert.equal(normalize(`${BRIDGE_RESULT_MARKER}\n{}`).status, "failed");
    assert.throws(
      () =>
        normalizeClaudeWorkerResult({
          request: r,
          stdout: JSON.stringify({ type: "result", session_id: "wrong" }),
          exit,
          artifactPaths: []
        }),
      /identity mismatch/
    );
  });
}
test("v2 host inherits model and permissions", () => {
  const args = buildClaudeRunnerArgs(request("claude"));
  assert.ok(!args.includes("--model"));
  assert.ok(!args.includes("--permission-mode"));
});
