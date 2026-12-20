import test from "node:test";
import assert from "node:assert/strict";
import { runBridgeVerification } from "../scripts/lib/bridge-verification.mjs";
import { captureGitWorkspace, createProductionBridgeVerificationDependencies, runProductionRepositoryChecks } from "../scripts/lib/bridge-production-verifier.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { validateBridgeReceiptContract } from "../scripts/lib/bridge-contracts.mjs";

const snapshot = { entries: [] };
function setup(worker, verifier) {
  const input = {
    request: {
      schemaVersion: 2,
      jobId: "job",
      worker: { family: worker },
      verification: { family: verifier, profile: "host" },
      execution: { canonicalWorkspacePath: "/tmp" }
    },
    result: { status: "completed", filesChanged: [] },
    receipt: { workerState: "completed", verification: { state: "pending" } },
    beforeWorkspace: snapshot
  };
  const deps = {
    captureWorkspace: async () => snapshot,
    runRepositoryChecks: async () => ({ passed: true, evidence: ["checks"] }),
    runCodexReview: async () => ({ passed: true, evidence: ["codex"] }),
    runClaudeReview: async () => ({ passed: true, evidence: ["claude"] }),
    persistVerification: async ({ verification }) => {
      const effective = {
        sandbox: null,
        approvalPolicy: null,
        permissionMode: null,
        model: null,
        effort: null
      };
      validateBridgeReceiptContract({
        schemaVersion: 2,
        jobId: "ccb_01J00000000000000000000000",
        createdAt: "2026-07-18T12:00:00Z",
        workerState: "completed",
        workerError: null,
        worker: { family: worker, effective },
        delivery: {
          state: "pending",
          route: null,
          attempts: 0,
          deliveredAt: null,
          acknowledgedAt: null,
          lastError: null
        },
        verification,
        profile: "host",
        ...(worker === "claude" ? { effectiveWorkerArgs: [] } : { effectiveWorkerParams: {} }),
        routing: { source: "host", reason: "host" },
        quota: [],
        extensions: [],
        continuesJobId: null,
        repairs: []
      });
    }
  };
  return { input, deps };
}
for (const [worker, verifier] of [
  ["claude", "codex"],
  ["codex", "claude"]
]) {
  test(`v2 ${worker} must report making a script executable to pass ${verifier} verification`, {
    skip: process.platform === "win32" && "POSIX executable permissions"
  }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccb-mode-report-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = path.join(dir, "check.sh");
    fs.writeFileSync(script, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    execFileSync("git", ["init", "-q", dir]);
    execFileSync("git", ["-C", dir, "add", "check.sh"]);
    const { input, deps } = setup(worker, verifier);
    input.request.execution.canonicalWorkspacePath = dir;
    input.beforeWorkspace = captureGitWorkspace(dir);
    fs.chmodSync(script, 0o755);
    deps.captureWorkspace = captureGitWorkspace;
    deps.runRepositoryChecks = value => runProductionRepositoryChecks(value, { verificationCommands: [["./check.sh"]] });

    const omitted = await runBridgeVerification(input, deps);
    assert.equal(omitted.verification.state, "failed");
    assert.deepEqual(omitted.attempts[0].integrity.unexpectedChanges, ["check.sh"]);
    input.result.filesChanged = ["check.sh"];
    const reported = await runBridgeVerification(input, deps);
    assert.equal(reported.verification.state, "passed");
    assert.equal(reported.verification.verifierFamily, verifier);
    assert.deepEqual(reported.attempts[0].integrity.changedPaths, ["check.sh"]);
  });

  test(`v2 ${worker} reports only net changes visible in the Git snapshots`, {
    skip: process.platform === "win32" && "POSIX executable permissions"
  }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccb-ignored-report-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", dir]);
    fs.mkdirSync(path.join(dir, "build"));
    fs.writeFileSync(path.join(dir, ".gitignore"), "build/\n");
    const ignored = "build/check.sh";
    const tracked = "build/tracked.sh";
    const untracked = "visible.sh";
    for (const file of [ignored, tracked, untracked]) {
      fs.writeFileSync(path.join(dir, file), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    }
    execFileSync("git", ["-C", dir, "add", "-f", ".gitignore", tracked]);
    const { input, deps } = setup(worker, verifier);
    input.request.execution.canonicalWorkspacePath = dir;
    input.beforeWorkspace = captureGitWorkspace(dir);
    deps.captureWorkspace = captureGitWorkspace;
    deps.runRepositoryChecks = value => runProductionRepositoryChecks(value, {
      verificationCommands: [["./build/check.sh"]]
    });
    fs.chmodSync(path.join(dir, ignored), 0o755);
    input.result.summary = "Made the ignored build/check.sh executable.";
    input.result.filesChanged = [ignored];
    const invisible = await runBridgeVerification(input, deps);
    assert.equal(invisible.verification.state, "failed");
    assert.deepEqual(invisible.attempts[0].integrity.reportedButUnchanged, [ignored]);
    input.result.filesChanged = [];
    const ignoredOnly = await runBridgeVerification(input, deps);
    assert.equal(ignoredOnly.verification.state, "passed");
    assert.deepEqual(ignoredOnly.attempts[0].integrity.changedPaths, []);

    for (const file of [tracked, untracked]) fs.chmodSync(path.join(dir, file), 0o755);
    const omitted = await runBridgeVerification(input, deps);
    assert.deepEqual(omitted.attempts[0].integrity.unexpectedChanges, [tracked, untracked]);
    input.result.filesChanged = [tracked, untracked];
    assert.equal((await runBridgeVerification(input, deps)).verification.state, "passed");
    fs.chmodSync(path.join(dir, untracked), 0o644);
    input.result.filesChanged = [tracked];
    assert.equal((await runBridgeVerification(input, deps)).verification.state, "passed");
  });

  test(`v2 ${worker} uses ${verifier}`, async () => {
    const { input, deps } = setup(worker, verifier);
    const value = await runBridgeVerification(input, deps);
    assert.equal(value.verification.state, "passed");
    assert.ok(value.verification.evidence.includes(`verifier:${verifier}`));
    assert.equal(value.verification.verifierFamily, verifier);
    assert.deepEqual(value.verification.integrity, { mutated: false });
    assert.deepEqual(value.verification.effective, {
      sandbox: null,
      approvalPolicy: null,
      permissionMode: null,
      model: null,
      effort: null
    });
  });
}
test("v2 rejects same-family verification", async () => {
  const { input, deps } = setup("codex", "codex");
  await assert.rejects(runBridgeVerification(input, deps), /cross-family/);
});

