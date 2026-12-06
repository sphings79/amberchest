import type { ArchiveDatabase } from '../db/database.js';
import { toMatchExpression } from './query.js';

/** Which indexed columns a text query looks at. */
export type SearchField = 'all' | 'subject' | 'from' | 'to' | 'body' | 'attachments';

export type SearchSort = 'relevance' | 'date-desc' | 'date-asc' | 'size-desc' | 'size-asc';

export interface SearchOptions {
  /** Free text; empty means "everything that matches the other filters". */
  query: string;
  /** Restrict the text query to one field. */
  field?: SearchField;
  /** Restrict to one account; omitted searches across all of them. */
  accountId?: string | null;
  /** Restrict to these IMAP folder paths. */
  folders?: string[];
  /** ISO dates, inclusive. */
  dateFrom?: string | null;
  dateTo?: string | null;
  /** Substring match on the sender address. */
  from?: string | null;
  /** Substring match on the recipient address. */
  to?: string | null;
  /** Only messages without the \Seen flag. */
  unreadOnly?: boolean;
  /** Only messages carrying \Flagged. */
  flaggedOnly?: boolean;
  /** Size range in bytes. */
  minSize?: number | null;
  maxSize?: number | null;
  /** Include messages that were removed on the server. */
  includeDeleted?: boolean;
  /** Only the messages that were removed on the server; wins over includeDeleted. */
  onlyDeleted?: boolean;
  /**
   * Only messages this person sent to themselves.
   *
   * Both ends have to be one of the given addresses. Substring matching, the
   * same as the sender and recipient filters: a header carries a display name
   * around the address, and "Dennis <d@example.com>" has to match d@example.com.
   */
  sentToSelf?: string[];
  sort?: SearchSort;
  /** Only messages that have at least one exported attachment. */
  withAttachments?: boolean;
  limit?: number;
  offset?: number;
}

export interface SearchHit {
  messageId: number;
  accountId: string;
  folderPath: string;
  subject: string | null;
  fromAddr: string | null;
  toAddr: string | null;
  internalDate: string;
  size: number;
  flags: string[];
  attachmentCount: number;
  /** Highlighted excerpt of the body, or null when searching without text. */
  snippet: string | null;
  /** True when the server lost the message and only this archive still has it. */
  deletedOnServer: boolean;
}

export interface SearchResult {
  hits: SearchHit[];
  /** Total number of matches, ignoring limit and offset. */
  total: number;
  /** Set when the query was not usable as a text search. */
  textSearch: boolean;
}

interface Row {
  message_id: number;
  account_id: string;
  folder_path: string;
  subject: string | null;
  from_addr: string | null;
  to_addr: string | null;
  internal_date: string;
  size: number;
  flags: string;
  attachment_count: number;
  snippet: string | null;
  state: string;
}

/**
 * Searches the archive.
 *
 * With a text query this runs against the FTS index and orders by relevance;
 * without one it is a plain filtered listing ordered by date, so the same
 * screen can be used to browse a folder.
 */
export function searchMessages(db: ArchiveDatabase, options: SearchOptions): SearchResult {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), MAX_PAGE_SIZE);
  const offset = Math.max(options.offset ?? 0, 0);
  return searchPage(db, options, limit, offset, true);
}

/** The most hits one call of `searchMessages` returns, whatever was asked for. */
const MAX_PAGE_SIZE = 500;

/**
 * Every message a search matches, read page by page.
 *
 * For the jobs that act on a whole selection (restore, export) and must not
 * stop at the page limit of `searchMessages`: a `limit` there is silently
 * cut to 500, and a job that asked for more got 500 and never knew. `limit`
 * and `offset` of the options are ignored; `max` is the ceiling, if any.
 */
export function searchAllMessages(
  db: ArchiveDatabase,
  options: SearchOptions,
  max = Number.POSITIVE_INFINITY,
): SearchHit[] {
  const hits: SearchHit[] = [];
  while (hits.length < max) {
    const page = searchPage(db, options, Math.min(MAX_PAGE_SIZE, max - hits.length), hits.length, false);
    hits.push(...page.hits);
    if (page.hits.length === 0) break;
  }
  return hits;
}

