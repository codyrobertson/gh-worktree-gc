#!/usr/bin/env node
// gh-worktree-gc — prune git worktrees safely, so multi-agent fleets don't drown
// in stale worktrees. A companion to gh-issue-lease (which stops work stampedes):
// this stops worktree bloat.
//
// SAFETY INVARIANT: automation only ever removes CLEAN worktrees. A clean worktree
// cannot hold unique uncommitted code, so nothing can be lost. Anything dirty or
// detached is BLOCKED (listed for manual handling), never auto-removed — unless you
// pass --force and mean it.
//
// Actions (when --apply):
//   merged clean worktree  -> remove worktree + delete its local branch
//   stale  clean worktree  -> remove worktree, KEEP branch (unmerged = work parked)
//   dirty / detached       -> BLOCKED (manual), skipped
//   protected              -> never touched (primary checkout, current worktree,
//                             bare, locked, ephemeral /tmp paths)
//
// "Merged" is detected two ways and OR'd together: git ancestry (fast, local) AND —
// when `gh` is available — the repo's merged PR head branches. That second signal is
// what catches SQUASH/REBASE merges, whose new commits are NOT ancestors of the base,
// so a pure `git merge-base` check would leave those worktrees behind forever.
//
// Usage:
//   npx gh-worktree-gc                 # report only (default, safe)
//   npx gh-worktree-gc --apply         # execute removals
//   npx gh-worktree-gc --stale-days 21 # change stale threshold (default 14)
//   npx gh-worktree-gc --merged-only   # ignore stale, only prune merged
//   npx gh-worktree-gc --force --apply # also remove dirty/detached (dangerous)
//   npx gh-worktree-gc --json          # machine-readable plan
//   flags: --base <ref> (default: the remote's default branch), --no-fetch,
//          --no-gh (skip PR-merge detection), --include-external, --quiet

import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";

const DEFAULT_STALE_DAYS = 14;
const DEFAULT_PR_LIMIT = 300;
const DIRTY_CONCURRENCY = 16;
// Ephemeral/throwaway locations we never touch unless --include-external.
const EXTERNAL_PATTERNS = [/^\/private\/tmp\//, /^\/tmp\//, /^\/var\/folders\//];

function git(args, opts = {}) {
  const result = spawnSync("git", args, { encoding: "utf8", ...opts });
  if (result.status !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || "").trim()}`);
  }
  return { status: result.status, stdout: (result.stdout || "").trim(), stderr: (result.stderr || "").trim() };
}

// Async git — lets independent reads (worktree list, branch --merged, ages) and the
// per-worktree dirty scans run CONCURRENTLY instead of blocking one-at-a-time.
function gitAsync(args) {
  return new Promise((resolve) => {
    let out = "", err = "";
    const p = spawn("git", args);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (status) => resolve({ status, stdout: out.trim(), stderr: err.trim() }));
    p.on("error", () => resolve({ status: -1, stdout: "", stderr: "spawn failed" }));
  });
}
// Bounded-concurrency map — N dirty scans in flight at once, not all 500 at once.
async function pmap(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Batched ages: ONE `git for-each-ref` gives every local branch's commit time, so we
// never spawn a `git log` per worktree. Pure/tested.
export function parseAges(stdout) {
  const ages = new Map();
  for (const line of stdout.split("\n")) {
    const sp = line.lastIndexOf(" ");
    if (sp < 0) continue;
    const name = line.slice(0, sp).trim();
    const ts = Number(line.slice(sp + 1));
    if (name && Number.isFinite(ts)) ages.set(name, ts);
  }
  return ages;
}

// Resolve the remote's default branch (origin/HEAD → origin/main|master|…), so we
// don't assume "master". Falls back to whichever of origin/main / origin/master exists.
export function resolveDefaultBase(runGit = git) {
  const head = runGit(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { allowFail: true }).stdout;
  if (head) return head.replace("refs/remotes/", ""); // e.g. origin/main
  for (const c of ["origin/main", "origin/master"]) {
    if (runGit(["rev-parse", "--verify", "--quiet", c], { allowFail: true }).status === 0) return c;
  }
  return "origin/main";
}

// Merged PR head branches from GitHub — the signal that catches squash/rebase merges.
// Returns a Set of branch names, or null if gh is unavailable (caller falls back to ancestry).
function ghMergedBranchesAsync(limit = DEFAULT_PR_LIMIT) {
  return new Promise((resolve) => {
    let out = "";
    const p = spawn("gh", ["pr", "list", "--state", "merged", "--limit", String(limit), "--json", "headRefName", "--jq", ".[].headRefName"]);
    p.stdout.on("data", (d) => (out += d));
    p.on("close", (code) => resolve(code !== 0 ? null : new Set(out.split("\n").map((s) => s.trim()).filter(Boolean))));
    p.on("error", () => resolve(null));
  });
}

// Pure classifier — unit-tested without touching git.
export function classify({ merged, dirty, detached, ageDays, staleDays, protectedReason, force, mergedOnly }) {
  if (protectedReason) return { action: "protect", reason: protectedReason };
  if ((dirty || detached) && !force) {
    return { action: "blocked", reason: detached ? "detached HEAD" : "uncommitted changes" };
  }
  if (merged) return { action: "remove+branch", reason: "merged into base" };
  if (!mergedOnly && ageDays != null && ageDays >= staleDays) {
    return { action: "remove", reason: `stale ${Math.floor(ageDays)}d` };
  }
  return { action: "keep", reason: "active" };
}

// Pure parser for `git worktree list --porcelain` — unit-tested.
export function parseWorktrees(porcelain) {
  const entries = [];
  let cur = null;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) entries.push(cur);
      cur = { path: line.slice("worktree ".length), branch: null, head: null, detached: false, bare: false, locked: false };
    } else if (!cur) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      cur.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length).replace("refs/heads/", "");
    } else if (line === "detached") {
      cur.detached = true;
    } else if (line === "bare") {
      cur.bare = true;
    } else if (line.startsWith("locked")) {
      cur.locked = true;
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

export function protectedReasonFor(entry, { mainPath, currentPath, includeExternal }) {
  if (entry.path === mainPath) return "primary checkout";
  if (entry.path === currentPath) return "current worktree";
  if (entry.bare) return "bare";
  if (entry.locked) return "locked";
  if (!includeExternal && EXTERNAL_PATTERNS.some((re) => re.test(entry.path))) return "external path";
  return null;
}

function parseArgs(argv) {
  const opts = {
    apply: false, force: false, json: false, fetch: true, quiet: false, gh: true,
    includeExternal: false, mergedOnly: false, staleDays: DEFAULT_STALE_DAYS, base: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--no-fetch") opts.fetch = false;
    else if (a === "--no-gh") opts.gh = false;
    else if (a === "--quiet") opts.quiet = true;
    else if (a === "--include-external") opts.includeExternal = true;
    else if (a === "--merged-only") opts.mergedOnly = true;
    else if (a === "--stale-days") opts.staleDays = Number(argv[++i]);
    else if (a === "--base") opts.base = argv[++i];
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown flag: ${a}`);
  }
  if (!Number.isFinite(opts.staleDays) || opts.staleDays < 0) throw new Error("--stale-days must be a non-negative number");
  return opts;
}

