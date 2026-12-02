import type { z } from 'zod'
import type { Session } from './api'
import { networkRun } from './benchmark-network-api'
import { usePersistentCommand } from './command-recovery'

/** A lost response is retried with the original body and key, including after reload. */
export function useNetworkCommand<T extends object>(
  session: Session,
  identity: string,
  path: string,
  bodySchema: z.ZodType<T>,
) {
  const storage = 'bb-network-command/' + session.userId + '/' + identity
  return usePersistentCommand(session, storage, path, bodySchema, networkRun, [400, 409, 410, 422])
}
