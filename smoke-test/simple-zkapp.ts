/**
 * Stage 0: Smoke Test (ZK-PharmaTrace)
 * Confirms the machine can compile a simple zkApp contract, generate a
 * proof, and verify it locally — and measures memory and time for each step.
 *
 * Run: npm run smoke-test
 */

import { Field, SmartContract, state, State, method, Mina, PrivateKey, AccountUpdate } from 'o1js';

function snapshotMemoryMB() {
  const mem = process.memoryUsage();
  return {
    rss_MB: +(mem.rss / 1024 / 1024).toFixed(1),
    heapUsed_MB: +(mem.heapUsed / 1024 / 1024).toFixed(1),
    external_MB: +(mem.external / 1024 / 1024).toFixed(1),
  };
}

async function timed(label, fn) {
  const before = snapshotMemoryMB();
  const t0 = performance.now();
  const result = await fn();
  const t1 = performance.now();
  const after = snapshotMemoryMB();
  console.log(`\n[${label}]`);
  console.log(`  Time: ${((t1 - t0) / 1000).toFixed(2)}s`);
  console.log(`  Memory before: RSS=${before.rss_MB}MB  Heap=${before.heapUsed_MB}MB`);
  console.log(`  Memory after:  RSS=${after.rss_MB}MB  Heap=${after.heapUsed_MB}MB`);
  return result;
}

// Minimal contract used as a quick environment check.
class SimpleCounter extends SmartContract {
  @state(Field) counter = State<Field>();

  init() {
    super.init();
    this.counter.set(Field(0));
  }

  @method async increment() {
    const current = this.counter.getAndRequireEquals();
    this.counter.set(current.add(1));
  }
}

async function main() {
  console.log('--------------------------------------------------');
  console.log(' ZK-PharmaTrace Smoke Test — Local environment check');
  console.log('--------------------------------------------------');

  const { verificationKey } = await timed('1) zkApp Compile', async () => {
    return await SimpleCounter.compile();
  });

  const Local = await Mina.LocalBlockchain({ proofsEnabled: true });
  Mina.setActiveInstance(Local);

  const deployerKey = Local.testAccounts[0].key;
  const deployerAccount = Local.testAccounts[0];
  const zkAppPrivateKey = PrivateKey.random();
  const zkAppAddress = zkAppPrivateKey.toPublicKey();
  const zkApp = new SimpleCounter(zkAppAddress);

  await timed('2) Deploy Transaction (includes proof generation)', async () => {
    const txn = await Mina.transaction(deployerAccount, async () => {
      AccountUpdate.fundNewAccount(deployerAccount);
      await zkApp.deploy({ verificationKey });
    });
    await txn.prove();
    await txn.sign([deployerKey, zkAppPrivateKey]).send();
  });

  await timed('3) Proof Generation (increment)', async () => {
    const txn = await Mina.transaction(deployerAccount, async () => {
      await zkApp.increment();
    });
    await txn.prove();
    await txn.sign([deployerKey]).send();
  });

  await timed('4) Read state after verification', async () => {
    return zkApp.counter.get();
  });

  console.log('\n==================================================');
  console.log(' Result: if all steps above completed successfully');
  console.log(' => your machine is fully ready for ZK-PharmaTrace experiments.');
  console.log('--------------------------------------------------');
}

main().catch((err) => {
  console.error('\nSmoke test failed:', err);
  process.exit(1);
});
