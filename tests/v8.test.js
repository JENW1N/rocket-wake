// tests/v8.test.js — V8 accounts: SQLite store, lifetime stats, wallet,
// inventory, Google identities, and shop lock gating.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountStore } from '../server/net/accounts.js';
import { SHOP, itemIdFor, lockedIndex } from '../shared/shop.js';

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-v8-'));
  return path.join(dir, 'test.db');
}

describe('V8 SQLite account store', () => {
  it('persists accounts across store reopen (register → reload)', async () => {
    const dbPath = tmpDb();
    const a = new AccountStore({ filePath: null, dbPath });
    const res = await a.register('Skipper', 'hunter2');
    expect(res.ok).toBe(true);
    a.creditMatch(res.account, { matches: 1, wins: 1, goals: 3, doubloons: 250 });

    const b = new AccountStore({ filePath: null, dbPath });
    const rec = b.byKey('skipper');
    expect(rec).toBeTruthy();
    expect(rec.stats.matches).toBe(1);
    expect(rec.stats.goals).toBe(3);
    expect(rec.wallet).toBe(250);
    const signIn = await b.signIn('Skipper', 'hunter2');
    expect(signIn.ok).toBe(true);
  });

  it('migrates a legacy accounts.json once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-v8m-'));
    const jsonPath = path.join(dir, 'accounts.json');
    const legacy = new AccountStore({ filePath: null, dbPath: null });
    const r = await legacy.register('OldSalt', 'password');
    expect(r.ok).toBe(true);
    fs.writeFileSync(jsonPath, JSON.stringify({
      version: 1, accounts: { oldsalt: legacy.byKey('oldsalt') }
    }));

    const store = new AccountStore({ filePath: jsonPath, dbPath: path.join(dir, 'rw.db') });
    expect(store.byKey('oldsalt')).toBeTruthy();
    expect(fs.existsSync(jsonPath)).toBe(false);              // renamed aside
    expect(fs.existsSync(`${jsonPath}.migrated`)).toBe(true);
    const signIn = await store.signIn('OldSalt', 'password'); // hash survived
    expect(signIn.ok).toBe(true);
  });

  it('google sign-in finds-or-creates on sub and dedupes display names', () => {
    const store = new AccountStore({ filePath: null, dbPath: null });
    const a = store.googleSignIn('sub-123', 'John');
    expect(a.ok).toBe(true);
    expect(a.created).toBe(true);
    expect(a.account.name).toBe('John');
    expect(a.account.salt).toBeNull();          // no password path
    const again = store.googleSignIn('sub-123', 'Whatever');
    expect(again.created).toBe(false);
    expect(again.account).toBe(a.account);      // same identity
    const b = store.googleSignIn('sub-456', 'John');
    expect(b.account.name).toBe('John 2');      // deduped
    expect(store.profileOf(b.account).google).toBe(true);
  });

  it('buyItem is wallet-gated, idempotent, and inventory-backed', () => {
    const store = new AccountStore({ filePath: null, dbPath: null });
    const { account } = store.googleSignIn('sub-1', 'Buyer');
    const itemId = itemIdFor('accent', 12);
    const price = SHOP.items[itemId].price;

    expect(store.buyItem(account, itemId).ok).toBe(false);            // broke
    store.creditMatch(account, { doubloons: price + 100 });
    const buy = store.buyItem(account, itemId);
    expect(buy.ok).toBe(true);
    expect(buy.wallet).toBe(100);
    expect(buy.inventory).toContain(itemId);
    expect(store.buyItem(account, itemId).ok).toBe(false);            // already owned
    expect(store.buyItem(account, 'accent:999').ok).toBe(false);      // no such item
  });
});

describe('V8 shop lock gating', () => {
  it('free baseline never locks; premium locks unless owned', () => {
    expect(lockedIndex('accent', 0, [])).toBe(false);
    expect(lockedIndex('accent', 11, [])).toBe(false);
    expect(lockedIndex('accent', 12, [])).toBe(true);
    expect(lockedIndex('accent', 12, [itemIdFor('accent', 12)])).toBe(false);
    expect(lockedIndex('trail', 13, [])).toBe(true);
    expect(lockedIndex('pennant', 9, [itemIdFor('pennant', 9)])).toBe(false);
    expect(lockedIndex('explosion', 2, [])).toBe(false); // no premium explosions yet
  });
});
