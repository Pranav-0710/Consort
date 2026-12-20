// One Durable Object has one alarm. This shares it: each user gets a slot that behaves like an
// alarm of its own, and the real one is set to the earliest slot.
//
// The object's handler calls `fired` and then every user's own work, whichever slot was due, so a
// user must tolerate being woken early.
import type { AlarmPort } from '../outbox/ports.js';

export class SharedAlarm {
  readonly #port: AlarmPort;
  readonly #wanted = new Map<string, number>();
  /** What the runtime's alarm was last set to: a time, null for cleared, undefined when unknown. */
  #armed: number | null | undefined;
  #held = false;

  constructor(port: AlarmPort) {
    this.#port = port;
  }

  slot(name: string): AlarmPort {
    return {
      set: (atMs) => {
        this.#wanted.set(name, atMs);
        this.#apply();
      },
      clear: () => {
        this.#wanted.delete(name);
        this.#apply();
      },
    };
  }

  /** The alarm fired, so it is no longer set. */
  fired(): void {
    this.#armed = undefined;
  }

  /** The runtime could not write the alarm: the next change writes it again. */
  forget(): void {
    this.#armed = undefined;
  }

  /** Writes the alarm once, after `work` has settled every slot. */
  batch(work: () => void): void {
    this.#held = true;
    try {
      work();
    } finally {
      this.#held = false;
      this.#apply();
    }
  }

  #apply(): void {
    if (this.#held) return;
    const at = this.#wanted.size === 0 ? null : Math.min(...this.#wanted.values());
    if (at === this.#armed) return;
    if (at === null) this.#port.clear();
    else this.#port.set(at);
    this.#armed = at;
  }
}
