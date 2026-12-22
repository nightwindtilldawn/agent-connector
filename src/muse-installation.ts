// Measures one Muse Code image for the process launcher (docs/muse.md). The shared Windows
// helper verifies the signature and hashes the file under a lock. The image is never executed.
// A measurement is not an approval, a qualification or a grant, and it writes nothing: it
// names what a later launch must still match. Only tests call this.
import { basename } from "node:path";
import { clientAdapters } from "./agents/client-adapters.ts";
import { within } from "./messaging/projects.ts";
import { museData } from "./muse-native-process.ts";
import { withWindowsImage } from "./windows-check.ts";
import { directoryPin, pinInstallation } from "./windows-installation.ts";

const UNVERIFIED = "Unverified Muse Code installation.";

export interface MuseMeasurement {
  executable: string;
  /** SHA-256 of the image, read under the signature lock. */
  build: string;
  /** The private home whose data folder the host must report. */
  home: string;
  /** The one workspace this measurement is for. A launch for another folder is refused. */
  workspace: string;
  /** False, for good, once the file, its folder, the home, its data folder or the workspace is seen to be another than the one measured. */
  current(): boolean;
}

/**
 * The file name and the signer come from the registered `muse-native` adapter. No release, digest,
 * size or version is expected. Every folder must already exist under its canonical path.
 */
export async function measureMuseInstallation(
  target: { executable: string; home: string; workspace: string },
  signal?: AbortSignal,
  measure: typeof withWindowsImage = withWindowsImage,
): Promise<MuseMeasurement> {
  const adapter = clientAdapters.find((a) => a.channel === "muse-native");
  const { executable, home, workspace } = target;
  if (!adapter || typeof executable !== "string" || !/^[a-z]:\\/i.test(executable) || basename(executable).toLowerCase() !== adapter.binary)
    throw Error(UNVERIFIED);
  // Pinned before the measurement, so a swap while it runs is seen.
  const selected = pinInstallation(() => executable);
  const folders = [home, museData(home), workspace].map(directoryPin);
  // A profile inside the workspace, or a workspace inside the profile, would let one be changed through the other.
  const [a, b] = [home.toLowerCase(), workspace.toLowerCase()];
  if (within(a, b) || within(b, a)) throw Error(UNVERIFIED);
  // Once seen changed, a measurement stays ended, even if the earlier file or folder is put back.
  let ended = false;
  const current = () => {
    try {
      ended ||= !(selected.current() && folders.every((folder) => folder.current()));
    } catch {
      ended = true;
    }
    return !ended;
  };
  return measure(
    executable,
    async (image) => {
      if (
        image.exe !== executable ||
        image.identity !== selected.file ||
        image.publisher !== adapter.publisher ||
        (adapter.product && image.product !== adapter.product) ||
        !/^[0-9a-f]{64}$/.test(image.sha256) ||
        !image.current() ||
        !current()
      )
        throw Error(UNVERIFIED);
      return Object.freeze({ executable, build: image.sha256, home, workspace, current });
    },
    signal,
  );
}
