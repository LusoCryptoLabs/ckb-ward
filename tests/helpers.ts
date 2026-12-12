import { readdirSync, readFileSync } from "node:fs";
import { ccc } from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { ckbDebugger, jsonRpc, parseMessage, tipEpoch, wardVm, type Expect, type RunLock } from "../src/index.ts";

export interface Control {
  about: string;
  /** Exit code of the lock, when the lock is what refuses it. */
  exit?: number;
  tx: ccc.TransactionLike;
  forgedDep?: any;
}

export interface Vector {
  file: string;
  name: string;
  /** The chain the proof was signed for and its cell deps live on. Default testnet. */
  network?: "testnet" | "mainnet";
  /** Version of the signed bytes, the digit in PROOF_TAG. */
  version: 1;
  /**
   * The first block at or after "Issued at" plus 60 seconds, the time the replays check against.
   * The replays verify at it (VerifyOptions.atBlock), so a dep spent since does not stop them.
   */
  block: number;
  about: string;
  lock: ccc.ScriptLike;
  message: string;
  tx: ccc.TransactionLike;
  /** Offset in witness 0 of a byte inside the signature. */
  signatureByte: number;
  /** Exit code of the lock for the same witness on another message's template. */
  otherMessageExit: number;
  /** Exit code of the lock with one bit flipped at signatureByte. */
  signatureFlipExit: number;
  controls?: Record<string, Control>;
}

const DIR = new URL("./vectors/", import.meta.url);
export const vectors: Vector[] = readdirSync(DIR)
  .filter((f) => f.endsWith(".json"))
  .map((f) => ({ file: f, ...JSON.parse(readFileSync(new URL(f, DIR), "utf8")) }));

/** Testnet RPC. CKB_WARD_OFFLINE=1 skips every test that needs it. */
export const RPC_URL = process.env.CKB_RPC_URL ?? "https://testnet.ckb.dev/rpc";
export const NO_NETWORK = process.env.CKB_WARD_OFFLINE === "1" ? "CKB_WARD_OFFLINE=1" : false;
/** Mainnet RPC, for the mainnet vectors only (read only: their deps are read, nothing is sent). */
export const MAINNET_RPC_URL = process.env.CKB_MAINNET_RPC_URL ?? "https://mainnet.ckb.dev/rpc";
export const rpcFor = (v: { network?: string }) => (v.network === "mainnet" ? MAINNET_RPC_URL : RPC_URL);

/**
 * The lock runner. Tests that run a lock are skipped unless CKB_DEBUGGER (the executable) or
 * CKB_DEBUGGER_WSL (a WSL distro holding it) is set. Example on Windows:
 * CKB_DEBUGGER_WSL=ChiralSP1 CKB_DEBUGGER=/root/.cargo/bin/ckb-debugger npm test
 */
const command = process.env.CKB_DEBUGGER;
const distro = process.env.CKB_DEBUGGER_WSL;
export const debuggerRunLock: RunLock | undefined =
  command || distro ? ckbDebugger({ command, wsl: distro ? { distro, user: process.env.CKB_DEBUGGER_WSL_USER } : undefined }) : undefined;

/**
 * ward-vm (vm/ in this repository): WARD_VM (the executable) or WARD_VM_WSL (a WSL distro holding
 * it). It runs under testnet's consensus at the tip's epoch, read from the RPC; offline, at
 * OFFLINE_EPOCH, a testnet epoch of 2026-11-05 (after the 2023 hardfork, like the tip).
 */
export const OFFLINE_EPOCH = 14137n;
const vmCommand = process.env.WARD_VM;
const vmDistro = process.env.WARD_VM_WSL;
export const wardVmRunLock: RunLock | undefined =
  vmCommand || vmDistro
    ? wardVm({
        command: vmCommand,
        wsl: vmDistro ? { distro: vmDistro, user: process.env.WARD_VM_WSL_USER } : undefined,
        chain: "testnet",
        epoch: process.env.CKB_WARD_OFFLINE === "1" ? OFFLINE_EPOCH : () => tipEpoch(RPC_URL),
      })
    : undefined;

