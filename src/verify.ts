import { ccc } from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { parseMessage, type MessageFields } from "./message.ts";
import type { LockRun, MockCell, MockTransaction, RunLock } from "./lock.ts";
import { PROOF_INPUT_CAPACITY, proofTemplate, proofTemplateLike, proofVersionOf, type ProofVersion } from "./template.ts";
import { cellAt } from "./snapshot.ts";
import { lockProblem, rewritten, wireProblem } from "./wire.ts";

/** What the prover hands in: the lock it claims, the message it was asked to sign, the signed tx. */
export interface Proof {
  lock: ccc.ScriptLike;
  message: string;
  tx: ccc.TransactionLike;
}

/**
 * What the platform issued and expects back. Every field but `now` is required: a verifier that
 * skips one accepts proofs made for another platform, account, lock, chain or time.
 */
export interface Expect {
  /** The exact message the platform issued for this nonce, as it stored it. Compared byte for byte. */
  message: string;
  /** The platform's own domain. */
  domain: string;
  /** The account the lock is being linked to. */
  account: string;
  /** The nonce the platform issued for this account and lock. */
  nonce: string;
  /** Genesis hash of the chain, from the platform's config (never from the proof or the node). */
  chain: ccc.HexLike;
  /** How long after "Issued at" the message is still accepted. */
  maxAgeSeconds: number;
  now?: Date;
}

export interface VerifyOptions {
  /** CKB node JSON RPC of the chain in `expect.chain`. Cell deps are read from it. */
  rpcUrl: string;
  runLock: RunLock;
  /** Required. verify() refuses without it. */
  expect: Expect;
  /**
   * Called once, after every check that needs no chain read has passed and before the first chain
   * read. Return false when the nonce is already used; verify() then refuses without reading the
   * chain. Put the platform's compare-and-set here, so each nonce pays for at most one set of chain
   * reads and lock runs, whether the proof is then accepted or not.
   */
  claimNonce?: (fields: MessageFields) => boolean | Promise<boolean>;
  /**
   * After the lock accepts, run it twice more: with an empty witness, and with the same witness on
   * the template of another message. If either opens, nobody holds the lock alone (an
   * always-success lock, or a witness that does not commit to the message, like a password), and
   * the proof is refused. Default true. Turn off only to measure what the probes stop.
   */
  probes?: boolean;
  /** Timeout of each chain read. Default RPC_TIMEOUT_MS. */
  rpcTimeoutMs?: number;
  /** Largest witness accepted, in bytes. Default MAX_WITNESS_BYTES. */
  maxWitnessBytes?: number;
  /**
   * Time allowed for all the chain reads of one verify() call together, in milliseconds. Default
   * VERIFY_DEADLINE_MS. A read that would start after it, or run past it, throws: the node is too slow.
   */
  deadlineMs?: number;
  /**
   * Verify as the chain stood at this block (spec section 5, verifying at a block): the time is the
   * block's timestamp (`expect.now` is not used), the lock runs at the block's epoch, and each cell
   * dep and header dep is read as it was at the block, so the answer is the same on any node and at
   * any later time. Keep the runner's cycle limit at DEFAULT_MAX_CYCLES for that. Unset: the chain
   * as it is now. Throws when the block is past the tip, and with ckbDebugger, which cannot run at a
   * given epoch.
   */
  atBlock?: ccc.NumLike;
  /**
   * Accept only a lock of one of these kinds, and refuse any other before any chain read. Unset:
   * any lock that passes the other checks.
   */
  locks?: readonly LockKind[];
}

export type VerifyResult =
  | {
      ok: true;
      fields: MessageFields;
      cycles?: bigint;
      /**
       * Every cell the proof's deps resolved to, dep group members included, read live. The lock's
       * code and settings live there: a binding stays valid only while all of them are still live
       * (a key rotation, a recovery or a lock upgrade spends one, and the owner proves again).
       */
      cellDeps: ccc.OutPoint[];
    }
  | { ok: false; reason: string; run?: LockRun };

/** Largest number of cell deps a proof may list (JoyID, the largest measured here, uses 5). */
export const MAX_CELL_DEPS = 16;
/** Largest number of header deps a proof may list. Most proofs list none; a header-reading lock a few. */
export const MAX_HEADER_DEPS = 8;
/**
 * Most cells all dep groups of a proof may list together, counted from the groups' data before any
 * member is read (the secp256k1 dep group, the largest measured here, lists 2).
 */
