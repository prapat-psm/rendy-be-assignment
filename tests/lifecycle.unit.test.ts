import { describe, expect, it } from 'vitest';
import { availableActions, bookingPhase } from '../src/modules/booking/lifecycle';

describe('bookingPhase', () => {
  it('follows a booking through its life', () => {
    expect(bookingPhase(['request'])).toBe('requested');
    expect(bookingPhase(['request', 'accept'])).toBe('accepted');
    expect(bookingPhase(['request', 'accept', 'handover'])).toBe('in_rental');
    expect(bookingPhase(['request', 'accept', 'handover', 'return_confirmed'])).toBe('returned');
    expect(bookingPhase(['request', 'accept', 'handover', 'return_confirmed', 'settle'])).toBe('settled');
  });

  it('ignores notes', () => {
    expect(bookingPhase(['request', 'note', 'accept', 'note'])).toBe('accepted');
  });

  it('reads the endings', () => {
    expect(bookingPhase(['request', 'decline'])).toBe('declined');
    expect(bookingPhase(['request', 'accept', 'cancel'])).toBe('cancelled');
  });
});

describe('availableActions', () => {
  it('offers the lender a decision on a request', () => {
    expect(availableActions('requested', 'LENDER')).toEqual(['accept', 'decline', 'cancel', 'note']);
    expect(availableActions('requested', 'RENTER')).toEqual(['cancel', 'note']);
  });

  it('offers only notes once a booking has ended', () => {
    expect(availableActions('cancelled', 'LENDER')).toEqual(['note']);
    expect(availableActions('settled', 'RENTER')).toEqual(['note']);
  });
});
