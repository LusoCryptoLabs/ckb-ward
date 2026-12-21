// The Rpc contract (issues #87, #88): each entry point calls only the methods its list names, and
// in the default mode get_block_hash is only asked for block 0. Every signed proof is verified now
// and at its block through an Rpc that refuses any other method; a control shows that a list that
// leaves one out is caught.
mod common;

use std::cell::RefCell;

use ckb_types::{bytes::Bytes, core::ScriptHashType, packed, prelude::*};
use ckb_ward::{
    dao_weight_at, deps_live_at, verify, Proof, Rpc, RpcError, VerifyError, DAO_WEIGHT_AT_RPC_METHODS, DEPS_LIVE_AT_RPC_METHODS,
    VERIFY_AT_BLOCK_RPC_METHODS, VERIFY_RPC_METHODS,
};
use common::*;
use serde_json::Value;

/// An Rpc that answers only the listed methods and keeps every call it was asked.
struct Only<'a, R: Rpc> {
    rpc: &'a R,
    allowed: &'a [&'a str],
    calls: RefCell<Vec<(String, Value)>>,
}

impl<'a, R: Rpc> Only<'a, R> {
    fn new(rpc: &'a R, allowed: &'a [&'a str]) -> Self {
        Self { rpc, allowed, calls: RefCell::new(Vec::new()) }
    }
    fn methods(&self) -> Vec<String> {
        let mut m: Vec<String> = self.calls.borrow().iter().map(|(m, _)| m.clone()).collect();
        m.sort();
        m.dedup();
        m
    }
}

impl<R: Rpc> Rpc for Only<'_, R> {
    fn call(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        self.calls.borrow_mut().push((method.into(), params.clone()));
        if !self.allowed.contains(&method) {
            return Err(RpcError(format!("unlisted method {method}")));
        }
        self.rpc.call(method, params)
    }
}

fn all_vectors() -> Vec<Vector> {
    let mut v = vectors();
    v.extend(vectors_in("tests/vectors-v2"));
    v
}

fn proof(v: &Vector) -> Proof {
    Proof { lock: v.lock.clone(), message: v.message.clone(), tx: v.tx.clone() }
}

fn block_hash_numbers(only: &Only<'_, impl Rpc>) -> Vec<u64> {
    only.calls
        .borrow()
        .iter()
        .filter(|(m, _)| m == "get_block_hash")
        .map(|(_, p)| u64::from_str_radix(p[0].as_str().unwrap().trim_start_matches("0x"), 16).unwrap())
        .collect()
}

#[test]
fn verify_now_calls_only_its_listed_methods() {
    for v in all_vectors() {
        let rpc = chain(&v.network);
        let only = Only::new(&rpc, &VERIFY_RPC_METHODS);
        let r = verify(&proof(&v), &expect_for(&v.message), &only, &Default::default(), |_| true);
        assert!(!matches!(&r, Err(VerifyError::Rpc(RpcError(m))) if m.starts_with("unlisted")), "{}: {r:?}", v.name);
        println!("{}: {:?}", v.name, only.methods());
        assert!(only.methods().iter().all(|m| VERIFY_RPC_METHODS.contains(&m.as_str())), "{}", v.name);
        assert!(block_hash_numbers(&only).iter().all(|&n| n == 0), "{}: get_block_hash past block 0", v.name);
    }
    save_fixture();
}

#[test]
fn verify_at_a_block_calls_only_its_listed_methods() {
    for v in all_vectors() {
        let rpc = chain_for(&v);
        let only = Only::new(&rpc, &VERIFY_AT_BLOCK_RPC_METHODS);
        let r = verify(&proof(&v), &expect_for(&v.message), &only, &at_block(&v), |_| true).unwrap();
        assert!(r.is_accepted(), "{}: {r:?}", v.name);
        println!("{}: {:?}", v.name, only.methods());
        assert!(block_hash_numbers(&only).iter().all(|&n| n <= v.block), "{}: get_block_hash past the block", v.name);
    }
    save_fixture();
}

#[test]
fn deps_live_at_calls_only_its_listed_methods() {
    for v in all_vectors() {
        let rpc = chain_for(&v);
        let deps: Vec<packed::OutPoint> = v.tx.raw().cell_deps().into_iter().map(|d| d.out_point()).collect();
        let only = Only::new(&rpc, &DEPS_LIVE_AT_RPC_METHODS);
        let d = deps_live_at(&only, &deps, v.block, 20).unwrap();
        assert!(d.live, "{}", v.name);
    }
    save_fixture();
}

#[test]
fn dao_weight_at_calls_only_its_listed_methods() {
    // The depositor of tests/snapshot_weight.rs: 500 CKB deposited in block 22,983,301.
    let rpc = chain("testnet");
    let lock = packed::Script::new_builder()
        .code_hash(packed::Byte32::from_slice(&hexbytes("0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8")).unwrap())
        .hash_type(ScriptHashType::Type)
        .args(Bytes::from(hexbytes("0x8346bdc27e75417b9761947a3fb3baef42b80789")).pack())
        .build();
    let only = Only::new(&rpc, &DAO_WEIGHT_AT_RPC_METHODS);
    let w = dao_weight_at(&only, &lock, 22983302, 50).unwrap();
    assert_eq!(w.weight, 500 * 100_000_000);
    save_fixture();
}

#[test]
fn control_a_list_that_leaves_a_method_out_is_caught() {
    // At a block, verify needs get_header_by_number, which the default mode's list does not have.
    let v = vectors().into_iter().find(|v| v.file == "secp256k1.json").unwrap();
    let rpc = chain_for(&v);
    let only = Only::new(&rpc, &VERIFY_RPC_METHODS);
    let r = verify(&proof(&v), &expect_for(&v.message), &only, &at_block(&v), |_| true);
    println!("{r:?}");
    assert!(matches!(&r, Err(VerifyError::Rpc(RpcError(m))) if m.starts_with("unlisted method")), "{r:?}");
}