async function plan(opts, nowMs = Date.now()) {
  let base = opts.base || resolveDefaultBase();
  if (git(["rev-parse", "--verify", "--quiet", base], { allowFail: true }).status !== 0) {
    base = resolveDefaultBase();
  }

  // Every whole-repo read is independent, so fire them CONCURRENTLY (one spawn each,
  // not one-per-worktree): worktree list, merged-by-ancestry (`git branch --merged`,
  // was N × merge-base), all branch ages (`for-each-ref`, was N × git log), the
  // toplevel, and the merged-PR set from gh (catches squash/rebase).
  const [wtRaw, mergedRaw, agesRaw, topRaw, mergedSet] = await Promise.all([
    gitAsync(["worktree", "list", "--porcelain"]),
    gitAsync(["branch", "--merged", base, "--format=%(refname:short)"]),
    gitAsync(["for-each-ref", "--format=%(refname:short) %(committerdate:unix)", "refs/heads/"]),
    gitAsync(["rev-parse", "--show-toplevel"]),
    opts.gh ? ghMergedBranchesAsync() : Promise.resolve(null),
  ]);
  const entries = parseWorktrees(wtRaw.stdout);
  const mainPath = entries[0]?.path;
  const currentPath = topRaw.stdout;
  const ancestryMerged = new Set(mergedRaw.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
  const ages = parseAges(agesRaw.stdout);

  // Pass 1 (pure, no spawns): protection, merged, age, and which worktrees need a
  // dirty scan. Dirtiness only ever BLOCKS a removal, so we scan ONLY removal
  // candidates — active worktrees are kept regardless of dirtiness.
  const pre = entries.map((entry) => {
    const protectedReason = protectedReasonFor(entry, { mainPath, currentPath, includeExternal: opts.includeExternal });
    let merged = false, ageDays = null;
    if (!protectedReason) {
      merged = Boolean(entry.branch) && (Boolean(mergedSet?.has(entry.branch)) || ancestryMerged.has(entry.branch));
      if (entry.branch && ages.has(entry.branch)) ageDays = (nowMs / 1000 - ages.get(entry.branch)) / 86400;
    }
    const wouldRemove = !protectedReason && (merged || (!opts.mergedOnly && ageDays != null && ageDays >= opts.staleDays));
    const needDirty = !protectedReason && (wouldRemove || entry.detached);
    return { entry, protectedReason, merged, ageDays, needDirty };
  });

  // Pass 2: the slow per-worktree `git status` scans, run CONCURRENTLY (bounded).
  const targets = pre.filter((p) => p.needDirty);
  const dirtyOut = await pmap(targets, DIRTY_CONCURRENCY, (p) => gitAsync(["-C", p.entry.path, "status", "--porcelain"]));
  const dirtyByPath = new Map(targets.map((p, i) => [p.entry.path, dirtyOut[i].stdout.length > 0]));

  const items = pre.map((p) => {
    const { entry, protectedReason } = p;
    let ageDays = p.ageDays;
    if (!protectedReason && ageDays == null && entry.detached && entry.head) {
      const ct = git(["log", "-1", "--format=%ct", entry.head], { allowFail: true }).stdout; // detached only (rare)
      if (ct) ageDays = (nowMs / 1000 - Number(ct)) / 86400;
    }
    const dirty = dirtyByPath.get(entry.path) || false;
    const decision = classify({
      merged: p.merged, dirty, detached: entry.detached, ageDays,
      staleDays: opts.staleDays, protectedReason, force: opts.force, mergedOnly: opts.mergedOnly,
    });
    return { ...entry, dirty, merged: p.merged, ageDays, ...decision };
  });
  return { base, mainPath, items, ghUsed: mergedSet != null };
}

function shortPath(p, mainPath) {
  if (mainPath && p.startsWith(mainPath + "/")) return "./" + p.slice(mainPath.length + 1);
  return p.replace(/^\/Users\/[^/]+\//, "~/").replace(/^\/home\/[^/]+\//, "~/");
}

function apply(items) {
  const done = [];
  for (const it of items) {
    if (it.action !== "remove" && it.action !== "remove+branch") continue;
    const rm = git(["worktree", "remove", ...(it.dirty || it.detached ? ["--force"] : []), it.path], { allowFail: true });
    if (rm.status !== 0) { done.push({ path: it.path, ok: false, err: rm.stderr }); continue; }
    if (it.action === "remove+branch" && it.branch) {
      git(["branch", "-D", it.branch], { allowFail: true });
    }
    done.push({ path: it.path, ok: true, branchDeleted: it.action === "remove+branch" ? it.branch : null });
  }
  git(["worktree", "prune"], { allowFail: true });
  return done;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log("gh-worktree-gc — prune merged/stale git worktrees safely. See the file header or README for flags.");
    return 0;
  }
  if (opts.fetch) git(["fetch", "--quiet", "origin"], { allowFail: true });

  const { base, mainPath, items, ghUsed } = await plan(opts);

  if (opts.json) {
    console.log(JSON.stringify({ apply: opts.apply, base, ghUsed, items }, null, 2));
  } else if (!opts.quiet) {
    const byAction = (a) => items.filter((i) => i.action === a);
    const fmt = (i) => {
      const age = i.ageDays == null ? "" : `${Math.floor(i.ageDays)}d`;
      return `  ${shortPath(i.path, mainPath).padEnd(46)} ${(i.branch || "(detached)").padEnd(40)} ${age.padStart(4)}  ${i.reason}`;
    };
    const section = (title, arr) => { if (arr.length) { console.log(`\n${title} (${arr.length})`); arr.forEach((i) => console.log(fmt(i))); } };
    section("REMOVE + delete branch (merged)", byAction("remove+branch"));
    section("REMOVE, keep branch (stale)", byAction("remove"));
    section("BLOCKED — manual review (dirty/detached)", byAction("blocked"));
    section("KEEP (active)", byAction("keep"));
    const removable = byAction("remove+branch").length + byAction("remove").length;
    console.log(`\nbase ${base}${ghUsed ? " · PR-merge detection on" : " · git-ancestry only (no gh)"}`);
    console.log(`${opts.apply ? "APPLYING" : "DRY RUN"} — ${removable} removable, ${byAction("blocked").length} blocked, ${byAction("keep").length} kept, ${byAction("protect").length} protected`);
    if (!opts.apply && removable > 0) console.log("Re-run with --apply to execute.");
  }

  if (opts.apply) {
    const done = apply(items);
    const okc = done.filter((d) => d.ok).length;
    if (!opts.quiet) console.log(`Removed ${okc}/${done.length} worktree(s).`);
    const failed = done.filter((d) => !d.ok);
    if (failed.length) { failed.forEach((f) => console.error(`  FAILED ${f.path}: ${f.err}`)); return 1; }
  }
  return 0;
}

// Run the CLI when invoked directly. npm/pnpm install the bin as a SYMLINK, so a
// naive argv[1]-vs-import.meta.url compare fails and the CLI silently no-ops.
// Resolve symlinks on both sides so the installed bin actually runs.
function isCliEntry() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isCliEntry()) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => { console.error(`gh-worktree-gc: ${err.message}`); process.exit(1); });
}
