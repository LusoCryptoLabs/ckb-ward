//! Whether the cells a proof ran with were live at a snapshot block (SPEC section 9, rule 5).
use ckb_types::{packed, prelude::*};
use serde_json::{json, Value};

use crate::chain::{indexer_reaches, num, tip_number, Rpc, RpcError};
use crate::run::DepCell;
use crate::util::{hex, hex_num, unhex};
use crate::verify::{key, DepError};

/// One cell dep at the snapshot block.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DepAtSnapshot {
    pub out_point: packed::OutPoint,
    pub live: bool,
    /// Block that committed the cell, when its transaction is committed.
    pub created_at: Option<u64>,
    /// Block that spent it, when that is at or before the snapshot.
    pub spent_at: Option<u64>,
    pub reason: String,
}

/// Every cell dep at the snapshot block. `live` is true only when all of them were.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DepsAtSnapshot {
    pub live: bool,
    pub deps: Vec<DepAtSnapshot>,
}

fn index_of(op: &packed::OutPoint) -> u32 {
    op.index().unpack()
}

/// Whether each out point (the `cell_deps` an accepted proof returned) was a live cell at block
/// `snapshot`: committed at or before it, and not spent at or before it. Reads the transaction that
/// made each cell and the indexer entries of its script up to the snapshot, and when a cell is no
/// longer live, what spent it. A cell whose script has more than `max_pages` of 100 entries in that
/// range is not live, whether it is live now or not, so the answer never changes later (20 pages in
/// the TypeScript package). Err when the snapshot is past the tip or a read fails.
pub fn deps_live_at(rpc: &impl Rpc, cell_deps: &[packed::OutPoint], snapshot: u64, max_pages: usize) -> Result<DepsAtSnapshot, RpcError> {
    let tip = tip_number(rpc)?;
    if snapshot > tip {
        return Err(RpcError(format!("snapshot block {snapshot} is past the tip {tip}")));
    }
    indexer_reaches(rpc, snapshot)?;
    let mut deps = Vec::new();
    for op in cell_deps {
        let index = index_of(op) as usize;
        let tx_hash = hex(op.tx_hash().as_slice());
        let dep = |live, created_at, spent_at, reason: String| DepAtSnapshot { out_point: op.clone(), live, created_at, spent_at, reason };
        let tx = rpc.call("get_transaction", json!([tx_hash]))?;
        let status = tx["tx_status"]["status"].as_str().unwrap_or("unknown");
        if status != "committed" {
            deps.push(dep(false, None, None, format!("its transaction is {status}")));
            continue;
        }
        let created_at = num(&tx["tx_status"]["block_number"], "get_transaction block_number")?;
        let output = &tx["transaction"]["outputs"][index];
        if output.is_null() {
            deps.push(dep(false, Some(created_at), None, "its transaction has no such output".into()));
            continue;
        }
        if created_at > snapshot {
            deps.push(dep(false, Some(created_at), None, format!("created in block {created_at}, after the snapshot")));
            continue;
        }
        let now = rpc.call("get_live_cell", json!([{ "tx_hash": tx_hash, "index": hex_num(index as u64) }, false]))?;
        let live_now = now["status"].as_str() == Some("live");
        match history(rpc, &tx_hash, index as u64, output, created_at, snapshot, max_pages, !live_now)? {
            History::TooLong => deps.push(dep(false, Some(created_at), None, too_long(max_pages))),
            History::Spent(spent_at) => {
                deps.push(dep(false, Some(created_at), Some(spent_at), format!("spent in block {spent_at}, at or before the snapshot")))
            }
            History::NotSpent if live_now => deps.push(dep(true, Some(created_at), None, "live now, so live at the snapshot".into())),
            History::NotSpent => deps.push(dep(true, Some(created_at), None, "spent after the snapshot".into())),
        }
    }
    Ok(DepsAtSnapshot { live: deps.iter().all(|d| d.live), deps })
}

/// What the indexer holds for a cell between its creation and a block.
enum History {
    /// Spent in this block, at or before the block asked about.
    Spent(u64),
    NotSpent,
    /// The cell's script has more entries in that range than `max_pages` of 100.
    TooLong,
}

fn too_long(max_pages: usize) -> String {
    format!("its script has more than {} indexer entries between its creation and the block", max_pages * 100)
}

