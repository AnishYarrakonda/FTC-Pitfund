import 'server-only'

import { and, asc, count, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'

import { SUPPORT_EMAIL } from '@/lib/shared/brand'
import { DECK_MESSAGES } from '@/lib/shared/team'
import type { OrgRole, OrgStatus } from '@/lib/shared/types'
import type { Viewer } from '@/lib/shared/viewer'

import type { TeamViewer } from '../authz'
import { audit } from '../audit'
import { getDb } from '../db'
import { lookupFtcTeam, type FtcLookup } from '../ftc-records'
import { AppError } from '../result'
import { invites, teamJoinRequests, teamMembers, teams, users } from '../schema'
import { lockPersonWithNoOrg } from './membership'
import { BUCKETS, promoteFromStaging, publicUrl, uploadObject } from '../storage'
import {
  assertOwnStagingPath,
  createStagingUpload,
  discard,
  publishPrivate,
  publishVerified,
  readReceipt,
  readStaged,
  signReceipt,
  verifyImageBytes,
  verifyPdfBytes,
} from '../uploads'

/*
 * Teams: first-run creation, the editable profile, members and join requests, and the deck and
 * logo files. Every function takes the viewer from lib/server/authz.ts; callers run multi-write
 * functions inside inTransaction() so audit and notification rows commit together.
 */

// ─── First run ──────────────────────────────────────────────────────────────────────────

export type WelcomeLookup =
  | FtcLookup
  | {
      status: 'on_pitfund'
      /** `closed`: suspended or rejected, so it takes no join requests. */
      team: { id: string; number: number; name: string; location: string | null; logoUrl: string | null; closed: boolean }
    }

/**
 * "Is this your team?": already on FTC Pitfund, or what FIRST records say. Never throws for outages.
 * Any signed-in person can ask, so a team that isn't approved shows only its number and name (enough
 * for a co-coach to recognise it and ask to join), never the profile it hasn't been reviewed with.
 */
export async function lookupTeamNumber(number: number, options: Parameters<typeof lookupFtcTeam>[1] = {}): Promise<WelcomeLookup> {
  const [existing] = await getDb()
    .select({ id: teams.id, number: teams.number, name: teams.name, location: teams.location, logoPath: teams.logoPath, status: teams.status, suspendedAt: teams.suspendedAt })
    .from(teams)
    .where(eq(teams.number, number))
    .limit(1)
  if (existing) {
    const approved = existing.status === 'approved'
    return {
      status: 'on_pitfund',
      team: {
        id: existing.id,
        number: existing.number,
        name: existing.name,
        location: approved ? existing.location : null,
        logoUrl: approved ? publicUrl(existing.logoPath) : null,
        closed: Boolean(existing.suspendedAt) || existing.status === 'rejected',
      },
    }
  }
  return lookupFtcTeam(number, options)
}

export type CreateTeamData = {
  number: number
  name: string
  location: string
  country?: string | null
}

/**
 * Creates the team. `record` is FIRST's answer for the number (looked up before the transaction opens, since it can
 * take seconds), and it decides whether the team may exist: a number FIRST doesn't list is
 * refused (whatever the browser claims), a listed one is `matched`, and while FIRST is unreachable the
 * team is created `unchecked` and re-checked by the daily job. An admin still reviews who the coach is.
 */
export async function createTeam(viewer: Viewer, input: CreateTeamData, record: FtcLookup) {
  if (viewer.team || viewer.sponsor) throw new AppError('CONFLICT', 'You’re already part of a team or company.')
  if (viewer.pendingJoin) {
    throw new AppError('CONFLICT', `Cancel your request to join Team ${viewer.pendingJoin.teamNumber} first.`)
  }
  const db = getDb()

  if (record.status === 'not_found') {
    throw new AppError('VALIDATION', `FIRST doesn't list an FTC team ${input.number}. Check the number, or pick your team from the list.`, { field: 'number' })
  }
  await lockPersonWithNoOrg(viewer.id)
  const recordStatus = record.status === 'found' ? 'matched' : 'unchecked'
  const country = input.country ?? (record.status === 'found' ? record.record.country : null)

  const [team] = await db
    .insert(teams)
    .values({ number: input.number, name: input.name, location: input.location, country, recordStatus })
    .returning({ id: teams.id, number: teams.number, name: teams.name })
  // Whoever creates the team owns it. Everyone who joins later is an editor until it's handed over.
  await db.insert(teamMembers).values({ teamId: team.id, userId: viewer.id, role: 'owner' })
  await db
    .update(users)
    .set({ acceptedTermsAt: sql`coalesce(${users.acceptedTermsAt}, now())` })
    .where(eq(users.id, viewer.id))
  await audit({ actorId: viewer.id, action: 'team.created', entityType: 'team', entityId: team.id, data: { number: team.number, recordStatus } })
  return team
}

export const CREATE_TEAM_CONFLICTS = {
  teams_number_key: 'That team is already on FTC Pitfund. Look the number up again and ask to join it.',
  team_members_user_key: 'You’re already on a team.',
}

// ─── Profile ────────────────────────────────────────────────────────────────────────────

export type TeamProfile = {
  id: string
  number: number
  name: string
  location: string | null
  country: string | null
  website: string | null
  instagram: string | null
  summary: string | null
  logoUrl: string | null
  deck: { url: string; downloadUrl: string; pages: number; bytes: number; thumbUrl: string | null; updatedAt: Date } | null
  recordStatus: 'matched' | 'manual' | 'unchecked'
  status: OrgStatus
  statusNote: string | null
  hasProof: boolean
  submittedAt: Date | null
  createdAt: Date
}

function toProfile(row: typeof teams.$inferSelect): TeamProfile {
  const deckUrl = publicUrl(row.pdfPath)
  return {
    id: row.id,
    number: row.number,
    name: row.name,
    location: row.location,
    country: row.country,
    website: row.website,
    instagram: row.instagram,
    summary: row.summary,
    logoUrl: publicUrl(row.logoPath),
    deck:
      deckUrl && row.pdfPages && row.pdfBytes && row.pdfUpdatedAt
        ? {
            url: deckUrl,
            downloadUrl: `${deckUrl}?download=${encodeURIComponent(`Team ${row.number} sponsorship deck.pdf`)}`,
            pages: row.pdfPages,
            bytes: row.pdfBytes,
            thumbUrl: publicUrl(row.pdfThumbPath),
            updatedAt: row.pdfUpdatedAt,
          }
        : null,
    recordStatus: row.recordStatus,
    status: row.status,
    statusNote: row.statusNote,
    hasProof: Boolean(row.proofPath),
    submittedAt: row.submittedAt,
    createdAt: row.createdAt,
  }
}

export async function getTeamProfile(viewer: TeamViewer): Promise<TeamProfile> {
  const [row] = await getDb().select().from(teams).where(eq(teams.id, viewer.team.id)).limit(1)
  if (!row) throw new AppError('NOT_FOUND', "That team doesn't exist or you're not on it.")
  return toProfile(row)
}

export async function updateTeamProfile(
  viewer: TeamViewer,
  input: { name: string; location: string; summary: string | null; website: string | null; instagram: string | null },
) {
  const [previous] = await getDb().select({ name: teams.name }).from(teams).where(eq(teams.id, viewer.team.id)).limit(1)
  const [row] = await getDb().update(teams).set(input).where(eq(teams.id, viewer.team.id)).returning()
  if (!row) throw new AppError('NOT_FOUND', "That team doesn't exist or you're not on it.")
  // `fields` is every field the form saved; `renamed` is the one change the admin digest reports (lib/server/digest.ts).
  const renamed = previous && previous.name !== row.name ? { from: previous.name, to: row.name } : null
  await audit({ actorId: viewer.id, action: 'team.profile_updated', entityType: 'team', entityId: row.id, data: { fields: Object.keys(input), ...(renamed ? { renamed } : {}) } })
  return toProfile(row)
}

/** Everything the /pitches setup checklist needs, in one query. */
export async function getTeamSetup(viewer: TeamViewer) {
  const [row] = await getDb()
    .select({
      hasDeck: sql<boolean>`${teams.pdfPath} is not null`,
      hasSummary: sql<boolean>`coalesce(${teams.summary}, '') <> ''`,
      hasLogo: sql<boolean>`${teams.logoPath} is not null`,
      // Single-table select: drizzle renders columns unqualified, so the outer column is named literally
      // (an unqualified "id" would bind to the subquery's own table).
      memberCount: sql<number>`(select count(*)::int from ${teamMembers} m where m.team_id = "teams"."id")`,
      pendingInvites: sql<number>`(select count(*)::int from ${invites} i where i.team_id = "teams"."id" and i.accepted_at is null and i.revoked_at is null and i.expires_at > now())`,
    })
    .from(teams)
    .where(eq(teams.id, viewer.team.id))
  return {
    hasDeck: Boolean(row?.hasDeck),
    hasSummary: Boolean(row?.hasSummary),
    hasLogo: Boolean(row?.hasLogo),
    memberCount: Number(row?.memberCount ?? 1),
    pendingInvites: Number(row?.pendingInvites ?? 0),
  }
}

// ─── Members ────────────────────────────────────────────────────────────────────────────

export type TeamMemberRow = { userId: string; name: string; email: string; avatarUrl: string | null; role: OrgRole; joinedAt: Date }

export async function listTeamMembers(viewer: TeamViewer): Promise<TeamMemberRow[]> {
  return getDb()
    .select({ userId: users.id, name: users.name, email: users.email, avatarUrl: users.avatarUrl, role: teamMembers.role, joinedAt: teamMembers.createdAt })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(eq(teamMembers.teamId, viewer.team.id))
    // Owner first, then by how long they've been on the team.
    .orderBy(asc(sql`case when ${teamMembers.role} = 'owner' then 0 else 1 end`), asc(teamMembers.createdAt))
}

/** Everyone on a team who can still receive email about it. Mirrors companyRecipients. */
export async function teamRecipients(teamId: string) {
  return getDb()
    .select({ id: users.id, email: users.email, name: users.name })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.teamId, teamId), isNull(users.suspendedAt)))
    .orderBy(asc(teamMembers.createdAt))
}