test("failed repair persists a compliant v2 verification", async () => {
  const { input, deps } = setup("codex", "claude");
  input.maxRepairs = 1;
  deps.runClaudeReview = async () => ({ passed: false, evidence: ["failed"] });
  deps.dispatchRepair = async () => ({ jobId: "repair" });
  deps.awaitRepair = async () => ({ status: "failed" });
  const value = await runBridgeVerification(input, deps);
  assert.equal(value.verification.state, "failed");
  assert.deepEqual(value.verification.integrity, { mutated: false });
});

test("resumed failed repair preserves verifier mutation in receipt", async () => {
  const { input, deps } = setup("claude", "codex");
  input.maxRepairs = 1;
  input.resumeRepair = {
    repair: { attempt: 1, jobId: "repair" },
    outcome: { status: "failed" },
    failedAttempt: {
      attempt: 0,
      passed: false,
      repository: { evidence: ["checks"] },
      codex: { source: "codex", evidence: ["review"] },
      integrity: { changedPaths: [], unexpectedChanges: [], overlapWithPreexistingDirty: [] },
      verifierIntegrity: { passed: false }
    }
  };
  deps.dispatchRepair = async () => {
    throw new Error("unexpected dispatch");
  };
  deps.awaitRepair = async () => {
    throw new Error("unexpected wait");
  };
  const value = await runBridgeVerification(input, deps);
  assert.deepEqual(value.verification.integrity, { mutated: true });
});
test("v2 accepts reports written by repository checks before an independent review", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-check-report-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  const { input, deps } = setup("claude", "codex");
  input.request.execution.canonicalWorkspacePath = dir;
  deps.captureWorkspace = captureGitWorkspace;
  deps.runRepositoryChecks = async () => {
    fs.writeFileSync(path.join(dir, "test-results.xml"), "<testsuite/>");
    return { passed: true, evidence: ["report written"] };
  };
  const value = await runBridgeVerification(input, deps);
  assert.equal(value.verification.state, "passed");
  assert.deepEqual(value.verification.integrity, { mutated: false });
  assert.deepEqual(value.attempts[0].verifierIntegrity.changedPaths, []);
});

