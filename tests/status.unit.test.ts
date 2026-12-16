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

  it('ignores the same status again', () => {
    expect(shouldApplyStatus({ currentStatus: 'succeeded', currentAt: 100, incomingStatus: 'succeeded', incomingAt: 100 })).toBe(false);
  });
});

it('labels statuses for the booking page', () => {
  expect(statusLabel('requires_capture')).toBe('Deposit held');
  expect(statusLabel('something_new')).toBe('Payment pending');
});
