'use client'

import type { DeletionImpact, SoleOwnedSharedTeam } from '@/lib/user-deletion'
import Link from 'next/link'
import { unstable_rethrow } from 'next/navigation'
import { useId, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { deleteOwnAccount, getOwnDeletionImpact } from '@/actions/account/accountActions'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

type DeleteAccountSectionProps = {
  username: string
  hasPassword: boolean
}

type DialogPhase
  = | { kind: 'loading' }
    | { kind: 'blocked', teams: SoleOwnedSharedTeam[] }
    | { kind: 'ready', impact: DeletionImpact }

function BlockedTeamsNotice({ teams }: { teams: SoleOwnedSharedTeam[] }) {
  return (
    <p>
      You are the sole owner of
      {' '}
      {teams.map((team, index) => (
        <span key={team.slug}>
          {index > 0 && ', '}
          <Link href={`/teams/${team.slug}`} className="underline">{team.name}</Link>
        </span>
      ))}
      . Transfer ownership or delete
      {' '}
      {teams.length === 1 ? 'it' : 'them'}
      , then come back to delete your account.
    </p>
  )
}

function DeletionConsequences({ impact }: { impact: DeletionImpact }) {
  const personalTeam = impact.personalCorpora > 0
    ? `Your personal team and its ${impact.personalCorpora} ${impact.personalCorpora === 1 ? 'personal corpus' : 'personal corpora'} are permanently deleted.`
    : 'Your personal team is permanently deleted.'
  return (
    <ul className="list-disc space-y-1 pl-4">
      <li>{personalTeam}</li>
      <li>You leave every shared team.</li>
      <li>Annotations you made in shared teams remain, without your name.</li>
      <li>Your username becomes available for anyone to use.</li>
      <li>You are signed out immediately on every device.</li>
      {impact.personalCorpora > 0 && (
        <li>
          <Link href="/" className="underline">Export your personal corpora</Link>
          {' '}
          first if you still need them.
        </li>
      )}
    </ul>
  )
}

export function DeleteAccountSection({ username, hasPassword }: DeleteAccountSectionProps) {
  const [open, setOpen] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  const [phase, setPhase] = useState<DialogPhase | null>(null)
  const [isPending, startTransition] = useTransition()
  const confirmationId = useId()

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen)
    if (!nextOpen) {
      setConfirmation('')
      setPhase(null)
    }
  }

  const loadImpact = async () => {
    setPhase({ kind: 'loading' })
    try {
      const result = await getOwnDeletionImpact()
      setPhase(result.blockedTeams.length
        ? { kind: 'blocked', teams: result.blockedTeams }
        : { kind: 'ready', impact: result.impact })
    } catch (error) {
      handleOpenChange(false)
      toast.error(error instanceof Error ? error.message : 'Failed to calculate the deletion impact.')
    }
  }

  const confirm = () => {
    if (phase?.kind !== 'ready') {
      return
    }
    const { impact } = phase
    startTransition(async () => {
      try {
        await deleteOwnAccount({ confirmation, expectedImpact: impact })
      } catch (error) {
        unstable_rethrow(error)
        toast.error(error instanceof Error ? error.message : 'Something went wrong. Please try again.')
      }
    })
  }

  const notice = phase === null
    ? null
    : phase.kind === 'loading'
      ? <p>Calculating deletion impact...</p>
      : phase.kind === 'blocked'
        ? <BlockedTeamsNotice teams={phase.teams} />
        : <DeletionConsequences impact={phase.impact} />

  return (
    <section className="rounded-lg border border-border bg-card p-5">
      <h2 className="mb-4 text-sm font-medium">Danger zone</h2>
      <p className="mb-4 text-sm text-muted-foreground">Permanently delete your account and its data. This cannot be undone.</p>
      <AlertDialog open={open} onOpenChange={handleOpenChange}>
        <AlertDialogTrigger asChild onClick={loadImpact}>
          <Button variant="outline" className="text-destructive hover:text-destructive">
            Delete account...
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Permanently delete account?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>Deleting your account cannot be undone.</p>
                {notice}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {phase?.kind === 'ready' && (
            <div className="space-y-2">
              {hasPassword
                ? (
                    <Label htmlFor={confirmationId}>Current password</Label>
                  )
                : (
                    <Label htmlFor={confirmationId}>
                      Type
                      {' '}
                      <strong>{`"${username}"`}</strong>
                      {' '}
                      to confirm
                    </Label>
                  )}
              <Input
                id={confirmationId}
                type={hasPassword ? 'password' : 'text'}
                value={confirmation}
                onChange={e => setConfirmation(e.target.value)}
              />
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={isPending || phase?.kind !== 'ready' || !confirmation}
              onClick={(event) => {
                event.preventDefault()
                confirm()
              }}
            >
              {isPending ? 'Working…' : 'Delete account'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
