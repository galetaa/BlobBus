import { createHash } from 'node:crypto'
import { DraftCatalog } from './drafts.js'
import type { ProducerStore } from './store.js'
import type { JobActor } from './draft-types.js'

// A non-login, synthetic actor. No real user, password or signed chain
// observation is created by the seed. All jobs use the actual CRUD path.
const actorId = 'c0ffee00-0000-4000-8000-000000000001'
const manifestPin = '18fb7a8fcdca2d45795dcb38e107bc1ed11fb28ac5268584bfc31d213b2ffe11'
const examples = [
  ['Пакетная обработка телеметрии', 'gpu-worker-01', '120', 2],
  ['Проверка модели распознавания', 'gpu-worker-02', '240', 1],
  ['Индексация архива изображений', 'gpu-worker-03', '480', 3],
  ['Подготовка обучающей выборки', 'gpu-worker-01', '160', 2],
  ['Контроль качества вычислений', 'gpu-worker-02', '60', 1],
  ['Фоновая агрегация метрик', 'gpu-worker-03', '320', 3],
  ['Обработка очереди кадров', 'gpu-worker-01', '200', 2],
  ['Проверка контрольных сумм', 'gpu-worker-02', '40', 1],
] as const

export function seedCoursework(store: ProducerStore) {
  const manifest = store.manifest
  const lane = manifest.lanes[0]
  const fixture = manifest.digest === manifestPin && manifest.domain.chainId === 31337n
  const coursework = manifest.domain.chainId === 4311928n && manifest.digest === process.env.BB_COURSEWORK_APP_PIN
  if ((!fixture && !coursework) || !lane)
    throw new Error('COURSEWORK_SEED_FIXTURE_REQUIRED')
  const actor: JobActor = {
    id: actorId, authRevision: 1, role: 'owner', appIds: [manifest.appId],
    scopes: ['jobs:read', 'jobs:write'], jobGrants: [],
  }
  const catalog = new DraftCatalog(store)
  let created = 0
  for (const [index, [title, executorId, requestedUnits, serviceClass]] of examples.entries()) {
    const suffix = String(index + 1).padStart(3, '0')
    const jobId = 'demo-' + suffix
    const result = catalog.mutate(actor, 'CREATE', null, 'c0ffee01-0000-4000-8000-' + String(index + 1).padStart(12, '0'), {
      appId: manifest.appId, producer: lane.producer, producerEpoch: lane.producerEpoch,
      streamId: lane.streamId, jobId, title: '[Демо] ' + title, executorId,
      requestedUnits, serviceClass,
      taskDigest: '0x' + createHash('sha256').update('BlobBus coursework synthetic input v1:' + jobId).digest('hex'),
    })
    if (!result.body.replayed) created++
  }
  return { source: 'SYNTHETIC_DRAFTS', created, total: examples.length, published: 0 }
}
