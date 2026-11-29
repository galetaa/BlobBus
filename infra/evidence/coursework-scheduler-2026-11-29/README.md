# Диагностика полного такта scheduler: G6 остаётся открытым

**Результат:** проверка smoke успешно выполнила реальные SQL-транзакции и сохранила измерения, но требование времени **не выполнено**. В спокойной последовательной паре p95 составил **155,688 мс** у контроля и **150,414 мс** у кандидата при ориентире ≤100 мс. Медиана кандидата выросла с **123,286 до 132,225 мс**. Уверенного улучшения нет; обе небольшие оптимизации **отклонены и удалены из production source**, compiled protocol/publisher после отката пересобраны. Это диагностический `NOT_REFERENCE`, а не PASS G6.

Связанные требования: **T-NFR-002, REQ-NFR-002, REQ-SCH-011, REQ-SDK-005**. Исходные исторические результаты и пороги в [scheduler-full-tick](../scheduler-full-tick/README.md) не изменены. Исторический результат 100 000 событий / 600 тактов / p95 158,45 мс не заменён новой малой выборкой.

## Что измерялось

Исполнен существующий [full-tick-profile.mjs](../../../apps/publisher/test/full-tick-profile.mjs): 400 подписанных событий через durable admission, 20 producers, 400 lane; payload 256, 257, 1024, 8191 и 8192 байта. Таймер начинается перед production `dispatchTick` и заканчивается после commit резервирования `PREPARED`. Проверки bytes/domain/schema/signature, KZG, оба gas estimates, выбор транспорта, предиктор и денежное резервирование остаются внутри измерения. После измерения отменяется только unsigned reservation штатной операцией.

RPC возвращает фиксированные локальные наблюдения; транзакции в сеть **не рассылаются**. В спокойной паре было по 40 различных batch hashes. В каждой из 40 пар совпали порядок hash, транспорт, число records, длина пакета и selected payload bytes. Ограниченный discovery прочитал максимум 161 строку/запись индекса в обеих сериях. Полный такт, включая prepare/reserve, имеет отдельные счётчики `rowsRead`; их нельзя подменять счётчиком discovery.

| Этап | Контроль: медиана, мс | Кандидат: медиана, мс | Контроль: p95, мс | Кандидат: p95, мс |
| --- | ---: | ---: | ---: | ---: |
| До discovery | 2,282 | 2,299 | 3,710 | 3,846 |
| SQL discovery | 10,863 | 11,006 | 18,745 | 18,932 |
| От выбора до проверенного пакета | 44,785 | 47,348 | 57,507 | 59,615 |
| Цены транспортов и предиктор | 47,363 | 51,143 | 50,957 | 61,740 |
| Prepare → commit | 17,320 | 19,093 | 24,738 | 23,515 |
| **Полный такт** | **123,286** | **132,225** | **155,688** | **150,414** |

Это одна последовательная пара без доверительного интервала. Малое снижение p95 при росте медиан и отсутствии улучшения целевого этапа не подтверждает ускорение. CPU-heavy suites и builds других агентов были остановлены на время этой пары; фоновая нагрузка самого host не контролировалась.

## Проверенный и отклонённый кандидат

Проверены только две операции:

1. Вынесение `parseAbiParameters('uint256,address,bytes32,address,uint64,bytes32')` из каждого вызова `deriveLaneId` в константу модуля.
2. Имя prepared statement `bb_selected_queue_records_v1` для стабильного запроса выбранных записей. SQL text, параметры, порядок и predicates не менялись.

Кэш результата проверки подписи, KZG или повторяющегося batch не добавлялся. Проверки, размер очереди и gates не отключались. Protocol vectors/values/recovery на кандидате прошли **9/9**; это проверка совместимости bytes, не доказательство полезного ускорения. [Лог тестов](raw/scheduler_protocol_tests.log.gz) и [пересборка после отката](raw/scheduler_restore_build.log.gz) сохранены.

