import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parseArgs } from "./args.mjs";
import { applyWorkerCapabilities, resolveCliRouting, resolveWorkerEnvironment } from "./bridge-cli-routing.mjs";
import { describeBridgeExtensions, recordBridgeExtensions } from "./bridge-extensions.mjs";
import { persistBridgeBrokerSpec } from "./bridge-broker.mjs";
import { inspectBridgeRuntimeCompatibility } from "./bridge-runtime.mjs";
import { buildBridgeRequest } from "./bridge-request.mjs";
import { workerEnvironment } from "./tmux-executor.mjs";
import { discoverClaudeModels, discoverCodexModels, parseClaudeCapabilities } from "./bridge-models.mjs";
import * as bridgeState from "./bridge-state.mjs";
import { claimBridgeInboxResult, describeBridgeResult } from "./bridge-delivery.mjs";
import {
  BRIDGE_WAITER_LEASE,
  createBridgeCoordinationOperations,
  readDelivery,
  readReceipt
} from "./bridge-messaging.mjs";
import {
  commitBridgeInput,
  discardStagedBridgeInput,
  readBridgeInputAck,
  stageBridgeInput
} from "./bridge-input.mjs";
import { buildBridgeWorkerPrompt } from "./bridge-worker-protocol.mjs";
import { discoverBrokerProcess } from "./bridge-repair.mjs";
import { runCommand, spawnDetached } from "./process.mjs";
import { redact } from "./redact.mjs";
import { acquireQueuedLock } from "./state.mjs";

const BROKER_SCRIPT = fileURLToPath(new URL("../bridge-broker.mjs", import.meta.url));
const JOB_PATTERN = /^ccb_[0-9A-HJKMNP-TV-Z]{26}$/;
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const AUTO_RECOVERY_GUARD = "CODEX_CLAUDE_BRIDGE_AUTO_RECOVERY";
const AUTO_RECOVERY_SCAN_LIMIT = 64;
const AUTO_RECOVERY_START_LIMIT = 8;
const GC_SCAN_LIMIT = 256;
const GC_APPLY_LIMIT = 64;
const QUEUE_DRAIN_LIMIT = 64;

export const BRIDGE_COMMANDS = Object.freeze(new Set([
  "delegate", "wait", "status", "logs", "cancel", "recover", "list", "attach", "bridge-doctor", "send", "gc"
]));

function usageError(message) {
  const error = new Error(message);
  error.code = "USAGE_ERROR";
  return error;
}

function parse(argv, config = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv, config);
  } catch (error) {
    throw usageError(error.message);
  }
  const unknown = parsed.positionals.find((value) => value.startsWith("--"));
  if (unknown) throw usageError(`Unknown bridge option ${unknown}`);
  return parsed;
}

function integer(value, fallback, label) {
  if (value == null) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw usageError(`${label} must be a positive integer`);
  return parsed;
}

function boundedInteger(value, fallback, label, { minimum = 1, maximum }) {
  const parsed = value == null ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw usageError(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function verificationCommands(value) {
  const values = value == null ? [] : (Array.isArray(value) ? value : [value]);
  return values.map((encoded, index) => {
    let argv;
    try { argv = JSON.parse(encoded); } catch {
      throw usageError(`verify-command ${index + 1} must be a JSON argv array`);
    }
    if (!Array.isArray(argv) || argv.length === 0 || argv.length > 64 ||
        argv.some((entry) => typeof entry !== "string" || entry.length === 0 || entry.length > 4_096)) {
      throw usageError(`verify-command ${index + 1} must be a non-empty bounded JSON string array`);
    }
    return argv;
  });
}

function resolveExecutable(nameOrPath) {
  const candidates = path.isAbsolute(nameOrPath) || nameOrPath.includes("/") || nameOrPath.includes(path.sep)
    ? [path.resolve(nameOrPath)]
    : String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, nameOrPath));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const resolved = fs.realpathSync(candidate);
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch {}
  }
  throw new Error(`Required executable not found: ${nameOrPath}`);
}

function gitMetadata(cwd) {
  const branch = runCommand("git", ["branch", "--show-current"], { cwd, timeout: 5_000 });
  const head = runCommand("git", ["rev-parse", "HEAD"], { cwd, timeout: 5_000 });
  return {
    branch: branch.status === 0 ? branch.stdout.trim() || null : null,
    head: head.status === 0 ? head.stdout.trim() || null : null
  };
}

function workerVersion(binary, cwd, family = "claude") {
  const result = runCommand(binary, ["--version"], { cwd, timeout: 10_000 });
  if (result.error || result.status !== 0) throw new Error(`${family === "codex" ? "Codex" : "Claude"} runtime version probe failed`);
  return String(result.stdout || result.stderr).trim().split(/\r?\n/)[0];
}

