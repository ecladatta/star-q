import type { DeletionImpact } from '@/lib/user-deletion'

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthenticatedUserForOnboarding } from '@/lib/auth-utils'
import { hashPassword } from '@/lib/password-auth'
import { changeOwnPassword, deleteOwnAccount } from './accountActions'

const { redirectMock, signInMock, signOutMock, transactionMock, deleteUserInTransactionMock, verifyPasswordMock, listSoleOwnedSharedTeamsMock } = vi.hoisted(() => ({
  redirectMock: vi.fn(),
  signInMock: vi.fn(),
  signOutMock: vi.fn(),
  transactionMock: vi.fn(),
  deleteUserInTransactionMock: vi.fn(),
  verifyPasswordMock: vi.fn(),
  listSoleOwnedSharedTeamsMock: vi.fn(),
}))

vi.mock('@/db/drizzle', () => ({ db: { transaction: transactionMock } }))
vi.mock('@/auth', () => ({ signIn: signInMock, signOut: signOutMock }))
vi.mock('next/navigation', () => ({ redirect: redirectMock }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/app-settings', () => ({
  APP_SETTINGS_ID: 'app-settings',
  getAppSettings: vi.fn(),
  isLocalCredentialsEnabled: vi.fn().mockReturnValue(true),
}))
vi.mock('@/lib/auth-utils', () => ({
  ForbiddenError: class ForbiddenError extends Error {},
  NotFoundError: class NotFoundError extends Error {},
  getAuthenticatedUserForOnboarding: vi.fn(),
}))
vi.mock('@/lib/password-auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/password-auth')>()),
  verifyPassword: verifyPasswordMock,
}))
vi.mock('@/lib/user-deletion', () => ({
  calculateUserDeletionImpact: vi.fn(),
  deleteUserInTransaction: deleteUserInTransactionMock,
  listSoleOwnedSharedTeams: listSoleOwnedSharedTeamsMock,
}))

type SessionUser = Awaited<ReturnType<typeof getAuthenticatedUserForOnboarding>>

const CURRENT_PASSWORD = 'correct-current'
const NEW_PASSWORD = 'brand-new-pass'

describe('changeOwnPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    verifyPasswordMock.mockImplementation(async (password: string) => password === CURRENT_PASSWORD)
    signInMock.mockResolvedValue(undefined)
    transactionMock.mockImplementation(async (fn: (trx: unknown) => Promise<void>) => fn(makeTrx()))
  })

  it('rejects a normal change when the current password is wrong', async () => {
    await mockUser(false)

    await expect(changeOwnPassword(makeForm('not-the-password', NEW_PASSWORD)))
      .rejects
      .toThrow('Current password is incorrect.')
    expect(transactionMock).not.toHaveBeenCalled()
    expect(signInMock).not.toHaveBeenCalled()
    expect(signOutMock).not.toHaveBeenCalled()
  })

  it('re-signs in and returns to the settings page after a normal change', async () => {
    await mockUser(false)

    await changeOwnPassword(makeForm(CURRENT_PASSWORD, NEW_PASSWORD))

    expect(transactionMock).toHaveBeenCalledOnce()
    expect(signInMock).toHaveBeenCalledWith('credentials', { username: 'user-1', password: NEW_PASSWORD, redirect: false })
    expect(redirectMock).toHaveBeenCalledWith('/account?password=saved')
    expect(signOutMock).not.toHaveBeenCalled()
  })

  it('lands in the app after a forced temporary-password change', async () => {
    await mockUser(true)

    await changeOwnPassword(makeForm(null, NEW_PASSWORD))

    expect(transactionMock).toHaveBeenCalledOnce()
    expect(signInMock).toHaveBeenCalledWith('credentials', { username: 'user-1', password: NEW_PASSWORD, redirect: false })
    expect(redirectMock).toHaveBeenCalledWith('/')
    expect(signOutMock).not.toHaveBeenCalled()
  })

  it('ignores a wrong current password on a forced temporary-password change', async () => {
    await mockUser(true)

    await changeOwnPassword(makeForm('not-the-password', NEW_PASSWORD))

    expect(transactionMock).toHaveBeenCalledOnce()
    expect(signInMock).toHaveBeenCalledWith('credentials', { username: 'user-1', password: NEW_PASSWORD, redirect: false })
    expect(signOutMock).not.toHaveBeenCalled()
  })

  it('falls back to the signed-out exit when the fresh sign-in is refused', async () => {
    await mockUser(false)
    signInMock.mockRejectedValueOnce(new Error('CredentialsSignin'))

    await changeOwnPassword(makeForm(CURRENT_PASSWORD, NEW_PASSWORD))

    expect(signOutMock).toHaveBeenCalledOnce()
    expect(redirectMock).toHaveBeenCalledWith('/sign-in')
  })
})

