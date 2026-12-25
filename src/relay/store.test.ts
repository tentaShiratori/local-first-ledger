import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vite-plus/test";

import {
  createMemoryUpdateLogStore,
  createSqliteUpdateLogStore,
  type UpdateLogStore,
} from "./store.js";

async function withStore(
  store: UpdateLogStore,
  work: (store: UpdateLogStore) => Promise<void>,
): Promise<void> {
  try {
    await work(store);
  } finally {
    await store.close();
  }
}

describe("update log store", () => {
  it("appends opaque frames in memory with monotonic seq", async () => {
    await withStore(createMemoryUpdateLogStore(), async (store) => {
      const a = await store.append("family-demo", new Uint8Array([1, 2]));
      const b = await store.append("family-demo", new Uint8Array([3]));
      expect(a).toBe(0);
      expect(b).toBe(1);
      const rows = await store.readFrom("family-demo", 1);
      expect(rows).toHaveLength(1);
      expect(Array.from(rows[0]!.bytes)).toEqual([3]);
      expect(await store.headSeq("family-demo")).toBe(2);
    });
  });

  it("rejects unsafe document ids", async () => {
    await withStore(createMemoryUpdateLogStore(), async (store) => {
      await expect(store.append("../etc", new Uint8Array([1]))).rejects.toThrow(/unsafe/);
    });
  });
});

describe("sqlite update log store", () => {
  it("uses WAL journal mode", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "relay-sqlite-wal-"));
    await withStore(createSqliteUpdateLogStore(dir), async (store) => {
      await store.append("family-demo", new Uint8Array([1]));
      const db = new DatabaseSync(path.join(dir, "relay.sqlite"));
      try {
        const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
        expect(row.journal_mode.toLowerCase()).toBe("wal");
      } finally {
        db.close();
      }
    });
  });

  it("assigns 0-based contiguous seq per docId and reads a range", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "relay-sqlite-seq-"));
    await withStore(createSqliteUpdateLogStore(dir), async (store) => {
      expect(await store.append("family-demo", new Uint8Array([1]))).toBe(0);
      expect(await store.append("family-demo", new Uint8Array([2]))).toBe(1);
      expect(await store.append("family-demo", new Uint8Array([3]))).toBe(2);
      expect(await store.headSeq("family-demo")).toBe(3);

      const fromOne = await store.readFrom("family-demo", 1);
      expect(fromOne.map((row) => row.seq)).toEqual([1, 2]);
      expect(fromOne.map((row) => Array.from(row.bytes))).toEqual([[2], [3]]);

      const fromHead = await store.readFrom("family-demo", 3);
      expect(fromHead).toEqual([]);
    });
  });

  it("isolates logs by docId", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "relay-sqlite-docs-"));
    await withStore(createSqliteUpdateLogStore(dir), async (store) => {
      expect(await store.append("family-demo", new Uint8Array([10]))).toBe(0);
      expect(await store.append("family-other", new Uint8Array([20]))).toBe(0);
      expect(await store.append("family-demo", new Uint8Array([11]))).toBe(1);

      const demo = await store.readFrom("family-demo", 0);
      const other = await store.readFrom("family-other", 0);
      expect(demo.map((row) => Array.from(row.bytes))).toEqual([[10], [11]]);
      expect(other.map((row) => Array.from(row.bytes))).toEqual([[20]]);
      expect(await store.headSeq("family-demo")).toBe(2);
      expect(await store.headSeq("family-other")).toBe(1);
    });
  });

  it("persists opaque bytes across close and reopen", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "relay-sqlite-reopen-"));
    const first = createSqliteUpdateLogStore(dir);
    await first.append("family-demo", new Uint8Array([10, 20, 30]));
    await first.append("family-demo", new Uint8Array([40]));
    await first.close();

    await withStore(createSqliteUpdateLogStore(dir), async (second) => {
      const rows = await second.readFrom("family-demo", 0);
      expect(rows.map((row) => Array.from(row.bytes))).toEqual([[10, 20, 30], [40]]);
      expect(await second.headSeq("family-demo")).toBe(2);
    });

    const raw = await readFile(path.join(dir, "relay.sqlite"));
    expect(raw.includes(Buffer.from("コンビニ"))).toBe(false);
    expect(raw.includes(Buffer.from("amount"))).toBe(false);
  });

  it("rejects unsafe document ids", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "relay-sqlite-unsafe-"));
    await withStore(createSqliteUpdateLogStore(dir), async (store) => {
      await expect(store.append("../etc", new Uint8Array([1]))).rejects.toThrow(/unsafe/);
      await expect(store.readFrom("../etc", 0)).rejects.toThrow(/unsafe/);
      await expect(store.headSeq("../etc")).rejects.toThrow(/unsafe/);
    });
  });
});
