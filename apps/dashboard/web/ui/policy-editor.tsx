import { commandId } from './command-id'
import {
  limitFields,
  amountUnit,
  amountLabel,
  inputAmount,
  exactAmount,
} from './policy-budget'
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/router'
import Link from 'next/link'
import { z } from 'zod'
import {
  senderLimits,
  type SenderLimits,
  policyOperation,
  policyView,
  policyHistoryPage,
  policyRequests,
  policyAction,
  type PolicyAction,
} from '@blobbus/config/policy-view'
import { ApiError, call, type Session } from './api'
import { ErrorBox, Field, Loading } from './shared'
import { confirmPendingChanges, useUnsavedChanges } from './unsaved-changes'

type View = z.infer<typeof policyView>
const fields = {
  urgentMs: 'Срочный срок, мс',
  standardMs: 'Стандартный срок, мс',
  bulkMs: 'Массовый срок, мс',
  globalCap: 'Общий лимит очереди',
  producerCap: 'Лимит очереди производителя',
  globalRate: 'Общая скорость срочного приёма, байт/с',
  globalBurst: 'Общий запас, байт',
  producerRate: 'Скорость производителя, байт/с',
  producerBurst: 'Запас производителя, байт',
}
const changeLabels: Record<string, string> = {
  ...fields,
  scheduler: 'Планировщик',
  ...Object.fromEntries(
    limitFields.map(([key, label]) => ['money.' + key, label]),
  ),
}
const states = {
  DRAFT: 'Черновик',
  VALIDATED: 'Проверена',
  ACTIVE: 'Действует',
  RETIRED: 'Заменена',
}
const savedCommand = z.strictObject({
  key: z.uuid(),
  action: policyAction,
  path: z
    .string()
    .regex(/^policy-versions(?:\/[1-9][0-9]*(?:\/(?:validate|activate))?)?$/),
  body: z.record(z.string(), z.unknown()),
  operationId: z.uuid().optional(),
})
type Command = z.infer<typeof savedCommand>

