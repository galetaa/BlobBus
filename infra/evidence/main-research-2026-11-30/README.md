# Исследовательские доказательства R1 — 30 ноября 2026

Этот каталог сохраняет результаты продолжения **основной ветки**. Курсовой выпуск
`4f5266f` и его отчёт не заменяются. Содержательное объяснение метода, результатов
и ограничений: [RESEARCH_R1_STATUS_2026-11-30.md](../../../docs/RESEARCH_R1_STATUS_2026-11-30.md).
Машиночитаемый реестр: [index.json](index.json). Проверка всех файлов каталога:
[SHA256SUMS](SHA256SUMS).

**Полная приёмка G7 остаётся BLOCKED.** Завершены два объявленных simulation
среза, воспроизведена каждая группа и проверена упаковка. Новая сопоставленная
local EL+CL серия, testnet и независимый чистый повтор другим исполнителем не
состоялись. Денежное преимущество не заявляется. `COMPLETE` ниже означает
полноту конкретного плана, а `UNRESOLVED` сохраняет неполноту финансового исхода.

## Текущий v4: что действительно выполнено

| Кампания | Охват | Итог |
|---|---|---|
| [release-v4](campaigns/release-v4/status.json) | W1-01 / pseudorandom / medium, 5 training и 20 held-out seeds | 25/25 VERIFIED, 290 policy results, все финансовые исходы UNRESOLVED; 1/150 core cells |
| [variants-v4](campaigns/variants-v4/status.json) | 49 groups, 24 experiment IDs, включая reference | 49/49 VERIFIED; W6/W7 исходные fault workloads, большинство остальных строк W1-01 diagnostic |
| [Полная матрица](full-matrix-v4/plan.json) | 750 training + 3000 held-out + 1274 research = 5024 groups | [BLOCKED_RESOURCE](full-matrix-v4/preflight.json), массовое исполнение не начато |
| [Сетевая матрица](network-input-matrix.json) | 18 cells × B0–B7 = 144 arms | NOT_EXECUTED, prepared resource/workload/reset pins отсутствуют; никакие фиктивные pins не подставлены |

Эти два завершённых среза имеют разные scopes; их нельзя сложить и назвать
полной приёмочной кампанией. Диагностическая серия проверяет исполнимость всех
ветвей и сохранение отрицательных результатов. Один smoke seed не получает
доверительного интервала. W8/preloaded и saturated fairness имеют отдельные
исторические доказательства вне 5024 групп: [W8](../benchmark-boundary.json),
[fairness](../benchmark-saturated-fairness.json).

Во всех восьми policies training закончилось `NO_ELIGIBLE_CONFIGURATION`:
непогашенные финансовые обязательства сохранились у всех пяти training seeds.
Default и selected поэтому явно совпадают. У всех 22 contrasts полная денежная
разность имеет ноль определённых пар. [Проверка core report](proofs/current-core-check.json)
содержит точные fractions и paired intervals; исходные пары сохранены в полном
JSON отчёте. Результат не превращён в заявление об успешном tuning или экономии.

Горизонт исходной методики неизменен: 120 s warmup + 1800 s arrivals + 600 s
drain. Model finality lag составляет 768 s. Поздние обязательства остаются
`UNRESOLVED`; перезапуск не продлевает наблюдение.

### Точные pins

| Объект | SHA-256 |
|---|---|
| Frozen study index | `2bd751f7cea941c00552dc7dca9aefc2534b433074de6ae897582304037d08b4` |
| v4 simulation runtime | `e483017511adf396b09bcf7a7f1cddc420789d121301b5dced01fdf1c4bd9e92` |
| Captured runtime inventory | `413ae84b29f8b5c835c54c3cba84a3e21f34c243d1bdb41e5cc0d93d2a9c9161` |
| pnpm lockfile | `19b45ce236f008c64c26c9e81cbb31a4a44cfcf789aa5f09b8083f8317a3ffc6` |
| release-v4 plan | `bb5e218219ef1ab056185952cfb52fbaeb1fa2e44e6969972057ad8ee31de9a3` |
| release-v4 report | `1e1b3757ca8a8e2938a1544bb8a1be67ed33da609c974d689a48bb3b22e51ea5` |
| variants-v4 plan | `6e66fe2fb3298b1d4d38afa8a2ae1ad3a7f9d4a835c2f52fcbdbf7c6a52eb3ba` |
| variants-v4 report | `e8e0ffb9743e24cb5d864579ba911b329f7f93974f1056fe086742af0cf45481` |
| full-v4 plan | `d907af25eb0ea41c3af1031114061ae3005eb83782965cea75f527645cfbd20e` |

