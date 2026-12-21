// A cell dep's history is read up to the block even while the cell is live, so the same proof at
// the same block gets the same answer before and after the cell is spent (issue #77, follow-up).
// Offline: one cell whose lock has `entries` indexer entries between its creation and the block,
// none of them spending it. The TypeScript suite runs the same cases (tests/history-cap.test.ts).
use ckb_types::{packed, prelude::*};
use ckb_ward::verify::{resolve_cell_deps_at, DepError};
use ckb_ward::{deps_live_at, Rpc, RpcError};
use serde_json::{json, Value};

const AT: u64 = 1000;

struct Node {
    entries: u64,
    live_now: bool,
}

impl Rpc for Node {
    fn call(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        let hex = |n: u64| format!("0x{n:x}");
        Ok(match method {
            "get_tip_header" => json!({ "number": hex(AT + 50) }),
            "get_indexer_tip" => json!({ "block_number": hex(AT + 50) }),
            "get_transaction" => json!({
                "tx_status": { "status": "committed", "block_number": hex(10) },
                "transaction": { "outputs": [{ "capacity": hex(100 * 100_000_000), "lock": { "code_hash": format!("0x{}", "11".repeat(32)), "hash_type": "type", "args": "0x" }, "type": null }], "outputs_data": ["0x"] }
            }),
            "get_live_cell" => json!({ "status": if self.live_now { "live" } else { "unknown" }, "cell": null }),
            "get_transactions" => {
                let start = params.get(3).and_then(Value::as_str).map(|c| u64::from_str_radix(c.trim_start_matches("0x"), 16).unwrap()).unwrap_or(0);
                let n = self.entries.saturating_sub(start).min(100);
                let objects: Vec<Value> = (0..n)
                    .map(|i| json!({ "tx_hash": format!("0x{}", "cd".repeat(32)), "block_number": hex(20), "io_index": "0x0", "io_type": "output", "tx_index": hex(start + i) }))
                    .collect();
                json!({ "objects": objects, "last_cursor": hex(start + n) })
            }
            _ => return Err(RpcError(format!("no {method}"))),
        })
    }
}

fn out_point() -> packed::OutPoint {
    packed::OutPoint::new_builder().tx_hash(packed::Byte32::from_slice(&[0xab; 32]).unwrap()).index(0u32).build()
}

fn answers(entries: u64) -> Vec<(bool, bool)> {
    [true, false]
        .into_iter()
        .map(|live_now| {
            let node = Node { entries, live_now };
            let d = deps_live_at(&node, &[out_point()], AT, 20).unwrap();
            eprintln!("{entries} entries, live now {live_now}: deps_live_at {} ({})", d.live, d.deps[0].reason);
            let dep = packed::CellDep::new_builder().out_point(out_point()).build();
            let r = resolve_cell_deps_at(&node, &[dep], 64, AT);
            match &r {
                Ok(_) => eprintln!("  resolve_cell_deps_at: accepted"),
                Err(DepError::Refused(why)) => eprintln!("  resolve_cell_deps_at: refused, {why}"),
                Err(DepError::Rpc(e)) => panic!("read error: {}", e.0),
            }
            (d.live, r.is_ok())
        })
        .collect()
}

#[test]
fn a_short_history_is_live_before_and_after_the_spend() {
    let a = answers(1500);
    assert_eq!(a, vec![(true, true), (true, true)]);
}

#[test]
fn a_long_history_is_refused_while_live_and_after_the_spend() {
    let a = answers(2500);
    assert_eq!(a, vec![(false, false), (false, false)]);
}
