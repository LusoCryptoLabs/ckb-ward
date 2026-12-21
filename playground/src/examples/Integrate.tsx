import { NPM, REPO, SPEC } from "../lib";

const TS_ISSUE = `import { message, proofTemplate } from "ckb-ward/wallet";

const CHAIN = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606"; // testnet genesis

// 1. Your server writes the message and stores it under a single-use nonce.
const text = message({ domain: "dao.example", account: "user-42", lock, chain: CHAIN, issuedAt: new Date(), nonce });

// 2. The wallet signs the template like any transaction (any CCC signer).
let tx = proofTemplate(lock, text);
tx = await signer.prepareTransaction(tx);
tx = await signer.signOnlyTransaction(tx);`;

const TS_VERIFY = `import { verify, wardVm, tipEpoch } from "ckb-ward";

// 3. Your server verifies against what it stored. Every field of expect is required.
const rpcUrl = "https://testnet.ckb.dev/rpc";
const result = await verify(
  { lock, message: text, tx },
  {
    rpcUrl,
    runLock: wardVm({ command: "ward-vm", chain: "testnet", epoch: () => tipEpoch(rpcUrl) }),
    expect: { message: stored.message, domain: "dao.example", account: "user-42", nonce, chain: CHAIN, maxAgeSeconds: 600 },
    claimNonce: () => markUsedIfUnused(nonce), // compare-and-set, before any chain read
  },
);
// 4. { ok: true, fields, cycles, cellDeps }: bind the lock, keep cellDeps.
//    { ok: false, reason }: show the reason.`;

const RUST = `use ckb_ward::{verify_json, Expect, RpcClient, Verdict, VerifyOptions};

let rpc = RpcClient::new("https://testnet.ckb.dev/rpc");
match verify_json(&lock_json, &text, &signed_tx_json, &expect, &rpc, &VerifyOptions::default(),
                  |_| mark_nonce_used(&nonce))? {
    Verdict::Accepted(a) => { /* bind; keep a.cell_deps */ }
    Verdict::Refused(r) => { /* r.reason */ }
}`;

const AT_BLOCK = `await verify(proof, { rpcUrl, runLock, expect, atBlock: 23213432n });`;

const METHODS: [string, string][] = [
  ["verify", "get_block_hash (block 0 only), get_tip_header, get_live_cell, get_header"],
  ["verify at a block", "the above, plus get_header_by_number, get_transaction, get_indexer_tip, get_transactions"],
  ["depsLiveAt", "get_tip_header, get_indexer_tip, get_transaction, get_live_cell, get_transactions"],
  ["daoWeightAt", "get_tip_header, get_indexer_tip, get_transactions, get_transaction"],
];

export function Integrate() {
  return (
    <section>
      <p className="lead">
        Ward lets any CKB wallet prove it controls a lock with one signature. The wallet signs a transaction that can never be committed; your server rebuilds it, reads the lock's code
        from the chain and runs the lock in CKB-VM. Exit 0 means the wallet controls the lock. Nothing is sent and nothing is spent.
      </p>

      <div className="card">
        <h2>Install</h2>
        <pre className="shows">npm install ckb-ward</pre>
        <p className="small">
          <code>ckb-ward/wallet</code> for the page or the wallet (message and template, no Node built-ins). <code>ckb-ward</code> for a Node server (the verifier and its lock
          runners). <code>ckb-ward/browser</code> to verify in a page with <code>ckbVmJs</code>. A Rust backend uses the crate in <a href={`${REPO}/tree/main/rust`}>rust/</a>, from git.
        </p>
      </div>

      <div className="card">
        <h2>Four steps</h2>
        <ol className="steps">
          <li>Your server writes the message (site, account, lock, chain, time, nonce) and stores it.</li>
          <li>The wallet signs the proof template like any transaction.</li>
          <li>Your server verifies the signed transaction against what it stored.</li>
          <li>On success, bind the lock to the account and keep the cells it ran with.</li>
        </ol>
        <pre className="shows code">{TS_ISSUE}</pre>
        <pre className="shows code">{TS_VERIFY}</pre>
        <p className="small">
          The same in Rust, with the lock run in process by <code>ckb-script</code>, the node's own crate:
        </p>
        <pre className="shows code">{RUST}</pre>
      </div>

      <div className="card">
        <h2>When several verifiers must agree</h2>
        <p>
          <code>verify</code> reads the chain as it is now. For a vote or an audit, verify at a block: the time, the cells and the epoch are read as they were then, so every verifier gets the
          same answer at any later time. Choose a block with enough confirmations.
        </p>
        <pre className="shows code">{AT_BLOCK}</pre>
        <p className="small">
          It needs <code>wardVm</code> or <code>ckbVmJs</code>; ckb-debugger cannot run at a given epoch. It reads each cell's history up to the block, so it makes more chain reads:
          measured on 2026-12-21 against the public nodes, 3.2 to 4.6 seconds per proof. <a href={`${SPEC}#5-verifier-algorithm`}>Spec, section 5</a>.
        </p>
      </div>

      <div className="card">
        <h2>What your node must answer</h2>
        <p className="small">
          Answer each call as a standard CKB node with its indexer enabled answers it now. The verifier pins reads to a block itself; a node that answers "as of a block" on its own breaks
          that. The lists are in the package as <code>VERIFY_RPC_METHODS</code> and the others, and the tests fail if the code calls a method outside them.
        </p>
        <div className="tablewrap">
          <table className="methods">
            <thead>
              <tr>
                <th>Call</th>
                <th>Methods</th>
              </tr>
            </thead>
            <tbody>
              {METHODS.map(([call, methods]) => (
                <tr key={call}>
                  <td>
                    <code>{call}</code>
                  </td>
                  <td className="mono">{methods}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <h2>Limits</h2>
        <ul className="steps">
          <li>Locks that sign the transaction hash work, one verifier for all of them. The spec tests 17 signed proofs, including secp256k1, JoyID, multisig, Omnilock, PW-lock and the quantum-resistant lock.</li>
          <li>Not covered: relative time locks, locks whose signature does not cover the transaction hash, and locks that need a second input. An Omnilock in administrator mode is refused.</li>
          <li>Verified now, one proof makes at most 57 chain reads and 3 lock runs, within 60 seconds and 70,000,000 cycles per run. At a block it also reads each cell's history.</li>
          <li>At a block, a cell whose script has more than 2,000 indexer entries between its creation and the block is refused, so the answer never changes later.</li>
        </ul>
        <p className="small">
          <a href={`${SPEC}#7-limits`}>Limits</a>, <a href={`${SPEC}#9-platform-rules`}>rules for platforms</a>, <a href={`${SPEC}#12-not-covered`}>not covered</a>,{" "}
          <a href={`${SPEC}#13-locks-tested`}>locks tested</a>.
        </p>
      </div>

      <p className="small dev-note">
        The full standard is in the <a href={SPEC}>spec</a>. Code: <a href={REPO}>GitHub</a>. Package: <a href={NPM}>npm</a>. A small service to run next to an existing platform:{" "}
        <a href={`${REPO}/tree/main/examples/bind-server`}>bind-server</a>.
      </p>
    </section>
  );
}