Полные вычисленные отчёты:

- [Core JSON](campaigns/release-v4/reports/1e1b3757ca8a8e2938a1544bb8a1be67ed33da609c974d689a48bb3b22e51ea5.json)
  и [Markdown](campaigns/release-v4/reports/1e1b3757ca8a8e2938a1544bb8a1be67ed33da609c974d689a48bb3b22e51ea5.md).
- [Research JSON](campaigns/variants-v4/reports/e8e0ffb9743e24cb5d864579ba911b329f7f93974f1056fe086742af0cf45481.json)
  и [Markdown](campaigns/variants-v4/reports/e8e0ffb9743e24cb5d864579ba911b329f7f93974f1056fe086742af0cf45481.md).
- [Training selection](campaigns/release-v4/selections/W1-01/pseudorandom/medium.json)
  и [sealed release](campaigns/release-v4/training-release.json).

## Ресурсы и внешняя приёмка

Свежий full preflight наблюдал 6 506 315 776 свободных bytes. Оценка retained
inputs/journals составляет 10 181 999 243 264 bytes, крупнейшего временного
replay — 14 156 824 576 bytes; резерв свободного места — 536 870 912 bytes.
`estimateIsBound=false`: это плановая модель хранения, а не доказанная граница
или фактически измеренный объём всей кампании. Матрица и журналы не усечены для
вместимости.

Сетевые 144 arms требуют по 2520 s наблюдения: 100,8 h при последовательном
исполнении, дополнительно к подготовке/проверкам. Это расчёт, а не выполненное
измерение. Реализация использует private disposable profiles, production
admission/codec/KZG/nonce/budget/signing, independent reader, durable SQLite
journal и фактический loopback fault proxy. Синтетические RPC/block fixtures в
тестах не объявлены живой EL+CL квалификацией. [Сетевой runtime inventory](network-runtime.json)
фиксирует сборку, но сам по себе не доказывает публикацию транзакции.

Остаток G7: ресурсный запуск всей матрицы, настоящие matched local EL+CL arms,
отдельная testnet qualification, актуальная калибровка для каждого заявляемого
fork и независимый clean-room repeat. Hard NFR и G6 опубликованы отдельно в
[scheduler evidence](../main-scheduler-2026-11-30/README.md).

## Проверки реализации

Итоговая общая проверка текущего дерева:
[result.json](../main-verification-2026-11-30/final-core-1/result.json) и
[unit.log](../main-verification-2026-11-30/final-core-1/unit.log).
Dashboard: **50/50**, benchmark Node: **52/52**, campaign Python: **7/7**,
analysis Python: **23/23**. Общий source inventory
`92c5e46b3b6a90b0d8114bd35c1b28173b967f123eaae24f1b09af2a4754e2e3`,
`sourcesUnchanged=true`. Unit log SHA:
`c6fe9a94f8f7a878fbe4ae117cdb5bc0b992465fa25ba968791ae19a50e6abd8`.

| Целевая проверка | Сохранённое доказательство |
|---|---|
| 181 настоящая admitted B1 запись; delayed/BLOCKED middle закрывает prefix; после eligibility выбирается 180; все восемь policies проходят prepare/sign/KZG | [10/10 PG](tests/research-comparator-prefix-regression.log) |
| Подписанный W4 с 119 heads и 400-head extra baseline stress; global uniqueness/negative bounds | [10/10 baseline](tests/research-baseline-window-regression.log) |
| Selected-mode read/export, no future leakage, W6 domain-safe workload | [7/7 targeted](tests/research-final-core-unit.log), затем общий clean unit suite |
| Exact historical ZIP bytes и BFF auth/export regression | [1/1 PG](tests/research-auth-export-regression.log), [pinned exports](proofs/research-reference-export-check.json) |
| 2400 receipts, bounded incremental observation, independent proofs, nonfinal mid-poll reorg и finality lag | [Targeted adapter PASS](tests/research-final-network-adapter.log), затем dashboard 50/50 |
| 38 400 inputs, bounded SQLite writes, crash/resume и immutable horizon | [Journal/worker evidence](../main-scheduler-2026-11-30/README.md), затем dashboard 50/50 |
| Подключение extracted runtime только при правильном index/files/Node/lock | [Reconnection proof](proofs/runtime-v4-reconnection.json) |
| Полный archived v4 slice сначала VERIFIED, затем однобайтовая порча копии отклонена; оригинал сохранён | [Archive integrity proof](proofs/current-archive-integrity.json) |

Первый общий targeted network log в `tests/research-final-network-unit.log`
сохранён с **31/32**: новый fixture не отвечал на необходимый `eth_blockNumber`.
Исправлен только fixture; guard не ослаблялся. Targeted повтор и последующий
общий clean dashboard 50/50 прошли. Этот старый лог не выдан за итоговый PASS.