export const MAX_DEP_GROUP_MEMBERS = 32;
/**
 * Largest transaction, as the node counts it: serialized size in a block (the transaction's bytes
 * plus a 4 byte offset). The consensus block limit on testnet and mainnet; measured on testnet,
 * 597,000 passes that check and 597,001 is refused with ExceededMaximumBlockBytes.
 */
export const MAX_TX_BYTES = 597_000;
/**
 * Default largest witness. The largest measured here is 7,913 bytes (quantum-resistant lock, one
 * SLH-DSA-SHA2-128s key); this leaves room for larger parameter sets (SLH-DSA 256f is 49,856 bytes,
 * not measured here).
 */
export const MAX_WITNESS_BYTES = 65_536;
/** Default timeout of one chain read. */
export const RPC_TIMEOUT_MS = 10_000;
/** Default time for all the chain reads of one verify() call. A proof makes at most 57 reads. */
export const VERIFY_DEADLINE_MS = 60_000;
/** Largest answer accepted from the node, in bytes: the largest cell a proof can list is under 1 MB of hex. */
export const MAX_RPC_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Allowed clock difference for "Issued at" in the future. */
export const CLOCK_SKEW_SECONDS = 60;

/**
 * The JSON RPC methods each entry point calls (the same as the Rust crate's lists). The node must
 * answer them as a standard CKB node with its indexer enabled answers them now. In the default mode
 * `get_block_hash` is only asked for block 0; at a block, only for block 0 and header dep blocks at
 * or before it. The lock runner may read the node on its own (the epoch), apart from these.
 */
export const VERIFY_RPC_METHODS = ["get_block_hash", "get_tip_header", "get_live_cell", "get_header"] as const;
/** The methods `verify` calls with `atBlock` set. */
export const VERIFY_AT_BLOCK_RPC_METHODS = [
  "get_block_hash",
  "get_tip_header",
  "get_header_by_number",
  "get_transaction",
  "get_live_cell",
  "get_header",
  "get_indexer_tip",
  "get_transactions",
] as const;
/** The methods `depsLiveAt` calls. */
export const DEPS_LIVE_AT_RPC_METHODS = ["get_tip_header", "get_indexer_tip", "get_transaction", "get_live_cell", "get_transactions"] as const;
/** The methods `daoWeightAt` calls. */
export const DAO_WEIGHT_AT_RPC_METHODS = ["get_tip_header", "get_indexer_tip", "get_transactions", "get_transaction"] as const;

/**
 * Omnilock, by type hash of its deployments and by data hash of their code. An Omnilock whose
 * flags byte (args byte 21) has bit 0 set is in administrator mode: it also opens for any identity
 * in an admin list cell the administrator controls, so one admin key proves every lock that names
 * that list (SPEC section 6, rule 6). A copy under another code hash is not recognised.
 */
export const OMNILOCK_CODE_HASHES: readonly ccc.Hex[] = [
  "0xf329effd1c475a2978453c8600e1eaf0bc2087ee093c3ee64cc96ec6847752cb", // testnet type hash (CCC)
  "0x79f90bb5e892d80dd213439eeab551120eb417678824f282b4ffb5f21bad2e1e", // testnet type hash, 2022 deployment
  "0x9b819793a64463aed77c615d6cb226eea5487ccfc0783043a587254cda2b6f26", // mainnet type hash (RFC 0042)
  "0x6b29b6f10346b43c540e53806ba88ba0fe3a0c3a29d7448ef555840c8f8318fa", // testnet code since 2024-04-12
  "0x768f306681da232ceb0b94f436c5f813377179762a831c5ad8797bd4fd2d118d", // mainnet code (cell 0xc76edf46...:0, read 2026-11-05); testnet code 2024-01 to 2024-04
  "0x1bf147d1c95a5ad51016bd426c33f364257e685af54df26fc69ec40e3ae267d1", // testnet code, 2022 deployment
];

/** A lock by its code hash and hash type, whatever its args: what a platform accepts or refuses. */
export interface LockKind {
  codeHash: ccc.HexLike;
  hashType: ccc.HashTypeLike;
}

