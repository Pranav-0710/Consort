import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { StatusFacts } from '../src/components/StatusFacts';
import { describeRunFacts, FACT_TITLES, FACTS, SPEC_LABELS } from '../src/status';
import { bundle, runStatus, runView } from './support';

function renderFacts() {
  const status = runStatus({
    acknowledgement: { state: 'pending' },
    delivery: { queued: 1, adapter_received: 1, context_supplied: 1 },
  });
  return render(<StatusFacts caption="Test run" rows={describeRunFacts(runView(status), bundle(2))} />);
}

describe('StatusFacts', () => {
  it('shows one row per fact and no summary row', () => {
    renderFacts();
    const table = screen.getByRole('table', { name: 'Test run' });
    const rowHeaders = within(table)
      .getAllByRole('rowheader')
      .map((h) => h.textContent);
    expect(rowHeaders).toEqual(FACTS.map((f) => FACT_TITLES[f]));
  });

  it('keeps versions and IDs behind a disclosure, out of the labels', () => {
    renderFacts();
    const ack = screen.getByRole('rowheader', { name: 'Acknowledgement' }).closest('tr');
    expect(ack).not.toBeNull();
    const row = within(ack as HTMLElement);
    const summary = row.getByText('Versions and IDs');
    expect(summary.closest('details')?.open).toBe(false);
    expect(row.getByRole('button').textContent).toBe(SPEC_LABELS.contextSuppliedResponsePending.label);
    expect(row.getByRole('button').textContent).not.toMatch(/ctr_|v\d/);
  });

  it('explains each label on hover and on focus', async () => {
    const user = userEvent.setup();
    renderFacts();
    const meaning = SPEC_LABELS.contextSuppliedResponsePending.meaning;
    const trigger = screen.getByRole('button', { name: SPEC_LABELS.contextSuppliedResponsePending.label });

    // The meaning is the accessible description even before anything is shown.
    const tip = document.getElementById(trigger.getAttribute('aria-describedby') ?? '');
    expect(tip?.textContent).toBe(meaning);
    expect(tip?.hidden).toBe(true);

    await user.hover(trigger);
    expect(tip?.hidden).toBe(false);
    await user.unhover(trigger);
    expect(tip?.hidden).toBe(true);

    await user.tab();
    // Tab order starts at the first label; move until this trigger has focus.
    while (document.activeElement !== trigger) await user.tab();
    expect(tip?.hidden).toBe(false);
    await user.keyboard('{Escape}');
    expect(tip?.hidden).toBe(true);
  });
});
