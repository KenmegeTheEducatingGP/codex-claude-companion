import { checkCodexEffort, loadBridgeConfig, resolveRouting } from "./bridge-config.mjs";
import { toInternalRequest } from "./bridge-compat.mjs";
import { workerEnvironment } from "./tmux-executor.mjs";
import { discoverCodexModels } from "./bridge-models.mjs";
import { loadBridgeExtensions, checkResolvedModel, selectExtensionAccount } from "./bridge-extensions.mjs";

// Resolve all external configuration before a job directory is created.
export async function resolveCliRouting(options, env = process.env) {
  const configEnv = options.config ? { ...env, CODEX_CLAUDE_CONFIG: options.config } : env;
  const loaded = loadBridgeConfig({ env: configEnv });
  if (options.config && !loaded.exists) throw new Error("Explicit bridge config does not exist");
  const versionOption = options["schema-version"];
  if (versionOption != null && !["1", "2"].includes(String(versionOption)))
    throw new Error("schema-version must be 1 or 2");
  const hasV2Option =
    ["origin-family", "worker-family", "task-family", "live-origin"].some((key) => options[key] != null) ||
    options.profile === "host";
  const version = versionOption == null ? (loaded.exists || hasV2Option ? 2 : 1) : Number(versionOption);
  if (version === 1) {
    if (hasV2Option || options.config) throw new Error("v2 options require schema-version 2");
    return { version };
  }
  const extensions = await loadBridgeExtensions(loaded.config.extensions);
  const originFamily = options["origin-family"] ?? "codex";
  if (!["claude", "codex"].includes(originFamily)) throw new Error("origin-family must be claude or codex");
  const route = await resolveRouting(loaded.config, extensions, {
    taskFamily: options["task-family"] ?? null
  });
  const workerFamily =
    options["worker-family"] ??
    route.family ??
    loaded.config.defaults.workerFamily ??
    (originFamily === "claude" ? "codex" : "claude");
  if (workerFamily === originFamily) {
    throw new Error("Bridge origin and worker must belong to different families");
  }
  const compatible = route.family == null || route.family === workerFamily;
  const model = options.model ?? (compatible ? route.model : null);
  const effort = options.effort ?? (compatible ? route.effort : null);
  const check = await checkResolvedModel(extensions, { family: workerFamily, model, phase: "request" });
  if (!check.ok) throw new Error(`Resolved model refused by ${check.extension}: ${check.reason}`);
  return {
    version,
    originFamily,
    workerFamily,
    model,
    effort,
    extensions,
    maxRepairs: loaded.config.defaults.maxRepairs ?? 0,
    profile:
      options.profile ??
      loaded.config.presets[options.agent]?.profile ??
      loaded.config.defaults.profile ??
      "host",
    routing:
      options.model != null || options.effort != null || options["worker-family"] != null
        ? { source: "flag", reason: "Explicit CLI options override routing." }
        : {
            source: route.source,
            reason: route.reason,
            ...(route.warnings.length ? { warnings: route.warnings } : {})
          }
  };
}

export async function resolveWorkerEnvironment(extensions, request, environment = process.env) {
  const family = request.worker.family;
  const account = await selectExtensionAccount(extensions, { family, request, rateLimit: null });
  const allowedKey = family === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const env = account?.env ?? {};
  if (Object.keys(env).some((key) => key !== allowedKey)) {
    throw new Error(`Account selection for ${family} may only set ${allowedKey}`);
  }
  // An explicit null pins the CLI's default home across broker restarts.
  // A missing key still means ambient inheritance for legacy jobs.
  const workerEnv = { [allowedKey]: env[allowedKey] ?? (environment[allowedKey] || null) };
  workerEnvironment({ workerEnv, environment }, family);
  return workerEnv;
}

// Resolve the account first. A different account can expose a different model
// catalog. Recovery must replay the saved routing decision, not reselect it.
export async function applyWorkerCapabilities(request, { codexBinary, workerEnv, explicitEffort, discover }) {
  if (request.worker.family !== "codex" || request.worker.effort === null) return request;
  const listModels = discover ?? discoverCodexModels;
  const models = await listModels({
    codexBinary,
    cwd: request.execution.canonicalWorkspacePath,
    env: workerEnvironment({ workerEnv }, "codex")
  });
  const { model, effort } = request.worker;
  const checked = checkCodexEffort({ model, effort, warnings: [] }, "codex", { codex: { models } });
  if (!checked.warnings.length) return request;
  const warning = checked.warnings[0];
  if (explicitEffort) {
    throw new Error(
      `Codex model ${warning.model} does not support effort "${effort}". Supported: ${warning.supported.join(", ") || "host default only"}.`
    );
  }
  return toInternalRequest({
    ...request,
    worker: { ...request.worker, effort: checked.effort },
    routing: { ...request.routing, warnings: [...(request.routing.warnings ?? []), warning] }
  });
}
