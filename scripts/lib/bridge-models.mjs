import { CodexAppServerClient } from "../../plugins/codex/scripts/lib/app-server.mjs";
import { runCommand } from "./process.mjs";

const nonempty = (value) => typeof value === "string" && value.trim().length > 0;

// Only called by the opt-in doctor probe. The vendor's full control replies
// include account and settings data and must never enter diagnostic output.
export function discoverClaudeModels({ claudeBinary, cwd, env, run = runCommand }) {
  const inputData = ["initialize", "get_settings"].map(subtype =>
    JSON.stringify({ type: "control_request", request_id: subtype, request: { subtype } })
  ).join("\n") + "\n";
  const outcome = run(claudeBinary, [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json",
    "--verbose", "--strict-mcp-config", "--tools", "", "--no-session-persistence"
  ], { cwd, env, inputData, timeout: 12_000 });
  if (outcome.error || outcome.status !== 0) return null;
  let models = null;
  let applied = null;
  for (const line of outcome.stdout.split("\n")) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const reply = message?.response;
    if (message?.type !== "control_response" || reply?.subtype !== "success") continue;
    const data = reply.response;
    if (reply.request_id === "initialize" && Array.isArray(data?.models)) {
      models = data.models.filter(item => nonempty(item?.value)).map(item => ({
        id: item.value,
        supportedEfforts: Array.isArray(item.supportedEffortLevels)
          ? item.supportedEffortLevels.filter(nonempty) : null
      }));
    }
    if (reply.request_id === "get_settings" && nonempty(data?.applied?.model)) {
      applied = { model: data.applied.model, effort: nonempty(data.applied.effort) ? data.applied.effort : null };
    }
  }
  return models || applied ? { models, applied } : null;
}

// Help advertises flags and effort syntax, not which models an account owns.
export function parseClaudeCapabilities(help) {
  const advertised = new Set(Array.from(help.matchAll(/^\s*(?:-\w,\s*)?(--[\w-]+)/gm), (match) => match[1]));
  const flags = [
    "--effort",
    "--input-format",
    "--json-schema",
    "--model",
    "--output-format",
    "--permission-mode",
    "--replay-user-messages",
    "--setting-sources"
  ].filter((flag) => advertised.has(flag));
  const levels = help.match(/^\s*--effort\s+<[^>]+>[^()\n]*\s*\(([\w, -]+)\)/m)?.[1];
  const effortLevels = levels?.split(",").map((level) => level.trim());
  return {
    effortLevels: effortLevels?.every((level) => /^[\w-]+$/.test(level)) ? effortLevels : null,
    flags
  };
}

function sanitizeModel(item) {
  if (
    !item ||
    typeof item !== "object" ||
    Array.isArray(item) ||
    !nonempty(item.id) ||
    !nonempty(item.model) ||
    typeof item.isDefault !== "boolean" ||
    !nonempty(item.defaultReasoningEffort) ||
    !Array.isArray(item.supportedReasoningEfforts) ||
    item.supportedReasoningEfforts.some(
      (option) => !option || typeof option !== "object" || !nonempty(option.reasoningEffort)
    )
  ) {
    throw new Error("Malformed codex model/list response.");
  }
  return {
    id: item.id,
    model: item.model,
    isDefault: item.isDefault,
    defaultReasoningEffort: item.defaultReasoningEffort,
    supportedReasoningEfforts: item.supportedReasoningEfforts.map(({ reasoningEffort }) => ({
      reasoningEffort
    }))
  };
}

/** Read the selected Codex account's model catalog without starting a thread or turn. */
export async function discoverCodexModels({ codexBinary, cwd, env, timeoutMs = 10000 } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid model discovery timeout.");
  const controller = new AbortController();
  let client;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    if (client) void client.close().catch(() => {});
  }, timeoutMs);
  try {
    client = await CodexAppServerClient.connect(cwd, {
      codexBinary,
      env,
      disableBroker: true,
      signal: controller.signal
    });
    const models = [];
    const seen = new Set();
    let cursor = null;
    do {
      let page;
      try {
        page = await client.request("model/list", { cursor, includeHidden: false });
      } catch (error) {
        if (!timedOut && error?.rpcCode === -32601) return null;
        throw error;
      }
      if (
        !page ||
        typeof page !== "object" ||
        !Array.isArray(page.data) ||
        (page.nextCursor != null && !nonempty(page.nextCursor))
      ) {
        throw new Error("Malformed codex model/list response.");
      }
      models.push(...page.data.map(sanitizeModel));
      cursor = page.nextCursor ?? null;
      if (cursor !== null) {
        if (seen.has(cursor)) throw new Error("Repeated codex model/list cursor.");
        seen.add(cursor);
      }
    } while (cursor !== null);
    return models;
  } catch (error) {
    if (timedOut) throw new Error("Codex model discovery timed out.");
    if (
      error?.message === "Malformed codex model/list response." ||
      error?.message === "Repeated codex model/list cursor."
    )
      throw error;
    throw new Error("Codex model discovery failed.");
  } finally {
    clearTimeout(timer);
    if (client) await client.close().catch(() => {});
  }
}