test("v2 fails if checks overwrite a worker edit, without blaming the reviewer", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-overwritten-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  const file = path.join(dir, "module.js");
  fs.writeFileSync(file, "original");
  const { input, deps } = setup("codex", "claude");
  input.request.execution.canonicalWorkspacePath = dir;
  input.beforeWorkspace = captureGitWorkspace(dir);
  input.result.filesChanged = ["module.js"];
  fs.writeFileSync(file, "worker version");
  deps.captureWorkspace = captureGitWorkspace;
  deps.runRepositoryChecks = async () => {
    fs.writeFileSync(file, "original");
    fs.writeFileSync(path.join(dir, "results.xml"), "<testsuite/>");
    return { passed: true, evidence: ["tests passed"] };
  };
  let reviewed;
  deps.runClaudeReview = async ({ integrity }) => {
    reviewed = integrity;
    return { passed: true, evidence: ["reviewed"] };
  };
  const value = await runBridgeVerification(input, deps);
  assert.equal(value.verification.state, "failed");
  assert.deepEqual(value.verification.integrity, { mutated: false });
  assert.equal(reviewed.passed, false);
  assert.deepEqual(reviewed.overwrittenByChecks, ["module.js"]);
  assert.ok(value.verification.evidence.includes("workspace:overwritten-by-checks=1"));
});

test("v2 rejects workspace mutation during verification", async () => {
  const { input, deps } = setup("codex", "claude");
  let workspace = snapshot;
  deps.captureWorkspace = async () => workspace;
  deps.runClaudeReview = async () => {
    workspace = { entries: [{ path: "changed", fingerprint: "a" }] };
    return { passed: true, evidence: ["review finished"] };
  };
  const value = await runBridgeVerification(input, deps);
  assert.equal(value.verification.state, "failed");
  assert.deepEqual(value.verification.integrity, { mutated: true });
  assert.deepEqual(value.attempts[0].verifierIntegrity.changedPaths, ["changed"]);
});

for (const family of ["codex", "claude"]) {
  for (const mode of ["success", "invalid", "nonzero"]) {
    test(`fake ${family} verifier ${mode}`, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-fake-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const binary = path.join(dir, "fake");
      const code = `#!${process.execPath}\nconst fs=require('fs'); const args=process.argv.slice(2); if (${JSON.stringify(mode)} === 'nonzero') process.exit(2); const report=${JSON.stringify(mode)} === 'invalid' ? '{bad' : JSON.stringify({passed:true,evidence:['independent'],findings:[]}); if (${JSON.stringify(family)} === 'codex') fs.writeFileSync(args[args.indexOf('--output-last-message')+1],report); else process.stdout.write(JSON.stringify({result:report,is_error:false}));\n`;
      fs.writeFileSync(binary, code, { mode: 0o700 });
      const deps = createProductionBridgeVerificationDependencies({
        codexBinary: binary,
        claudeBinary: binary,
        recordVerification: async () => {},
        recordVerificationAttempts: async () => {}
      });
      const { input } = setup(family === "codex" ? "claude" : "codex", family);
      input.request.execution.canonicalWorkspacePath = dir;
      input.request.task = { acceptance: ["test"] };
      const report = await deps[family === "codex" ? "runCodexReview" : "runClaudeReview"]({
        request: input.request,
        result: input.result,
        integrity: { changedPaths: [], unexpectedChanges: [], reportedButUnchanged: [], passed: true },
        repository: { passed: true, evidence: ["ok"] },
        attempt: 0
      });
      assert.equal(report.passed, mode === "success");
      assert.ok(report.evidence.length);
    });
  }
}

