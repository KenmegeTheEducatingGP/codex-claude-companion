import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverCodexModels, parseClaudeCapabilities } from "../scripts/lib/bridge-models.mjs";

test("Claude discovery uses only control messages and reports model metadata without settings", async () => {
  const { discoverClaudeModels } = await import("../scripts/lib/bridge-models.mjs");
  const result = discoverClaudeModels({ claudeBinary: "fixture", cwd: process.cwd(), env: {}, run: (_bin, args, opts) => {
    assert.ok(args.includes("--no-session-persistence"));
    const requests = opts.inputData.trim().split("\n").map(JSON.parse);
    assert.deepEqual(requests.map(msg => msg.type), ["control_request", "control_request"]);
    assert.deepEqual(requests.map(msg => msg.request.subtype), ["initialize", "get_settings"]);
    const stdout = requests.map(({ request_id }, index) => JSON.stringify({
      type: "control_response", response: { request_id, subtype: "success", response: index === 0
        ? { account: "private", models: [{ value: "host", supportedEffortLevels: ["high"], description: "private" }] }
        : { applied: { model: "host", effort: "high" }, sources: ["private"] } }
    })).join("\n");
    return { status: 0, stdout };
  } });
  assert.deepEqual(result, {
    models: [{ id: "host", supportedEfforts: ["high"] }], applied: { model: "host", effort: "high" }
  });
});

test("Claude capabilities come from the chosen CLI's help, not an account entitlement guess", () => {
  assert.deepEqual(
    parseClaudeCapabilities(`
    --effort <level>      Effort level for the current session
                          (low, high, future-mode)
    --input-format <format>   Input format
    --json-schema <schema>    Schema
    --replay-user-messages    Echo
  `),
    {
      effortLevels: ["low", "high", "future-mode"],
      flags: ["--effort", "--input-format", "--json-schema", "--replay-user-messages"]
    }
  );
  assert.deepEqual(parseClaudeCapabilities("unknown help format"), { effortLevels: null, flags: [] });
});

async function run(mode, timeoutMs = 1500) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-model-test-"));
  const binary = path.join(dir, "fake-codex");
  const log = path.join(dir, "requests");
  fs.writeFileSync(
    binary,
    `#!${process.execPath}\n` +
      String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const log = process.env.TEST_LOG;
readline.createInterface({input: process.stdin}).on('line', line => {
 const msg = JSON.parse(line); fs.appendFileSync(log, JSON.stringify({args: process.argv.slice(2), home: process.env.CODEX_HOME, ...msg}) + '\n');
 if (msg.method === 'initialized') return;
 if (msg.method === 'initialize') { if (process.env.MODE !== 'init-timeout') console.log(JSON.stringify({id:msg.id,result:{}})); return; }
 if (process.env.MODE === 'timeout') return;
 if (process.env.MODE === 'missing') { console.log(JSON.stringify({id:msg.id,error:{code:-32601,message:'missing'}})); return; }
 if (process.env.MODE === 'error') { console.log(JSON.stringify({id:msg.id,error:{code:-32000,message:'secret'}})); return; }
 if (process.env.MODE === 'malformed') { console.log(JSON.stringify({id:msg.id,result:{data:[{}]}})); return; }
 const model = {id:'id',model:'model',isDefault:true,defaultReasoningEffort:'future',supportedReasoningEfforts:msg.params.cursor ? [] : [{reasoningEffort:'future',description:'private'}],extra:'private'};
 console.log(JSON.stringify({id:msg.id,result:{data:[model],nextCursor: process.env.MODE === 'repeat' ? 'next' : (msg.params.cursor ? null : 'next')}}));
});
`
  );
  fs.chmodSync(binary, 0o755);
  try {
    const result = await discoverCodexModels({
      codexBinary: binary,
      cwd: dir,
      env: { ...process.env, CODEX_HOME: dir, TEST_LOG: log, MODE: mode },
      timeoutMs
    }).then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    return {
      ...result,
      requests: fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [],
      dir
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("paginates the selected binary and home, sanitizing future and empty effort options", async () => {
  const { value, requests, dir } = await run("ok");
  assert.deepEqual(value, [
    {
      id: "id",
      model: "model",
      isDefault: true,
      defaultReasoningEffort: "future",
      supportedReasoningEfforts: [{ reasoningEffort: "future" }]
    },
    {
      id: "id",
      model: "model",
      isDefault: true,
      defaultReasoningEffort: "future",
      supportedReasoningEfforts: []
    }
  ]);
  assert.deepEqual(
    requests.map((x) => x.method),
    ["initialize", "initialized", "model/list", "model/list"]
  );
  assert.ok(requests.every((x) => x.home === dir && x.args[0] === "app-server"));
  assert.deepEqual(
    requests.filter((x) => x.method === "model/list").map((x) => x.params),
    [
      { cursor: null, includeHidden: false },
      { cursor: "next", includeHidden: false }
    ]
  );
});

test("only missing model/list is unsupported; other failures are safe", async () => {
  assert.equal((await run("missing")).value, null);
  assert.match((await run("malformed")).error.message, /Malformed/);
  assert.match((await run("repeat")).error.message, /Repeated/);
  assert.equal((await run("error")).error.message, "Codex model discovery failed.");
});

test("times out both initialization and model listing", async () => {
  for (const mode of ["init-timeout", "timeout"]) {
    const { error } = await run(mode, 200);
    assert.match(error.message, /timed out/);
  }
});
