// verify at a block (SPEC section 5), on real testnet history. The smart account's code cell that
// its saved proof runs with was spent by a later upgrade: verified at the chain as it is now the
// proof is refused, verified at a block before the upgrade it is accepted, on any node and at any
// later time, and from the upgrade's own block on it is refused.
mod common;

use std::time::Duration;

use ckb_types::{packed, prelude::*};
use ckb_ward::{deps_live_at, tip_number, verify, Expect, Proof, Rpc, RpcError, Verdict, VerifyError, VerifyOptions};
use common::*;
use serde_json::Value;

const SMART_ACCOUNT_CODE: &str = "0x71805f825021a3592c4d3cb8e0e8a372e62bfe45696d5abca35cd015e7dbfc1c";

fn vector(file: &str) -> Vector {
    vectors().into_iter().find(|v| v.file == file).unwrap()
}

fn op(tx_hash: &str, index: u32) -> packed::OutPoint {
    packed::OutPoint::new_builder().tx_hash(packed::Byte32::from_slice(&hexbytes(tx_hash)).unwrap()).index(index).build()
}

/// The vector's expectation, with a window long enough for a block weeks after it was signed.
fn expect_long(v: &Vector) -> Expect {
    let mut e = expect_for(&v.message);
    e.max_age = Duration::from_secs(365 * 24 * 3600);
    e
}

fn check(v: &Vector, expect: &Expect, rpc: &impl Rpc, at_block: Option<u64>) -> Result<Verdict, VerifyError> {
    let proof = Proof { lock: v.lock.clone(), message: v.message.clone(), tx: v.tx.clone() };
    verify(&proof, expect, rpc, &VerifyOptions { at_block, ..Default::default() }, |_| true)
}

fn show(r: &Verdict) -> String {
    match r {
        Verdict::Accepted(a) => format!("ACCEPTED, cycles {}", a.cycles),
        Verdict::Refused(r) => format!("REFUSED, {}", r.reason),
    }
}

/// The block that spent the smart account's code cell.
fn upgrade_block(rpc: &impl Rpc) -> u64 {
    let tip = tip_number(rpc).unwrap();
    let d = deps_live_at(rpc, &[op(SMART_ACCOUNT_CODE, 0)], tip, 20).unwrap();
    d.deps[0].spent_at.expect("the code cell was spent by an upgrade")
}

#[test]
fn a_proof_whose_lock_code_was_upgraded_is_accepted_before_the_upgrade_and_refused_from_it() {
    let rpc = chain_recorded_as("testnet", "testnet-2026-12-12");
    let v = vector("smart-account-starter.json");
    let e = expect_long(&v);
    let spent = upgrade_block(&rpc);
    let now = check(&v, &e, &rpc, None).unwrap();
    let before = check(&v, &e, &rpc, Some(spent - 1)).unwrap();
    let at = check(&v, &e, &rpc, Some(spent)).unwrap();
    println!("upgrade in block {spent}; now: {}; at {}: {}; at {spent}: {}", show(&now), spent - 1, show(&before), show(&at));
    assert_eq!(now.reason(), Some(format!("cell dep {SMART_ACCOUNT_CODE}:0 is not live (unknown)").as_str()));
    assert!(before.is_accepted(), "{}", show(&before));
    assert_eq!(at.reason(), Some(format!("cell dep {SMART_ACCOUNT_CODE}:0 was not live at block {spent} (spent in block {spent})").as_str()));
    // Control: the default lock's proof, whose deps are still live, is accepted now and at both blocks.
    let s = vector("secp256k1.json");
    let es = expect_long(&s);
    for at_block in [None, Some(spent - 1), Some(spent)] {
        let r = check(&s, &es, &rpc, at_block).unwrap();
        assert!(r.is_accepted(), "{at_block:?}: {}", show(&r));
    }
    save_fixture();
}

#[test]
fn the_time_is_the_blocks_not_the_verifiers() {
    let rpc = chain_recorded_as("testnet", "testnet-2026-12-12");
    let v = vector("secp256k1.json");
    let spent = upgrade_block(&rpc);
    // expect.now says the message is fresh; at a block weeks later it is not, and the block decides.
    let short = expect_for(&v.message);
    assert!(check(&v, &short, &rpc, None).unwrap().is_accepted());
    assert_eq!(check(&v, &short, &rpc, Some(spent - 1)).unwrap().reason(), Some("message expired"));
    // A block from before the message was issued: issued in the future.
    let issued = check(&v, &expect_long(&v), &rpc, Some(1_000_000)).unwrap();
    assert_eq!(issued.reason(), Some("message issued in the future"));
    save_fixture();
}

#[test]
fn a_block_past_the_tip_is_an_error_not_an_answer() {
    let rpc = chain_recorded_as("testnet", "testnet-2026-12-12");
    let v = vector("secp256k1.json");
    let tip = tip_number(&rpc).unwrap();
    match check(&v, &expect_long(&v), &rpc, Some(tip + 1000)) {
        Err(VerifyError::Rpc(RpcError(m))) => assert!(m.contains("past the tip"), "{m}"),
        other => panic!("{other:?}"),
    }
    save_fixture();
}

/// The node of `chain`, except that it says every cell is spent now: at a block, the answer is the same.
struct AllSpent<'a, R: Rpc>(&'a R);
impl<R: Rpc> Rpc for AllSpent<'_, R> {
    fn call(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        if method == "get_live_cell" {
            return Ok(serde_json::json!({ "cell": null, "status": "unknown" }));
        }
        self.0.call(method, params)
    }
}

#[test]
fn at_a_block_a_node_that_has_moved_on_gives_the_same_answer() {
    let rpc = chain_recorded_as("testnet", "testnet-2026-12-12");
    let v = vector("secp256k1.json");
    let e = expect_long(&v);
    let spent = upgrade_block(&rpc);
    // Now, a node where the deps are gone refuses; at a block, it reads the history and accepts.
    assert!(check(&v, &e, &AllSpent(&rpc), None).unwrap().reason().unwrap().contains("is not live"));
    let r = check(&v, &e, &AllSpent(&rpc), Some(spent - 1));
    // Every dep looks spent now, so each is looked up in the indexer: none was spent by that block.
    assert!(r.as_ref().unwrap().is_accepted(), "{r:?}");
    save_fixture();
}