async function otherMemberCount(teamId: string, userId: string) {
  const [row] = await getDb()
    .select({ n: count() })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), ne(teamMembers.userId, userId)))
  return Number(row?.n ?? 0)
}

/**
 * Only the owner reaches here (requireTeamOwner), and the owner can't be removed by anybody — so the
 * coach who set the team up can never be pushed off their own team. To hand it over they transfer
 * ownership first, which is deliberate and reversible only by the new owner.
 */
export async function removeTeamMember(viewer: TeamViewer, userId: string) {
  if (userId === viewer.id) throw new AppError('VALIDATION', 'To leave the team yourself, use Leave team.')
  const rows = await getDb()
    .delete(teamMembers)
    .where(and(eq(teamMembers.teamId, viewer.team.id), eq(teamMembers.userId, userId), ne(teamMembers.role, 'owner')))
    .returning({ userId: teamMembers.userId })
  if (!rows[0]) throw new AppError('NOT_FOUND', 'That person isn’t on your team anymore.')
  const [person] = await getDb().select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId))
  await audit({ actorId: viewer.id, action: 'team.member_removed', entityType: 'team', entityId: viewer.team.id, data: { userId } })
  return { userId, name: person?.name || person?.email || 'That person' }
}

export async function leaveTeam(viewer: TeamViewer) {
  const db = getDb()
  // Lock the team's membership so two people can't leave at the same moment.
  await db.execute(sql`select 1 from ${teams} where ${teams.id} = ${viewer.team.id} for update`)
  if (viewer.team.role === 'owner') {
    const others = await otherMemberCount(viewer.team.id, viewer.id)
    // An owner never just walks away: the team would be left with nobody who can run it.
    throw new AppError(
      'CONFLICT',
      others === 0
        ? `You own Team ${viewer.team.number} and you’re its only member. Invite another coach and make them the owner first, or email ${SUPPORT_EMAIL} to delete the team.`
        : `You own Team ${viewer.team.number}. Make another coach the owner before you leave.`,
    )
  }
  await db.delete(teamMembers).where(and(eq(teamMembers.teamId, viewer.team.id), eq(teamMembers.userId, viewer.id)))
  await audit({ actorId: viewer.id, action: 'team.member_left', entityType: 'team', entityId: viewer.team.id, data: { userId: viewer.id } })
  return { teamId: viewer.team.id }
}

