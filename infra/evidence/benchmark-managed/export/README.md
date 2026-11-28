# Воспроизведение экспорта из Benchmark Lab

В браузере был запущен профиль W1-1 с seed 1. Команда остановки пришлась на 623-е событие из 1939. Восемь политик получили одинаковый префикс. В архиве сохранены результаты локальной симуляции и ограничение окна наблюдения. [Карточка прогона](run.json) · [Результат независимой проверки](verification.json)

Для проверки скачанного ZIP выполните команду из корня BlobBus. Ей нужны Python 3.11+ и файл архива.

```sh
python3 -B apps/benchmark-runner/analysis/verify_bundle.py \
  infra/evidence/benchmark-managed/export/browser.zip \
  3b2930a500a6885137b6c50758076e177d85aa44b33c6ef8ed4d63db2c2ad7f0
```

Для независимой регенерации подготовьте отдельный чистый checkout коммита `7f9d250ec26caf88f92dc656e909a3d7322c096f` с Node.js 22.21.1 и pnpm 10.18.3. В переменной `BB_EXPORT_EVIDENCE` укажите абсолютный путь к каталогу с этими `run.json` и `browser.zip`. Рабочим каталогом команд ниже должен быть корень чистого checkout. Генерация использует только выбранный профиль, хеш одобренной проверки и зарегистрированную границу остановки.

```sh
pnpm install --frozen-lockfile --filter '@blobbus/benchmark-runner...'
pnpm --filter @blobbus/benchmark-runner build
export BB_EXPORT_REPLAY="$(mktemp -d)"
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runCore } from './apps/benchmark-runner/dist/core-run.js'
import { verifyCore } from './apps/benchmark-runner/dist/verify-core.js'

const card = JSON.parse(await readFile(join(process.env.BB_EXPORT_EVIDENCE, 'run.json')))
const { profileId, seed, content, fee, preset, budgetLimitWei } = card.selection
const output = join(process.env.BB_EXPORT_REPLAY, 'output')
const receipt = await runCore([
  profileId, seed, content, fee, preset, output,
  '--budget-wei', budgetLimitWei, '--review-sha256', card.review.reviewSha256,
], card.outcome.stop)
assert.equal(receipt.resultSha256, card.outcome.resultSha256)
const proof = await verifyCore(output)
assert.equal(proof.verified, true)
assert.equal(proof.resultSha256, receipt.resultSha256)
JS
python3 -B apps/benchmark-runner/analysis/export_core.py \
  "$BB_EXPORT_REPLAY/output" "$BB_EXPORT_REPLAY/reference.zip"
cmp "$BB_EXPORT_REPLAY/reference.zip" "$BB_EXPORT_EVIDENCE/browser.zip"
```
