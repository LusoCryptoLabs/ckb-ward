// The RPC contract (issues #87, #88), as in rust/tests/rpc_methods.rs: each entry point calls only
// the methods its list names, and in the default mode get_block_hash is only asked for block 0.
// Each signed proof is verified now and at its block through a node that keeps every call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ccc } from "@ckb-ccc/core";
import {
  DAO_WEIGHT_AT_RPC_METHODS,
  DEPS_LIVE_AT_RPC_METHODS,
  VERIFY_AT_BLOCK_RPC_METHODS,
  VERIFY_RPC_METHODS,
  daoWeightAt,
  depsLiveAt,
  verify,
} from "../src/index.ts";
import { NO_AT_BLOCK, NO_NETWORK, RPC_URL, expectFor, rpcFor, vectors, wardVmFor } from "./helpers.ts";
import { startStub } from "./stub.ts";

/** A node that forwards every call to `upstream` and keeps it, to compare with `allowed`. */
async function listed(upstream: string, allowed: readonly string[]) {
  const calls: { method: string; params: unknown[] }[] = [];
  const stub = await startStub({
    upstream,
    answer: (method, params) => {
      calls.push({ method, params });
      return undefined;
    },
  });
  const methods = () => [...new Set(calls.map((c) => c.method))].sort();
  const unlisted = () => methods().filter((m) => !allowed.includes(m));
  const blockHashes = () => calls.filter((c) => c.method === "get_block_hash").map((c) => BigInt(c.params[0] as string));
  return { stub, methods, unlisted, blockHashes };
}

for (const v of vectors) {
  const proof = { lock: v.lock, message: v.message, tx: v.tx };

  test(`${v.name}: verify now calls only its listed methods`, { skip: NO_AT_BLOCK }, async (t) => {
    const n = await listed(rpcFor(v), VERIFY_RPC_METHODS);
    try {
      await verify(proof, { rpcUrl: n.stub.url, runLock: wardVmFor(v)!, expect: expectFor(v.message) });
      t.diagnostic(n.methods().join(", "));
      assert.deepEqual(n.unlisted(), []);
      assert.ok(n.blockHashes().every((b) => b === 0n), "get_block_hash past block 0");
    } finally {
      await n.stub.close();
    }
  });

  test(`${v.name}: verify at its block calls only its listed methods`, { skip: NO_AT_BLOCK }, async (t) => {
    const n = await listed(rpcFor(v), VERIFY_AT_BLOCK_RPC_METHODS);
    try {
      const r = await verify(proof, { rpcUrl: n.stub.url, runLock: wardVmFor(v)!, expect: expectFor(v.message), atBlock: v.block });
      t.diagnostic(n.methods().join(", "));
      assert.equal(r.ok, true);
      assert.deepEqual(n.unlisted(), []);
      assert.ok(n.blockHashes().every((b) => b <= BigInt(v.block)), "get_block_hash past the block");
      // depsLiveAt on the deps the proof used, at the same block.
      if (r.ok) {
        const d = await listed(rpcFor(v), DEPS_LIVE_AT_RPC_METHODS);
        try {
          assert.equal((await depsLiveAt(d.stub.url, r.cellDeps, v.block)).live, true);
          assert.deepEqual(d.unlisted(), []);
        } finally {
          await d.stub.close();
        }
      }
    } finally {
      await n.stub.close();
    }
  });
}

test("daoWeightAt calls only its listed methods", { skip: NO_NETWORK }, async () => {
  // The depositor of tests/weight.test.ts: 500 CKB deposited in block 22,983,301.
  const lock = ccc.Script.from({ codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hashType: "type", args: "0x8346bdc27e75417b9761947a3fb3baef42b80789" });
  const n = await listed(RPC_URL, DAO_WEIGHT_AT_RPC_METHODS);
  try {
    assert.equal((await daoWeightAt(n.stub.url, lock, 22983302n)).weight, 500n * 100_000_000n);
    assert.deepEqual(n.unlisted(), []);
  } finally {
    await n.stub.close();
  }
});

test("control: verifying at a block reads a method the default list does not have", { skip: NO_AT_BLOCK }, async () => {
  const v = vectors.find((x) => x.file === "secp256k1.json")!;
  const n = await listed(rpcFor(v), VERIFY_RPC_METHODS);
  try {
    await verify({ lock: v.lock, message: v.message, tx: v.tx }, { rpcUrl: n.stub.url, runLock: wardVmFor(v)!, expect: expectFor(v.message), atBlock: v.block });
    assert.ok(n.unlisted().includes("get_header_by_number"), n.methods().join(", "));
  } finally {
    await n.stub.close();
  }
});
