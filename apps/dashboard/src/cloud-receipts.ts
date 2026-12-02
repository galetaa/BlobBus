import type { PoolClient } from 'pg'

interface ReceiptRow {
  operation_id: string
  resource_id: string
  workspace_id: string
  actor_id: string
  kind: string
  result_revision: number | null
  resource_deleted: boolean
}

// The stored receipt describes the immutable command outcome. Current resource
// availability is evaluated separately with the caller's current SQL/RLS context.
// Neither path returns the former body, profile values or saved filter content.
export async function cloudReceipt(client: PoolClient, row: ReceiptRow) {
  const receipt = {
    operationId: String(row.operation_id),
    resourceId: String(row.resource_id),
    ...(row.result_revision === null
      ? {}
      : { revision: String(row.result_revision) }),
    deleted: Boolean(row.resource_deleted),
  }
  const table = row.kind.startsWith('VIEWS_')
    ? 'bb_cloud.saved_views'
    : row.kind.startsWith('NOTES_')
      ? 'bb_cloud.event_notes'
      : null
  if (!table) return receipt
  const visible = await client.query(
    `SELECT 1 FROM ${table} WHERE workspace_id=$1 AND id=$2`,
    [row.workspace_id, row.resource_id],
  )
  if (visible.rowCount) return { ...receipt, resourceDeleted: false }

  // Notes have no per-author visibility once receipt app/membership scope has
  // been checked. A view creator likewise retains read access to their own view.
  if (table === 'bb_cloud.event_notes' || row.resource_deleted || row.kind === 'VIEWS_POST')
    return { ...receipt, resourceDeleted: true }

  const knownDeletion = await client.query(
    `SELECT 1 FROM bb_cloud.operation_receipts
      WHERE workspace_id=$1 AND resource_id=$2
        AND (kind='VIEWS_DELETE' OR (kind='VIEWS_POST' AND actor_id=$3))
      LIMIT 1`,
    [row.workspace_id, row.resource_id, row.actor_id],
  )
  if (knownDeletion.rowCount) return { ...receipt, resourceDeleted: true }

  // A moderator may have edited a shared view that its author later made
  // private. RLS invisibility alone is not proof of physical deletion.
  return { ...receipt, resourceUnavailable: true }
}
