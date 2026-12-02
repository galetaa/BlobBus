import { useState } from 'react'

const stages = [
  {
    title: 'Сохранить порядок',
    short: 'Порядок',
    code: '01 / PREFIX',
    detail: 'В пакет попадает непрерывный префикс каждого потока. Предшествующее событие нельзя обойти ради более выгодной цены.',
    outcome: 'Целостность истории — до оптимизации стоимости.',
  },
  {
    title: 'Распределить очередь',
    short: 'Справедливость',
    code: '02 / EDF + DRR',
    detail: 'Срочные события выбираются по сроку. Остальная пропускная способность распределяется между производителями с учётом веса; normal-класс получает защищённый резерв.',
    outcome: 'Новый поток не даёт производителю дополнительную долю.',
  },
  {
    title: 'Оценить ожидание',
    short: 'Время и цена',
    code: '03 / COST–WAIT',
    detail: 'BlobBus сравнивает отправку сейчас с ограниченным ожиданием. Прогноз использует только уже наблюдавшиеся цены и приток событий. При приближении срока ожидание прекращается.',
    outcome: 'Экономия исследуется вместе с задержкой и пропусками сроков.',
  },
  {
    title: 'Выбрать транспорт',
    short: 'Транспорт',
    code: '04 / BLOB ↔ CALLDATA',
    detail: 'Для одного выбранного набора событий сравниваются допустимые Blob и Calldata. Цена, лимиты и бюджет определяют отправку; идентификаторы событий от транспорта не меняются.',
    outcome: 'Два транспорта, единые подписанные события.',
  },
  {
    title: 'Проверить применение',
    short: 'Доказательство',
    code: '05 / VERIFY → APPLY',
    detail: 'Независимый reader проверяет подписи, данные и финальность. Consumer применяет непрерывную историю в локальной транзакции и подтверждает её после commit.',
    outcome: 'Отправка, финальность и применение показаны отдельно.',
  },
] as const

export function MethodDiagram() {
  const [selected, setSelected] = useState(2)
  const stage = stages[selected]!
  return (
    <section className="method-engine" aria-labelledby="method-engine-title">
      <div className="method-section-top">
        <div>
          <p className="method-eyebrow">Как принимается решение</p>
          <h2 id="method-engine-title">Цена имеет значение. Срок — тоже.</h2>
        </div>
        <span className="method-chip">Схема метода</span>
      </div>
      <div className="method-engine-canvas" aria-hidden="true">
        <div className="method-lanes">
          <span className="method-lane-name">Производитель A</span>
          <div className="method-packets urgent"><i /><i /><i /><i /></div>
          <span className="method-lane-name">Производитель B</span>
          <div className="method-packets standard"><i /><i /><i /></div>
          <span className="method-lane-name">Производитель C</span>
          <div className="method-packets bulk"><i /><i /><i /><i /><i /></div>
        </div>
        <div className="method-engine-core">
          <span>EDF / DRR</span>
          <strong>BlobBus</strong>
          <span>стоимость · срок · доля</span>
          <div className="method-core-orbit" />
        </div>
        <div className="method-transports">
          <div><span className="transport-glyph">▦</span><strong>Blob</strong><small>Пакет данных</small></div>
          <span className="method-choice">выбор для одной выборки</span>
          <div><span className="transport-glyph">≋</span><strong>Calldata</strong><small>Данные транзакции</small></div>
        </div>
      </div>
      <p className="method-diagram-caption">Схема объясняет алгоритм. Размеры очередей и графические элементы не являются текущими измерениями.</p>
      <div className="method-stage-tabs" role="tablist" aria-label="Этап метода">
        {stages.map((step, index) => (
          <button
            key={step.code}
            id={'method-stage-' + index}
            type="button"
            role="tab"
            aria-selected={selected === index}
            aria-controls="method-stage-panel"
            tabIndex={selected === index ? 0 : -1}
            onClick={() => setSelected(index)}
            onKeyDown={(e) => {
              let next = selected
              if (e.key === 'ArrowRight') next = (selected + 1) % stages.length
              else if (e.key === 'ArrowLeft') next = (selected + stages.length - 1) % stages.length
              else if (e.key === 'Home') next = 0
              else if (e.key === 'End') next = stages.length - 1
              else return
              e.preventDefault()
              setSelected(next)
              document.getElementById('method-stage-' + next)?.focus()
            }}
          >
            <span>{String(index + 1).padStart(2, '0')}</span>{step.short}
          </button>
        ))}
      </div>
      <div id="method-stage-panel" role="tabpanel" aria-labelledby={'method-stage-' + selected} className="method-stage-detail">
        <div><span className="method-code">{stage.code}</span><h3>{stage.title}</h3></div>
        <div><p>{stage.detail}</p><strong>{stage.outcome}</strong></div>
      </div>
    </section>
  )
}