/**
 * Hand the account to another member. Demote and promote in one statement each inside the caller's
 * transaction: the partial unique index allows only one owner per team, so doing it in the other
 * order (promote, then demote) would fail on the index.
 */
export async function transferTeamOwnership(viewer: TeamViewer, userId: string) {
  if (userId === viewer.id) throw new AppError('VALIDATION', 'You already own this team.')
  const db = getDb()
  await db.execute(sql`select 1 from ${teams} where ${teams.id} = ${viewer.team.id} for update`)
  const [target] = await db
    .select({ userId: teamMembers.userId, name: users.name, email: users.email })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.teamId, viewer.team.id), eq(teamMembers.userId, userId)))
  if (!target) throw new AppError('NOT_FOUND', 'That person isn’t on your team.')
  await db
    .update(teamMembers)
    .set({ role: 'editor' })
    .where(and(eq(teamMembers.teamId, viewer.team.id), eq(teamMembers.userId, viewer.id)))
  await db
    .update(teamMembers)
    .set({ role: 'owner' })
    .where(and(eq(teamMembers.teamId, viewer.team.id), eq(teamMembers.userId, userId)))
  await audit({ actorId: viewer.id, action: 'team.ownership_transferred', entityType: 'team', entityId: viewer.team.id, data: { to: userId } })
  return { userId, name: target.name.trim() || target.email }
}

