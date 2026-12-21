// Delivers the run outbox: after each commit, on each alarm, and when a run connects (#12).
//
// A delivery pass, per connected run with something due:
//   1. In one transaction: resolve the run's current standing (rule H06), cancel what it may no
//      longer receive, stall what ran out of attempts, and record the rest as sent with their
//      next retry time.
//   2. Outside it: hand each claimed item to the transport, in inbox order. If the connection
//      closes part-way, the items that never left get their claim back.
// Then the alarm is set to the earliest retry among connected runs, or cleared. Offline runs are
// left out of both steps, so their rows wait without consuming attempts or waking the object
// (stress C08). A run whose pass failed is retried after the longest retry delay, never in a
// tight loop and never forgotten. Because every retry time is in storage, a restarted object
// re-arms its alarm from the outbox alone (stress C03, rule H10).
import type { EventRecord } from '@consort/protocol';

import type { StoragePort } from '../db/sql.js';
import { loadMeta } from '../mutations/apply.js';
import type { AuthorityPort } from '../mutations/registry.js';

import type { OutboxConfig } from './config.js';
import type { AlarmPort, RunTransport } from './ports.js';
import {
  acknowledge,
  cancelRun,
  claimDue,
  clearResync,
  dueRuns,
  earliestDue,
  makeDueNow,
  outboxStatus,
  unclaim,
  type AckResult,
  type CancelReason,
  type CarriedInbox,
  type ClaimResult,
  type OutboxStatus,
  type ResyncResult,
} from './store.js';

export interface OutboxOptions {
  readonly storage: StoragePort;
  readonly authority: AuthorityPort;
  readonly transport: RunTransport;
  readonly alarm: AlarmPort;
  readonly config: OutboxConfig;
  readonly now: () => Date;
  readonly random: () => number;
  /** Receives events written by delivery itself (`delivery.*`), after their commit. */
  readonly published: (events: readonly EventRecord[]) => void;
  readonly report: (error: unknown) => void;
}

/** How a run's pass ended: served, left alone (offline or nothing to do), or failed. */
type PassOutcome = 'served' | 'idle' | 'failed';

export class Outbox {
  readonly #o: OutboxOptions;
  /** The alarm this object last set: a time, null for cleared, undefined when not known. */
  #alarmAt: number | null | undefined;

  constructor(options: OutboxOptions) {
    this.#o = options;
  }

  /** The alarm fired, so it is no longer set; deliver what is due. Never throws. */
  onAlarm(): void {
    this.#alarmAt = undefined;
    this.deliver();
  }

