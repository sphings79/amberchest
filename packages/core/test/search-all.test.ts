import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ArchiveDatabase } from '../src/db/database.js';
import { searchAllMessages, searchMessages } from '../src/search/search.js';
import type { RemoteFolder } from '../src/types.js';

const COUNT = 1234;

function seed(): ArchiveDatabase {
  const db = new ArchiveDatabase(join(mkdtempSync(join(tmpdir(), 'ma-search-all-')), 'archive.db'));
  const folder: RemoteFolder = {
    path: 'INBOX',
    name: 'INBOX',
    delimiter: '/',
    specialUse: '\\Inbox',
    noSelect: false,
    messageCount: null,
    sizeBytes: null,
  };
  const inbox = db.upsertFolder('acc-1', folder, 'INBOX');
  for (let uid = 1; uid <= COUNT; uid += 1) {
    db.insertMessage({
      accountId: 'acc-1',
      folderId: inbox.id,
      uid,
      uidvalidity: 1,
      messageId: `<${uid}@x>`,
      fingerprint: `fp-${uid}`,
      // One date for all of them: the order within it must still be stable.
      internalDate: '2024-01-15T10:00:00.000Z',
      size: 100,
      subject: `Mail ${uid}`,
      fromAddr: 'a@example.com',
      toAddr: 'me@example.com',
      flags: [],
      fileName: `${uid}.eml`,
    });
  }
  return db;
}

describe('searchAllMessages', () => {
  it('returns every match, where one search call stops at 500', () => {
    const db = seed();
    const page = searchMessages(db, { query: '', accountId: 'acc-1', limit: 100_000 });
    expect(page.hits).toHaveLength(500);
    expect(page.total).toBe(COUNT);

    const all = searchAllMessages(db, { query: '', accountId: 'acc-1' });
    expect(all).toHaveLength(COUNT);
    // No message twice, none missing, although all share one date.
    expect(new Set(all.map((hit) => hit.messageId)).size).toBe(COUNT);
  });

  it('stops at the ceiling it is given', () => {
    const db = seed();
    expect(searchAllMessages(db, { query: '', accountId: 'acc-1' }, 750)).toHaveLength(750);
  });

  it('keeps the pages of one search apart when the sort has ties', () => {
    const db = seed();
    const first = searchMessages(db, { query: '', accountId: 'acc-1', limit: 500, offset: 0, sort: 'size-desc' });
    const second = searchMessages(db, { query: '', accountId: 'acc-1', limit: 500, offset: 500, sort: 'size-desc' });
    const ids = new Set([...first.hits, ...second.hits].map((hit) => hit.messageId));
    expect(ids.size).toBe(1000);
  });
});
