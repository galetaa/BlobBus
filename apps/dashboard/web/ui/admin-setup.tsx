import { useRef, useState } from 'react'
import { z } from 'zod'
import { ApiError, call, session, type Session } from './api'
import { rememberProblem } from './api-diagnostics'
import { ErrorBox, Field } from './shared'

export const setupState = z.object({
  state: z.enum(['REQUIRED', 'COMPLETE', 'DISABLED']),
  canEnablePublishing: z.boolean(),
})
const created = z.object({ created: z.literal(true), login: z.string() })

export function AdminSetup({ onSuccess, onLogin, canEnablePublishing }: {
  onSuccess: (value: Session) => void
  onLogin: (login: string) => void
  canEnablePublishing: boolean
}) {
  const [login, setLogin] = useState(''), [name, setName] = useState(''),
    [password, setPassword] = useState(''), [confirmation, setConfirmation] = useState(''),
    [code, setCode] = useState(''), [publishing, setPublishing] = useState(false),
    [visible, setVisible] = useState(false), [busy, setBusy] = useState(false),
    [error, setError] = useState(''), [blocked, setBlocked] = useState(false)
  const sending = useRef(false)
  const longEnough = [...password].length >= 12
  const matches = confirmation.length > 0 && password === confirmation
  return <main className="login setup-screen">
    <section className="loginbox setup-box" aria-labelledby="setup-title">
      <div className="brand"><b aria-hidden="true">B</b>BlobBus</div>
      <span className="eyebrow">Первый запуск</span>
      <h1 id="setup-title">Создайте администратора</h1>
      <p>Эта учётная запись будет управлять доступом и настройками сервиса.</p>
      <form onSubmit={async (event) => {
        event.preventDefault()
        if (sending.current || blocked) return
        if (!name.trim() || !longEnough || !matches || new TextEncoder().encode(password).length > 1024) {
          setError('Введите имя, пароль от 12 символов и одинаковое подтверждение пароля.')
          return
        }
        sending.current = true
        setBusy(true)
        setError('')
        let accountCreated = false
        try {
          await call('auth/setup', created, 'POST', {
            login, displayName: name.trim(), password, setupCode: code,
            allowPublishing: publishing,
          })
          accountCreated = true
          setBlocked(true)
          // Authenticate through the ordinary login route: cookie rotation,
          // expiry, CSRF material and account checks remain the same.
          const identity = await call('auth/login', session, 'POST', { login, password })
          setPassword('')
          setConfirmation('')
          setCode('')
          onSuccess(identity)
        } catch (error) {
          const problem = error instanceof ApiError ? error : null
          const show = (summary: string) => {
            if (problem) rememberProblem(summary, { ...problem.problem, summary })
            setError(summary)
          }
          if (accountCreated) {
            show('Администратор создан. Войдите с указанными логином и паролем.')
          } else if (problem?.code === 'OWNER_EXISTS') {
            setBlocked(true)
            show('Администратор уже создан в другом окне. Перейдите ко входу.')
          } else if (problem?.code === 'SETUP_CODE_INVALID') {
            show('Код настройки не подошёл. Получите код на сервере и вставьте его целиком.')
          } else if (problem?.code === 'LOGIN_RATE_LIMITED' || problem?.code === 'LOGIN_BUSY') {
            show('Слишком много попыток. Подождите минуту и повторите.')
          } else if (problem?.code === 'SETUP_GRANT_LIMIT') {
            show('В этой установке права отправки нужно назначить отдельно. Снимите разрешение отправки и создайте администратора.')
          } else if (!problem || problem.status >= 500 || problem.status === 0) {
            // A lost response may follow the durable owner commit. Never turn
            // this into another bootstrap request with changed credentials.
            setBlocked(true)
            show('Ответ сервера не получен. Аккаунт уже мог быть создан. Перейдите ко входу и используйте указанные данные.')
          } else {
            show(problem.message)
          }
        } finally {
          sending.current = false
          setBusy(false)
        }
      }}>
        <fieldset disabled={busy || blocked}>
          <legend className="sr-only">Данные администратора</legend>
          <Field title="Имя администратора"><input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} autoComplete="name" /></Field>
          <Field title="Логин"><input value={login} onChange={(e) => setLogin(e.target.value)} required pattern="[a-zA-Z0-9._\-]{3,64}" autoComplete="username" /></Field>
          <small>От 3 до 64 латинских букв, цифр, точек, дефисов или подчёркиваний.</small>
          <div className="setup-passwords">
            <Field title="Пароль"><input value={password} onChange={(e) => setPassword(e.target.value)} required minLength={12} maxLength={1024} type={visible ? 'text' : 'password'} autoComplete="new-password" /></Field>
            <Field title="Повторите пароль"><input value={confirmation} onChange={(e) => setConfirmation(e.target.value)} required minLength={12} maxLength={1024} type={visible ? 'text' : 'password'} autoComplete="new-password" /></Field>
          </div>
          <div className="setup-checklist" aria-live="polite">
            <span data-valid={longEnough}>{longEnough ? '✓' : '○'} Не менее 12 символов</span>
            <span data-valid={matches}>{matches ? '✓' : '○'} Пароли совпадают</span>
          </div>
          <label className="check"><input type="checkbox" checked={visible} onChange={(e) => setVisible(e.target.checked)} />Показать пароли</label>
          <Field title="Код первоначальной настройки"><input value={code} onChange={(e) => setCode(e.target.value.trim())} required pattern="[a-f0-9]{64}" maxLength={64} type="password" autoComplete="off" spellCheck={false} /></Field>
          <details className="setup-help"><summary>Где получить код?</summary><p>На компьютере, где запущен BlobBus, откройте каталог проекта и выполните <code>make setup-code</code>. Вставьте полученный код сюда. Он нужен только для создания первого администратора.</p></details>
          {canEnablePublishing && <label className="check setup-publishing"><input type="checkbox" checked={publishing} onChange={(e) => setPublishing(e.target.checked)} />Разрешить администратору отправлять задания</label>}
          <small>Право отправки можно изменить позже в разделе пользователей.</small>
        </fieldset>
        <ErrorBox message={error} />
        {!blocked && <button className="primary" disabled={busy}>{busy ? 'Создание аккаунта…' : 'Создать администратора и войти'}</button>}
        <button type="button" className="textbtn" disabled={busy} onClick={() => onLogin(login)}>{blocked ? 'Перейти ко входу' : 'Аккаунт уже есть? Войти'}</button>
      </form>
    </section>
  </main>
}
