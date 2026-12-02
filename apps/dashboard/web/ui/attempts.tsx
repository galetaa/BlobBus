import { commandId } from './command-id'
import Link from 'next/link'
import { Fragment, useState, useRef, useEffect } from 'react'
import { z } from 'zod'
import {
  recoveryAttempts,
  attemptView,
  reconcileOperation,
  flushRequest,
} from '@blobbus/config/policy-view'
import { call, useRead, ApiError, type Session } from './api'
import { Copy, ErrorBox, Field, Heading, Loading } from './shared'

export function Attempts({ s }: { s: Session }) {
  const list = useRead(
    () => call('attempts', recoveryAttempts),
    s.userId + '/' + s.authRevision,
  )
  const [id, setId] = useState('')
  return (
    <>
      <Heading title="Отправки">
        {s.scopes.includes('events:read') && <Link href="/events">События и восстановление</Link>}
        <button onClick={list.refresh}>Обновить список</button>
      </Heading>
      <section className="panel">
        <h2>Ожидают подтверждения</h2>
        <ErrorBox message={list.error} />
        {!list.data && !list.error && <Loading />}
        {list.data &&
          (list.data.items.length ? (
            <ul>
              {list.data.items.map((t) => (
                <li key={t.attemptId}>
                  <Link href={'/events/attempts/' + t.attemptId}>
                    {t.state} · nonce {t.nonce} · поколение {t.generation}
                  </Link>
                  <p>
                    <code>{t.txHash}</code>
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <p>Попыток в состояниях UNKNOWN и SUBMITTED сейчас нет.</p>
          ))}
        {list.data?.hasMore && (
          <p>
            Показаны первые 50 попыток. Откройте другую попытку по её
            идентификатору.
          </p>
        )}
      </section>
      <section className="panel form">
        <Field title="Идентификатор попытки">
          <input
            value={id}
            onChange={(e) => setId(e.target.value.trim().toLowerCase())}
          />
        </Field>
        {z.uuid().safeParse(id).success && (
          <Link href={'/events/attempts/' + id}>Открыть попытку</Link>
        )}
      </section>
    </>
  )
}

const saved = z.strictObject({
  key: z.uuid(),
  body: flushRequest,
  operationId: z.uuid().optional(),
})
type Command = z.infer<typeof saved>
type View = z.infer<typeof attemptView>
export function AttemptDetail({ s, id }: { s: Session; id: string }) {
  const read = useRead(
    () => call('attempts/' + encodeURIComponent(id), attemptView),
    s.userId + '/' + s.authRevision + '/' + id,
  )
  return (
    <>
      <Heading title="Попытка отправки">
        <Link href="/events/attempts">К списку отправок</Link>
      </Heading>
      <ErrorBox message={read.error} />
      {!read.data && !read.error && <Loading />}
      <button onClick={read.refreshMetadata}>Обновить сведения</button>
      {read.data && (
        <>
          <section className="panel">
            <dl className="dispatch-facts">
              <dt>Попытка</dt>
              <dd>
                <Copy value={id} />
              </dd>
              <dt>Состояние</dt>
              <dd>{read.data.state}</dd>
              {read.data.reasonCodes.length > 0 && (
                <>
                  <dt>Причины</dt>
                  <dd>{read.data.reasonCodes.join(', ')}</dd>
                </>
              )}
              <dt>Состояние семейства</dt>
              <dd>{read.data.resolution}</dd>
              <dt>Плательщик</dt>
              <dd>
                <Copy value={read.data.payer} />
              </dd>
              <dt>Nonce</dt>
              <dd>{read.data.nonce}</dd>
              <dt>Chain ID</dt>
              <dd>{read.data.chainId}</dd>
              <dt>Registry</dt>
              <dd>
                <Copy value={read.data.registry} />
              </dd>
              <dt>Приложение</dt>
              <dd>
                <Copy value={read.data.appId} />
              </dd>
              <dt>Ревизия попытки</dt>
              <dd>{read.data.revision}</dd>
              <dt>Транспорт</dt>
              <dd>{read.data.transport}</dd>
              {read.data.batchId && (
                <>
                  <dt>Пакет событий</dt>
                  <dd>
                    <Link href={'/events/batch/' + read.data.batchId}>
                      Открыть состав пакета
                    </Link>
                  </dd>
                </>
              )}
              <dt>Выбранное поколение</dt>
              <dd>{read.data.generation}</dd>
              {read.data.hashes.map((h) => (
                <Fragment key={h.generation}>
                  <dt>Хеш поколения {h.generation}</dt>
                  <dd>
                    <Copy value={h.txHash} />
                  </dd>
                </Fragment>
              ))}
              <dt>Резерв семейства, wei</dt>
              <dd>{read.data.reservedWei}</dd>
              <dt>Финализированный расход семейства, wei</dt>
              <dd>{read.data.finalizedWei}</dd>
              <dt>Квитанция выбранной попытки</dt>
              <dd>
                {read.data.receipt ? (
                  <>
                    {read.data.receipt.success ? 'Исполнена' : 'Откат'} · блок{' '}
                    {read.data.receipt.blockNumber} ·{' '}
                    {read.data.receipt.finalized
                      ? 'финализирован'
                      : 'ожидает финальности'}{' '}
                    · {read.data.receipt.actualWei} wei{' '}
                    <Copy value={read.data.receipt.blockHash} />
                  </>
                ) : (
                  'Каноническая квитанция пока отсутствует'
                )}
              </dd>
            </dl>
            <details>
              <summary>Диагностика nonce и комиссий</summary>
              <dl className="dispatch-facts">
                <dt>Следующий локальный nonce плательщика</dt>
                <dd>{read.data.nextNonce}</dd>
                <dt>Лимит газа</dt>
                <dd>{read.data.gasLimit}</dd>
                <dt>Предел комиссии за gas, wei</dt>
                <dd>{read.data.maxFeePerGas}</dd>
                <dt>Предел приоритета за gas, wei</dt>
                <dd>{read.data.maxPriorityFeePerGas}</dd>
                {read.data.transport === 'BLOB' && (
                  <>
                    <dt>Предел комиссии за blob gas, wei</dt>
                    <dd>{read.data.maxFeePerBlobGas}</dd>
                  </>
                )}
              </dl>
            </details>
            {read.data.lastOperationId && (
              <RecentOperation
                key={read.data.lastOperationId}
                id={read.data.lastOperationId}
              />
            )}
          </section>
          {['owner', 'operator'].includes(s.role) && (
            <Reconcile
              key={s.userId + '/' + s.authRevision + '/' + id}
              s={s}
              attempt={read.data}
              refresh={read.refreshMetadata}
            />
          )}
        </>
      )}
    </>
  )
}

function RecentOperation({ id }: { id: string }) {
  const op = useRead(
    () => call('attempts/operations/' + id, reconcileOperation),
    id,
  )
  return (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open) op.refreshMetadata()
      }}
    >
      <summary>Последняя операция</summary>
      <Copy value={id} />
      <ErrorBox message={op.error} />
      {op.data && (
        <p>
          {op.data.status} ·{' '}
          {op.data.status === 'SUCCEEDED'
            ? op.data.result.state
            : op.data.status === 'FAILED'
              ? op.data.error
              : 'Ожидает сверки'}{' '}
          · {op.data.reason}
        </p>
      )}
    </details>
  )
}