/** ward-vm under mainnet's consensus, for the mainnet vectors; offline at a mainnet epoch of 2026-11-05. */
export const wardVmMainnetRunLock: RunLock | undefined =
  vmCommand || vmDistro
    ? wardVm({
        command: vmCommand,
        wsl: vmDistro ? { distro: vmDistro, user: process.env.WARD_VM_WSL_USER } : undefined,
        chain: "mainnet",
        epoch: process.env.CKB_WARD_OFFLINE === "1" ? 15242n : () => tipEpoch(MAINNET_RPC_URL),
      })
    : undefined;

/** The runner the tests use: ckb-debugger when it is set, else ward-vm. */
export const runLock: RunLock | undefined = debuggerRunLock ?? wardVmRunLock;
/** The same, for a vector: ward-vm runs under the vector's chain. */
export const runLockFor = (v: { network?: string }): RunLock | undefined => debuggerRunLock ?? (v.network === "mainnet" ? wardVmMainnetRunLock : wardVmRunLock);
export const wardVmFor = (v: { network?: string }): RunLock | undefined => (v.network === "mainnet" ? wardVmMainnetRunLock : wardVmRunLock);
export const NO_DEBUGGER = runLock ? false : "set CKB_DEBUGGER, CKB_DEBUGGER_WSL, WARD_VM or WARD_VM_WSL to run locks";
export const NO_VM = NO_NETWORK || NO_DEBUGGER;
/** Replaying a saved proof at its block needs the network and ward-vm (ckb-debugger cannot run at an epoch). */
export const NO_AT_BLOCK = NO_NETWORK || (wardVmRunLock ? false : "set WARD_VM or WARD_VM_WSL: replaying at a block needs ward-vm");
const headers = new Map<string, Promise<{ epoch: string; timestamp: string }>>();
/** The header of a saved proof's block, for running its lock at that block's epoch. */
export function headerAt(v: { network?: string; block: number }): Promise<{ epoch: string; timestamp: string }> {
  const key = `${v.network ?? "testnet"}:${v.block}`;
  if (!headers.has(key)) headers.set(key, jsonRpc(rpcFor(v))("get_header_by_number", [ccc.numToHex(v.block)]));
  return headers.get(key)!;
}
export const NO_BOTH = debuggerRunLock && wardVmRunLock ? false : "set both a ckb-debugger and a ward-vm runner to compare them";

/** The same message with one more character in the nonce. */
export const otherMessage = (message: string) => message.replace(/\nNonce: (.*)$/, "\nNonce: $1x");

/** A copy of the transaction with one bit flipped in witness 0 at the given byte offset. */
export function flipWitnessByte(txLike: ccc.TransactionLike, offset: number): ccc.Transaction {
  const tx = ccc.Transaction.from(txLike).clone();
  const w = ccc.bytesFrom(tx.witnesses[0]).slice();
  w[offset] ^= 0x01;
  tx.witnesses[0] = ccc.hexFrom(w);
  return tx;
}

/** test_tx_pool_accept: the node's full check, nothing added to the pool. Returns the error text. */
export async function poolAccept(txLike: ccc.TransactionLike, rpcUrl = RPC_URL): Promise<string> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "test_tx_pool_accept", params: [JsonRpcTransformers.transactionFrom(ccc.Transaction.from(txLike)), "passthrough"] }),
  });
  const body = await res.json();
  return body.error ? String(body.error.message) : `ACCEPTED ${JSON.stringify(body.result)}`;
}

/**
 * What a platform that issued `message` passes as `expect`: the message as stored, its own domain
 * and chain, the account and nonce, a 10 minute window, and a clock one minute after issue.
 */
export function expectFor(message: string, overrides: Partial<Expect> = {}): Expect {
  const f = parseMessage(message);
  return { message, domain: f.domain, account: f.account, nonce: f.nonce, chain: f.chain, maxAgeSeconds: 600, now: new Date(Date.parse(f.issuedAt) + 60_000), ...overrides };
}
