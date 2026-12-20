import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runCommandCapture } from "./process.mjs";
import { redact } from "./redact.mjs";
import { collectExtensionGates } from "./bridge-extensions.mjs";
import { resolveFamilyProfile } from "./bridge-policy.mjs";

// The verifier subprocess inherits only this explicit allowlist of infrastructure
// variables. An allowlist (rather than a secret-name denylist) guarantees that no
// host token, session identifier, or provider credential can leak into an
// origin-supplied verification command or the read-only Codex reviewer, and that
// unknown future secrets stay stripped by default. Auth material (Anthropic/OpenAI
// keys, OAuth tokens) is intentionally excluded: neither surface needs it.
// CLAUDE_CONFIG_DIR and CODEX_HOME are non-secret paths; they keep the verifier
// on the delegating session's own account home instead of the default one.
const VERIFIER_ENV_ALLOWLIST = new Set([
  "PATH", "HOME", "SHELL", "TMPDIR", "USER", "LOGNAME", "TERM", "LANG",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "CLAUDE_CONFIG_DIR", "CODEX_HOME"
]);
// Windows resolves environment variable names case-insensitively (PATH is
// conventionally `Path`) and nested npm/git need these infrastructure vars, so
// on win32 the base allowlist is matched case-insensitively and extended.
const WINDOWS_VERIFIER_ENV_ALLOWLIST = new Set(
  [...VERIFIER_ENV_ALLOWLIST, "SYSTEMROOT", "PATHEXT", "COMSPEC", "WINDIR"]
    .map((key) => key.toUpperCase())
);

function run(binary, args, options = {}) {
  return spawnSync(binary, args, {
    cwd: options.cwd,
    input: options.input,
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: options.env ?? process.env,
    // Hard-kill on timeout so a verification command that ignores SIGTERM cannot
    // wedge the broker while the durable job waits on its result.
    killSignal: "SIGKILL"
  });
}

export function verifierEnvironment(environment = process.env, platform = process.platform) {
  const onWindows = platform === "win32";
  const allowed = ([key, value]) => {
    if (typeof value !== "string") return false;
    // Preserve the original key casing in the child env; only the membership
    // test is case-folded on Windows.
    if (onWindows) return WINDOWS_VERIFIER_ENV_ALLOWLIST.has(key.toUpperCase());
    return VERIFIER_ENV_ALLOWLIST.has(key) || /^LC_[A-Z]+$/.test(key);
  };
  return Object.fromEntries(Object.entries(environment)
    .filter(allowed)
    .concat([["CI", "1"], ["CODEX_CLAUDE_BRIDGE_VERIFIER", "1"]]));
}

function boundedStream(value, limit = 1_800) {
  const text = redact(String(value ?? "")).trim();
  if (text.length <= limit) return text;
  const lines = text.split(/\r?\n/);
  const primary = lines.filter((line) =>
    /^\s*not ok\b/i.test(line) ||
    /\bERR_[A-Z0-9_]+\b/.test(line) ||
    /^\s*(?:error|failureType)\s*:/i.test(line));
  const secondary = lines.filter((line) =>
    !/^\s*ok\b/i.test(line) &&
    /(?:\b(?:fail(?:ed|ure)?|error)\b|\bexit(?:ed)?(?: with)?\s+(?:code\s+)?[1-9]\d*\b)/i.test(line));
  const salient = [...new Set([...primary, ...secondary])]
    .join("\n")
    .slice(0, Math.floor(limit / 3));
  const remaining = limit - salient.length;
  const headLength = Math.floor(remaining / 3);
  const tailLength = remaining - headLength;
  return [
    text.slice(0, headLength),
    `... ${Math.max(0, text.length - remaining)} characters omitted ...`,
    ...(salient ? [`salient failures:\n${salient}`] : []),
    text.slice(-tailLength)
  ].join("\n");
}

