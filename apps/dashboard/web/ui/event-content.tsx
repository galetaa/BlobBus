import { useEffect, useRef, useState } from 'react'
import { readerEvent, readerRecordContent } from '@blobbus/config/reader-view'
import type { z } from 'zod'
import { call } from './api'
import { Copy, ErrorBox, Field } from './shared'

type Content = z.infer<typeof readerRecordContent>

function payloadBytes(hex: string) {
  const bytes = new Uint8Array((hex.length - 2) / 2)
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = parseInt(hex.slice(2 + 2 * i, 4 + 2 * i), 16)
  return bytes
}

function Preview({ content }: { content: Content }) {
  const bytes = payloadBytes(content.payload)
  const truncated = bytes.length > 4096
  let text: string, format: string
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    text = decoder.decode(bytes)
    if (truncated)
      text = decoder.decode(bytes.subarray(0, 4096), { stream: true })
    format = 'UTF-8'
  } catch {
    text = content.payload.slice(0, 2 + 4096 * 2)
    format = 'Hex'
  }
  return (
    <>
      <h3>Содержимое · {format}</h3>
      <p>
        {truncated
          ? `Предпросмотр ограничен первыми 4096 из ${bytes.length} байт.`
          : `Размер в байтах: ${bytes.length}.`}
      </p>
      {bytes.length > 0 ? (
        <pre className="event-preview" dir="auto">
          {text}
        </pre>
      ) : (
        <p>Payload пуст.</p>
      )}
      <h3>Сохранённая подпись</h3>
      <Copy value={content.signature} />
      <h3>Хеш подписи</h3>
      <Copy value={content.signatureHash} />
    </>
  )
}

function ContentActions({
  id,
  signatureHash,
}: {
  id: string
  signatureHash: string
}) {
  const [content, setContent] = useState<Content>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  async function load(download: boolean) {
    setBusy(true)
    setError('')
    try {
      const hash = download ? content?.signatureHash : signatureHash
      const next = await call(
        'events/' +
          id +
          '/content' +
          (hash ? '?signatureHash=' + encodeURIComponent(hash) : ''),
        readerRecordContent,
      )
      if (!active.current) return
      if (download) {
        const url = URL.createObjectURL(
          new Blob([payloadBytes(next.payload)], {
            type: 'application/octet-stream',
          }),
        )
        const link = document.createElement('a')
        link.href = url
        link.download = id + '.bin'
        link.click()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      } else {
        setContent(next)
      }
    } catch (e) {
      if (active.current) {
        setContent(undefined)
        setError((e as Error).message)
      }
    } finally {
      if (active.current) setBusy(false)
    }
  }
  return (
    <>
      {content ? (
        <>
          <Preview content={content} />
          <div className="actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => void load(true)}
            >
              Скачать payload
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setContent(undefined)}
            >
              Скрыть содержимое
            </button>
          </div>
        </>
      ) : (
        <button type="button" disabled={busy} onClick={() => void load(false)}>
          Открыть payload и подпись
        </button>
      )}
      {busy && <p role="status">Загрузка содержимого…</p>}
      <ErrorBox message={error} />
    </>
  )
}

export function EventContent({
  event,
  signatures,
  allowed,
}: {
  event: z.infer<typeof readerEvent>
  signatures: z.infer<typeof readerEvent>['signatureEvidence']
  allowed: boolean
}) {
  const [hash, select] = useState('')
  return (
    <section className="panel form">
      <h2>Содержимое события</h2>
      <h3>Хеш содержимого</h3>
      <Copy value={event.payloadHash} />
      <h3>Идентификатор схемы</h3>
      <Copy value={event.metadata.schemaId} />
      {!event.contentAvailable ? (
        <p>У reader пока нет сохранённого содержимого.</p>
      ) : !allowed ? (
        <p>Для просмотра требуется право payload:read.</p>
      ) : (
        <>
          {(signatures.length > 1 || event.signatureEvidenceTruncated) && (
            <Field title="Версия подписи">
              <select
                value={hash}
                onChange={(e) => select(e.currentTarget.value)}
              >
                <option value="">По выбору reader</option>
                {signatures.map((s) => (
                  <option key={s.signatureHash} value={s.signatureHash}>
                    {s.cryptoResult} · {s.signatureHash}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {event.signatureEvidenceTruncated && (
            <p>
              Другие подписи доступны в разделе «Результаты проверки подписей».
            </p>
          )}
          <ContentActions key={hash} id={event.eventId} signatureHash={hash} />
        </>
      )}
    </section>
  )
}
