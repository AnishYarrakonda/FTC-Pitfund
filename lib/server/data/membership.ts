import 'server-only'

import { count, eq } from 'drizzle-orm'

import { getDb } from '../db'
import { AppError } from '../result'
import { sponsorMembers, teamMembers, users } from '../schema'

/**
 * A person belongs to at most one team or company. Each membership table has its own unique index, so the
 * database alone stops two teams or two companies but not one of each, and the guard's viewer is only a
 * snapshot from the start of the request. Every path that adds a member calls this inside its transaction:
 * it locks the user row, so a second request for the same person waits here, then reads both tables fresh.
 */
export async function lockPersonWithNoOrg(userId: string, message = 'You’re already part of a team or company.') {
  const db = getDb()
  await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update')
  // Sequential: both run on the transaction's one connection.
  const [team] = await db.select({ n: count() }).from(teamMembers).where(eq(teamMembers.userId, userId))
  const [company] = await db.select({ n: count() }).from(sponsorMembers).where(eq(sponsorMembers.userId, userId))
  if (Number(team?.n ?? 0) > 0 || Number(company?.n ?? 0) > 0) throw new AppError('CONFLICT', message)
}