/** One page of hits; `total` is only counted when asked for, it costs a second query. */
function searchPage(
  db: ArchiveDatabase,
  options: SearchOptions,
  limit: number,
  offset: number,
  withTotal: boolean,
): SearchResult {
  const { match, where, params } = buildFilters(options);
  const handle = db.handle;
  const countOf = (sql: string, ...args: unknown[]): number =>
    withTotal ? (handle.prepare(sql).get(...args) as { total: number }).total : 0;

  if (match) {
    const sql = `
      SELECT m.id AS message_id, m.account_id, f.path AS folder_path, m.subject, m.from_addr,
             m.to_addr, m.internal_date, m.size, m.flags, m.state,
             (SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id) AS attachment_count,
             snippet(message_fts, 3, '<mark>', '</mark>', '…', 12) AS snippet
        FROM message_fts
        JOIN messages m ON m.id = message_fts.rowid
        JOIN folders  f ON f.id = m.folder_id
       WHERE message_fts MATCH ? AND ${where.join(' AND ')}
       ORDER BY ${orderFor(options.sort ?? 'relevance', true)}
       LIMIT ? OFFSET ?`;

    const countSql = `
      SELECT COUNT(*) AS total
        FROM message_fts
        JOIN messages m ON m.id = message_fts.rowid
        JOIN folders  f ON f.id = m.folder_id
       WHERE message_fts MATCH ? AND ${where.join(' AND ')}`;

    const rows = handle.prepare(sql).all(match, ...params, limit, offset) as Row[];
    return { hits: rows.map(toHit), total: countOf(countSql, match, ...params), textSearch: true };
  }

  const sql = `
    SELECT m.id AS message_id, m.account_id, f.path AS folder_path, m.subject, m.from_addr,
           m.to_addr, m.internal_date, m.size, m.flags, m.state,
           (SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id) AS attachment_count,
           NULL AS snippet
      FROM messages m
      JOIN folders f ON f.id = m.folder_id
     WHERE ${where.join(' AND ')}
     ORDER BY ${orderFor(options.sort ?? 'date-desc', false)}
     LIMIT ? OFFSET ?`;

  const countSql = `
    SELECT COUNT(*) AS total
      FROM messages m
      JOIN folders f ON f.id = m.folder_id
     WHERE ${where.join(' AND ')}`;

  const rows = handle.prepare(sql).all(...params, limit, offset) as Row[];
  return { hits: rows.map(toHit), total: countOf(countSql, ...params), textSearch: false };
}

/**
 * The WHERE clause and match expression for a set of search options.
 *
 * One definition for the listing and for the bulk actions that act on "every
 * hit": what is counted, shown and thrown out has to be the same set.
 */
