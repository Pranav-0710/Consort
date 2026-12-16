import { Component, type ErrorInfo, type ReactNode } from 'react';

import { EXTRA_LABELS } from '../status';
import { StatusLabel } from './StatusLabel';

interface State {
  readonly failed: boolean;
}

/**
 * Keeps one screen's rendering failure inside that screen: the shell and navigation stay usable
 * and the screen says it could not be shown, instead of the whole app going blank.
 */
export class ScreenErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('screen failed to render', error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const status = EXTRA_LABELS.readFailed;
    return (
      <div role="status" className="notice">
        <StatusLabel status={status} tone="attention" />
        <p>{status.nextAction}</p>
      </div>
    );
  }
}