function readJson(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error(`unsafe bridge artifact: ${file}`);
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function diagnosticMessage(error) {
  return redact(error?.message ?? error ?? "Unknown bridge artifact error").slice(0, 2_048);
}

// process.stdout reports a failed write (a closed pipe, a full disk) through the write callback and an
// "error" event, never as an exception. A command's output is the delivery of the results it carries,
// so a write is finished only when the chunk was flushed, and a failed one rejects with the stream's
// own error.
function writeStdout(text) {
  return new Promise((resolve, reject) => {
    const stream = process.stdout;
    let streamError = null;
    const onError = (error) => { streamError ??= error; };
    stream.on("error", onError);
    stream.write(text, (error) => {
      // The "error" event follows the callback by a tick, so the listener outlives it.
      setImmediate(() => stream.off("error", onError));
      const failure = error ?? streamError;
      if (failure) reject(failure);
      else resolve();
    });
  });
}

function renderOutput(payload, json) {
  if (json) return `${JSON.stringify(payload, null, 2)}\n`;
  const lines = [`Bridge job: ${payload.jobId ?? "n/a"}`];
  if (payload.claudeCapabilities) {
    const { effortLevels, flags } = payload.claudeCapabilities;
    lines.push(`Claude CLI efforts: ${effortLevels?.join(", ") ?? "not advertised"}`);
    lines.push(`Claude CLI flags: ${flags.join(", ") || "not advertised"}`);
    if (payload.claudeApplied) lines.push(`Claude worker default: ${payload.claudeApplied.model}`);
    for (const model of payload.claudeModels ?? []) {
      lines.push(`Claude ${model.id}: ${model.supportedEfforts?.join(", ") || "not advertised"}`);
    }
  }
  if (Array.isArray(payload.codexModels)) {
    for (const model of payload.codexModels) {
      const efforts = model.supportedReasoningEfforts.map((entry) => entry.reasoningEffort);
      lines.push(`Codex ${model.id}${model.isDefault ? " (default)" : ""}: ${efforts.join(", ") || "host default"}`);
    }
  }
  for (const warning of payload.warnings ?? []) {
    if (warning.code === "effort-unsupported") {
      lines.push(`Warning: ${warning.model} does not support ${warning.effort}. Using the host's effort.`);
    }
  }
  for (const [key, value] of Object.entries(payload)) {
    if (key === "jobId" || value == null || typeof value === "object") continue;
    lines.push(`${key}: ${redact(value)}`);
  }
  return `${lines.join("\n")}\n`;
}

// Resolves once the output was written; rejects when the write failed.
async function output(payload, json, write = writeStdout) {
  await write(renderOutput(payload, json));
}

function stateOptions(options) {
  return options["state-dir"] ? { stateRoot: path.resolve(options["state-dir"]) } : {};
}

function requireJobId(positionals) {
  const jobId = positionals[0];
  if (!JOB_PATTERN.test(jobId ?? "")) throw usageError("A full ccb_ bridge job id is required");
  return jobId;
}

function artifacts(jobId, options) {
  const jobDir = bridgeState.resolveBridgeJobDir(jobId, options);
  return {
    jobDir,
    brokerSpec: path.join(jobDir, "broker-spec.json"),
    brokerHeartbeat: path.join(jobDir, "broker-heartbeat.json"),
    stdout: path.join(jobDir, "runtime", "stdout.jsonl"),
    stderr: path.join(jobDir, "runtime", "stderr.log"),
    brokerLog: path.join(jobDir, "broker.log")
  };
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error?.code === "EPERM") return true;
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

function readProcessArgv(pid, deps = {}) {
  if (process.platform === "linux") {
    const contents = (deps.readFileSync ?? fs.readFileSync)(`/proc/${pid}/cmdline`);
    return contents.toString("utf8").split("\0").filter((entry) => entry.length > 0);
  }
  if (process.platform === "darwin") {
    const result = (deps.spawnSync ?? spawnSync)("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 5_000
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
      throw result.error ?? new Error(`Unable to inspect broker process ${pid}`);
    }
    return result.stdout.replace(/[\r\n]+$/, "");
  }
  throw new Error(`Exact broker process inspection is unavailable on ${process.platform}`);
}

function exactBrokerProcess(jobId, files, heartbeat, deps = {}) {
  if (heartbeat?.jobId !== jobId || !Number.isInteger(heartbeat?.brokerPid)) return false;
  if (!(deps.processAlive ?? processAlive)(heartbeat.brokerPid)) return false;
  const expected = [deps.nodeBinary ?? process.execPath, deps.brokerScript ?? BROKER_SCRIPT, "--spec", files.brokerSpec];
  const observed = (deps.readProcessArgv ?? readProcessArgv)(heartbeat.brokerPid, deps);
  if (Array.isArray(observed)) {
    return observed.length === expected.length && observed.every((value, index) => value === expected[index]);
  }
  return observed === expected.join(" ");
}

export function startBroker(jobId, options, deps = {}) {
  const files = artifacts(jobId, options);
  const nodeBinary = deps.nodeBinary ?? process.execPath;
  const brokerScript = deps.brokerScript ?? BROKER_SCRIPT;
  const release = (deps.acquireQueuedLock ?? acquireQueuedLock)(path.join(
    bridgeState.resolveBridgeStateRoot(options), "locks", `broker-start-${jobId}`
  ));
  try {
    const heartbeat = readJson(files.brokerHeartbeat);
    if (heartbeat && Number.isInteger(heartbeat.brokerPid) && (deps.processAlive ?? processAlive)(heartbeat.brokerPid)) {
      if (exactBrokerProcess(jobId, files, heartbeat, deps)) {
        return { started: false, pid: heartbeat.brokerPid, reason: "already-running" };
      }
    }
    if (!fs.existsSync(files.brokerSpec)) throw new Error(`Bridge broker spec is unavailable for ${jobId}`);
    const discoveredPid = (deps.discoverBrokerPid ?? ((candidateNode, candidateBroker, specFile) =>
      discoverBrokerProcess(candidateNode, candidateBroker, specFile, deps.listProcesses ?? runCommand)
    ))(nodeBinary, brokerScript, files.brokerSpec);
    if (Number.isInteger(discoveredPid) && discoveredPid > 0) {
      return { started: false, pid: discoveredPid, reason: "reconciled-before-heartbeat" };
    }
    const pid = (deps.spawnDetached ?? spawnDetached)(nodeBinary, [brokerScript, "--spec", files.brokerSpec], {
      cwd: files.jobDir,
      logFile: files.brokerLog,
      env: { ...(deps.env ?? process.env), [AUTO_RECOVERY_GUARD]: "1" }
    });
    deps.afterBrokerSpawn?.({ jobId, pid, specFile: files.brokerSpec });
    return { started: true, pid };
  } finally {
    release();
  }
}

function snapshot(jobId, options, { tolerateReceiptError = false } = {}) {
  const files = artifacts(jobId, options);
  const state = bridgeState.getBridgeJob(jobId, options);
  const request = bridgeState.readBridgeRequest(jobId, options);
  const brokerAuthority = bridgeState.getBridgeBrokerAuthority(jobId, options);
  const events = bridgeState.readBridgeEvents(jobId, options);
  const answeredQuestionIds = new Set(events
    .filter((event) => event.type === `${request.origin.family ?? "codex"}_message` && event.payload.replyTo)
    .map((event) => event.payload.replyTo));
  const pendingQuestions = events
    .filter((event) => event.type === "question" && !answeredQuestionIds.has(event.payload.questionId))
    .map((event) => event.payload);
  const nextQuestion = pendingQuestions[0] ?? null;
  const artifactErrors = [];
  let receipt = null;
  try {
    receipt = readReceipt(jobId, { ...options, brokerAuthority });
  } catch (error) {
    if (!tolerateReceiptError) throw error;
    artifactErrors.push({ artifact: "receipt", message: diagnosticMessage(error) });
  }
  let delivery = null;
  try {
    delivery = readDelivery(jobId, { ...options, brokerAuthority });
  } catch (error) {
    if (!tolerateReceiptError) throw error;
    artifactErrors.push({ artifact: "delivery", message: diagnosticMessage(error) });
  }
  const result = bridgeState.readBridgeResult(jobId, options);
  return {
    schemaVersion: request.schemaVersion,
    jobId,
    status: state.status,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    terminalAt: state.terminalAt,
    tmuxSession: state.dispatch?.tmuxSession ?? null,
    ...(request.schemaVersion === 1
      ? { claudeSessionId: state.dispatch?.claudeSessionId ?? null }
      : { workerFamily: request.worker.family,
          workerSessionId: result?.workerSessionId ??
            (state.dispatch ? readJson(path.join(files.jobDir, "runtime", "identity.json"))?.workerSessionId ??
              request.execution.workerSessionId : null) }),
    cancellationRequested: Boolean(state.cancelRequestedAt),
    pendingQuestionCount: pendingQuestions.length,
    pendingQuestionId: nextQuestion?.questionId ?? null,
    pendingQuestionText: nextQuestion?.text ?? null,
    pendingQuestions,
    broker: readJson(files.brokerHeartbeat),
    receipt,
    // The v1 receipt keeps delivery "pending" while a result waits in the
    // inbox; the queue and its last error come from the durable delivery file.
    deliveryQueue: ["inbox", "inbox_claimed"].includes(delivery?.state) ? "inbox" : null,
    lastError: delivery && delivery.state !== "acknowledged" ? delivery.lastError ?? null : null,
    result,
    artifactErrors
  };
}

function unreadableSnapshot(jobId, error) {
  return {
    schemaVersion: 1,
    jobId,
    status: "unreadable",
    createdAt: null,
    updatedAt: null,
    terminalAt: null,
    tmuxSession: null,
    claudeSessionId: null,
    cancellationRequested: false,
    pendingQuestionCount: 0,
    pendingQuestionId: null,
    pendingQuestionText: null,
    pendingQuestions: [],
    broker: null,
    receipt: null,
    deliveryQueue: null,
    lastError: null,
    result: null,
    artifactErrors: [{ artifact: "job", message: diagnosticMessage(error) }]
  };
}

// A job is settled once its result is terminal and its delivery is final. `holding` is the origin's
// own command that has claimed the delivery and is about to write it: the output that follows is
// the delivery, so the job is ready to be written although the acknowledgement is still to come.
function snapshotSettled(current, { holding = false } = {}) {
  if (!TERMINAL.has(current.status) || !current.result) return false;
  const deliveryFinal = holding || ["acknowledged", "failed"].includes(current.receipt?.delivery?.state);
  if (current.status !== "completed") return deliveryFinal;
  return deliveryFinal && ["passed", "failed"].includes(current.receipt?.verification?.state);
}

function listBridgeJobIds(options) {
  const jobsDir = path.join(bridgeState.resolveBridgeStateRoot(options), "jobs");
  try {
    return fs.readdirSync(jobsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && JOB_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

function claudeOriginSession(env = process.env) {
  return env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CODEX_COMPANION_SESSION_ID || null;
}

function originMatchesScope(origin, scope) {
  const a = origin?.family ? origin : { family: "codex", threadId: origin?.codexThreadId, accountHome: null };
  const b = scope?.family ? scope : { family: "codex", threadId: scope?.codexThreadId, accountHome: null };
  return Boolean(a.threadId && a.threadId === b.threadId && a.family === b.family && (a.accountHome ?? null) === (b.accountHome ?? null));
}

export function autoRecoverBridgeJobs(bridgeOptions, scope, deps = {}, excludedJobIds = new Set()) {
  if (deps.autoRecoveryGuarded === true || process.env[AUTO_RECOVERY_GUARD] === "1" || !(scope?.threadId ?? scope?.codexThreadId)) {
    return { inspected: 0, attempted: 0, started: 0, jobs: [], errors: [] };
  }
  const jobs = [];
  const errors = [];
  let attempted = 0;
  let inspected = 0;
  const candidates = listBridgeJobIds(bridgeOptions).reverse().slice(0, AUTO_RECOVERY_SCAN_LIMIT);
  for (const jobId of candidates) {
    if (attempted >= AUTO_RECOVERY_START_LIMIT) break;
    inspected += 1;
    if (excludedJobIds.has(jobId)) continue;
    try {
      const request = bridgeState.readBridgeRequest(jobId, bridgeOptions);
      if (!originMatchesScope(request.origin, scope)) continue;
      const current = snapshot(jobId, bridgeOptions);
      if (snapshotSettled(current)) continue;
      attempted += 1;
      const broker = startBroker(jobId, bridgeOptions, deps);
      jobs.push({ jobId, started: broker.started, pid: broker.pid ?? null, reason: broker.reason ?? null });
    } catch (error) {
      errors.push({ jobId, message: redact(error?.message ?? error).slice(0, 320) });
    }
  }
  return {
    inspected,
    attempted,
    started: jobs.filter((job) => job.started).length,
    jobs,
    errors
  };
}

function originCoordination(bridgeOptions) {
  return createBridgeCoordinationOperations({
    ...bridgeOptions,
    brokerAuthorityForJob: (candidate) => bridgeState.getBridgeBrokerAuthority(candidate, bridgeOptions)
  });
}

// The results one origin command delivers in its own output. The output is the delivery, so the
// command claims a result, writes, and only then acknowledges it: `confirm()` after the write
// finished, `release()` when it failed, so a result that was never written is never recorded as
// delivered. `queued` is what the output carries. A claim that nobody confirms or releases (a
// command killed between the two) lapses after its claim TTL, and the next origin command claims
// the result again.
function createOriginDelivery() {
  const queued = [];
  const held = [];
  return {
    queued,
    hold(result, claim) {
      queued.push(result);
      held.push({ jobId: result.jobId, ...claim });
    },
    holds: (jobId) => held.some((claim) => claim.jobId === jobId),
    async confirm() {
      while (held.length > 0) await held.shift().acknowledge();
    },
    async release() {
      while (held.length > 0) {
        try {
          await held.shift().release();
        } catch {
          // The claim lapses after its TTL and the next origin command claims the result again; the
          // write's own error is the one to report.
        }
      }
    }
  };
}

// Claims every result queued for one exact origin, holding each until the output that carries it
// was written.
async function claimOriginQueue(coordination, origin, delivery) {
  for (let index = 0; index < QUEUE_DRAIN_LIMIT; index += 1) {
    const claim = await claimBridgeInboxResult({ origin, stateOperations: coordination });
    if (claim === null) return;
    delivery.hold(claim.result, claim);
  }
}

// Runs the step that writes a command's output, then acknowledges what it delivered. A failure
// before or during the write puts the claimed results back, so the next origin command delivers
// them.
async function writeToOrigin(delivery, step) {
  try {
    await step();
  } catch (error) {
    await delivery.release();
    throw error;
  }
  await delivery.confirm();
}

// Read-only scan of the inbox for one Codex thread: the origins, and the ids of
// the jobs, whose result is queued for it. Nothing is claimed. It covers the
// newest AUTO_RECOVERY_SCAN_LIMIT jobs and the jobs the command names, so a
// command that asks about one older job still finds that job's queued result.
function queuedForThread(bridgeOptions, codexThreadId, namedJobIds = []) {
  const found = { origins: new Map(), jobIds: new Set() };
  if (!codexThreadId) return found;
  const scope = typeof codexThreadId === "string" ? { codexThreadId } : codexThreadId;
  const coordination = originCoordination(bridgeOptions);
  const scanned = new Set([...namedJobIds, ...listBridgeJobIds(bridgeOptions).reverse().slice(0, AUTO_RECOVERY_SCAN_LIMIT)]);
  for (const jobId of scanned) {
    try {
      const { origin } = bridgeState.readBridgeRequest(jobId, bridgeOptions);
      if (!originMatchesScope(origin, scope)) continue;
      if (!["inbox", "inbox_claimed"].includes(coordination.readDelivery(jobId)?.state)) continue;
      found.origins.set(JSON.stringify(origin), origin);
      found.jobIds.add(jobId);
    } catch {
      // An unreadable job is reported by status and list; the scan skips it.
    }
  }
  return found;
}

// Claims every result queued for this Codex thread, bounded like auto-recovery plus the jobs the
// command names, and holds them for `delivery`. A command calls it immediately before it writes its
// output, never at its start, so a command that ends before the write (a timeout, a signal, an
// error) has claimed nothing and the results stay queued for the next origin command. The claim is
// acknowledged only after the write finished (`writeToOrigin`).
async function claimOriginThreadQueue(bridgeOptions, codexThreadId, namedJobIds, delivery) {
  const { origins } = queuedForThread(bridgeOptions, codexThreadId, namedJobIds);
  if (origins.size === 0) return;
  const coordination = originCoordination(bridgeOptions);
  for (const origin of origins.values()) await claimOriginQueue(coordination, origin, delivery);
}

// The job's result as the origin receives it, read before an acknowledgement
// so a result that cannot be described is never acknowledged.
function describeDeliveredResult(jobId, origin, bridgeOptions) {
  const brokerAuthority = bridgeState.getBridgeBrokerAuthority(jobId, bridgeOptions);
  return describeBridgeResult({
    result: bridgeState.readBridgeResult(jobId, bridgeOptions),
    receipt: readReceipt(jobId, { ...bridgeOptions, brokerAuthority }),
    origin
  });
}

// The origin's own `wait` holds the job's waiter lease, which makes it the delivery route. It claims
// the delivery the broker handed to its lease, or the job's queued result, and holds the claim in
// `delivery`: the output it writes next is the delivery, and the claim is acknowledged only after
// that write. What it holds is carried in `delivery.queued`, so the output has it in plain text as
// well as in --json.
function createOriginWaiter(jobId, bridgeOptions, delivery) {
  const coordination = originCoordination(bridgeOptions);
  const { origin } = bridgeState.readBridgeRequest(jobId, bridgeOptions);
  let leaseId = null;
  let refreshAt = 0;
  return {
    async settle() {
      if (Date.now() >= refreshAt) {
        const lease = coordination.acquireWaiterLease(jobId, { leaseId, pid: process.pid });
        leaseId = lease.acquired ? lease.leaseId : null;
        refreshAt = Date.now() + BRIDGE_WAITER_LEASE.refreshMs;
      }
      if (delivery.holds(jobId)) return;
      const current = coordination.readDelivery(jobId);
      if (leaseId !== null && current?.state === "claimed" && current.route === "waiter") {
        // Described before anything is acknowledged, so a result that cannot be described never is.
        const delivered = describeDeliveredResult(jobId, origin, bridgeOptions);
        const claimId = current.deliveryClaimId;
        delivery.hold(delivered, {
          async acknowledge() {
            const acknowledgedAt = new Date().toISOString();
            coordination.acknowledgeDelivery(jobId, claimId, { route: "waiter", deliveredAt: acknowledgedAt, acknowledgedAt });
          },
          // The claim lapses after its TTL and the broker delivers again, so a failed write
          // records nothing.
          async release() {}
        });
      } else if (current?.state === "inbox") {
        await claimOriginQueue(coordination, origin, delivery);
      }
    },
    release() {
      if (leaseId !== null) coordination.releaseWaiterLease(jobId, leaseId);
    }
  };
}

// `queued` holds the results this command delivers to the origin thread. In --json the payload
// already carries the full result of its own job, so only other jobs' results are listed under
// queuedResults. One write carries everything, so a failed write failed the whole delivery.
async function outputWithQueuedResults(payload, queued, origin, json, write = writeStdout) {
  if (queued.length === 0) return output(payload, json, write);
  if (json) {
    const carriedJobId = payload.result == null ? null : payload.jobId;
    const others = queued.filter((entry) => entry.jobId !== carriedJobId);
    return output(others.length === 0 ? payload : { ...payload, queuedResults: others }, json, write);
  }
  const destination = origin?.family === "claude" ? "Claude session" : "Codex thread";
  await write(
    `Bridge results delivered to this ${destination}:\n${queued.map((entry) => redact(entry.prompt)).join("\n\n")}\n\n` +
    renderOutput(payload, json)
  );
}

async function delegate(argv, deps) {
  const { options, positionals } = parse(argv, {
    booleanOptions: ["json", "wait", "live-origin"],
    valueOptions: ["schema-version", "origin-family", "worker-family", "task-family", "config", "path", "repo-root", "permitted-root", "profile", "agent", "agents-json", "agents-file", "model", "effort", "timeout", "accept", "verify-command", "thread-id", "turn-id", "prompt", "state-dir", "tmux", "claude", "codex", "interval", "max-repairs", "plugin-dir", "mcp-config", "add-dir", "setting-sources"],
    repeatableValueOptions: ["accept", "verify-command", "plugin-dir", "mcp-config", "add-dir"]
  });
  const routing = await resolveCliRouting(options);
  const configuredVerificationCommands = verificationCommands(options["verify-command"]);
  if (configuredVerificationCommands.length === 0) {
    throw usageError("delegate requires at least one origin-supplied --verify-command JSON argv array");
  }
  const maxRepairs = boundedInteger(options["max-repairs"], routing.maxRepairs ?? 0, "max-repairs", { minimum: 0, maximum: 1 });
  const cwd = fs.realpathSync(path.resolve(options.path ?? process.cwd()));
  const repoRoot = fs.realpathSync(path.resolve(options["repo-root"] ?? cwd));
  const permittedRoot = fs.realpathSync(path.resolve(options["permitted-root"] ?? repoRoot));
  const userPrompt = options.prompt ?? positionals.join(" ").trim();
  if (!userPrompt) throw usageError("delegate requires --prompt <text> or positional task text");
  const codexThreadId = options["thread-id"] ?? (routing.originFamily === "claude" ? claudeOriginSession() : process.env.CODEX_THREAD_ID);
  if (!codexThreadId) throw usageError("delegate requires --thread-id or the origin session environment variable for durable result routing");
  const claudeBinary = resolveExecutable(options.claude ?? "claude");
  const tmuxBinary = resolveExecutable(options.tmux ?? "tmux");
  const codexBinary = resolveExecutable(options.codex ?? "codex");
  const metadata = gitMetadata(repoRoot);
  const accept = options.accept == null ? ["Complete the requested task and report repository-native validation evidence."]
    : (Array.isArray(options.accept) ? options.accept : [options.accept]);
  const proposed = buildBridgeRequest({
    agent: options.agent,
    agents: options["agents-json"],
    agentsFile: options["agents-file"],
    ...(routing.version === 2 ? {
      schemaVersion: 2, originFamily: routing.originFamily, workerFamily: routing.workerFamily,
      threadId: codexThreadId, turnId: options["turn-id"] ?? null,
      taskFamily: options["task-family"], model: routing.model, effort: routing.effort,
      profile: routing.profile, routing: routing.routing,
      accountHome: (routing.originFamily === "claude" ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME) ?? null
    } : { model: options.model ?? "opus", effort: options.effort ?? "high", profile: options.profile ?? "standard" }),
    executor: "tmux",
    workspace: "current",
    workspacePath: cwd,
    permittedRoot,
    timeout: integer(options.timeout, 1_800, "timeout"),
    codexThreadId,
    codexTurnId: options["turn-id"] ?? process.env.CODEX_TURN_ID ?? null,
    cwd,
    repoRoot,
    branch: metadata.branch,
    head: metadata.head,
    resolvedRuntimeVersion: workerVersion(routing.workerFamily === "codex" ? codexBinary : claudeBinary, cwd, routing.workerFamily),
    promptFile: "runtime/prompt.txt",
    acceptance: accept,
    pluginDirs: options["plugin-dir"],
    mcpConfigs: options["mcp-config"],
    addDirs: options["add-dir"],
    settingSources: options["setting-sources"]
  });
  const workerEnv = routing.version === 2 ? await resolveWorkerEnvironment(routing.extensions, proposed) : {};
  const request = routing.version === 2 ? await applyWorkerCapabilities(proposed, {
    codexBinary, workerEnv, explicitEffort: options.effort != null, discover: deps.discoverCodexModels
  }) : proposed;
  const bridgeOptions = { ...stateOptions(options), ...(routing.version === 2 ? { extensions: describeBridgeExtensions(routing.extensions) } : {}) };
  // A result queued for this thread is claimed when the output below is
  // written; until then recovery leaves its job alone instead of restarting its
  // broker, and a delegate that fails first leaves the result queued.
  autoRecoverBridgeJobs(bridgeOptions, request.origin, deps, queuedForThread(bridgeOptions, request.origin).jobIds);
  const created = bridgeState.createBridgeJob(request, bridgeOptions);
  const files = artifacts(request.jobId, bridgeOptions);
  const prompt = buildBridgeWorkerPrompt({ request, userPrompt });
  persistBridgeBrokerSpec(files.brokerSpec, {
    schemaVersion: request.schemaVersion,
    ...(routing.version === 2 ? { extensions: recordBridgeExtensions(routing.extensions), workerEnv, liveOrigin: Boolean(options["live-origin"] || options.wait) } : {}),
    jobId: request.jobId,
    stateRoot: bridgeState.resolveBridgeStateRoot(bridgeOptions),
    jobDir: files.jobDir,
    prompt,
    workerCapabilityToken: created.capabilityToken,
    tmuxBinary,
    claudeBinary,
    codexBinary,
    nodeBinary: fs.realpathSync(process.execPath),
    envBinary: fs.realpathSync("/usr/bin/env"),
    heartbeatFile: files.brokerHeartbeat,
    intervalMs: integer(options.interval, 500, "interval"),
    maxRepairs,
    verificationCommands: configuredVerificationCommands,
    securityRequirements: {}
  });
  const broker = startBroker(request.jobId, bridgeOptions, deps);
  const delivery = createOriginDelivery();
  await writeToOrigin(delivery, async () => {
    await claimOriginThreadQueue(bridgeOptions, request.origin, [], delivery);
    await outputWithQueuedResults({
      schemaVersion: request.schemaVersion,
      jobId: request.jobId,
      status: "accepted",
      ...(request.routing?.warnings?.length ? { warnings: request.routing.warnings } : {}),
      profile: request.execution.profile,
      containment: request.execution.profile === "host" ? "host settings" : request.execution.profile === "trusted-autonomous" ? "cooperative same-UID host trust; not a security sandbox" : request.schemaVersion === 2 && request.worker.family === "codex" ? "profile-enforced Codex permissions" : "profile-enforced Claude permissions",
      tmuxSession: request.execution.tmuxSession,
      brokerPid: broker.pid,
      monitor: "detached durable broker",
      next: `codex-claude wait ${request.jobId}`
    }, delivery.queued, request.origin, options.json, deps.write);
  });
  if (options.wait) {
    return waitForJob(request.jobId, bridgeOptions, { json: options.json, originCaller: true, threadId: request.origin }, deps);
  }
  return 0;
}

async function waitForJob(jobId, bridgeOptions, options, deps = {}) {
  // The origin's output is the delivery for the results queued for its thread. They are claimed
  // here, immediately before the write and never earlier, and acknowledged only after it, so a wait
  // that times out, is interrupted or fails to write leaves them queued.
  const delivery = createOriginDelivery();
  const emit = (payload) => writeToOrigin(delivery, async () => {
    if (options.originCaller === true) await claimOriginThreadQueue(bridgeOptions, options.threadId, [jobId], delivery);
    await outputWithQueuedResults(payload, delivery.queued, options.threadId, options.json, deps.write);
  });
  // Only the origin's own wait becomes the delivery route; any other caller
  // observes and never acknowledges.
  const originWaiter = options.originCaller === true ? createOriginWaiter(jobId, bridgeOptions, delivery) : null;
  // This wait holds the job's delivery: the output it writes next is the delivery.
  const ready = (current) => snapshotSettled(current, { holding: delivery.holds(jobId) });
  // The exit code reports the state after the acknowledgement that follows the write.
  const finish = async (payload) => {
    await emit(payload);
    const final = snapshot(jobId, bridgeOptions);
    if (final.status !== "completed") return 3;
    return final.receipt?.verification?.state === "passed" && final.receipt?.delivery?.state === "acknowledged" ? 0 : 3;
  };
  try {
    await originWaiter?.settle();
    const initial = snapshot(jobId, bridgeOptions);
    if (!TERMINAL.has(initial.status) && initial.pendingQuestionCount > 0) {
      await emit(initial);
      return 4;
    }
    if (ready(initial)) return await finish(initial);
    startBroker(jobId, bridgeOptions, deps);
    const timeoutSeconds = integer(options.timeout, 86_400, "timeout");
    const deadline = Date.now() + timeoutSeconds * 1_000;
    while (Date.now() < deadline) {
      await originWaiter?.settle();
      const current = snapshot(jobId, bridgeOptions);
      if (!TERMINAL.has(current.status) && current.pendingQuestionCount > 0) {
        await emit(current);
        return 4;
      }
      if (ready(current)) return await finish(current);
      await (deps.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))))(250);
    }
    throw new Error(`Timed out waiting for bridge job ${jobId}`);
  } catch (error) {
    // Anything still claimed (a wait that ended after it claimed, before it wrote) goes back.
    await delivery.release();
    throw error;
  } finally {
    originWaiter?.release();
  }
}

function tail(file, bytes = 64 * 1024) {
  return readLogRange(file, null, bytes).text;
}

function readLogRange(file, start, maximumBytes = 64 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error?.code === "ENOENT") return { text: "", offset: 0 };
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`unsafe bridge log: ${file}`);
    const offset = start === null ? Math.max(0, stat.size - maximumBytes) : stat.size < start ? 0 : start;
    const length = Math.min(maximumBytes, stat.size - offset);
    if (length <= 0) return { text: "", offset };
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
    return { text: redact(buffer.subarray(0, bytesRead).toString("utf8")), offset: offset + bytesRead };
  } finally { fs.closeSync(fd); }
}

