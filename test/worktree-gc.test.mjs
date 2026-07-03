import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { classify, parseWorktrees, protectedReasonFor, resolveDefaultBase, parseAges } from "../src/worktree-gc.mjs";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src/worktree-gc.mjs");
const base = { merged: false, dirty: false, detached: false, ageDays: 0, staleDays: 14, protectedReason: null, force: false, mergedOnly: false };

test("protected worktrees are never touched", () => {
  assert.equal(classify({ ...base, protectedReason: "primary checkout", merged: true }).action, "protect");
});

test("merged clean worktree is removed with its branch", () => {
  assert.equal(classify({ ...base, merged: true }).action, "remove+branch");
});

test("stale clean worktree is removed but branch kept", () => {
  assert.equal(classify({ ...base, ageDays: 30, staleDays: 14 }).action, "remove");
});

test("recent clean unmerged worktree is kept", () => {
  assert.equal(classify({ ...base, ageDays: 3, staleDays: 14 }).action, "keep");
});

test("SAFETY: dirty worktree is BLOCKED, never auto-removed", () => {
  assert.equal(classify({ ...base, dirty: true, merged: true, ageDays: 99 }).action, "blocked");
});

test("SAFETY: detached worktree is BLOCKED without force", () => {
  assert.equal(classify({ ...base, detached: true, ageDays: 99 }).action, "blocked");
});

test("--force lets dirty merged worktrees be removed", () => {
  assert.equal(classify({ ...base, dirty: true, merged: true, force: true }).action, "remove+branch");
});

test("--merged-only ignores stale, keeps old unmerged worktrees", () => {
  assert.equal(classify({ ...base, ageDays: 99, mergedOnly: true }).action, "keep");
  assert.equal(classify({ ...base, merged: true, mergedOnly: true }).action, "remove+branch");
});

test("merged takes precedence over stale (branch gets deleted)", () => {
  assert.equal(classify({ ...base, merged: true, ageDays: 99 }).action, "remove+branch");
});

test("parseWorktrees reads porcelain into structured entries", () => {
  const porcelain = [
    "worktree /repo", "HEAD abc123", "branch refs/heads/main", "",
    "worktree /repo/wt/feature", "HEAD def456", "branch refs/heads/feat/x", "",
    "worktree /repo/wt/detached", "HEAD 999aaa", "detached", "",
    "worktree /repo/bare", "bare", "",
  ].join("\n");
  const e = parseWorktrees(porcelain);
  assert.equal(e.length, 4);
  assert.equal(e[0].branch, "main");
  assert.equal(e[1].branch, "feat/x");
  assert.equal(e[2].detached, true);
  assert.equal(e[3].bare, true);
});

test("protectedReasonFor guards primary/current/bare/locked/external", () => {
  const ctx = { mainPath: "/repo", currentPath: "/repo/wt/here", includeExternal: false };
  assert.equal(protectedReasonFor({ path: "/repo" }, ctx), "primary checkout");
  assert.equal(protectedReasonFor({ path: "/repo/wt/here" }, ctx), "current worktree");
  assert.equal(protectedReasonFor({ path: "/x", bare: true }, ctx), "bare");
  assert.equal(protectedReasonFor({ path: "/x", locked: true }, ctx), "locked");
  assert.equal(protectedReasonFor({ path: "/tmp/scratch" }, ctx), "external path");
  assert.equal(protectedReasonFor({ path: "/repo/wt/other" }, ctx), null);
  assert.equal(protectedReasonFor({ path: "/tmp/scratch" }, { ...ctx, includeExternal: true }), null);
});

test("resolveDefaultBase reads origin/HEAD, falls back to main/master", () => {
  const withHead = resolveDefaultBase((args) =>
    args[0] === "symbolic-ref" ? { status: 0, stdout: "refs/remotes/origin/trunk" } : { status: 1, stdout: "" });
  assert.equal(withHead, "origin/trunk");

  const fellBack = resolveDefaultBase((args) => {
    if (args[0] === "symbolic-ref") return { status: 1, stdout: "" };
    if (args.includes("origin/main")) return { status: 1, stdout: "" };     // no main
    if (args.includes("origin/master")) return { status: 0, stdout: "sha" }; // master exists
    return { status: 1, stdout: "" };
  });
  assert.equal(fellBack, "origin/master");
});

test("parseAges maps branch -> commit unix time from one for-each-ref, skips junk", () => {
  const ages = parseAges("main 1700000000\nfix/12-a 1699000000\n\ngarbage-no-ts\nspaced name 1698000000");
  assert.equal(ages.get("main"), 1700000000);
  assert.equal(ages.get("fix/12-a"), 1699000000);
  assert.equal(ages.get("spaced name"), 1698000000); // lastIndexOf split tolerates spaces in refname
  assert.equal(ages.has("garbage-no-ts"), false);
  assert.equal(ages.size, 3);
});

test("CLI runs when invoked through a symlinked bin (npm/pnpm install shape)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ghwtgc-"));
  try {
    const link = join(dir, "gh-worktree-gc");
    symlinkSync(SRC, link);
    const r = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /prune merged\/stale git worktrees/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
