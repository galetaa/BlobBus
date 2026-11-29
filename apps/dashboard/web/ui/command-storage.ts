import { z } from 'zod'

export type CommandTicket<T> = { key: string; body: T }
export type CommandStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type ProblemCode = 'READ_FAILED' | 'CORRUPT' | 'CHANGED' | 'WRITE_FAILED' | 'CLEAR_FAILED' | 'RESET_FAILED'
const messages: Record<ProblemCode, string> = {
  READ_FAILED: 'Нет доступа к сохранённой команде в браузере. Разрешите доступ к хранилищу и повторите чтение. Исход прежней серверной операции этим не установлен.',
  CORRUPT: 'Сохранённая команда повреждена или имеет несовместимый формат. Сначала сверьте список прогонов и исход прежней операции.',
  CHANGED: 'Сохранённая команда изменилась. Запись оставлена без изменений; повторите чтение, чтобы восстановить её текущий ключ.',
  WRITE_FAILED: 'Не удалось сохранить ключ команды в браузере. Запрос на сервер не отправлен. Проверьте доступ к хранилищу и повторите чтение.',
  CLEAR_FAILED: 'Ответ сервера получен, но удалить локальную запись команды не удалось. Повтор использует прежний ключ; проверьте доступ к хранилищу.',
  RESET_FAILED: 'Браузер не разрешил удалить повреждённую запись. Новые команды остаются заблокированы. Разрешите доступ к хранилищу и повторите чтение.',
}

export class CommandStorageProblem extends Error {
  readonly code: ProblemCode
  readonly raw: string | undefined
  constructor(code: ProblemCode, raw?: string) {
    super(messages[code])
    this.code = code
    this.raw = raw
  }
  get canReset() {
    return (this.code === 'CORRUPT' || this.code === 'RESET_FAILED') && this.raw !== undefined
  }
}

function readRaw(storage: CommandStorage, name: string) {
  try { return storage.getItem(name) }
  catch { throw new CommandStorageProblem('READ_FAILED') }
}

export function readStoredCommand<T>(storage: CommandStorage, name: string, body: z.ZodType<T>): CommandTicket<T> | null {
  const raw = readRaw(storage, name)
  if (raw === null) return null
  try { return z.strictObject({ key: z.uuid(), body }).parse(JSON.parse(raw)) as CommandTicket<T> }
  catch { throw new CommandStorageProblem('CORRUPT', raw) }
}

const same = <T>(a: CommandTicket<T>, b: CommandTicket<T>) => JSON.stringify(a) === JSON.stringify(b)

// A valid existing ticket can be retried even if storage has become read-only.
// Never overwrite another command, or send a new one before its key is durable.
export function persistStoredCommand<T>(storage: CommandStorage, name: string, body: z.ZodType<T>, ticket: CommandTicket<T>) {
  const current = readStoredCommand(storage, name, body)
  if (current) {
    if (!same(current, ticket)) throw new CommandStorageProblem('CHANGED')
    return
  }
  try { storage.setItem(name, JSON.stringify(ticket)) }
  catch { throw new CommandStorageProblem('WRITE_FAILED') }
  const saved = readStoredCommand(storage, name, body)
  if (!saved || !same(saved, ticket)) throw new CommandStorageProblem('WRITE_FAILED')
}

export function clearStoredCommand<T>(storage: CommandStorage, name: string, body: z.ZodType<T>, ticket: CommandTicket<T>) {
  const current = readStoredCommand(storage, name, body)
  if (!current) return
  if (!same(current, ticket)) throw new CommandStorageProblem('CHANGED')
  try { storage.removeItem(name) }
  catch { throw new CommandStorageProblem('CLEAR_FAILED') }
  if (readRaw(storage, name) !== null) throw new CommandStorageProblem('CLEAR_FAILED')
}

/** Explicit local recovery only. It neither calls nor cancels a server operation. */
export function resetCorruptStoredCommand<T>(storage: CommandStorage, name: string, body: z.ZodType<T>, observedRaw: string, confirmed: boolean) {
  if (!confirmed) return false
  // The warning applies to the corrupt bytes the user saw. A newer valid ticket
  // must survive, including when another component replaced it meanwhile.
  const currentRaw = readRaw(storage, name)
  if (currentRaw !== observedRaw) throw new CommandStorageProblem('CHANGED')
  try {
    readStoredCommand(storage, name, body)
    throw new CommandStorageProblem('CHANGED')
  } catch (error) {
    if (!(error instanceof CommandStorageProblem) || error.code !== 'CORRUPT') throw error
  }
  try { storage.removeItem(name) }
  catch { throw new CommandStorageProblem('RESET_FAILED', observedRaw) }
  if (readRaw(storage, name) !== null) throw new CommandStorageProblem('RESET_FAILED', observedRaw)
  return true
}
