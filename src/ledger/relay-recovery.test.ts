import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";
import * as Y from "yjs";

import { createNodeWebSocketFactory } from "../relay/node-ws.js";
import { startRelayServer } from "../relay/server.js";
import {
  addEntry,
  computeTotalAmount,
  createLedgerDocument,
  listEntries,
  updateEntryFields,
} from "./document.js";
import { listAllHistoryEvents, sortHistoryCausal } from "./history.js";
import { createMemoryOutboundQueue, createMemorySyncCursor } from "./outbound-queue.js";
import { createLedgerSyncClient, type LedgerSyncClient } from "./sync-client.js";

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 20,
): Promise<void> {
  const started = Date.now();
  while (true) {
    if (await predicate()) {
      return;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error("timeout waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function visibleSnapshot(doc: Y.Doc) {
  const ledger = createLedgerDocument(doc);
  return {
    total: computeTotalAmount(ledger),
    entries: listEntries(ledger)
      .map((entry) => ({
        id: entry.id,
        amount: entry.amount,
        memo: entry.memo,
        category: entry.category,
        enteredBy: entry.enteredBy,
      }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    history: sortHistoryCausal(listAllHistoryEvents(ledger)).map((event) => ({
      eventId: event.eventId,
      entryId: event.entryId,
      kind: event.kind,
      enteredBy: event.enteredBy,
      changes: event.changes,
    })),
  };
}

function startClient(doc: Y.Doc, relayUrl: string, cursorFromSeq = 0): { sync: LedgerSyncClient } {
  const sync = createLedgerSyncClient({
    doc,
    docId: "family-demo",
    relayUrl,
    createWebSocket: createNodeWebSocketFactory(),
    outbound: createMemoryOutboundQueue(),
    cursor: createMemorySyncCursor(cursorFromSeq),
    reconnectDelayMs: 50,
  });
  sync.start();
  return { sync };
}

describe("sqlite relay recovery", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const stop = cleanups.pop();
      if (stop) {
        await stop();
      }
    }
  });

  it(
    "lets device B catch up after device A syncs offline edits and the relay restarts",
    { timeout: 20_000 },
    async () => {
      const dataDir = await mkdtemp(path.join(os.tmpdir(), "relay-async-restart-"));
      const first = await startRelayServer({ host: "127.0.0.1", port: 0, dataDir });
      const port = first.port;
      const docA = new Y.Doc();
      const { sync: syncA } = startClient(docA, first.url);
      cleanups.push(async () => {
        syncA.stop();
        docA.destroy();
      });

      await waitFor(() => syncA.status() === "connected");
      await first.close();
      await waitFor(() => syncA.status() !== "connected");

      addEntry(
        createLedgerDocument(docA),
        {
          date: "2026-11-10",
          amount: 680,
          category: "食費",
          memo: "たろうの弁当",
          enteredBy: "たろう",
        },
        "device-a",
        () => "async-restart-1",
      );

      const synced = await startRelayServer({ host: "127.0.0.1", port, dataDir });
      await waitFor(() => syncA.status() === "connected");
      await waitFor(async () => (await synced.store.headSeq("family-demo")) >= 1);
      const expected = visibleSnapshot(docA);
      syncA.stop();
      await synced.close();

      const second = await startRelayServer({ host: "127.0.0.1", port: 0, dataDir });
      const docB = new Y.Doc();
      const { sync: syncB } = startClient(docB, second.url);
      cleanups.push(async () => {
        syncB.stop();
        docB.destroy();
        await second.close();
      });

      await waitFor(() => syncB.status() === "connected");
      await waitFor(() => visibleSnapshot(docB).entries.length === expected.entries.length);
      expect(visibleSnapshot(docB)).toEqual(expected);
      expect(visibleSnapshot(docA)).toEqual(expected);
    },
  );

  it(
    "recovers entries, totals, and history on a brand-new device from seq 0",
    { timeout: 20_000 },
    async () => {
      const dataDir = await mkdtemp(path.join(os.tmpdir(), "relay-new-device-"));
      const server = await startRelayServer({
        host: "127.0.0.1",
        port: 0,
        dataDir,
      });
      const docA = new Y.Doc();
      const { sync: syncA } = startClient(docA, server.url);
      cleanups.push(async () => {
        syncA.stop();
        docA.destroy();
        await server.close();
      });

      await waitFor(() => syncA.status() === "connected");
      const ledgerA = createLedgerDocument(docA);
      addEntry(
        ledgerA,
        {
          date: "2026-11-10",
          amount: 450,
          category: "食費",
          memo: "はなこのパン",
          enteredBy: "はなこ",
        },
        "device-a",
        () => "recover-1",
      );
      addEntry(
        ledgerA,
        {
          date: "2026-11-10",
          amount: 320,
          category: "日用品",
          memo: "じろうの石鹸",
          enteredBy: "じろう",
        },
        "device-a",
        () => "recover-2",
      );
      updateEntryFields(
        ledgerA,
        "device-a:recover-1",
        { memo: "はなこの塩パン" },
        "device-a",
        "はなこ",
      );
      await waitFor(async () => (await server.store.headSeq("family-demo")) >= 3);
      const expected = visibleSnapshot(docA);
      expect(expected.entries).toHaveLength(2);
      expect(expected.total).toBe(770);
      expect(expected.history.length).toBeGreaterThanOrEqual(3);

      syncA.stop();
      await waitFor(() => syncA.status() !== "connected");

      const docC = new Y.Doc();
      const { sync: syncC } = startClient(docC, server.url, 0);
      cleanups.push(async () => {
        syncC.stop();
        docC.destroy();
      });
      await waitFor(() => syncC.status() === "connected");
      await waitFor(() => visibleSnapshot(docC).history.length === expected.history.length);
      expect(visibleSnapshot(docC)).toEqual(expected);
    },
  );
});
