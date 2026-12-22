// Test-only preload inherited through the CLI. Only the bundled broker
// watches the test connection. No process lookup or cross-process signals.
const net = require("node:net");
const path = require("node:path");

const endpoint = process.env.TEST_BROKER_OWNER;
const broker = path.resolve(__dirname, "../plugins/codex/scripts/app-server-broker.mjs");
if (endpoint && process.argv[1] === broker && process.argv[2] === "serve") {
  const owner = net.createConnection(endpoint);
  owner.unref();
  // The test may already have exited before the detached process started.
  owner.on("error", () => owner.destroy());
  owner.once("close", () => {
    // Do not let a stalled initialization or an open client keep the test
    // broker alive indefinitely if graceful shutdown cannot finish.
    setTimeout(() => process.exit(1), 5000).unref();
    // Let the broker finish initialization and install its shutdown handler.
    // It owns closing the app-server and removing its endpoint and PID file.
    const stop = () => {
      if (!process.emit("SIGTERM")) setTimeout(stop, 50).unref();
    };
    stop();
  });
}
