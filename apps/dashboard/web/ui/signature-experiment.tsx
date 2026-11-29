import { useEffect, useState } from 'react'
import {
  address,
  bytes32,
  domain,
  hashEvent,
  hashPayload,
  matchesProducer,
  signature65,
  uint256,
} from '@blobbus/protocol'
import sample from '../../../../fixtures/gpu-v1/event.json'
import { Copy } from './shared'

// This public, signed teaching example is independent of the logged-in installation.
const original = new TextDecoder().decode(
  Uint8Array.from(sample.payload.slice(2).match(/../g)!, (b) =>
    parseInt(b, 16),
  ),
)
const originalUnits = Number(JSON.parse(original).requestedUnits)
const signer = address(sample.producer)
async function check(units: number) {
  const copy = original.replace(
    '"requestedUnits":"' + originalUnits + '"',
    '"requestedUnits":"' + units + '"',
  )
  const id = hashEvent(
    domain(uint256(sample.chainId), address(sample.registry)),
    {
      appId: bytes32(sample.appId),
      producer: signer,
      streamId: bytes32(sample.streamId),
      producerEpoch: BigInt(sample.producerEpoch),
      sequence: BigInt(sample.sequence),
      previousEventId: bytes32(sample.previousEventId),
      schemaId: bytes32(sample.schemaId),
      eventType: sample.eventType,
      createdAtMs: BigInt(sample.createdAtMs),
      serviceClass: sample.serviceClass,
      payloadHash: hashPayload(new TextEncoder().encode(copy)),
    },
  )
  return {
    units,
    id,
    valid: await matchesProducer(id, signature65(sample.signature), signer),
  }
}
export default function SignatureExperiment() {
  const [units, setUnits] = useState(originalUnits)
  const [result, setResult] = useState<Awaited<ReturnType<typeof check>>>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    setError('')
    check(units).then(
      (r) => {
        if (active) setResult(r)
      },
      () => {
        if (active) setError('Не удалось проверить подпись образца.')
      },
    )
    return () => {
      active = false
    }
  }, [units])
  const checked = result?.units === units ? result : undefined
  return (
    <section className="demo-sheet">
      <p className="demo-source">
        Эксперимент с публичным подписанным образцом
      </p>
      <h1>Что выдаст подмену задания?</h1>
      <p>
        Диспетчер подписал заказ на {originalUnits} единицы работы. Измени объём
        в копии: браузер пересчитает идентификатор события и проверит исходную
        подпись.
      </p>
      <div className="signature-pair">
        <div className="signature-box">
          <h3>Подписанный заказ</h3>
          <div className="signature-amount">{originalUnits}</div>
          <span>единицы работы</span>
          <div className="signature-rule">Отправитель · GPU-диспетчер</div>
        </div>
        <div className="signature-box editable">
          <label htmlFor="copy-units">Копия у получателя</label>
          <output className="signature-amount" htmlFor="copy-units">
            {units}
          </output>
          <input
            id="copy-units"
            type="range"
            min="1"
            max="12"
            value={units}
            aria-label="Единицы работы в копии"
            onChange={(e) => setUnits(Number(e.target.value))}
          />
          <div className="demo-commands">
            <button onClick={() => setUnits(units === 12 ? 11 : units + 1)}>
              Изменить копию
            </button>
            <button
              disabled={units === originalUnits}
              onClick={() => setUnits(originalUnits)}
            >
              Восстановить оригинал
            </button>
          </div>
        </div>
      </div>
      <div
        role="status"
        className={
          'signature-verdict ' + (checked && !checked.valid ? 'mismatch' : '')
        }
      >
        <strong>
          {error ||
            (!checked
              ? 'Проверяем подпись…'
              : checked.valid
                ? 'Подпись совпала'
                : 'Подмена обнаружена')}
        </strong>
        {checked && (
          <p>
            {checked.valid
              ? 'Из этих данных восстанавливается адрес отправителя.'
              : 'Данные изменились. Исходная подпись больше не подтверждает заказ этого отправителя.'}
          </p>
        )}
      </div>
      {checked && (
        <details className="demo-details">
          <summary>Сравнить идентификаторы событий</summary>
          <p>Подписанный заказ</p>
          <Copy value={sample.expectedEventId} />
          <p>Проверяемая копия</p>
          <Copy value={checked.id} />
        </details>
      )}
    </section>
  )
}
