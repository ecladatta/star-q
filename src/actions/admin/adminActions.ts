'use server'

import type { UserRole } from '@/db/schema'
import type { DeletionImpact } from '@/lib/user-deletion'
import { desc, eq, getTableColumns, sql } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { db } from '@/db/drizzle'
import { appSettings, auditLog, corpus, team, users } from '@/db/schema'
import { APP_SETTINGS_ID, getAppSettings, isLocalCredentialsEnabled } from '@/lib/app-settings'
import { getRecentAuditEvents } from '@/lib/audit-log-query'
import { ForbiddenError, NotFoundError, requireAdmin } from '@/lib/auth-utils'
import { validateDisplayName, validatePassword, validateUsername, validateUserRole, withUsernameTakenError } from '@/lib/identity'
import { hashPassword } from '@/lib/password-auth'
import { ensurePersonalTeam } from '@/lib/personal-team'
import { getSoleOwnedTeamIds } from '@/lib/team-access'
import { assertNotFinalActiveAdmin, calculateUserDeletionImpact, deleteUserInTransaction, lockAdminInvariant } from '@/lib/user-deletion'

export async function getAdminSettings() {
  await requireAdmin()
  return getAppSettings()
}

export async function updateAdminSettings(input: { passwordSignupEnabled?: boolean, oauthSignupEnabled?: boolean, signinEnabled?: boolean }) {
  const actor = await requireAdmin()
  const patch: { passwordSignupEnabled?: boolean, oauthSignupEnabled?: boolean, signinEnabled?: boolean, updatedAt: Date } = { updatedAt: new Date() }
  if (typeof input.passwordSignupEnabled === 'boolean') {
    patch.passwordSignupEnabled = input.passwordSignupEnabled
  }
  if (typeof input.oauthSignupEnabled === 'boolean') {
    patch.oauthSignupEnabled = input.oauthSignupEnabled
  }
  if (typeof input.signinEnabled === 'boolean') {
    patch.signinEnabled = input.signinEnabled
  }
  await db.transaction(async (trx) => {
    await trx.update(appSettings).set(patch).where(eq(appSettings.id, APP_SETTINGS_ID))
    await trx.insert(auditLog).values({ actorUserId: actor.userId, action: 'instance.settings_updated', targetType: 'instance', targetId: APP_SETTINGS_ID, metadata: input })
  })
  revalidatePath('/admin/settings')
}

