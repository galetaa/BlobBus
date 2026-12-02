import { useWorkspaceList } from './workspace-list'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { call, useRead, useWrite, type Session } from './api'
import { ErrorBox, Field, Loading, SnapshotStatus } from './shared'
import { useActivePolling } from './use-active-polling'
import { problemFor } from './api-diagnostics'

const health = z.object({
  state: z.enum(['DISABLED', 'AVAILABLE', 'UNAVAILABLE']),
  code: z.enum(['CLOUD_SCHEMA_INCOMPATIBLE', 'CLOUD_UNAVAILABLE']).optional(),
  observedAt: z.iso.datetime().optional(),
})
const profile = z.object({
  workspaceId: z.uuid(),
  revision: z.string(),
  displayName: z.string(),
  locale: z.enum(['ru', 'en']),
  timezone: z.string(),
})
const result = z.object({
  resourceId: z.uuid(),
  revision: z.string(),
  operationId: z.uuid(),
})
type Profile = z.infer<typeof profile>
export function CloudProfile({ session }: { session: Session }) {
  const status = useRead(() => call('cloud-health', health), session.userId)
  const [seenAvailable, setSeenAvailable] = useState(false)
  useEffect(() => {
    if (status.data?.state === 'AVAILABLE') setSeenAvailable(true)
    if (status.data?.state === 'DISABLED') setSeenAvailable(false)
  }, [status.data?.state])
  useActivePolling(status.refreshMetadata, session.userId + '/cloud-health', Boolean(status.error || status.data?.state === 'UNAVAILABLE'))
  return (
    <section className="panel form">
      <h2>Профиль рабочего пространства</h2>
      <ErrorBox message={status.error} />
      {status.data?.observedAt && <p className="snapshot-status">Проверка подключения: <time dateTime={status.data.observedAt}>
        {new Date(status.data.observedAt).toLocaleString('ru-RU')}
      </time>{status.stale ? ' · Новое состояние пока недоступно.' : ''}</p>}
      {!status.data && !status.error && <Loading />}
      {status.data?.state === 'DISABLED' ? (
        <p>Облачные функции отключены в этой установке.</p>
      ) : seenAvailable || status.data?.state === 'AVAILABLE' ? (
        <WorkspaceSelect session={session} />
      ) : null}
      {(status.data?.state === 'UNAVAILABLE' || status.error) && (
        <>
          <p>{status.data?.code === 'CLOUD_SCHEMA_INCOMPATIBLE'
            ? 'Схема общей базы несовместима с приложением. Владелец установки должен проверить миграции.'
            : 'Облачная база временно недоступна.'}</p>
          <button onClick={status.refresh}>Проверить подключение</button>
        </>
      )}
    </section>
  )
}
function WorkspaceSelect({ session }: { session: Session }) {
  const list = useWorkspaceList(session.userId),
    [chosen, choose] = useState('')
  const id = chosen || list.data?.items[0]?.id
  return (
    <>
      <ErrorBox message={list.error} />
      <SnapshotStatus lastSuccessAt={list.lastSuccessAt} stale={list.stale} />
      {list.data?.hasMore && (
        <button
          type="button"
          disabled={list.loading}
          onClick={() => void list.more()}
        >
          Загрузить ещё пространства
        </button>
      )}
      {!list.data && !list.error && <Loading />}
      {list.data &&
        (list.data.items.length ? (
          <Field title="Рабочее пространство">
            <select value={id} onChange={(e) => choose(e.target.value)}>
              {list.data.items.map((w) => (
                <option value={w.id} key={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <p>Нет доступных рабочих пространств.</p>
        ))}
      {list.error && <button onClick={list.refresh}>Повторить загрузку</button>}
      {id && <ProfileEditor key={id} id={id} session={session} />}
    </>
  )
}
function ProfileEditor({ id, session }: { id: string; session: Session }) {
  const path = 'workspaces/' + id + '/profile',
    r = useRead(() => call(path, profile), id),
    w = useWrite(session.csrfToken)
  const [draft, edit] = useState<Profile | null>(null),
    [saved, setSaved] = useState('')
  const { refresh } = r
  useActivePolling(r.refreshMetadata, id, Boolean(r.error))
  const value = draft ?? r.data
  return (
    <>
      <ErrorBox message={r.error === w.error || (problemFor(r.error)?.code && problemFor(r.error)?.code === problemFor(w.error)?.code) ? undefined : r.error} />
      <SnapshotStatus lastSuccessAt={r.lastSuccessAt} stale={r.stale} />
      {!value && !r.error && <Loading />}
      <button type="button" onClick={refresh}>
        Перечитать профиль
      </button>
      {value && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void w.run(
              path,
              result,
              'PATCH',
              {
                expectedRevision: value.revision,
                displayName: value.displayName,
                locale: value.locale,
                timezone: value.timezone,
              },
              (receipt) => {
                setSaved(receipt.revision)
                edit(null)
                refresh()
              },
            )
          }}
        >
          <fieldset disabled={w.busy || w.uncertain}>
            <Field title="Имя в рабочем пространстве">
              <input
                value={value.displayName}
                required
                maxLength={120}
                onChange={(e) => {
                  edit({ ...value, displayName: e.target.value })
                  setSaved('')
                }}
              />
            </Field>
            <Field title="Язык профиля">
              <select
                value={value.locale}
                onChange={(e) => {
                  edit({
                    ...value,
                    locale: e.target.value === 'en' ? 'en' : 'ru',
                  })
                  setSaved('')
                }}
              >
                <option value="ru">Русский</option>
                <option value="en">English</option>
              </select>
            </Field>
            <Field title="Часовой пояс IANA">
              <input
                value={value.timezone}
                required
                maxLength={128}
                onChange={(e) => {
                  edit({ ...value, timezone: e.target.value })
                  setSaved('')
                }}
              />
            </Field>
          </fieldset>
          {draft && r.data && draft.revision !== r.data.revision && (
            <div role="status">
              <p>
                Сохранена версия {r.data.revision}. {r.data.displayName} ·{' '}
                {r.data.locale} · {r.data.timezone}
              </p>
              <button
                type="button"
                disabled={w.uncertain}
                onClick={() => edit({ ...draft, revision: r.data!.revision })}
              >
                Сравнил, применить мои изменения поверх этой версии
              </button>
            </div>
          )}
          <ErrorBox message={w.error} />
          {saved && <p role="status">Сохранена версия {saved}.</p>}
          <button disabled={!draft || w.busy}>
            {w.uncertain ? 'Повторить сохранение' : 'Сохранить профиль'}
          </button>
        </form>
      )}
    </>
  )
}

export function ProvisionMember({
  session,
  userId,
}: {
  session: Session
  userId: string
}) {
  const h = useRead(() => call('cloud-health', health), session.userId)
  if (h.data?.state === 'DISABLED') return null
  if (h.error || h.data?.state === 'UNAVAILABLE')
    return (
      <section className="panel form">
        <h2>Доступ к рабочему пространству</h2>
        <p>Облачная база недоступна.</p>
        <button onClick={h.refresh}>Проверить подключение</button>
      </section>
    )
  return h.data?.state === 'AVAILABLE' ? (
    <MemberCommand session={session} userId={userId} />
  ) : null
}
function MemberCommand({
  session,
  userId,
}: {
  session: Session
  userId: string
}) {
  const list = useWorkspaceList(session.userId),
    w = useWrite(session.csrfToken)
  const [selected, choose] = useState(''),
    [reason, setReason] = useState(''),
    [operation, saved] = useState('')
  const available = list.data?.items.filter((item) => item.canProvision),
    id = selected || available?.[0]?.id
  return (
    <form
      className="panel form"
      onSubmit={(e) => {
        e.preventDefault()
        if (id)
          void w.run(
            'workspaces/' + id + '/memberships',
            z.object({
              operationId: z.uuid(),
              provisioningStatus: z.literal('APPLIED'),
            }),
            'POST',
            { localUserId: userId, reason },
            (r) => saved(r.operationId),
          )
      }}
    >
      <h2>Доступ к рабочему пространству</h2>
      <ErrorBox message={list.error} />
      <SnapshotStatus lastSuccessAt={list.lastSuccessAt} stale={list.stale} />
      {list.data?.hasMore && (
        <button
          type="button"
          disabled={list.loading}
          onClick={() => void list.more()}
        >
          Загрузить ещё пространства
        </button>
      )}
      {id ? (
        <>
          <fieldset disabled={w.busy || w.uncertain}>
            <Field title="Рабочее пространство для пользователя">
              <select
                value={id}
                onChange={(e) => {
                  choose(e.target.value)
                  saved('')
                }}
              >
                {available?.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field title="Причина предоставления доступа">
              <input
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value)
                  saved('')
                }}
                maxLength={500}
                required
              />
            </Field>
          </fieldset>
          <ErrorBox message={w.error} />
          <button disabled={w.busy || !reason.trim()}>
            {w.uncertain
              ? 'Повторить предоставление доступа'
              : 'Предоставить доступ'}
          </button>
          {operation && (
            <p role="status">Членство подтверждено. Операция {operation}</p>
          )}
        </>
      ) : list.data ? (
        <p>Нет доступных для администрирования пространств.</p>
      ) : null}
    </form>
  )
}
