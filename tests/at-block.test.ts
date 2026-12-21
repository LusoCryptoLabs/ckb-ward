// verify() at a block (spec section 5, verifying at a block). Online: the smart account's saved
// proof, whose code cell a later upgrade spent, is accepted at a block before the upgrade and
// refused from it, the same answers the Rust crate gives (rust/tests/at_block.rs). Offline: a stub
// node with the answers a node gives for a past block (a code cell's transaction, a header dep on
// the main chain or not), run by ward-vm.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ccc } from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { ckbDebugger, depsLiveAt, jsonRpc, message, proofTemplate, verify, type VerifyResult } from "../src/index.ts";
import { headerLock, password } from "./elf.ts";
import { NO_NETWORK, RPC_URL, expectFor, vectors, wardVmRunLock } from "./helpers.ts";
import { TESTNET_GENESIS, startStub } from "./stub.ts";

const NO_WARD_VM = wardVmRunLock ? false : "set WARD_VM or WARD_VM_WSL: verifying at a block needs ward-vm";
const SMART_ACCOUNT_CODE = { txHash: "0x71805f825021a3592c4d3cb8e0e8a372e62bfe45696d5abca35cd015e7dbfc1c", index: 0 };
const YEAR = 365 * 24 * 3600;

const show = (r: VerifyResult) => (r.ok ? `ACCEPTED, cycles ${r.cycles}` : `REFUSED, ${r.reason}`);
const vector = (file: string) => vectors.find((v) => v.file === file)!;
const check = (file: string, atBlock?: bigint, maxAgeSeconds = YEAR) => {
  const v = vector(file);
  return verify({ lock: v.lock, message: v.message, tx: v.tx }, { rpcUrl: RPC_URL, runLock: wardVmRunLock!, expect: expectFor(v.message, { maxAgeSeconds }), atBlock });
};

async function upgradeBlock(): Promise<bigint> {
  const tip = BigInt((await jsonRpc(RPC_URL)("get_tip_header", [])).number);
  const d = await depsLiveAt(RPC_URL, [SMART_ACCOUNT_CODE], tip);
  assert.ok(d.deps[0].spentAt, "the code cell was spent by an upgrade");
  return d.deps[0].spentAt!;
}

test("a proof whose lock code was upgraded: accepted before the upgrade, refused from it", { skip: NO_NETWORK || NO_WARD_VM }, async (t) => {
  const spent = await upgradeBlock();
  const now = await check("smart-account-starter.json");
  const before = await check("smart-account-starter.json", spent - 1n);
  const at = await check("smart-account-starter.json", spent);
  t.diagnostic(`upgrade in block ${spent}; now: ${show(now)}; at ${spent - 1n}: ${show(before)}; at ${spent}: ${show(at)}`);
  assert.equal(!now.ok && now.reason, `cell dep ${SMART_ACCOUNT_CODE.txHash}:0 is not live (unknown)`);
  assert.equal(before.ok, true, show(before));
  assert.equal(!at.ok && at.reason, `cell dep ${SMART_ACCOUNT_CODE.txHash}:0 was not live at block ${spent} (spent in block ${spent})`);
  // Control: the default lock's proof, whose deps are still live, is accepted now and at both blocks.
  for (const b of [undefined, spent - 1n, spent]) assert.equal((await check("secp256k1.json", b)).ok, true, `${b}`);
});

test("at a block the time is the block's, not the verifier's", { skip: NO_NETWORK || NO_WARD_VM }, async () => {
  const spent = await upgradeBlock();
  assert.equal((await check("secp256k1.json", undefined, 600)).ok, true);
  const late = await check("secp256k1.json", spent - 1n, 600);
  assert.equal(!late.ok && late.reason, "message expired");
  const early = await check("secp256k1.json", 1_000_000n);
  assert.equal(!early.ok && early.reason, "message issued in the future");
});

test("a block past the tip is an error, not an answer", { skip: NO_NETWORK || NO_WARD_VM }, async () => {
  const tip = BigInt((await jsonRpc(RPC_URL)("get_tip_header", [])).number);
  await assert.rejects(check("secp256k1.json", tip + 1000n), /past the tip/);
});

// A real testnet header (block 0x1000000), served as a header dep.
const HEADER = {
  compact_target: "0x1d087ec5",
  dao: "0x722198d810a59251a433129e990029002f087c4e2082f007001cfb875b43f508",
  epoch: "0x70805e70029ad",
  extra_hash: "0xa07b3623bb4428c05c6b482af761efa4765910b14864c5eab9bbee43eba5fc0d",
  hash: "0xcc56028754a970b531b7f2357ec82bb4a7c3a20e3a9db6efa33992f697a75cf0",
  nonce: "0x540f74b29f5d1219c33a436df1098e9b",
  number: "0x1000000",
  parent_hash: "0x417dff14ada0f7848727a42de112e21beb0b240f863a0979f43262ab625b382b",
  proposals_hash: "0x4d31675ba138c7c7efe48fc8cbb09c8578851ccd9ba42c868ca485ee13e9dfa2",
  timestamp: "0x1960ac4ef6a",
  transactions_root: "0xe1305179bca27aa375767334e8e4ee9e72aa60e381505a598806613186c67eb9",
  version: "0x0",
};
const owner = ccc.Script.from({ codeHash: `0x${"9b".repeat(32)}`, hashType: "type", args: "0x" });

