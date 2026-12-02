import { z } from 'zod'
import { indexScope } from './reader-index.ts'
import { sha256 } from './operations-target.ts'
const path = z.string().min(1).max(4096).refine(value => value.startsWith('/') && !value.includes('\0'))
export const readerRebuildInput = z.strictObject({ scope: indexScope, manifestFile: path, schemas: path,
  deploymentFile: path, deploymentSha256: sha256, executionUrlFile: path, beaconUrlFile: path,
  archiveDirectory: path.optional(), archiveInventorySha256: sha256.optional(),
  requestedCheckpoints: z.array(z.strictObject({ checkpointId: z.string().regex(/^0x[0-9a-f]{64}$/), laneId: z.string().regex(/^0x[0-9a-f]{64}$/) })).max(1000), sourceId: z.string().regex(/^[A-Za-z0-9_.-]{1,96}$/),
  deadlineMs: z.number().int().min(1000).max(14400000) }).superRefine((value, context) => {
    if ((value.archiveDirectory === undefined) !== (value.archiveInventorySha256 === undefined) || new Set(value.requestedCheckpoints.map(row => row.checkpointId)).size !== value.requestedCheckpoints.length)
      context.addIssue({ code: 'custom', message: 'Invalid rebuild pins' })
  })
export type RebuildInput = z.infer<typeof readerRebuildInput>
