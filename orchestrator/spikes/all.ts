/**
 * Day 1 spike runner — runs every sponsor SDK spike in isolation and prints a
 * green/red summary. Throwaway harness; not part of the orchestrator runtime.
 *
 *   pnpm --filter @authorityos/orchestrator spikes
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const spikes = ["delegation", "x402", "oneshot", "venice"] as const;

function run(name: string): Promise<boolean> {
  return new Promise((res) => {
    console.log(`\n══════════════════ ${name.toUpperCase()} ══════════════════`);
    const child = spawn("npx", ["tsx", resolve(here, `${name}.ts`)], { stdio: "inherit" });
    child.on("exit", (code) => res(code === 0));
  });
}

const results: Record<string, boolean> = {};
for (const name of spikes) {
  results[name] = await run(name);
}

console.log("\n══════════════════ SUMMARY ══════════════════");
for (const [name, pass] of Object.entries(results)) {
  console.log(`${pass ? "\x1b[32m✓ PASS\x1b[0m" : "\x1b[31m✗ FAIL\x1b[0m"}  ${name}`);
}
const failed = Object.values(results).filter((p) => !p).length;
process.exit(failed > 0 ? 1 : 0);