[candidate-reproduction.patch](candidate-reproduction.patch) воспроизводит эти две операции на исходном source. Он восстановлен для повторения эксперимента после отката, поэтому не обозначается как побайтовый снимок первоначального незакоммиченного diff. Этот patch **не применён** в итоговой ветке.

В фактически выполненной паре использовался один compiled кандидат; контрольный [loader](harness/nfr-baseline-loader.mjs.txt) возвращал ABI parsing внутрь вызова и удалял имя prepared query. Он сохранял форму вызова `db.query({ text, values })`; исходный production source использует `db.query(text, values)`. Это точная граница проведённого A/B, а не скрытая замена SQL или алгоритма.

## Где расходуется время

Два отдельных V8 CPU profiles указывают на native KZG path и Keccak как на крупные CPU-участки. В self samples native frame с отображённым V8 именем `verifyCellKzgProofBatch` занял 43,552 и 44,382 мс; `keccakP` — 22,142 и 22,671 мс. Отображённое имя native frame не доказывает, что source-level операция называлась именно так: профиль нужен для локализации KZG backend, а не для переименования измеренной операции.

| Диагностический frame | Profile 0, мс self samples | Profile 1, мс self samples |
| --- | ---: | ---: |
| Native KZG frame | 43,552 | 44,382 |
| `keccakP` | 22,142 | 22,671 |
| `(idle)` — включая ожидание SQL/I/O | 71,862 | 33,945 |
| `node:inspector post` — overhead профилировщика | 96,490 | 62,783 |

CPU sampling существенно увеличил время: p95 этих двух sampled тактов 305,887 мс **не сравнивается** с обычными timing-сериями. По профилю нельзя распределить всё `(idle)` исключительно на SQL. Raw profiles и top frames находятся в [summary.json](summary.json) и `raw/*.cpuprofile.gz`.

Следующая содержательная оптимизация потребует отдельного изменения crypto/processing architecture с независимыми vectors, malformed-input checks и matched измерениями. Удаление повторной верификации и кэширование одного исторически повторяющегося пакета не являются допустимым способом закрыть G6. В этой итерации crypto backend не менялся.

## Host и происхождение

PostgreSQL **17.12**, Node **22.21.1**. `fsync`, `full_page_writes`, `synchronous_commit` включены. Диск `/dev/vdb`, файловая система ext4; доступ к `/sys/dev/block` отсутствует, поэтому `rotational: null`, а не фиктивный SSD. CPU — AMD EPYC 9V74; affinity `0-8`, девять доступных logical CPU; `cpu.max = max 100000`, memory/swap limits `max`. **referenceSize: false**: здесь нет требуемого сочетания 4 CPU / 8 GiB / подтверждённого SSD.

Каждый JSON сохраняет свой `commit`, `trackedChanges`, host profile и workload. Спокойная пара выполнена при HEAD `fc18a5498a1adac0a2ef07cc4291ee325fd9d785` с `trackedChanges: true`. До неё уже был собран research predictor с optional `alphaTenths`; [его delta](predictor-worktree-context.patch) сохранён как контекст. По подтверждению исполнителя, между двумя сериями этот source/dist не менялся; default production вызовы сохраняют alpha=2 и ту же целочисленную арифметику.

Полный immutable snapshot рабочего дерева на каждом запуске не снимался. Поэтому эти данные не выдаются за аттестацию чистого release commit. Сохранены исходные отчёты, контрольные преобразования loader, контекст predictor, воспроизводящий patch, команды и checksums. [SHA256SUMS](SHA256SUMS) покрывает raw evidence, summary и reproduction aids; README в этот список не входит.

Все выполненные серии, в том числе неудобные для гипотезы, сохранены:

