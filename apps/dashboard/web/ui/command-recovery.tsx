import { commandId } from './command-id'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { ApiError, call, type Session } from './api'
import {
  CommandStorageProblem, clearStoredCommand, persistStoredCommand,
  readStoredCommand, resetCorruptStoredCommand, type CommandTicket,
} from './command-storage'

export interface CommandRecoveryControl {
  recovery: CommandStorageProblem | null
  recoveryNotice: string
  busy: boolean
  retryRecovery: () => void
  resetRecovery: (confirmed: boolean) => void
}

/** Shared durable command handling for network and modeled research actions. */
export function usePersistentCommand<T extends object, R>(
  session: Session, storage: string, path: string,
  bodySchema: z.ZodType<T>, responseSchema: z.ZodType<R>, definitiveStatuses: readonly number[],
) {
  const [pending, setPending] = useState<CommandTicket<T> | null>(null)
  const [ready, setReady] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [recovery, setRecovery] = useState<CommandStorageProblem | null>(null), [recoveryNotice, setRecoveryNotice] = useState('')
  const ticket = useRef<CommandTicket<T> | null>(null), running = useRef(false)
  const schema = useRef(bodySchema)
  schema.current = bodySchema

  function blocked(cause: unknown) {
    setRecovery(cause instanceof CommandStorageProblem ? cause : new CommandStorageProblem('READ_FAILED'))
    setReady(false)
    setRecoveryNotice('')
  }
  function install(saved: CommandTicket<T> | null) {
    ticket.current = saved
    setPending(saved)
    setRecovery(null)
    setReady(true)
  }
  function retryRecovery() {
    if (running.current) return
    setError('')
    setRecoveryNotice('')
    try { install(readStoredCommand(sessionStorage, storage, schema.current)) }
    catch (cause) { blocked(cause) }
  }
  function resetRecovery(confirmed: boolean) {
    if (running.current || !confirmed || !recovery?.canReset || recovery.raw === undefined) return
    try {
      if (resetCorruptStoredCommand(sessionStorage, storage, schema.current, recovery.raw, confirmed)) {
        install(null)
        setError('')
        setRecoveryNotice('Повреждённая запись удалена из этого браузера. Серверные операции не изменены.')
      }
    } catch (cause) { blocked(cause) }
  }
  useEffect(() => {
    ticket.current = null
    setPending(null)
    setReady(false)
    setError('')
    setRecoveryNotice('')
    try { install(readStoredCommand(sessionStorage, storage, schema.current)) }
    catch (cause) { blocked(cause) }
  }, [storage])

  function clear(next: CommandTicket<T>) {
    try {
      clearStoredCommand(sessionStorage, storage, schema.current, next)
      install(null)
    } catch (cause) { blocked(cause) }
  }
  async function send(body: T, accepted: (result: R) => void) {
    if (!ready || running.current) return
    running.current = true
    setBusy(true)
    setError('')
    setRecoveryNotice('')
    try {
      const next = ticket.current ?? { key: commandId(), body: schema.current.parse(body) }
      try { persistStoredCommand(sessionStorage, storage, schema.current, next) }
      catch (cause) { blocked(cause); return }
      ticket.current = next
      setPending(next)
      const result = await call(path, responseSchema, 'POST', next.body, {
        'x-csrf-token': session.csrfToken, 'idempotency-key': next.key,
      })
      clear(next)
      // A storage cleanup failure does not turn an observed server response
      // into UNKNOWN. The original ticket remains available for exact replay.
      accepted(result)
    } catch (cause) {
      setError(cause instanceof z.ZodError ? 'Проверьте параметры и причину команды.' : cause instanceof Error ? cause.message : 'Исход команды пока неизвестен.')
      if (cause instanceof ApiError && definitiveStatuses.includes(cause.status) && ticket.current) clear(ticket.current)
    } finally { running.current = false; setBusy(false) }
  }
  return { pending, ready, busy, error, send, recovery, recoveryNotice, retryRecovery, resetRecovery }
}

export function CommandRecovery({ command, label, listHref }: { command: CommandRecoveryControl; label: string; listHref: string }) {
  if (!command.recovery) return command.recoveryNotice ? <p role="status">{command.recoveryNotice}</p> : null
  return <section className="network-notice" data-testid="command-recovery" aria-label={'Восстановление команды: ' + label}>
    <h3>Восстановление команды: {label}</h3>
    <p role="alert">{command.recovery.message}</p>
    <p>Сначала сверьте список прогонов и состояние прежней операции. Сброс удаляет только повреждённую запись в этом браузере: он не отменяет серверную операцию и не устанавливает её исход.</p>
    <p><Link href={listHref}>Открыть список прогонов</Link></p>
    <button type="button" disabled={command.busy} onClick={command.retryRecovery}>Повторить чтение команды</button>
    {command.recovery.canReset && <button type="button" disabled={command.busy} onClick={() => command.resetRecovery(window.confirm(
      'Вы сверили список прогонов и состояние прежней операции? Удалится только повреждённая запись команды в этом браузере. Серверная операция не отменяется. Если её исход ещё неизвестен, нажмите «Отмена». Сбросить локальную запись?',
    ))}>Сбросить повреждённую запись</button>}
  </section>
}
