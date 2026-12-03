import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentTreeDigest, fileSha256, TreeDigestNotApplicableError } from "../src/agent-digest.js";
import { FIXTURE_FILES, FIXTURE_LINK, FIXTURE_TREE_DIGEST, writeAgentFixture } from "./helpers/agent-tree-fixture.js";

// The `kcp-agent-tree-v1` digest: the agent's package directory and its resolved dependency closure, hashed in full.
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("kcp-agent-tree-v1 digest", () => {
  let base: string;
  let cli: string;
  const nm = (...parts: string[]) => join(base, "node_modules", ...parts);
  const digest = () => agentTreeDigest(cli).digest;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "pikcp-tree-")));
    cli = writeAgentFixture(base);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("the fixture has the digest computed independently for it", () => {
    expect(digest()).toBe(FIXTURE_TREE_DIGEST);
  });

  it("the digest is the sha-256 of the version line and the sorted `label TAB value LF` lines", () => {
    const expected = [
      ...Object.entries(FIXTURE_FILES)
        .filter(([path]) => !path.startsWith("node_modules/unrelated/"))
        .map(([path, content]) => [path.replace("node_modules/kcp-agent/", "").replace(/^node_modules\/dep-/, "../dep-"), sha(content)]),
      [FIXTURE_LINK.path.replace("node_modules/kcp-agent/", ""), `symlink:${FIXTURE_LINK.target}`],
    ]
      .map(([label, value]) => `${label}\t${value}\n`)
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const tree = agentTreeDigest(cli);
    expect(tree.lines).toEqual(expected);
    expect(tree.digest).toBe(sha(`kcp-agent-tree-v1\n${expected.join("")}`));
  });

  it("reports the package directory, the hashed roots and the counts", () => {
    const tree = agentTreeDigest(cli);
    expect(tree.root).toBe(nm("kcp-agent"));
    expect(tree.roots).toEqual([".", "../dep-a", "../dep-b"]);
    expect(tree.packages).toBe(3);
    expect(tree.packageLabel).toBe("kcp-agent 1.0.0");
    expect(tree.files).toBe(8);
    expect(tree.symlinks).toBe(1);
    expect(tree.bytes).toBe(221);
  });

  it("lines are sorted by bytes, not by locale or by the order directories list them", () => {
    writeFileSync(nm("kcp-agent", "dist", "Zeta.js"), "// z\n");
    writeFileSync(nm("kcp-agent", "dist", "alpha.js"), "// a\n");
    writeFileSync(nm("kcp-agent", "dist", "é.js"), "// e\n");
    const labels = agentTreeDigest(cli).lines.map((line) => line.split("\t")[0]);
    expect(labels.indexOf("dist/Zeta.js")).toBeLessThan(labels.indexOf("dist/alpha.js"));
    expect(labels.indexOf("dist/alpha.js")).toBeLessThan(labels.indexOf("dist/é.js"));
    expect(labels[0]).toBe("../dep-a/index.js"); // a dependency's lines sort among the package's own
  });

  it("a file that no package in the closure owns is not hashed", () => {
    writeFileSync(nm("unrelated", "index.js"), "// changed\n");
    expect(digest()).toBe(FIXTURE_TREE_DIGEST);
  });

  it("modes and timestamps are not part of the digest", () => {
    utimesSync(cli, new Date(0), new Date(0));
    expect(digest()).toBe(FIXTURE_TREE_DIGEST);
  });

  it("an edited sibling file of the entry changes the digest", () => {
    writeFileSync(nm("kcp-agent", "dist", "planner.js"), "// PLANNER\n");
    expect(digest()).not.toBe(FIXTURE_TREE_DIGEST);
  });

  it("an edited file in a hoisted dependency changes the digest", () => {
    writeFileSync(nm("dep-a", "index.js"), "// DEP-A\n");
    expect(digest()).not.toBe(FIXTURE_TREE_DIGEST);
  });

  it("an edited or added file in a dependency of a dependency changes the digest", () => {
    writeFileSync(nm("dep-b", "extra.js"), "");
    expect(digest()).not.toBe(FIXTURE_TREE_DIGEST);
    rmSync(nm("dep-b", "extra.js"));
    expect(digest()).toBe(FIXTURE_TREE_DIGEST);
    writeFileSync(nm("dep-b", "index.js"), "// DEP-B\n");
    expect(digest()).not.toBe(FIXTURE_TREE_DIGEST);
  });

  it("a module added where it would shadow a dependency changes the digest", () => {
    mkdirSync(nm("kcp-agent", "dist", "node_modules", "dep-a"), { recursive: true });
    writeFileSync(nm("kcp-agent", "dist", "node_modules", "dep-a", "index.js"), "// dep-a\n");
    expect(digest()).not.toBe(FIXTURE_TREE_DIGEST);
  });

  it("a dependency replaced by a symlink changes the digest, even to a byte-identical copy", () => {
    const copy = join(base, "elsewhere", "dep-a");
    mkdirSync(dirname(copy), { recursive: true });
    renameSync(nm("dep-a"), copy);
    symlinkSync(copy, nm("dep-a"));
    const identical = digest();
    expect(identical).not.toBe(FIXTURE_TREE_DIGEST);
    writeFileSync(join(copy, "index.js"), "// DEP-A\n");
    expect(digest()).not.toBe(identical); // and the copy behind the link is what is hashed
  });

  it("an edit that keeps a file's size and modification time changes the digest", () => {
    const planner = nm("kcp-agent", "dist", "planner.js");
    const { mtime } = statSync(planner);
    writeFileSync(planner, "// PLANNER\n");
    utimesSync(planner, mtime, mtime);
    expect(digest()).not.toBe(FIXTURE_TREE_DIGEST);
  });

  it("a symlink inside a package is recorded by its target and is not followed", () => {
    const link = join(base, FIXTURE_LINK.path);
    rmSync(link);
    symlinkSync("../tool/other.js", link);
    expect(agentTreeDigest(cli).lines).toContain("node_modules/.bin/tool\tsymlink:../tool/other.js\n");
    expect(digest()).not.toBe(FIXTURE_TREE_DIGEST);
    // A regular file with the bytes the original link led to is a different entry.
    rmSync(link);
    writeFileSync(link, FIXTURE_FILES["node_modules/kcp-agent/node_modules/tool/run.js"]!);
    expect(digest()).not.toBe(FIXTURE_TREE_DIGEST);
  });

  it("the entry is resolved through symlinks, so a link to the agent gives the same digest", () => {
    const link = join(base, "kcp-agent.js");
    symlinkSync(cli, link);
    expect(agentTreeDigest(link).digest).toBe(FIXTURE_TREE_DIGEST);
    mkdirSync(join(base, "bin"));
    symlinkSync(cli, join(base, "bin", "kcp-agent")); // the usual node_modules/.bin form: judged by where it leads
    expect(agentTreeDigest(join(base, "bin", "kcp-agent")).digest).toBe(FIXTURE_TREE_DIGEST);
  });

  it("the same install behind a directory symlink gives the same digest", () => {
    symlinkSync(join(base, "node_modules"), join(base, "linked"));
    expect(agentTreeDigest(join(base, "linked", "kcp-agent", "dist", "cli.js")).digest).toBe(FIXTURE_TREE_DIGEST);
  });

  it("a dependency nested inside the agent's package is hashed once, under the package", () => {
    renameSync(nm("dep-a"), nm("kcp-agent", "node_modules", "dep-a"));
    const tree = agentTreeDigest(cli);
    expect(tree.roots).toEqual([".", "../dep-b"]);
    expect(tree.packages).toBe(3);
    expect(tree.lines.filter((line) => line.startsWith("node_modules/dep-a/index.js\t"))).toHaveLength(1);
  });

  it("a declared dependency that is not installed is skipped", () => {
    writeFileSync(nm("dep-b", "package.json"), '{"name":"dep-b","version":"1.0.0","optionalDependencies":{"absent":"*"}}\n');
    expect(agentTreeDigest(cli).roots).toEqual([".", "../dep-a", "../dep-b"]);
  });

  it("peer and optional dependencies are part of the closure", () => {
    writeFileSync(nm("dep-a", "package.json"), '{"name":"dep-a","peerDependencies":{"dep-b":"*"},"optionalDependencies":{"unrelated":"*"}}\n');
    expect(agentTreeDigest(cli).roots.sort()).toEqual([".", "../dep-a", "../dep-b", "../unrelated"]);
  });

  it("does not apply to a file with no package.json above it, or to a file that is not JavaScript", () => {
    const lone = join(base, "lone", "cli.js");
    mkdirSync(dirname(lone));
    writeFileSync(lone, "// lone\n");
    // The fixture lives under the system temporary directory; skip if something above it is a package.
    if (!existsSync(join(tmpdir(), "package.json")) && !existsSync("/package.json")) {
      expect(() => agentTreeDigest(lone)).toThrow(TreeDigestNotApplicableError);
    }
    writeFileSync(nm("kcp-agent", "dist", "kcp-agent"), "#!/bin/sh\n");
    expect(() => agentTreeDigest(nm("kcp-agent", "dist", "kcp-agent"))).toThrow(TreeDigestNotApplicableError);
  });

  it("refuses a path with a control character, and a symlink target with one", () => {
    writeFileSync(nm("kcp-agent", "dist", "a\nb.js"), "");
    expect(() => agentTreeDigest(cli)).toThrow("control character");
    rmSync(nm("kcp-agent", "dist", "a\nb.js"));
    symlinkSync("x\ndist/planner.js\t0", nm("kcp-agent", "dist", "link"));
    expect(() => agentTreeDigest(cli)).toThrow("control character");
  });

  it("refuses a file name that is not valid UTF-8", () => {
    const name = Buffer.concat([Buffer.from(`${nm("dep-a")}/`), Buffer.from([0xff]), Buffer.from(".js")]);
    try {
      writeFileSync(name, "");
    } catch {
      return; // this filesystem does not store such a name
    }
    expect(() => agentTreeDigest(cli)).toThrow("not valid UTF-8");
  });

  it("refuses a tree over the entry limit or the byte limit", () => {
    expect(() => agentTreeDigest(cli, { maxEntries: 8 })).toThrow("more than 8 entries");
    expect(agentTreeDigest(cli, { maxEntries: 9 }).digest).toBe(FIXTURE_TREE_DIGEST);
    expect(() => agentTreeDigest(cli, { maxBytes: 220 })).toThrow("more than 220 bytes");
    expect(agentTreeDigest(cli, { maxBytes: 221 }).digest).toBe(FIXTURE_TREE_DIGEST);
  });

  it("refuses a file type that is neither a regular file nor a symlink", () => {
    const made = spawnSync("mkfifo", [nm("dep-a", "pipe")]);
    if (made.status !== 0) return; // no mkfifo here
    expect(() => agentTreeDigest(cli)).toThrow("unsupported file type");
  });

  it("an unreadable package.json in the closure is an error, not an empty dependency list", () => {
    writeFileSync(nm("dep-a", "package.json"), "{not json");
    expect(() => agentTreeDigest(cli)).toThrow();
  });

  it("fileSha256 is the sha-256 of the file's bytes", () => {
    expect(fileSha256(cli)).toBe(sha("// cli\n"));
  });

  // The shell commands documented in USERGUIDE.md are read from the guide and run as written, with only the
  // directory and the roots filled in from what `/kcp agent digest` reports.
  const guide = readFileSync(join(import.meta.dir, "..", "USERGUIDE.md"), "utf8");
  const documented = [...guide.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!).find((block) => block.includes("kcp-agent-tree-v1"));
  const tools = ["bash", "find", "sort", "sha256sum", "readlink", "cut"].every((tool) => spawnSync("/usr/bin/which", [tool]).status === 0);

  it("USERGUIDE.md documents the shell equivalent", () => {
    expect(documented).toBeDefined();
    expect(documented).toContain("cd ");
    expect(documented).toContain("set -- ");
  });

  it.skipIf(!tools)("the documented shell commands give the same digest", () => {
    const run = (entry: string) => {
      const tree = agentTreeDigest(entry);
      const script = documented!
        .replace(/^cd .*$/m, `cd '${tree.root}'`)
        .replace(/^set -- .*$/m, `set -- ${tree.roots.map((root) => `'${root}'`).join(" ")}`);
      expect(script).not.toBe(documented!);
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8" });
      expect(result.stderr).toBe("");
      expect(result.stdout.trim()).toBe(tree.digest);
      return result.stdout.trim();
    };
    expect(run(cli)).toBe(FIXTURE_TREE_DIGEST);
    writeFileSync(nm("dep-b", "with space.js"), "// spaced\n"); // a name with a space, and a changed tree
    expect(run(cli)).not.toBe(FIXTURE_TREE_DIGEST);
  });
});
