#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "../../plugins/codex/scripts/lib/app-server.mjs";
import { validateBridgeRequestContract } from "./bridge-contracts.mjs";
import { resolveFamilyProfile } from "./bridge-policy.mjs";
import {
  initializeBridgeInput,
  recoverAuthorizedBridgeInput,
  listPendingBridgeInput,
  writeBridgeInputAck
} from "./bridge-input.mjs";
import { readBridgeEvents } from "./bridge-state.mjs";
import { forceTerminateProcessTree } from "./tmux-executor.mjs";
import { reloadBridgeExtensions, checkResolvedModel } from "./bridge-extensions.mjs";

const allowedEnv = new Set([
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "CODEX_HOME"
]);
function privateRead(file) {
  if (!path.isAbsolute(file)) throw new Error("private file path must be absolute");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.size > 16 * 1024 * 1024 || (process.platform !== "win32" && s.mode & 0o077))
      throw new Error("expected bounded private regular file");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
function atomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function sandboxName(value) {
  return (
    {
      readOnly: "read-only",
      workspaceWrite: "workspace-write",
      dangerFullAccess: "danger-full-access",
      externalSandbox: "external-sandbox"
    }[value?.type] ?? (typeof value === "string" ? value : null)
  );
}

function approvalPolicyName(policy) {
  if (typeof policy === "string" && policy.trim()) return policy;
  // The full policy remains in the private thread/start record. The v2
  // receipt has a string field for the policy name.
  const granular = policy?.granular;
  if (granular && ["mcp_elicitations", "rules", "sandbox_approval"].every(
    key => typeof granular[key] === "boolean"
  )) return "granular";
  return null;
}

