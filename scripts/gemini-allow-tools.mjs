#!/usr/bin/env node
// Automate setting every tool on a custom Gemini connector (default: "GitHub")
// to "Allow" over Chrome DevTools Protocol (zero npm dependencies, Node >= 22).
//
// Usage:
//   node scripts/gemini-allow-tools.mjs [--connector GitHub] [--cdp-url http://127.0.0.1:9222] [--dry-run]

function parseArgs(argv) {
  const opts = { connector: "GitHub", cdpUrl: "http://127.0.0.1:9222", dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--connector" && argv[i + 1]) opts.connector = argv[++i];
    else if (a === "--cdp-url" && argv[i + 1]) opts.cdpUrl = argv[++i];
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node scripts/gemini-allow-tools.mjs [--connector GitHub] [--cdp-url http://127.0.0.1:9222] [--dry-run]");
      process.exit(0);
    }
  }
  return opts;
}

async function connectTarget(cdpUrl) {
  const res = await fetch(`${cdpUrl.replace(/\/+$/, "")}/json/list`);
  if (!res.ok) throw new Error(`CDP /json/list failed with HTTP ${res.status}`);
  const targets = await res.json();
  const page = targets.find((t) => t.type === "page" && String(t.url || "").includes("gemini.google.com"))
    || targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) {
    throw new Error("No open Chrome page target found. Start Chrome with --remote-debugging-port=9222 and open gemini.google.com.");
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async (expression) => {
    const out = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.text || "JS evaluation failed");
    return out.result?.value;
  };
  return { ws, send, evalJs };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { ws, send, evalJs } = await connectTarget(opts.cdpUrl);
  try {
    await send("Page.enable");
    const currentUrl = await evalJs("location.href");
    if (!String(currentUrl).includes("gemini.google.com")) {
      await send("Page.navigate", { url: "https://gemini.google.com/app" });
      await sleep(3000);
    }

    const report = await evalJs(`(() => {
      const want = ${JSON.stringify(opts.connector)};
      const dryRun = ${JSON.stringify(opts.dryRun)};
      const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
      const clickable = () => [...document.querySelectorAll("button, a, [role=button], [role=menuitem], [role=option], [role=radio], label")];
      const byExact = (label) => clickable().find((el) => norm(el.textContent) === label && el.offsetParent !== null);
      const allowBtn = byExact("Allow");
      const connectorEl = byExact(want);
      const result = {
        url: location.href,
        foundConnector: Boolean(connectorEl),
        foundAllow: Boolean(allowBtn),
        clicked: [],
      };
      if (!dryRun) {
        if (connectorEl && !allowBtn) {
          connectorEl.click();
          result.clicked.push("connector:" + want);
        }
        const afterAllow = byExact("Allow");
        if (afterAllow) {
          afterAllow.click();
          result.clicked.push("Allow");
        }
      }
      return result;
    })()`);

    if (!opts.dryRun && report.foundConnector && !report.foundAllow) {
      await sleep(1500);
      const second = await evalJs(`(() => {
        const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
        const btn = [...document.querySelectorAll("button, [role=button], [role=radio], [role=option], label")]
          .find((el) => norm(el.textContent) === "Allow" && el.offsetParent !== null);
        if (btn) {
          btn.click();
          return { clickedAllow: true };
        }
        return { clickedAllow: false };
      })()`);
      if (second.clickedAllow) report.clicked.push("Allow");
    }

    console.log(JSON.stringify(report, null, 2));
    if (!opts.dryRun && !report.clicked.includes("Allow")) {
      console.error("Open Gemini Settings -> Personalize -> Connectors (and open the connector if needed), then re-run this script.");
      process.exitCode = 1;
    }
  } finally {
    ws.close();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
