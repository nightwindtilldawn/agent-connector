// A release decision is separate from both the Registry and the desktop
// owner's trust and billing choices. This build has no authorized profile.
// No CLI argument, environment variable, file or API can populate it.
export interface InstalledGrokSelection {
  readonly home: string;
  readonly file: string;
  readonly workspace: string;
  readonly account: string;
  readonly tenant: string;
  readonly signIn: string;
  readonly expires: number;
}
const policy: { readonly release?: InstalledGrokSelection } = Object.freeze({});
export function installedGrokSelection(): InstalledGrokSelection | undefined {
  const { release } = policy;
  if (!release || !Number.isSafeInteger(release.expires) || release.expires <= Date.now()) return;
  return release;
}
export const installedDestination = "Grok Build · native account";
