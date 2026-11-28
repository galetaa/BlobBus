import {
  checkApiGrant,
  type EventGrant,
  type LaneGrant,
  type ApiAction,
} from '@blobbus/db/api-grant'
import type { Pool } from 'pg'
import { IntakeError } from './admission.js'

export class ApiKeyAuth {
  constructor(readonly pool: Pool) {}
  async check(
    bearer: string | undefined,
    appId: string,
    e?: EventGrant | LaneGrant,
    action: ApiAction = e ? 'events:publish' : 'protocol',
  ): Promise<string> {
    const result = await checkApiGrant(this.pool, bearer, appId, e, action)
    if (result.error)
      throw new IntakeError(
        result.error === 'SCOPE_DENIED' ? 403 : 401,
        result.error,
      )
    return result.id
  }
}
