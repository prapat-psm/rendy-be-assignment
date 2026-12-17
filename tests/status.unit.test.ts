import { describe, expect, it } from 'vitest';
import { shouldApplyStatus, statusLabel } from '../src/modules/payment/status';

describe('shouldApplyStatus', () => {
  it('applies the first status', () => {
    expect(shouldApplyStatus({ currentStatus: null, currentAt: null, incomingStatus: 'processing', incomingAt: 100 })).toBe(true);
  });

  it('applies a newer status', () => {
    expect(shouldApplyStatus({ currentStatus: 'processing', currentAt: 100, incomingStatus: 'succeeded', incomingAt: 101 })).toBe(true);
  });

  it('ignores an older event that arrives late', () => {
    expect(shouldApplyStatus({ currentStatus: 'requires_capture', currentAt: 101, incomingStatus: 'processing', incomingAt: 100 })).toBe(false);
  });

  it('never leaves a terminal status', () => {
    expect(shouldApplyStatus({ currentStatus: 'canceled', currentAt: 100, incomingStatus: 'requires_capture', incomingAt: 200 })).toBe(false);
  });

  it('within the same second, keeps the status that is further along', () => {
    // BE-1: created, processing and requires_capture of one checkout share a whole-second `created`.
    expect(shouldApplyStatus({ currentStatus: 'requires_capture', currentAt: 100, incomingStatus: 'processing', incomingAt: 100 })).toBe(false);
    expect(shouldApplyStatus({ currentStatus: 'requires_capture', currentAt: 100, incomingStatus: 'requires_payment_method', incomingAt: 100 })).toBe(false);
    expect(shouldApplyStatus({ currentStatus: 'processing', currentAt: 100, incomingStatus: 'requires_capture', incomingAt: 100 })).toBe(true);
    expect(shouldApplyStatus({ currentStatus: 'processing', currentAt: 100, incomingStatus: 'succeeded', incomingAt: 100 })).toBe(true);
  });

  it('a later second still wins, even if it moves the status back', () => {
    expect(shouldApplyStatus({ currentStatus: 'processing', currentAt: 100, incomingStatus: 'requires_payment_method', incomingAt: 101 })).toBe(true);
  });

  it("in the same second, a status read from the provider wins over a webhook's, even backwards", () => {
    expect(shouldApplyStatus({ currentStatus: 'processing', currentAt: 100, incomingStatus: 'requires_payment_method', incomingAt: 100, source: 'provider_read' })).toBe(true);
    expect(shouldApplyStatus({ currentStatus: 'processing', currentAt: 100, incomingStatus: 'requires_payment_method', incomingAt: 99, source: 'provider_read' })).toBe(false);
    expect(shouldApplyStatus({ currentStatus: 'canceled', currentAt: 100, incomingStatus: 'requires_capture', incomingAt: 100, source: 'provider_read' })).toBe(false);
  });

  it('a same-second decline arriving by webhook is not applied (accepted trade-off; the provider read before settle/cancel fixes it)', () => {
    expect(shouldApplyStatus({ currentStatus: 'processing', currentAt: 100, incomingStatus: 'requires_payment_method', incomingAt: 100 })).toBe(false);
  });

  it('unknown statuses: in the same second a known status wins, an unknown one never does', () => {
    expect(shouldApplyStatus({ currentStatus: 'something_new', currentAt: 100, incomingStatus: 'processing', incomingAt: 100 })).toBe(true);
    expect(shouldApplyStatus({ currentStatus: 'processing', currentAt: 100, incomingStatus: 'something_new', incomingAt: 100 })).toBe(false);
    expect(shouldApplyStatus({ currentStatus: 'something_new', currentAt: 100, incomingStatus: 'something_else', incomingAt: 100 })).toBe(false);
    expect(shouldApplyStatus({ currentStatus: 'processing', currentAt: 100, incomingStatus: 'something_new', incomingAt: 101 })).toBe(true);
  });

  it('ignores the same status again', () => {
    expect(shouldApplyStatus({ currentStatus: 'succeeded', currentAt: 100, incomingStatus: 'succeeded', incomingAt: 100 })).toBe(false);
  });
});

it('labels statuses for the booking page', () => {
  expect(statusLabel('requires_capture')).toBe('Deposit held');
  expect(statusLabel('something_new')).toBe('Payment pending');
});
