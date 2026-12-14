/**
 * Id generation. Its own module so the ink helpers that need it (text, shapes) do not have
 * to reach into `util`, which imports them back for bounds and hit-testing.
 */
export function uid(prefix = ''): string {
  return prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
}
