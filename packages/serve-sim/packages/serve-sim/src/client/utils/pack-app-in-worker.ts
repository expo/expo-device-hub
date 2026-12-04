import type { AppFolderEntry } from "../../../../../../@expo/hub-client/src/app-drop/folder";
import { packAppInWorker as packInWorker } from "../../../../../../@expo/hub-client/src/app-drop/pack";
import { simAuthHeaders, simEndpoint } from "./sim-endpoint";

// The preview starts the packing Worker that its own server serves at
// `/app-drop-worker.js`, built from HubClient's shared `app-drop/worker.ts`.
async function startPreviewWorker(): Promise<Worker> {
  const response = await fetch(simEndpoint("app-drop-worker.js"), { headers: simAuthHeaders() });
  if (!response.ok) throw new Error(`Could not load app packer (${response.status})`);
  const url = URL.createObjectURL(await response.blob());
  try {
    return new Worker(url, { type: "module" });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function packAppInWorker(entry: AppFolderEntry, onProgress: (progress: number) => void) {
  return packInWorker(entry, onProgress, startPreviewWorker);
}
