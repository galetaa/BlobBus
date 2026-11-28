import {
  type SenderLimits,
  senderBudgetView,
} from '@blobbus/config/policy-view'
import { z } from 'zod'
import { Copy } from './shared'

export const limitFields: ReadonlyArray<[keyof SenderLimits, string]> = [
  ['totalBudgetWei', 'Общий бюджет, wei'],
  ['maxFeePerGas', 'Предел комиссии, wei за gas'],
  ['maxPriorityFeePerGas', 'Предел приоритета, wei за gas'],
  ['maxFeePerBlobGas', 'Предел blob-комиссии, wei за blob gas'],
  ['maxGasLimit', 'Предел gas на транзакцию'],
]
function decimalsFor(key: keyof SenderLimits) {
  if (key === 'maxGasLimit') return 0
  return key === 'totalBudgetWei' ? 18 : 9
}
export function inputAmount(
  key: keyof SenderLimits,
  value: string,
  scaled: boolean,
) {
  const decimals = scaled ? decimalsFor(key) : 0
  if (!decimals) return value
  const padded = value.padStart(decimals + 1, '0')
  const fraction = padded.slice(-decimals).replace(/0+$/, '')
  return padded.slice(0, -decimals) + (fraction ? ',' + fraction : '')
}
export function exactAmount(
  key: keyof SenderLimits,
  text: string,
  scaled: boolean,
) {
  const decimals = scaled ? decimalsFor(key) : 0
  const parts = /^(0|[1-9][0-9]*)(?:[.,]([0-9]+))?$/.exec(text)
  if (!parts || (parts[2]?.length ?? 0) > decimals)
    throw new Error(
      'Введите точное неотрицательное значение с точностью до одного wei или целого gas.',
    )
  return (parts[1] + (parts[2] ?? '').padEnd(decimals, '0')).replace(
    /^0+(?=[0-9])/,
    '',
  )
}
export function amountLabel(
  key: keyof SenderLimits,
  label: string,
  scaled: boolean,
) {
  return scaled
    ? label.replace('wei', key === 'totalBudgetWei' ? 'ETH' : 'Gwei')
    : label
}
export function amountUnit(key: keyof SenderLimits, value: string) {
  if (key === 'maxGasLimit') return ''
  return (
    inputAmount(key, value, true) +
    (key === 'totalBudgetWei'
      ? ' ETH'
      : key === 'maxFeePerBlobGas'
        ? ' Gwei/blob gas'
        : ' Gwei/gas')
  )
}
export function PolicyBudget({
  budget,
  limits,
  current,
}: {
  budget: z.infer<typeof senderBudgetView>
  limits?: SenderLimits | undefined
  current: boolean
}) {
  const terms = limits ?? budget?.deployment
  return (
    <section className="panel form">
      <h2>Бюджет и комиссии</h2>
      {!terms && (
        <p>
          Управление лимитами станет доступно после настройки счёта отправителя.
        </p>
      )}
      <dl className="facts">
        {budget && (
          <>
            <dt>Счёт отправителя</dt>
            <dd>
              <Copy value={budget.payer} />
            </dd>
          </>
        )}
        {terms &&
          limitFields.map(([key, title]) => (
            <div key={key}>
              <dt>{title}</dt>
              <dd>
                <code>{terms[key]}</code>{' '}
                <small>{amountUnit(key, terms[key])}</small>
              </dd>
            </div>
          ))}
        {budget && current && (
          <>
            <dt>Зарезервировано, wei</dt>
            <dd>
              <code>{budget.reservedWei}</code>
            </dd>
            <dt>Окончательно списано, wei</dt>
            <dd>
              <code>{budget.finalizedWei}</code>
            </dd>
            <dt>Доступно для новых отправок, wei</dt>
            <dd>
              <code>{budget.remainingWei}</code>
            </dd>
          </>
        )}
      </dl>
      {budget?.overcommitted && current && (
        <p role="status">
          Обязательства превышают лимит. Новые резервы заблокированы.
        </p>
      )}
    </section>
  )
}
