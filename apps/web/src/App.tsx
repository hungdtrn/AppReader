import type { Document, Vault } from "@appreader/core";
import { useEffect, useState } from "react";
import { Library } from "./Library";
import { forgetVault, type RestoreResult, restoreVault } from "./platform/platform";
import { Reader } from "./reader/Reader";
import { Welcome } from "./Welcome";

export function App() {
  const [vault, setVault] = useState<Vault | null>(null);
  const [restore, setRestore] = useState<RestoreResult | null>(null);
  const [reading, setReading] = useState<Document | null>(null);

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

  if (reading) {
    return <Reader key={reading.id} vault={vault} doc={reading} onClose={() => setReading(null)} />;
  }

  return (
    <Library
      vault={vault}
      onOpenDocument={setReading}
      onSwitchVault={async () => {
        await forgetVault();
        setRestore({ status: "none" });
        setReading(null);
        setVault(null);
      }}
    />
  );
}
