import { alertCodes, type MetricsRegistry } from './metrics.js'
export type AlertCode = (typeof alertCodes)[number]
export interface AlertInput {
  finalityConflict?: boolean
  conflictingLanes?: number
  unknownOldestAgeSeconds?: number
  feeQuoteAgeHeads?: number
  observedHead?: bigint
  scanHeight?: bigint
  corruptPublications?: number
  unavailableArchiveObjects?: number
  gapLanes?: number
  backupAgeSeconds?: number
  backupFailed?: boolean
  backupConfigured?: boolean
  backupVerified?: boolean
  dependencyAvailable?: boolean
}
export interface Alert { code: AlertCode; severity: 'critical' | 'warning'; runbook: string; state: 'firing' | 'resolved' }
const rules: Record<AlertCode, { severity: Alert['severity']; runbook: string }> = {
  FINALITY_CONFLICT: { severity: 'critical', runbook: 'RB-04' },
  LANE_CONFLICT: { severity: 'critical', runbook: 'RB-07' },
  UNKNOWN_NONCE: { severity: 'critical', runbook: 'RB-01' },
  FEE_STALE: { severity: 'warning', runbook: 'RB-03' },
  SCAN_STALLED: { severity: 'warning', runbook: 'RB-03' },
  ARCHIVE_CORRUPT: { severity: 'warning', runbook: 'RB-05' },
  ARCHIVE_UNAVAILABLE: { severity: 'warning', runbook: 'RB-05' },
  GAP: { severity: 'warning', runbook: 'RB-06' },
  BACKUP_OVERDUE: { severity: 'critical', runbook: 'RB-09' },
  BACKUP_UNVERIFIED: { severity: 'critical', runbook: 'RB-09' },
  BACKUP_FAILED: { severity: 'critical', runbook: 'RB-09' },
  DEPENDENCY_UNAVAILABLE: { severity: 'warning', runbook: 'RB-03' },
}
/** Quiet chains do not count as missed heads. Alerts never mutate protocol state. */
export class AlertEngine {
  private observed: AlertInput = {}
  private active = new Set<AlertCode>()
  private lastHead: bigint | undefined
  private lastScan: bigint | undefined
  private stationaryHeads = 0
  constructor(private readonly registry: MetricsRegistry, private readonly emit: (alert: Alert) => void) {}
  update(input: AlertInput) {
    input = { ...this.observed, ...input }
    this.observed = input
    if (input.observedHead !== undefined && input.scanHeight !== undefined) {
      if (this.lastHead !== undefined && input.observedHead > this.lastHead && input.scanHeight === this.lastScan) this.stationaryHeads++
      else if (input.scanHeight !== this.lastScan || (this.lastHead !== undefined && input.observedHead < this.lastHead)) this.stationaryHeads = 0
      this.lastHead = input.observedHead; this.lastScan = input.scanHeight
    }
    const desired = new Set<AlertCode>()
    const yes = (code: AlertCode, value: boolean) => { if (value) desired.add(code) }
    yes('FINALITY_CONFLICT', input.finalityConflict === true)
    yes('LANE_CONFLICT', (input.conflictingLanes ?? 0) > 0)
    yes('UNKNOWN_NONCE', (input.unknownOldestAgeSeconds ?? 0) > 120)
    yes('FEE_STALE', (input.feeQuoteAgeHeads ?? 0) > 2)
    yes('SCAN_STALLED', this.stationaryHeads >= 3)
    yes('ARCHIVE_CORRUPT', (input.corruptPublications ?? 0) > 0)
    yes('ARCHIVE_UNAVAILABLE', (input.unavailableArchiveObjects ?? 0) > 0)
    yes('GAP', (input.gapLanes ?? 0) > 0)
    yes('BACKUP_OVERDUE', (input.backupAgeSeconds ?? 0) > 86400)
    yes('BACKUP_UNVERIFIED', input.backupConfigured === true && (input.backupVerified === false || input.backupAgeSeconds === undefined))
    yes('BACKUP_FAILED', input.backupFailed === true)
    yes('DEPENDENCY_UNAVAILABLE', input.dependencyAvailable === false)
    // Partial failed probes must not resolve facts they could not observe.
    if (input.dependencyAvailable === false) for (const code of this.active) desired.add(code)
    for (const code of alertCodes) {
      const firing = desired.has(code)
      this.registry.set('alert_state', firing ? 1 : 0, { reason_code: code })
      if (firing !== this.active.has(code)) this.emit({ code, ...rules[code], state: firing ? 'firing' : 'resolved' })
    }
    this.active = desired
    return [...desired].map(code => ({ code, ...rules[code], state: 'firing' as const }))
  }
}
