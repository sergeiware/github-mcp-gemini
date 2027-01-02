// Tools for pull requests, issues and comments.
//
// Sources:
// - https://docs.github.com/en/rest/pulls/pulls
// - https://docs.github.com/en/rest/issues/issues
// - https://docs.github.com/en/rest/issues/comments
import { ToolError } from "../rpc.mjs";
import { ALWAYS, OWNER, REPO, PER_PAGE, str, int, bool, list, oneOf, day } from "./common.mjs";
import { formatFiles } from "./diff.mjs";
import { branchName, createGitHelpers, parseFiles, parsePatches, FILES_SCHEMA, PATCHES_SCHEMA, MAX_FILES, MAX_CONTENT } from "./git.mjs";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const ACT = "To change the repository, always call this tool, and never say that a change is done before the tool confirms it.";
const BODY_CHARS = 6_000;
const CHECKS_MS = 5_000;
const NUMBER = { type: "integer", description: "The number of the pull request or issue." };

const who = (u) => u?.login ?? "?";
const cut = (t, n = BODY_CHARS) => (!t ? "(empty)" : t.length > n ? `${t.slice(0, n)}\n[cut: ${t.length - n} more characters]` : t);

// The checks on a merged head that are red or still running, as text for the
// answer. The merge is done by then, so nothing here throws.
async function checksNote(gh, base, sha, signal) {
  const limit = AbortSignal.any([AbortSignal.timeout(CHECKS_MS), ...(signal ? [signal] : [])]);
  const red = [];
  const running = [];
  const read = await Promise.allSettled([
    gh.get(`${base}/commits/${sha}/check-runs`, { query: { per_page: 100 }, signal: limit }).then((r) => {
      for (const c of r.check_runs) {
        if (c.status !== "completed") running.push(c.name);
        else if (!["success", "neutral", "skipped"].includes(c.conclusion)) red.push(c.name);
      }
      if (r.total_count > r.check_runs.length) throw new Error("more checks than one page");
    }),
    gh.get(`${base}/commits/${sha}/status`, { query: { per_page: 100 }, signal: limit }).then((r) => {
      for (const c of r.statuses) {
        if (c.state === "pending") running.push(c.context);
        else if (c.state !== "success") red.push(c.context);
      }
    }),
  ]);
  const failed = read.filter((x) => x.status === "rejected").length;
  return [
    red.length ? `\nRed checks on the merged head: ${red.join(", ")}.` : "",
    running.length ? `\nStill running: ${running.join(", ")}.` : "",
    failed === read.length ? "\nThe checks could not be read, so their state is unknown." : failed ? "\nSome checks could not be read." : "",
  ].join("");
}

