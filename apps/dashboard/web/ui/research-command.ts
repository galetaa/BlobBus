import type { z } from 'zod'
import type { Session } from './api'
import { usePersistentCommand } from './command-recovery'

// Only a validated, non-secret command body and its idempotency key persist.
// A response lost after commit can therefore be retried after a browser reload.
export function useResearchCommand<T extends object, R>(session: Session, identity: string, path: string, bodySchema: z.ZodType<T>, responseSchema: z.ZodType<R>) {
  const storage = ['bb-research-command', session.userId, session.authRevision, identity].join('/')
  return usePersistentCommand(session, storage, path, bodySchema, responseSchema, [400, 403, 409, 410, 422])
}