  /** Sends everything due to every connected run, then re-arms the alarm. Never throws. */
  deliver(): void {
    const idle = new Set<string>();
    const failed = new Set<string>();
    let due: readonly string[] = [];
    try {
      due = dueRuns(this.#o.storage.sql, this.#connected(), this.#o.now().toISOString());
    } catch (error) {
      this.#o.report(error);
    }
    for (const runId of due) {
      const outcome = this.#deliverRun(runId);
      if (outcome === 'idle') idle.add(runId);
      if (outcome === 'failed') failed.add(runId);
    }
    this.rearm(idle, failed);
  }

  /** A run's adapter connected: everything it has not acknowledged is due now. */
  runConnected(runId: string): void {
    this.#write(() => makeDueNow(this.#o.storage.sql, runId, this.#o.now().toISOString()));
    this.deliver();
  }

  acknowledge(runId: string, seq: number): AckResult | undefined {
    const result = this.#write(() =>
      acknowledge(this.#o.storage.sql, runId, seq, this.#o.now().toISOString()),
    );
    this.rearm();
    return result;
  }

  cancelRun(runId: string, reason: CancelReason): number | undefined {
    const result = this.#write(() =>
      cancelRun(this.#o.storage.sql, runId, reason, this.#o.now().toISOString()),
    );
    this.rearm();
    return result;
  }

  resyncCompleted(runId: string, boundarySeq: number, carried?: CarriedInbox): ResyncResult | undefined {
    const result = this.#write(() =>
      clearResync(this.#o.storage.sql, runId, boundarySeq, this.#o.now().toISOString(), carried),
    );
    this.rearm();
    return result;
  }

  /** An alarm write failed, so what this object last set is no longer known. */
  forgetAlarm(): void {
    this.#alarmAt = undefined;
  }

  status(runId: string): OutboxStatus {
    return outboxStatus(this.#o.storage.sql, runId, this.#o.now());
  }

  /**
   * Sets the alarm to the earliest retry among connected runs, never sooner than the minimum
   * delay, or clears it when nothing is due for anyone connected. `idle` runs are left out: they
   * went offline or had nothing to send. `failed` runs are retried after the longest retry
   * delay, so a persistent fault neither spins nor leaves their rows without a retry.
   */
  rearm(idle: ReadonlySet<string> = new Set(), failed: ReadonlySet<string> = new Set()): void {
    try {
      const now = this.#o.now().getTime();
      const runs = this.#connected().filter((runId) => !idle.has(runId) && !failed.has(runId));
      const at = earliestDue(this.#o.storage.sql, runs);
      const candidates = [
        ...(at === undefined ? [] : [Date.parse(at)]),
        ...(failed.size === 0 ? [] : [now + this.#o.config.maxDelayMs]),
      ];
      if (candidates.length === 0) {
        this.#setAlarm(null);
        return;
      }
      this.#setAlarm(Math.max(Math.min(...candidates), now + this.#o.config.minAlarmDelayMs));
    } catch (error) {
      this.#o.report(error);
    }
  }

  /** Writes the alarm only when it changes: every commit re-arms, and most change nothing. */
  #setAlarm(at: number | null): void {
    if (this.#alarmAt === at) return;
    if (at === null) this.#o.alarm.clear();
    else this.#o.alarm.set(at);
    this.#alarmAt = at;
  }

  #deliverRun(runId: string): PassOutcome {
    const principal = this.#o.transport.connection(runId);
    if (principal === undefined) return 'idle';
    const { storage } = this.#o;
    let claimed: ClaimResult | undefined;
    try {
      claimed = storage.transactionSync(() => {
        const sql = storage.sql;
        const meta = loadMeta(sql);
        if (meta === undefined) return undefined;
        const now = this.#o.now();
        const standing = this.#o.authority.resolve(sql, principal);
        if (!standing.ok) {
          // Revoked, removed or otherwise refused: nothing more is released to this run (H06).
          cancelRun(sql, runId, 'revoked', now.toISOString());
          return { deliveries: [], claims: [], events: [] };
        }
        if (standing.authority.run_id !== runId) {
          throw new Error('outbox: the connection is not bound to the run it was listed under');
        }
        return claimDue(sql, {
          meta,
          runId,
          authority: standing.authority,
          now,
          config: this.#o.config,
          random: this.#o.random,
        });
      });
    } catch (error) {
      // Nothing was claimed; the rows keep their retry times.
      this.#o.report(error);
      return 'failed';
    }
    if (claimed === undefined) return 'idle';
    if (claimed.events.length > 0) {
      try {
        this.#o.published(claimed.events);
      } catch (error) {
        this.#o.report(error);
      }
    }
    return this.#send(runId, claimed);
  }

  /**
   * Hands the claimed items to the transport in order. If a send throws and the connection is
   * gone, every item from that one on gets its claim back and the run is left idle until it
   * reconnects. If the connection is still there, the failing item keeps its claim, so its
   * attempt counts toward a stall, and only the items after it are given back to go out on the
   * next pass. A client following the gap rules still cannot apply those later items until the
   * failing one is resolved (#13's gap fetch), but the run stalls visibly, with events, instead
   * of blocking silently. The transport should throw only when the connection is gone (ports.ts).
   */
  #send(runId: string, claimed: ClaimResult): PassOutcome {
    for (const [index, delivery] of claimed.deliveries.entries()) {
      try {
        this.#o.transport.send(delivery);
      } catch (error) {
        const live = this.#o.transport.connection(runId) !== undefined;
        if (live) this.#o.report(error);
        const unsent = claimed.claims.slice(live ? index + 1 : index);
        this.#write(() => unclaim(this.#o.storage.sql, unsent));
        return live ? 'served' : 'idle';
      }
    }
    return 'served';
  }

  #connected(): readonly string[] {
    try {
      return this.#o.transport.connectedRuns();
    } catch (error) {
      this.#o.report(error);
      return [];
    }
  }

  #write<T>(fn: () => T): T | undefined {
    try {
      return this.#o.storage.transactionSync(fn);
    } catch (error) {
      this.#o.report(error);
      return undefined;
    }
  }
}
