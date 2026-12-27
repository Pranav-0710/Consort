// Where to go after signing in. The coordinator always sends the browser back to the web app's
// root, so the page that asked for sign-in (an invitation link, say) is kept for this tab only.
const KEY = 'consort.return_to';

/** Only a path inside this app: never another origin, and never `//host`. */
function isAppPath(path: string): boolean {
  return path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/\\');
}

export function saveReturnTo(path: string): void {
  if (!isAppPath(path) || path === '/') return;
  try {
    sessionStorage.setItem(KEY, path);
  } catch {
    // Storage can be unavailable; the person then lands on their projects instead.
  }
}

/** The saved path, if any. Reading leaves it in place: `clearReturnTo` removes it once used. */
export function peekReturnTo(): string | undefined {
  try {
    const path = sessionStorage.getItem(KEY);
    return path !== null && isAppPath(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

export function clearReturnTo(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was saved, then.
  }
}