// ─── Join requests ──────────────────────────────────────────────────────────────────────

export async function requestToJoinTeam(viewer: Viewer, teamId: string) {
  if (viewer.team || viewer.sponsor) throw new AppError('CONFLICT', 'You’re already part of a team or company.')
  /*
   * Joining an existing team is the one way onto an org that never passed a Terms checkbox: creating a
   * team, creating a company and accepting an invite each carry their own, but this path only ever had
   * a "Request to join" button. /welcome collects the confirmation and /welcome/team now refuses anyone
   * who skipped it, so this is the backstop for the action itself.
   */
  if (!viewer.acceptedTermsAt) throw new AppError('FORBIDDEN', 'Accept the Terms and Privacy Policy before joining a team.')
  if (viewer.pendingJoin) {
    if (viewer.pendingJoin.teamId === teamId) throw new AppError('CONFLICT', 'You’ve already asked to join this team.')
    throw new AppError('CONFLICT', `Cancel your request to join Team ${viewer.pendingJoin.teamNumber} first.`)
  }
  const [team] = await getDb()
    .select({ id: teams.id, number: teams.number, name: teams.name, status: teams.status, suspendedAt: teams.suspendedAt })
    .from(teams)
    .where(eq(teams.id, teamId))
    .limit(1)
  if (!team) throw new AppError('NOT_FOUND', 'That team isn’t on FTC Pitfund anymore.')
  // A team still in setup or review can take a co-coach; a suspended or rejected one can't.
  if (team.suspendedAt || team.status === 'rejected') throw new AppError('FORBIDDEN', `Team ${team.number} can’t accept new members right now. Email ${SUPPORT_EMAIL} for help.`)

  const [request] = await getDb().insert(teamJoinRequests).values({ teamId, userId: viewer.id }).returning({ id: teamJoinRequests.id })
  await audit({ actorId: viewer.id, action: 'join_request.created', entityType: 'join_request', entityId: request.id, data: { teamId } })
  const members = await getDb()
    .select({ userId: users.id, email: users.email })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.teamId, teamId), isNull(users.suspendedAt)))
  return { requestId: request.id, team, members }
}

export const JOIN_REQUEST_CONFLICTS = { team_join_requests_pending_key: 'You’ve already asked to join this team.' }

export type JoinRequestRow = { id: string; userId: string; name: string; email: string; createdAt: Date }

export async function listPendingJoinRequests(viewer: TeamViewer): Promise<JoinRequestRow[]> {
  return getDb()
    .select({ id: teamJoinRequests.id, userId: users.id, name: users.name, email: users.email, createdAt: teamJoinRequests.createdAt })
    .from(teamJoinRequests)
    .innerJoin(users, eq(users.id, teamJoinRequests.userId))
    .where(and(eq(teamJoinRequests.teamId, viewer.team.id), eq(teamJoinRequests.status, 'pending')))
    .orderBy(desc(teamJoinRequests.createdAt))
}

export async function decideJoinRequest(viewer: TeamViewer, requestId: string, decision: 'approve' | 'decline') {
  const db = getDb()
  const [request] = await db
    .update(teamJoinRequests)
    .set({ status: decision === 'approve' ? 'approved' : 'declined', decidedBy: viewer.id, decidedAt: new Date() })
    .where(and(eq(teamJoinRequests.id, requestId), eq(teamJoinRequests.teamId, viewer.team.id), eq(teamJoinRequests.status, 'pending')))
    .returning({ id: teamJoinRequests.id, userId: teamJoinRequests.userId })
  if (!request) throw new AppError('CONFLICT', 'That request was already answered or cancelled.')

  const [person] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, request.userId))
  const name = person?.name || person?.email || 'That person'
  if (decision === 'approve') {
    await lockPersonWithNoOrg(request.userId, `${name} has since joined a company or another team, so they can’t join this one.`)
    await db.insert(teamMembers).values({ teamId: viewer.team.id, userId: request.userId })
  }
  await audit({
    actorId: viewer.id,
    action: decision === 'approve' ? 'join_request.approved' : 'join_request.declined',
    entityType: 'join_request',
    entityId: request.id,
    data: { teamId: viewer.team.id, userId: request.userId },
  })
  return { ...request, name, email: person?.email ?? null }
}

