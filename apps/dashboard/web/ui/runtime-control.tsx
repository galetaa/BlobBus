import { commandId } from './command-id'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import {
  runtimeAction,
  runtimeOperation,
  runtimeRequest,
  runtimeDetails,
} from '@blobbus/config/policy-view'
import { ApiError, call, type Session } from './api'
import { Copy, ErrorBox, Field } from './shared'

type State = z.infer<typeof runtimeDetails>
type Action = z.infer<typeof runtimeAction>
type Target = z.infer<typeof runtimeRequest>['target']
const savedCommand = z.strictObject({
  action: runtimeAction,
  body: runtimeRequest,
  key: z.uuid(),
  operationId: z.uuid().optional(),
})
type Command = z.infer<typeof savedCommand>
const targets = {
  intake: 'Приём событий',
  dispatch: 'Отправка в сеть',
  both: 'Приём и отправка',
}
const errors: Record<string, string> = {
  RUNTIME_CHANGED:
    'Ревизия управления изменилась. Откройте подтверждение заново.',
  FINALIZED_HISTORY_CONFLICT:
    'Обнаружено расхождение финализированной истории.',
  UNEXPECTED_NONCE_CONSUMED: 'Требуется расследование занятого nonce.',
  NONCE_RECONCILIATION_REQUIRED: 'Сетевой nonce требует сверки.',
  RECONCILE_REQUIRED: 'Для счёта требуется обязательная проверка.',
  DEPLOYMENT_MISMATCH:
    'Адрес контракта или параметры сети расходятся с манифестом.',
  DOMAIN_MISMATCH: 'Домен подписи расходится с манифестом.',
  SENDER_CONFIGURATION_MISMATCH: 'Конфигурация счёта расходится с установкой.',
  RESUME_CHECK_FAILED: 'Не удалось завершить проверку сети и отправителя.',
}
export function RuntimeControl({
  s,
  state,
  refresh,
}: {
  s: Session
  state: State
  refresh: () => void
}) {
  const [selection, setSelection] = useState<{
    action: Action
    target: Target
    snapshot: State
  }>()
  const [reason, setReason] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState<Command>()
  const [command, setCommand] = useState<Command>(),
    [op, setOp] = useState<z.infer<typeof runtimeOperation>>()
  const dialog = useRef<HTMLDialogElement>(null),
    running = useRef(false),
    mounted = useRef(false)
  const storageKey = ['bb-runtime', s.userId, s.authRevision, state.appId].join(
    '/',
  )
  useEffect(() => {
    mounted.current = true
    try {
      const raw = sessionStorage.getItem(storageKey)
      if (raw) {
        const saved = savedCommand.parse(JSON.parse(raw))
        if (saved.body.appId === state.appId) void submit(saved)
      }
    } catch {
      sessionStorage.removeItem(storageKey)
    }
    return () => {
      mounted.current = false
    }
  }, [storageKey])
  useEffect(() => {
    if (selection) {
      dialog.current?.showModal()
      dialog.current?.querySelector('h2')?.focus()
    }
  }, [selection])
  async function review(action: Action, target: Target) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setMessage('')
    try {
      const snapshot = await call('runtime', runtimeDetails)
      if (!mounted.current) return
      if (snapshot.appId !== state.appId)
        throw new Error('Контекст приложения изменился. Обновите страницу.')
      if (action === 'resume' && snapshot.halt)
        throw new Error(errors[snapshot.halt])

      setReason(
        conflict?.action === action && conflict.body.target === target
          ? conflict.body.reason
          : '',
      )
      setConflict(undefined)
      setMessage('')
      setSelection({ action, target, snapshot })
    } catch (e) {
      if (mounted.current) {
        setMessage((e as Error).message)
        refresh()
      }
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }
  async function submit(initial: Command) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setMessage('')
    setOp(undefined)
    setCommand(initial)
    let pending = initial
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(pending))
      let response = pending.operationId
        ? await call(
            'runtime/operations/' + pending.operationId,
            runtimeOperation,
          )
        : await call(
            'runtime/' + pending.action,
            runtimeOperation,
            'POST',
            pending.body,
            { 'idempotency-key': pending.key, 'x-csrf-token': s.csrfToken },
          )
      if (!mounted.current) return
      pending = { ...initial, operationId: response.operationId }
      sessionStorage.setItem(storageKey, JSON.stringify(pending))
      setCommand(pending)
      setOp(response)
      for (let i = 0; i < 8 && response.status === 'PENDING'; i++) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(1000, 150 * (i + 1))),
        )
        if (!mounted.current) return
        response = await call(
          'runtime/operations/' + pending.operationId,
          runtimeOperation,
        )
        if (!mounted.current) return
        setOp(response)
      }
      if (response.status !== 'PENDING') {
        setCommand(undefined)
        refresh()
      }
    } catch (e) {
      if (!mounted.current) return
      setMessage((e as Error).message)
      if (e instanceof ApiError && [400, 404, 409, 422].includes(e.status)) {
        if (e.code === 'REVISION_CONFLICT') setConflict(initial)
        sessionStorage.removeItem(storageKey)
        setCommand(undefined)
        refresh()
      }
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <section className="panel form" aria-label="Управление приёмом и отправкой">
      <h2>Управление приёмом и отправкой</h2>
      <div className="runtime-targets">
        {(['intake', 'dispatch'] as const).map((target) => {
          const paused =
            target === 'intake' ? state.intakePaused : state.dispatchPaused
          return (
            <fieldset key={target}>
              <legend>{targets[target]}</legend>
              <p>{paused ? 'Приостановлено' : 'Разрешено'}</p>
              <button
                disabled={
                  busy ||
                  (!!command && command.action !== 'resume') ||
                  (paused && !!state.halt)
                }
                onClick={() => review(paused ? 'resume' : 'pause', target)}
              >
                {(paused ? 'Возобновить ' : 'Приостановить ') +
                  (target === 'intake' ? 'приём' : 'отправку')}
              </button>
            </fieldset>
          )
        })}
      </div>
      <div className="actions">
        <button
          disabled={busy || (!!command && command.action !== 'resume')}
          onClick={() => review('pause', 'both')}
        >
          Приостановить оба процесса
        </button>
        <button
          disabled={
            busy ||
            !!command ||
            !!state.halt ||
            (!state.dispatchPaused && !state.intakePaused)
          }
          onClick={() => review('resume', 'both')}
        >
          Возобновить оба процесса
        </button>
        <button disabled={busy} onClick={refresh}>
          Обновить состояние управления
        </button>
      </div>
      {state.halt && <ErrorBox message={errors[state.halt]} />}
      {command && (
        <button disabled={busy} onClick={() => void submit(command)}>
          Уточнить результат команды
        </button>
      )}
      <ErrorBox message={message} />
      {conflict && (
        <div role="status">
          <p>
            Команда использовала ревизию {conflict.body.expectedRevision}.
            Текущая ревизия {state.revision}.
          </p>
          <button
            disabled={busy || state.revision === conflict.body.expectedRevision}
            onClick={() => review(conflict.action, conflict.body.target)}
          >
            Пересмотреть команду
          </button>
        </div>
      )}
      {op && (
        <div role="status">
          <p>
            {op.status === 'PENDING'
              ? op.action === 'resume'
                ? 'Ожидается проверка перед возобновлением.'
                : 'Команда паузы принята.'
              : op.status === 'FAILED'
                ? (errors[op.error ?? ''] ?? 'Проверка завершилась ошибкой.')
                : targets[op.target] +
                  (op.action === 'pause'
                    ? ' · пауза установлена.'
                    : ' · работа возобновлена.')}{' '}
            {op.status === 'SUCCEEDED' && 'Ревизия ' + op.result.revision + '.'}
          </p>
          <details>
            <summary>Квитанция команды</summary>
            <dl className="facts">
              <dt>Операция</dt>
              <dd>
                <Copy value={op.operationId} />
              </dd>
              <dt>Запрос</dt>
              <dd>
                <Copy value={op.requestId} />
              </dd>
              <dt>Причина</dt>
              <dd>{op.reason}</dd>
              <dt>Время приёма, UTC</dt>
              <dd>
                <time dateTime={op.submittedAt}>{op.submittedAt}</time>
              </dd>
            </dl>
          </details>
        </div>
      )}
      <dialog
        ref={dialog}
        aria-labelledby="runtime-confirm-title"
        onClose={() => setSelection(undefined)}
        className="runtime-dialog"
      >
        {selection && (
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault()
              if (!reason.trim() || busy) return
              const body = {
                appId: selection.snapshot.appId,
                target: selection.target,
                expectedRevision: selection.snapshot.revision,
                reason,
              }
              dialog.current?.close()
              void submit({
                action: selection.action,
                key: commandId(),
                body,
              })
            }}
          >
            <h2 id="runtime-confirm-title" tabIndex={-1}>
              {selection.action === 'pause'
                ? 'Подтвердить паузу'
                : 'Подтвердить возобновление'}
            </h2>
            <p>{targets[selection.target]}</p>
            <dl className="runtime-facts">
              <dt>Ревизия управления</dt>
              <dd>{selection.snapshot.revision}</dd>
              <dt>Событий в очереди</dt>
              <dd>{selection.snapshot.queueSize}</dd>
              <dt>Подписанных попыток (SIGNED)</dt>
              <dd>{selection.snapshot.signedAttempts}</dd>
              <dt>Попыток с неизвестным исходом (UNKNOWN)</dt>
              <dd>{selection.snapshot.unknownAttempts}</dd>
              <dt>Сеть</dt>
              <dd>{selection.snapshot.chainId}</dd>
              <dt>Контракт Registry</dt>
              <dd>
                <Copy value={selection.snapshot.registry} />
              </dd>
              <dt>Приложение</dt>
              <dd>
                <Copy value={selection.snapshot.appId} />
              </dd>
            </dl>
            {selection.target !== 'intake' && (
              <p>
                Уже подписанная транзакция может войти в блок. Отправитель
                продолжает сверять квитанции во время паузы.
              </p>
            )}
            <Field title="Причина команды">
              <input
                maxLength={500}
                required
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
            <button type="button" onClick={() => dialog.current?.close()}>
              Отмена
            </button>
            <button type="submit" disabled={busy || !reason.trim()}>
              Подтвердить команду
            </button>
          </form>
        )}
      </dialog>
    </section>
  )
}
