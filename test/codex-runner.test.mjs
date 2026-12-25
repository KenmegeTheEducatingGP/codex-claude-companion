import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCodexWorker } from "../scripts/lib/codex-runner.mjs";
import { buildBridgeRequest } from "../scripts/lib/bridge-request.mjs";

for (const mode of ["timeout", "cancel"]) {
  test(`Codex ${mode} verifies a noncooperative child has exited before recording cleanup`, {
    skip: process.platform === "win32" && "POSIX process groups"
  }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-group-"));
    const file = name => path.join(dir, name);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const request = buildBridgeRequest({
      schemaVersion: 2, originFamily: "claude", workerFamily: "codex",
      threadId: "11111111-1111-4111-8111-111111111111", profile: "host", executor: "tmux",
      workspace: "current", workspacePath: dir, permittedRoot: dir, cwd: dir, repoRoot: dir,
      timeout: 2, resolvedRuntimeVersion: "fixture", promptFile: "prompt", acceptance: ["test"]
    });
    fs.writeFileSync(file("request"), JSON.stringify(request), { mode: 0o600 });
    fs.writeFileSync(file("prompt"), "fixture", { mode: 0o600 });
    fs.writeFileSync(file("env"), JSON.stringify({ HOME: dir, PATH: process.env.PATH }), { mode: 0o600 });
    fs.writeFileSync(file("codex"), `#!${process.execPath}
const fs = require("node:fs");
const send = value => console.log(JSON.stringify(value));
process.on("SIGTERM", () => {});
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {method,id} = JSON.parse(line);
  if (method === "initialize") send({id,result:{}});
  if (method === "thread/start") send({id,result:{thread:{id:"t"},model:"test",approvalPolicy:"never",sandbox:{type:"readOnly"}}});
  if (method === "turn/start") {
    send({id,result:{turn:{id:"turn"}}});
    require("node:child_process").spawn("/bin/sh", ["-c",
      'trap "" TERM; echo $$ > "$HOME/child"; exec /bin/sleep 15'], {stdio:"ignore"});
  }
});
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    const cancel = mode === "cancel" ? setInterval(() => {
      if (!fs.existsSync(file("child"))) return;
      clearInterval(cancel);
      fs.writeFileSync(file("cancel"), "{}", { mode: 0o600 });
    }, 20) : null;
    t.after(() => clearInterval(cancel));
    const result = await runCodexWorker({
      workerCapabilityToken: "a".repeat(43), requestFile: file("request"),
      promptFile: file("prompt"), environmentFile: file("env"), codexBinary: file("codex"),
      identityFile: file("identity"), heartbeatFile: file("heartbeat"), cancelFile: file("cancel"),
      stdoutFile: file("stdout"), stderrFile: file("stderr"), exitFile: file("exit"), timeoutGraceMs: 150
    });
    const child = Number(fs.readFileSync(file("child"), "utf8").trim());
    assert.ok(Number.isInteger(child) && child > 0);
    assert.equal(result[mode === "timeout" ? "timedOut" : "cancelled"], true);
    assert.throws(() => process.kill(child, 0), { code: "ESRCH" });
    assert.equal(JSON.parse(fs.readFileSync(file("exit"))).treeTerminated, true);
  });
}

for (const mode of ["success", "mismatch", "timeout", "cancel", "granular", "effort"])
  test(`Codex runner ${mode}`, async (t) => {
    const failure = mode === "mismatch";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-runner-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = (name) => path.join(dir, name);
    const request = {
      schemaVersion: 2,
      jobId: "ccb_01J00000000000000000000000",
      origin: {
        family: "claude",
        threadId: "00000000-0000-4000-8000-0000000000aa",
        turnId: null,
        cwd: dir,
        repoRoot: dir,
        branch: null,
        head: null,
        accountHome: null
      },
      worker: {
        family: "codex",
        provider: "openai",
        model: null,
        effort: null,
        agent: null,
        resolvedRuntimeVersion: "fixture",
        codex: {}
      },
      execution: {
        profile: "review-readonly",
        executor: "tmux",
        tmuxSession: "ccb-phase0",
        workspaceMode: "current",
        requestedWorkspacePath: dir,
        canonicalWorkspacePath: dir,
        permittedRoot: dir,
        workerSessionId: null,
        sandboxAttestation: null,
        timeoutSeconds: mode === "timeout" ? 1 : 5,
        effectiveWorkerParams: { sandbox: "read-only" }
      },
      verification: { family: "claude", profile: "host" },
      task: { promptFile: "prompt.md", acceptance: ["passes"], family: null, continuesJobId: null },
      routing: { source: "host", reason: "fixture" }
    };
    if (mode === "granular" || mode === "effort") {
      request.execution.profile = "host";
      request.execution.effectiveWorkerParams = {};
      if (mode === "effort") {
        request.worker.effort = "max";
        request.routing.source = "flag";
      }
    }
    const write = (name, value) => fs.writeFileSync(file(name), value, { mode: 0o600 });
    write("request", JSON.stringify(request));
    write("prompt", "do work");
    write("env", JSON.stringify({ PATH: process.env.PATH, HOME: dir, CODEX_HOME: dir }));
    fs.writeFileSync(
      file("codex"),
      `#!/usr/bin/env node
require('node:fs').writeFileSync('${file("pid")}',String(process.pid)); const readline=require('node:readline'); const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line); if(m.method==='initialize' && '${mode}' !== 'timeout') send({id:m.id,result:{}}); if(m.method==='thread/start') send({id:m.id,result:{thread:{id:'thread-1'},model:'fixture-model',approvalPolicy:'never',sandbox:{type:'${failure ? "dangerFullAccess" : "readOnly"}'}}}); if(m.method==='turn/start' && '${mode}' === 'cancel') { require('node:fs').writeFileSync('${file("started")}', String(process.pid)); send({id:m.id,result:{turn:{id:'turn-1'}}}); } if(m.method==='turn/interrupt') send({id:m.id,result:{}}); if(m.method==='turn/start' && '${mode}' !== 'cancel'){send({method:'item/completed',params:{threadId:'other',turnId:'turn-1',item:{type:'agentMessage',text:'wrong'}}});send({method:'item/completed',params:{threadId:'thread-1',turnId:'turn-1',item:{type:'agentMessage',text:'BRIDGE_REPORT correct'}}});send({method:'turn/completed',params:{threadId:'thread-1',turn:{id:'turn-1',status:'completed'}}});send({id:m.id,result:{turn:{id:'turn-1'}}});}});
`,
      { mode: 0o700 }
    );
    if (mode === "granular" || mode === "effort") {
      fs.writeFileSync(file("codex"), `#!${process.execPath}
