import { ccc } from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import type { MockCell } from "./lock.ts";
import { NotLiveError, RPC_TIMEOUT_MS, indexerReaches, jsonRpc } from "./verify.ts";

/** Where one cell stood at the snapshot block. */
export interface DepAtSnapshot {
  outPoint: ccc.OutPoint;
  live: boolean;
  /** Block that committed the cell. */
  createdAt?: bigint;
  /** Block whose transaction spent it, when that block is at or before the snapshot. */
  spentAt?: bigint;
  reason: string;
}

export interface DepsAtSnapshot {
  /** True when every cell was live at the snapshot block: the binding counts. */
  live: boolean;
  deps: DepAtSnapshot[];
}

export interface SnapshotOptions {
  /** Timeout of each chain read. Default RPC_TIMEOUT_MS. */
  rpcTimeoutMs?: number;
  /** Most pages of 100 indexer entries read per cell. A cell whose script has more entries between its creation and the snapshot is not live, so the answer does not change once the cell is spent. Default 20. */
  maxPages?: number;
}

const hex = (n: bigint) => ccc.numToHex(n);

/**
 * Platform rule 8 (spec section 9): a binding counts at a snapshot block only when every cell its
 * proof ran with (`cellDeps` from `verify()`) was live at that block, that is committed in a block
 * at or before it and not spent in a block at or before it. A key rotation, a recovery or a lock
 * upgrade spends one of those cells; the owner then proves again.
 *
 * Reads the node's transactions and its indexer. A spent cell's spender is looked up by the cell's
 * type script when it has one, else by its lock, inside the blocks from its creation to the
 * snapshot. That search runs for every cell, live now or not, and a cell whose script has more than
 * `maxPages` of 100 entries in that range is not live: the answer depends only on the chain up to
 * the snapshot. Throws when the snapshot is past the tip.
 */
export async function depsLiveAt(rpcUrl: string, cellDeps: ccc.OutPointLike[], snapshot: ccc.NumLike, options: SnapshotOptions = {}): Promise<DepsAtSnapshot> {
  const rpc = jsonRpc(rpcUrl, options.rpcTimeoutMs ?? RPC_TIMEOUT_MS);
  const at = ccc.numFrom(snapshot);
  const tip = BigInt((await rpc("get_tip_header", [])).number);
  if (at > tip) throw new Error(`snapshot block ${at} is past the tip ${tip}`);
  await indexerReaches(rpc, at);
  const maxPages = options.maxPages ?? 20;

  const deps: DepAtSnapshot[] = [];
  for (const like of cellDeps) {
    const outPoint = ccc.OutPoint.from(like);
    const index = Number(outPoint.index);
    const tx = await rpc("get_transaction", [outPoint.txHash]);
    if (tx?.tx_status?.status !== "committed") {
      deps.push({ outPoint, live: false, reason: `its transaction is ${tx?.tx_status?.status ?? "unknown"}` });
      continue;
    }
    const createdAt = BigInt(tx.tx_status.block_number);
    const output = tx.transaction.outputs[index];
    if (!output) {
      deps.push({ outPoint, live: false, createdAt, reason: "its transaction has no such output" });
      continue;
    }
    if (createdAt > at) {
      deps.push({ outPoint, live: false, createdAt, reason: `created in block ${createdAt}, after the snapshot` });
      continue;
    }
    const now = await rpc("get_live_cell", [JsonRpcTransformers.outPointFrom(outPoint), false]);
    const liveNow = now?.status === "live";
    const h = await history(rpc, outPoint, output, createdAt, at, maxPages, !liveNow);
    if (h === "too long") deps.push({ outPoint, live: false, createdAt, reason: tooLong(maxPages) });
    else if (h !== undefined) deps.push({ outPoint, live: false, createdAt, spentAt: h, reason: `spent in block ${h}, at or before the snapshot` });
    else deps.push({ outPoint, live: true, createdAt, reason: liveNow ? "live now, so live at the snapshot" : "spent after the snapshot" });
  }
  return { live: deps.every((d) => d.live), deps };
}

const tooLong = (maxPages: number) => `its script has more than ${maxPages * 100} indexer entries between its creation and the block`;

/**
 * Reads the entries of the cell's script (its type script when it has one, else its lock) in the
 * blocks `from` to `to`. Those entries never change once `to` is buried, so the answer, "too long"
 * included, depends only on the chain up to `to`: the same proof at the same block gets the same
 * answer while the cell is live and after it is spent. Returns the block of the transaction that
 * spent `outPoint` at or before `to`, undefined when none did, or "too long" when the script has
 * more than `maxPages` of 100 entries there. With `findSpender` false (the cell is live now, so
 * nothing spent it) the entries are only counted.
 */
async function history(
  rpc: ReturnType<typeof jsonRpc>,
  outPoint: ccc.OutPoint,
  output: { lock: unknown; type: unknown },
  from: bigint,
  to: bigint,
  maxPages: number,
  findSpender: boolean,
): Promise<bigint | undefined | "too long"> {
  const [script, scriptType] = output.type ? [output.type, "type"] : [output.lock, "lock"];
  const searchKey = { script, script_type: scriptType, script_search_mode: "exact", filter: { block_range: [hex(from), hex(to + 1n)] } };
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const r: { objects: { tx_hash: string; block_number: string; io_index: string; io_type: string }[]; last_cursor: string } = await rpc(
      "get_transactions",
      cursor ? [searchKey, "asc", "0x64", cursor] : [searchKey, "asc", "0x64"],
    );
    if (findSpender) {
      for (const o of r.objects) {
        if (o.io_type !== "input") continue;
        const spender = await rpc("get_transaction", [o.tx_hash]);
        const prev = spender?.transaction?.inputs?.[Number(o.io_index)]?.previous_output;
        if (prev && prev.tx_hash === outPoint.txHash && Number(prev.index) === Number(outPoint.index)) return BigInt(o.block_number);
      }
    }
    if (r.objects.length < 100) return undefined;
    cursor = r.last_cursor;
  }
  return "too long";
}

/**
 * One cell dep as it was at block `at`, for verifying at a block: committed at or before it, not
 * spent at or before it, with its output and data from the transaction that made it. Throws
 * NotLiveError when it was not live at the block. Call indexerReaches(rpc, at) once first.
 */
export async function cellAt(rpc: ReturnType<typeof jsonRpc>, outPoint: ccc.OutPoint, at: bigint, maxPages = 20): Promise<MockCell> {
  const index = Number(outPoint.index);
  const notLive = (why: string) => new NotLiveError(`cell dep ${outPoint.txHash}:${index} was not live at block ${at} (${why})`);
  const tx = await rpc("get_transaction", [outPoint.txHash]);
  if (tx?.tx_status?.status !== "committed") throw notLive(`its transaction is ${tx?.tx_status?.status ?? "unknown"}`);
  const createdAt = BigInt(tx.tx_status.block_number);
  const output = tx.transaction.outputs[index];
  if (!output) throw notLive("its transaction has no such output");
  if (createdAt > at) throw notLive(`created in block ${createdAt}`);
  const now = await rpc("get_live_cell", [JsonRpcTransformers.outPointFrom(outPoint), false]);
  // Read the history even when the cell is live now: a cell whose script has too many entries is
  // refused today, not accepted today and refused once the cell is spent. The caller has checked
  // that the indexer reaches `at`.
  const h = await history(rpc, outPoint, output, createdAt, at, maxPages, now?.status !== "live");
  if (h === "too long") throw notLive(tooLong(maxPages));
  if (h !== undefined) throw notLive(`spent in block ${h}`);
  return { output, data: tx.transaction.outputs_data[index], header: null };
}
