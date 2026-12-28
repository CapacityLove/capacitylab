// Opens a login link in the default browser. cli/public-bundle.ts allows three Bun.spawn in the public
// bundle, this one and the vault command of cli/secret-sources.ts; anything else that starts a program fails the build.
const OPENERS: Readonly<Record<string, readonly string[]>> = { darwin: ["open"], win32: ["cmd", "/c", "start", ""] }

/** Only an https link of the API; any failure is fine: the link is printed anyway. */
export function openBrowser(url: string): void {
  if (!/^https?:\/\//u.test(url)) return
  const command = [...(OPENERS[process.platform] ?? ["xdg-open"]), url]
  try {
    Bun.spawn(command, { stdio: ["ignore", "ignore", "ignore"] }).unref()
  } catch {
    // No browser here.
  }
}