const send = value => console.log(JSON.stringify(value));
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { method, params, id } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "thread/start") send({ id, result: {
    thread: { id: "thread-1" }, model: "host", reasoningEffort: "low", sandbox: { type: "readOnly" },
    approvalPolicy: { granular: { mcp_elicitations: true, rules: false, sandbox_approval: false } }
  } });
  if (method === "turn/start") {
    require("node:fs").writeFileSync(process.env.HOME + "/turn", JSON.stringify(params));
    send({ id, result: { turn: { id: "turn-1" } } });
    send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1",
      item: { type: "agentMessage", text: "BRIDGE_REPORT correct" } } });
    send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
  }
});`);
    }
    if (mode === "timeout") {
      // Record the PID before any JS startup delay. exec keeps that PID
      // and leaves initialize unanswered beyond the one-second deadline.
      fs.writeFileSync(file("codex"), '#!/bin/sh\necho "$$" > "$HOME/pid"\nexec /bin/sleep 60\n');
    }
    const spec = {
      workerCapabilityToken: "a".repeat(43),
      requestFile: file("request"),
      environmentFile: file("env"),
      promptFile: file("prompt"),
      codexBinary: file("codex"),
      identityFile: file("identity"),
      heartbeatFile: file("heartbeat"),
      exitFile: file("exit"),
      stdoutFile: file("stdout"),
      stderrFile: file("stderr"),
      extensions: []
    };
    if (mode === "cancel") {
      spec.cancelFile = file("cancel");
      const poll = setInterval(() => {
        if (fs.existsSync(file("started"))) {
          clearInterval(poll);
          write("cancel", "{}");
        }
      }, 20);
      t.after(() => clearInterval(poll));
    }
    const result = await runCodexWorker(spec);
    if (mode === "timeout" || mode === "cancel") {
      assert.equal(result.code, 1);
      assert.equal(result[mode === "timeout" ? "timedOut" : "cancelled"], true);
      assert.equal(
        JSON.parse(fs.readFileSync(file("exit"))).error,
        mode === "timeout" ? "timeout" : "cancelled"
      );
      const pid = Number(fs.readFileSync(file("pid")));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      return;
    }
    assert.equal(result.code, failure ? 1 : 0);
    if (mode === "granular" || mode === "effort") {
      const turn = JSON.parse(fs.readFileSync(file("turn")));
      assert.equal(Object.hasOwn(turn, "model"), false);
      assert.equal(turn.effort, mode === "effort" ? "max" : undefined);
      assert.equal(result.effective.effort, mode === "effort" ? "max" : "low");
      assert.equal(result.effective.approvalPolicy, "granular");
    }
    assert.equal(JSON.parse(fs.readFileSync(file("identity"))).workerSessionId, "thread-1");
    if (failure) {
      assert.match(result.error, /profile mismatch/);
      assert.equal(fs.existsSync(file("stdout")), false);
    } else {
      assert.equal(result.effective.sandbox, "read-only");
      assert.equal(JSON.parse(fs.readFileSync(file("stdout"))).result, "BRIDGE_REPORT correct");
    }
  });

test("runner records early validation failure", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-runner-error-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exitFile = path.join(dir, "exit.json");
  const result = await runCodexWorker({ exitFile });
  assert.equal(result.code, 1);
  assert.match(JSON.parse(fs.readFileSync(exitFile)).error, /invalid runner authority/);
});

for (const steerMode of ["accepted", "wrong-turn"])
  test(`authorized Claude input ${steerMode}`, async (t) => {
    const { buildBridgeRequest } = await import("../scripts/lib/bridge-request.mjs");
    const state = await import("../scripts/lib/bridge-state.mjs");
    const input = await import("../scripts/lib/bridge-input.mjs");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-steer-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const request = buildBridgeRequest({
      schemaVersion: 2,
      originFamily: "claude",
      workerFamily: "codex",
      threadId: "00000000-0000-4000-8000-0000000000aa",
      profile: "review-readonly",
      executor: "tmux",
      workspace: "current",
      workspacePath: root,
      permittedRoot: root,
      timeout: 5,
      cwd: root,
      repoRoot: root,
      resolvedRuntimeVersion: "fixture",
      promptFile: "prompt.md",
      acceptance: ["passes"]
    });
    const options = { stateRoot: path.join(root, "state") };
    const created = state.createBridgeJob(request, options);
    const jobDir = state.resolveBridgeJobDir(request.jobId, options);
    const runtime = path.join(jobDir, "runtime");
    fs.mkdirSync(runtime, { mode: 0o700 });
    const message = input.stageBridgeInput(jobDir, request.jobId, "steer this");
    state.appendBridgeCodexMessage(
      request.jobId,
      { messageId: message.messageId, text: message.content, contentSha256: message.contentSha256 },
      { ...options, brokerAuthority: state.getBridgeBrokerAuthority(request.jobId, options) }
    );
    input.commitBridgeInput(jobDir, message);
    const file = (n) => path.join(runtime, n);
    fs.writeFileSync(file("request.json"), JSON.stringify(request), { mode: 0o600 });
    fs.writeFileSync(file("env"), JSON.stringify({ PATH: process.env.PATH, HOME: root, CODEX_HOME: root }), {
      mode: 0o600
    });
    fs.writeFileSync(file("prompt"), "work", { mode: 0o600 });
    fs.writeFileSync(
      file("codex"),
      `#!/usr/bin/env node
