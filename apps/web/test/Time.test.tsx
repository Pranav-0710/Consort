import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Time } from '../src/components/Resource';

describe('Time', () => {
  it('formats a valid time in UTC', () => {
    const { container } = render(<Time iso="2026-11-12T10:30:00Z" />);
    expect(container.textContent).toBe('12 Nov 2026, 10:30 UTC');
  });

  it('shows an invalid time as it was given instead of throwing', () => {
    const { container } = render(<Time iso="not-a-time" />);
    expect(container.textContent).toBe('not-a-time');
  });
});
