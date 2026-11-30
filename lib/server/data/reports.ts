import 'server-only'

import { and, eq, gt, isNull, sql } from 'drizzle-orm'

import { enqueueEmail, PRIORITY } from '../email/outbox'
import { absoluteUrl } from '../env'

import { reportReasonLabel } from '@/lib/shared/team'
import type { Viewer } from '@/lib/shared/viewer'

import { audit } from '../audit'
import { getDb } from '../db'
import { notifyAdmins } from '../notify'
import { AppError } from '../result'
import { emailOutbox, reports, teams, users } from '../schema'

/*
 * "Report this page" on the public team page. Anyone can report (signed in or not); BotID
 * checks the request in the action. Admins are told in the app and by an instant email.
 */

export type ReportRecord = { id: string; teamId: string; teamNumber: number; teamName: string; reason: string; details: string | null; reporter?: string | null }

export async function createReport(viewer: Viewer | null, input: { teamNumber: number; reason: string; details: string | null; email: string | null }) {
  const [team] = await getDb()
    .select({ id: teams.id, number: teams.number, name: teams.name })
    .from(teams)
    // The same rule as the public page (queryPublicTeam): an unapproved team has no page to report, and a
    // different answer for it would tell anyone that the team exists.
    .where(and(eq(teams.number, input.teamNumber), eq(teams.status, 'approved'), isNull(teams.suspendedAt)))
    .limit(1)
  if (!team) throw new AppError('NOT_FOUND', 'That team page doesn’t exist anymore.')
  const [row] = await getDb()
    .insert(reports)
    .values({
      teamId: team.id,
      reporterUserId: viewer?.id ?? null,
      reporterEmail: input.email ?? viewer?.email ?? null,
      reason: input.reason,
      details: input.details,
    })
    .returning({ id: reports.id })
  await audit({ actorId: viewer?.id ?? null, action: 'report.created', entityType: 'report', entityId: row.id, data: { teamId: team.id, reason: input.reason } })
  const report: ReportRecord = { id: row.id, teamId: team.id, teamNumber: team.number, teamName: team.name, reason: input.reason, details: input.details, reporter: viewer ? viewer.name.trim() || viewer.email : input.email }
  await notifyAdminsOfReport(report)
  return report
}

/**
 * Reports are anonymous, so their instant email is rationed: it shares the 90-a-day budget with match and
 * invite emails, and a burst of reports would otherwise push those to tomorrow. A team gets one instant
 * email a day, and at most this many reports a day are emailed. Every report still lands in the bell and in
 * the daily summary's open-report count.
 */
export const MAX_REPORT_EMAILS_PER_DAY = 5
const DAY_MS = 24 * 60 * 60 * 1000

/** Whether this report should be emailed now, judged from the `admin-report` rows of the last 24 h. */
async function reportEmailAllowed(teamNumber: number, now: Date) {
  const [row] = await getDb()
    .select({
      // dedupe keys are `report:{reportId}:admin-report:{adminId}`: one report emails every admin.
      reports: sql<number>`count(distinct split_part(${emailOutbox.dedupeKey}, ':', 2))::int`,
      sameTeam: sql<number>`count(*) filter (where ${emailOutbox.payload} ->> 'teamNumber' = ${String(teamNumber)})::int`,
    })
    .from(emailOutbox)
    .where(and(eq(emailOutbox.template, 'admin-report'), gt(emailOutbox.createdAt, new Date(now.getTime() - DAY_MS))))
  return Number(row?.sameTeam ?? 0) === 0 && Number(row?.reports ?? 0) < MAX_REPORT_EMAILS_PER_DAY
}

/**
 * Tell admins about a new report: an in-app notification for every admin, always, and the instant
 * `admin-report` email (priority 2) when the ration above allows. Call it inside the report's
 * transaction; the action drains the outbox after the response.
 */
async function notifyAdminsOfReport(report: ReportRecord, now = new Date()) {
  const href = '/admin?tab=reports'
  const notified = await notifyAdmins({
    type: 'report.created',
    title: `Team ${report.teamNumber} · ${report.teamName} was reported`,
    body: reportReasonLabel(report.reason),
    href,
  })
  if (!(await reportEmailAllowed(report.teamNumber, now))) return notified
  const admins = await getDb().select({ id: users.id, email: users.email }).from(users).where(and(eq(users.isAdmin, true), isNull(users.suspendedAt)))
  for (const admin of admins) {
    await enqueueEmail({
      to: admin.email,
      template: 'admin-report',
      data: {
        teamNumber: report.teamNumber,
        teamName: report.teamName.slice(0, 200),
        reason: reportReasonLabel(report.reason).slice(0, 200),
        details: report.details?.slice(0, 2000) ?? null,
        reporter: report.reporter?.slice(0, 200) ?? null,
        reviewUrl: absoluteUrl(href),
      },
      priority: PRIORITY.adminInstant,
      dedupeKey: `report:${report.id}:admin-report:${admin.id}`,
    })
  }
  return notified
}
