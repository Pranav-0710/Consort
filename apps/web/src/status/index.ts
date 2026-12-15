// The status language module: the one place that turns recorded facts into words.
export { CAPABILITY_STATE_TEXT, EXTRA_LABELS, SPEC_LABELS, type StatusText } from './copy';
export {
  describeAttention,
  describeConnection,
  describeQuestion,
  describeReconciliation,
  describeRunFacts,
  describeUncertainEffects,
  FACT_TITLES,
  FACTS,
  formatBundle,
  isConnectionLive,
  isTransportCurrent,
  nextObservationExpiry,
  sameBundle,
  verificationText,
  type Detail,
  type FactKey,
  type FactRow,
} from './facts';
