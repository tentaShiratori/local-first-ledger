import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type StoredEntry = {
  seq: number;
  bytes: Uint8Array;
};

/**
 * ドキュメント ID ごとの opaque 更新バイト列の追記ログ。
 * Yjs を import しない。中身をデコードしない。
 */
export type UpdateLogStore = {
  append(docId: string, bytes: Uint8Array): Promise<number>;
  readFrom(docId: string, fromSeq: number): Promise<StoredEntry[]>;
  headSeq(docId: string): Promise<number>;
  close(): Promise<void>;
};

const DOC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RELAY_SQLITE_FILE = "relay.sqlite";

export function assertSafeDocId(docId: string): void {
  if (!DOC_ID_PATTERN.test(docId)) {
    throw new Error(`unsafe docId: ${docId}`);
  }
}

function asNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`corrupt update log: invalid ${label}`);
  }
  return value;
}

function asBlobBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value.slice();
  }
  throw new Error("corrupt update log: bytes is not a blob");
}

function readIntColumn(row: Record<string, unknown> | undefined, key: string): number {
  if (row === undefined) {
    throw new Error(`corrupt update log: missing ${key}`);
  }
  return asNonNegativeInt(row[key], key);
}

export function createMemoryUpdateLogStore(): UpdateLogStore {
  const logs = new Map<string, Uint8Array[]>();
  let closed = false;

  const ensureOpen = (): void => {
    if (closed) {
      throw new Error("update log store is closed");
    }
  };

  return {
    async append(docId, bytes) {
      ensureOpen();
      assertSafeDocId(docId);
      const list = logs.get(docId) ?? [];
      const seq = list.length;
      list.push(bytes.slice());
      logs.set(docId, list);
      return seq;
    },
    async readFrom(docId, fromSeq) {
      ensureOpen();
      assertSafeDocId(docId);
      const list = logs.get(docId) ?? [];
      const out: StoredEntry[] = [];
      for (let seq = fromSeq; seq < list.length; seq += 1) {
        const bytes = list[seq];
        if (bytes === undefined) {
          continue;
        }
        out.push({ seq, bytes: bytes.slice() });
      }
      return out;
    },
    async headSeq(docId) {
      ensureOpen();
      assertSafeDocId(docId);
      return logs.get(docId)?.length ?? 0;
    },
    async close() {
      closed = true;
      logs.clear();
    },
  };
}

/**
 * SQLite（WAL）ストア。`{dataDir}/relay.sqlite` に `(doc_id, seq, bytes)` を保存する。
 * seq はドキュメント ID ごとに 0 始まりの連番。
 */
export function createSqliteUpdateLogStore(dataDir: string): UpdateLogStore {
  mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, RELAY_SQLITE_FILE);
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS updates (
      doc_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (doc_id, seq)
    );
  `);

  const nextSeqStmt = db.prepare(
    "SELECT COALESCE(MAX(seq), -1) + 1 AS next_seq FROM updates WHERE doc_id = ?",
  );
  const insertStmt = db.prepare("INSERT INTO updates (doc_id, seq, bytes) VALUES (?, ?, ?)");
  const readFromStmt = db.prepare(
    "SELECT seq, bytes FROM updates WHERE doc_id = ? AND seq >= ? ORDER BY seq ASC",
  );
  const headSeqStmt = db.prepare(
    "SELECT COALESCE(MAX(seq), -1) + 1 AS head_seq FROM updates WHERE doc_id = ?",
  );

  let closed = false;

  const ensureOpen = (): void => {
    if (closed) {
      throw new Error("update log store is closed");
    }
  };

  return {
    async append(docId, bytes) {
      ensureOpen();
      assertSafeDocId(docId);
      const copy = bytes.slice();
      db.exec("BEGIN IMMEDIATE");
      try {
        const seq = readIntColumn(nextSeqStmt.get(docId), "next_seq");
        insertStmt.run(docId, seq, copy);
        db.exec("COMMIT");
        return seq;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    async readFrom(docId, fromSeq) {
      ensureOpen();
      assertSafeDocId(docId);
      const rows = readFromStmt.all(docId, fromSeq);
      return rows.map((row) => ({
        seq: asNonNegativeInt(row.seq, "seq"),
        bytes: asBlobBytes(row.bytes),
      }));
    },
    async headSeq(docId) {
      ensureOpen();
      assertSafeDocId(docId);
      return readIntColumn(headSeqStmt.get(docId), "head_seq");
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      db.close();
    },
  };
}