## Что лежит в архивах

`archives/research-runtime-r1-v4.tar.gz` содержит captured execution modules,
frozen inputs, schemas, analysis, lockfile и checksum inventory. Два текущих
архива `research-campaign-r1-release-v4.tar.gz` и
`research-campaign-r1-variants-v4.tar.gz` содержат **полные** raw inputs,
decision journals, manifests/results, receipts независимого replay, selections,
логи и отчёты; ни строки, ни seeds не удалены.

Исторические архивы сохранены отдельно:

- `research-runtime-r1-v1/v2/v3`: прежние исполняемые snapshots с собственными pins.
- `research-campaign-r1-slice`: первый завершённый срез на captured v1.
- `research-campaign-r1-variants-v2`: 49/49 на captured v2, включая сохранённую
  незавершённую попытку и успешное продолжение с `--retry-incomplete`.
- `research-campaign-r1-final-slice`: предыдущий 25/25 на captured v3.
- `research-campaign-dev1`: 16 проверенных groups, затем отказ из-за runtime
  drift; это намеренно FAILED evidence, не полный результат.
- `research-campaign-r1-variants`: первоначальная неуспешная попытка, выявившая
  смешение request count и unique IDs; она не заменена новым успешным запуском.
- `research-campaign-r1-tamper-copy`: намеренно повреждённая отдельная копия
  раннего среза; исходный срез сохранён.

Точные размеры и SHA-256 каждого архива перечислены в `index.json`. Содержимое
исторических запусков не переписано на финальной сборке. V4 core metrics совпали
с v3; v4 research metrics совпали с v2, что записано в отдельных proofs. Совпадение
метрик не объединяет происхождение, runtimes или scopes.

## Воспроизведение из сохранённого архива

В корне этого evidence каталога:

```sh
sha256sum -c SHA256SUMS
mkdir -p /tmp/blobbus-study-v4
tar -xzf archives/research-runtime-r1-v4.tar.gz -C /tmp/blobbus-study-v4
tar -xzf archives/research-campaign-r1-release-v4.tar.gz -C /tmp/blobbus-study-v4
```

Captured runtime имеет режим **SAME_HOST_PINNED_INSTALLATION**. Он содержит
workspace execution files, но не переносимый архив сторонних node_modules.
Внешние symlinks из исходной машины нужно заново связать с уже установленным
checkout того же lockfile. На чистом стенде сначала установите зависимости
этого checkout через `pnpm install --frozen-lockfile` и используйте Node
v22.21.1. Затем, указав абсолютный путь установленного checkout:

```sh
python3 -B restore-runtime-links.py \
  /tmp/blobbus-study-v4/research-runtime-r1-v4 /absolute/installed/BlobBus \
  --index-sha256 413ae84b29f8b5c835c54c3cba84a3e21f34c243d1bdb41e5cc0d93d2a9c9161
python3 -B /tmp/blobbus-study-v4/research-runtime-r1-v4/apps/benchmark-runner/analysis/campaign.py \
  verify /tmp/blobbus-study-v4/research-campaign-r1-release-v4 \
  --plan-sha256 bb5e218219ef1ab056185952cfb52fbaeb1fa2e44e6969972057ad8ee31de9a3 \
  --replay
```

Helper не скачивает пакеты, не меняет captured execution files и не переписывает
архив. Он проверяет inventory/lock/Node/package versions, меняет только links
в распакованной рабочей копии и затем сравнивает runtime fingerprint. Для старых
snapshots требуется установленный checkout их собственного lockfile. Путь
исторического source dependency из symlink сам по себе не считается надёжным.

Чтобы воспроизвести все variants, распакуйте соответствующий v4 archive и
используйте тот же captured runner с plan pin
`6e66fe2fb3298b1d4d38afa8a2ae1ad3a7f9d4a835c2f52fcbdbf7c6a52eb3ba`.
Без `--replay` команда проверяет сохранённые bytes и receipts; с флагом заново
исполняет каждую группу. В исходных кампаниях replay уже был обязательным перед
фиксацией каждой квитанции.

Исполнение новой полной кампании и отдельной живой сетевой qualification:
[CAMPAIGNS.md](../../../apps/benchmark-runner/CAMPAIGNS.md) и
[NETWORK_COMPARISON.md](../../../apps/benchmark-runner/NETWORK_COMPARISON.md).
Новая кампания получает новый каталог и plan pin. Уже опубликованные результаты
и текущий frozen protocol не используются как изменяемые рабочие файлы.
