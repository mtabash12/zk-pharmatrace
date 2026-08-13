// Minimal contract used to measure the fixed zkApp proving floor.

import { SmartContract, State, Field, declareState, declareMethods } from 'o1js';

export class TrivialContract extends SmartContract {
  constructor(address, tokenId) {
    super(address, tokenId);
    this.counter = State();
  }

  init() {
    super.init();
    this.counter.set(Field(0));
  }

  // One read and one write, with no application logic.
  async ping() {
    const count = this.counter.getAndRequireEquals();
    this.counter.set(count.add(1));
  }
}

declareState(TrivialContract, { counter: Field });
declareMethods(TrivialContract, { ping: [] });
