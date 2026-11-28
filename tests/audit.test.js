import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extendStreak } from '../public/rewards.js';
import { review, retrievability } from '../public/fsrs.js';
import { parsePaste } from '../public/paste.js';
import { addDays, diffDays } from '../public/stats.js';

const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);

test('extendStreak ignores negative day gaps (westward timezone / clock skew)', () => {
  const st = { streak: 5, lastDay: '2026-11-29', freezes: 0, xp: 100, wager: null };
  const ev = extendStreak(st, '2026-11-28', daysBetween);
  assert.deepEqual(ev, []);
  assert.equal(st.streak, 5);
  assert.equal(st.freezes, 0);
  assert.equal(st.lastDay, '2026-11-29');
});

test('FSRS retrievability and review stay bounded under clock skew and extreme repetition', () => {
  assert.equal(retrievability(-5, 0.5), 1);
  assert.ok(Number.isFinite(retrievability(10, 0)));
  let card = {};
  const now = 1_700_000_000_000;
  // Repeated same-day Easy reviews clamp stability instead of overflowing.
  for (let i = 0; i < 60; i++) card = review(card, 4, now + i * 1000);
  assert.ok(Number.isFinite(card.s) && card.s <= 36500);
  // Repeated Again lapses keep stability above floor and finite.
  for (let i = 0; i < 60; i++) card = review(card, 1, now + 60_000 + i * 1000);
  assert.ok(Number.isFinite(card.s) && card.s >= 0.01);
  // Clock moving backwards produces valid finite state.
  const skewed = review(card, 3, now - 86_400_000);
  assert.ok(Number.isFinite(skewed.s) && skewed.s >= 0.01);
});

test('parsePaste preserves semicolons inside explanation field', () => {
  const r = parsePaste('What is X?;Y;Topic;Reason 1; reason 2; reason 3');
  assert.equal(r.errors.length, 0);
  assert.equal(r.cards.length, 1);
  assert.equal(r.cards[0].explanation, 'Reason 1; reason 2; reason 3');
});

test('stats addDays and diffDays stay on local midnight across an entire year (including DST)', () => {
  let d = addDays(new Date(2026, 0, 1, 12, 0, 0).getTime(), 0);
  for (let i = 1; i <= 366; i++) {
    const next = addDays(d, 1);
    assert.equal(new Date(next).getHours(), 0);
    assert.equal(diffDays(d, next), 1);
    d = next;
  }
});
