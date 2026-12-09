import type { DbExecutor, DbTransaction } from '@/db/drizzle'
import { and, count, eq, inArray, ne, sql } from 'drizzle-orm'
import { auditLog, corpus, team, teamMembership, users } from '@/db/schema'
import { ForbiddenError, NotFoundError } from '@/lib/auth-utils'
import { getSoleOwnedTeamIds } from '@/lib/team-access'

export type DeletionImpact = {
  personalCorpora: number
  soleOwnedTeams: number
  teamCorpora: number
}

export type UserDeletionAudit = { actorUserId: string | null, action: 'admin.user_deleted' | 'user.deleted' }

export async function countOtherActiveAdmins(trx: DbTransaction, userId: string): Promise<number> {
  const [row] = await trx.select({ count: count() }).from(users).where(and(
    eq(users.role, 'admin'),
    eq(users.status, 'active'),
    ne(users.id, userId),
  ))
  return row?.count ?? 0
}

export async function lockAdminInvariant(trx: DbTransaction) {
  await trx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('star-q-active-admin-invariant'))`)
}

export async function assertNotFinalActiveAdmin(trx: DbTransaction, userId: string) {
  const [target] = await trx.select({ role: users.role, status: users.status }).from(users).where(eq(users.id, userId)).limit(1)
  if (target?.role === 'admin' && target.status === 'active' && await countOtherActiveAdmins(trx, userId) === 0) {
    throw new ForbiddenError('The final active administrator cannot be blocked, demoted, or deleted.')
  }
}

export async function calculateUserDeletionImpact(executor: DbExecutor, userId: string): Promise<{ impact: DeletionImpact, soleOwnedTeamIds: string[] }> {
  const [personal] = await executor.select({ count: count() })
    .from(corpus)
    .innerJoin(team, eq(team.id, corpus.ownerTeamId))
    .innerJoin(teamMembership, eq(teamMembership.teamId, team.id))
    .where(and(eq(teamMembership.userId, userId), eq(teamMembership.role, 'owner'), eq(team.kind, 'personal')))
  const soleOwnedTeamIds = await getSoleOwnedTeamIds(executor, userId)
  const [teamCorpora] = soleOwnedTeamIds.length
    ? await executor.select({ count: count() }).from(corpus).where(inArray(corpus.ownerTeamId, soleOwnedTeamIds))
    : [{ count: 0 }]
  return {
    impact: { personalCorpora: personal?.count ?? 0, soleOwnedTeams: soleOwnedTeamIds.length, teamCorpora: teamCorpora?.count ?? 0 },
    soleOwnedTeamIds,
  }
}

export async function deleteUserInTransaction(trx: DbTransaction, input: { userId: string, expectedImpact: DeletionImpact, audit: UserDeletionAudit }): Promise<void> {
  await lockAdminInvariant(trx)
  const ownerTeams = await trx.select({ teamId: teamMembership.teamId }).from(teamMembership).where(and(eq(teamMembership.userId, input.userId), eq(teamMembership.role, 'owner')))
  const ownerTeamIds = ownerTeams.map(ownerTeam => ownerTeam.teamId)
  if (ownerTeamIds.length) {
    await trx.select({ id: team.id }).from(team).where(inArray(team.id, ownerTeamIds)).orderBy(team.id).for('update')
  }
  const [lockedUser] = await trx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for('update')
  if (!lockedUser) {
    throw new NotFoundError('User not found.')
  }
  await assertNotFinalActiveAdmin(trx, input.userId)
  const personalTeamRows = await trx.select({ teamId: team.id }).from(team).where(and(inArray(team.id, ownerTeamIds), eq(team.kind, 'personal')))
  const personalTeamIds = personalTeamRows.map(row => row.teamId)
  if (personalTeamIds.length) {
    await trx.select({ id: corpus.id }).from(corpus).where(inArray(corpus.ownerTeamId, personalTeamIds)).orderBy(corpus.id).for('update')
  }
  const currentOwnerTeams = await trx.select({ teamId: teamMembership.teamId }).from(teamMembership).where(and(eq(teamMembership.userId, input.userId), eq(teamMembership.role, 'owner')))
  if (currentOwnerTeams.some(current => !ownerTeamIds.includes(current.teamId))) {
    throw new ForbiddenError('Team ownership changed while deleting this user. Review the impact and try again.')
  }
  const { impact, soleOwnedTeamIds } = await calculateUserDeletionImpact(trx, input.userId)
  if (impact.personalCorpora !== input.expectedImpact.personalCorpora
    || impact.soleOwnedTeams !== input.expectedImpact.soleOwnedTeams
    || impact.teamCorpora !== input.expectedImpact.teamCorpora) {
    throw new ForbiddenError('Deletion impact changed. Review the updated impact before trying again.')
  }
  if (soleOwnedTeamIds.length) {
    await trx.delete(team).where(inArray(team.id, soleOwnedTeamIds))
  }
  await trx.insert(auditLog).values({ actorUserId: input.audit.actorUserId, action: input.audit.action, targetType: 'user', targetId: input.userId, metadata: impact })
  await trx.delete(users).where(eq(users.id, input.userId))
}
