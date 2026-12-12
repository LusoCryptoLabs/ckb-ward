// Replays the saved testnet proofs through verify(), each with controls that must be refused.
// Needs the testnet RPC and a lock runner (see helpers.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ccc } from "@ckb-ccc/core";
import { PROOF_INPUT_CAPACITY, TESTED_LOCKS, lockIsOneOf, mockTransaction, proofInput, proofTemplate, resolveCellDeps, verify, type MockTransaction, type VerifyResult } from "../src/index.ts";
import { NO_AT_BLOCK, NO_NETWORK, expectFor, flipWitnessByte, headerAt, otherMessage, poolAccept, rpcFor, vectors, wardVmFor, type Vector } from "./helpers.ts";

// Each replay verifies at the block the proof was signed at (VerifyOptions.atBlock), so it reads the
// chain as it was then: a lock upgrade or a redeployment since does not stop it.
const opts = (v: Vector, message: string) => ({ rpcUrl: rpcFor(v), runLock: wardVmFor(v)!, expect: expectFor(message), atBlock: v.block });
const show = (r: VerifyResult) => (r.ok ? `ACCEPTED, cycles ${r.cycles}` : `REFUSED, ${r.reason}${r.run?.cycles ? `, cycles ${r.run.cycles}` : ""}`);

/** Runs the lock on a transaction directly, at the vector's block, skipping the verifier's template check. */
async function runRaw(v: Vector, tx: ccc.Transaction, deps?: MockTransaction["mock_info"]["cell_deps"]) {
  const cells = deps ?? (await resolveCellDeps(rpcFor(v), tx.cellDeps, { atBlock: v.block }));
  return wardVmFor(v)!(mockTransaction(tx, proofInput(v.lock), cells), { header: await headerAt(v) });
}

for (const v of vectors) {
  const proof = { lock: v.lock, message: v.message, tx: v.tx };

  test(`${v.name}: accepted`, { skip: NO_AT_BLOCK }, async (t) => {
    const r = await verify(proof, opts(v, v.message));
    t.diagnostic(show(r));
    assert.equal(r.ok, true);
    // The deps it used, for the binding to record: every listed dep, plus dep group members.
    const used = r.ok ? r.cellDeps.map((o) => `${o.txHash}:${o.index}`) : [];
    for (const d of ccc.Transaction.from(v.tx).cellDeps) assert.ok(used.includes(`${d.outPoint.txHash}:${d.outPoint.index}`));
    t.diagnostic(`cell deps used: ${used.length}`);
  });

  test(`${v.name}: control, another message`, { skip: NO_AT_BLOCK }, async (t) => {
    const r = await verify({ ...proof, message: otherMessage(v.message) }, opts(v, otherMessage(v.message)));
    t.diagnostic(`verifier: ${show(r)}`);
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : "", /not the proof template/);
    // The lock refuses it as well: the same witness on the other message's template.
    const tx = ccc.Transaction.from(v.tx);
    const other = otherMessage(v.message);
    const tpl = proofTemplate(v.lock, other);
    tpl.cellDeps = tx.cellDeps;
    tpl.witnesses = tx.witnesses;
    const raw = await runRaw(v, tpl);
    t.diagnostic(`lock run directly on the other message's template: exit ${raw.code}, cycles ${raw.cycles}`);
    assert.equal(raw.code, v.otherMessageExit);
  });

  test(`${v.name}: the empty witness probe is refused by the lock`, { skip: NO_AT_BLOCK }, async (t) => {
    const tx = ccc.Transaction.from(v.tx);
    tx.witnesses = ["0x"];
    const raw = await runRaw(v, tx);
    t.diagnostic(`lock run directly with an empty witness: exit ${raw.code}`);
    assert.notEqual(raw.code, 0);
  });

  test(`${v.name}: control, one signature bit flipped`, { skip: NO_AT_BLOCK }, async (t) => {
    const r = await verify({ ...proof, tx: flipWitnessByte(v.tx, v.signatureByte) }, opts(v, v.message));
    t.diagnostic(show(r));
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.reason, `lock exited ${v.signatureFlipExit}`);
  });

  for (const [name, c] of Object.entries(v.controls ?? {})) {
    test(`${v.name}: control, ${name}`, { skip: NO_AT_BLOCK }, async (t) => {
      const r = await verify({ ...proof, tx: c.tx }, opts(v, v.message));
      t.diagnostic(show(r));
      assert.equal(r.ok, false);
      if (!c.forgedDep) return assert.equal(!r.ok && r.reason, `lock exited ${c.exit}`);
      assert.match(!r.ok ? r.reason : "", /^cell dep 0x[0-9a-f]{64}:\d+ was not live at block/);
      // Precondition: with the prover's copy of that dep, the lock accepts. So the refusal above
      // is the verifier reading deps from the chain, not the signature failing.
      const tx = ccc.Transaction.from(c.tx);
      const forgedHash = c.forgedDep.cell_dep.out_point.tx_hash;
      const real = await resolveCellDeps(rpcFor(v), tx.cellDeps.filter((d) => d.outPoint.txHash !== forgedHash), { atBlock: v.block });
      const raw = await runRaw(v, tx, [...real, c.forgedDep]);
      t.diagnostic(`same proof, prover's copy of the dep, lock run directly: exit ${raw.code}, cycles ${raw.cycles}`);
      assert.equal(raw.code, 0);
    });
  }

  test(`${v.name}: the node refuses the signed proof`, { skip: NO_NETWORK }, async (t) => {
    const e = await poolAccept(v.tx, rpcFor(v));
    t.diagnostic(e);
    assert.match(e, /Unknown\(OutPoint\(0x[0-9a-f]{64}ffffffff\)\)/);
  });
}

