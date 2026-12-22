// Waiting for the previous call consumes the same budget as running the batch.
// Keep a cancelled entry behind its predecessor so a later call cannot overtake it.
export class TabQueue {
  #tails = new Map();

  async run(key, signal, task) {
    const previous = this.#tails.get(key);
    let release;
    const tail = new Promise((resolve) => {
      release = resolve;
    });
    this.#tails.set(key, tail);
    try {
      await previous;
      if (signal.aborted) throw Error("Cancelled or expired before execution");
      return await task();
    } finally {
      release();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }
}