export function collabTools(ctx) {
  const { gh, target } = ctx;
  const { refPath, head, guard, writeCommit, resolvePatches } = createGitHelpers(ctx);
  const tools = [];

  tools.push({
    name: "list_pull_requests",
    title: "List pull requests",
    description: `Lists the pull requests of a repository, the most recently updated first. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        state: { type: "string", enum: ["open", "closed", "all"], description: 'Default "open".' },
        base: { type: "string", description: "Only pull requests into this branch." },
        page: { type: "integer", description: "Page number, from 1." },
      },
      required: ["owner", "repo"],
    },
    annotations: READ,
    async run(args, { signal }) {
      const { base } = target(args);
      const page = int(args, "page", { max: 100 }) ?? 1;
      const rows = await gh.get(`${base}/pulls`, { query: { state: oneOf(args, "state", ["open", "closed", "all"], "open"), base: str(args, "base", { max: 250 }), sort: "updated", direction: "desc", per_page: PER_PAGE, page }, signal });
      const lines = rows.map((p) => `#${p.number}  ${p.merged_at ? "merged" : p.state}${p.draft ? " draft" : ""}  ${p.head.ref} -> ${p.base.ref}  ${p.title.slice(0, 120)}  (by ${who(p.user)}, updated ${day(p.updated_at)})`);
      if (rows.length === PER_PAGE) lines.push(`More: call again with page ${page + 1}.`);
      return lines.length ? lines.join("\n") : "No pull request.";
    },
  });

  tools.push({
    name: "get_pull_request",
    title: "Get a pull request",
    description: `Gives a pull request: state, branches, whether it can merge, description, changed files with the diff, and optionally the comments and reviews. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        number: NUMBER,
        diff: { type: "boolean", description: "false: list the files only, with no diff. Default true." },
        comments: { type: "boolean", description: "true: also give the comments and the reviews." },
      },
      required: ["owner", "repo", "number"],
    },
    annotations: READ,
    async run(args, { signal }) {
      const { base } = target(args);
      const n = int(args, "number", { required: true });
      if (n === undefined) throw new ToolError('"number" is required');
      const p = await gh.get(`${base}/pulls/${n}`, { signal });
      const files = await gh.get(`${base}/pulls/${n}/files`, { query: { per_page: 100 }, signal });
      const out = [
        `#${p.number} ${p.title}`,
        `State: ${p.merged ? `merged at ${p.merged_at}` : p.state}${p.draft ? ", draft" : ""}. By ${who(p.user)}. ${p.html_url}`,
        `Branches: ${p.head.ref} (${p.head.sha.slice(0, 7)}) -> ${p.base.ref}`,
        `Mergeable: ${p.mergeable === null ? "unknown yet, ask again in a few seconds" : p.mergeable} (${p.mergeable_state}). ${p.commits} commits, ${p.changed_files} files, +${p.additions} -${p.deletions}.`,
        "",
        "Description:",
        cut(p.body),
        "",
        formatFiles(files, { withPatch: args.diff === undefined ? true : bool(args, "diff") }),
      ];
      if (files.length === 100 && p.changed_files > 100) out.push(`Only the first 100 of ${p.changed_files} files are shown.`);
      if (bool(args, "comments")) {
        const [comments, reviews, inline] = await Promise.all([
          gh.get(`${base}/issues/${n}/comments`, { query: { per_page: 50 }, signal }),
          gh.get(`${base}/pulls/${n}/reviews`, { query: { per_page: 50 }, signal }),
          gh.get(`${base}/pulls/${n}/comments`, { query: { per_page: 50 }, signal }),
        ]);
        out.push("", "Reviews:");
        for (const r of reviews) out.push(`- ${who(r.user)} ${r.state} ${day(r.submitted_at)}${r.body ? `: ${cut(r.body, 1000)}` : ""}`);
        out.push("", "Comments:");
        for (const c of comments) out.push(`- ${who(c.user)} ${day(c.created_at)}: ${cut(c.body, 1500)}`);
        for (const c of inline) out.push(`- ${who(c.user)} on ${c.path}:${c.line ?? c.original_line ?? "?"}: ${cut(c.body, 1000)}`);
      }
      return out.join("\n");
    },
  });

  tools.push({
    name: "create_or_update_pull_request",
    title: "Create or update a pull request",
    description:
      "Without number: opens a pull request from head into base (base defaults to the default branch). To land it, call merge_pull_request next. " +
      `With number: changes the title, the description, the base, or closes or reopens it. ${ACT}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        number: { type: "integer", description: "Give it to change an existing pull request. Leave it out to open a new one." },
        title: { type: "string", description: "Title. Required for a new pull request." },
        body: { type: "string", description: "Description, in Markdown." },
        head: { type: "string", description: "For a new pull request: the branch with the changes." },
        base: { type: "string", description: "The branch to merge into. Default: the default branch." },
        draft: { type: "boolean", description: "For a new pull request: true opens it as a draft." },
        state: { type: "string", enum: ["open", "closed"], description: "To close or reopen an existing pull request." },
      },
      required: ["owner", "repo"],
    },
    annotations: WRITE,
    write: true,
    async run(args, { signal }) {
      const { base } = target(args);
      const n = int(args, "number");
      const title = str(args, "title", { max: 256 });
      const body = str(args, "body", { max: 60_000 });
      const into = branchName(args, "base", { required: false });
      if (n !== undefined) {
        const patch = { title, body, base: into, state: args.state === undefined ? undefined : oneOf(args, "state", ["open", "closed"]) };
        for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];
        if (Object.keys(patch).length === 0) throw new ToolError("Give a title, body, base or state to change.");
        const p = (await gh.request("PATCH", `${base}/pulls/${n}`, { body: patch, signal })).data;
        return `Updated pull request #${p.number} (${p.state}): ${p.title}\n${p.html_url}`;
      }
      if (!title) throw new ToolError('"title" is required for a new pull request');
      const head = branchName(args, "head");
      const target2 = into ?? (await gh.get(base, { signal })).default_branch;
      const p = (await gh.request("POST", `${base}/pulls`, { body: { title, body, head, base: target2, draft: bool(args, "draft") }, signal })).data;
      return `Opened pull request #${p.number}: ${head} -> ${target2}${p.draft ? " (draft)" : ""}\n${p.html_url}`;
    },
  });

  tools.push({
    name: "merge_pull_request",
    title: "Merge a pull request",
    description:
      'Merges a pull request into its base branch, with method "merge", "squash" or "rebase". This is how a change reaches the default branch. ' +
      `Give expected_head_sha (from get_pull_request) so that nothing merges if the branch changed after you read it. The answer names the checks that are red or still running; they do not stop the merge. ${ACT}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        number: NUMBER,
        method: { type: "string", enum: ["merge", "squash", "rebase"], description: 'Default "merge".' },
        expected_head_sha: { type: "string", description: "The head SHA that you reviewed. If the pull request has another head, nothing merges. Empty: the head at the time of the call." },
        commit_title: { type: "string", description: "Optional title of the merge or squash commit." },
        commit_message: { type: "string", description: "Optional message of the merge or squash commit." },
      },
      required: ["owner", "repo", "number"],
    },
    annotations: { ...WRITE, destructiveHint: true },
    write: true,
    merge: true,
    async run(args, { signal }) {
      const { base } = target(args);
      const n = int(args, "number");
      if (n === undefined) throw new ToolError('"number" is required');
      const body = {
        merge_method: oneOf(args, "method", ["merge", "squash", "rebase"], "merge"),
        sha: str(args, "expected_head_sha", { max: 40 }),
        commit_title: str(args, "commit_title", { max: 256 }),
        commit_message: str(args, "commit_message", { max: 20_000 }),
      };
      for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];

      body.sha ??= (await gh.get(`${base}/pulls/${n}`, { signal })).head.sha;

      let merged;
      try {
        const r = (await gh.request("PUT", `${base}/pulls/${n}/merge`, { body, signal })).data;
        merged = `Merged pull request #${n} with ${body.merge_method}: ${r.sha}. ${r.message ?? ""}`.trim();
      } catch (e) {
        if (e.status === 405) throw new ToolError(`GitHub did not merge #${n}: ${e.message}. Check get_pull_request for conflicts, failed checks or required reviews.`);
        if (e.status === 409) throw new ToolError(`The head of #${n} is not ${body.sha}: the branch changed. Read the pull request again.`);
        throw e;
      }
      return merged + (await checksNote(gh, base, body.sha, signal));
    },
  });

  tools.push({
    name: "ship_pull_request",
    title: "Ship a pull request",
    description:
      "Commits files and/or targeted patches to a feature branch, opens or updates its pull request into base (default: the default branch), " +
      "and optionally merges it pinned to the committed SHA and deletes the feature branch in one call. " +
      "delete_branch defaults to true when merge_method is set (pass delete_branch: false for a long-lived branch, as deleting a branch also closes pull requests based on it). " +
      `Refused on the default branch and protected branches; merging requires "merge" scope. ${ACT}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        branch: { type: "string", description: "Feature branch to commit to, such as fix/login-error. Refused on the default branch and protected branches." },
        message: { type: "string", description: "Commit message." },
        files: FILES_SCHEMA,
        patches: PATCHES_SCHEMA,
        create_from: { type: "string", description: "If the branch does not exist: the branch, tag or SHA to create it from. Empty: the default branch." },
        expected_head_sha: { type: "string", description: "Optional. The SHA that you expect at the tip of the branch. If the branch is somewhere else, nothing is written." },
        title: { type: "string", description: "Pull request title. Defaults to the first line of message when opening a new pull request." },
        body: { type: "string", description: "Pull request description, in Markdown." },
        base: { type: "string", description: "The branch to merge into. Default: the default branch." },
        draft: { type: "boolean", description: "For a new pull request: true opens it as a draft." },
        merge_method: { type: "string", enum: ["merge", "squash", "rebase"], description: 'Optional. Merge the pull request pinned to the committed SHA (requires "merge" scope).' },
        delete_branch: { type: "boolean", description: "Delete the feature branch after a successful merge. Defaults to true when merge_method is set." },
      },
      required: ["owner", "repo", "branch", "message"],
    },
    annotations: WRITE,
    write: true,
    async run(args, { signal, scope }) {
      const { base, owner, repo } = target(args);
      const branch = branchName(args, "branch");
      const message = str(args, "message", { required: true, max: 20_000 });
      const expected = str(args, "expected_head_sha", { max: 40 });
      const createFrom = str(args, "create_from", { max: 250 });
      const title = str(args, "title", { max: 256 });
      const body = str(args, "body", { max: 60_000 });
      const into = branchName(args, "base", { required: false });
      const draft = bool(args, "draft");
      const mergeMethod =
        args.merge_method === undefined || args.merge_method === null || args.merge_method === ""
          ? undefined
          : oneOf(args, "merge_method", ["merge", "squash", "rebase"]);
      const deleteBranch =
        args.delete_branch === undefined || args.delete_branch === null ? Boolean(mergeMethod) : bool(args, "delete_branch");

      if (mergeMethod && scope !== "merge") {
        throw new ToolError(`This connection has "${String(scope)}" scope and cannot merge with ship_pull_request (requires "merge").`);
      }
      if (deleteBranch && !mergeMethod) {
        throw new ToolError('"delete_branch" requires "merge_method" (cannot delete an unmerged branch).');
      }
      if (draft && mergeMethod) {
        throw new ToolError('Cannot set both "draft": true and "merge_method".');
      }

      const hasFiles = args.files !== undefined && args.files !== null;
      const hasPatches = args.patches !== undefined && args.patches !== null;
      if (!hasFiles && !hasPatches) {
        throw new ToolError('Give "files" and/or "patches" to commit.');
      }
      const directFiles = hasFiles ? parseFiles(args.files) : [];
      const patches = hasPatches ? parsePatches(args.patches) : [];
      const directPaths = new Set(directFiles.map((f) => f.path));
      for (const p of patches) {
        if (directPaths.has(p.path)) {
          throw new ToolError(`${p.path} cannot be in both "files" and "patches"`);
        }
      }

      guard(branch, "ship_pull_request");
      const info = await gh.get(base, { signal });
      if (info.default_branch === branch) {
        throw new ToolError(`${branch} is the default branch of the repository: ship_pull_request requires a feature branch.`);
      }
      const targetBase = into ?? info.default_branch;
      if (branch === targetBase) {
        throw new ToolError(`Cannot open a pull request from ${branch} into itself.`);
      }
      if (into && into !== info.default_branch) {
        const baseTip = await head(base, targetBase, signal);
        if (!baseTip || baseTip.empty) {
          throw new ToolError(`Base branch ${targetBase} does not exist. Nothing was written.`);
        }
      }

      let commitFiles = [...directFiles];
      let commitExpected = expected;
      if (patches.length > 0) {
        const resolved = await resolvePatches({ base, branch, patches, createFrom, expected, signal });
        commitFiles = [...commitFiles, ...resolved.files];
        commitExpected = resolved.expected;
      }
      if (commitFiles.length > MAX_FILES) {
        throw new ToolError(`Combined "files" and "patches" touch more than ${MAX_FILES} files in one commit.`);
      }
      const totalSize = commitFiles.reduce((sum, f) => sum + (f.delete ? 0 : f.content.length), 0);
      if (totalSize > MAX_CONTENT) {
        throw new ToolError(`The files hold more than ${MAX_CONTENT / 1024 / 1024} MB. Commit them in parts.`);
      }

      const commit = await writeCommit({
        base,
        owner,
        repo,
        branch,
        message,
        files: commitFiles,
        createFrom,
        expected: commitExpected,
        signal,
      });

      let pr;
      let prLine;
      let lines;
      try {
        const existing = await gh.get(`${base}/pulls`, {
          query: { state: "open", head: `${owner}:${branch}`, base: targetBase, per_page: 10 },
          signal,
        });
        if (Array.isArray(existing) && existing.length > 0) {
          const current = existing[0];
          const patch = {};
          if (title !== undefined) patch.title = title;
          if (body !== undefined) patch.body = body;
          if (Object.keys(patch).length > 0) {
            pr = (await gh.request("PATCH", `${base}/pulls/${current.number}`, { body: patch, signal })).data;
            prLine = `Updated pull request #${pr.number} (${pr.state}): ${pr.title}\n${pr.html_url}`;
          } else {
            pr = current;
            prLine = `Using open pull request #${pr.number}: ${branch} -> ${targetBase}\n${pr.html_url}`;
          }
        } else {
          const prTitle = title ?? message.trim().split("\n")[0].trim().slice(0, 256);
          pr = (await gh.request("POST", `${base}/pulls`, { body: { title: prTitle, body, head: branch, base: targetBase, draft }, signal })).data;
          prLine = `Opened pull request #${pr.number}: ${branch} -> ${targetBase}${pr.draft ? " (draft)" : ""}\n${pr.html_url}`;
        }

        lines = [commit.text, prLine];

        if (mergeMethod) {
          const r = (await gh.request("PUT", `${base}/pulls/${pr.number}/merge`, { body: { merge_method: mergeMethod, sha: commit.sha }, signal })).data;
          const merged = `Merged pull request #${pr.number} with ${mergeMethod}: ${r.sha}. ${r.message ?? ""}`.trim();
          lines.push(merged + (await checksNote(gh, base, commit.sha, signal)));
        }
      } catch (e) {
        const ctxMsg = pr
          ? `Committed ${commit.sha} to ${branch} and prepared pull request #${pr.number} (${pr.html_url})`
          : `Committed ${commit.sha} to ${branch}`;
        if (pr && e.status === 405) {
          throw new ToolError(`${ctxMsg}, but GitHub did not merge #${pr.number}: ${e.message}. Check get_pull_request for conflicts, failed checks or required reviews.`);
        }
        if (pr && e.status === 409) {
          throw new ToolError(`${ctxMsg}, but the head of #${pr.number} is not ${commit.sha}: the branch changed. Read the pull request again.`);
        }
        const step = pr ? `merging pull request #${pr.number}` : "opening or updating the pull request";
        throw new ToolError(`${ctxMsg}, but ${step} failed: ${e?.message ?? e}`);
      }

      if (mergeMethod && deleteBranch) {
        guard(branch, "a delete");
        if (info.default_branch === branch) {
          throw new ToolError(`${branch} is the default branch of the repository. It cannot be deleted.`);
        }
        let currentHead;
        let headReadError;
        try {
          currentHead = await head(base, branch, signal);
        } catch (e) {
          headReadError = e;
        }
        if (headReadError) {
          lines.push(`Skipped deleting branch ${branch} (could not verify head; the branch may still exist): ${headReadError?.message ?? headReadError}`);
        } else if (currentHead === null) {
          lines.push(`Branch ${branch} was already deleted.`);
        } else if (currentHead !== commit.sha) {
          lines.push(`Skipped deleting branch ${branch}: its head moved to ${currentHead} (expected ${commit.sha}).`);
        } else {
          try {
            await gh.request("DELETE", refPath(base, branch), { signal });
            lines.push(`Deleted the branch ${branch}. It was at ${commit.sha}. To undo: create_branch with branch "${branch}" and from_ref "${commit.sha}".`);
          } catch (e) {
            let alreadyGone = /reference does not exist/i.test(e?.message ?? "");
            if (!alreadyGone && (e.status === 404 || e.status === 422)) {
              try {
                alreadyGone = (await head(base, branch, signal)) === null;
              } catch {
                // Keep alreadyGone false so we surface the DELETE error.
              }
            }
            if (alreadyGone) {
              lines.push(`Branch ${branch} was already deleted.`);
            } else {
              lines.push(`Could not delete branch ${branch} (the branch still exists): ${e?.message ?? e}`);
            }
          }
        }
      }

      return lines.join("\n");
    },
  });

  tools.push({
    name: "list_issues",
    title: "List issues",
    description: `Lists the issues of a repository (not pull requests), the most recently updated first. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        state: { type: "string", enum: ["open", "closed", "all"], description: 'Default "open".' },
        labels: { type: "string", description: 'Only issues with all these labels, comma separated, such as "bug,urgent".' },
        page: { type: "integer", description: "Page number, from 1." },
      },
      required: ["owner", "repo"],
    },
    annotations: READ,
    async run(args, { signal }) {
      const { base } = target(args);
      const page = int(args, "page", { max: 100 }) ?? 1;
      const rows = await gh.get(`${base}/issues`, { query: { state: oneOf(args, "state", ["open", "closed", "all"], "open"), labels: str(args, "labels", { max: 500 }), sort: "updated", per_page: PER_PAGE, page }, signal });
      const lines = rows.filter((i) => !i.pull_request).map((i) => `#${i.number}  ${i.state}  ${i.title.slice(0, 140)}${i.labels.length ? `  [${i.labels.map((l) => l.name).join(", ")}]` : ""}  (by ${who(i.user)}, ${i.comments} comments, updated ${day(i.updated_at)})`);
      if (rows.length === PER_PAGE) lines.push(`More: call again with page ${page + 1}.`);
      return lines.length ? lines.join("\n") : "No issue.";
    },
  });

  tools.push({
    name: "get_issue",
    title: "Get an issue",
    description: `Gives an issue with its description and comments. ${ALWAYS}`,
    inputSchema: { type: "object", properties: { owner: OWNER, repo: REPO, number: NUMBER }, required: ["owner", "repo", "number"] },
    annotations: READ,
    async run(args, { signal }) {
      const { base } = target(args);
      const n = int(args, "number");
      if (n === undefined) throw new ToolError('"number" is required');
      const [i, comments] = await Promise.all([gh.get(`${base}/issues/${n}`, { signal }), gh.get(`${base}/issues/${n}/comments`, { query: { per_page: 50 }, signal })]);
      const out = [
        `#${i.number} ${i.title}${i.pull_request ? "  (this is a pull request: use get_pull_request for the diff)" : ""}`,
        `State: ${i.state}${i.state_reason ? ` (${i.state_reason})` : ""}. By ${who(i.user)} on ${day(i.created_at)}. ${i.html_url}`,
        `Labels: ${i.labels.map((l) => l.name).join(", ") || "none"}. Assignees: ${i.assignees.map(who).join(", ") || "none"}.`,
        "",
        cut(i.body),
        "",
        `Comments (${i.comments}):`,
        ...comments.map((c) => `- ${who(c.user)} ${day(c.created_at)}: ${cut(c.body, 2000)}`),
      ];
      return out.join("\n");
    },
  });

  tools.push({
    name: "create_or_update_issue",
    title: "Create or update an issue",
    description: `Without number: opens a new issue. With number: changes the title, body, state, labels or assignees of an issue. ${ACT}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        number: { type: "integer", description: "Give it to change an existing issue. Leave it out to open a new one." },
        title: { type: "string", description: "Title. Required for a new issue." },
        body: { type: "string", description: "Description, in Markdown." },
        state: { type: "string", enum: ["open", "closed"], description: "To close or reopen the issue." },
        labels: { type: "array", items: { type: "string" }, description: "The complete list of labels. It replaces the old list." },
        assignees: { type: "array", items: { type: "string" }, description: "The complete list of GitHub logins to assign. It replaces the old list." },
      },
      required: ["owner", "repo"],
    },
    annotations: WRITE,
    write: true,
    async run(args, { signal }) {
      const { base } = target(args);
      const n = int(args, "number");
      const fields = {
        title: str(args, "title", { max: 256 }),
        body: str(args, "body", { max: 60_000 }),
        state: args.state === undefined ? undefined : oneOf(args, "state", ["open", "closed"]),
        labels: args.labels === undefined ? undefined : list(args, "labels", { max: 50 }),
        assignees: args.assignees === undefined ? undefined : list(args, "assignees", { max: 10 }),
      };
      for (const k of Object.keys(fields)) if (fields[k] === undefined) delete fields[k];
      if (n !== undefined) {
        if (Object.keys(fields).length === 0) throw new ToolError("Give a title, body, state, labels or assignees to change.");
        const i = (await gh.request("PATCH", `${base}/issues/${n}`, { body: fields, signal })).data;
        return `Updated issue #${i.number} (${i.state}): ${i.title}\n${i.html_url}`;
      }
      if (!fields.title) throw new ToolError('"title" is required for a new issue');
      delete fields.state;
      const i = (await gh.request("POST", `${base}/issues`, { body: fields, signal })).data;
      return `Opened issue #${i.number}: ${i.title}\n${i.html_url}`;
    },
  });

  tools.push({
    name: "add_comment",
    title: "Comment on an issue or pull request",
    description: `Adds a comment to an issue or a pull request. ${ACT}`,
    inputSchema: {
      type: "object",
      properties: { owner: OWNER, repo: REPO, number: NUMBER, body: { type: "string", description: "The comment, in Markdown." } },
      required: ["owner", "repo", "number", "body"],
    },
    annotations: WRITE,
    write: true,
    async run(args, { signal }) {
      const { base } = target(args);
      const n = int(args, "number");
      if (n === undefined) throw new ToolError('"number" is required');
      const body = str(args, "body", { required: true, max: 60_000 });
      const c = (await gh.request("POST", `${base}/issues/${n}/comments`, { body: { body }, signal })).data;
      return `Commented on #${n}.\n${c.html_url}`;
    },
  });

  return tools;
}
