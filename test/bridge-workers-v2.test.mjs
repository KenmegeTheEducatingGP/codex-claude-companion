import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";

test("direct app-server uses the selected executable", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-app-server-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, "selected-codex");
  fs.writeFileSync(
    binary,
    `#!/usr/bin/env node
const readline = require("node:readline");
if (process.argv[2] !== "app-server") process.exit(2);
readline.createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.id !== undefined) process.stdout.write(JSON.stringify({ id: message.id, result: { selected: true } }) + "\\n");
});
`,
    { mode: 0o700 }
  );
  const client = await CodexAppServerClient.connect(dir, { disableBroker: true, codexBinary: binary });
  try {
    assert.deepEqual(await client.request("thread/start", {}), { selected: true });
  } finally {
    await client.close();
  }
});
