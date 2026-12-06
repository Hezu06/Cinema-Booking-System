import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { build } from 'esbuild';

// Compile the Vite module with an empty build-time environment for Node tests.
const directory = await mkdtemp(join(tmpdir(), 'checkout-resume-'));
const output = join(directory, 'checkout-state.mjs');
await build({
  stdin: {
    contents: `export * from './client/src/booking/checkout-state.ts';
      export { api } from './client/src/api/client.ts';
      export { BookingService } from './src/business/services/booking.service.ts';`,
    resolveDir: new URL('..', import.meta.url).pathname,
  },
  outfile: output, bundle: true, platform: 'node', format: 'esm',
  define: { 'import.meta.env': '{}' },
});
const storage = new Map();
globalThis.localStorage = { getItem: () => 'test-token' };
globalThis.sessionStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: (key) => storage.delete(key),
};
const { loadCheckout, checkoutStatus, saveCheckoutDraft, api, BookingService } = await import(pathToFileURL(output).href);
after(async () => {
  delete globalThis.localStorage;
  delete globalThis.sessionStorage;
  await rm(directory, { recursive: true, force: true });
});

const showtime = { id: 'showtime', startTime: new Date(Date.now() + 60_000).toISOString() };
const deadline = new Date(Date.now() + 600_000).toISOString();
const seat = {
  id: 'seat', showtimeId: showtime.id, status: 'HELD',
  heldByUserId: 'user', reservationId: 'reservation',
  price: 100, holdExpiresAt: new Date(Date.now() + 720_000).toISOString(),
};
const booking = {
  id: 'booking', userId: 'user', showtimeId: showtime.id,
  reservationId: 'reservation', status: 'PENDING', expiresAt: deadline,
  totalAmount: 100, payments: [{ status: 'PENDING', reviewRequired: false }],
};

function mockServer(t, activeBooking, seats = [seat], failurePath) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = String(url);
    requests.push({ path, method: options?.method ?? 'GET' });
    const data = path.includes('active-checkout') ? activeBooking
      : path.endsWith('/seats') ? seats : showtime;
    return new Response(JSON.stringify({ success: !path.includes(failurePath ?? '\0'), data }), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
  // Recovery must work without any browser storage or React navigation state.
  return requests;
}

test('Go back or refresh recovers the same pending booking without creating another hold', async (t) => {
  const requests = mockServer(t, booking);
  const state = await loadCheckout(showtime.id, 'user');
  assert.equal(state.booking.id, booking.id);
  assert.equal(state.draft.pendingBookingId, booking.id);
  assert.equal(state.draft.reservationId, 'reservation');
  assert.deepEqual(state.draft.selectedSeatIds, ['seat']);
  assert.ok(requests.every((request) => request.method === 'GET'));
});

test('checkout deadline excludes the two-minute protection extension', async (t) => {
  mockServer(t, booking);
  const state = await loadCheckout(showtime.id, 'user');
  assert.equal(state.draft.holdExpiresAt, deadline);
  assert.notEqual(state.draft.holdExpiresAt, seat.holdExpiresAt);
});

test('plain holds recover with their original deadline', async (t) => {
  mockServer(t, null);
  const state = await loadCheckout(showtime.id, 'user');
  assert.equal(state.booking, null);
  assert.equal(state.draft.holdExpiresAt, seat.holdExpiresAt);
  assert.equal(state.draft.pendingBookingId, undefined);
});

test('expired plain holds and other users holds cannot be resumed', async (t) => {
  mockServer(t, null, [
    { ...seat, holdExpiresAt: new Date(0).toISOString() },
    { ...seat, id: 'other-seat', heldByUserId: 'other-user' },
  ]);
  assert.equal((await loadCheckout(showtime.id, 'user')).draft, null);
});

test('pending payment remains visible after deadline but further payment is disabled', () => {
  const state = checkoutStatus({ ...booking, expiresAt: new Date(0).toISOString() });
  assert.equal(state.pendingPayment, true);
  assert.equal(state.canPay, false);
});

test('manual review disables payment before the deadline', () => {
  const state = checkoutStatus({
    ...booking, payments: [{ status: 'PENDING', reviewRequired: true }],
  });
  assert.equal(state.reviewRequired, true);
  assert.equal(state.canPay, false);
});

test('unresolved booking survives protection expiry and remains available for status checks', async (t) => {
  const expiredBooking = { ...booking, expiresAt: new Date(0).toISOString() };
  mockServer(t, expiredBooking, [{ ...seat, holdExpiresAt: new Date(0).toISOString() }]);
  const state = await loadCheckout(showtime.id, 'user');
  assert.equal(state.draft.pendingBookingId, booking.id);
  assert.equal(checkoutStatus(state.booking).canPay, false);
});

test('failed recovery surfaces an error instead of permitting a new hold', async (t) => {
  mockServer(t, null, [seat], 'active-checkout');
  await assert.rejects(loadCheckout(showtime.id, 'user'), /Không thể kiểm tra/);
});

test('draft persistence retains booking identity through navigation', () => {
  const draft = { pendingBookingId: 'booking', reservationId: 'reservation' };
  saveCheckoutDraft(draft);
  assert.equal(storage.get('ticketor_pending_booking_id'), 'booking');
  assert.equal(JSON.parse(storage.get('ticketor_booking_draft')).reservationId, 'reservation');
});

test('resuming checkout reuses the persisted idempotency key and booking id', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls.push(options);
    return new Response(JSON.stringify({
      success: true, data: { paymentUrl: 'https://example.invalid/existing-checkout' },
    }), { headers: { 'Content-Type': 'application/json' } });
  });
  await api.createVnpayPayment('booking');
  await api.createVnpayPayment('booking');
  assert.equal(calls[0].headers['Idempotency-Key'], calls[1].headers['Idempotency-Key']);
  assert.ok(calls[0].headers['Idempotency-Key']);
  assert.deepEqual(JSON.parse(calls[1].body), { bookingId: 'booking' });
});

test('active checkout lookup scopes recovery to the authenticated user and showtime', async () => {
  let filters;
  const service = new BookingService({
    findAll: async (query) => { filters = query; return [booking]; },
  });
  assert.equal((await service.getActiveCheckout('user', showtime.id)).id, 'booking');
  assert.deepEqual(filters, { userId: 'user', showtimeId: showtime.id, status: 'PENDING' });
});
