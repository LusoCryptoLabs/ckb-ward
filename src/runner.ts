import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_MAX_CYCLES, type LockRun, type RunLock } from "./lock.ts";

export { DEFAULT_MAX_CYCLES, type LockRun, type MockCell, type MockTransaction, type RunLock } from "./lock.ts";

export interface CkbDebuggerOptions {
  /** The ckb-debugger executable. Inside WSL, give the full path (no login shell runs). */
  command?: string;
  /** Run through `wsl -d <distro>` (Windows). Unset: run the command directly. */
  wsl?: { distro: string; user?: string };
  /** Cycle limit for one run. Default 70,000,000 (ten times the largest lock measured here). */
  maxCycles?: number;
  /** Where the mock file is written. Default: the OS temp directory. */
  tmpDir?: string;
  timeoutMs?: number;
}

/** Most stdout kept from one run. A lock can print through the debug syscall; only the tail matters. */
const MAX_KEPT_OUTPUT = 1 << 20;

/** C:\a\b -> /mnt/c/a/b */
export function toWslPath(path: string): string {
  return path.replace(/^([A-Za-z]):[\\/]/, (_, d: string) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, "/");
}

interface Exited {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<Exited> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    const keep = (s: string) => (s.length > MAX_KEPT_OUTPUT ? s.slice(-MAX_KEPT_OUTPUT) : s);
    child.stdout.on("data", (b: Buffer) => (stdout = keep(stdout + b.toString("utf8"))));
    child.stderr.on("data", (b: Buffer) => (stderr = keep(stderr + b.toString("utf8"))));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const RESULT = /^Run result: (-?\d+)$/;
const CYCLES = /^All cycles: ([\d,]+)(?:\([^)]*\))?$/;

/**
 * Reads the outcome of one ckb-debugger run (tested with 1.1.1).
 *
 * The debugger ends stdout with its own two lines, "Run result: <exit code>" and
 * "All cycles: <n>", and exits 0 only when the script exited 0 (254 otherwise). A lock can print
 * through the debug syscall, and its text reaches stdout as "Script log: ..." with any line feeds
 * kept, so it can print lines that look like the debugger's. Only the last two lines of stdout
 * count, and an exit 0 counts only when the debugger process also exited 0.
 */