/**
 * The locks of the signed test vectors (spec section 13), by network. Each was accepted with both
 * probes on, and refused with one signature bit flipped. The spec does not recommend passing it as
 * `locks` (section 9, rule 11): it leaves out every other lock and changes between releases.
 */
export const TESTED_LOCKS: Record<"testnet" | "mainnet", readonly (LockKind & { name: string })[]> = {
  testnet: [
    { name: "secp256k1", codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hashType: "type" },
    { name: "secp256k1 multisig", codeHash: "0x36c971b8d41fbd94aabca77dc75e826729ac98447b46f91e00796155dddb0d29", hashType: "data1" },
    { name: "anyone-can-pay", codeHash: "0x3419a1c09eb2567f6552ee7a8ecffd64155cffe0f1796e6e61ec088d740c1356", hashType: "type" },
    { name: "JoyID", codeHash: "0xd23761b364210735c19c60561d213fb3beae2fd6172743719eff6920e020baac", hashType: "type" },
    { name: "Omnilock", codeHash: "0xf329effd1c475a2978453c8600e1eaf0bc2087ee093c3ee64cc96ec6847752cb", hashType: "type" },
    { name: "Nostr lock", codeHash: "0x6ae5ee0cb887b2df5a9a18137315b9bdc55be8d52637b2de0624092d5f0c91d5", hashType: "type" },
    { name: "PW-lock", codeHash: "0x58c5f491aba6d61678b7cf7edf4910b1f5e00ec0cde2f42e0abb4fd9aff25a63", hashType: "type" },
    { name: "quantum-resistant lock", codeHash: "0x147ecbb5c5127d982ee1362d2c2bb4267803da2eb006d150e88af6caaa0a7eaf", hashType: "data1" },
    { name: "Cellula smart account", codeHash: "0x8f73d5d875b70c248c281052c9f67e2d7a2dbbee47a1ae71e68f44fed47b436e", hashType: "type" },
  ],
  mainnet: [
    { name: "secp256k1", codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hashType: "type" },
    { name: "JoyID", codeHash: "0xd00c84f0ec8fd441c38bc3f87a371f547190f2fcff88e642bc5bf54b9e318323", hashType: "type" },
    { name: "PW-lock", codeHash: "0xbf43c3602455798c1a61a596e0d95278864c552fafe231c063b3fabf97a8febc", hashType: "type" },
    { name: "quantum-resistant lock", codeHash: "0x302d35982f865ebcbedb9a9360e40530ed32adb8e10b42fbbe70d8312ff7cedf", hashType: "type" },
  ],
};

/** True when `lock` is of one of `kinds`. */
export function lockIsOneOf(lock: ccc.ScriptLike, kinds: readonly LockKind[]): boolean {
  const s = ccc.Script.from(lock);
  return kinds.some((k) => ccc.hexFrom(k.codeHash) === s.codeHash && ccc.hashTypeFrom(k.hashType) === s.hashType);
}

/** True for an Omnilock with the administrator flag set (OMNILOCK_CODE_HASHES). */
export function omnilockAdmin(lock: ccc.ScriptLike): boolean {
  const script = ccc.Script.from(lock);
  const args = ccc.bytesFrom(script.args);
  return OMNILOCK_CODE_HASHES.includes(script.codeHash) && args.length > 21 && (args[21] & 1) === 1;
}

type Rpc = (method: string, params: unknown[]) => Promise<any>;

