import { expect } from "bun:test";
import { basename, isAbsolute } from "node:path";

/** The arguments that start an agent with NODE_OPTIONS, NODE_PATH and NODE_COMPILE_CACHE removed from its environment. */
export const SCRUB = ["-u", "NODE_OPTIONS", "-u", "NODE_PATH", "-u", "NODE_COMPILE_CACHE"];

interface Invocation {
  command: string;
  args: string[];
}

/**
 * Checks that `invocation` is `<absolute env> -u NODE_OPTIONS -u NODE_PATH -u NODE_COMPILE_CACHE <program> <args...>` and returns
 * `[program, ...args]`.
 */
export function scrubbed(invocation: Invocation | undefined): string[] {
  expect(invocation).toBeDefined();
  expect(isAbsolute(invocation!.command)).toBe(true);
  expect(basename(invocation!.command)).toBe("env");
  expect(invocation!.args.slice(0, SCRUB.length)).toEqual(SCRUB);
  return invocation!.args.slice(SCRUB.length);
}

/**
 * Checks that `invocation` runs a `.js` agent as `<absolute env> -u NODE_OPTIONS -u NODE_PATH -u NODE_COMPILE_CACHE <absolute node> <file>`
 * and returns `{ node, args }`, where `args` is what follows the node path.
 */
export function underNode(invocation: Invocation | undefined): { node: string; args: string[] } {
  const [node = "", ...args] = scrubbed(invocation);
  expect(isAbsolute(node)).toBe(true);
  expect(basename(node)).toBe("node");
  return { node, args };
}