/// Reads the entries of the cell's script (its type script when it has one, else its lock) in the
/// blocks `from` to `to`. Those entries never change once `to` is buried, so the answer, the
/// `TooLong` case included, depends only on the chain up to `to`: the same proof at the same block
/// gets the same answer while the cell is live and after it is spent. With `find_spender` false
/// (the cell is live now, so nothing spent it) the entries are only counted.
#[allow(clippy::too_many_arguments)]
fn history(
    rpc: &impl Rpc,
    tx_hash: &str,
    index: u64,
    output: &Value,
    from: u64,
    to: u64,
    max_pages: usize,
    find_spender: bool,
) -> Result<History, RpcError> {
    let (script, script_type) = if output["type"].is_null() { (&output["lock"], "lock") } else { (&output["type"], "type") };
    let search_key = json!({ "script": script, "script_type": script_type, "script_search_mode": "exact", "filter": { "block_range": [hex_num(from), hex_num(to + 1)] } });
    let mut cursor: Option<Value> = None;
    for _ in 0..max_pages {
        let params = match &cursor {
            Some(c) => json!([search_key, "asc", "0x64", c]),
            None => json!([search_key, "asc", "0x64"]),
        };
        let r = rpc.call("get_transactions", params)?;
        let objects = r["objects"].as_array().cloned().unwrap_or_default();
        if find_spender {
            for o in &objects {
                if o["io_type"].as_str() != Some("input") {
                    continue;
                }
                let spender = rpc.call("get_transaction", json!([o["tx_hash"]]))?;
                let i = num(&o["io_index"], "get_transactions io_index")? as usize;
                let prev = &spender["transaction"]["inputs"][i]["previous_output"];
                if prev["tx_hash"].as_str() == Some(tx_hash)
                    && prev["index"].as_str().and_then(|s| u64::from_str_radix(s.trim_start_matches("0x"), 16).ok()) == Some(index)
                {
                    return Ok(History::Spent(num(&o["block_number"], "get_transactions block_number")?));
                }
            }
        }
        if objects.len() < 100 {
            return Ok(History::NotSpent);
        }
        cursor = Some(r["last_cursor"].clone());
    }
    Ok(History::TooLong)
}

/// One cell dep as it was at block `at`, for verifying at a block: committed at or before it, not
/// spent at or before it, with its output and data from the transaction that made it.
pub(crate) fn cell_at(rpc: &impl Rpc, op: &packed::OutPoint, at: u64, max_pages: usize) -> Result<DepCell, DepError> {
    let index = index_of(op) as usize;
    let tx_hash = hex(op.tx_hash().as_slice());
    let not_live = |why: String| DepError::Refused(format!("cell dep {} was not live at block {at} ({why})", key(op)));
    let tx = rpc.call("get_transaction", json!([tx_hash]))?;
    let status = tx["tx_status"]["status"].as_str().unwrap_or("unknown");
    if status != "committed" {
        return Err(not_live(format!("its transaction is {status}")));
    }
    let created_at = num(&tx["tx_status"]["block_number"], "get_transaction block_number")?;
    let output = &tx["transaction"]["outputs"][index];
    if output.is_null() {
        return Err(not_live("its transaction has no such output".into()));
    }
    if created_at > at {
        return Err(not_live(format!("created in block {created_at}")));
    }
    let now = rpc.call("get_live_cell", json!([{ "tx_hash": tx_hash, "index": hex_num(index as u64) }, false]))?;
    // Read the history even when the cell is live now: a cell whose script has too many entries
    // is refused today, not accepted today and refused once the cell is spent. The caller has
    // checked that the indexer reaches `at`.
    match history(rpc, &tx_hash, index as u64, output, created_at, at, max_pages, now["status"].as_str() != Some("live"))? {
        History::Spent(spent_at) => return Err(not_live(format!("spent in block {spent_at}"))),
        History::TooLong => return Err(not_live(too_long(max_pages))),
        History::NotSpent => {}
    }
    let data = tx["transaction"]["outputs_data"][index].as_str().ok_or_else(|| RpcError("get_transaction: no output data".into()))?;
    let data = unhex(data).map_err(|e| RpcError(format!("get_transaction output data: {e}")))?;
    let output: ckb_jsonrpc_types::CellOutput =
        serde_json::from_value(output.clone()).map_err(|e| RpcError(format!("get_transaction output: {e}")))?;
    Ok(DepCell { out_point: op.clone(), output: output.into(), data: ckb_types::bytes::Bytes::from(data) })
}