const EXPECTED_IMPACT: DeletionImpact = { personalCorpora: 1, soleOwnedTeams: 2, teamCorpora: 3 }

describe('deleteOwnAccount', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    verifyPasswordMock.mockResolvedValue(false)
    deleteUserInTransactionMock.mockResolvedValue(undefined)
    listSoleOwnedSharedTeamsMock.mockResolvedValue([])
    transactionMock.mockImplementation(async (fn: (trx: unknown) => Promise<void>) => fn(makeTrx()))
  })

  it('rejects a wrong current password before any transaction', async () => {
    mockDeletionUser('stored-hash')

    await expect(deleteOwnAccount({ confirmation: 'not-the-password', expectedImpact: EXPECTED_IMPACT }))
      .rejects
      .toThrow('Current password is incorrect.')
    expect(verifyPasswordMock).toHaveBeenCalledWith('not-the-password', 'stored-hash')
    expect(transactionMock).not.toHaveBeenCalled()
    expect(deleteUserInTransactionMock).not.toHaveBeenCalled()
    expect(signOutMock).not.toHaveBeenCalled()
    expect(redirectMock).not.toHaveBeenCalled()
  })

  it('rejects a non-matching username on an OAuth-only account', async () => {
    mockDeletionUser(null)

    await expect(deleteOwnAccount({ confirmation: 'not-my-username', expectedImpact: EXPECTED_IMPACT }))
      .rejects
      .toThrow('Type your username to confirm account deletion.')
    expect(verifyPasswordMock).not.toHaveBeenCalled()
    expect(transactionMock).not.toHaveBeenCalled()
    expect(deleteUserInTransactionMock).not.toHaveBeenCalled()
    expect(signOutMock).not.toHaveBeenCalled()
    expect(redirectMock).not.toHaveBeenCalled()
  })

  it('refuses deletion while the user is the sole owner of a shared team', async () => {
    mockDeletionUser(null)
    listSoleOwnedSharedTeamsMock.mockResolvedValue([{ name: 'Solo Team', slug: 'solo-team' }])

    await expect(deleteOwnAccount({ confirmation: 'user-1', expectedImpact: EXPECTED_IMPACT }))
      .rejects
      .toThrow('You are the sole owner of Solo Team. Transfer ownership or delete it before deleting your account.')
    expect(deleteUserInTransactionMock).not.toHaveBeenCalled()
    expect(signOutMock).not.toHaveBeenCalled()
    expect(redirectMock).not.toHaveBeenCalled()
  })

  it('delegates a confirmed deletion to deleteUserInTransaction with the audit action', async () => {
    mockDeletionUser(null)

    await deleteOwnAccount({ confirmation: 'user-1', expectedImpact: EXPECTED_IMPACT })

    expect(listSoleOwnedSharedTeamsMock).toHaveBeenCalledOnce()
    expect(listSoleOwnedSharedTeamsMock.mock.calls[0][1]).toBe('user-1')
    expect(deleteUserInTransactionMock).toHaveBeenCalledOnce()
    expect(deleteUserInTransactionMock.mock.calls[0][1]).toEqual({
      userId: 'user-1',
      expectedImpact: EXPECTED_IMPACT,
      audit: { actorUserId: null, action: 'user.deleted' },
    })
    expect(redirectMock).toHaveBeenCalledWith('/sign-in')
  })

  it('signs out and redirects to the sign-in page after deleting', async () => {
    mockDeletionUser(null)

    await deleteOwnAccount({ confirmation: 'user-1', expectedImpact: EXPECTED_IMPACT })

    expect(signOutMock).toHaveBeenCalledWith({ redirect: false })
    expect(redirectMock).toHaveBeenCalledWith('/sign-in')
    expect(signOutMock.mock.invocationCallOrder[0]).toBeLessThan(redirectMock.mock.invocationCallOrder[0])
  })
})

async function mockUser(mustChangePassword: boolean) {
  const passwordHash = await hashPassword(CURRENT_PASSWORD)
  vi.mocked(getAuthenticatedUserForOnboarding).mockResolvedValue({
    id: 'user-1',
    username: 'user-1',
    passwordHash,
    mustChangePassword,
  } as SessionUser)
}

function mockDeletionUser(passwordHash: string | null) {
  vi.mocked(getAuthenticatedUserForOnboarding).mockResolvedValue({
    id: 'user-1',
    username: 'user-1',
    passwordHash,
  } as SessionUser)
}

function makeForm(currentPassword: string | null, newPassword: string) {
  const formData = new FormData()
  if (currentPassword !== null) {
    formData.set('currentPassword', currentPassword)
  }
  formData.set('newPassword', newPassword)
  formData.set('passwordConfirmation', newPassword)
  return formData
}

function makeTrx() {
  const step: Record<string, unknown> = {}
  for (const method of ['update', 'set', 'where', 'insert', 'values']) {
    step[method] = vi.fn().mockReturnValue(step)
  }
  return step
}
