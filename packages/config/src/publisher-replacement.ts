import { z } from 'zod'
import { uint256 } from '@blobbus/protocol'
import { attemptSummary, senderBudgetView } from './policy-view.js'

const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
const address = z.string().regex(/^0x[0-9a-f]{40}$/)
const amount = z.string().max(78).refine(value => { try { return uint256(value) === value } catch { return false } })
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
export const replacementFees = z.strictObject({ maxFeePerGas: amount, maxPriorityFeePerGas: amount, maxFeePerBlobGas: amount })
export const replacementRequest = replacementFees.extend({
  appId: hash, expectedRevision: revision, expectedTxHash: hash,
  budgetRevision: z.string().regex(/^(0|[1-9][0-9]{0,18})$/), policyVersion: z.number().int().positive(),
  maximumTotalWei: amount, quoteHead: z.strictObject({ number: amount, hash }),
  validUntil: z.iso.datetime(), planSha256: digest,
  reason: z.string().trim().min(1).max(500).refine(value => !value.includes('\0')),
})
export const replacementFailure = z.enum([
  'REPLACEMENT_STALE', 'PLAN_EXPIRED', 'STALE_QUOTE', 'POLICY_CHANGED', 'BUDGET_CHANGED',
  'FEE_CAP', 'GAS_CAP', 'INVALID_REPLACEMENT_FEES', 'INSUFFICIENT_BALANCE', 'BUDGET_EXHAUSTED',
  'NONCE_RECONCILIATION_REQUIRED', 'DISPATCH_PAUSED', 'ACCOUNT_HALTED',
  'UNEXPECTED_NONCE_CONSUMED', 'FINALIZED_HISTORY_CONFLICT', 'DEPLOYMENT_MISMATCH',
  'DOMAIN_MISMATCH', 'SENDER_CONFIGURATION_MISMATCH', 'SOURCE_UNAVAILABLE', 'RPC_CONTRADICTION',
  'RECEIPT_UNAVAILABLE', 'FINALITY_SOURCE_MISMATCH', 'HEAD_CHANGED',
])
const base = z.strictObject({
  operationId: z.uuid(), actorId: z.uuid(), appId: hash, action: z.literal('replacement'),
  sourceAttemptId: z.uuid(), familyId: z.uuid(), expectedRevision: revision,
  planSha256: digest, reason: replacementRequest.shape.reason,
  submittedAt: z.iso.datetime(), statusUrl: z.string(),
})
export const replacementOperation = z.discriminatedUnion('status', [
  base.extend({ status: z.literal('PENDING') }),
  base.extend({ status: z.literal('FAILED'), finishedAt: z.iso.datetime(), error: replacementFailure }),
  base.extend({ status: z.literal('SUCCEEDED'), finishedAt: z.iso.datetime(), result: z.strictObject({
    state: z.literal('PREPARED'), attemptId: z.uuid(), generation: z.number().int().positive(),
    nonce: amount, totalUpperWei: amount, additionalReservedWei: amount,
  }) }),
])
export const nonceView = z.strictObject({
  appId: hash, chainId: amount, payer: address, accountId: z.uuid(),
  initialNonce: amount, nextNonce: amount, paused: z.boolean(), otherContextActiveFamilies: z.boolean(),
  activeFamilies: z.array(attemptSummary).max(50), hasMore: z.boolean(),
  budget: senderBudgetView.nullable(),
})