export const DECIDE_JOIN_CONFLICTS = { team_members_user_key: 'That person has since joined another team.' }

// ─── Files ──────────────────────────────────────────────────────────────────────────────

const teamPrefix = (teamId: string) => `teams/${teamId}`

export async function createTeamUpload(viewer: TeamViewer, purpose: 'deck' | 'thumb' | 'logo' | 'proof', imageExt: 'webp' | 'jpg' | 'png' = 'webp') {
  return createStagingUpload(teamPrefix(viewer.team.id), purpose === 'deck' ? 'pdf' : imageExt)
}

/**
 * Step 2 of the deck upload ("Checking your PDF…"): verify the staged file, keep a
 * server-written copy the browser can't overwrite, and hand back a signed receipt.
 */
export async function checkStagedDeck(viewer: TeamViewer, stagingPath: string) {
  const prefix = teamPrefix(viewer.team.id)
  assertOwnStagingPath(stagingPath, prefix)
  const bytes = await readStaged(stagingPath)
  let verified: { pages: number; bytes: number }
  try {
    verified = await verifyPdfBytes(bytes)
  } finally {
    await discard('staging', [stagingPath])
  }
  const verifiedPath = `${prefix}/verified-${crypto.randomUUID()}.pdf`
  await uploadObject(BUCKETS.staging, verifiedPath, bytes, 'application/pdf')
  return { ...verified, receipt: signReceipt({ scope: `team:${viewer.team.id}`, path: verifiedPath, ...verified }) }
}

/**
 * Step 3 ("Creating preview…"): publish the verified deck and the page-1 thumbnail rendered in
 * the browser, point the team at them, and return the objects to delete once committed.
 */
export async function finalizeDeck(viewer: TeamViewer, input: { receipt: string; thumbPath: string; consent: boolean }) {
  if (!input.consent) throw new AppError('VALIDATION', DECK_MESSAGES.consent, { field: 'consent' })
  const prefix = teamPrefix(viewer.team.id)
  const receipt = readReceipt(input.receipt, `team:${viewer.team.id}`)
  if (!receipt.path.startsWith(`${prefix}/verified-`)) throw new AppError('NOT_FOUND', 'That upload doesn’t exist or isn’t yours. Upload the file again.')
  assertOwnStagingPath(input.thumbPath, prefix)

  const thumbBytes = await readStaged(input.thumbPath)
  const thumbKind = verifyImageBytes(thumbBytes, 'preview image')
  const [before] = await getDb().select({ pdfPath: teams.pdfPath, thumbPath: teams.pdfThumbPath }).from(teams).where(eq(teams.id, viewer.team.id))

  const pdfPath = `${prefix}/deck-${crypto.randomUUID()}.pdf`
  try {
    await promoteFromStaging(receipt.path, pdfPath, 'application/pdf')
  } catch {
    throw new AppError('NOT_FOUND', 'We couldn’t find your checked PDF. It may have expired. Upload the file again.')
  }
  const thumbPath = await publishVerified(prefix, 'thumb', thumbBytes, thumbKind)
  await discard('staging', [input.thumbPath])

  const now = new Date()
  const [row] = await getDb()
    .update(teams)
    .set({ pdfPath, pdfPages: receipt.pages, pdfBytes: receipt.bytes, pdfThumbPath: thumbPath, pdfThumbBytes: thumbBytes.byteLength, pdfUpdatedAt: now, mediaConsentAt: now })
    .where(eq(teams.id, viewer.team.id))
    .returning()
  await audit({ actorId: viewer.id, action: 'team.deck_updated', entityType: 'team', entityId: viewer.team.id, data: { pages: receipt.pages, bytes: receipt.bytes } })
  return { profile: toProfile(row), replaced: [before?.pdfPath, before?.thumbPath], published: [pdfPath, thumbPath] }
}