| Серия | Тактов | p95, мс | Назначение |
| --- | ---: | ---: | --- |
| `scheduler_baseline_smoke` | 8 | 168,723 | Начальная диагностика |
| `scheduler_optimized_smoke` | 8 | 211,812 | Начальная диагностика кандидата |
| `scheduler_cpu_smoke` | 2 | 305,887 | Только поиск CPU hotspots, sampling включён |
| `scheduler_matched_baseline` | 40 | 176,369 | Exploratory pair, одновременно шли другие suites |
| `scheduler_matched_optimized` | 40 | 174,694 | Exploratory pair, одновременно шли другие suites |
| `scheduler_quiet_baseline` | 40 | 155,688 | Спокойная последовательная пара |
| `scheduler_quiet_optimized` | 40 | 150,414 | Спокойная последовательная пара |

Для каждой серии в `raw/` есть исходный JSON и TAP log, сжатые gzip без изменения содержимого. Exit 0 у smoke означает успешное исполнение диагностического теста: smoke сознательно не закрывает reference performance assertion. Full G6 в этой итерации **NOT_RUN**, G6 **OPEN**.

## Повторение

На обычном стенде, где доступны PostgreSQL Unix sockets и сведения о диске, текущий source проверяется штатным harness. Используйте новый выходной путь:

```sh
pnpm --filter @blobbus/publisher... run build
BB_NFR_SMOKE=1 BB_NFR_SMOKE_TICKS=40 \
  BB_NFR_OUTPUT=/tmp/blobbus-tick-new-smoke.json \
  bash packages/db/test/postgres.sh ../../apps/publisher/test/full-tick-profile.mjs
```

На текущем audit host использовался disposable loopback TCP cluster, потому что Unix sockets недоступны. Снимки адаптеров лежат в `harness/` как текстовые evidence. Они меняют test transport/путь CA и возвращают `rotational: null` при отсутствующем sysfs; product sources, assertions и размеры workload не подменяются. Зафиксированная команда для спокойного контроля:

```sh
PATH=/workspace/scratch/988189d51dc5/audit/tools/bin:$PATH \
NODE_NO_WARNINGS=1 \
NODE_OPTIONS=--experimental-loader=/workspace/scratch/988189d51dc5/audit/tools/nfr-baseline-loader.mjs \
BB_NFR_SMOKE=1 BB_NFR_SMOKE_TICKS=40 \
BB_NFR_OUTPUT=/workspace/scratch/988189d51dc5/audit/logs/scheduler_quiet_baseline.json \
  bash /workspace/scratch/988189d51dc5/audit/tools/postgres-tcp.sh \
  /workspace/scratch/988189d51dc5/audit/project/BlobBus-unlib/apps/publisher/test/full-tick-profile.mjs
```

Для кандидата loader был `nfr-tcp-loader.mjs`, выходной файл `scheduler_quiet_optimized.json`; прочие параметры совпадали. Baseline loader требует compiled кандидата и намеренно отказывает после его удаления. Для повторения A/B используйте отдельный checkout, примените reproduction patch, пересоберите protocol/publisher, перенесите harness с исправленными абсолютными путями и сохраняйте новые файлы. Не применяйте отклонённый patch к рабочему deployment.

Полный G6 запускается отдельно на reference host с каталогом PostgreSQL на реальном SSD. Нужны 100 000 durable событий, 600 тактов и исходный порог ≤100 мс; smoke, CPU sampling и forced transport не задаются. Пример штатного запуска после сборки, с существующим writable SSD-каталогом и свободным выходным именем:

```sh
systemd-run --user --quiet --scope \
  -p CPUQuota=400% -p MemoryMax=8G -p MemorySwapMax=0 \
  taskset -c 0-3 env TMPDIR=/srv/blobbus-nfr-ssd \
  BB_NFR_OUTPUT=/srv/blobbus-nfr-ssd/full-tick-new-reference.json \
  bash packages/db/test/postgres.sh ../../apps/publisher/test/full-tick-profile.mjs
```

Harness сам отклоняет несоответствующий reference host и сохраняет отрицательный результат при превышении времени. Эта тяжёлая кампания здесь не запускалась и её результат не предполагается заранее.