function Reconcile({
  s,
  attempt,
  refresh,
}: {
  s: Session
  attempt: View
  refresh: () => void
}) {
  const storage = [
    'bb-attempt',
    s.userId,
    s.authRevision,
    attempt.appId,
    attempt.attemptId,
  ].join('/')
  const [reason, setReason] = useState(''),
    [command, setCommand] = useState<Command>(),
    [busy, setBusy] = useState(false),
    [op, setOp] = useState<z.infer<typeof reconcileOperation>>(),
    [error, setError] = useState('')
  const mounted = useRef(false),
    running = useRef(false)
  useEffect(() => {
    mounted.current = true
    try {
      const raw = sessionStorage.getItem(storage)
      if (raw) {
        const cmd = saved.parse(JSON.parse(raw))
        if (cmd.body.appId === attempt.appId) {
          setReason(cmd.body.reason)
          void run(cmd)
        }
      }
    } catch {
      setError('Не удалось прочитать сохранённую команду.')
    }
    return () => {
      mounted.current = false
    }
  }, [storage])
  async function run(cmd: Command) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError('')
    setCommand(cmd)
    try {
      sessionStorage.setItem(storage, JSON.stringify(cmd))
      const status = (id: string) =>
        call('attempts/operations/' + id, reconcileOperation)
      let result = cmd.operationId
        ? await status(cmd.operationId)
        : await call(
            'attempts/' + attempt.attemptId + '/reconcile',
            reconcileOperation,
            'POST',
            cmd.body,
            { 'idempotency-key': cmd.key, 'x-csrf-token': s.csrfToken },
          )
      if (!mounted.current) return
      if (result.attemptId !== attempt.attemptId || result.actorId !== s.userId)
        throw new Error('Сервер вернул квитанцию другой команды.')
      const accepted = { ...cmd, operationId: result.operationId }
      sessionStorage.setItem(storage, JSON.stringify(accepted))
      setCommand(accepted)
      setOp(result)
      for (let i = 0; result.status === 'PENDING' && i < 25; i++) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(250 * (i + 1), 2000)),
        )
        if (!mounted.current) return
        result = await status(result.operationId)
        if (!mounted.current) return
        setOp(result)
      }
      if (result.status !== 'PENDING') {
        sessionStorage.removeItem(storage)
        setCommand(undefined)
        setReason('')
        refresh()
      }
    } catch (e) {
      if (!mounted.current) return
      setError((e as Error).message)
      if (e instanceof ApiError && [400, 404, 409].includes(e.status)) {
        sessionStorage.removeItem(storage)
        setCommand(undefined)
        setOp(undefined)
        refresh()
      }
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const eligible = ['SUBMITTED', 'UNKNOWN'].includes(attempt.state)
  return (
    <section className="panel form">
      <h2>Сверка с сетью</h2>
      {eligible && (
        <Field title="Причина сверки">
          <input
            value={reason}
            maxLength={500}
            disabled={busy || !!command}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      )}
      {(eligible || command) && (
        <button
          disabled={busy || (!command && !reason.trim())}
          onClick={() =>
            void run(
              command ?? {
                key: commandId(),
                body: {
                  appId: attempt.appId,
                  expectedRevision: attempt.revision,
                  reason,
                },
              },
            )
          }
        >
          {command ? 'Проверить результат сверки' : 'Уточнить отправку'}
        </button>
      )}
      <ErrorBox message={error} />
      {op && (
        <div role="status">
          <p>
            {op.status === 'PENDING'
              ? 'Сверка принята'
              : op.status === 'FAILED'
                ? 'Ошибка сверки · ' + op.error
                : 'Сверка завершена · ' + op.result.state}
          </p>
          {op.status === 'SUCCEEDED' && (
            <p>
              Семейство · {op.result.familyState}. Ревизия попытки ·{' '}
              {op.result.revision}.
            </p>
          )}
          <details>
            <summary>Квитанция сверки</summary>
            <Copy value={op.operationId} />
            <dl className="dispatch-facts">
              <dt>Причина</dt>
              <dd>{op.reason}</dd>
              <dt>Инициатор</dt>
              <dd>
                <Copy value={op.actorId} />
              </dd>
              <dt>Принята</dt>
              <dd>{op.submittedAt}</dd>
              <dt>Идентификатор запроса</dt>
              <dd>
                <Copy value={op.requestId} />
              </dd>
            </dl>
          </details>
        </div>
      )}
    </section>
  )
}
