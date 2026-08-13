# Implementation note — `network.timestamp` and expiry-slot binding

## Historical issue: `this.network.timestamp` breaks proving

`this.network.timestamp.getAndRequireEquals()` (and `.requireBetween()`)
reproducibly broke zk-SNARK proof generation on o1js 1.9.1 /
`Mina.LocalBlockchain({ proofsEnabled: true })`. Symptoms varied by call
site — "the permutation was not constructed correctly: final value" in
one contract, "the proof could not be constructed: rest of division by
vanishing polynomial" in another — but the trigger was the same: touching
`network.timestamp` inside any `@method` that later gets proven.

Confirmed independently twice, in two structurally different contracts
(TypeScript `@method` decorators in one investigation, plain-JS
`declareMethods` in another), on the same o1js version — strong evidence
this was a real environment/library limitation rather than a mistake in
either implementation.

Traced into o1js's own source (`lib/mina/precondition.js`):
`this.network.timestamp` is implemented as a thin wrapper over
`this.network.globalSlotSinceGenesis`, converting slot → timestamp via
`UInt64.from(slot).mul(slotTime).add(genesisTimestamp)` — a multiply+add
on huge (~1.7e12ms) constants, done *inside* the circuit. That arithmetic
is what breaks; reproducing it manually on a raw slot value outside the
`.timestamp` wrapper fails identically.

## Why `network.timestamp` was avoided

Two candidate fixes were evaluated:

**A. Compare against `globalSlotSinceGenesis` directly (UInt32), with an
`expirySlot` argument derived off-chain, per-transaction, from the real
`expiryDate`** (`deriveExpirySlot()` in `data/arcosLoader.js`, using
`Mina.getNetworkConstants()`). — **This is what the code in this repo
uses.**

**B. Compare against `blockchainLength` (UInt32), with a hardcoded
`expiryBlockHeight` constant used for every transaction regardless of its
actual expiry date.** — Evaluated and rejected. The contract-side check
was logically sound (a genuinely past block height is correctly
rejected), but because the harness passed the *same constant* for every
transaction, the check as delivered never had anything to reject — every
transaction was checked against an arbitrary fixed threshold unrelated to
its actual domain data. Approach A avoids this: `expirySlot` varies per
transaction and both branches (accept / correctly reject) are exercised
with real derived values.

## Final resolution: in-circuit interval binding

The remaining gap with Approach A was that `expirySlot` is supplied by
the caller off-chain and, on its own, isn't re-derived from `expiryDate`
inside the circuit (re-deriving it in-circuit would hit the same broken
`network.timestamp` arithmetic).

That gap is closed by `assertExpirySlotConsistentWithDate()`
(`data/arcosLoader.js`), called from both
`verifyCommitmentAndExpiry` and `verifyFull` in
`contracts/PharmaTraceContract.js`. It constrains the caller-supplied
`expirySlot` to the slot window implied by the committed `expiryDate`
(using the network's `genesisTimestamp` / `slotTime` constants), so a
transaction cannot present an `expirySlot` inconsistent with its own
`expiryDate` — both fields are part of the same in-circuit check, not two
independently trusted inputs.

## What's still open

- No verified-safe in-circuit ms↔slot *conversion* exists on this o1js
  version (only the *consistency check* above) — revisit if/when one
  does, or once a newer o1js release is re-tested against the original
  `network.timestamp` failure.
- Devnet deployment/measurement not yet done — needs a funded key and
  real network access. The remaining open question is data provenance
  (real Devnet timing vs. `Mina.LocalBlockchain`), not circuit
  consistency.