test("anyone-can-pay: the path without a signature is real, and only the template closes it", { skip: NO_AT_BLOCK }, async (t) => {
  // Precondition of controls.noSignature: the refusal must come from the template, not from a lock
  // that never opens without a signature. The same empty witness on a transaction the prover built,
  // whose only output is under the same lock, has no data and receives the input's whole capacity,
  // opens the lock. The verifier refuses that transaction at the template check, before any lock runs.
  const v = vectors.find((x) => x.file === "anyone-can-pay.json")!;
  const c = v.controls!.noSignature;
  const tx = ccc.Transaction.from(c.tx).clone();
  assert.deepEqual(tx.witnesses, ["0x"]);
  tx.outputs[0] = ccc.CellOutput.from({ capacity: PROOF_INPUT_CAPACITY, lock: v.lock });
  tx.outputsData[0] = "0x";
  const raw = await runRaw(v, tx);
  t.diagnostic(`no signature, an output under the same lock, lock run directly: exit ${raw.code}, cycles ${raw.cycles}`);
  assert.equal(raw.code, 0);
  const r = await verify({ lock: v.lock, message: v.message, tx }, { ...opts(v, v.message), runLock: async () => assert.fail("no lock run") });
  assert.match(!r.ok ? r.reason : "", /not the proof template/);

  // The template's output is under the claimed lock, so the payment path sees it. Two things the
  // template fixes keep that path shut, each measured alone on the opening transaction.
  const template = ccc.Transaction.from(c.tx);
  assert.ok(template.outputs[0].lock.eq(ccc.Script.from(v.lock)));
  const withMessage = tx.clone();
  withMessage.outputsData[0] = template.outputsData[0];
  const a = await runRaw(v, withMessage);
  const lessCapacity = tx.clone();
  lessCapacity.outputs[0].capacity = template.outputs[0].capacity;
  const b = await runRaw(v, lessCapacity);
  t.diagnostic(`the same, with the message as the output's data: exit ${a.code}; with the template's capacity and no data: exit ${b.code}`);
  assert.equal(a.code, c.exit);
  assert.notEqual(b.code, 0);
});

