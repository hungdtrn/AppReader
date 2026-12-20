import { onShared } from "./platform/share";
import type { Document, Vault } from "@appreader/core";
import { useCallback, useEffect, useState } from "react";
import { createSearchService, type SearchService } from "./search/search-service";
import { Library } from "./Library";
import { NotesView } from "./notes/NotesView";
import { forgetVault, type RestoreResult, restoreVault } from "./platform/platform";
import { Reader } from "./reader/Reader";
import { SyncService } from "./sync/sync-service";
import { Welcome } from "./Welcome";

export function App() {
  const [vault, setVault] = useState<Vault | null>(null);
  const [restore, setRestore] = useState<RestoreResult | null>(null);
  const [reading, setReading] = useState<{ doc: Document; at?: string } | null>(null);
  /** The notes view instead of the library (it stays where it was while a book is open from it). */
  const [notes, setNotes] = useState(false);
  const [search, setSearch] = useState<SearchService | null>(null);
  const [sync, setSync] = useState<SyncService | null>(null);
  /** Text shared from another app, waiting for the library to save it. */
  const [shared, setShared] = useState<string[]>([]);
  /** Bumped when sync changed files here, so the library looks again. */
  const [synced, setSynced] = useState(0);

  const onLibraryChanged = useCallback(() => void search?.indexer.refresh(), [search]);

  // One search index per open vault.
  useEffect(() => {
    if (!vault) return;
    const service = createSearchService(vault);
    setSearch(service);
    // Lets the end-to-end tests check the index.
    (window as unknown as { __appreaderSearch?: SearchService }).__appreaderSearch = service;
    return () => {
      service.dispose();
      setSearch(null);
    };
  }, [vault]);

  // One sync service per open vault (does nothing until connected in Sync).
  useEffect(() => {
    if (!vault) return;
    const service = new SyncService(vault, () => setSynced((n) => n + 1));
    setSync(service);
    // For the phone tests: what the sync service itself reports.
    (window as unknown as { __appreaderSync?: SyncService }).__appreaderSync = service;
    return () => {
      service.dispose();
      setSync(null);
    };
  }, [vault]);

  useEffect(() => {
    if (synced) void search?.indexer.refresh();
  }, [synced, search]);

  // Shared from another app: go to the library, which saves it to Read later.
  useEffect(
    () =>
      onShared((text) => {
        setShared((q) => [...q, text]);
        setReading(null);
        setNotes(false);
      }),
    [],
  );

  useEffect(() => {
    restoreVault()
      .then((r) => {
        if (r.status === "opened") setVault(r.vault);
        setRestore(r);
      })
      .catch(() => setRestore({ status: "none" }));
  }, []);

  if (!restore) return <div className="splash" aria-busy="true" />;

  if (!vault) {
    return <Welcome onOpen={setVault} reopen={restore.status === "needs-permission" ? restore : undefined} />;
  }

  if (reading && search) {
    return (
      <Reader
        key={`${reading.doc.id}:${reading.at ?? ""}`}
        vault={vault}
        doc={reading.doc}
        startAt={reading.at}
        search={search}
        sync={sync}
        closeLabel={notes ? "Notes" : "Library"}
        onClose={() => setReading(null)}
        onOpenDocument={async (id, at) => {
          const doc = (await vault.listDocuments()).find((d) => d.id === id);
          if (doc) setReading({ doc, at });
        }}
      />
    );
  }

  if (notes) {
    return (
      <NotesView
        vault={vault}
        synced={synced}
        onBack={() => setNotes(false)}
        onChanged={onLibraryChanged}
        onOpenDocument={async (id, at) => {
          const doc = (await vault.listDocuments()).find((d) => d.id === id);
          if (doc) setReading({ doc, at });
        }}
      />
    );
  }

  return (
    <Library
      onOpenNotes={() => setNotes(true)}
      shared={shared}
      onSharedTaken={(n) => setShared((q) => q.slice(n))}
      vault={vault}
      sync={sync}
      synced={synced}
      onOpenDocument={(doc) => setReading({ doc })}
      onChanged={onLibraryChanged}
      onSwitchVault={async () => {
        await forgetVault();
        setRestore({ status: "none" });
        setReading(null);
        setNotes(false);
        setVault(null);
      }}
    />
  );
}
