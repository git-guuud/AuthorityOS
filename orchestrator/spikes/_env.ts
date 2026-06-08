/**
 * Day 1 spike env loader. Loads the repo-root .env (the single source of truth
 * the user populated from myTasks.md) so throwaway spike scripts can hit live
 * sponsor APIs. Throwaway — not wired into the orchestrator runtime.
 */
import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
// spikes/ -> orchestrator/ -> repo root
config({ path: resolve(here, "../../.env") });

export function need(key: string): string {
  const v = process.env[key];
  if (!v || v.trim() === "") {
    throw new Error(`Missing required env: ${key} (populate it in repo-root .env)`);
  }
  return v.trim();
}

export function get(key: string, fallback = ""): string {
  return (process.env[key] ?? fallback).trim();
}

/** Pretty pass/fail for spike output. */
export function ok(msg: string): void {
  console.log(`\x1b[32m✓ ${msg}\x1b[0m`);
}
export function fail(msg: string, err?: unknown): void {
  console.error(`\x1b[31m✗ ${msg}\x1b[0m`);
  if (err) console.error(err);
}