export function PolicyHistory() {
  const [page, setPage] = useState<z.infer<typeof policyHistoryPage>>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  async function load(cursor?: string) {
    setBusy(true)
    setError('')
    try {
      setPage(
        await call(
          'policy-versions?limit=20' +
            (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
          policyHistoryPage,
        ),
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="panel form">
      <h2>История версий</h2>
      <button disabled={busy} onClick={() => void load()}>
        {page ? 'Обновить историю' : 'Открыть историю'}
      </button>
      <ErrorBox message={error} />
      {busy && <Loading />}
      {page && (
        <>
          <ul>
            {page.items.map((v) => (
              <li key={v.version}>
                <Link href={'/streams/policy?version=' + v.version}>
                  Версия {v.version} · {states[v.state]}
                </Link>
              </li>
            ))}
          </ul>
          {page.nextCursor && (
            <button disabled={busy} onClick={() => void load(page.nextCursor)}>
              Следующая страница
            </button>
          )}
        </>
      )}
    </section>
  )
}

export function PolicyEditor({
  s,
  view,
  active,
  deploymentLimits,
  refresh,
}: {
  s: Session
  view: View
  active: number
  deploymentLimits?: SenderLimits | undefined
  refresh: () => void
}) {
  const [moneyEdits, setMoneyEdits] = useState<Partial<SenderLimits>>({})
  const [scaled, setScaled] = useState(false)
  const baseLimits = view.document.money ?? deploymentLimits
  const router = useRouter()
  const [reason, setReason] = useState(''),
    [values, setValues] = useState(() =>
      Object.fromEntries(
        (Object.keys(fields) as (keyof typeof fields)[]).map((k) => [
          k,
          String(view.document[k]),
        ]),
      ),
    ),
    [algorithm, setAlgorithm] = useState(
      view.document.scheduler?.algorithm ?? '',
    ),
    [weights, setWeights] = useState(
      JSON.stringify(view.document.scheduler?.weights ?? {}),
    ),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [status, setStatus] = useState(''),
    [server, setServer] = useState<View>(),
    [latestActive, setLatestActive] = useState<number>(),
    [saved, setSaved] = useState<Command | null>(null),
    [storageReady, setStorageReady] = useState(false),
    [storageIssue, setStorageIssue] = useState<{ message: string; raw?: string } | null>(null)
  const key = ['bb-policy-command', s.userId, s.authRevision, view.appId].join(
    '/',
  )
  const running = useRef(false),
    mounted = useRef(false),
    committed = useRef(false)
  const draft = view.state === 'DRAFT'
  let dirty = reason.length > 0
  if (draft) {
    try { dirty ||= Object.keys(editValues()).length > 0 }
    catch { dirty = true } // An incomplete/invalid input is still a user's edit.
  }
  // A submitted command is already durable in sessionStorage and restores by
  // operationId. The guard protects only edits that have not been submitted.
  dirty = dirty && saved === null && !committed.current
  const protection = useUnsavedChanges(dirty)
  const write = (v: Command | null) => {
    if (v) sessionStorage.setItem(key, JSON.stringify(v))
    else sessionStorage.removeItem(key)
    setSaved(v)
  }
  function readCommand() {
    if (running.current) return
    setStorageReady(false)
    try {
      const raw = sessionStorage.getItem(key)
      let parsed: Command | null = null
      if (raw !== null) {
        try { parsed = savedCommand.parse(JSON.parse(raw)) }
        catch {
          setStorageIssue({
            message: 'Сохранённая команда политики повреждена или имеет несовместимый формат. Исход прежней операции пока не установлен.',
            raw,
          })
          return
        }
      }
      setSaved(parsed)
      setStorageIssue(null)
      setStorageReady(true)
      if (parsed?.operationId) void send(parsed)
    } catch {
      setStorageIssue({ message: 'Нет доступа к сохранённой команде политики в браузере. Разрешите доступ к хранилищу и повторите чтение.' })
    }
  }
  function resetCommand() {
    if (running.current || storageIssue?.raw === undefined || !window.confirm(
      'Вы сверили историю версий и исход прежней операции? Удалится только повреждённая запись в этом браузере. Серверная операция не отменяется. Если её исход ещё неизвестен, нажмите «Отмена». Сбросить локальную запись?',
    )) return
    try {
      // A newer command must survive an older reset confirmation.
      if (sessionStorage.getItem(key) === storageIssue.raw) sessionStorage.removeItem(key)
      readCommand()
    } catch {
      setStorageReady(false)
      setStorageIssue({ ...storageIssue, message: 'Браузер не разрешил удалить повреждённую запись. Новые команды заблокированы; разрешите доступ к хранилищу и повторите чтение.' })
    }
  }
  useEffect(() => {
    mounted.current = true
    readCommand()
    return () => {
      mounted.current = false
    }
    // Re-open only the command bound to this local session and application.
  }, [key])
  async function send(command: Command) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError('')
    setStatus('Ожидается подтверждение publisher.')
    try {
      let op = command.operationId
        ? await call(
            'policy-operations/' + command.operationId,
            policyOperation,
          )
        : await call(
            command.path,
            policyOperation,
            command.action === 'edit' ? 'PATCH' : 'POST',
            command.body,
            { 'idempotency-key': command.key, 'x-csrf-token': s.csrfToken },
          )
      if (!mounted.current) return
      write({ ...command, operationId: op.operationId })
      for (
        let i = 0;
        i < 20 && op.status === 'PENDING' && mounted.current;
        i++
      ) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(3000, 250 * (i + 1))),
        )
        if (!mounted.current) return
        op = await call('policy-operations/' + op.operationId, policyOperation)
      }
      if (!mounted.current) return
      if (op.status === 'PENDING') {
        setStatus('Команда принята. Результат пока уточняется.')
        return
      }
      write(null)
      if (op.status === 'FAILED')
        throw new Error('Команда завершилась ошибкой: ' + op.error)
      committed.current = true
      protection.committed()
      setReason('')
      setStatus('Команда выполнена.')
      await router.push('/streams/policy?version=' + op.version)
      refresh()
    } catch (e) {
      if (!mounted.current) return
      setError((e as Error).message)
      if (e instanceof ApiError && e.status < 500 && e.status !== 429) {
        write(null)
        setStatus('')
        if (e.status === 409) {
          try {
            const [v, a] = await Promise.all([
              call('policy-versions/' + view.version, policyView),
              call('policy-versions/current', policyView),
            ])
            if (mounted.current) {
              setServer(v)
              setLatestActive(a.version)
            }
          } catch {
            if (mounted.current) setStatus('Свежая ревизия пока недоступна.')
          }
        }
      } else setStatus('Результат команды уточняется.')
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }
  function editValues() {
    const changes: Record<string, unknown> = {}
    for (const k of Object.keys(fields) as (keyof typeof fields)[]) {
      if (!/^[1-9][0-9]{0,9}$/.test(values[k] ?? ''))
        throw new Error('Проверьте поле «' + fields[k] + '».')
      const v = Number(values[k])
      if (v !== view.document[k]) changes[k] = v
    }
    if (algorithm) {
      const w = JSON.parse(weights)
      if (
        algorithm !== view.document.scheduler?.algorithm ||
        JSON.stringify(w) !== JSON.stringify(view.document.scheduler.weights)
      )
        changes.scheduler = { algorithm, weights: w }
    }
    if (baseLimits) {
      const next = { ...baseLimits }
      for (const [key] of limitFields)
        if (moneyEdits[key] !== undefined)
          next[key] = exactAmount(key, moneyEdits[key]!, scaled)
      if (limitFields.some(([key]) => next[key] !== baseLimits[key]))
        changes.money = senderLimits.parse(next)
    }
    return changes
  }
  function switchUnits(next: boolean) {
    try {
      const converted: Partial<SenderLimits> = {}
      for (const [key] of limitFields)
        if (moneyEdits[key] !== undefined) {
          converted[key] = inputAmount(
            key,
            exactAmount(key, moneyEdits[key]!, scaled),
            next,
          )
        }
      setMoneyEdits(converted)
      setScaled(next)
      setError('')
    } catch (e) {
      setError((e as Error).message)
    }
  }
  function start(action: PolicyAction) {
    if (!storageReady || storageIssue || saved || running.current) return
    try {
      const changes = draft ? editValues() : {}
      if (action === 'validate' && Object.keys(changes).length)
        throw new Error('Сохраните изменения перед проверкой.')
      const body = policyRequests[action].parse({
        appId: view.appId,
        expectedRevision: view.revision,
        reason,
        ...(action === 'create'
          ? { changes: {}, baseVersion: view.version }
          : action === 'edit'
            ? { changes }
            : action === 'activate'
              ? { expectedActiveVersion: active }
              : {}),
      })
      const command = {
        key: commandId(),
        action,
        body,
        path:
          'policy-versions' +
          (action === 'create'
            ? ''
            : '/' + view.version + (action === 'edit' ? '' : '/' + action)),
      }
      write(command)
      void send(command)
    } catch (e) {
      setError(
        e instanceof z.ZodError
          ? 'Проверьте причину, изменённые значения и диапазоны полей.'
          : (e as Error).message,
      )
    }
  }
  const disabled = busy || !storageReady || storageIssue !== null || saved !== null
  return (
    <section className="panel form">
      <h2>{draft ? 'Редактирование черновика' : 'Управление версией'}</h2>
      {dirty && <p role="status" className="snapshot-status is-stale">Есть несохранённые изменения политики.</p>}
      {draft && (
        <fieldset disabled={disabled}>
          {(Object.keys(fields) as (keyof typeof fields)[]).map((k) => (
            <Field key={k} title={fields[k]}>
              <input
                inputMode="numeric"
                value={values[k]}
                onChange={(e) => setValues({ ...values, [k]: e.target.value })}
              />
            </Field>
          ))}
          {baseLimits && (
            <fieldset>
              <legend>Бюджет и комиссии</legend>
              <Field title="Единицы денежных сумм">
                <select
                  value={scaled ? 'scaled' : 'wei'}
                  onChange={(e) => switchUnits(e.target.value === 'scaled')}
                >
                  <option value="wei">Wei</option>
                  <option value="scaled">ETH и Gwei</option>
                </select>
              </Field>

              {limitFields.map(([key, label]) => (
                <Field key={key} title={amountLabel(key, label, scaled)}>
                  <input
                    inputMode={
                      scaled && key !== 'maxGasLimit' ? 'decimal' : 'numeric'
                    }
                    maxLength={80}
                    value={
                      moneyEdits[key] ??
                      inputAmount(key, baseLimits[key], scaled)
                    }
                    onChange={(e) =>
                      setMoneyEdits({ ...moneyEdits, [key]: e.target.value })
                    }
                  />
                </Field>
              ))}
            </fieldset>
          )}
          <Field title="Алгоритм планировщика">
            <select
              value={algorithm}
              onChange={(e) => setAlgorithm(e.target.value)}
            >
              {!view.document.scheduler && (
                <option value="">FIFO с проверкой срока</option>
              )}
              <option>EDF_DRR</option>
              <option>blobbus_v1</option>
            </select>
          </Field>
          {algorithm && (
            <Field title="Веса производителей (JSON, адрес и вес 1–100)">
              <textarea
                value={weights}
                onChange={(e) => setWeights(e.target.value)}
              />
            </Field>
          )}
        </fieldset>
      )}
      {view.validationReport && (
        <>
          <h3>Проверка очереди</h3>
          <p>
            Принятых событий: {view.validationReport.selectedEvents}.
            Производителей сверх нового лимита:{' '}
            {view.validationReport.producersAboveCap}.
          </p>
          {view.validationReport.budget && (
            <dl className="facts">
              <dt>Бюджет после активации, wei</dt>
              <dd>{view.validationReport.budget.limits.totalBudgetWei}</dd>
              <dt>Бюджет в ETH</dt>
              <dd>
                {amountUnit(
                  'totalBudgetWei',
                  view.validationReport.budget.limits.totalBudgetWei,
                )}
              </dd>
              <dt>Зарезервировано на момент проверки, wei</dt>
              <dd>{view.validationReport.budget.reservedWei}</dd>
              <dt>Окончательно списано на момент проверки, wei</dt>
              <dd>{view.validationReport.budget.finalizedWei}</dd>
              <dt>Доступно по снимку, wei</dt>
              <dd>{view.validationReport.budget.remainingWei}</dd>
            </dl>
          )}
          {view.validationReport.budget?.overcommitted && (
            <p role="status">
              Новый бюджет ниже суммы резервов и окончательных списаний. Новые
              отправки будут заблокированы.
            </p>
          )}
          {view.validationReport.globalCapExceeded && (
            <p role="status">
              Общий лимит ниже текущей очереди. Приём возобновится при
              освобождении места.
            </p>
          )}
          <p>
            Изменённые параметры:{' '}
            {view.validationReport.changedFields
              .map((key) => changeLabels[key] ?? key)
              .join(' · ') || 'нет'}
            .
          </p>
        </>
      )}
      <Field title="Причина изменения">
        <input
          maxLength={500}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          disabled={disabled}
        />
      </Field>
      {draft ? (
        <>
          <button disabled={disabled} onClick={() => start('edit')}>
            Сохранить черновик
          </button>
          <button disabled={disabled} onClick={() => start('validate')}>
            Проверить политику
          </button>
        </>
      ) : (
        <button disabled={disabled} onClick={() => start('create')}>
          Создать черновик на основе версии {view.version}
        </button>
      )}
      {view.state === 'VALIDATED' && (
        <button disabled={disabled} onClick={() => start('activate')}>
          Активировать версию {view.version}
        </button>
      )}
      {status && <p role="status">{status}</p>}
      <ErrorBox message={error} />
      {storageIssue && (
        <section className="network-notice" aria-label="Восстановление команды политики">
          <p role="alert">{storageIssue.message}</p>
          <p>Сначала сверьте историю версий и состояние прежней операции. Сброс удаляет только повреждённую запись в этом браузере и не изменяет серверную операцию.</p>
          <button type="button" disabled={busy} onClick={readCommand}>Повторить чтение команды</button>
          {storageIssue.raw !== undefined && (
            <button type="button" disabled={busy} onClick={resetCommand}>Сбросить повреждённую запись</button>
          )}
        </section>
      )}
      {server && (
        <div>
          <p>
            На сервере версия {server.version}, ревизия {server.revision}.
            Действующая версия {latestActive}.
          </p>
          {(Object.keys(fields) as (keyof typeof fields)[])
            .filter((k) => String(server.document[k]) !== values[k])
            .map((k) => (
              <p key={k}>
                {fields[k]} · В форме {values[k]}, на сервере{' '}
                {server.document[k]}.
              </p>
            ))}
          {baseLimits &&
            limitFields
              .filter(
                ([k]) =>
                  inputAmount(
                    k,
                    (server.document.money ?? deploymentLimits)?.[k] ??
                      baseLimits[k],
                    scaled,
                  ) !==
                  (moneyEdits[k] ?? inputAmount(k, baseLimits[k], scaled)),
              )
              .map(([k, title]) => (
                <p key={k}>
                  {amountLabel(k, title, scaled)} · В форме{' '}
                  {moneyEdits[k] ?? inputAmount(k, baseLimits[k], scaled)}, на
                  сервере{' '}
                  {inputAmount(
                    k,
                    (server.document.money ?? deploymentLimits)?.[k] ??
                      baseLimits[k],
                    scaled,
                  )}
                  .
                </p>
              ))}
          <button onClick={() => { if (confirmPendingChanges()) refresh() }}>Перечитать версию</button>
        </div>
      )}
      {saved && !busy && storageReady && !storageIssue && (
        <button onClick={() => void send(saved)}>
          {saved.operationId
            ? 'Проверить результат'
            : 'Повторить прежнюю команду'}
        </button>
      )}
    </section>
  )
}
