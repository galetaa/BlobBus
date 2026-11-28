import type { SQLInputValue, SQLOutputValue } from 'node:sqlite'
import type { BusinessHandler } from '@blobbus/sdk'

// Applications register trusted, named statements when constructing the adapter.
export interface BusinessRepository {
  run(name: string, ...values: SQLInputValue[]): number | bigint
  get(
    name: string,
    ...values: SQLInputValue[]
  ): Record<string, SQLOutputValue> | undefined
}

export interface ConsumerProjection {
  readonly version: string
  readonly statements: Readonly<Record<string, string>>
  readonly handler: BusinessHandler<BusinessRepository>
}
