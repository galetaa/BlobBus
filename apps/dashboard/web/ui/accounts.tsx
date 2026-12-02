import { CloudProfile, ProvisionMember } from './cloud-profile'
import { useState } from 'react'
import { z } from 'zod'
import {
  call,
  date,
  empty,
  roles,
  short,
  useRead,
  useWrite,
  user,
  type Catalog,
  type Session,
} from './api'
import { ErrorBox, Field, Heading, Loading } from './shared'
import { AdminSetup, setupState } from './admin-setup'
export function Login({
  onSuccess,
}: {
  onSuccess: (s: Session) => void
  environment?: { name: string; profile: string; localHttp: boolean }
}) {
  const [login, setLogin] = useState(''),
    [pass, setPass] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [manualLogin, setManualLogin] = useState(false)
  const setup = useRead(() => call('auth/setup', setupState), 'initial-setup')
  if (!manualLogin && !setup.data && !setup.error)
    return <main className="login"><div className="loginbox"><Loading /></div></main>
  if (!manualLogin && setup.data?.state === 'REQUIRED')
    return <AdminSetup onSuccess={onSuccess} canEnablePublishing={setup.data.canEnablePublishing}
      onLogin={(name) => { setLogin(name); setPass(''); setManualLogin(true); setup.refresh() }} />
  return (
    <main className="login">
      <div className="loginbox">
        <div className="brand">
          <b aria-hidden="true">B</b>BlobBus
        </div>
        <h1>Вход в систему</h1>
        <p>Войдите с рабочей учётной записью.</p>
        <form
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError('')
            try {
              const { session } = await import('./api')
              const s = await call('auth/login', session, 'POST', {
                login,
                password: pass,
              })
              setPass('')
              onSuccess(s)
            } catch (e) {
              setError((e as Error).message)
            } finally {
              setBusy(false)
            }
          }}
        >
          <Field title="Логин">
            <input
              required
              autoComplete="username"
              value={login}
              onChange={(e) => setLogin(e.target.value)}
            />
          </Field>
          <Field title="Пароль">
            <input
              type="password"
              autoComplete="current-password"
              value={pass}
              onChange={(e) => setPass(e.target.value)}
            />
          </Field>
          <ErrorBox message={error} />
          <button className="primary" disabled={busy}>
            {busy ? 'Вход…' : 'Войти'}
          </button>
        </form>
        {setup.error && <div className="setup-status-error"><p>Не удалось проверить первоначальную настройку.</p><button type="button" onClick={setup.refresh}>Проверить снова</button></div>}
        {manualLogin && setup.data?.state === 'REQUIRED' && <button type="button" className="textbtn" onClick={() => { setManualLogin(false); setup.refresh() }}>Создать первого администратора</button>}
      </div>
    </main>
  )
}
export function Profile({ s, exit }: { s: Session; exit: () => void }) {
  const w = useWrite(s.csrfToken)
  return (
    <>
      <Heading title="Профиль" />
      <section className="panel form">
        <h2>{s.displayName}</h2>
        <dl className="facts">
          {[
            ['Логин', s.login],
            ['Роль', roles[s.role]],
            ['Сессия действует до', date(s.absoluteExpiresAt)],
          ].map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const f = new FormData(e.currentTarget)
            void w.run(
              'auth/password',
              empty,
              'POST',
              { currentPassword: f.get('current'), newPassword: f.get('next') },
              exit,
            )
          }}
        >
          <h2>Изменить пароль</h2>
          <Field title="Текущий пароль">
            <input
              name="current"
              type="password"
              required={s.role !== 'owner'}
              autoComplete="current-password"
            />
          </Field>
          <Field title="Новый пароль">
            <input
              name="next"
              type="password"
              required={s.role !== 'owner'}
              minLength={s.role === 'owner' ? undefined : 12}
              autoComplete="new-password"
            />
          </Field>
          <ErrorBox message={w.error} />
          <button disabled={w.busy}>Сменить пароль</button>
        </form>
      </section>
      <CloudProfile session={s} />
    </>
  )
}
const accountPage = z.object({
  items: z.array(user),
  nextCursor: z.string().optional(),
})
const result = z.object({ user })
export function Users({ s, c }: { s: Session; c: Catalog }) {
  const [cursor, setCursor] = useState(''),
    [view, setView] = useState<'list' | 'new' | 'edit'>('list'),
    [target, setTarget] = useState<z.infer<typeof user>>()
  const r = useRead(
    () =>
      call('control/users' + (cursor ? '?cursor=' + cursor : ''), accountPage),
    cursor,
  )
  function finish() {
    setView('list')
    setTarget(undefined)
    setCursor('')
    if (!cursor) r.refresh()
  }
  if (view !== 'list')
    return (
      <AccountForm
        s={s}
        c={c}
        initial={target}
        done={finish}
        cancel={() => setView('list')}
      />
    )
  return (
    <>
      <Heading title="Пользователи">
        <button
          className="primary"
          onClick={() => {
            setTarget(undefined)
            setView('new')
          }}
        >
          Создать пользователя
        </button>
      </Heading>
      <section className="panel">
        <div className="paneltitle">
          <h2>Учётные записи</h2>
          <button onClick={r.refresh}>Обновить</button>
        </div>
        <ErrorBox message={r.error} />
        {!r.data && !r.error && <Loading />}
        {r.data && (
          <ul className="rows">
            {r.data.items.map((u) => (
              <li key={u.id}>
                <button
                  className="textbtn"
                  onClick={() => {
                    setTarget(u)
                    setView('edit')
                  }}
                >
                  <strong>{u.displayName}</strong>
                  <small>{u.login}</small>
                </button>
                <span>{roles[u.role]}</span>
                <small>{u.status === 'ACTIVE' ? 'Активна' : 'Отключена'}</small>
              </li>
            ))}
          </ul>
        )}
        {r.data?.nextCursor && (
          <button onClick={() => setCursor(r.data!.nextCursor!)}>
            Следующая страница
          </button>
        )}
      </section>
    </>
  )
}
function AccountForm({
  s,
  c,
  initial,
  done,
  cancel,
}: {
  s: Session
  c: Catalog
  initial?: z.infer<typeof user>
  done: () => void
  cancel: () => void
}) {
  const w = useWrite(s.csrfToken),
    [role, setRole] = useState(initial?.role ?? 'viewer'),
    [scopes, setScopes] = useState<string[]>(initial?.scopes ?? [])
  const [selected, setSelected] = useState<string[]>(() =>
    c.lanes.flatMap((l, i) =>
      l.serviceClasses
        .filter((k) =>
          initial?.jobGrants.some(
            (g) =>
              g.producer === l.producer &&
              g.producerEpoch === l.producerEpoch &&
              g.streamIds.includes(l.streamId) &&
              g.serviceClasses.includes(k),
          ),
        )
        .map((k) => i + '/' + k),
    ),
  )
  const toggle = (xs: string[], v: string) =>
    xs.includes(v) ? xs.filter((x) => x !== v) : [...xs, v]
  return (
    <>
      <Heading
        title={initial ? 'Изменить пользователя' : 'Новый пользователь'}
      />
      <form
        className="panel form"
        onSubmit={(e) => {
          e.preventDefault()
          const f = new FormData(e.currentTarget)
          const jobGrants = c.lanes.flatMap((l, i) => {
            const serviceClasses = l.serviceClasses.filter((k) =>
              selected.includes(i + '/' + k),
            )
            return serviceClasses.length
              ? [
                  {
                    appId: c.appId,
                    producer: l.producer,
                    producerEpoch: l.producerEpoch,
                    streamIds: [l.streamId],
                    serviceClasses,
                  },
                ]
              : []
          })
          const body = {
            displayName: f.get('displayName'),
            role,
            appIds: [c.appId],
            scopes,
            jobGrants,
            reason: f.get('reason'),
          }
          void w.run(
            'control/users' + (initial ? '/' + initial.id : ''),
            result,
            initial ? 'PATCH' : 'POST',
            initial
              ? {
                  ...body,
                  expectedRevision: initial.revision,
                  status: f.get('status'),
                }
              : {
                  ...body,
                  login: f.get('login'),
                  initialPassword: f.get('password'),
                },
            done,
          )
        }}
      >
        <fieldset disabled={w.busy}>
          <legend>Учётная запись</legend>
          {!initial && (
            <>
              <Field title="Логин">
                <input
                  name="login"
                  autoComplete="off"
                  required
                  pattern="[a-zA-Z0-9._\-]{3,64}"
                />
              </Field>
              <Field title="Начальный пароль">
                <input
                  name="password"
                  autoComplete="new-password"
                  required={role !== 'owner'}
                  minLength={role === 'owner' ? undefined : 12}
                  type="password"
                />
              </Field>
            </>
          )}
          <Field title="Имя">
            <input
              name="displayName"
              required
              maxLength={120}
              defaultValue={initial?.displayName}
            />
          </Field>
          <Field title="Роль">
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              {Object.entries(roles).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </Field>
          {initial && (
            <Field title="Состояние">
              <select name="status" defaultValue={initial.status}>
                <option value="ACTIVE">Активна</option>
                <option value="DISABLED">Отключена</option>
              </select>
            </Field>
          )}
        </fieldset>
        <fieldset>
          <legend>Разрешения</legend>
          {s.scopes.map((k) => (
            <label className="check" key={k}>
              <input
                type="checkbox"
                checked={scopes.includes(k)}
                onChange={() => setScopes(toggle(scopes, k))}
              />
              {k}
            </label>
          ))}
        </fieldset>
        {scopes.includes('jobs:publish') && (
          <fieldset>
            <legend>Потоки для публикации</legend>
            {c.lanes.map((l, i) => (
              <div key={i}>
                <small>
                  {short(l.producer)} · эпоха {l.producerEpoch} ·{' '}
                  {short(l.streamId)}
                </small>
                <div className="actions">
                  {l.serviceClasses.map((k) => (
                    <label className="check" key={k}>
                      <input
                        type="checkbox"
                        checked={selected.includes(i + '/' + k)}
                        onChange={() =>
                          setSelected(toggle(selected, i + '/' + k))
                        }
                      />
                      Класс {k}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </fieldset>
        )}
        <Field title="Причина изменения">
          <input name="reason" required maxLength={500} />
        </Field>
        <ErrorBox message={w.error} />
        <div className="actions">
          <button className="primary" disabled={w.busy}>
            {initial ? 'Сохранить изменения' : 'Создать учётную запись'}
          </button>
          <button type="button" onClick={cancel}>
            Отмена
          </button>
        </div>
      </form>
      {initial?.status === 'ACTIVE' && (
        <ProvisionMember session={s} userId={initial.id} />
      )}
    </>
  )
}
