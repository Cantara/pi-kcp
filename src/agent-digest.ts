import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

/**
 * Digests of a kcp-agent install, for the user's pins.
 *
 * `fileSha256` is the sha-256 of one file (the `agentSha256` pin). `agentTreeDigest` is the `kcp-agent-tree-v1`
 * digest of the agent's package directory and its resolved dependency closure (the `agentTreeSha256` pin):
 *
 * 1. `E` is the real path of the agent entry file. `P0` is the nearest directory at or above `E`'s directory that
 *    contains `package.json`. With none, the tree digest does not apply.
 * 2. Package set: start with `P0`. For each package `P` in the set, read `P/package.json` and take every name in
 *    `dependencies`, `optionalDependencies` and `peerDependencies`. A name is resolved by walking `D = P`, the parent
 *    of `P`, and so on to the filesystem root: `D` is skipped if its own name is `node_modules`; the first
 *    `D/node_modules/<name>` that contains `package.json` wins, and its real path joins the set. A name that resolves
 *    nowhere is skipped. Repeat until nothing new is added.
 * 3. Roots: the package set, minus any package that lies inside another package of the set.
 * 4. Entries: each root is walked recursively without following symlinks. A regular file's value is the lower-case
 *    hex sha-256 of its bytes. A symlink's value is `symlink:` followed by the link's target exactly as stored.
 *    Directories contribute nothing themselves. Any other file type is an error.
 * 5. Label: the entry's path relative to `P0`, with `/` as separator (`dist/cli.js`, `../js-yaml/package.json`). No
 *    Unicode normalisation. A label with a byte below 0x20 is an error.
 * 6. Line: `<label>` TAB `<value>` LF. All lines are sorted by raw bytes.
 * 7. Digest: sha-256 of the ASCII line `kcp-agent-tree-v1` LF followed by the sorted lines, as 64 lower-case hex
 *    digits. File modes, owners and timestamps are not included.
 *
 * Nothing is cached: every call reads and hashes every file.
 */
export const TREE_DIGEST_VERSION = "kcp-agent-tree-v1";

/** More entries or bytes than this is an error: a stray `package.json` high up must not make a home directory the package. */
export const TREE_DIGEST_MAX_ENTRIES = 20_000;
export const TREE_DIGEST_MAX_BYTES = 256 * 1024 * 1024;

export interface TreeDigestLimits {
  maxEntries?: number;
  maxBytes?: number;
}

export interface AgentTreeDigest {
  /** 64 lower-case hex digits. */
  digest: string;
  /** `P0`: the real path of the agent's package directory. Labels are relative to it. */
  root: string;
  /** The hashed roots relative to `root`, `/`-separated, the agent's own package (`.`) first. */
  roots: string[];
  /** Number of packages in the resolved set (some lie inside a root and are not listed in `roots`). */
  packages: number;
  /** `name version` from the agent's own `package.json`, when it states them. */
  packageLabel?: string;
  files: number;
  symlinks: number;
  bytes: number;
  /** The sorted lines that were hashed, each ending in LF. */
  lines: string[];
}

/** The tree digest does not apply to this candidate: it is not a `.js` file inside a package. */
export class TreeDigestNotApplicableError extends Error {
  constructor(
    message: string,
    readonly kind: "not-javascript" | "no-package",
  ) {
    super(message);
    this.name = "TreeDigestNotApplicableError";
  }
}

export function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function isJavaScriptPath(path: string): boolean {
  return path.endsWith(".js") || path.endsWith(".mjs") || path.endsWith(".cjs");
}

/** Step 1: the nearest directory at or above the entry's real directory that contains `package.json`. */
export function agentPackageRoot(entry: string): string | undefined {
  let dir = dirname(realpathSync(entry));
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

function resolveDependency(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (basename(dir) !== "node_modules") {
      const candidate = join(dir, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    }
    if (dirname(dir) === dir) return undefined;
  }
}

function dependencyNames(packageDir: string): string[] {
  const pkg: unknown = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) throw new Error(`${join(packageDir, "package.json")} is not a JSON object`);
  const names = new Set<string>();
  for (const key of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
    const section = (pkg as Record<string, unknown>)[key];
    if (typeof section !== "object" || section === null || Array.isArray(section)) continue;
    for (const name of Object.keys(section)) names.add(name);
  }
  return [...names];
}