test("Codex verification preserves a default or explicit origin home across recovery", async (t) => {
  const previous = process.env.CODEX_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verifier-home-"));
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const recovery = path.join(root, "recovery");
  const original = path.join(root, "original");
  process.env.CODEX_HOME = recovery;
  const seen = [];
  const deps = createProductionBridgeVerificationDependencies({
    codexBinary: process.execPath,
    recordVerification: async () => {}, recordVerificationAttempts: async () => {},
    runProcess: async (_binary, args, { env }) => {
      seen.push(Object.hasOwn(env, "CODEX_HOME") ? env.CODEX_HOME : null);
      fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({
        passed: true, evidence: ["ok"], findings: []
      }));
      return { status: 0 };
    }
  });
  const { input } = setup("claude", "codex");
  input.request.task = { acceptance: ["test"] };
  for (const accountHome of [null, original]) {
    input.request.origin = { family: "codex", accountHome };
    const review = await deps.runCodexReview({ ...input, integrity: { passed: true }, repository: { passed: true } });
    assert.equal(review.passed, true);
  }
  assert.deepEqual(seen, [null, original]);
  assert.equal(process.env.CODEX_HOME, recovery);
});

test("Claude session authentication reaches only the Claude verifier, never a repository check", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-verifier-home-"));
  const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  t.after(() => {
    if (previous == null) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-session-only";
  execFileSync("git", ["init", "-q", dir]);
  const { input } = setup("codex", "claude");
  input.request.task = { acceptance: ["test"] };
  input.request.origin = { family: "claude", accountHome: process.env.CLAUDE_CONFIG_DIR ?? null };
  input.request.execution.canonicalWorkspacePath = dir;
  const check = [process.execPath, "-e", "process.exit(process.env.CLAUDE_CODE_OAUTH_TOKEN ? 1 : 0)"];
  const deps = createProductionBridgeVerificationDependencies({
    codexBinary: process.execPath, claudeBinary: process.execPath,
    recordVerification: async () => {}, recordVerificationAttempts: async () => {},
    verificationCommands: [check],
    extensions: [{ name: "test", hooks: { gates: () => [{ name: "isolation", argv: check, cwd: dir, timeoutSeconds: 5 }] } }],
    runProcess: async (_binary, _args, { env }) => {
      assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "test-session-only");
      return { status: 0, stdout: JSON.stringify({ structured_output: { passed: true, evidence: ["ok"], findings: [] } }) };
    }
  });
  const repository = await deps.runRepositoryChecks(input);
  assert.equal(repository.passed, true);
  const report = await deps.runClaudeReview({ ...input, integrity: { passed: true }, repository });
  assert.equal(report.passed, true);
  assert.doesNotMatch(JSON.stringify([report, repository]), /test-session-only/);
});

test("Claude reads large worker evidence intact from stdin without exposing it in argv", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-large-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, "claude");
  fs.writeFileSync(binary, `#!${process.execPath}
const prompt = require("node:fs").readFileSync(0, "utf8");
if (process.argv.some(arg => arg.includes("large-report")) ||
    !prompt.includes("large-report" + "x".repeat(140000) + "-end")) process.exit(2);
console.log(JSON.stringify({structured_output:{passed:true,evidence:["received"],findings:[]}}));
`, { mode: 0o700 });
  const { input } = setup("codex", "claude");
  input.request.execution.canonicalWorkspacePath = dir;
  input.request.task = { acceptance: ["test"] };
  input.result.summary = "large-report" + "x".repeat(140000) + "-end";
  const deps = createProductionBridgeVerificationDependencies({
    codexBinary: process.execPath, claudeBinary: binary,
    recordVerification: async () => {}, recordVerificationAttempts: async () => {}
  });
  const report = await deps.runClaudeReview({ ...input, integrity: { passed: true }, repository: { passed: true } });
  assert.equal(report.passed, true);
  assert.deepEqual(report.evidence, ["received"]);
});

