// 本地缓存库：页面正文与查询结果，node:sqlite 持久化；懒打开，不可用时整体降级。
import fs from 'node:fs';
import path from 'node:path';

let sqlite = null;
let sqliteLoadError = null;
try {
  sqlite = await import('node:sqlite');
} catch (error) {
  sqliteLoadError = error;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS pages (
    url_hash TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    final_url TEXT,
    title TEXT,
    text TEXT,
    text_hash TEXT,
    etag TEXT,
    last_modified TEXT,
    status INTEGER,
    content_type TEXT,
    published_at TEXT,
    empty INTEGER,
    parse_limited INTEGER,
    fetched_at INTEGER NOT NULL,
    bytes INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS pages_fetched_at ON pages(fetched_at)',
  `CREATE TABLE IF NOT EXISTS queries (
    key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS queries_created_at ON queries(created_at)',
];

// FTS5 是可选增强：没编进二进制时自动跳过，不影响主路径。
const FTS_SCHEMA = [
  `CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
    title, text, content='pages', content_rowid='rowid', tokenize='unicode61'
  )`,
  `CREATE TRIGGER IF NOT EXISTS pages_ai AFTER INSERT ON pages BEGIN
    INSERT INTO pages_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
  END`,
  `CREATE TRIGGER IF NOT EXISTS pages_ad AFTER DELETE ON pages BEGIN
    INSERT INTO pages_fts(pages_fts, rowid, title, text) VALUES('delete', old.rowid, old.title, old.text);
  END`,
  `CREATE TRIGGER IF NOT EXISTS pages_au AFTER UPDATE ON pages BEGIN
    INSERT INTO pages_fts(pages_fts, rowid, title, text) VALUES('delete', old.rowid, old.title, old.text);
    INSERT INTO pages_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
  END`,
];

function toBooleanInt(value) {
  return value === true ? 1 : 0;
}

/**
 * 逻辑占用：按 pages.bytes 与 queries.payload 字节数求和。
 * 不用 statSync 或 PRAGMA page_count：WAL 模式下主库文件大小与页数都会滞后，判断会失真。
 */
function logicalSize(conn) {
  try {
    const pages = conn.prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes FROM pages').get();
    const queries = conn.prepare('SELECT COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS bytes FROM queries').get();
    return Number(pages?.bytes ?? 0) + Number(queries?.bytes ?? 0);
  } catch {
    return 0;
  }
}

/**
 * 创建缓存。生命周期内复用同一个连接；第一次真正用到时才建库建表，
 * 这样只跑协议测试或只用 fetch 失败路径时不会在仓库里留下 data/cache.db。
 */
export function createCache({ config, logger = () => {}, now = () => Date.now() } = {}) {
  const enabled = Boolean(config?.cacheEnabled) && sqlite !== null;
  const dbPath = String(config?.cacheDb ?? '');
  const ttlMs = Number(config?.cacheTtlMs) || 0;
  const queryTtlMs = Number(config?.queryCacheTtlMs) || 0;
  const maxBytes = Number(config?.cacheMaxBytes) || 0;
  let db = null;
  let openFailed = false;
  let ftsAvailable = false;

  function open() {
    if (db !== null || !enabled || openFailed) return db;
    if (dbPath === '') {
      openFailed = true;
      return null;
    }
    try {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      db = new sqlite.DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
      for (const statement of SCHEMA) db.exec(statement);
      try {
        for (const statement of FTS_SCHEMA) db.exec(statement);
        ftsAvailable = true;
      } catch (error) {
        logger(`[cache] FTS5 不可用，跳过全文索引：${error?.message ?? error}`);
      }
      return db;
    } catch (error) {
      openFailed = true;
      logger(`[cache] 打开失败，缓存降级：${error?.message ?? error}`);
      return null;
    }
  }

  function getPage(urlHash) {
    const conn = open();
    if (!conn) return null;
    try {
      const row = conn.prepare('SELECT * FROM pages WHERE url_hash = ?').get(urlHash);
      if (!row) return null;
      return {
        urlHash: row.url_hash,
        url: row.url,
        finalUrl: row.final_url,
        title: row.title,
        text: row.text ?? '',
        textHash: row.text_hash,
        etag: row.etag,
        lastModified: row.last_modified,
        status: row.status,
        contentType: row.content_type,
        publishedAt: row.published_at,
        empty: row.empty === 1,
        parseLimited: row.parse_limited === 1,
        fetchedAt: row.fetched_at,
        bytes: row.bytes,
      };
    } catch (error) {
      logger(`[cache] 读页面失败：${error?.message ?? error}`);
      return null;
    }
  }

  function putPage(record) {
    const conn = open();
    if (!conn) return false;
    const text = String(record.text ?? '');
    const fetchedAt = Number(record.fetchedAt) || now();
    try {
      conn.prepare(`INSERT INTO pages (
        url_hash, url, final_url, title, text, text_hash, etag, last_modified,
        status, content_type, published_at, empty, parse_limited, fetched_at, bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url_hash) DO UPDATE SET
        url = excluded.url, final_url = excluded.final_url, title = excluded.title,
        text = excluded.text, text_hash = excluded.text_hash, etag = excluded.etag,
        last_modified = excluded.last_modified, status = excluded.status,
        content_type = excluded.content_type, published_at = excluded.published_at,
        empty = excluded.empty, parse_limited = excluded.parse_limited,
        fetched_at = excluded.fetched_at, bytes = excluded.bytes`).run(
        record.urlHash,
        String(record.url ?? ''),
        String(record.finalUrl ?? ''),
        String(record.title ?? ''),
        text,
        String(record.textHash ?? ''),
        record.etag ?? null,
        record.lastModified ?? null,
        Number.isSafeInteger(record.status) ? record.status : null,
        String(record.contentType ?? ''),
        record.publishedAt ?? null,
        toBooleanInt(record.empty),
        toBooleanInt(record.parseLimited),
        fetchedAt,
        Buffer.byteLength(text, 'utf8'),
      );
      return true;
    } catch (error) {
      logger(`[cache] 写页面失败：${error?.message ?? error}`);
      return false;
    }
  }

  function touch(urlHash) {
    const conn = open();
    if (!conn) return false;
    try {
      conn.prepare('UPDATE pages SET fetched_at = ? WHERE url_hash = ?').run(now(), urlHash);
      return true;
    } catch (error) {
      logger(`[cache] 续期失败：${error?.message ?? error}`);
      return false;
    }
  }

  function getQuery(key) {
    const conn = open();
    if (!conn || queryTtlMs <= 0) return null;
    try {
      const row = conn.prepare('SELECT payload, created_at FROM queries WHERE key = ?').get(key);
      if (!row) return null;
      if (now() - row.created_at >= queryTtlMs) return null;
      return { payload: JSON.parse(row.payload), createdAt: row.created_at };
    } catch (error) {
      logger(`[cache] 读查询缓存失败：${error?.message ?? error}`);
      return null;
    }
  }

  function putQuery(key, payload) {
    const conn = open();
    if (!conn || queryTtlMs <= 0) return false;
    try {
      const stamp = now();
      conn.prepare('INSERT OR REPLACE INTO queries (key, payload, created_at) VALUES (?, ?, ?)')
        .run(key, JSON.stringify(payload), stamp);
      conn.prepare('DELETE FROM queries WHERE created_at < ?').run(stamp - queryTtlMs);
      return true;
    } catch (error) {
      logger(`[cache] 写查询缓存失败：${error?.message ?? error}`);
      return false;
    }
  }

  /** 库体积超过上限时按最旧优先删到 80% 水位；只删缓存自己的数据。 */
  function prune() {
    if (maxBytes <= 0 || dbPath === '') return { pruned: 0 };
    const conn = open();
    if (!conn) return { pruned: 0 };
    let size = logicalSize(conn);
    if (size <= maxBytes) return { pruned: 0 };
    const target = Math.floor(maxBytes * 0.8);
    let pruned = 0;
    try {
      const rows = conn.prepare('SELECT url_hash FROM pages ORDER BY fetched_at ASC').all();
      for (const row of rows) {
        if (size <= target) break;
        conn.prepare('DELETE FROM pages WHERE url_hash = ?').run(row.url_hash);
        pruned += 1;
        size = logicalSize(conn);
      }
      try { conn.exec('VACUUM'); } catch { /* WAL 下 VACUUM 可能失败，不影响删除结果 */ }
    } catch (error) {
      logger(`[cache] 清理失败：${error?.message ?? error}`);
    }
    return { pruned };
  }

  function stats() {
    const conn = open();
    if (!conn) return { available: false, pages: 0, queries: 0, bytes: 0 };
    try {
      const pages = conn.prepare('SELECT COUNT(*) AS n FROM pages').get().n;
      const queries = conn.prepare('SELECT COUNT(*) AS n FROM queries').get().n;
      return { available: true, pages, queries, bytes: logicalSize(conn), fts: ftsAvailable };
    } catch {
      return { available: false, pages: 0, queries: 0, bytes: 0 };
    }
  }

  function close() {
    try { db?.close(); } catch { /* ignore */ }
    db = null;
  }

  return {
    get enabled() { return enabled; },
    get sqliteLoaded() { return sqlite !== null; },
    get sqliteError() { return sqliteLoadError ? String(sqliteLoadError.message ?? sqliteLoadError) : null; },
    dbPath,
    getPage,
    putPage,
    touch,
    getQuery,
    putQuery,
    prune,
    stats,
    close,
    get ttlMs() { return ttlMs; },
  };
}
