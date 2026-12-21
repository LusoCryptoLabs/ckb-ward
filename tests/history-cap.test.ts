// A cell dep's history is read up to the block even while the cell is live, so the same proof at
// the same block gets the same answer before and after the cell is spent (issue #77, follow-up).
// Offline: a stub node holds one cell whose lock has `entries` indexer entries between its creation
// and the block, none of them spending it, and says whether the cell is live now.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ccc } from "@ckb-ccc/core";
import { CellDepError, depsLiveAt, resolveCellDeps } from "../src/index.ts";
import { startStub } from "./stub.ts";

const AT = 1000n;
const TX = "0x" + "ab".repeat(32);
const LOCK = { code_hash: "0x" + "11".repeat(32), hash_type: "type", args: "0x" };
const hex = (n: bigint | number) => ccc.numToHex(n);

async function node(entries: number, liveNow: boolean) {
  return startStub({
    answer(method, params) {
      if (method === "get_tip_header") return { number: hex(AT + 50n) };
      if (method === "get_indexer_tip") return { block_number: hex(AT + 50n) };
      if (method === "get_transaction" && params[0] === TX)
        return { tx_status: { status: "committed", block_number: hex(10) }, transaction: { outputs: [{ capacity: hex(100n * 10n ** 8n), lock: LOCK, type: null }], outputs_data: ["0x"] } };
      if (method === "get_live_cell") return liveNow ? { status: "live", cell: null } : { status: "unknown", cell: null };
      if (method === "get_transactions") {
        const start = params[3] ? Number(params[3]) : 0;
        const n = Math.max(0, Math.min(100, entries - start));
        const objects = Array.from({ length: n }, (_, i) => ({ tx_hash: "0x" + "cd".repeat(32), block_number: hex(20), io_index: "0x0", io_type: "output", tx_index: hex(start + i) }));
        return { objects, last_cursor: hex(start + n) };
      }
      return undefined;
    },
  });
}

const DEP = { outPoint: { txHash: TX, index: 0 }, depType: "code" } as const;

for (const [entries, expectLive] of [
  [1500, true],
  [2500, false],
] as const) {
  test(`${entries} entries before the block: the same answer while the cell is live and once it is spent`, async (t) => {
    const answers: string[] = [];
    for (const liveNow of [true, false]) {
      const stub = await node(entries, liveNow);
      try {
        const d = await depsLiveAt(stub.url, [DEP.outPoint], AT);
        t.diagnostic(`depsLiveAt, live now ${liveNow}: live ${d.live}, ${d.deps[0].reason}`);
        assert.equal(d.live, expectLive);
        let atBlock = "accepted";
        try {
          await resolveCellDeps(stub.url, [DEP], { atBlock: AT });
        } catch (e) {
          assert.ok(e instanceof CellDepError, String(e));
          atBlock = `refused: ${(e as Error).message}`;
        }
        t.diagnostic(`resolveCellDeps at block, live now ${liveNow}: ${atBlock}`);
        assert.equal(atBlock === "accepted", expectLive);
        answers.push(`${d.live} ${atBlock === "accepted"}`);
      } finally {
        await stub.close();
      }
    }
    assert.equal(answers[0], answers[1]);
  });
}