const fs=require('node:fs'); const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line); if(m.method==='initialize')send({id:m.id,result:{}}); if(m.method==='thread/start')send({id:m.id,result:{thread:{id:'native-thread'},model:'fixture',approvalPolicy:'never',sandbox:{type:'readOnly'}}}); if(m.method==='turn/start')send({id:m.id,result:{turn:{id:'turn-1'}}}); if(m.method==='turn/steer'){fs.appendFileSync(${JSON.stringify(file("calls"))},JSON.stringify(m.params)+'\\n');send({id:m.id,result:{turnId:${JSON.stringify(steerMode === "accepted" ? "turn-1" : "wrong-turn")}}});setTimeout(()=>{send({method:'item/completed',params:{threadId:'native-thread',turnId:'turn-1',item:{type:'agentMessage',text:'done'}}});send({method:'turn/completed',params:{threadId:'native-thread',turn:{id:'turn-1',status:'completed'}}});},100);}});
`,
      { mode: 0o700 }
    );
    const spec = {
      workerCapabilityToken: created.capabilityToken,
      requestFile: file("request.json"),
      environmentFile: file("env"),
      promptFile: file("prompt"),
      codexBinary: file("codex"),
      identityFile: file("identity"),
      heartbeatFile: file("heartbeat"),
      exitFile: file("exit"),
      stdoutFile: file("stdout"),
      stderrFile: file("stderr"),
      extensions: [],
      timeoutGraceMs: 100
    };
    const result = await runCodexWorker(spec);
    if (steerMode === "wrong-turn") {
      assert.equal(result.code, 1);
      assert.match(result.error, /unexpected turn id/);
      assert.equal(
        input.readBridgeInputAck(jobDir, message.messageId, {
          expectedMessage: message,
          workerSessionId: "native-thread"
        }),
        null
      );
      assert.ok(
        fs.existsSync(path.join(input.bridgeInputPaths(jobDir).inputRoot, `steer-${message.messageId}.claim`))
      );
      fs.writeFileSync(
        file("env"),
        JSON.stringify({ PATH: process.env.PATH, HOME: root, CODEX_HOME: root }),
        { mode: 0o600 }
      );
      const retry = await runCodexWorker(spec);
      assert.match(retry.error, /ambiguous steer claim/);
      assert.equal(fs.readFileSync(file("calls"), "utf8").trim().split("\n").length, 1);
      return;
    }
    assert.equal(result.code, 0, result.error);
    const calls = fs.readFileSync(file("calls"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].threadId, "native-thread");
    assert.equal(calls[0].expectedTurnId, "turn-1");
    const ack = input.readBridgeInputAck(jobDir, message.messageId, {
      expectedMessage: message,
      workerSessionId: "native-thread"
    });
    assert.equal(ack.turnId, "turn-1");
    assert.equal(ack.schemaVersion, 2);
  });
