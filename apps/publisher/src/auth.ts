import { checkApiGrant } from '@blobbus/db/api-grant'
import type { Pool } from 'pg'
import type { PublishEventRequest } from '@blobbus/config'
import { IntakeError } from './admission.js'

export class ApiKeyAuth {
  constructor(readonly pool: Pool) {}
  async check(
    bearer: string | undefined,
    appId: string,
    e?: Pick<
      PublishEventRequest,
      'producer' | 'producerEpoch' | 'serviceClass'
    >,
    action: 'events:publish' | 'events:read' | 'payload:read' | 'protocol' = e
      ? 'events:publish'
      : 'protocol',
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