/** The body of a response as text, refusing to buffer more than `max` bytes. */
async function readLimited(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new Error(`the node's answer is larger than ${max} bytes`);
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new Error(`the node's answer is larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(ccc.bytesConcat(...chunks));
}

/**
 * A JSON RPC client. Each call fails after timeoutMs, body included, and after `deadline` (a Date.now()
 * value shared by the calls of one verification): a call that would start later throws. An answer larger
 * than MAX_RPC_RESPONSE_BYTES is refused before it is buffered.
 */
export function jsonRpc(url: string, timeoutMs = RPC_TIMEOUT_MS, deadline?: number): Rpc {
  let id = 0;
  return async (method, params) => {
    const left = deadline === undefined ? timeoutMs : Math.min(timeoutMs, deadline - Date.now());
    if (left <= 0) throw new Error(`${method}: the time allowed for this verification has passed`);
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: ++id, jsonrpc: "2.0", method, params }),
      signal: AbortSignal.timeout(left),
    });
    const body = JSON.parse(await readLimited(res, MAX_RPC_RESPONSE_BYTES));
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  };
}

/**
 * Throws unless the node's indexer has indexed up to block `at`. An indexer that lags answers as the
 * chain was a few blocks ago: a deposit spent since would still look live. The search by script
 * (get_transactions) reads the indexer, so the check is made before it is used.
 */
export async function indexerReaches(rpc: Rpc, at: bigint): Promise<void> {
  const tip = await rpc("get_indexer_tip", []);
  const n = typeof tip?.block_number === "string" ? BigInt(tip.block_number) : -1n;
  if (n < at) throw new Error(`the indexer is at block ${n < 0n ? "unknown" : n}, behind the snapshot block ${at}`);
}

/** A cell dep the verifier refuses: not live, not a dep group, listed twice, or too many cells. */
export class CellDepError extends Error {}
/** The chain does not have this cell as live. Network failures are thrown as other errors. */
export class NotLiveError extends CellDepError {}

const key = (op: ccc.OutPoint) => `${op.txHash}:${Number(op.index)}`;

async function liveCell(rpc: Rpc, outPoint: ccc.OutPoint): Promise<MockCell> {
  const r = await rpc("get_live_cell", [JsonRpcTransformers.outPointFrom(outPoint), true]);
  if (r?.status !== "live") throw new NotLiveError(`cell dep ${key(outPoint)} is not live (${r?.status})`);
  return { output: r.cell.output, data: r.cell.data.content, header: null };
}

/** The member count of a dep group cell, read from its data before anything else. */
function depGroupCount(outPoint: ccc.OutPoint, data: Uint8Array): number {
  const n = data.length >= 4 ? Number(ccc.numLeFromBytes(data.slice(0, 4))) : -1;
  if (n < 0 || data.length !== 4 + 36 * n) throw new CellDepError(`cell dep ${key(outPoint)} is not a dep group`);
  return n;
}

/** The first out point listed twice, as the node refuses it (DuplicateCellDeps). */
export function duplicateCellDep(cellDeps: ccc.CellDepLike[]): ccc.OutPoint | undefined {
  const listed = new Set<string>();
  for (const d of cellDeps.map((x) => ccc.CellDep.from(x))) {
    if (listed.has(key(d.outPoint))) return d.outPoint;
    listed.add(key(d.outPoint));
  }
  return undefined;
}

export interface ResolveOptions {
  rpcTimeoutMs?: number;
  /** Read each cell as it was at this block (see VerifyOptions.atBlock), not as it is now. */
  atBlock?: ccc.NumLike;
  /** A Date.now() value after which no read starts (see jsonRpc). */
  deadline?: number;
  /** Default MAX_DEP_GROUP_MEMBERS. */
  maxDepGroupMembers?: number;
}

/**
 * Every cell dep as the chain has it now, read as a live cell, dep groups expanded. Never use cell
 * contents supplied by the prover. Bounded: an out point listed twice is refused before any read;
 * the dep groups' member counts are read from their data and refused above the limit before any
 * member is read; a member already read (listed directly or by another group) is not read again.
 * Throws CellDepError (NotLiveError when a cell is not live).
 */
export async function resolveCellDeps(rpcUrl: string, cellDeps: ccc.CellDepLike[], options: ResolveOptions = {}): Promise<MockTransaction["mock_info"]["cell_deps"]> {
  const max = options.maxDepGroupMembers ?? MAX_DEP_GROUP_MEMBERS;
  const deps = cellDeps.map((d) => ccc.CellDep.from(d));
  const twice = duplicateCellDep(deps);
  if (twice) throw new CellDepError(`cell dep ${key(twice)} is listed twice`);
  const rpc = jsonRpc(rpcUrl, options.rpcTimeoutMs, options.deadline);
  const at = options.atBlock === undefined ? undefined : ccc.numFrom(options.atBlock);
  // At a block, each cell's history is read from the indexer: check once that it reaches the block.
  if (at !== undefined) await indexerReaches(rpc, at);
  const read = (op: ccc.OutPoint) => (at === undefined ? liveCell(rpc, op) : cellAt(rpc, op, at));
  const out: MockTransaction["mock_info"]["cell_deps"] = [];
  const groups: { outPoint: ccc.OutPoint; data: Uint8Array; n: number }[] = [];
  let members = 0;
  for (const dep of deps) {
    const cell = await read(dep.outPoint);
    out.push({ cell_dep: { out_point: JsonRpcTransformers.outPointFrom(dep.outPoint), dep_type: dep.depType === "depGroup" ? "dep_group" : "code" }, ...cell });
    if (dep.depType !== "depGroup") continue;
    const data = ccc.bytesFrom(cell.data);
    const n = depGroupCount(dep.outPoint, data);
    members += n;
    if (members > max) throw new CellDepError(`cell dep groups list more than ${max} cells`);
    groups.push({ outPoint: dep.outPoint, data, n });
  }
  const seen = new Set(deps.map((d) => key(d.outPoint)));
  for (const g of groups) {
    for (let i = 0; i < g.n; i++) {
      const member = ccc.OutPoint.decode(g.data.slice(4 + 36 * i, 40 + 36 * i));
      if (seen.has(key(member))) continue;
      seen.add(key(member));
      out.push({ cell_dep: { out_point: JsonRpcTransformers.outPointFrom(member), dep_type: "code" }, ...(await read(member)) });
    }
  }
  return out;
}

/**
 * Every header dep read live from the chain, by block hash, in the order listed, each read once.
 * Never use header contents supplied by the prover. Throws NotLiveError when a header is unknown.
 */
export async function resolveHeaders(rpcUrl: string, headerDeps: ccc.HexLike[], rpcTimeoutMs?: number, deadline?: number, atBlock?: ccc.NumLike): Promise<unknown[]> {
  const rpc = jsonRpc(rpcUrl, rpcTimeoutMs, deadline);
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const dep of headerDeps) {
    const hash = ccc.hexFrom(dep);
    if (seen.has(hash)) continue;
    seen.add(hash);
    const header = await rpc("get_header", [hash]);
    if (!header) throw new NotLiveError(`header dep ${hash} is not live (unknown)`);
    if (atBlock !== undefined) {
      // At a block: the header must be on the main chain, at or before it.
      const block = ccc.numFrom(atBlock);
      const n = BigInt(header.number);
      if (n > block) throw new NotLiveError(`header dep ${hash} was not on the chain at block ${block} (block ${n})`);
      if ((await rpc("get_block_hash", [ccc.numToHex(n)])) !== hash) throw new NotLiveError(`header dep ${hash} is not on the main chain`);
    }
    out.push(header);
  }
  return out;
}

/** The ckb-debugger mock for a one input proof transaction. `headers` are the resolved header deps. */
export function mockTransaction(tx: ccc.Transaction, input: MockCell, cellDeps: MockTransaction["mock_info"]["cell_deps"], headers: unknown[] = []): MockTransaction {
  const i = tx.inputs[0];
  return {
    mock_info: {
      inputs: [{ input: { since: ccc.numToHex(i.since), previous_output: JsonRpcTransformers.outPointFrom(i.previousOutput) }, ...input }],
      cell_deps: cellDeps,
      header_deps: headers,
      extensions: [],
    },
    tx: JsonRpcTransformers.transactionFrom(tx),
  };
}

/** The proof input as the verifier resolves it: capacity u64::MAX, the claimed lock, no type, no data. */
export function proofInput(lock: ccc.ScriptLike): MockCell {
  return { output: { capacity: ccc.numToHex(PROOF_INPUT_CAPACITY), lock: JsonRpcTransformers.scriptFrom(lock), type: null }, data: "0x", header: null };
}

/** Refuses an `expect` with a field missing or of the wrong type (callers in plain JavaScript). */
function missingExpect(e: Expect | undefined): string | undefined {
  if (e === undefined || e === null || typeof e !== "object") return "expect is required";
  for (const k of ["message", "domain", "account", "nonce"] as const) if (typeof e[k] !== "string" || e[k] === "") return `expect.${k} is required`;
  if (e.chain === undefined || e.chain === null) return "expect.chain is required";
  if (typeof e.maxAgeSeconds !== "number" || !Number.isFinite(e.maxAgeSeconds) || e.maxAgeSeconds < 0) return "expect.maxAgeSeconds is required";
  if (e.now !== undefined && (!(e.now instanceof Date) || Number.isNaN(e.now.getTime()))) return "expect.now must be a valid Date";
  return undefined;
}

/** The message checks of section 5, step 5. `time` false when verifying at a block, which checks the age against the block's time (checkTime). */
function checkExpect(f: MessageFields, e: Expect, chain: ccc.Hex, message: string, time = true): string | undefined {
  if (message !== e.message) return "message is not the one issued";
  if (f.domain !== e.domain) return "message is for another domain";
  if (f.account !== e.account) return "message is for another account";
  if (f.nonce !== e.nonce) return "message has another nonce";
  if (f.chain !== chain) return "message names another chain";
  return time ? checkTime(f, e, e.now ?? new Date()) : undefined;
}

function checkTime(f: MessageFields, e: Expect, now: Date): string | undefined {
  const age = (now.getTime() - Date.parse(f.issuedAt)) / 1000;
  if (age > e.maxAgeSeconds) return "message expired";
  if (age < -CLOCK_SKEW_SECONDS) return "message issued in the future";
  return undefined;
}

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Tag hashed before the message to make the probe nonce. */
const PROBE_TAG = "CKB lock proof probe v1\n";

/**
 * The nonce of probe (b): `probe-` and the first 16 bytes of blake2b-256 (CKB personalization) of
 * the tag and the message, in hex. Derived from the message, so every verifier runs the same probe
 * on the same proof and gives the same answer (ckb-ward#77).
 */
export function probeNonce(message: string): string {
  return `probe-${ccc.hashCkb(ccc.bytesFrom(PROBE_TAG + message, "utf8")).slice(2, 34)}`;
}

/** The same message with the nonce replaced by the probe nonce: a message nobody was asked to sign. */
function probeMessage(message: string): string {
  return message.replace(/\nNonce: [^\n]*$/, () => `\nNonce: ${probeNonce(message)}`);
}

/** The two probes of VerifyOptions.probes. Returns the reason to refuse, or undefined. */
async function noExclusiveControl(lock: ccc.Script, message: string, tx: ccc.Transaction, deps: MockTransaction["mock_info"]["cell_deps"], headers: unknown[], runLock: RunLock, version: ProofVersion, at?: { header: { epoch: string } }) {
  const empty = tx.clone();
  empty.witnesses = ["0x"];
  const a = await runLock(mockTransaction(empty, proofInput(lock), deps, headers), at);
  if (a.code === 0) return { reason: "no exclusive control: the lock opens with an empty witness", run: a };
  const other = proofTemplateLike(lock, probeMessage(message), tx, version);
  other.witnesses = [...tx.witnesses];
  const b = await runLock(mockTransaction(other, proofInput(lock), deps, headers), at);
  if (b.code === 0) return { reason: "no exclusive control: the same witness opens another message", run: b };
  return undefined;
}

/**
 * Checks a proof. ok: true means the claimed lock accepted the proof transaction that the verifier
 * itself built from (lock, message), with every cell dep read live from the chain, and the message
 * is exactly the one the platform issued (`expect`, required). Refusals that need no chain read
 * come first. Throws only when the node cannot be reached or the runner fails to start.
 */
export async function verify(proof: Proof, options: VerifyOptions): Promise<VerifyResult> {
  const fail = (reason: string, run?: LockRun): VerifyResult => ({ ok: false, reason, run });
  const missing = missingExpect(options?.expect);
  if (missing) return fail(missing);
  const expect = options.expect;
  let lock: ccc.Script, tx: ccc.Transaction, fields: MessageFields, chain: ccc.Hex;
  try {
    chain = ccc.hexFrom(expect.chain);
    const problem = lockProblem(proof.lock) ?? wireProblem(proof.tx);
    if (problem) return fail(`malformed proof: ${problem}`);
    lock = ccc.Script.from(proof.lock);
    tx = ccc.Transaction.from(proof.tx);
    fields = parseMessage(proof.message);
  } catch (e) {
    return fail(`malformed proof: ${text(e)}`);
  }
  // The parser must not have changed what the prover sent (it raises a low output capacity to the minimum).
  if (rewritten(proof.tx, tx)) return fail("not the proof template for this lock and message");
  if (fields.lockHash !== lock.hash()) return fail("message names another lock");
  if (omnilockAdmin(lock)) return fail("omnilock in administrator mode: an administrator can sign for it");
  if (options.locks && !lockIsOneOf(lock, options.locks)) return fail("lock is not one this platform accepts");
  const expectError = checkExpect(fields, expect, chain, proof.message, options.atBlock === undefined);
  if (expectError) return fail(expectError);
  if (tx.witnesses.length !== 1) return fail("exactly one witness expected");
  if (tx.toBytes().length + 4 > MAX_TX_BYTES) return fail("transaction too large");
  if (ccc.bytesLen(tx.witnesses[0]) > (options.maxWitnessBytes ?? MAX_WITNESS_BYTES)) return fail("witness too large");
  if (tx.cellDeps.length > MAX_CELL_DEPS) return fail("too many cell deps");
  if (tx.headerDeps.length > MAX_HEADER_DEPS) return fail("too many header deps");
  const twice = duplicateCellDep(tx.cellDeps);
  if (twice) return fail(`cell dep ${key(twice)} is listed twice`);

  if (tx.inputs.length !== 1 || tx.outputs.length !== 1 || tx.outputsData.length !== 1) return fail("not the proof template for this lock and message");
  // Cell deps, header deps and the input's since are the prover's to fill, like the witness: the
  // verifier copies them from the submitted transaction, so they are not pinned by the hash check.
  // The out point and the output stay pinned, so the proof still commits to the lock and message.
  // The proof is in form 1 (an out point that cannot exist) or form 2 (a synthetic previous transaction).
  const version = proofVersionOf(lock, proof.message, tx);
  if (version === undefined) return fail("not the proof template for this lock and message");

  // Every check above is free. From here on each step reads the chain or runs the lock.
  if (options.claimNonce && !(await options.claimNonce(fields))) return fail("nonce already used");
  const deadline = Date.now() + (options.deadlineMs ?? VERIFY_DEADLINE_MS);
  const rpc = jsonRpc(options.rpcUrl, options.rpcTimeoutMs, deadline);
  if (chain !== (await rpc("get_block_hash", ["0x0"]))) return fail("the node is on another chain");
  // Verifying at a block: the time and the epoch are the block's, and the deps are read as they were at it.
  let at: { header: { epoch: string; timestamp: string } } | undefined;
  if (options.atBlock !== undefined) {
    const block = ccc.numFrom(options.atBlock);
    const tip = BigInt((await rpc("get_tip_header", [])).number);
    if (block > tip) throw new Error(`block ${block} is past the tip ${tip}`);
    at = { header: await rpc("get_header_by_number", [ccc.numToHex(block)]) };
    const timeError = checkTime(fields, expect, new Date(Number(BigInt(at.header.timestamp))));
    if (timeError) return fail(timeError);
  }

  let deps: MockTransaction["mock_info"]["cell_deps"];
  let headers: unknown[];
  try {
    deps = await resolveCellDeps(options.rpcUrl, tx.cellDeps, { rpcTimeoutMs: options.rpcTimeoutMs, deadline, atBlock: options.atBlock });
    headers = await resolveHeaders(options.rpcUrl, tx.headerDeps, options.rpcTimeoutMs, deadline, options.atBlock);
  } catch (e) {
    if (e instanceof CellDepError) return fail(e.message);
    throw e;
  }
  const run = await options.runLock(mockTransaction(tx, proofInput(lock), deps, headers), at);
  if (run.code === 0) {
    const probe = options.probes === false ? undefined : await noExclusiveControl(lock, proof.message, tx, deps, headers, options.runLock, version, at);
    if (probe) return fail(probe.reason, probe.run);
    const cellDeps = deps.map((d) => ccc.OutPoint.from({ txHash: d.cell_dep.out_point.tx_hash, index: d.cell_dep.out_point.index }));
    return { ok: true, fields, cycles: run.cycles, cellDeps };
  }
  if (run.code === null) return fail(`lock did not run: ${run.output.split("\n").at(-1)}`, run);
  return fail(`lock exited ${run.code}`, run);
}
