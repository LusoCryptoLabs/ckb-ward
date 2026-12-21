// The "no exclusive control" probes. Locks assembled in tests/elf.ts, their code cells fabricated in
// the local stub, so this runs without the network (it needs the lock runner). Each refusal comes
// with its control: the same proof with the probes off is accepted, so the probe is what refuses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ccc } from "@ckb-ccc/core";
import { TESTED_LOCKS, message, probeNonce, proofTemplate, verify } from "../src/index.ts";
import { alwaysSuccess, lowBits, password } from "./elf.ts";
import { NO_DEBUGGER, expectFor, runLock } from "./helpers.ts";
import { TESTNET_GENESIS, startStub, type Stub } from "./stub.ts";

const owner = ccc.Script.from({ codeHash: `0x${"9b".repeat(32)}`, hashType: "type", args: "0x" });

async function proofFor(stub: Stub, bin: Uint8Array, account: string, witness: ccc.HexLike, since = 0, issuedAt = new Date()) {
  const dep = ccc.CellDep.from({ outPoint: stub.fabricate({ capacity: BigInt(bin.length + 100) * 100000000n, lock: owner, data: bin }, account), depType: "code" });
  const lock = ccc.Script.from({ codeHash: ccc.hashCkb(bin), hashType: "data1", args: "0x" });
  const text = message({ domain: "dao.example", account, lock, chain: TESTNET_GENESIS, issuedAt, nonce: `n-${account}` });
  const tx = proofTemplate(lock, text, { since });
  tx.cellDeps = [dep];
  tx.witnesses = [ccc.hexFrom(witness)];
  return { proof: { lock, message: text, tx }, expect: expectFor(text, { now: new Date(issuedAt.getTime() + 1000) }) };
}

// The lock of ckb-ward#77 opens on its own transaction hash, which holds the time in the message. A
// fixed time makes the search for a refused and an accepted proof the same on every run: with the
// time of the run, a run could find no refused proof among the 4,096 tried (about 1 in 60 by
// estimate: 128 candidates, each refused with probability 1/32).
const FIXED_TIME = new Date("2026-12-21T00:00:00.000Z");

const show = (r: Awaited<ReturnType<typeof verify>>) => (r.ok ? `ACCEPTED, cycles ${r.cycles}` : `REFUSED, ${r.reason}`);

test("an always-success lock is refused: it opens with an empty witness", { skip: NO_DEBUGGER }, async (t) => {
  const stub = await startStub();
  try {
    const { proof, expect } = await proofFor(stub, alwaysSuccess(), "mallory", "0x");
    const on = await verify(proof, { rpcUrl: stub.url, runLock: runLock!, expect });
    const off = await verify(proof, { rpcUrl: stub.url, runLock: runLock!, expect, probes: false });
    t.diagnostic(`probes on: ${show(on)}; probes off: ${show(off)}`);
    assert.equal(!on.ok && on.reason, "no exclusive control: the lock opens with an empty witness");
    assert.equal(off.ok, true);
  } finally {
    await stub.close();
  }
});

test("a password lock is refused: the same witness opens another message", { skip: NO_DEBUGGER }, async (t) => {
  const stub = await startStub();
  try {
    const open = ccc.bytesFrom("open", "utf8");
    const { proof, expect } = await proofFor(stub, password("open"), "alice", open);
    const on = await verify(proof, { rpcUrl: stub.url, runLock: runLock!, expect });
    const off = await verify(proof, { rpcUrl: stub.url, runLock: runLock!, expect, probes: false });
    // The lock is not open to anyone: without the password it refuses.
    const empty = await proofFor(stub, password("open"), "mallory", "0x");
    const none = await verify(empty.proof, { rpcUrl: stub.url, runLock: runLock!, expect: empty.expect, probes: false });
    t.diagnostic(`probes on: ${show(on)}; probes off: ${show(off)}; empty witness, probes off: ${show(none)}`);
    assert.equal(!on.ok && on.reason, "no exclusive control: the same witness opens another message");
    assert.equal(off.ok, true);
    assert.equal(!none.ok && none.reason, "lock exited 2");
  } finally {
    await stub.close();
  }
});

test("the probe nonce comes from the message", () => {
  // The same value as rust/tests/locks.rs, and as blake2b-256 (ckb-default-hash) computed apart.
  assert.equal(probeNonce("Sign in to dao.example\nNonce: n-1"), "probe-c60534a1100b8c41909000f5f615be6d");
});

test("every verifier gives the same answer on one proof", { skip: NO_DEBUGGER }, async (t) => {
  // ckb-ward#77: with a random probe nonce, the probe of this lock opened about 1 in 32 runs, so the
  // same proof was accepted by some verifiers and refused by others.
  const stub = await startStub();
  try {
    const bin = lowBits();
    let refused, accepted;
    for (let since = 0; since < 4096 && !(refused && accepted); since++) {
      const c = await proofFor(stub, bin, "phroi", "0x01", since, FIXED_TIME);
      // The lock opens on its own transaction hash: skip the proofs it refuses without running it.
      if ((ccc.bytesFrom(c.proof.tx.hash())[0] & 0x1f) !== 0x1f) continue;
      const opts = { rpcUrl: stub.url, runLock: runLock!, expect: c.expect };
      assert.equal((await verify(c.proof, { ...opts, probes: false })).ok, true);
      if ((await verify(c.proof, opts)).ok) accepted ??= c;
      else refused ??= c;
    }
    assert.ok(refused && accepted, "found a proof of each kind");
    const answers = new Set<string>();
    for (let i = 0; i < 16; i++) {
      for (const c of [refused, accepted]) answers.add(show(await verify(c.proof, { rpcUrl: stub.url, runLock: runLock!, expect: c.expect })).replace(/cycles \d+/, "cycles"));
    }
    t.diagnostic([...answers].join("; "));
    assert.deepEqual([...answers].sort(), ["ACCEPTED, cycles", "REFUSED, no exclusive control: the same witness opens another message"]);
    // Control: the lock is not open to anyone. An empty witness is refused by the lock itself.
    const empty = await proofFor(stub, bin, "nobody", "0x");
    const none = await verify(empty.proof, { rpcUrl: stub.url, runLock: runLock!, expect: empty.expect, probes: false });
    assert.equal(!none.ok && none.reason, "lock exited 1");
  } finally {
    await stub.close();
  }
});

test("a platform that accepts only tested locks refuses a lock that opens by chance, before any read", { skip: NO_DEBUGGER }, async () => {
  const stub = await startStub();
  try {
    const bin = lowBits();
    let accepted;
    for (let since = 0; since < 4096 && !accepted; since++) {
      const c = await proofFor(stub, bin, "phroi", "0x01", since, FIXED_TIME);
      if ((ccc.bytesFrom(c.proof.tx.hash())[0] & 0x1f) !== 0x1f) continue;
      if ((await verify(c.proof, { rpcUrl: stub.url, runLock: runLock!, expect: c.expect })).ok) accepted = c;
    }
    assert.ok(accepted, "a proof the probes pass");
    stub.resetCounts();
    const r = await verify(accepted.proof, { rpcUrl: stub.url, runLock: async () => assert.fail("no lock run"), expect: accepted.expect, locks: TESTED_LOCKS.testnet });
    assert.equal(!r.ok && r.reason, "lock is not one this platform accepts");
    assert.deepEqual(stub.counts, {}, "no chain read");
    // Control: without the list the same proof is accepted, the probes pass it.
    assert.equal((await verify(accepted.proof, { rpcUrl: stub.url, runLock: runLock!, expect: accepted.expect })).ok, true);
  } finally {
    await stub.close();
  }
});