/**
 * A stub node for a past block: the lock's code cell made in block 1, the block asked for at the
 * time `now` and at a testnet epoch after the 2023 hardfork, and HEADER on the main chain when `main`.
 */
async function pastNode(bin: Uint8Array, main: boolean, now: Date) {
  const codeTx = ccc.hashCkb(ccc.bytesFrom("at-block code cell", "utf8"));
  const output = { capacity: ccc.numToHex(BigInt(bin.length + 100) * 100000000n), lock: JsonRpcTransformers.scriptFrom(owner), type: null };
  const stub = await startStub({
    answer: (method, params) => {
      const p = params as string[];
      if (method === "get_tip_header") return { ...HEADER, number: "0x2000000" };
      if (method === "get_header_by_number") return { ...HEADER, number: p[0], epoch: ccc.numToHex(14137n | (1000n << 40n)), timestamp: ccc.numToHex(BigInt(now.getTime())) };
      if (method === "get_transaction" && p[0] === codeTx) return { tx_status: { status: "committed", block_number: "0x1" }, transaction: { outputs: [output], outputs_data: [ccc.hexFrom(bin)] } };
      if (method === "get_live_cell" && (p[0] as unknown as { tx_hash: string }).tx_hash === codeTx) return { status: "live", cell: { output, data: { content: ccc.hexFrom(bin), hash: ccc.hashCkb(bin) } } };
      if (method === "get_header" && p[0] === HEADER.hash) return HEADER;
      if (method === "get_block_hash" && p[0] === HEADER.number) return main ? HEADER.hash : `0x${"ee".repeat(32)}`;
      // The code cell's history up to the block: read even while it is live, and empty here.
      if (method === "get_indexer_tip") return { block_number: "0x2000000", block_hash: HEADER.hash };
      if (method === "get_transactions") return { objects: [], last_cursor: "0x" };
      return undefined;
    },
  });
  const dep = ccc.CellDep.from({ outPoint: { txHash: codeTx, index: 0 }, depType: "code" });
  const lock = ccc.Script.from({ codeHash: ccc.hashCkb(bin), hashType: "data1", args: "0x" });
  return { stub, dep, lock };
}

function proofFor(lock: ccc.Script, dep: ccc.CellDep, witness: ccc.HexLike, headerDeps: ccc.HexLike[] = []) {
  const text = message({ domain: "dao.example", account: "at", lock, chain: TESTNET_GENESIS, issuedAt: new Date(), nonce: "n-at" });
  const tx = proofTemplate(lock, text, { headerDeps });
  tx.cellDeps = [dep];
  tx.witnesses = [ccc.hexFrom(witness)];
  return { proof: { lock, message: text, tx }, expect: expectFor(text, { now: new Date() }) };
}

test("at a block a header dep must be on the main chain, at or before the block", { skip: NO_WARD_VM }, async () => {
  for (const main of [true, false]) {
    const { stub, dep, lock } = await pastNode(headerLock(), main, new Date());
    try {
      const { proof, expect } = proofFor(lock, dep, "0x", [HEADER.hash]);
      const at = (atBlock: bigint) => verify(proof, { rpcUrl: stub.url, runLock: wardVmRunLock!, expect, probes: false, atBlock });
      if (main) {
        assert.equal((await at(0x1000005n)).ok, true);
        const early = await at(0x0ffffffn);
        assert.equal(!early.ok && early.reason, `header dep ${HEADER.hash} was not on the chain at block ${0x0ffffffn} (block ${0x1000000n})`);
      } else {
        const off = await at(0x1000005n);
        assert.equal(!off.ok && off.reason, `header dep ${HEADER.hash} is not on the main chain`);
        // Control: verified now, the header is read by hash and the proof is accepted.
        assert.equal((await verify(proof, { rpcUrl: stub.url, runLock: wardVmRunLock!, expect, probes: false })).ok, true);
      }
    } finally {
      await stub.close();
    }
  }
});

test("at a block the code cell is read from the transaction that made it", { skip: NO_WARD_VM }, async () => {
  const { stub, dep, lock } = await pastNode(password("open"), true, new Date());
  try {
    const { proof, expect } = proofFor(lock, dep, ccc.bytesFrom("open", "utf8"));
    const at = (atBlock: bigint, probes?: boolean) => verify(proof, { rpcUrl: stub.url, runLock: wardVmRunLock!, expect, probes, atBlock });
    assert.equal((await at(5n, false)).ok, true);
    // The probes refuse it at a block as they do now: the same rules.
    const p = await at(5n);
    assert.equal(!p.ok && p.reason, "no exclusive control: the same witness opens another message");
    const early = await at(0n, false);
    assert.equal(!early.ok && early.reason, `cell dep ${dep.outPoint.txHash}:0 was not live at block 0 (created in block 1)`);
  } finally {
    await stub.close();
  }
});

test("ckb-debugger cannot verify at a block: it runs one fixed VM version", async () => {
  const { stub, dep, lock } = await pastNode(password("open"), true, new Date());
  try {
    const { proof, expect } = proofFor(lock, dep, ccc.bytesFrom("open", "utf8"));
    await assert.rejects(verify(proof, { rpcUrl: stub.url, runLock: ckbDebugger({ command: "ckb-debugger-not-run" }), expect, probes: false, atBlock: 5n }), /cannot verify at a block/);
  } finally {
    await stub.close();
  }
});
