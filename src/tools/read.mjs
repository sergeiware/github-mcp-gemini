// Tools that read: repositories, trees, files, search. None of them changes
// anything on GitHub.
import { ToolError } from "../rpc.mjs";
import { seg, filePath } from "../github.mjs";
import { readTarGz } from "../tar.mjs";
import { ALWAYS, OWNER, REPO, REF, PER_PAGE, MAX_FILE_CHARS, MAX_FILE_LINES, MAX_TOTAL_CHARS, str, int, bool, list, oneOf, isBinary, day } from "./common.mjs";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const MAX_TREE_ENTRIES = 2_000;
const README_CHARS = 4_000;
const GREP_MAX_FILE = 1024 * 1024;
const GREP_MAX_LINE = 2_000;
const GREP_BUDGET_MS = 20_000;
const GREP_LARGE_REPO_KB = 50_000;
const GREP_FETCH_WAIT_MS = 25_000;

class MissingDirectory extends ToolError {
  constructor(dir, at) {
    super(`No directory ${dir} at ${at.ref} (commit ${at.sha.slice(0, 12)}).`);
  }
}

export function readTools(ctx) {
  const { gh, policy, appAuth, target, resolve, checkouts } = ctx;

  // GitHub shows a search only what one token can see, so a search with no owner
  // asks every installation. One that cannot answer does not hide the others.
  // The commit a branch points at according to the ref itself; null when the name is no branch.
  async function branchTip(base, name, signal) {
    try {
      return (await gh.get(`${base}/git/ref/heads/${filePath(name)}`, { signal })).object.sha;
    } catch {
      return null;
    }
  }

  async function search(path, owner, { signal, ...opts }) {
    const from = owner ? (await gh.authsFor(owner, signal)).slice(0, 1) : gh.installations;
    const done = await Promise.allSettled(from.map((installation) => gh.get(path, { ...opts, installation, signal })));
    const found = done.filter((d) => d.status === "fulfilled").map((d) => d.value);
    if (found.length === 0) throw done[0].reason;
    return {
      items: [...new Map(found.flatMap((f) => f.items).map((i) => [i.html_url ?? i, i])).values()],
      total_count: Math.max(...found.map((f) => f.total_count)),
      incomplete_results: found.length < from.length || found.some((f) => f.incomplete_results),
    };
  }

  const tools = [];

  tools.push({
    name: "list_repos",
    title: "List repositories",
    description: `Lists the GitHub repositories that this server can reach, the most recently pushed first. Use it to find the owner and name of a repository. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Part of the name to look for. Empty: all repositories." },
        page: { type: "integer", description: "Page number, from 1." },
      },
    },
    annotations: READ,
    async run(args, { signal }) {
      const query = str(args, "query", { max: 100 })?.toLowerCase();
      const page = int(args, "page", { max: 100 }) ?? 1;
      const perPage = query ? 100 : PER_PAGE;
      // /user/repos refuses a GitHub App token (403). The App's own list has no
      // sort order, so it is read in full and sorted here.
      let rows;
      const unread = [];
      if (appAuth) {
        const all = [];
        for (const installation of gh.installations) {
          try {
            for (let p = 1; ; p++) {
              const r = await gh.get("/installation/repositories", { query: { per_page: 100, page: p }, installation, signal });
              all.push(...r.repositories);
              if (r.repositories.length < 100) break;
            }
          } catch (e) {
            if (gh.installations.length === 1 && !gh.hasUserToken) throw e;
            unread.push(`\nThe list is incomplete: installation ${installation.id} could not be read: ${e.message}`);
          }
        }
        if (gh.hasUserToken && gh.hasAllowedUserTokenOwners) {
          try {
            for (let p = 1; ; p++) {
              const r = (await gh.userRequest("GET", "/user/repos", { query: { per_page: 100, page: p, sort: "pushed", affiliation: "owner,collaborator,organization_member" }, signal })).data;
              for (const item of r) {
                const owner = item?.owner?.login ?? String(item?.full_name ?? "").split("/")[0];
                if (gh.isAllowedUserTokenOwner(owner)) all.push(item);
              }
              if (r.length < 100) break;
            }
          } catch {
            // Installation list still succeeds even if optional user token cannot list.
          }
        }
        const deduped = [...new Map(all.map((r) => [r.id ?? r.full_name, r])).values()];
        deduped.sort((a, b) => String(b.pushed_at ?? "").localeCompare(String(a.pushed_at ?? "")));
        rows = deduped.slice((page - 1) * perPage, page * perPage);
      } else {
        rows = await gh.get("/user/repos", { query: { per_page: perPage, page, sort: "pushed", affiliation: "owner,collaborator,organization_member" }, signal });
        if (ctx.allowedCreateOwners?.length) {
          rows = rows.filter((r) => {
            const owner = r?.owner?.login ?? String(r?.full_name ?? "").split("/")[0];
            return gh.isAllowedUserTokenOwner(owner);
          });
        }
      }
      const shown = rows.filter((r) => !query || r.full_name.toLowerCase().includes(query));
      const lines = shown.map((r) => `${r.full_name}  ${r.private ? "private" : "public"}  default:${r.default_branch}  pushed ${day(r.pushed_at)}${r.archived ? "  archived" : ""}${r.description ? `  ${r.description.slice(0, 120)}` : ""}`);
      const more = rows.length === perPage ? `\nMore may exist: call again with page ${page + 1}.` : "";
      return (lines.length ? lines.join("\n") : "No repository matched.") + more + unread.join("");
    },
  });

  tools.push({
    name: "get_repo_overview",
    title: "Get a repository overview",
    description: `Gives the default branch, the branches, the files at the top level and the start of the README of one repository. Call it first when you work on a repository. ${ALWAYS}`,
    inputSchema: { type: "object", properties: { owner: OWNER, repo: REPO, ref: REF }, required: ["owner", "repo"] },
    annotations: READ,
    async run(args, { signal }) {
      const { base } = await target(args);
      const ref = str(args, "ref", { max: 250 });
      const info = await gh.get(base, { signal });
      const branches = await gh.get(`${base}/branches`, { query: { per_page: 100 }, signal });
      const out = [
        `${info.full_name}  ${info.private ? "private" : "public"}${info.archived ? "  archived" : ""}${info.fork ? "  fork" : ""}`,
        info.description ? `Description: ${info.description}` : null,
        `Default branch: ${info.default_branch}`,
        `Language: ${info.language ?? "none"}  Pushed: ${day(info.pushed_at)}  Open issues and PRs: ${info.open_issues_count}`,
        `Your rights: ${Object.entries(info.permissions ?? {}).filter(([, v]) => v).map(([k]) => k).join(", ") || "unknown"}`,
        `Branches (${branches.length}${branches.length === 100 ? "+" : ""}): ${branches.map((b) => b.name).join(", ") || "none"}`,
      ].filter(Boolean);
      let at;
      try {
        at = await resolve(base, ref || info.default_branch, signal);
      } catch (e) {
        if (e.status === 409) return out.concat("", "The repository is empty: it has no commit.").join("\n");
        throw e;
      }
      const tree = await gh.get(`${base}/git/trees/${seg(at.tree)}`, { signal });
      out.push("", `Top level at ${at.ref} (${at.sha.slice(0, 7)}):`);
      for (const e of tree.tree) out.push(e.type === "tree" ? `${e.path}/` : e.path);
      try {
        const readme = await gh.request("GET", `${base}/readme`, { query: { ref: at.sha }, accept: "application/vnd.github.raw+json", as: "text", signal });
        const t = readme.data;
        out.push("", `README (${t.length > README_CHARS ? `first ${README_CHARS} of ${t.length} characters` : "complete"}):`, t.slice(0, README_CHARS));
      } catch (e) {
        if (e.status !== 404) throw e;
        out.push("", "No README.");
      }
      return out.join("\n");
    },
  });

  tools.push({
    name: "get_tree",
    title: "List files in a directory",
    description: `Lists the files and directories under a path of a repository. With recursive true, it lists all files under the path. Use it to find files before you read them. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        ref: REF,
        path: { type: "string", description: 'Directory, such as "src/lib". Empty: the root.' },
        recursive: { type: "boolean", description: "true: list all files under the path, at all depths." },
      },
      required: ["owner", "repo"],
    },
    annotations: READ,
    async run(args, { signal }) {
      const { base, owner, repo } = await target(args);
      const ref = str(args, "ref", { max: 250 });
      const dir = (str(args, "path", { max: 1000 }) ?? "").replace(/^\/+|\/+$/g, "");
      const recursive = bool(args, "recursive");
      let at = await resolve(base, ref, signal);
      const prefix = dir ? `${dir}/` : "";
      let tree;
      let entries;
      let localTree = false;
      let total;
      const listAt = async () => {
        if (!recursive) {
          let sha = at.tree;
          for (const part of dir ? dir.split("/") : []) {
            tree = await gh.get(`${base}/git/trees/${seg(sha)}`, { signal });
            const child = tree.tree.find((entry) => entry.path === part);
            if (child?.type === "blob") throw new ToolError(`${dir} is a file, not a directory. Read it with read_files.`);
            if (!child || child.type !== "tree") throw new MissingDirectory(dir, at);
            sha = child.sha;
          }
          tree = await gh.get(`${base}/git/trees/${seg(sha)}`, { signal });
          entries = tree.tree.map((entry) => ({ ...entry, path: prefix + entry.path }));
        } else {
          const info = await gh.get(base, { signal });
          if (info.size > GREP_LARGE_REPO_KB) {
            const local = await checkouts.listTree({ owner, repo, ref: at.sha, prefix: dir, max: MAX_TREE_ENTRIES, signal });
            tree = { tree: local.entries, truncated: local.truncated };
            localTree = true;
            total = local.total;
          } else {
            tree = await gh.get(`${base}/git/trees/${seg(at.tree)}`, { query: { recursive: 1 }, signal });
          }
          entries = tree.tree.filter((e) => e.path.startsWith(prefix) && e.path !== dir);
          if (dir && entries.length === 0) {
            const self = tree.tree.find((e) => e.path === dir);
            if (self?.type === "blob") throw new ToolError(`${dir} is a file, not a directory. Read it with read_files.`);
            throw new MissingDirectory(dir, at);
          }
        }
      };
      try {
        await listAt();
      } catch (error) {
        // A branch lookup can answer with the tip from before a push, so ask the ref itself once.
        if (!(error instanceof MissingDirectory)) throw error;
        const tip = await branchTip(base, at.ref, signal);
        if (!tip || tip === at.sha) throw error;
        at = { ...(await resolve(base, tip, signal)), ref: at.ref };
        await listAt();
      }
      const lines = entries.slice(0, MAX_TREE_ENTRIES).map((e) => (e.type === "tree" ? `${e.path}/` : e.type === "commit" ? `${e.path}  (submodule)` : `${e.path}  ${e.size ?? 0} B`));
      const known = localTree ? total : tree.truncated ? null : entries.length;
      const count = known ?? `At least ${entries.length}`;
      const head = `${count} entries under ${dir || "the root"} at ${at.ref} (${at.sha.slice(0, 7)}):`;
      const notes = [];
      if (entries.length > MAX_TREE_ENTRIES || (localTree && tree.truncated)) notes.push(`Only the first ${MAX_TREE_ENTRIES}${known ? ` of ${known}` : ""} are shown. Ask for a deeper path.`);
      if (!localTree && tree.truncated) notes.push("GitHub cut the list because the repository is very large. Ask for a deeper path, with recursive false.");
      return [head, ...lines, ...notes].join("\n");
    },
  });

  tools.push({
    name: "read_files",
    title: "Read files",
    description: `Reads the text of up to 10 files of a repository, at a branch, tag or commit. A long file comes back cut, with the line numbers to ask for next. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        paths: { type: "array", items: { type: "string" }, description: 'Paths of the files, such as ["src/index.ts", "package.json"]. At most 10.' },
        ref: REF,
        start_line: { type: "integer", description: "First line to give, from 1. Applies to each file." },
        end_line: { type: "integer", description: "Last line to give. Applies to each file." },
      },
      required: ["owner", "repo", "paths"],
    },
    annotations: READ,
    async run(args, { signal }) {
      const { base } = await target(args);
      const paths = list(args, "paths", { required: true, max: 10 }).map((p) => p.replace(/^\/+/, ""));
      const ref = str(args, "ref", { max: 250 });
      const start = int(args, "start_line") ?? 1;
      const end = int(args, "end_line");
      if (end !== undefined && end < start) throw new ToolError('"end_line" is smaller than "start_line"');

      const one = async (p) => {
        try {
          const r = await gh.request("GET", `${base}/contents/${filePath(p)}`, { query: { ref }, accept: "application/vnd.github.raw+json", as: "buffer", signal });
          const buf = r.data;
          if (String(r.headers.get("content-type") ?? "").startsWith("application/json")) {
            try {
              const j = JSON.parse(buf.toString("utf8"));
              if (Array.isArray(j) && j.every((e) => e && e.sha && e.type && e.path)) return { p, text: `${p} is a directory. List it with get_tree.` };
            } catch {
              // A JSON file, not a listing.
            }
          }
          if (isBinary(buf)) return { p, text: `${p}: binary file, ${buf.length} bytes. Not shown.` };
          return { p, body: buf.toString("utf8") };
        } catch (e) {
          if (signal?.aborted) throw e;
          if (e.name === "GitHubError") return { p, text: `${p}: ${e.message}` };
          if (e instanceof TypeError) return { p, text: `${p}: transport error while reading this file` };
          throw e;
        }
      };
      const results = new Array(paths.length);
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(paths.length, 5) }, async () => {
        while (cursor < paths.length) {
          const index = cursor++;
          results[index] = await one(paths[index]);
        }
      }));

      let budget = MAX_TOTAL_CHARS;
      const out = [];
      for (const r of results) {
        if (r.text) {
          out.push(`=== ${r.text}`);
          continue;
        }
        const lines = r.body.split("\n");
        if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
        const total = lines.length;
        let last = Math.min(end ?? total, total, start + MAX_FILE_LINES - 1);
        let chunk = lines.slice(start - 1, last);
        let body = chunk.join("\n");
        const cap = Math.min(MAX_FILE_CHARS, budget);
        if (body.length > cap) {
          // Cut at a line end, so no line comes back half.
          let size = 0;
          let n = 0;
          while (n < chunk.length && size + chunk[n].length + 1 <= cap) size += chunk[n++].length + 1;
          chunk = chunk.slice(0, Math.max(n, 0));
          last = start + chunk.length - 1;
          body = chunk.join("\n");
        }
        budget -= body.length;
        if (start > total) {
          out.push(`=== ${r.p} has ${total} lines. start_line ${start} is past the end.`);
          continue;
        }
        const whole = start === 1 && last === total;
        const head = whole ? `=== ${r.p} (${total} lines${ref ? `, at ${ref}` : ""})` : `=== ${r.p} (lines ${start}-${last} of ${total}${ref ? `, at ${ref}` : ""})`;
        out.push(head, body);
        if (last < total && (end === undefined || last < end)) out.push(`[cut: call read_files again with start_line ${last + 1} to read more]`);
        if (budget <= 0) {
          out.push("[the answer reached its size limit: read the other files in another call]");
          break;
        }
      }
      return out.join("\n");
    },
  });

  tools.push({
    name: "search_code",
    title: "Search code, issues or pull requests",
    description:
      `Searches GitHub. kind "code" finds code on the default branch (GitHub code search syntax, such as "createServer language:js"). ` +
      `kind "issues" finds issues and pull requests (such as "is:open is:pr label:bug"). Give owner and repo to search one repository. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search text, with GitHub search qualifiers if needed." },
        kind: { type: "string", enum: ["code", "issues"], description: 'What to search: "code" (the default) or "issues" (issues and pull requests).' },
        owner: { type: "string", description: "Search only the repositories of this owner." },
        repo: { type: "string", description: "Search only this repository (give owner too)." },
        page: { type: "integer", description: "Page number, from 1." },
      },
      required: ["query"],
    },
    annotations: READ,
    async run(args, { signal }) {
      const query = str(args, "query", { required: true, max: 256 });
      const kind = oneOf(args, "kind", ["code", "issues"], "code");
      const owner = str(args, "owner", { max: 100 });
      const repo = str(args, "repo", { max: 100 });
      const page = int(args, "page", { max: 10 }) ?? 1;
      if (repo && !owner) throw new ToolError('Give "owner" with "repo".');
      if (owner && repo) policy.checkRepo(owner, repo);
      const q = `${query}${owner && repo ? ` repo:${owner}/${repo}` : owner ? ` user:${owner}` : ""}`;

      if (kind === "code") {
        const r = await search("/search/code", owner, { query: { q, per_page: PER_PAGE, page }, accept: "application/vnd.github.text-match+json", signal });
        const items = r.items;
        const out = [`${Math.max(r.total_count, r.items.length)} results${r.incomplete_results ? " (incomplete)" : ""}. Page ${page}.`];
        for (const i of items) {
          out.push(`${i.repository.full_name}  ${i.path}`);
          for (const m of (i.text_matches ?? []).slice(0, 2)) out.push(`    ${m.fragment.replace(/\s+/g, " ").trim().slice(0, 300)}`);
        }
        if (r.total_count > page * PER_PAGE) out.push(`More: call again with page ${page + 1}.`);
        if (r.total_count === 0 && owner && repo) out.push("GitHub code search often misses files. Call grep_repo for an exact search of this repository.");
        else out.push("Read a file with read_files. For an exact search of one repository, call grep_repo.");
        return out.join("\n");
      }
      const r = await search("/search/issues", owner, { query: { q, per_page: PER_PAGE, page, sort: "updated" }, signal });
      const out = [`${Math.max(r.total_count, r.items.length)} results. Page ${page}.`];
      for (const i of r.items) {
        const full = i.repository_url.split("/repos/")[1];
        out.push(`${full}#${i.number}  ${i.pull_request ? "PR" : "issue"}  ${i.state}  ${i.title.slice(0, 150)}  (by ${i.user?.login ?? "?"}, updated ${day(i.updated_at)})`);
      }
      if (r.total_count > page * PER_PAGE) out.push(`More: call again with page ${page + 1}.`);
      return out.join("\n");
    },
  });

  tools.push({
    name: "grep_repo",
    title: "Grep a repository",
    description:
      "Finds every line that matches a text or a regular expression in the files of one repository, at any branch, tag or commit. " +
      "It is exact and complete, unlike search_code, so prefer it to find where a name is used or defined. " +
      `It gives path:line: text. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        pattern: { type: "string", description: "The text to find. With regex true, a JavaScript regular expression." },
        ref: REF,
        path: { type: "string", description: 'Search only under this directory or file, such as "src/". Empty: the whole repository.' },
        regex: { type: "boolean", description: "true: pattern is a regular expression. false (the default): plain text." },
        ignore_case: { type: "boolean", description: "true: upper and lower case match each other." },
        max_results: { type: "integer", description: "Most lines to give, from 1 to 300. Default 100." },
      },
      required: ["owner", "repo", "pattern"],
    },
    annotations: READ,
    async run(args, { signal }) {
      const { base, owner, repo } = await target(args);
      const pattern = str(args, "pattern", { required: true, max: 500 });
      const ref = str(args, "ref", { max: 250 });
      const prefix = (str(args, "path", { max: 1000 }) ?? "").replace(/^\/+/, "");
      const max = int(args, "max_results", { max: 300 }) ?? 100;
      const flags = bool(args, "ignore_case") ? "i" : "";
      let re;
      try {
        re = new RegExp(bool(args, "regex") ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
      } catch (e) {
        throw new ToolError(`The regular expression is not valid: ${e.message}`);
      }
      const info = await gh.get(base, { signal });
      const at = ref ?? info.default_branch;
      const where = `at ${at}${prefix ? ` under ${prefix}` : ""}`;
      const narrow = (stoppedAt) => {
        if (stoppedAt === "max_results") return [`Stopped at ${max} lines. Give a narrower path or pattern, or a larger max_results.`];
        return stoppedAt === "time" ? ["Stopped early to stay inside the time limit. Give a narrower path."] : [];
      };
      if (info.size > GREP_LARGE_REPO_KB) {
        const found = await checkouts.grep({ owner, repo, ref: at, pattern, regex: bool(args, "regex"), ignoreCase: flags === "i", prefix, max, waitMs: GREP_FETCH_WAIT_MS, timeMs: GREP_BUDGET_MS });
        return [`${found.hits.length} matching lines ${where} (large repository: binary files skipped).`, ...found.hits, ...narrow(found.stoppedAt)].join("\n");
      }
      const r = await gh.request("GET", `${base}/tarball/${filePath(at)}`, { as: "buffer", signal });
      const hits = [];
      let files = 0;
      let skipped = 0;
      let stoppedAt = null;
      const deadline = Date.now() + GREP_BUDGET_MS;
      readTarGz(r.data, (p, data) => {
        if (prefix && !(p === prefix || p.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`))) return true;
        if (data.length > GREP_MAX_FILE || isBinary(data)) {
          skipped++;
          return true;
        }
        files++;
        const lines = data.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i].length > GREP_MAX_LINE ? lines[i].slice(0, GREP_MAX_LINE) : lines[i];
          if (re.test(line)) {
            hits.push(`${p}:${i + 1}: ${line.trim().slice(0, 200)}`);
            if (hits.length >= max) {
              stoppedAt = "max_results";
              return false;
            }
          }
        }
        if (Date.now() > deadline) {
          stoppedAt = "time";
          return false;
        }
        return true;
      });
      const head = `${hits.length} matching lines in ${files} files at ${at}${prefix ? ` under ${prefix}` : ""}${skipped ? ` (${skipped} binary or large files skipped)` : ""}.`;
      return [head, ...hits, ...narrow(stoppedAt)].join("\n");
    },
  });

  return tools;
}
