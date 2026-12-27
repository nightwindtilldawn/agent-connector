// Shared same-account Windows transport. The installed launcher owns the
// release and identity checks. No service, endpoint or credential is injected.
import { basename, join } from "node:path";
import { grokStdioArguments } from "./grok-loopback.ts";
import type { InstalledGrokSelection } from "./grok-native-policy.ts";
import { temporaryDirectory, directoryPin } from "./windows-installation.ts";
import { stagedPipes } from "./native-process.ts";
import type { NativeAdapter, NativeConversation } from "./native-session.ts";

export { temporaryDirectory, directoryPin };

export function privateEnvironment(home: string, scratch: string) {
  // Do not spread the parent environment or inject API keys, endpoints or
  // billing overrides. Home selection is not filesystem isolation.
  const system = process.env.SystemRoot!;
  return {
    SystemRoot: system,
    WINDIR: system,
    PATH: join(system, "System32"),
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    GROK_HOME: join(home, ".grok"),
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    TEMP: scratch,
    TMP: scratch,
    GROK_DISABLE_AUTOUPDATER: "1",
    // max_retries=0 leaves a separate turn-level loop that sends the same
    // prompt again after a server error or a dropped or cut-off response.
    GROK_TURN_TRANSIENT_RETRY: "0",
    // Otherwise each completed turn sends the answer in one more model request.
    GROK_TURN_SUMMARY: "0",
  };
}

interface Installation {
  executable: string;
  home: string;
  build: string;
  current(): boolean;
  release?: InstalledGrokSelection;
  conversation?: NativeConversation;
  kind: "installed" | "windows-fixture";
}
export function processPipes({ executable, home, build, current: valid, kind, release, conversation }: Installation, workspace: string, model: string) {
  const installed = kind === "installed";
  const pipes = stagedPipes({
    executable,
    build,
    workspace,
    image: installed ? "grok.exe" : "client.exe",
    check() {
      if (
        installed
          ? !release ||
            release.expires <= Date.now() ||
            release.home !== home ||
            release.workspace !== workspace ||
            release.installation !== executable ||
            release.model !== model ||
            release.build !== build
          : kind !== "windows-fixture" || !!release || basename(executable) !== "fixture.exe"
      )
        throw Error("Installed Grok execution is disabled.");
      if (!valid()) throw Error("Native launch authority changed.");
    },
    environment: (scratch) => privateEnvironment(home, scratch),
    arguments(scratch) {
      const args = grokStdioArguments(model, conversation && conversation !== "owner" ? 3 : 1, scratch);
      if (installed) args.unshift("--tools", conversation === "coding" ? "Edit" : "");
      return args;
    },
  });
  return {
    stop: pipes.stop,
    async open(context: Parameters<NativeAdapter["connect"]>[0]) {
      const { child, ...io } = await pipes.open(context);
      return { ...io, ...((conversation === "collaboration" || conversation === "team") && { child }) };
    },
  };
}
