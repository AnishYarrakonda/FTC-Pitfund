import { describe, expect, it, vi } from 'vitest'

import type { Viewer } from '@/lib/shared/viewer'

import { buildPersonas, createTeam, dbTest } from './helpers/db'

/*
 * Admin team decisions expire every cache entry that lists or shows the team, including the
 * sitemap's list of public team pages (F17 in docs/audits/repo-audit-2026-11-29.md), which used to
 * wait out its `cacheLife('hours')`. The request's viewer is swapped in by mocking getViewer, and
 * updateTag is a spy, since Next's request-only helpers can't run outside a request.
 */

const current: { viewer: Viewer | null } = { viewer: null }
const updateTag = vi.fn()

vi.mock('@/lib/server/viewer', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return { ...actual, getViewer: async () => current.viewer }
})
vi.mock('next/server', async (importOriginal) => ({ ...(await importOriginal<object>()), after: () => {} }))
vi.mock('next/cache', async (importOriginal) => ({ ...(await importOriginal<object>()), updateTag, revalidateTag: () => {}, revalidatePath: () => {} }))

describe('admin team decisions expire the sitemap', () => {
  it(
    'suspending and restoring a team expire its page, its number and the list of public pages',
    dbTest(async () => {
      const admin = await import('@/app/actions/admin')
      const { TAGS } = await import('@/lib/server/cache-tags')
      const { viewers } = await buildPersonas()
      current.viewer = viewers.admin
      const team = await createTeam()

      for (const action of [admin.suspendTeamAction, admin.unsuspendTeamAction]) {
        updateTag.mockClear()
        expect(await action({ teamId: team.id })).toMatchObject({ ok: true })
        expect(updateTag.mock.calls.map(([tag]) => tag)).toEqual(expect.arrayContaining([TAGS.team(team.id), TAGS.teamNumber(team.number), TAGS.teamPages]))
      }
    }),
  )
})