async function runCodexWorkerInner(spec, ownership) {
  if (spec.brokerAuthority !== undefined || !/^[A-Za-z0-9_-]{43}$/.test(spec.workerCapabilityToken ?? ""))
    throw new Error("invalid runner authority");
  const request = JSON.parse(fs.readFileSync(spec.requestFile, "utf8"));
  validateBridgeRequestContract(request);
  if (
    request.schemaVersion !== 2 ||
    request.worker.family !== "codex" ||
    request.worker.provider !== "openai"
  )
    throw new Error("runner requires a Codex v2 request");
  const params = resolveFamilyProfile(request.execution.profile, "codex").workerParams;
  if (JSON.stringify(params) !== JSON.stringify(request.execution.effectiveWorkerParams))
    throw new Error("profile parameters do not match request");
  const claimed = `${spec.environmentFile}.consuming-${process.pid}`;
  fs.renameSync(spec.environmentFile, claimed);
  let env;
  try {
    env = JSON.parse(privateRead(claimed));
  } finally {
    fs.unlinkSync(claimed);
  }
  if (
    !env ||
    typeof env !== "object" ||
    Array.isArray(env) ||
    Object.entries(env).some(
      ([k, v]) =>
        (!allowedEnv.has(k) &&
          !["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"].includes(k)) ||
        typeof v !== "string"
    )
  )
    throw new Error("invalid runner environment");
  env = Object.fromEntries(Object.entries(env).filter(([key]) => allowedEnv.has(key)));
  const prompt = privateRead(path.resolve(spec.promptFile));
  const loaded = await reloadBridgeExtensions(spec.extensions ?? []);
  if (loaded.changed.length || loaded.extensions.some((e, i) => e.name !== spec.extensions[i].name))
    throw new Error("runner extension drift detected");
  const identity = {
    workerPid: process.pid,
    claudeSessionId: request.jobId,
    workerSessionId: null,
    startedAt: new Date().toISOString(),
    requestedPermissionMode: null,
    effectivePermissionMode: null,
    permissionVerification: "pending",
    accountHomes: { claudeConfigDir: null, codexHome: env.CODEX_HOME ? path.basename(env.CODEX_HOME) : null }
  };
  let client,
    connecting,
    threadId,
    turnId,
    error = null,
    timedOut = false,
    cancelled = false,
    effective = null,
    finalText = "";
  let stopResolve;
  const stopped = new Promise((resolve) => {
    stopResolve = resolve;
  });
  const controller = new AbortController();
  const stop = (why) => {
    if (error) return;
    error = why;
    controller.abort();
    timedOut = why === "timeout";
    cancelled = why === "cancelled";
    stopResolve();
  };
  const timers = [];
  const signalHandlers = new Map();
  const heartbeat = () => {
    try {
      atomic(spec.heartbeatFile, { workerPid: process.pid, timestamp: new Date().toISOString() });
    } catch (e) {
      stop(e.message);
    }
  };
  try {
    atomic(spec.identityFile, identity);
    heartbeat();
    timers.push(setInterval(heartbeat, Math.max(100, spec.heartbeatIntervalMs ?? 1000)));
    timers.push(
      setInterval(() => {
        if (!spec.cancelFile) return;
        try {
          JSON.parse(privateRead(spec.cancelFile));
          fs.unlinkSync(spec.cancelFile);
          stop("cancelled");
        } catch (e) {
          if (e.code !== "ENOENT") stop(e.message);
        }
      }, 25)
    );
    timers.push(setTimeout(() => stop("timeout"), request.execution.timeoutSeconds * 1000));
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const fn = () => stop(`runner received ${sig}`);
      signalHandlers.set(sig, fn);
      process.once(sig, fn);
    }
    const race = (p) =>
      Promise.race([
        p,
        stopped.then(() => {
          throw new Error(error);
        })
      ]);
    connecting = CodexAppServerClient.connect(request.execution.canonicalWorkspacePath, {
      disableBroker: true,
      codexBinary: spec.codexBinary,
      onOwnedProcessGroup(pid) {
        ownership.pgid = pid;
        ownership.treeTerminated = false;
      },
      env,
      signal: controller.signal
    });
    connecting.then(
      (c) => {
        if (error && c !== client) void c.close();
      },
      () => {}
    );
    client = await race(connecting);
    if (!Number.isInteger(client.proc?.pid) || client.proc.pid <= 0)
      throw new Error("direct Codex app-server child identity unavailable");
    identity.codexPid = client.proc.pid;
    atomic(spec.identityFile, identity);
    const events = [];
    let wake;
    client.setNotificationHandler((event) => {
      events.push(event);
      if (wake) {
        wake();
        wake = null;
      }
    });
    const start = await race(
      client.request("thread/start", {
        cwd: request.execution.canonicalWorkspacePath,
        ...(request.worker.model ? { model: request.worker.model } : {}),
        ...params
      })
    );
    threadId = start.thread?.id;
    if (typeof threadId !== "string" || !threadId) throw new Error("thread/start missing thread id");
    identity.workerSessionId = threadId;
    atomic(`${spec.identityFile}.thread-start.json`, start);
    atomic(spec.identityFile, identity);
    if (typeof start.model !== "string" || !start.model)
      throw new Error("thread/start missing resolved model");
    const decision = await race(
      checkResolvedModel(loaded.extensions, { family: "codex", model: start.model, phase: "launch" })
    );
    if (!decision.ok) throw new Error(`runner model rejected: ${decision.reason}`);
    if (request.worker.model && start.model !== request.worker.model)
      throw new Error("resolved model mismatch");
    const sandbox = sandboxName(start.sandbox);
    const approvalPolicy = approvalPolicyName(start.approvalPolicy);
    if (!sandbox || !approvalPolicy)
      throw new Error("thread/start missing effective settings");
    if (
      (params.sandbox && params.sandbox !== sandbox) ||
      (params.approvalPolicy && params.approvalPolicy !== approvalPolicy)
    )
      throw new Error("effective profile mismatch");
    effective = {
      sandbox,
      approvalPolicy,
      permissionMode: null,
      model: start.model,
      effort: request.worker.effort ?? start.reasoningEffort ?? null
    };
    identity.permissionVerification = "verified";
    atomic(spec.identityFile, identity);
    const turn = await race(
      client.request("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt, text_elements: [] }],
        ...(request.worker.effort ? { effort: request.worker.effort } : {})
      })
    );
    turnId = turn.turn?.id;
    if (!turnId) throw new Error("turn/start missing turn id");
    let done = false;
    const jobDir = path.dirname(path.dirname(path.resolve(spec.requestFile)));
    const inputPaths = initializeBridgeInput(jobDir);
    const attempted = new Set();
    const pump = async () => {
      if (
        ![inputPaths.stagingDir, inputPaths.queueDir].some((dir) =>
          fs.readdirSync(dir).some((name) => name.endsWith(".json"))
        )
      )
        return;
      const authorizedEvents = readBridgeEvents(request.jobId, {
        stateRoot: path.dirname(path.dirname(jobDir))
      });
      recoverAuthorizedBridgeInput(jobDir, request.jobId, authorizedEvents, request.origin.family);
      for (const message of listPendingBridgeInput(jobDir, request.jobId, {
        authorizedEvents,
        originFamily: request.origin.family,
        workerSessionId: threadId
      })) {
        if (attempted.has(message.messageId)) continue;
        attempted.add(message.messageId);
        // A persisted claim prevents a restart from replaying an ambiguous request.
        const claim = path.join(inputPaths.inputRoot, `steer-${message.messageId}.claim`);
        let fd;
        try {
          fd = fs.openSync(claim, "wx", 0o600);
        } catch (e) {
          if (e.code === "EEXIST") throw new Error(`ambiguous steer claim: ${message.messageId}`);
          throw e;
        }
        try {
          fs.writeFileSync(fd, JSON.stringify({ threadId, turnId, messageId: message.messageId }));
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        const dirFd = fs.openSync(inputPaths.inputRoot, "r");
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
        const response = await race(
          client.request("turn/steer", {
            threadId,
            expectedTurnId: turnId,
            input: [{ type: "text", text: message.content, text_elements: [] }]
          })
        );
        if (response?.turnId !== turnId) throw new Error("turn/steer returned unexpected turn id");
        writeBridgeInputAck(jobDir, message, {
          workerSessionId: threadId,
          turnId,
          observedEventType: "turn/steer"
        });
      }
    };
    while (!done) {
      while (events.length) {
        const event = events.shift();
        const p = event.params ?? {};
        if (p.threadId !== threadId) continue;
        if (event.method === "item/completed" && p.turnId === turnId && p.item?.type === "agentMessage")
          finalText = p.item.text ?? "";
        if (event.method === "turn/completed" && p.turn?.id === turnId) {
          if (p.turn.status !== "completed") throw new Error(`turn ${p.turn.status ?? "failed"}`);
          done = true;
          break;
        }
      }
      if (!done) {
        await pump();
        await race(
          Promise.race([
            new Promise((resolve) => {
              wake = resolve;
              setTimeout(resolve, 50);
            }),
            client.exitPromise.then(() => {
              throw new Error("app-server exited before completion");
            })
          ])
        );
      }
    }
    if (!finalText) throw new Error("turn completed without final message");
    fs.appendFileSync(
      spec.stdoutFile,
      JSON.stringify({ type: "result", session_id: threadId, result: finalText, is_error: false }) + "\n",
      { mode: 0o600 }
    );
  } catch (e) {
    error ??= String(e.message ?? e);
  } finally {
    for (const timer of timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    for (const [sig, fn] of signalHandlers) process.off(sig, fn);
    if (!client && connecting) await connecting.catch(() => {});
    if (client) {
      if (error && threadId && turnId) {
        let timer;
        try {
          await Promise.race([
            client.request("turn/interrupt", { threadId, turnId }),
            new Promise(resolve => { timer = setTimeout(resolve, spec.timeoutGraceMs ?? 2000); })
          ]);
        } catch {
          // A closed server can reject synchronously. Still reap its group.
        } finally {
          clearTimeout(timer);
        }
      }
      await client.close().catch(() => {
        ownership.treeTerminated = false;
        error ??= "Codex app-server shutdown failed";
      });
    }
    // Closing the protocol connection only waits for the direct child.
    // Its own group may still contain commands started during the turn.
    if (ownership.pgid) {
      ownership.treeTerminated = await forceTerminateProcessTree(ownership.pgid, spec.timeoutGraceMs ?? 500);
    }
    if (!ownership.treeTerminated) error = "Codex process tree cleanup unconfirmed";
    if (client?.stderr) fs.appendFileSync(spec.stderrFile, client.stderr, { mode: 0o600 });
  }
  const result = {
    workerPid: process.pid,
    claudeSessionId: request.jobId,
    workerSessionId: threadId ?? null,
    code: error ? 1 : 0,
    signal: null,
    error,
    timedOut,
    cancelled,
    treeTerminated: ownership.treeTerminated,
    exitedAt: new Date().toISOString(),
    effective
  };
  atomic(spec.exitFile, result);
  return result;
}
export async function runCodexWorker(spec) {
  const ownership = { pgid: null, treeTerminated: true };
  try {
    return await runCodexWorkerInner(spec, ownership);
  } catch (error) {
    const result = {
      workerPid: process.pid,
      claudeSessionId: null,
      workerSessionId: null,
      code: 1,
      signal: null,
      error: String(error.message ?? error),
      timedOut: false,
      cancelled: false,
      treeTerminated: ownership.treeTerminated,
      exitedAt: new Date().toISOString(),
      effective: null
    };
    if (spec.exitFile) atomic(spec.exitFile, result);
    return result;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--spec");
  if (i < 0 || !process.argv[i + 1]) {
    process.stderr.write("runner requires --spec <path>\n");
    process.exitCode = 1;
  } else
    runCodexWorker(JSON.parse(fs.readFileSync(path.resolve(process.argv[i + 1]), "utf8")))
      .then((r) => {
        process.exitCode = r.code;
      })
      .catch((e) => {
        process.stderr.write(`${e.stack ?? e}\n`);
        process.exitCode = 1;
      });
}
