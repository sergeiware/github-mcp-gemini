// Searches a repository that is too large to download in one call: a cached
// shallow copy under the data directory, searched with `git grep`.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { ToolError } from "./rpc.mjs";

const run = promisify(execFile);
const FETCH_LIMIT_MS = 10 * 60_000;

export function createCheckouts({ dataDir, cloneUrl = "https://github.com", tokenFor }) {
  const pending = new Map();

  async function env(owner) {
    const basic = Buffer.from(`x-access-token:${await tokenFor(owner)}`).toString("base64");
    return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
  }

  async function download(owner, repo, ref, gitDir, local) {
    fs.mkdirSync(gitDir, { recursive: true, mode: 0o700 });
    await run("git", ["init", "--quiet", "--bare", gitDir]);
    await run("git", ["--git-dir", gitDir, "fetch", "--quiet", "--depth", "1", "--no-tags", "--", `${cloneUrl}/${owner}/${repo}.git`, `+${ref}:${local}`], { env: await env(owner), timeout: FETCH_LIMIT_MS });
  }

  function fetchRef(owner, repo, ref) {
    const gitDir = path.join(dataDir, "repos", `${owner}--${repo}`.toLowerCase());
    const local = `refs/cache/${crypto.createHash("sha256").update(ref).digest("hex").slice(0, 32)}`;
    const key = `${gitDir} ${local}`;
    if (!pending.has(key)) {
      const done = download(owner, repo, ref, gitDir, local).finally(() => pending.delete(key));
      done.catch(() => {});
      pending.set(key, done);
    }
    return { gitDir, local, done: pending.get(key) };
  }

  async function grep({ owner, repo, ref, pattern, regex, ignoreCase, prefix, max, waitMs, timeMs }) {
    const { gitDir, local, done } = fetchRef(owner, repo, ref);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, "late"); });
    try {
      if ((await Promise.race([done, late])) === "late") {
        throw new ToolError(`${owner}/${repo} is large and its copy is still downloading. Nothing was searched yet. Call grep_repo again in one minute.`);
      }
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError(`The copy of ${owner}/${repo} at ${ref} could not be downloaded. Check that the ref exists.`);
    } finally {
      clearTimeout(timer);
    }
    const args = ["--git-dir", gitDir, "grep", "-n", "-I", "--no-color", "--full-name", regex ? "-P" : "-F"];
    if (ignoreCase) args.push("-i");
    args.push("-e", pattern, local, "--");
    if (prefix) args.push(`:(literal)${prefix.replace(/\/+$/, "")}`);
    return search(args, { local, max, timeMs });
  }

  function search(args, { local, max, timeMs }) {
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, { stdio: ["ignore", "pipe", "ignore"] });
      const hits = [];
      let rest = "";
      let stoppedAt = null;
      const stop = (why) => { stoppedAt ??= why; child.kill(); };
      const timer = setTimeout(stop, timeMs, "time");
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop().slice(0, 4_000);
        for (const line of lines) {
          if (stoppedAt) return;
          const m = /^(.+?):(\d+):(.*)$/.exec(line.slice(local.length + 1));
          if (m) hits.push(`${m[1]}:${m[2]}: ${m[3].trim().slice(0, 200)}`);
          if (hits.length >= max) stop("max_results");
        }
      });
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (!stoppedAt && code > 1) return reject(new ToolError("git could not run this search. Try a plain text pattern."));
        resolve({ hits, stoppedAt });
      });
    });
  }

  return { grep };
}
