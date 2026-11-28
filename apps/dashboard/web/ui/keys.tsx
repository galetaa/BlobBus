import { useState } from 'react'
import { z } from 'zod'
import {
  call,
  date,
  useRead,
  useWrite,
  type Session,
  type Catalog,
} from './api'
import { Copy, ErrorBox, Field, Heading, Loading } from './shared'

const metadata = z.object({
  keyId: z.uuid(),
  label: z.string(),
  ownerId: z.uuid(),
  scopes: z.array(z.string()),
  appIds: z.array(z.string()),
  producerEpochs: z.array(
    z.object({ producer: z.string(), producerEpoch: z.string() }),
  ),
  serviceClasses: z.array(z.number()),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().optional(),
  revision: z.string(),
})
const page = z.object({
  items: z.array(metadata),
  nextCursor: z.string().optional(),
})
const command = z.object({
  key: metadata,
  apiKey: z.string().optional(),
  secretUnavailable: z.boolean().optional(),
})
const route = 'control/api-keys'
const actions = [
  'events:read',
  'events:publish',
  'payload:read',
  'checkpoints:publish',
  'config:read',
]
export function Keys({
  s,
  c,
  localDemo,
}: {
  s: Session
  c?: Catalog
  localDemo: boolean
}) {
  const [cursor, setCursor] = useState(''),
    [form, setForm] = useState(false),
    [remove, setRemove] = useState<z.infer<typeof metadata> | null>(null)
  const [issued, setIssued] = useState<{ secret?: string; id: string } | null>(
    null,
  )
  const w = useWrite(s.csrfToken),
    list = useRead(
      () =>
        call(
          route +
            '?limit=25' +
            (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
          page,
        ),
      s.userId + cursor,
    )
  function resetList() {
    if (cursor) setCursor('')
    else list.refresh()
  }
  return (
    <>
      <Heading title="Ключи API">
        <button
          onClick={() => {
            setIssued(null)
            setRemove(null)
            setForm(true)
          }}
        >
          Создать ключ
        </button>
      </Heading>
      {issued && (
        <section className="panel form" aria-live="polite">
          <h2>{issued.secret ? 'Новый ключ доступа' : 'Ключ уже создан'}</h2>
          <p>Key ID · {issued.id}</p>
          {issued.secret ? (
            <>
              <p>
                Сохраните ключ в закрытом файле нужного сервиса. Секрет доступен
                один раз.
              </p>
              <Copy value={issued.secret} />
            </>
          ) : (
            <p>
              Предыдущая команда выполнена. Для замены утраченного секрета
              отзовите этот ключ и создайте новый.
            </p>
          )}
          <button onClick={() => setIssued(null)}>Закрыть</button>
        </section>
      )}
      {form && (
        <form
          className="panel form"
          onSubmit={(event) => {
            event.preventDefault()
            const f = new FormData(event.currentTarget),
              value = (name: string) => String(f.get(name) ?? '')
            void w.run(
              route,
              command,
              'POST',
              {
                label: value('label'),
                ownerId: value('ownerId'),
                appIds: [value('appId')],
                scopes: [value('scope')],
                producerEpochs: [
                  {
                    producer: value('producer'),
                    producerEpoch: value('epoch'),
                  },
                ],
                serviceClasses: [Number(value('serviceClass'))],
                expiresAt: value('expiry')
                  ? new Date(value('expiry')).toISOString()
                  : null,
                reason: value('reason'),
              },
              (r) => {
                setIssued({
                  id: r.key.keyId,
                  ...(r.apiKey ? { secret: r.apiKey } : {}),
                })
                setForm(false)
                resetList()
              },
            )
          }}
        >
          <h2>Выдача ключа</h2>
          <Field title="Название ключа">
            <input required maxLength={120} name="label" />
          </Field>
          <Field title="UUID ответственного пользователя">
            <input required name="ownerId" defaultValue={s.userId} />
          </Field>
          <Field title="Приложение">
            <select name="appId">
              {s.appIds.map((id) => (
                <option key={id}>{id}</option>
              ))}
            </select>
          </Field>
          <Field title="Полномочие">
            <select required name="scope">
              {actions
                .filter((a) => s.scopes.includes(a))
                .map((a) => (
                  <option key={a}>{a}</option>
                ))}
            </select>
          </Field>
          <Field title="Адрес producer">
            <input
              required
              name="producer"
              pattern="0x[0-9a-f]{40}"
              defaultValue={c?.lanes[0]?.producer}
            />
          </Field>
          <Field title="Эпоха producer">
            <input
              required
              name="epoch"
              pattern="0|[1-9][0-9]*"
              defaultValue={c?.lanes[0]?.producerEpoch ?? '0'}
            />
          </Field>
          <Field title="Класс обслуживания">
            <select name="serviceClass" defaultValue="2">
              {[1, 2, 3].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </Field>
          <Field title="Истекает по местному времени">
            <input name="expiry" type="datetime-local" required={!localDemo} />
          </Field>
          <Field title="Причина выдачи">
            <input required name="reason" maxLength={500} />
          </Field>
          <ErrorBox message={w.error} />
          <button disabled={w.busy} className="primary">
            {w.uncertain ? 'Повторить команду' : 'Выдать ключ'}
          </button>
          <button
            type="button"
            disabled={w.busy || w.uncertain}
            onClick={() => setForm(false)}
          >
            Отмена
          </button>
        </form>
      )}
      {remove && (
        <form
          className="panel form"
          onSubmit={(event) => {
            event.preventDefault()
            const reason = String(
              new FormData(event.currentTarget).get('reason'),
            )
            void w.run(
              route + '/' + remove.keyId + '/revoke',
              command,
              'POST',
              { expectedRevision: remove.revision, reason },
              () => {
                setRemove(null)
                resetList()
              },
            )
          }}
        >
          <h2>Отзыв ключа «{remove.label}»</h2>
          <p>Последующие запросы с этим ключом будут отклонены.</p>
          <Field title="Причина отзыва">
            <input name="reason" required maxLength={500} />
          </Field>
          <ErrorBox message={w.error} />
          <button disabled={w.busy} className="primary">
            {w.uncertain ? 'Повторить команду' : 'Подтвердить отзыв'}
          </button>
          <button
            type="button"
            disabled={w.busy || w.uncertain}
            onClick={() => setRemove(null)}
          >
            Отмена
          </button>
        </form>
      )}
      <section className="panel form">
        <h2>Выданные ключи</h2>
        <ErrorBox message={list.error} />
        {!list.data && !list.error && <Loading />}
        {list.data?.items.length === 0 && (
          <p>Ключи приложения ещё не созданы.</p>
        )}
        {list.data?.items.map((k) => (
          <article key={k.keyId}>
            <h3>{k.label}</h3>
            <p>{k.keyId}</p>
            <p>
              {k.scopes.join(', ')} ·{' '}
              {k.revokedAt
                ? 'Отозван ' + date(k.revokedAt)
                : k.expiresAt
                  ? 'Срок действия до ' + date(k.expiresAt)
                  : 'Без срока действия'}
            </p>
            {!k.revokedAt && (
              <button
                disabled={form || !!remove || w.busy}
                onClick={() => {
                  setIssued(null)
                  setRemove(k)
                }}
              >
                Отозвать ключ
              </button>
            )}
          </article>
        ))}
        {list.data?.nextCursor && (
          <button onClick={() => setCursor(list.data!.nextCursor!)}>
            Следующая страница
          </button>
        )}
        {cursor && (
          <button onClick={() => setCursor('')}>На первую страницу</button>
        )}
      </section>
    </>
  )
}
