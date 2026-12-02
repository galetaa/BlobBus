import type { ReactElement, ReactNode } from 'react'
import { cloneElement, useId, useState } from 'react'
import { problemFor, supportBundle } from './api-diagnostics'
export function ErrorBox({ message }: { message?: string }) {
  const [copied, setCopied] = useState('')
  const problem = problemFor(message)
  return message ? (
    <div className="err error-panel" role="alert">
      <p>{problem?.summary ?? message}</p>
      {problem && <>
        {problem.requestId && <p className="error-reference">Запрос <code>{problem.requestId}</code></p>}
        {problem.operationId && <p>Операция <code>{problem.operationId}</code></p>}
        {problem.retryAfterSeconds !== undefined && <p>Повторите не раньше чем через {problem.retryAfterSeconds} с.</p>}
        {Array.isArray(problem.details.fieldErrors) && problem.details.fieldErrors.length > 0 &&
          <ul>{problem.details.fieldErrors.map((field) => <li key={field.field + field.code}>Поле {field.field}: {field.code}</li>)}</ul>}
        <details>
          <summary>Безопасная диагностика</summary>
          <p>Код: <code>{problem.code}</code> · HTTP {problem.status}</p>
          <button type="button" className="quiet" onClick={async () => {
            try {
              if (!navigator.clipboard) throw Error('Clipboard unavailable')
              await navigator.clipboard.writeText(supportBundle(problem))
              setCopied('Диагностика скопирована')
            } catch { setCopied('Выделите и скопируйте текст диагностики ниже.') }
          }}>Копировать диагностику</button>
          <span role="status">{copied}</span>
          <pre className="support-bundle" tabIndex={0}>{supportBundle(problem)}</pre>
        </details>
      </>}
    </div>
  ) : null
}
export function SnapshotStatus({ lastSuccessAt, stale = false }: { lastSuccessAt?: string; stale?: boolean }) {
  if (!lastSuccessAt) return null
  return <p className={'snapshot-status' + (stale ? ' is-stale' : '')} role="status">
    {stale ? 'Данные устарели. Последняя успешная синхронизация: ' : 'Синхронизировано: '}
    <time dateTime={lastSuccessAt}>{new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(lastSuccessAt))}</time>
    {stale && ' · Изменения проверяются по актуальной версии.'}
  </p>
}
export function Loading() {
  return (
    <p role="status" className="muted">
      Загрузка…
    </p>
  )
}
export function Field({
  title,
  children,
  error,
}: {
  title: string
  error?: string
  children: ReactElement<{
    id?: string
    'aria-invalid'?: boolean
    'aria-describedby'?: string
  }>
}) {
  const id = useId()
  return (
    <div className="field">
      <label htmlFor={id}>{title}</label>
      {cloneElement(children, {
        id,
        ...(error
          ? { 'aria-invalid': true, 'aria-describedby': id + '-error' }
          : {}),
      })}
      {error && (
        <p className="err" id={id + '-error'}>
          {error}
        </p>
      )}
    </div>
  )
}
export function Heading({
  title,
  children,
}: {
  title: string
  children?: ReactNode
}) {
  return (
    <header className="heading">
      <h1>{title}</h1>
      {children}
    </header>
  )
}
export function Copy({ value }: { value: string }) {
  const [message, set] = useState('')
  return (
    <div className="copy">
      <code>{value}</code>
      <button
        type="button"
        className="quiet"
        onClick={() => {
          if (!navigator.clipboard) {
            set('Выделите значение для копирования.')
            return
          }
          navigator.clipboard.writeText(value).then(
            () => set('Скопировано'),
            () => set('Выделите значение для копирования.'),
          )
        }}
      >
        Копировать
      </button>
      <span role="status">{message}</span>
    </div>
  )
}
export function State({ published }: { published: boolean }) {
  return (
    <span className={'state ' + (published ? 'published' : '')}>
      <i aria-hidden="true" />
      {published ? 'Передано на публикацию' : 'Черновик'}
    </span>
  )
}
