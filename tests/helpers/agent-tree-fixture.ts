import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * A small kcp-agent install with fixed contents, laid out the way npm hoists it:
 *
 *   node_modules/kcp-agent      depends on dep-a; has a nested bin symlink
 *   node_modules/dep-a          depends on dep-b
 *   node_modules/dep-b
 *   node_modules/unrelated      nobody depends on it
 *
 * Returns the path of the agent's entry file.
 */
export const FIXTURE_FILES: Record<string, string> = {
  "node_modules/kcp-agent/package.json": '{"name":"kcp-agent","version":"1.0.0","dependencies":{"dep-a":"^1.0.0"}}\n',
  "node_modules/kcp-agent/dist/cli.js": "// cli\n",
  "node_modules/kcp-agent/dist/planner.js": "// planner\n",
  "node_modules/kcp-agent/node_modules/tool/run.js": "// tool\n",
  "node_modules/dep-a/package.json": '{"name":"dep-a","version":"1.0.0","dependencies":{"dep-b":"^1.0.0"}}\n',
  "node_modules/dep-a/index.js": "// dep-a\n",
  "node_modules/dep-b/package.json": '{"name":"dep-b","version":"1.0.0"}\n',
  "node_modules/dep-b/index.js": "// dep-b\n",
  "node_modules/unrelated/package.json": '{"name":"unrelated","version":"1.0.0"}\n',
  "node_modules/unrelated/index.js": "// unrelated\n",
};

/** The fixture's one symlink: path and target. */
export const FIXTURE_LINK = { path: "node_modules/kcp-agent/node_modules/.bin/tool", target: "../tool/run.js" };

/** `kcp-agent-tree-v1` of the fixture, computed independently with the documented shell commands. */
export const FIXTURE_TREE_DIGEST = "17b3f6a302a51ea8584494ba61b1821d2f6d79eb31d766cdba280766c472ab48";

export function writeAgentFixture(base: string): string {
  for (const [path, content] of Object.entries(FIXTURE_FILES)) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), content);
  }
  mkdirSync(dirname(join(base, FIXTURE_LINK.path)), { recursive: true });
  symlinkSync(FIXTURE_LINK.target, join(base, FIXTURE_LINK.path));
  return join(base, "node_modules", "kcp-agent", "dist", "cli.js");
}
