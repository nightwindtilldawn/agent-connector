import { join } from "node:path";
/** The host's data folder inside the private home. The host must report this exact folder. */
export const museData = (home: string) => join(home, ".muse");

/**
 * The fourteen variables the host is started with. Only the system root is read from the engine's
 * environment. Node's Windows process launcher also copies LOGONSERVER, SYSTEMDRIVE, USERDOMAIN and
 * USERNAME from the engine when a map leaves them out, so the host sees eighteen names. No API key,
 * endpoint, proxy, profile or billing override set for the engine is passed on. This selects a
 * home. It is not isolation: the process runs as the same Windows user and can read what that user can.
 */
export function museEnvironment(home: string, scratch: string): NodeJS.ProcessEnv {
  const system = process.env.SystemRoot!;
  return {
    SystemRoot: system,
    WINDIR: system,
    PATH: join(system, "System32"),
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    MUSE_HOME: museData(home),
    TEMP: scratch,
    TMP: scratch,
  };
}
