import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import {
  CommandStorageProblem, clearStoredCommand, persistStoredCommand,
  readStoredCommand, resetCorruptStoredCommand,
} from '../web/ui/command-storage.ts'

const schema = z.strictObject({ reason: z.string().trim().min(1) })
const name = 'bb-command/actor/start'
const ticket = { key: '212d6b5a-4169-430b-b61b-7ea1a56680fa', body: { reason: 'Scoped run' } }
function storage(initial) {
  const entries = new Map(initial === undefined ? [] : [[name, initial]])
  return {
    entries, readOnly: false, unavailable: false, writes: 0, removals: 0,
    getItem(key) { if (this.unavailable) throw Error('storage unavailable'); return entries.get(key) ?? null },
    setItem(key, value) { if (this.readOnly) throw Error('storage read-only'); this.writes++; entries.set(key, value) },
    removeItem(key) { if (this.readOnly) throw Error('storage read-only'); this.removals++; entries.delete(key) },
  }
}
const problem = code => error => error instanceof CommandStorageProblem && error.code === code

test('corrupt and incompatible commands stay blocked until an explicit confirmed local reset', () => {
  for (const raw of ['{broken', '', JSON.stringify({ key: ticket.key, body: { obsolete: true } })]) {
    const store = storage(raw)
    store.entries.set('unrelated-command', JSON.stringify(ticket))
    assert.throws(() => readStoredCommand(store, name, schema), error => problem('CORRUPT')(error) && error.canReset && error.raw === raw)
    assert.equal(resetCorruptStoredCommand(store, name, schema, raw, false), false)
    assert.equal(store.getItem(name), raw)
    assert.equal(store.removals, 0)
    assert.equal(resetCorruptStoredCommand(store, name, schema, raw, true), true)
    assert.equal(readStoredCommand(store, name, schema), null)
    assert.equal(store.removals, 1)
    assert.equal(store.getItem('unrelated-command'), JSON.stringify(ticket))
  }
})

test('a corrupt record replaced by a valid command is never deleted by an older confirmation', () => {
  const raw = '{broken', store = storage(raw)
  assert.throws(() => readStoredCommand(store, name, schema), problem('CORRUPT'))
  store.entries.set(name, JSON.stringify(ticket))
  assert.throws(() => resetCorruptStoredCommand(store, name, schema, raw, true), problem('CHANGED'))
  assert.equal(store.removals, 0)
  assert.deepEqual(readStoredCommand(store, name, schema), ticket)
  assert.throws(() => resetCorruptStoredCommand(store, name, schema, JSON.stringify(ticket), true), problem('CHANGED'))
  assert.deepEqual(readStoredCommand(store, name, schema), ticket)
})

test('read-only storage reports reset failure and can recover after access is restored', () => {
  const raw = '{broken', store = storage(raw)
  store.readOnly = true
  assert.throws(() => resetCorruptStoredCommand(store, name, schema, raw, true), error => problem('RESET_FAILED')(error) && error.canReset)
  assert.equal(store.getItem(name), raw)
  store.readOnly = false
  assert.equal(resetCorruptStoredCommand(store, name, schema, raw, true), true)
  assert.equal(readStoredCommand(store, name, schema), null)
})

test('unavailable storage is retried without fabricating an empty command or deleting its original key', () => {
  const store = storage(JSON.stringify(ticket))
  store.unavailable = true
  assert.throws(() => readStoredCommand(store, name, schema), error => problem('READ_FAILED')(error) && !error.canReset)
  store.unavailable = false
  assert.deepEqual(readStoredCommand(store, name, schema), ticket)
  assert.equal(store.removals, 0)
})

test('an already durable ticket permits exact retry with read-only storage; a new ticket cannot be sent', () => {
  const store = storage(JSON.stringify(ticket))
  store.readOnly = true
  persistStoredCommand(store, name, schema, ticket)
  assert.equal(store.writes, 0)
  assert.throws(() => clearStoredCommand(store, name, schema, ticket), problem('CLEAR_FAILED'))
  assert.deepEqual(readStoredCommand(store, name, schema), ticket)
  const fresh = storage()
  fresh.readOnly = true
  assert.throws(() => persistStoredCommand(fresh, name, schema, ticket), problem('WRITE_FAILED'))
  assert.equal(fresh.getItem(name), null)
})

test('durable command persistence and cleanup cannot overwrite or erase another command', () => {
  const store = storage()
  persistStoredCommand(store, name, schema, ticket)
  assert.deepEqual(readStoredCommand(store, name, schema), ticket)
  const different = { ...ticket, key: '4105cdaa-cd17-478a-936c-932e7b9bfe84' }
  assert.throws(() => persistStoredCommand(store, name, schema, different), problem('CHANGED'))
  assert.throws(() => clearStoredCommand(store, name, schema, different), problem('CHANGED'))
  assert.deepEqual(readStoredCommand(store, name, schema), ticket)
  clearStoredCommand(store, name, schema, ticket)
  assert.equal(readStoredCommand(store, name, schema), null)
})