export async function followBridgeLog(file, options = {}) {
  const write = options.write ?? ((text) => process.stdout.write(text));
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const now = options.now ?? (() => Date.now());
  const timeoutMs = boundedInteger(options.timeoutMs, 300_000, "follow timeout", { minimum: 1, maximum: 3_600_000 });
  const pollMs = boundedInteger(options.pollMs, 250, "follow poll interval", { minimum: 50, maximum: 5_000 });
  const deadline = now() + timeoutMs;
  const initial = readLogRange(file, null);
  let offset = initial.offset;
  if (initial.text) write(initial.text);

  while (now() < deadline) {
    const chunk = readLogRange(file, offset);
    offset = chunk.offset;
    if (chunk.text) write(chunk.text);
    if (!chunk.text && options.isTerminal?.()) return { reason: "terminal", offset };
    await sleep(pollMs);
  }
  return { reason: "timeout", offset };
}

export async function handleBridgeCommand(command, argv, deps = {}) {
  if (!BRIDGE_COMMANDS.has(command)) return false;
  if (command === "delegate") return delegate(argv, deps);
  const { options, positionals } = parse(argv, {
    booleanOptions: ["json", "stderr", "broker", "exec", "wait", "follow", "all", "apply",
      ...(command === "bridge-doctor" ? ["models"] : [])],
    valueOptions: ["thread-id", "origin-family", "state-dir", "timeout", "reason", "lines", "message", "poll-interval", "question-id", "older-than-days", "limit",
      ...(command === "bridge-doctor" ? ["codex", "claude"] : [])]
  });
  const bridgeOptions = stateOptions(options);
  let originCaller = false;
  let callerThreadId = null;

  if (command !== "recover" && command !== "gc" && command !== "bridge-doctor") {
    const targetJobId = JOB_PATTERN.test(positionals[0] ?? "") ? positionals[0] : null;
    let targetOrigin = null;
    if (targetJobId) {
      try { targetOrigin = bridgeState.readBridgeRequest(targetJobId, bridgeOptions).origin; } catch {}
    }
    const family = options["origin-family"] ?? targetOrigin?.family ?? "codex";
    const threadId = options["thread-id"] ?? (family === "claude" ? claudeOriginSession() : deps.codexThreadId ?? process.env.CODEX_THREAD_ID) ?? null;
    callerThreadId = targetOrigin?.family ? { family, threadId, accountHome: (family === "claude" ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME) ?? null } : threadId;
    // The caller is the job's origin when its Codex thread is the one that
    // delegated the job. Its wait and status print the thread's queued results
    // in their own output, claiming them only when they write it. Until then
    // recovery leaves those jobs alone, so a result delivered here restarts no
    // broker, and a command that ends first leaves the results queued.
    originCaller = originMatchesScope(targetOrigin, typeof callerThreadId === "string" ? { codexThreadId: callerThreadId } : callerThreadId);
    const excluded = originCaller && (command === "wait" || command === "status")
      ? new Set(queuedForThread(bridgeOptions, callerThreadId, targetJobId ? [targetJobId] : []).jobIds)
      : new Set();
    let scope = deps.codexOrigin ?? targetOrigin;
    if (!scope && callerThreadId) scope = typeof callerThreadId === "string" ? { codexThreadId: callerThreadId } : callerThreadId;
    const commandStartsTarget = new Set(["wait", "cancel", "send"]);
    if (targetJobId && commandStartsTarget.has(command)) excluded.add(targetJobId);
    autoRecoverBridgeJobs(bridgeOptions, scope, deps, excluded);
  }

  if (command === "bridge-doctor") {
    let tmux = null;
    let claude = null;
    let codex = null;
    try { tmux = resolveExecutable("tmux"); } catch {}
    try { claude = resolveExecutable(options.claude ?? "claude"); } catch {}
    try { codex = resolveExecutable(options.codex ?? "codex"); } catch {}
    const compatibility = inspectBridgeRuntimeCompatibility({ stateOptions: bridgeOptions, codexBinary: codex ?? undefined });
    const payload = {
      schemaVersion: 1,
      jobId: null,
      ready: compatibility.ready && Boolean(tmux && claude && codex),
      runtimeReady: compatibility.ready,
      tmuxAvailable: Boolean(tmux),
      claudeAvailable: Boolean(claude),
      codexAvailable: Boolean(codex),
      independentVerifierReady: compatibility.ready && Boolean(codex),
      trustedAutonomousContainment: "cooperative same-UID host trust; not a security sandbox",
      sandboxAutonomousAvailable: false,
      monitoring: "detached broker with durable heartbeats, leases, and explicit recovery"
    };
    if (options.models) {
      const cwd = process.cwd();
      payload.claudeVersion = null;
      payload.claudeModelDiscovery = "unavailable";
      payload.codexVersion = null;
      payload.codexModels = null;
      payload.codexModelDiscovery = "unavailable";
      // Doctor is diagnostic. A failed probe must not suppress the other
      // provider's results or print private configuration from an error.
      try {
        if (claude) {
          payload.claudeVersion = workerVersion(claude, cwd, "claude");
          const help = runCommand(claude, ["--help"], { cwd, timeout: 10_000 });
          if (help.error || help.status !== 0) throw new Error("Claude help failed");
          payload.claudeCapabilities = parseClaudeCapabilities(help.stdout);
          const catalog = payload.claudeCapabilities.flags.includes("--input-format")
            ? discoverClaudeModels({ claudeBinary: claude, cwd, env: workerEnvironment({}, "claude") })
            : null;
          payload.claudeModels = catalog?.models ?? null;
          payload.claudeApplied = catalog?.applied ?? null;
          if (catalog) payload.claudeModelDiscovery = "available";
        }
      } catch {
        payload.ready = false;
        payload.claudeModelDiscovery = "failed";
        payload.claudeDiagnostic = "Could not inspect Claude Code. Check the selected executable and configuration.";
      }
      try {
        if (codex) {
          payload.codexVersion = workerVersion(codex, cwd, "codex");
          const discover = deps.discoverCodexModels ?? discoverCodexModels;
          payload.codexModels = await discover({ codexBinary: codex, cwd, env: workerEnvironment({}, "codex") });
          if (payload.codexModels !== null) payload.codexModelDiscovery = "available";
        }
      } catch {
        payload.ready = false;
        payload.codexModelDiscovery = "failed";
        payload.codexDiagnostic = "Could not inspect Codex. Check the selected CLI and its app-server support.";
      }
    }
    await output(payload, options.json, deps.write);
    return payload.ready ? 0 : 2;
  }
  if (command === "list") {
    const jobs = listBridgeJobIds(bridgeOptions).map((jobId) => {
      try {
        return snapshot(jobId, bridgeOptions, { tolerateReceiptError: true });
      } catch (error) {
        return unreadableSnapshot(jobId, error);
      }
    });
    if (options.json) (deps.write ?? ((text) => process.stdout.write(text)))(`${JSON.stringify({ schemaVersion: 1, jobs }, null, 2)}\n`);
    else if (jobs.length === 0) (deps.write ?? ((text) => process.stdout.write(text)))("No bridge jobs.\n");
    else (deps.write ?? ((text) => process.stdout.write(text)))(`${jobs.map((job) => `${job.jobId}\t${job.status}\t${job.updatedAt}`).join("\n")}\n`);
    return 0;
  }
  if (command === "gc") {
    if (positionals.length > 0) throw usageError("gc does not accept a job id");
    const olderThanDays = boundedInteger(options["older-than-days"], 30, "older-than-days", { minimum: 1, maximum: 3_650 });
    const limit = boundedInteger(options.limit, GC_APPLY_LIMIT, "limit", { minimum: 1, maximum: GC_APPLY_LIMIT });
    const olderThanMs = olderThanDays * 24 * 60 * 60 * 1_000;
    const nowMs = Date.now();
    const scannedJobIds = listBridgeJobIds(bridgeOptions).slice(0, GC_SCAN_LIMIT);
    const candidates = scannedJobIds.filter((jobId) => {
      try {
        const state = bridgeState.getBridgeJob(jobId, bridgeOptions);
        return TERMINAL.has(state.status) && state.terminalAt && nowMs - Date.parse(state.terminalAt) >= olderThanMs;
      } catch {
        return false;
      }
    }).slice(0, limit);
    const removed = options.apply ? bridgeState.collectBridgeJobs({
      ...bridgeOptions,
      olderThanMs,
      nowMs,
      candidateJobIds: candidates,
      brokerAuthorityForJob: (jobId) => bridgeState.getBridgeBrokerAuthority(jobId, bridgeOptions)
    }) : [];
    const payload = {
      schemaVersion: 1,
      dryRun: !options.apply,
      olderThanDays,
      scanLimit: GC_SCAN_LIMIT,
      applyLimit: limit,
      scanned: scannedJobIds.length,
      candidates,
      removed
    };
    if (options.json) (deps.write ?? ((text) => process.stdout.write(text)))(`${JSON.stringify(payload, null, 2)}\n`);
    else if (!options.apply) (deps.write ?? ((text) => process.stdout.write(text)))(candidates.length === 0
      ? "No expired terminal bridge jobs. Dry run; nothing removed.\n"
      : `${candidates.join("\n")}\nDry run; rerun with --apply to remove up to ${limit} listed jobs.\n`);
    else (deps.write ?? ((text) => process.stdout.write(text)))(removed.length === 0
      ? "No expired terminal bridge jobs removed.\n"
      : `${removed.join("\n")}\nRemoved ${removed.length} expired terminal bridge job(s).\n`);
    return 0;
  }
  if (command === "recover" && options.all) {
    if (positionals.length > 0) throw usageError("recover --all does not accept a job id");
    const recovered = [];
    const errors = [];
    for (const jobId of listBridgeJobIds(bridgeOptions)) {
      try {
        const authority = bridgeState.getBridgeBrokerAuthority(jobId, bridgeOptions);
        const state = bridgeState.recoverBridgeJob(jobId, { ...bridgeOptions, brokerAuthority: authority });
        const current = snapshot(jobId, bridgeOptions, { tolerateReceiptError: true });
        if (current.artifactErrors.length > 0) {
          errors.push({
            jobId,
            message: current.artifactErrors.map((entry) => `${entry.artifact}: ${entry.message}`).join("; ")
          });
          continue;
        }
        const broker = snapshotSettled(current)
          ? { started: false, pid: null, reason: "settled" }
          : startBroker(jobId, bridgeOptions, deps);
        recovered.push({ jobId, status: state.status, brokerStarted: broker.started, brokerPid: broker.pid ?? null, reason: broker.reason ?? null });
      } catch (error) {
        errors.push({ jobId, message: diagnosticMessage(error) });
      }
    }
    if (options.json) (deps.write ?? ((text) => process.stdout.write(text)))(`${JSON.stringify({ schemaVersion: 1, recovered, errors }, null, 2)}\n`);
    else if (recovered.length === 0 && errors.length === 0) (deps.write ?? ((text) => process.stdout.write(text)))("No bridge jobs to recover.\n");
    else {
      const lines = [
        ...recovered.map((item) => `${item.jobId}\t${item.status}\t${item.brokerStarted ? "broker-started" : item.reason}`),
        ...errors.map((item) => `${item.jobId}\terror\t${item.message}`)
      ];
      (deps.write ?? ((text) => process.stdout.write(text)))(`${lines.join("\n")}\n`);
    }
    return errors.length === 0 ? 0 : 3;
  }
  const jobId = requireJobId(positionals);
  if (command === "wait") return waitForJob(jobId, bridgeOptions, { ...options, originCaller, threadId: callerThreadId }, deps);
  if (command === "status") {
    // Claim before the snapshot, so a queued job's own status already carries its result; the
    // result is acknowledged once this output was written, and the snapshot shows it in flight.
    const delivery = createOriginDelivery();
    await writeToOrigin(delivery, async () => {
      if (originCaller) await claimOriginThreadQueue(bridgeOptions, callerThreadId, [jobId], delivery);
      await outputWithQueuedResults(snapshot(jobId, bridgeOptions, { tolerateReceiptError: true }), delivery.queued, callerThreadId, options.json, deps.write);
    });
    return 0;
  }
  if (command === "logs") {
    const files = artifacts(jobId, bridgeOptions);
    const selected = options.broker ? files.brokerLog : (options.stderr ? files.stderr : files.stdout);
    if (options.follow) {
      await followBridgeLog(selected, {
        write: deps.write,
        sleep: deps.sleep,
        now: deps.now,
        timeoutMs: boundedInteger(options.timeout, 300, "timeout", { minimum: 1, maximum: 3_600 }) * 1_000,
        pollMs: boundedInteger(options["poll-interval"], 250, "poll-interval", { minimum: 50, maximum: 5_000 }),
        isTerminal: () => TERMINAL.has(bridgeState.getBridgeJob(jobId, bridgeOptions).status)
      });
    } else {
      (deps.write ?? ((text) => process.stdout.write(text)))(tail(selected));
    }
    return 0;
  }
  if (command === "cancel") {
    const authority = bridgeState.getBridgeBrokerAuthority(jobId, bridgeOptions);
    const state = bridgeState.requestBridgeCancellation(jobId, options.reason ?? "Cancellation requested by Codex bridge CLI", {
      ...bridgeOptions, brokerAuthority: authority
    });
    startBroker(jobId, bridgeOptions, deps);
    await output({ schemaVersion: 1, jobId, status: state.status, cancellation: "requested; broker confirmation pending" }, options.json, deps.write);
    return 0;
  }
  if (command === "recover") {
    const authority = bridgeState.getBridgeBrokerAuthority(jobId, bridgeOptions);
    const state = bridgeState.recoverBridgeJob(jobId, { ...bridgeOptions, brokerAuthority: authority });
    const broker = snapshotSettled(snapshot(jobId, bridgeOptions))
      ? { started: false, pid: null, reason: "settled" }
      : startBroker(jobId, bridgeOptions, deps);
    await output({ schemaVersion: 1, jobId, status: state.status, brokerStarted: broker.started, brokerPid: broker.pid, reason: broker.reason }, options.json, deps.write);
    return 0;
  }
  if (command === "attach") {
    const state = bridgeState.getBridgeJob(jobId, bridgeOptions);
    const session = state.dispatch?.tmuxSession ?? bridgeState.readBridgeRequest(jobId, bridgeOptions).execution.tmuxSession;
    if (!options.exec) {
      await output({ schemaVersion: 1, jobId, tmuxSession: session, command: `tmux attach-session -t =${session}`, note: "observation only; input can interfere with the managed worker" }, options.json, deps.write);
      return 0;
    }
    const result = (deps.spawnSync ?? spawnSync)(resolveExecutable("tmux"), ["attach-session", "-t", `=${session}`], { stdio: "inherit" });
    return result.status ?? 1;
  }
  if (command === "send") {
    const state = bridgeState.getBridgeJob(jobId, bridgeOptions);
    if (TERMINAL.has(state.status)) throw new Error(`Cannot send to terminal bridge job ${jobId} (${state.status})`);
    const questionId = options["question-id"] ?? null;
    if (questionId !== null) {
      const current = snapshot(jobId, bridgeOptions);
      if (!current.pendingQuestions.some((question) => question.questionId === questionId)) {
        throw new Error(`No pending Claude question ${questionId} exists for ${jobId}`);
      }
    }
    const suppliedContent = options.message ?? positionals.slice(1).join(" ").trim();
    const content = questionId ? `[Answer to Claude question ${questionId}]\n${suppliedContent}` : suppliedContent;
    const request = bridgeState.readBridgeRequest(jobId, bridgeOptions);
    const originFamily = request.schemaVersion === 2 ? request.origin.family : "codex";
    const authority = bridgeState.getBridgeBrokerAuthority(jobId, bridgeOptions);
    const jobDir = artifacts(jobId, bridgeOptions).jobDir;
    const message = stageBridgeInput(jobDir, jobId, content);
    try {
      bridgeState.appendBridgeCodexMessage(jobId, {
        messageId: message.messageId,
        text: suppliedContent,
        contentSha256: message.contentSha256,
        ...(questionId ? { replyTo: questionId } : {})
      }, { ...bridgeOptions, brokerAuthority: authority });
    } catch (error) {
      let authorized = false;
      try {
        authorized = bridgeState.readBridgeEvents(jobId, bridgeOptions).some((event) =>
          event.type === `${originFamily}_message` &&
          event.sender === originFamily &&
          event.payload.messageId === message.messageId &&
          event.payload.contentSha256 === message.contentSha256
        );
      } catch {
        authorized = false;
      }
      if (!authorized) {
        discardStagedBridgeInput(jobDir, message);
        throw error;
      }
    }
    commitBridgeInput(jobDir, message);
    startBroker(jobId, bridgeOptions, deps);
    const readAcknowledgement = () => {
      const identity = request.schemaVersion === 2 && request.worker.family === "codex"
        ? readJson(path.join(jobDir, "runtime", "identity.json")) : null;
      return readBridgeInputAck(jobDir, message.messageId, {
        expectedMessage: message,
        ...(request.schemaVersion === 2 && request.worker.family === "codex"
          ? { workerSessionId: identity?.workerSessionId ?? undefined }
          : { claudeSessionId: state.dispatch?.claudeSessionId })
      });
    };
    let acknowledgement = readAcknowledgement();
    if (options.wait) {
      const deadline = Date.now() + integer(options.timeout, 60, "timeout") * 1_000;
      while (!acknowledgement && Date.now() < deadline) {
        const current = bridgeState.getBridgeJob(jobId, bridgeOptions);
        if (TERMINAL.has(current.status)) break;
        await (deps.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))))(50);
        acknowledgement = readAcknowledgement();
      }
      if (!acknowledgement) throw new Error(`Bridge input ${message.messageId} was not replay-acknowledged before timeout or worker exit`);
    }
    await output({
      schemaVersion: request.schemaVersion,
      jobId,
      status: acknowledgement ? "observed" : "queued",
      messageId: message.messageId,
      ...(request.schemaVersion === 2 ? { workerSessionId: acknowledgement?.workerSessionId ?? (request.worker.family === "claude" ? state.dispatch?.claudeSessionId : readJson(path.join(jobDir, "runtime", "identity.json"))?.workerSessionId) ?? null } : { claudeSessionId: acknowledgement?.claudeSessionId ?? state.dispatch?.claudeSessionId ?? null }),
      acknowledgement: acknowledgement ? (request.worker.family === "codex" ? "Codex accepted steering for the expected turn" : "Claude replayed the user event in the authoritative session") : "pending"
    }, options.json, deps.write);
    return 0;
  }
  return false;
}

export function isBridgeJobInvocation(argv) {
  return argv.some((value) => JOB_PATTERN.test(value));
}