export function parseDebuggerRun(r: Exited): LockRun {
  const lines = r.stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const result = lines.at(-2)?.match(RESULT);
  const cycles = lines.at(-1)?.match(CYCLES);
  const output = [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join("\n");
  const parsed = result && cycles ? Number(result[1]) : null;
  const cyclesValue = cycles ? BigInt(cycles[1].replace(/,/g, "")) : undefined;
  // Exit 0 needs both the debugger's last lines and its process status. A non-zero lock exit is
  // reported as such only when the debugger also failed, so the two never disagree.
  let code: number | null = null;
  if (parsed === 0 && r.status === 0) code = 0;
  else if (parsed !== null && parsed !== 0 && r.status !== 0 && r.status !== null) code = parsed;
  return { code, cycles: code === null ? undefined : cyclesValue, output };
}

/**
 * A RunLock backed by ckb-debugger (tested with 1.1.1, script version 2). Good for development and
 * tests. A production verifier should embed ckb-script with the target chain's consensus instead.
 */
export function ckbDebugger(options: CkbDebuggerOptions = {}): RunLock {
  const command = options.command ?? "ckb-debugger";
  const maxCycles = options.maxCycles ?? DEFAULT_MAX_CYCLES;
  const timeoutMs = options.timeoutMs ?? 60_000;
  return async (mock, at) => {
    if (at) throw new Error("ckb-debugger runs one fixed VM version: it cannot verify at a block, use wardVm or ckbVmJs");
    const dir = await mkdtemp(join(options.tmpDir ?? tmpdir(), "ckb-ward-"));
    try {
      const file = join(dir, "mock.json");
      await writeFile(file, JSON.stringify(mock));
      const args = ["--tx-file", options.wsl ? toWslPath(file) : file, "--script", "input.0.lock", "--max-cycles", String(maxCycles)];
      const r = options.wsl
        ? await run("wsl", ["-d", options.wsl.distro, "-u", options.wsl.user ?? "root", "--exec", command, ...args], timeoutMs)
        : await run(command, args, timeoutMs);
      return parseDebuggerRun(r);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

export interface WardVmOptions {
  /** The ward-vm executable (vm/ in this repository). Inside WSL, give the full path. */
  command?: string;
  /** Run through `wsl -d <distro>` (Windows). Unset: run the command directly. */
  wsl?: { distro: string; user?: string };
  /** The chain whose consensus the lock runs under: its spec decides the VM version and syscalls. */
  chain: "mainnet" | "testnet";
  /** Epoch number of the chain's tip, or a function that reads it (see tipEpoch). Verifying at a block uses the block's. */
  epoch: bigint | (() => Promise<bigint>);
  /** Cycle limit for one run. Default 70,000,000. */
  maxCycles?: number;
  /** Where the mock file is written. Default: the OS temp directory. */
  tmpDir?: string;
  timeoutMs?: number;
}

/**
 * Reads the outcome of one ward-vm run: one line of JSON on stdout, {"code":n,"cycles":"c"} when
 * the lock ran to an exit, {"code":null,"error":"..."} when it did not. The lock's debug output is
 * on stderr and cannot reach stdout, so it cannot forge the result line.
 */
export function parseWardVmRun(r: Exited): LockRun {
  const plain = (s: string) => s.replace(/^ward-vm: /, "");
  const output = [plain(r.stderr.trim()), r.stdout.trim()].filter(Boolean).join("\n");
  if (r.status !== 0) return { code: null, output };
  const last = r.stdout.trim().split("\n").at(-1) ?? "";
  try {
    const j = JSON.parse(last) as { code: unknown; cycles?: unknown; error?: unknown };
    if (Number.isInteger(j.code) && typeof j.cycles === "string" && /^\d+$/.test(j.cycles)) {
      return { code: j.code as number, cycles: BigInt(j.cycles), output };
    }
    // The reason the lock did not run, in words, not the JSON line that carried it.
    if (j.code === null && typeof j.error === "string") return { code: null, output: [plain(r.stderr.trim()), j.error].filter(Boolean).join("\n") };
    return { code: null, output };
  } catch {
    return { code: null, output };
  }
}

/** The epoch number of a node's tip block (get_tip_header). */
export async function tipEpoch(rpcUrl: string, timeoutMs = 10_000): Promise<bigint> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_tip_header", params: [] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json()) as { result?: { epoch?: string }; error?: { message?: string } };
  if (!body.result?.epoch) throw new Error(`get_tip_header: ${body.error?.message ?? "no epoch"}`);
  return BigInt(body.result.epoch) & 0xffffffn;
}

/**
 * A RunLock backed by ward-vm: ckb-script from the node's own release, under the consensus of
 * `chain` at the tip's epoch, with only the node's syscalls. This is the runner for production; it
 * answers what a node would answer for a real spend, which ckb-debugger (fixed VM version, extra
 * syscalls for development) does not promise.
 */
export function wardVm(options: WardVmOptions): RunLock {
  const command = options.command ?? "ward-vm";
  const maxCycles = options.maxCycles ?? DEFAULT_MAX_CYCLES;
  const timeoutMs = options.timeoutMs ?? 60_000;
  return async (mock, at) => {
    const epoch = at ? BigInt(at.header.epoch) & 0xffffffn : typeof options.epoch === "function" ? await options.epoch() : options.epoch;
    const dir = await mkdtemp(join(options.tmpDir ?? tmpdir(), "ckb-ward-"));
    try {
      const file = join(dir, "mock.json");
      await writeFile(file, JSON.stringify(mock));
      const args = ["--tx-file", options.wsl ? toWslPath(file) : file, "--chain", options.chain, "--epoch", String(epoch), "--max-cycles", String(maxCycles)];
      const r = options.wsl
        ? await run("wsl", ["-d", options.wsl.distro, "-u", options.wsl.user ?? "root", "--exec", command, ...args], timeoutMs)
        : await run(command, args, timeoutMs);
      return parseWardVmRun(r);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
