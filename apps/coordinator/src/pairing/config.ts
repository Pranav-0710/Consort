// Pairing timing and bounds (#21). PROVISIONAL: #69 sets the real values from measurements.

export interface PairingConfig {
  /** How long a device code and its user code stay usable, decision and claim included. */
  readonly codeLifetimeMs: number;
  /** How often the adapter may poll. */
  readonly pollIntervalSeconds: number;
  /** Undecided, unexpired requests one project holds at once. More are refused. */
  readonly maxPending: number;
  /**
   * The same, for one client network, so one client can't hold every slot. People behind one
   * shared address share it.
   */
  readonly maxPendingPerClient: number;
}

export const DEFAULT_PAIRING_CONFIG: PairingConfig = {
  codeLifetimeMs: 10 * 60 * 1000,
  pollIntervalSeconds: 5,
  maxPending: 20,
  maxPendingPerClient: 5,
};