/** Step 2: the resolved package set, the agent's own package first. */
export function agentPackageSet(root: string): string[] {
  const seen = new Set<string>([root]);
  const queue = [root];
  for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
    for (const name of dependencyNames(dir)) {
      const hit = resolveDependency(dir, name);
      if (hit !== undefined && !seen.has(hit)) {
        seen.add(hit);
        queue.push(hit);
      }
    }
  }
  return [...seen];
}

const CONTROL = /[\x00-\x1f]/;

interface Walk {
  lines: Buffer[];
  files: number;
  symlinks: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
}

function walk(base: string, dir: string, state: Walk): void {
  // Names are read as bytes: a name that is not valid UTF-8 would otherwise be decoded lossily into its label.
  for (const raw of readdirSync(dir, { encoding: "buffer" })) {
    const name = raw.toString("utf8");
    if (!Buffer.from(name, "utf8").equals(raw)) throw new Error(`a file name in ${dir} is not valid UTF-8`);
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      walk(base, path, state);
      continue;
    }
    const label = relative(base, path).split(sep).join("/");
    if (CONTROL.test(label)) throw new Error(`control character in the path of an entry in ${dir}`);
    if (state.lines.length >= state.maxEntries) throw new Error(`more than ${state.maxEntries} entries`);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(path, { encoding: "buffer" });
      // A line break in the target would make one entry read as two lines.
      if (target.some((byte) => byte < 0x20)) throw new Error(`control character in the target of symlink ${path}`);
      state.symlinks++;
      state.lines.push(Buffer.concat([Buffer.from(`${label}\tsymlink:`, "utf8"), target, Buffer.from("\n")]));
      continue;
    }
    if (!stat.isFile()) throw new Error(`unsupported file type: ${path}`);
    state.bytes += stat.size;
    if (state.bytes > state.maxBytes) throw new Error(`more than ${state.maxBytes} bytes`);
    state.files++;
    state.lines.push(Buffer.from(`${label}\t${fileSha256(path)}\n`, "utf8"));
  }
}

/**
 * The `kcp-agent-tree-v1` digest for the agent whose entry file is `entry` (symlinks to it are followed).
 * Throws `TreeDigestNotApplicableError` when the entry is not a `.js`/`.mjs`/`.cjs` file inside a package, and a
 * plain `Error` when the tree cannot be read or is over the limits.
 */
export function agentTreeDigest(entry: string, limits: TreeDigestLimits = {}): AgentTreeDigest {
  const real = realpathSync(entry);
  if (!isJavaScriptPath(real)) throw new TreeDigestNotApplicableError(`${entry} is not a .js, .mjs or .cjs file`, "not-javascript");
  const root = agentPackageRoot(real);
  if (root === undefined) throw new TreeDigestNotApplicableError(`${entry} has no package.json above it`, "no-package");

  const packages = agentPackageSet(root);
  const roots = packages.filter((dir) => !packages.some((other) => other !== dir && dir.startsWith(other + sep)));
  const state: Walk = {
    lines: [],
    files: 0,
    symlinks: 0,
    bytes: 0,
    maxEntries: limits.maxEntries ?? TREE_DIGEST_MAX_ENTRIES,
    maxBytes: limits.maxBytes ?? TREE_DIGEST_MAX_BYTES,
  };
  for (const dir of roots) walk(root, dir, state);
  state.lines.sort(Buffer.compare);

  const hash = createHash("sha256").update(`${TREE_DIGEST_VERSION}\n`);
  for (const line of state.lines) hash.update(line);

  let packageLabel: string | undefined;
  const own: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (typeof own === "object" && own !== null) {
    const { name, version } = own as Record<string, unknown>;
    if (typeof name === "string" && typeof version === "string") packageLabel = `${name} ${version}`;
  }

  return {
    digest: hash.digest("hex"),
    root,
    roots: roots.map((dir) => relative(root, dir).split(sep).join("/") || "."),
    packages: packages.length,
    packageLabel,
    files: state.files,
    symlinks: state.symlinks,
    bytes: state.bytes,
    lines: state.lines.map((line) => line.toString("utf8")),
  };
}
