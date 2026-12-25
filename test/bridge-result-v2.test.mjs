import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
test("v2 result schema requires workers to report permission-only edits", () => {
  const schema = JSON.parse(readFileSync(new URL("../schemas/bridge-result.schema.json", import.meta.url), "utf8"));
  assert.match(schema.$defs.v2.properties.filesChanged.description, /permission-only changes/);
  assert.match(schema.$defs.v2.properties.filesChanged.description, /net changes/i);
  assert.match(schema.$defs.v2.properties.filesChanged.description, /untracked files that Git ignores/i);
});

for (const family of ["claude", "codex"]) {
  test(`v2 ${family} prompt includes permission-only edits in filesChanged`, () => {
    const prompt = buildBridgeWorkerPrompt({ request: request(family), userPrompt: "Make check.sh executable." });
    assert.match(prompt, /filesChanged must include.*workspace-relative.*permissions/);
    assert.match(prompt, /permission-only changes.*chmod \+x/);
    assert.match(prompt, /net changes/i);
    assert.match(prompt, /tracked files and non-ignored untracked files/i);
    assert.match(prompt, /untracked files that Git ignores.*summary/i);
    assert.doesNotMatch(prompt, /only workspace-relative paths whose contents, type, or existence/);
  });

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


test("Claude model hook gates task input on correlated attestation and decision", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { runClaudeWorker } = await import("../scripts/lib/claude-runner.mjs");
  const { loadBridgeExtensions, recordBridgeExtensions } = await import("../scripts/lib/bridge-extensions.mjs");
  for (const scenario of ["approve", "deny", "wrong", "wrong-model", "missing", "no-init", "control"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-gate-"));
    try {
      const r = structuredClone(request("claude"));
      r.execution.timeoutSeconds = 3;
      const job = path.join(root, "jobs", r.jobId);
      const runtime = path.join(job, "runtime");
      fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
      const file = (name) => path.join(runtime, name);
      fs.writeFileSync(file("request.json"), JSON.stringify(r), { mode: 0o600 });
      fs.writeFileSync(file("prompt"), "PRIVATE TASK", { mode: 0o600 });
      fs.writeFileSync(file("env"), JSON.stringify({ PATH: process.env.PATH, HOME: root }), { mode: 0o600 });
      const marker = file("received.log");
      const extension = file("policy.mjs");
      fs.writeFileSync(extension, `export default { apiVersion: 1, name: "policy", async validateResolvedModel({model}) { await new Promise(r => setTimeout(r, 250)); return ${scenario === "deny" ? '{ok:false,reason:"denied"}' : 'model === "allowed" ? {ok:true} : {ok:false,reason:"wrong model"}'}; } };`);
      const recorded = recordBridgeExtensions(await loadBridgeExtensions([extension]));
      const fake = file("claude.mjs");
      fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline';
const rl=readline.createInterface({input:process.stdin});
rl.on('line', line => { const v=JSON.parse(line); if(v.type==='control_request' && ${scenario !== "no-init"}) { console.log(JSON.stringify({type:'system',subtype:'init',session_id:${JSON.stringify(scenario === "wrong" ? "wrong" : r.execution.workerSessionId)},${scenario === "missing" ? '' : (scenario === "wrong-model" ? 'model:"other",' : 'model:"allowed",')} permissionMode:'default'})); } else if(v.type !== 'control_request') { fs.appendFileSync(${JSON.stringify(marker)}, line+'\\n'); console.log(JSON.stringify({type:'result',session_id:${JSON.stringify(r.execution.workerSessionId)}})); } });
` , { mode: 0o755 });
      const spec = { requestFile:file("request.json"), promptFile:file("prompt"), environmentFile:file("env"), claudeBinary:fake, stdoutFile:file("out"), stderrFile:file("err"), identityFile:file("identity"), heartbeatFile:file("heartbeat"), exitFile:file("exit"), workerCapabilityToken:"a".repeat(43), extensions:recorded, modelGateTimeoutMs:1000, timeoutGraceMs:100 };
      if (scenario === "control") {
        fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline';
readline.createInterface({input:process.stdin}).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    const response = msg.request.subtype === "initialize"
      ? { current_permission_mode: "manual" }
      : { applied: { model: "allowed", effort: "high" }, sources: ["private-control-data"] };
    console.log(JSON.stringify({type:"control_response",response:{subtype:"success",request_id:msg.request_id,response}}));
  } else {
    fs.appendFileSync(${JSON.stringify(marker)}, line+'\\n');
    console.log(JSON.stringify({type:'result',session_id:${JSON.stringify(r.execution.workerSessionId)}}));
  }
});`);
      }
      const running = runClaudeWorker(spec);
      await new Promise(resolve => setTimeout(resolve, 180));
      assert.equal(fs.existsSync(marker), false, `${scenario} leaked input before approval`);
      const result = await running;
      const receipt = JSON.parse(fs.readFileSync(spec.exitFile));
      assert.equal(receipt.code, result.code);
      if (scenario === "approve" || scenario === "control") {
        assert.equal(result.error, null);
        assert.match(fs.readFileSync(marker, "utf8"), /PRIVATE TASK/);
        if (scenario === "control") {
          assert.equal(result.effective.effort, "high");
          assert.doesNotMatch(fs.readFileSync(file("out"), "utf8"), /private-control-data/);
        }
      } else {
        assert.ok(result.error, scenario);
        assert.equal(fs.existsSync(marker), false, scenario);
        assert.ok(result.signal || result.code !== 0);
      }
    } finally { fs.rmSync(root, {recursive:true, force:true}); }
  }
});
