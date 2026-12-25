import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const cli = fileURLToPath(new URL("../scripts/claude-review-companion.mjs", import.meta.url));
const tmux = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout?.trim();
const report =
  "CODEX_CLAUDE_BRIDGE_RESULT_V1\n" +
  JSON.stringify({
    summary: "fixture completed",
    filesChanged: [],
    commandsRun: [],
    testsRun: [],
    findings: [],
    blockers: []
  });
const review = JSON.stringify({ passed: true, evidence: ["independent fixture review"], findings: [] });

for (const [origin, wait, sessionKey, deny] of [
  ["claude", true, undefined, true],
  ["codex", true],
  ["claude", true],
  ["claude", false],
  ["claude", false, "CODEX_COMPANION_SESSION_ID"],
  ["claude", false, "CLAUDE_CODE_SESSION_ID"]
]) {
  test(
    deny ? "denied Codex launch fails durably and releases the workspace" :
      `detached v2 ${origin} origin delivers verified result via ${wait ? "waiter" : "inbox"} (${sessionKey ?? "explicit"})`,
    { skip: !tmux ? "tmux is not installed" : false, timeout: 90000 },
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-e2e-"));
      const repo = path.join(root, "repo");
      const home = path.join(root, "home");
      const state = path.join(root, "state");
      fs.mkdirSync(repo);
      fs.mkdirSync(home);
      const socket = `bridge-e2e-${process.pid}-${origin}`;
      const run = (bin, args, options = {}) => spawnSync(bin, args, { encoding: "utf8", ...options });
      t.after(() => {
        run(tmux, ["-L", socket, "kill-server"]);
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      });
      const env = {
        HOME: home,
        PATH: process.env.PATH,
        USER: process.env.USER,
        LOGNAME: process.env.LOGNAME,
        TMPDIR: root,
        CODEX_HOME: path.join(home, "codex"),
        CLAUDE_CONFIG_DIR: path.join(home, "claude")
      };
      fs.mkdirSync(env.CODEX_HOME);
      fs.mkdirSync(env.CLAUDE_CONFIG_DIR);
      for (const args of [
        ["init", "-q", repo],
        ["-C", repo, "config", "user.email", "fixture@example.invalid"],
        ["-C", repo, "config", "user.name", "Fixture"],
        ["-C", repo, "commit", "--allow-empty", "-qm", "fixture"]
      ]) {
        const p = run("/usr/bin/git", args, { env });
        assert.equal(p.status, 0, p.stderr);
      }
      const config = path.join(root, "config.json");
      const policy = path.join(root, "deny.mjs");
      if (deny) fs.writeFileSync(policy, `export default {apiVersion:1,name:"deny",
        validateResolvedModel({phase}) {return {ok: phase !== "launch", reason: "fixture denial"}}};`);
      fs.writeFileSync(config, JSON.stringify({ schemaVersion: 1, routing: {}, extensions: deny ? [policy] : [] }));
      const executable = (name, body) => {
        const p = path.join(root, name);
        fs.writeFileSync(p, `#!${process.execPath}\n${body}`, { mode: 0o700 });
        return p;
      };
      const tmuxWrapper = executable(
        "tmux",
        `const r=require('child_process').spawnSync(${JSON.stringify(tmux)}, ['-L', ${JSON.stringify(socket)}, ...process.argv.slice(2)], {stdio:'inherit'}); process.exitCode = r.status ?? 1;`
      );
      const codex = executable(
        "codex",
        `
const fs=require('fs'), a=process.argv.slice(2), send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
if(a.includes('--version')) { console.log('fixture 1'); process.exit(0); }
if(a[0]==='exec') { fs.writeFileSync(a[a.indexOf('--output-last-message')+1], ${JSON.stringify(review)}); process.exit(0); }
if(a[0]!=='app-server') process.exit(2);
require('readline').createInterface({input:process.stdin}).on('line', l=>{const m=JSON.parse(l); if(m.method==='initialize') send({id:m.id,result:{}}); if(m.method==='thread/start') send({id:m.id,result:{thread:{id:'fixture-thread'},model:'fixture',approvalPolicy:'never',sandbox:{type:'dangerFullAccess'}}}); if(m.method==='turn/start'){ send({id:m.id,result:{turn:{id:'fixture-turn'}}}); setTimeout(()=>{ send({method:'item/completed',params:{threadId:'fixture-thread',turnId:'fixture-turn',item:{type:'agentMessage',text:${JSON.stringify(report)}}}}); send({method:'turn/completed',params:{threadId:'fixture-thread',turn:{id:'fixture-turn',status:'completed'}}}); }, 1500); }});`
      );
      const claude = executable(
        "claude",
        `
const a=process.argv.slice(2), send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
if(a.includes('--version')) { console.log('fixture 1'); process.exit(0); }
if(a.includes('json') && !a.includes('stream-json')) { send({result:${JSON.stringify(review)},is_error:false}); process.exit(0); }
const id=a[a.indexOf('--session-id')+1]; send({type:'system',subtype:'init',session_id:id,permissionMode:'default',model:'fixture'});
require('readline').createInterface({input:process.stdin}).once('line',()=>send({type:'result',subtype:'success',session_id:id,result:${JSON.stringify(report)},is_error:false}));`
      );
      const worker = origin === "codex" ? "claude" : "codex";
      const session = "11111111-1111-4111-8111-111111111111";
      if (sessionKey) env[sessionKey] = session;
      const args = [
        cli,
        "delegate",
        "--schema-version",
        "2",
        "--origin-family",
        origin,
        "--worker-family",
        worker,
        ...(sessionKey ? [] : ["--thread-id", session]),
        "--profile",
        "host",
        "--live-origin",
        ...(wait ? ["--wait"] : []),
        "--json",
        "--config",
        config,
        "--path",
        repo,
        "--repo-root",
        repo,
        "--permitted-root",
        repo,
        "--state-dir",
        state,
        "--claude",
        claude,
        "--codex",
        codex,
        "--tmux",
        tmuxWrapper,
        "--timeout",
        "20",
        "--interval",
        "100",
        "--verify-command",
        JSON.stringify([process.execPath, "-e", "process.exit(0)"]),
        "--prompt",
        "Complete the fixture task"
      ];
      const result = run(process.execPath, args, { env, cwd: repo, timeout: 35000 });
      const jobs = path.join(state, "jobs");
      const jobId = fs.existsSync(jobs) ? fs.readdirSync(jobs)[0] : null;
      const diagnostics = jobId
        ? [
            "broker-heartbeat.json",
            "broker.log",
            "state.json",
            "receipt.json",
            "runtime/exit.json",
            "runtime/stderr.log"
          ]
            .map((name) => {
              const file = path.join(jobs, jobId, name);
              return fs.existsSync(file) ? `${name}: ${fs.readFileSync(file, "utf8")}` : `${name}: absent`;
            })
            .join("\n")
        : "no job created";
      assert.equal(
        result.status,
        deny ? 3 : 0,
        `delegate failed: ${result.error ?? ""}\n${result.stderr}\n${result.stdout}\n${diagnostics}`
      );
      assert.ok(jobId, "delegate must create a durable job");
      const job = path.join(state, "jobs", jobId);
      // The waiter acknowledges before the detached broker's final read.
      // Leave its files intact until it has observed the acknowledgement.
      const brokerPid = wait
        ? JSON.parse(fs.readFileSync(path.join(job, "broker-heartbeat.json"))).brokerPid
        : JSON.parse(result.stdout).brokerPid;
      assert.ok(Number.isInteger(brokerPid) && brokerPid > 0);
      const deadline = Date.now() + 30000;
      while (true) {
        try {
          process.kill(brokerPid, 0);
        } catch (error) {
          if (error.code === "ESRCH") break;
          throw error;
        }
        assert.ok(Date.now() < deadline, "broker did not settle after delivery");
        await delay(50);
      }
      const terminal = JSON.parse(fs.readFileSync(path.join(job, "result.json")));
      if (deny) {
        assert.equal(terminal.status, "failed");
        assert.match(terminal.summary, /Codex/);
        assert.match(JSON.stringify(terminal.blockers), /fixture denial/);
        assert.equal(JSON.parse(fs.readFileSync(path.join(job, "state.json"))).dispatch, null);
        assert.equal(JSON.parse(fs.readFileSync(path.join(job, "receipt.json"))).delivery.state, "acknowledged");
        assert.deepEqual(fs.readdirSync(path.join(state, "leases")), []);
        return;
      }
      if (!wait) {
        const readReceipt = () => JSON.parse(fs.readFileSync(path.join(job, "receipt.json")));
        assert.equal(readReceipt().delivery.state, "queued");
        if (!sessionKey) {
          const recovery = run(process.execPath, [cli, "recover", jobId, "--state-dir", state, "--json"], {
            cwd: repo, env, timeout: 10000
          });
          assert.equal(recovery.status, 0, recovery.stderr);
          const { brokerPid: recoveredPid } = JSON.parse(recovery.stdout);
          assert.ok(Number.isInteger(recoveredPid) && recoveredPid > 0);
          const deadline = Date.now() + 10000;
          for (;;) {
            try {
              process.kill(recoveredPid, 0);
            } catch (error) {
              if (error.code === "ESRCH") break;
              throw error;
            }
            assert.ok(Date.now() < deadline, "queued recovery did not settle");
            await delay(50);
          }
          assert.equal(readReceipt().delivery.state, "queued");
        }
        const status = (id) => {
          const observed = run(process.execPath, [cli, "status", jobId, "--state-dir", state, "--json"], {
            cwd: repo, env: { ...env, [sessionKey ?? "CLAUDE_SESSION_ID"]: id }, timeout: 10000
          });
          assert.equal(observed.status, 0, observed.stderr);
          return JSON.parse(observed.stdout);
        };
        status("22222222-2222-4222-8222-222222222222");
        assert.equal(readReceipt().delivery.state, "queued");
        const id = "11111111-1111-4111-8111-111111111111";
        assert.equal(status(id).result.summary, "fixture completed");
        const first = readReceipt().delivery;
        assert.equal(first.state, "acknowledged");
        status(id);
        assert.deepEqual(readReceipt().delivery, first);
      }
      const receipt = JSON.parse(fs.readFileSync(path.join(job, "receipt.json")));
      const request = JSON.parse(fs.readFileSync(path.join(job, "request.json")));
      assert.equal(request.schemaVersion, 2);
      assert.equal(request.origin.family, origin);
      assert.equal(request.origin.threadId, session);
      assert.equal(request.worker.family, worker);
      assert.deepEqual(
        worker === "claude" ? request.execution.effectiveWorkerArgs : request.execution.effectiveWorkerParams,
        worker === "claude" ? [] : {}
      );
      assert.equal(terminal.workerFamily, worker);
      assert.equal(
        terminal.workerSessionId,
        worker === "codex" ? "fixture-thread" : request.execution.workerSessionId
      );
      assert.equal(receipt.worker.effective.model, "fixture");
      assert.equal(receipt.verification.integrity.mutated, false);
      assert.equal(terminal.status, "completed");
      assert.equal(receipt.delivery.state, "acknowledged");
      assert.equal(receipt.verification.state, "passed");
      assert.equal(receipt.verification.verifierFamily, origin);
    }
  );
}
