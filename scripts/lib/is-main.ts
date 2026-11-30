import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * True when the module at `moduleUrl` (pass `import.meta.url`) is the script Node was started with, not an import.
 * Comparing against `file://${process.argv[1]}` breaks on any path with a space or other character a URL encodes:
 * the checkout lives in "Exodius FTC", so `import.meta.url` says `Exodius%20FTC`, the check never matched, and
 * `npm run db:migrate` and the provision scripts exited 0 having done nothing.
 */
export function isMain(moduleUrl: string, entry = process.argv[1]): boolean {
  return Boolean(entry) && pathToFileURL(resolve(entry!)).href === moduleUrl
}