function buildFilters(options: SearchOptions): {
  match: string | null;
  where: string[];
  params: unknown[];
} {
  const match = toMatchExpression(options.query, options.field ?? 'all');
  const where: string[] = [];
  const params: unknown[] = [];

  // A discarded message is never a hit: the file behind it is gone, and
  // "include deleted" means the ones the server lost, not the ones a person
  // threw out on purpose.
  if (options.onlyDeleted) where.push("m.state = 'deleted'");
  else where.push(options.includeDeleted ? "m.state IN ('active', 'deleted')" : "m.state = 'active'");

  if (options.accountId) {
    where.push('m.account_id = ?');
    params.push(options.accountId);
  }
  if (options.folders && options.folders.length > 0) {
    where.push(`f.path IN (${options.folders.map(() => '?').join(',')})`);
    params.push(...options.folders);
  }
  if (options.dateFrom) {
    where.push('m.internal_date >= ?');
    params.push(options.dateFrom);
  }
  if (options.dateTo) {
    // Inclusive end of day.
    where.push('m.internal_date <= ?');
    params.push(`${options.dateTo}T23:59:59.999Z`);
  }
  if (options.from) {
    where.push('m.from_addr LIKE ?');
    params.push(`%${options.from}%`);
  }
  if (options.to) {
    where.push('m.to_addr LIKE ?');
    params.push(`%${options.to}%`);
  }
  if (options.unreadOnly) {
    // Flags are stored as a JSON array, so a LIKE is enough to spot one.
    where.push("m.flags NOT LIKE '%\\\\Seen%'");
  }
  if (options.flaggedOnly) {
    where.push("m.flags LIKE '%\\\\Flagged%'");
  }
  if (options.minSize && options.minSize > 0) {
    where.push('m.size >= ?');
    params.push(options.minSize);
  }
  if (options.maxSize && options.maxSize > 0) {
    where.push('m.size <= ?');
    params.push(options.maxSize);
  }
  if (options.withAttachments) {
    where.push('EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)');
  }
  if (options.sentToSelf && options.sentToSelf.length > 0) {
    const senders = options.sentToSelf.map(() => 'm.from_addr LIKE ?').join(' OR ');
    const recipients = options.sentToSelf.map(() => 'm.to_addr LIKE ?').join(' OR ');
    where.push(`(${senders}) AND (${recipients})`);
    for (const address of options.sentToSelf) params.push(`%${address}%`);
    for (const address of options.sentToSelf) params.push(`%${address}%`);
  }

  return { match, where, params };
}

export interface MessageRef {
  accountId: string;
  messageId: number;
}

/**
 * The messages a search matches, without paging, for acting on all of them.
 *
 * Ordered by id so a caller working through them in batches sees a stable
 * sequence. `total` is the full count; `refs` is capped at `limit`.
 */
export function searchMessageRefs(
  db: ArchiveDatabase,
  options: SearchOptions,
  limit: number,
): { refs: MessageRef[]; total: number } {
  const { match, where, params } = buildFilters(options);
  const from = match
    ? 'message_fts JOIN messages m ON m.id = message_fts.rowid JOIN folders f ON f.id = m.folder_id'
    : 'messages m JOIN folders f ON f.id = m.folder_id';
  const clause = (match ? 'message_fts MATCH ? AND ' : '') + where.join(' AND ');
  const args = match ? [match, ...params] : params;

  const rows = db.handle
    .prepare(
      `SELECT m.id AS message_id, m.account_id FROM ${from} WHERE ${clause} ORDER BY m.id LIMIT ?`,
    )
    .all(...args, Math.max(limit, 0)) as Array<{ message_id: number; account_id: string }>;
  const { total } = db.handle
    .prepare(`SELECT COUNT(*) AS total FROM ${from} WHERE ${clause}`)
    .get(...args) as { total: number };

  return {
    refs: rows.map((row) => ({ accountId: row.account_id, messageId: row.message_id })),
    total,
  };
}

/** SQL ordering for the chosen sort; relevance only exists with a text query. */
function orderFor(sort: SearchSort, textSearch: boolean): string {
  // The id breaks ties, so the pages of one search never overlap or skip.
  return `${orderBy(sort, textSearch)}, m.id`;
}

function orderBy(sort: SearchSort, textSearch: boolean): string {
  switch (sort) {
    case 'date-asc':
      return 'm.internal_date ASC';
    case 'date-desc':
      return 'm.internal_date DESC';
    case 'size-desc':
      return 'm.size DESC';
    case 'size-asc':
      return 'm.size ASC';
    case 'relevance':
    default:
      return textSearch ? 'bm25(message_fts, 8.0, 4.0, 2.0, 1.0, 1.0)' : 'm.internal_date DESC';
  }
}

function toHit(row: Row): SearchHit {
  return {
    messageId: row.message_id,
    accountId: row.account_id,
    folderPath: row.folder_path,
    subject: row.subject,
    fromAddr: row.from_addr,
    toAddr: row.to_addr,
    internalDate: row.internal_date,
    size: row.size,
    flags: JSON.parse(row.flags) as string[],
    attachmentCount: row.attachment_count,
    snippet: row.snippet,
    deletedOnServer: row.state === 'deleted',
  };
}