export async function finalizeTeamLogo(viewer: TeamViewer, stagingPath: string) {
  const prefix = teamPrefix(viewer.team.id)
  assertOwnStagingPath(stagingPath, prefix)
  const bytes = await readStaged(stagingPath)
  const kind = verifyImageBytes(bytes, 'logo')
  const [before] = await getDb().select({ logoPath: teams.logoPath }).from(teams).where(eq(teams.id, viewer.team.id))
  const logoPath = await publishVerified(prefix, 'logo', bytes, kind)
  await discard('staging', [stagingPath])
  const [row] = await getDb().update(teams).set({ logoPath, logoBytes: bytes.byteLength }).where(eq(teams.id, viewer.team.id)).returning()
  await audit({ actorId: viewer.id, action: 'team.logo_updated', entityType: 'team', entityId: viewer.team.id })
  return { profile: toProfile(row), replaced: [before?.logoPath], published: [logoPath] }
}

/**
 * The verification screenshot. Unlike the logo and deck this is published into the PRIVATE
 * `verification` bucket: it is a picture of a third-party dashboard with people's names on it, and
 * only an admin ever sees it, through a short-lived signed URL.
 */
const PROOF_STATUSES = ['draft', 'pending', 'rejected'] as const
const PROOF_NOT_NEEDED = 'Your team is already approved, so no verification screenshot is needed.'

export async function finalizeTeamProof(viewer: TeamViewer, stagingPath: string) {
  // Approval deletes the screenshot and nothing deletes one uploaded afterwards, so refuse it up front…
  if (!(PROOF_STATUSES as readonly string[]).includes(viewer.team.status)) throw new AppError('CONFLICT', PROOF_NOT_NEEDED)
  const prefix = teamPrefix(viewer.team.id)
  assertOwnStagingPath(stagingPath, prefix)
  const bytes = await readStaged(stagingPath)
  const kind = verifyImageBytes(bytes, 'proof')
  const [before] = await getDb().select({ proofPath: teams.proofPath }).from(teams).where(eq(teams.id, viewer.team.id))
  const proofPath = await publishPrivate(BUCKETS.verification, prefix, 'proof', bytes, kind)
  await discard('staging', [stagingPath])
  // …and again here, under the row lock, in case an admin approved the team while it uploaded.
  const [row] = await getDb()
    .update(teams)
    .set({ proofPath, proofBytes: bytes.byteLength, proofUploadedAt: new Date() })
    .where(and(eq(teams.id, viewer.team.id), inArray(teams.status, [...PROOF_STATUSES])))
    .returning()
  if (!row) {
    await discard(BUCKETS.verification, [proofPath])
    throw new AppError('CONFLICT', PROOF_NOT_NEEDED)
  }
  await audit({ actorId: viewer.id, action: 'team.proof_uploaded', entityType: 'team', entityId: viewer.team.id })
  return { profile: toProfile(row), replaced: [before?.proofPath], published: [proofPath] }
}

// ─── Review ─────────────────────────────────────────────────────────────────────────────

/** What is still missing before a team can be sent for review. Empty means it's ready. */
export function submitBlockers(profile: Pick<TeamProfile, 'location' | 'summary' | 'logoUrl' | 'deck' | 'hasProof'>): string[] {
  const blockers: string[] = []
  if (!profile.location?.trim()) blockers.push('Say where your team is based')
  if (!profile.summary?.trim()) blockers.push('Add a one-line summary')
  if (!profile.logoUrl) blockers.push('Add your team logo')
  if (!profile.deck) blockers.push('Upload your sponsorship deck')
  if (!profile.hasProof) blockers.push('Upload proof that you coach this team')
  return blockers
}

export const SUBMIT_TEAM_CONFLICTS = {
  teams_number_key: 'That team is already on FTC Pitfund.',
}

export async function submitTeamForReview(viewer: TeamViewer) {
  const profile = await getTeamProfile(viewer)
  const blockers = submitBlockers(profile)
  if (blockers.length > 0) {
    throw new AppError('VALIDATION', `Finish your setup first: ${blockers[0].toLowerCase()}.`)
  }
  const now = new Date()
  const [row] = await getDb()
    .update(teams)
    // Only a draft or a rejected team can be submitted, so a double-click can't re-submit a team
    // that is already in the queue and reset its place in it.
    .set({ status: 'pending', submittedAt: now, statusNote: null, updatedAt: now })
    .where(and(eq(teams.id, viewer.team.id), inArray(teams.status, ['draft', 'rejected'])))
    .returning({ id: teams.id, number: teams.number, name: teams.name })
  if (!row) throw new AppError('CONFLICT', `Team ${viewer.team.number} has already been sent for review.`)
  await audit({ actorId: viewer.id, action: 'team.submitted', entityType: 'team', entityId: row.id })
  return row
}
