import { randomUUID } from 'node:crypto'
import { command, manifest, openStore } from './support.mjs'
import { DraftCatalog } from '../dist/index.js'
export const actor = {
  id: 'bffc8bd7-bb55-4714-8dfb-ad39860f5295',
  authRevision: 1,
  role: 'operator',
  appIds: [manifest.appId],
  scopes: ['jobs:read', 'jobs:write', 'jobs:publish'],
  jobGrants: [
    {
      appId: manifest.appId,
      producer: command.producer,
      streamIds: [command.streamId],
      producerEpoch: '0',
      serviceClasses: [2],
    },
  ],
}
export function fields() {
  return {
    appId: manifest.appId,
    producer: command.producer,
    producerEpoch: '0',
    streamId: command.streamId,
    serviceClass: 2,
    ...command.payload,
    jobId: randomUUID(),
    title: 'Черновик GPU',
  }
}
export const catalog = (path) => new DraftCatalog(openStore(path))