export async function getAdminUsers() {
  await requireAdmin()
  return db.select({
    id: users.id,
    username: users.username,
    name: users.name,
    role: users.role,
    status: users.status,
    hasPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`,
    mustChangePassword: users.mustChangePassword,
    lastSignedInAt: users.lastSignedInAt,
    createdAt: users.createdAt,
  }).from(users).orderBy(desc(users.createdAt))
}

export async function getAdminUser(userId: string) {
  await requireAdmin()
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1)
  if (!user) {
    throw new NotFoundError('User not found.')
  }
  return user
}

export async function createAdminManagedUser(input: { username: string, name: string, temporaryPassword: string, role: UserRole }) {
  const actor = await requireAdmin()
  if (!isLocalCredentialsEnabled()) {
    throw new ForbiddenError('Local accounts are disabled for this deployment.')
  }
  const username = validateUsername(input.username)
  const name = validateDisplayName(input.name)
  const role = validateUserRole(input.role)
  const passwordHash = await hashPassword(validatePassword(input.temporaryPassword))
  const createdUser = await withUsernameTakenError(() => db.transaction(async (trx) => {
    const [created] = await trx.insert(users).values({
      username,
      name,
      passwordHash,
      mustChangePassword: true,
      role,
    }).returning()
    await trx.insert(auditLog).values({ actorUserId: actor.userId, action: 'admin.user_created', targetType: 'user', targetId: created.id, metadata: { role } })
    await ensurePersonalTeam(trx, created.id)
    return created
  }))
  revalidatePath('/admin/users')
  return createdUser
}

export async function updateAdminManagedUser(userId: string, input: { username: string, name: string, role: UserRole }) {
  const actor = await requireAdmin()
  const username = validateUsername(input.username)
  const name = validateDisplayName(input.name)
  const role = validateUserRole(input.role)
  await withUsernameTakenError(() => db.transaction(async (trx) => {
    await lockAdminInvariant(trx)
    const [existing] = await trx.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId)).limit(1)
    if (!existing) {
      throw new NotFoundError('User not found.')
    }
    if (existing.role === 'admin' && role !== 'admin') {
      await assertNotFinalActiveAdmin(trx, userId)
    }
    await trx.update(users).set({ username, name, role, sessionVersion: sql`${users.sessionVersion} + 1`, updatedAt: new Date() }).where(eq(users.id, userId))
    await trx.insert(auditLog).values({ actorUserId: actor.userId, action: 'admin.user_updated', targetType: 'user', targetId: userId, metadata: { role } })
  }))
  revalidatePath('/admin/users')
}

export async function setUserBlocked(userId: string, blocked: boolean) {
  const actor = await requireAdmin()
  if (actor.userId === userId && blocked) {
    throw new ForbiddenError('Administrators cannot block their own current account.')
  }
  const changed = await db.transaction(async (trx) => {
    await lockAdminInvariant(trx)
    await trx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update')
    if (blocked) {
      await assertNotFinalActiveAdmin(trx, userId)
      if ((await getSoleOwnedTeamIds(trx, userId, 'shared')).length) {
        throw new ForbiddenError('Appoint another active team owner before blocking this user.')
      }
    }
    const updated = await trx.update(users).set({
      status: blocked ? 'blocked' : 'active',
      blockedAt: blocked ? new Date() : null,
      blockedByUserId: blocked ? actor.userId : null,
      sessionVersion: sql`${users.sessionVersion} + 1`,
      updatedAt: new Date(),
    }).where(eq(users.id, userId)).returning({ id: users.id })
    if (!updated.length) {
      throw new NotFoundError('User not found.')
    }
    await trx.insert(auditLog).values({ actorUserId: actor.userId, action: blocked ? 'admin.user_blocked' : 'admin.user_unblocked', targetType: 'user', targetId: userId })
    return updated
  })
  revalidatePath('/admin/users')
  return changed
}

export async function resetUserPassword(userId: string, temporaryPassword: string) {
  const actor = await requireAdmin()
  if (!isLocalCredentialsEnabled()) {
    throw new ForbiddenError('Local accounts are disabled for this deployment.')
  }
  const passwordHash = await hashPassword(validatePassword(temporaryPassword))
  const changed = await db.transaction(async (trx) => {
    const updated = await trx.update(users).set({
      passwordHash,
      mustChangePassword: true,
      sessionVersion: sql`${users.sessionVersion} + 1`,
      failedLoginAttempts: 0,
      lockedUntil: null,
      updatedAt: new Date(),
    }).where(eq(users.id, userId)).returning({ id: users.id })
    if (!updated.length) {
      throw new NotFoundError('User not found.')
    }
    await trx.insert(auditLog).values({ actorUserId: actor.userId, action: 'admin.password_reset', targetType: 'user', targetId: userId })
    return updated
  })
  revalidatePath('/admin/users')
  return changed
}

export async function getUserDeletionImpact(userId: string): Promise<DeletionImpact> {
  await requireAdmin()
  const [target] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1)
  if (!target) {
    throw new NotFoundError('User not found.')
  }
  return (await calculateUserDeletionImpact(db, userId)).impact
}

export async function deleteAdminManagedUser(userId: string, expectedImpact: DeletionImpact) {
  const actor = await requireAdmin()
  if (actor.userId === userId) {
    throw new ForbiddenError('Administrators cannot delete their own current account.')
  }
  await db.transaction(trx => deleteUserInTransaction(trx, { userId, expectedImpact, audit: { actorUserId: actor.userId, action: 'admin.user_deleted' } }))
  revalidatePath('/admin/users')
  revalidatePath('/teams')
  revalidatePath('/')
  redirect('/admin/users')
}

export async function getAdminAuditLog(filters?: { q?: string, action?: string }) {
  await requireAdmin()
  return getRecentAuditEvents(filters)
}

export async function deleteAdminTeam(teamId: string) {
  const actor = await requireAdmin()
  await db.transaction(async (trx) => {
    const [foundTeam] = await trx.select({ id: team.id, kind: team.kind }).from(team).where(eq(team.id, teamId)).for('update')
    if (!foundTeam) {
      throw new NotFoundError('Team not found.')
    }
    if (foundTeam.kind === 'personal') {
      throw new ForbiddenError('Personal teams cannot be deleted. Delete the user instead.')
    }
    const deleted = await trx.delete(team).where(eq(team.id, teamId)).returning({ id: team.id })
    if (!deleted.length) {
      throw new NotFoundError('Team not found.')
    }
    await trx.insert(auditLog).values({ actorUserId: actor.userId, action: 'team.deleted', targetType: 'team', targetId: teamId })
  })
  revalidatePath('/admin/teams')
  revalidatePath('/admin/corpora')
  revalidatePath('/teams')
  revalidatePath('/')
}

export async function getAdminTeams() {
  await requireAdmin()
  return db.select().from(team).orderBy(desc(team.createdAt))
}

export async function getAdminCorpora() {
  await requireAdmin()
  return db
    .select({
      ...getTableColumns(corpus),
      ownerName: team.name,
      ownerIdentifier: team.slug,
    })
    .from(corpus)
    .leftJoin(team, eq(team.id, corpus.ownerTeamId))
    .orderBy(desc(corpus.createdAt))
}