test("multisig: each control keeps the accepted first signature, so the second slot is what fails", () => {
  // Lock bytes of the 2-of-3 witness: 4 flag bytes, 3 key hashes, then two 65 byte signatures,
  // after the WitnessArgs header (16 bytes) and the lock's length (4 bytes).
  const v = vectors.find((x) => x.file === "multisig.json")!;
  const slot = (tx: ccc.TransactionLike, i: number) => ccc.hexFrom(ccc.bytesFrom(ccc.Transaction.from(tx).witnesses[0]).slice(84 + 65 * i, 149 + 65 * i));
  const c = v.controls!;
  for (const name of ["oneSignature", "sameKeyTwice", "wrongKey"]) assert.equal(slot(c[name].tx, 0), slot(v.tx, 0), name);
  assert.equal(slot(c.oneSignature.tx, 1), ccc.hexFrom(new Uint8Array(65)));
  assert.equal(slot(c.sameKeyTwice.tx, 1), slot(v.tx, 0));
  assert.notEqual(slot(c.wrongKey.tx, 1), slot(v.tx, 1));
});

test("secp256k1 (mainnet): a testnet platform refuses it before any chain read", async () => {
  const v = vectors.find((x) => x.file === "mainnet-secp256k1.json")!;
  const testnet = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
  const r = await verify(
    { lock: v.lock, message: v.message, tx: v.tx },
    { rpcUrl: "http://127.0.0.1:1", runLock: async () => assert.fail("no lock run"), expect: expectFor(v.message, { chain: testnet }) },
  );
  assert.deepEqual(r, { ok: false, reason: "message names another chain", run: undefined });
});

test("a platform pinned to mainnet, given a testnet node, refuses before reading cells", { skip: NO_NETWORK }, async () => {
  const v = vectors.find((x) => x.file === "secp256k1.json")!;
  const mainnet = "0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5";
  const message = v.message.replace(/\nChain: 0x[0-9a-f]{64}/, `\nChain: ${mainnet}`);
  // The template of the mainnet message, so every free check passes; the signature does not matter.
  const tx = proofTemplate(v.lock, message);
  tx.cellDeps = ccc.Transaction.from(v.tx).cellDeps;
  tx.witnesses = ["0x"];
  const r = await verify({ lock: v.lock, message, tx }, { ...opts(v, message), runLock: async () => assert.fail("no lock run") });
  assert.deepEqual(r, { ok: false, reason: "the node is on another chain", run: undefined });
});

test("every vector's lock is a tested lock, every tested lock has a vector, and the Rust list is the same", () => {
  for (const v of vectors) assert.ok(lockIsOneOf(v.lock, TESTED_LOCKS[v.network ?? "testnet"]), v.file);
  for (const [network, locks] of Object.entries(TESTED_LOCKS) as ["testnet" | "mainnet", typeof TESTED_LOCKS.testnet][]) {
    for (const k of locks) assert.ok(vectors.some((v) => (v.network ?? "testnet") === network && lockIsOneOf(v.lock, [k])), `${network} ${k.name}`);
  }
  const rust = readFileSync(new URL("../rust/src/verify.rs", import.meta.url), "utf8");
  const rows = [...rust.matchAll(/\("(testnet|mainnet)", "([^"]+)", "(0x[0-9a-f]{64})", "(type|data1)"\)/g)].map((m) => `${m[1]} ${m[2]} ${m[3]} ${m[4]}`);
  const ts = Object.entries(TESTED_LOCKS).flatMap(([n, ls]) => ls.map((k) => `${n} ${k.name} ${k.codeHash} ${k.hashType}`));
  assert.deepEqual(rows, ts);
});

test("every vector is accepted when the platform accepts only tested locks", { skip: NO_AT_BLOCK }, async () => {
  for (const v of vectors) {
    const r = await verify({ lock: v.lock, message: v.message, tx: v.tx }, { ...opts(v, v.message), locks: TESTED_LOCKS[v.network ?? "testnet"] });
    assert.equal(r.ok, true, `${v.file}: ${show(r)}`);
  }
});
