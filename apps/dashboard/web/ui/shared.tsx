import type { ReactElement, ReactNode } from 'react'
import { cloneElement, useId, useState } from 'react'
export function ErrorBox({ message }: { message?: string }) {
  return message ? (
    <p className="err" role="alert">
      {message}
    </p>
  ) : null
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
          navigator.clipboard?.writeText(value).then(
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
      {published ? 'Опубликовано локально' : 'Черновик'}
    </span>
  )
}
