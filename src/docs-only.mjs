// Server-enforced guard for repositories whose default branch installs or
// deploys itself. On the default branch of those repositories, only plain
// documentation changes (.md or images under docs/) are allowed; agent
// instruction files, code, renames, and symlinks are refused.

export const DOCS_ONLY_REFUSAL = "The pull request is ready. A harness session will review and merge it.";

const INSTRUCTION_BASENAMES = new Set(["claude.md", "agents.md", "gemini.md", "skill.md"]);
const INSTRUCTION_PREFIXES = ["skills/", "rules/", ".claude/", ".githooks/", "docs/procedures/", "docs/prompts/"];
const DOC_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);

export function isDocsOnlyRepo(owner, repo, repos) {
  if (!Array.isArray(repos) || repos.length === 0) return false;
  const key = `${owner}/${repo}`.toLowerCase();
  return repos.some((entry) => String(entry).trim().toLowerCase() === key);
}

export function normalizePath(rawPath) {
  if (typeof rawPath !== "string") return null;
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!cleaned || cleaned.startsWith("/") || cleaned.endsWith("/")) return null;
  const segments = cleaned.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) return null;
  return cleaned;
}

export function isAllowedDocPath(rawPath) {
  const norm = normalizePath(rawPath);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  if (INSTRUCTION_BASENAMES.has(base)) return false;
  for (const prefix of INSTRUCTION_PREFIXES) {
    if (lower.startsWith(prefix) || lower.includes(`/${prefix}`)) return false;
  }
  if (lower.endsWith(".md")) return true;
  if (lower.startsWith("docs/")) {
    const dot = base.lastIndexOf(".");
    if (dot !== -1 && DOC_IMAGE_EXTS.has(base.slice(dot))) return true;
  }
  return false;
}

export function checkPrFiles(files, symlinkPaths = new Set()) {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, reason: "empty" };
  }
  for (const file of files) {
    const filename = file?.filename;
    if (!filename) return { ok: false, reason: "missing-filename" };
    if (file.status === "renamed" || file.previous_filename) {
      return { ok: false, reason: `renamed:${filename}` };
    }
    if (symlinkPaths.has(filename)) {
      return { ok: false, reason: `symlink:${filename}` };
    }
    if (!isAllowedDocPath(filename)) {
      return { ok: false, reason: `disallowed:${filename}` };
    }
  }
  return { ok: true };
}