function processDiagnostics(outcome) {
  return [
    outcome.error?.message ? `error: ${boundedStream(outcome.error.message)}` : "",
    outcome.signal ? `signal: ${outcome.signal}` : "",
    outcome.stdout ? `stdout:\n${boundedStream(outcome.stdout)}` : "",
    outcome.stderr ? `stderr:\n${boundedStream(outcome.stderr)}` : ""
  ].filter(Boolean).join("\n");
}

function git(workspace, args) {
  const outcome = run("git", ["-C", workspace, ...args], { timeout: 30_000 });
  if (outcome.error || outcome.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${String(outcome.stderr || outcome.error?.message).trim()}`);
  }
  return outcome.stdout;
}

function fileIdentity(workspace, relative) {
  const file = path.join(workspace, relative);
  try {
    return { fingerprint: crypto.createHash("sha256").update(`symlink:${fs.readlinkSync(file)}`).digest("hex") };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { fingerprint: crypto.createHash("sha256").update("missing").digest("hex") };
    }
    if (error?.code !== "EINVAL" && error?.code !== "UNKNOWN") throw error;
  }
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { fingerprint: crypto.createHash("sha256").update("missing").digest("hex") };
    }
    if (error?.code === "EISDIR" || (process.platform === "win32" && error?.code === "EPERM")) {
      const stat = fs.lstatSync(file);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw error;
      return { fingerprint: crypto.createHash("sha256").update(`other:${stat.mode}:${stat.size}`).digest("hex") };
    }
    throw error;
  }
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) {
      return { fingerprint: crypto.createHash("sha256").update(`other:${before.mode}:${before.size}`).digest("hex") };
    }
    const contents = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mode !== after.mode ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error(`workspace file changed while fingerprinting: ${relative}`);
    }
    // Keep the existing digest for old baselines. Read permissions from
    // the same open file as the contents, never a second path lookup.
    return { fingerprint: crypto.createHash("sha256").update(contents).digest("hex"), mode: before.mode & 0o7777 };
  } finally {
    fs.closeSync(fd);
  }
}

export function captureGitWorkspace(workspace) {
  const root = fs.realpathSync(workspace);
  const files = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    .split("\0").filter(Boolean).sort();
  if (files.length > 200_000) throw new Error("workspace snapshot exceeds 200000 files");
  const dirty = new Set();
  const porcelain = git(root, ["status", "--porcelain=v1", "-z"]).split("\0").filter(Boolean);
  for (let index = 0; index < porcelain.length; index += 1) {
    const record = porcelain[index];
    const status = record.slice(0, 2);
    dirty.add(record.slice(3));
    if (status.includes("R") || status.includes("C")) dirty.add(porcelain[++index]);
  }
  return {
    entries: files.map((relative) => ({
      path: relative,
      ...fileIdentity(root, relative),
      dirty: dirty.has(relative)
    }))
  };
}

export function runProductionRepositoryChecks({ request }, options = {}) {
  const workspace = request.execution.canonicalWorkspacePath;
  const working = run("git", ["-C", workspace, "diff", "--check"], { timeout: 30_000 });
  const staged = run("git", ["-C", workspace, "diff", "--cached", "--check"], { timeout: 30_000 });
  const configured = options.verificationCommands ?? [];
  if (!Array.isArray(configured) || configured.length > 8 || configured.some((argv) =>
    !Array.isArray(argv) || argv.length === 0 || argv.length > 64 ||
    argv.some((entry) => typeof entry !== "string" || entry.length === 0 || entry.length > 4_096))) {
    throw new Error("verificationCommands must be at most 8 bounded argv arrays");
  }
  const commands = configured.slice(0, 8).map((argv) => {
    const outcome = run(argv[0], argv.slice(1), {
      cwd: workspace,
      timeout: 300_000,
      env: verifierEnvironment()
    });
    return {
      argv,
      status: outcome.status,
      error: outcome.error?.message ?? null,
      output: processDiagnostics(outcome)
    };
  });
  const passed = !working.error && !staged.error && working.status === 0 && staged.status === 0 &&
    commands.length > 0 && commands.every((entry) => entry.status === 0 && entry.error == null);
  return {
    passed,
    evidence: [
      `git diff --check exit=${working.status ?? "error"}`,
      `git diff --cached --check exit=${staged.status ?? "error"}`,
      ...(commands.length === 0
        ? ["independent checks: no origin-supplied command configured; failed closed"]
        : commands.map((entry) => `independent check ${JSON.stringify(entry.argv)} exit=${entry.status ?? "error"}`))
    ],
    findings: [
      ...[working, staged]
        .filter((outcome) => outcome.error || outcome.status !== 0)
        .map(processDiagnostics),
      ...commands.filter((entry) => entry.status !== 0 || entry.error).map((entry) => entry.output || entry.error)
    ].map((value) => String(value ?? "").trim()).filter(Boolean)
  };
}

function codexVerifierPrompt({ request, result, integrity, repository }) {
  const scope = {
    changedPaths: integrity.changedPaths,
    unexpectedChanges: integrity.unexpectedChanges,
    reportedButUnchanged: integrity.reportedButUnchanged,
    ...(integrity.overwrittenByChecks ? { overwrittenByChecks: integrity.overwrittenByChecks } : {}),
    passed: integrity.passed
  };
  return [
    "Act as an independent read-only verifier for a Claude implementation worker.",
    repository.passed
      ? "Perform an evidence-only review of the acceptance criteria, worker result, scoped workspace integrity, and authoritative repository-check evidence supplied below. Do not execute commands, tests, package managers, or tools; those checks already ran outside your read-only sandbox."
      : "The repository gate already failed. Confirm its concrete failures from the supplied evidence and return promptly; do not perform a broad repository audit.",
    "Pass only if the reported work satisfies the request and all supplied gates pass; otherwise fail with concrete findings.",
    `Request acceptance: ${JSON.stringify(request.task.acceptance)}`,
    `Worker result: ${JSON.stringify(result)}`,
    `Scoped workspace integrity: ${JSON.stringify(scope)}`,
    `Repository checks: ${JSON.stringify(repository)}`
  ].join("\n");
}

const REVIEW_SCHEMA = JSON.stringify({
    type: "object",
    additionalProperties: false,
    required: ["passed", "evidence", "findings"],
    properties: {
      passed: { type: "boolean" },
      evidence: { type: "array", minItems: 1, items: { type: "string" } },
      findings: { type: "array", items: { type: "string" } }
    }
});

async function codexReview(codexBinary, { request, result, integrity, repository, attempt }, options = {}) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "ccb-codex-verifier-"));
  fs.chmodSync(temporary, 0o700);
  const schemaFile = path.join(temporary, "schema.json");
  const outputFile = path.join(temporary, "result.json");
  fs.writeFileSync(schemaFile, REVIEW_SCHEMA, { mode: 0o600 });
  const prompt = codexVerifierPrompt({ request, result, integrity, repository });
  const heartbeat = typeof options.onHeartbeat === "function"
    ? setInterval(() => {
        try {
          const pending = options.onHeartbeat({ attempt });
          if (pending && typeof pending.catch === "function") pending.catch(() => {});
        } catch {}
      }, options.heartbeatMs)
    : null;
  heartbeat?.unref();
  try {
    const params = request.schemaVersion === 2 ? resolveFamilyProfile(request.verification.profile, "codex").workerParams : { sandbox: "read-only" };
    const profileArgs = [...(params.sandbox ? ["--sandbox", params.sandbox] : []), ...(params.approvalPolicy ? ["-c", `approval_policy=${JSON.stringify(params.approvalPolicy)}`] : [])];
    const env = verifierEnvironment();
    if (request.schemaVersion === 2 && request.origin?.family === "codex") {
      if (request.origin.accountHome === null) delete env.CODEX_HOME;
      else if (request.origin.accountHome) env.CODEX_HOME = request.origin.accountHome;
    }
    const outcome = await (options.runProcess ?? runCommandCapture)(codexBinary, [
      "exec", "--ephemeral", ...profileArgs, "--cd",
      request.execution.canonicalWorkspacePath, "--output-schema", schemaFile,
      "--output-last-message", outputFile, "-"
    ], {
      cwd: request.execution.canonicalWorkspacePath,
      inputData: prompt,
      timeout: options.timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env
    });
    if (outcome.error || outcome.status !== 0 || !fs.existsSync(outputFile)) {
      return {
        passed: false,
        evidence: [
          `Codex verifier process failed closed (exit=${outcome.status ?? "error"}${outcome.signal ? ` signal=${outcome.signal}` : ""})`
        ],
        findings: [processDiagnostics(outcome) || "no verifier output"]
      };
    }
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(outputFile, "utf8")); } catch (error) {
      return {
        passed: false,
        evidence: ["Codex verifier returned malformed JSON; failed closed"],
        findings: [String(error?.message ?? error).slice(0, 1_000)]
      };
    }
    const evidence = Array.isArray(parsed?.evidence) && parsed.evidence.length > 0 &&
      parsed.evidence.every((entry) => typeof entry === "string" && entry.trim())
      ? parsed.evidence
      : null;
    const valid = parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.passed === "boolean" && Array.isArray(parsed.findings) && parsed.findings.every((item) => typeof item === "string") && Object.keys(parsed).every((key) => ["passed", "evidence", "findings"].includes(key));
    return {
      // The handed schema requires a non-empty evidence array (minItems: 1). A
      // pass claim without that evidence cannot be substantiated, so fail closed.
      passed: valid && parsed.passed === true && evidence !== null,
      evidence: evidence ?? ["Codex verifier returned invalid evidence"],
      findings: Array.isArray(parsed?.findings) ? parsed.findings : []
    };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

async function claudeReview(binary, input, options) {
  if (typeof binary !== "string" || !path.isAbsolute(binary)) return { passed: false, evidence: ["Claude verifier unavailable"], findings: [] };
  const { request } = input;
  const profile = resolveFamilyProfile(request.verification.profile, "claude");
  const env = verifierEnvironment();
  if (request.origin?.family === "claude") {
    const home = request.origin.accountHome;
    // Only the Claude process can inherit Claude's existing login, and only
    // from the originating home. Repository checks and gates stay isolated.
    if (home === (process.env.CLAUDE_CONFIG_DIR ?? null)) {
      for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
        if (process.env[key]) env[key] = process.env[key];
      }
    }
    if (home) env.CLAUDE_CONFIG_DIR = home;
    else delete env.CLAUDE_CONFIG_DIR;
  }
  const prompt = codexVerifierPrompt(input).replace("Claude implementation worker", "Codex implementation worker") + '\nReturn only JSON with boolean passed, nonempty string array evidence, and string array findings.';
  let outcome;
  try {
    outcome = await (options.runProcess ?? runCommandCapture)(binary, [
      "-p", "--output-format", "json", "--json-schema", REVIEW_SCHEMA, ...profile.workerArgs
    ], {
      cwd: request.execution.canonicalWorkspacePath, timeout: options.timeoutMs,
      maxBuffer: 16 * 1024 * 1024, env, inputData: prompt
    });
  } catch (error) {
    outcome = { status: null, error };
  }
  if (outcome.error || outcome.status !== 0) return { passed: false, evidence: ["Claude verifier process failed"], findings: [processDiagnostics(outcome)] };
  try {
    const envelope = JSON.parse(outcome.stdout);
    if (envelope.is_error === true) throw new Error("invalid Claude response");
    const report = Object.hasOwn(envelope, "structured_output")
      ? envelope.structured_output
      : JSON.parse(envelope.result);
    if (!report || Array.isArray(report) || typeof report !== "object" || typeof report.passed !== "boolean" || !Array.isArray(report.evidence) || !report.evidence.length || !report.evidence.every((item) => typeof item === "string" && item.trim()) || !Array.isArray(report.findings) || !report.findings.every((item) => typeof item === "string") || Object.keys(report).some((key) => !["passed", "evidence", "findings"].includes(key))) throw new Error("invalid verifier report");
    return report;
  } catch (error) {
    return { passed: false, evidence: ["Claude verifier returned invalid JSON or report"], findings: [String(error.message)] };
  }
}

export function createProductionBridgeVerificationDependencies(options) {
  if (typeof options?.codexBinary !== "string" || !path.isAbsolute(options.codexBinary)) {
    throw new Error("production bridge verification requires an absolute Codex executable");
  }
  if (typeof options?.recordVerification !== "function") {
    throw new Error("production bridge verification requires durable recordVerification");
  }
  if (typeof options?.recordVerificationAttempts !== "function") {
    throw new Error("production bridge verification requires immutable recordVerificationAttempts");
  }
  const verifierTimeoutMs = options.verifierTimeoutMs ?? 300_000;
  if (!Number.isInteger(verifierTimeoutMs) || verifierTimeoutMs < 30_000 || verifierTimeoutMs > 3_600_000) {
    throw new RangeError("verifierTimeoutMs must be an integer from 30000 through 3600000");
  }
  const verifierHeartbeatMs = options.verifierHeartbeatMs ?? 10_000;
  if (!Number.isInteger(verifierHeartbeatMs) || verifierHeartbeatMs < 1 || verifierHeartbeatMs > 60_000) {
    throw new RangeError("verifierHeartbeatMs must be an integer from 1 through 60000");
  }
  if (options.runProcess != null && typeof options.runProcess !== "function") {
    throw new TypeError("production bridge runProcess must be a function");
  }
  if (options.onVerifierHeartbeat != null && typeof options.onVerifierHeartbeat !== "function") {
    throw new TypeError("production bridge onVerifierHeartbeat must be a function");
  }
  if ((options.dispatchRepair == null) !== (options.awaitRepair == null) ||
      (options.dispatchRepair != null && (typeof options.dispatchRepair !== "function" ||
        typeof options.awaitRepair !== "function"))) {
    throw new Error("production bridge repair requires paired dispatchRepair and awaitRepair functions");
  }
  return Object.freeze({
    captureWorkspace: captureGitWorkspace,
    runRepositoryChecks: async (input) => {
      const repository = runProductionRepositoryChecks(input, { verificationCommands: options.verificationCommands ?? [] });
      if (input.request.schemaVersion !== 2) return repository;
      let gates;
      try {
        gates = await collectExtensionGates(options.extensions ?? [], {
          request: input.request,
          result: input.result,
          workspace: input.request.execution.canonicalWorkspacePath
        });
      } catch (error) {
        if (error.reason !== "extension-gate-invalid") throw error;
        // Persist the failed check so the broker cannot re-run every command
        // on each heartbeat. Extension diagnostics may contain private data.
        repository.passed = false;
        repository.evidence.push(`extension:${error.extension}:${error.reason}`);
        repository.findings.push(`Extension ${error.extension} could not supply its required checks.`);
        return repository;
      }
      for (const gate of gates) {
        const outcome = run(gate.argv[0], gate.argv.slice(1), { cwd: gate.cwd, timeout: gate.timeoutSeconds * 1000, env: verifierEnvironment() });
        repository.evidence.push(`extension:${gate.extension}:${gate.name} exit=${outcome.status ?? "error"}`);
        if (outcome.error || outcome.status !== 0) { repository.passed = false; repository.findings.push(processDiagnostics(outcome) || "extension gate failed"); }
      }
      return repository;
    },
    runCodexReview: (input) => codexReview(options.codexBinary, input, {
      timeoutMs: verifierTimeoutMs,
      heartbeatMs: verifierHeartbeatMs,
      runProcess: options.runProcess,
      onHeartbeat: options.onVerifierHeartbeat
    }),
    runClaudeReview: (input) => claudeReview(options.claudeBinary, input, { timeoutMs: verifierTimeoutMs, runProcess: options.runProcess }),
    persistVerification: async ({ jobId, verification, attempts, result }) => {
      await options.recordVerificationAttempts(jobId, {
        schemaVersion: 1,
        jobId,
        verification,
        attempts,
        result
      });
      return options.recordVerification(jobId, verification);
    },
    ...(options.dispatchRepair
      ? { dispatchRepair: options.dispatchRepair, awaitRepair: options.awaitRepair }
      : {})
  });
}