test("Claude verifier spawn rejection persists a failed verdict without a retry", async () => {
  const { input, deps } = setup("codex", "claude");
  input.request.task = { acceptance: ["test"] };
  let saved;
  const production = createProductionBridgeVerificationDependencies({
    codexBinary: process.execPath, claudeBinary: process.execPath,
    recordVerification: async () => {}, recordVerificationAttempts: async () => {},
    runProcess: async () => { throw new Error("spawn failed"); }
  });
  deps.runClaudeReview = production.runClaudeReview;
  deps.persistVerification = async value => { saved = value; };
  await runBridgeVerification(input, deps);
  assert.equal(saved.verification.state, "failed");
  assert.equal(saved.attempts.length, 1);
  assert.deepEqual(saved.attempts[0].codex.evidence, ["Claude verifier process failed"]);
});

test("Claude verification requests a native schema and rejects invalid structured output", async () => {
  const { input } = setup("codex", "claude");
  input.request.task = { acceptance: ["test"] };
  const valid = { passed: true, evidence: ["independent"], findings: [] };
  let structured = valid;
  const deps = createProductionBridgeVerificationDependencies({
    codexBinary: process.execPath, claudeBinary: process.execPath,
    recordVerification: async () => {}, recordVerificationAttempts: async () => {},
    runProcess: async (_bin, args) => {
      const index = args.indexOf("--json-schema");
      assert.ok(index >= 0);
      assert.deepEqual(JSON.parse(args[index + 1]).required, ["passed", "evidence", "findings"]);
      return { status: 0, stdout: JSON.stringify({ structured_output: structured, result: JSON.stringify(valid) }) };
    }
  });
  const review = () => deps.runClaudeReview({ ...input, integrity: { passed: true }, repository: { passed: true } });
  assert.equal((await review()).passed, true);
  structured = { passed: true, evidence: [], findings: [] };
  assert.equal((await review()).passed, false);
});

test("failed extension gate fails repository verification", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  const binary = path.join(dir, "gate");
  fs.writeFileSync(binary, `#!${process.execPath}\nprocess.exit(3);\n`, { mode: 0o700 });
  const deps = createProductionBridgeVerificationDependencies({
    codexBinary: binary,
    recordVerification: async () => {},
    recordVerificationAttempts: async () => {},
    verificationCommands: [[process.execPath, "-e", "void 0"]],
    extensions: [
      {
        name: "fake",
        hooks: { gates: async () => [{ name: "fail", argv: [binary], cwd: dir, timeoutSeconds: 5 }] }
      }
    ]
  });
  const { input } = setup("claude", "codex");
  input.request.execution.canonicalWorkspacePath = dir;
  const result = await deps.runRepositoryChecks({ request: input.request, result: input.result });
  assert.equal(result.passed, false);
  assert.ok(result.evidence.some((line) => line.includes("extension:fake:fail exit=3")));
});

test("a throwing extension is a durable failure, not a retry of the repository checks", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-gate-error-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  const { input } = setup("claude", "codex");
  input.request.execution.canonicalWorkspacePath = dir;
  const deps = createProductionBridgeVerificationDependencies({
    codexBinary: process.execPath,
    recordVerification: async () => {},
    recordVerificationAttempts: async () => {},
    verificationCommands: [[process.execPath, "-e", "void 0"]],
    extensions: [{ name: "broken", hooks: { gates() { throw new Error("private diagnostic"); } } }]
  });
  const checks = await deps.runRepositoryChecks(input);
  assert.equal(checks.passed, false);
  assert.ok(checks.evidence.includes("extension:broken:extension-gate-invalid"));
  assert.doesNotMatch(JSON.stringify(checks), /private diagnostic/);
});
