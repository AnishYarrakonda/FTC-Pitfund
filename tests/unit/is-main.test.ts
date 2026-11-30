import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import { isMain } from '../../scripts/lib/is-main'

describe('isMain (scripts run directly, not imported)', () => {
  it('matches the entry script even when its path has a space', () => {
    const entry = '/Users/someone/Documents/Exodius FTC/FTC-Sponsorship-Portal/scripts/db-migrate.ts'
    const moduleUrl = pathToFileURL(entry).href
    expect(moduleUrl).toContain('Exodius%20FTC')
    expect(isMain(moduleUrl, entry)).toBe(true)
  })

  it('is false for an imported module or no entry', () => {
    const moduleUrl = pathToFileURL('/repo/scripts/provision/supabase.ts').href
    expect(isMain(moduleUrl, '/repo/scripts/provision/index.ts')).toBe(false)
    expect(isMain(moduleUrl, undefined)).toBe(false)
  })
})
