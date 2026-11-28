# 13. Исследовательские эксперименты и воспроизводимость

Версия: 1.1.0. Статус: **протокол будущего исследования; измеренных результатов в ТЗ нет**. Параметры BB-1 заданы в [SPEC_BASELINE.md](../SPEC_BASELINE.md), функциональная корректность проверяется по [12_TEST_STRATEGY.md](12_TEST_STRATEGY.md). Сравнение проводится после прохождения correctness gates: экономия ценой потерянных событий, слабой верификации или пропуска дорогих запросов не принимается.

## 13.1. Исследовательские вопросы

H1: уменьшает ли ограниченное ожидание и выбор blob/calldata фактически оплаченную сетевую стоимость при сопоставимом обслуживании входной нагрузки? H2: как EDF + weighted DRR и reservation меняют хвост задержки, starvation и доли producer относительно FIFO и score policy? H3: какие издержки создают подписи, ABI, проверка данных, архивация и надежная доставка? H4: в каких режимах предложенная политика проигрывает простым правилам?

Это проверяемые гипотезы, не обещания положительного результата. Разрешены выводы «выигрыш не обнаружен», «выигрыш только при данной нагрузке» и «простая политика лучше». Новизна оценивается по конкретному сочетанию механизмов BB-1 и экспериментальному результату; shared blobs, выбор транспорта и cost/delay optimization сами по себе не объявляются новыми.

| ID | Требование | Приоритет | Метод проверки |
| --- | --- | --- | --- |
| REQ-BENCH-001 | Выполнить восемь описанных preset на общих fixtures и условиях, кроме явно указанного алгоритмического различия. | P1 | Manifest и comparison matrix. |
| REQ-BENCH-002 | Ни одна online policy не получает будущих arrivals, fee points, failures или результатов включения. | P1 | Replay access audit и тест с измененным будущим. |
| REQ-BENCH-003 | Отдельно представить simulation, local EL+CL и testnet результаты; не смешивать их в одной колонке actual cost. | P1 | Source field каждой серии. |
| REQ-BENCH-004 | Учитывать offered/accepted/rejected/backlog/censored события и полностью оплаченные reverted/duplicate tx. | P1 | Сверка ledger и conservation counts. |
| REQ-BENCH-005 | Сохранить inputs, seeds, versions, configs, decisions, receipts и способ вычисления каждого графика. | P1 | Независимый повтор на чистом стенде. |
| REQ-BENCH-006 | До held-out теста заморозить настройки, workload families, основной набор метрик и критерии сравнения. | P1 | Hash протокола и chronology в отчете. |
| REQ-BENCH-007 | Выполнить ablations, sensitivity и неблагоприятные сценарии; публиковать отрицательные результаты. | P1 | Полнота итоговой таблицы. |
| REQ-BENCH-008 | Подтвердить hard NFR отдельным измерением, а исследовательский выигрыш оценивать с неопределенностью. | P1 | Раздельные acceptance и research reports. |

## 13.2. Сравниваемые политики

Общие условия: одинаковые signed events, payload, ABI, registry, one-blob cap, authorization, archive/retrieval policy, admission/budget limits, durable implementation и failure model. Транспорт меняет размещение, но не содержание события. Calldata baseline публикует все batchBytes, а не только digest. Порог размера применяется к actual ABI bytes. Общий FIFO tie-break: durable acceptedAt, producer address, lane key, sequence, eventId. Исключение — явно заданный score/deadline ordering с тем же финальным tie-break.

Все варианты используют один и тот же sender bottleneck: максимум один unresolved broadcast attempt на publisher EOA; следующий nonce доступен после INCLUDED. Admission urgent tokens общие: producer rate8192 marginal bytes/s, burst32768; global rate16384 bytes/s, burst126972, если scenario не задает другую одинаковую конфигурацию. B7 не получает дополнительный бюджет, ключи, квоты или более быстрый RPC относительно B5.

| ID / preset | Точное правило первой версии | Роль |
| --- | --- | --- |
| B0 `calldata_immediate_v1` | Каждое принятое событие отправляется отдельным calldata batch при доступном nonce; ограничение lane сохраняется. | Проверка учета fixed overhead; отдельно от основных экономических выводов. |
| B1 `calldata_batched_v1` | FIFO packing; отправка при невозможности добавить следующий eligible record из-за byte/count cap либо oldest age=60000 ms; только calldata. | Сильный batching comparator, исключающий искусственный выигрыш над одиночными tx. |
| B2 `blob_full_timeout_v1` | Те же FIFO packing и triggers, только одна blob; timeout=60000 ms. | Простая стратегия заполнения и ожидания. |
| B3 `bam_like_v1` | FIFO в группе lane; группа готова при fill≥0.75 либо oldest age≥60000 ms либо count≥8; группы упаковываются oldest-first, не вмещающаяся группа пропускается целиком. Только blob. | Адаптация заданной BAM policy к BB-1, без заявления протокольной совместимости. |
| B4 `auto_current_v1` | FIFO batch/trigger B1; в момент отправки выбрать минимальную текущую оценку среди feasible blob/calldata. Прогноз и дополнительный wait отключены. | Практический comparator выбора транспорта. |
| B5 `edf_drr_auto_v1` | Та же candidate selection, urgent reservation и admission, что B7; trigger при full/count cap, oldest age=60000 ms либо effective deadline−guard. Выбор транспорта по текущей цене; прогнозное ожидание отключено. | Выделяет вклад cost waiting при сильной fairness/deadline политике. |
| B6 `amfs_adapt_v1` | Score по bid/wait/size для eligible lane prefixes; trigger B2, текущий blob transport; проектные адаптации ниже. | Сравнение с опубликованным семейством shared-blob scoring. |
| B7 `blobbus_v1` | Полная политика [05_SCHEDULER.md](05_SCHEDULER.md): EDF + DRR, reservation, fork-aware transport choice, bounded cost wait и guard. | Исследуемый вариант. |

Под «full» понимать невозможность добавить очередной выбранный eligible record, а не требование заполнить до недостижимого byte value. Если вариант допускает skip-to-fit, это фиксируется в manifest; нельзя незаметно дать такой packer только B7. B3 сохраняет собственное whole-group правило как исследуемое отличие. Инвариант lane prefix обязателен для всех вариантов; ни один comparator не получает преимущество путем публикации потомка без предшественника.

Группа B3 — максимальный непрерывный prefix одной lane, который сам помещается в один BB-1 batch; бесконечная очередь не становится одной заведомо невмещающейся группой. Fill группы считается по ее одиночному ABI batch, а финальная упаковка пересчитывает фактические общие bytes с одним header224. B1/B2/B4 также не останавливают очередь на whole-lane размере: выбирается допустимый record prefix. При нескольких ready groups B3 оставляет whole-group skip как собственное ограничение, отражая packing loss в метриках.

BAM-like опирается на pinned [default policy, commit 75f45d8e…](https://github.com/defi-wonderland/bam/blob/75f45d8e49316a308fc4bff9c307837b9acf72c0/packages/bam-poster/src/policy/default.ts). При реализации сверить именно этот revision и сохранить mapping отличий: BB-1 lane вместо tag, собственный codec/size cap, общий admission. Название не означает запуск официального BAM или воспроизведение его протокола. Практика переключения blobs/calldata/auto описана в [официальной документации OP batcher](https://docs.optimism.io/chain-operators/guides/configuration/batcher); B4 — самостоятельный BB-1 comparator, а не эмуляция всей OP Stack.

Перед held-out прогоном выполнить общий training grid: timeout 15000/60000/300000 ms, fill 0.75/0.90/1.00 там, где параметр применим. Для каждой политики разрешен одинаковый бюджет 12 конфигураций, выбор по заранее заданному Pareto cost/latency/coverage критерию. В основном отчете одновременно показать default и выбранный на training вариант. Нельзя выбирать лучший timeout по будущему тестовому trace или давать B7 больший tuning budget.

### Адаптация AMFS

Источник модели: Saif, Migliorini, Spoto, [Adaptive Multi-Factor Scoring in Shared Blob…](https://www.researchgate.net/publication/389905456_Adaptive_Multi-Factor_Scoring_in_Shared_Blob_for_Improving_Data_Availability_in_Layer_2_Blockchains), DOI [10.1109/ICBC64466.2025.11114451](https://doi.org/10.1109/ICBC64466.2025.11114451). Используется weighted score нормированных bid, waiting rounds и size; веса обновляются exponential smoothing. Публикуемые авторами наблюдения median wait не трактуются как индивидуальные deadline guarantees.

Для нашего comparator фиксируются следующие **проектные адаптации**, которые не являются точным воспроизведением эксперимента статьи:

- Один contender — непрерывный prefix одной lane, построенный до32768 marginal ABI bytes либо до доступного конца; marginal bytes равны сумме `544+pad32(payloadLen)`. Слишком большой единичный record остается целым, общий batch cap сохраняется. Round=1000 ms simulated time; waiting rounds считаются от появления oldest record.
- `score = α·b + β·w + γ·s`; b и w — min-max normalization текущих contenders, при нулевом диапазоне значение0; `s=prefixMarginalBytes/(126972-224)`. Веса сначала1/3, затем нормируются к сумме1. При нулевой сумме оставить предыдущие веса.
- Current targets: mean bid/max bid, median wait/10 rounds, mean prefix marginal bytes/(126972−224). Нулевой знаменатель дает0. Smoothing factors `(0.5,0.9,0.7)`; расчет на входах текущего round, порядок и precision фиксируются. Score descending, затем общий tie-break; целый prefix, который не вмещается, пропускается.
- BB-1 не имеет оплаты участников. В основной серии `bid=1` для всех — это нейтральный синтетический признак, не ETH и не revenue. В sensitivity bids берутся из фиксированного fixture; они не входят в стоимость сети и не доступны только одному варианту как скрытые ресурсы.
- Не добавлять AMFS неописанный starvation backstop ради улучшения результата. Вариант с guard допустим как отдельная ablation `amfs_adapt_guard`, с явным новым именем. Сохраняются все scores/weights и mapping к prefix.

DRR comparator основан на идее учета обслуживания через deficit из [оригинального отчета Shreedhar/Varghese](https://repository.library.washu.edu/cse_research/339/); конкретные producer aggregation, quantum, reservation и компенсация attempts являются решениями BB-1.

## 13.3. Workloads и входные traces

Генератор принимает `scenarioId, generatorVersion, seed, chainDomain, producerCount, laneCount, arrivalModel, payloadModel, classMix, weights, failureTrace`. PRNG и seed derivation закрепить в коде и manifest; не использовать `Math.random()` или время запуска. События формируются заранее, подписи и payload bytes повторяемы. Для публичного testnet тестовые ключи и адреса иные, но workloads логически сопоставимы; эта смена domain фиксируется.

| Family | Заданные параметры основной серии | Назначение |
| --- | --- | --- |
| W1 sparse | 20 producer, по одной lane; Poisson aggregate λ=0.1/1/5 events/s; payload 256 bytes; classes 10/60/30%. | Недозаполненные blob и задержка ожидания. |
| W2 steady | 20 producer; λ=20/50/100; payload 256/1024/8192 bytes отдельными сериями; classes 10/60/30%. | Режимы до и возле capacity, влияние overhead. |
| W3 burst | Base 10/s; каждые 120 s burst 200/s на 10 s; 40 producer; смесь payload 256:1024:8192=60:30:10%. | Queue growth, drain и admission refusals. |
| W4 skew | 20 producer, λ=5/20 events/s, payload1024; один генерирует80% bytes, остальные делят20%; отдельный вариант100 lane у hot producer. | Защита от stream splitting и распределение обслуживания. |
| W5 priorities | 20 producer, λ=20/s, payload1024; urgent fraction0/10/50/90%, остаток standard; веса1 либо повторяющиеся1/2/4. | Reservation, weighted fairness и overload. |
| W6 adversarial | Gaps, conflicting valid events, duplicates 1/10%, signature faults 1%, max-sized payload; порядок задан fixture. | Стоимость отказов и надежность; отдельно от чистой экономической серии. |
| W7 availability | 60 s RPC outage, 30 s lost replies, 120 s archive outage, один controlled pre-final reorg. | UNKNOWN, recovery и censored delays. |
| W8 boundary | Queue 100000, producer cap5000; размеры у ABI padding/cap; quote stale; budget insufficient. | Предельные условия без обещания SLO. |

Основной размер payload фиксируется в bytes, не в «KB». Две серии содержимого: pseudorandom bytes и zero-heavy bytes с долей нулей 80%; BB-1 compression выключена. Это нужно для корректного сравнения calldata gas, а не для получения искусственной бесплатной blob. Arrival times одного seed одинаковы у всех policies; rejections не удаляют событие из offered cohort, producer retry моделируется общей backoff policy.

Если строка не задает иначе: одна lane на producer, равномерное распределение потока между producer, Poisson arrivals, class mix10/60/30%, weight1. W6/W7 используют базовую нагрузку W1 λ=1/s, payload256,20 producer, меняя только перечисленные faults. W7 начинается после warmup: RPC outage на240s, lost replies на480s, archive outage на720s, reorg на960s. W6 выбирает повреждаемые события детерминированно по seed. W8 не участвует в экономическом усреднении: это явно preloaded boundary fixture, без имитации обычного admission. Для dedicated saturated fairness дополнительно использовать общий frozen eligible snapshot normal-only с достаточной очередью у20 producer; этот microbenchmark не подменяет end-to-end admission experiment.

Training seeds `1001..1005`, held-out seeds `2001..2020`; диапазоны неизменны после freeze. Core simulation: W1–W5 × заранее выбранные low/medium/high fee traces × 20 seeds × presets. Необязательные Cartesian combinations не создаются автоматически: до запуска записать явный scenario matrix и обоснование исключений. W6–W8 выполняются как отдельные fault/limits серии. Smoke использует один seed, не участвует в выводах.

В основной run: warmup 120 s, steady arrivals 1800 s, затем arrivals прекращаются и drain до 600 s. Учитывать отдельно cohort warmup и основной cohort. Если queue осталась, ее не сбрасывать в отчете: duration до horizon right-censored. При сохраняющейся невозможности обслуживания остановка происходит по заранее заданному horizon, а не когда график стал выгодным.

Fee trace содержит chain/genesis, block number/hash/parentHash/timestamp, observedAt, active fork parameters, baseFeePerGas, blob-related header fields, priority-fee input и источник. Chain trace дополнительно содержит capacity, RPC latency/errors, receipts и finality observations там, где они реально известны. Пропуски и источник interpolation отмечаются. Raw trace immutable с SHA-256, URL/выгрузкой и временем получения; суммы в integer wei.

Online engine видит только данные с `observedAt≤decisionTime`; predictor обучается только на префиксе. Historical replay с exogenous fees не моделирует влияние собственных tx на будущую цену. Price-only trace не позволяет объявить measured inclusion/finality: их модель задается отдельно и подписывается как simulated. Offline oracle допустим лишь как отдельная теоретическая lower bound, никогда как конкурентная online policy.

## 13.4. Симуляция и проверка модели

События одного timestamp исполняются в фиксированном порядке: новые chain/failure observations → завершенные durable actions/receipts → arrivals/admission → deadline/scheduler decision → delivery. Порядок, tie-break и precision входят в simulator version. Длительность CPU и DB не подменяется нулем для утверждений о производительности: simulation исследует policy, NFR измеряются отдельно.

Local EL+CL серия: не менее пяти парных повторов W1/W2/W4 и по одному полному run W6/W7 на каждой поддерживаемой fork profile. Testnet серия подтверждает отправку, независимое получение и receipt arithmetic минимум для трех допустимых размеров batch обоих транспортов; она не заменяет статистику controlled comparison. На публичной сети fee snapshots между последовательными вариантами различаются; фиксировать это ограничение и не выдавать разницу за причинный эффект политики.

Перед экономическими выводами на одинаковых calldata/blob inputs сравнить модель gas с реальным execution по каждой fork profile. В случае несоответствия публиковать error distribution и исправить модель либо ограничить выводы. Network transaction gas cap, wrapper/proof requirements и доступные RPC capabilities проверяются заново; константы исторического fork не переносятся молча.

## 13.5. Метрики и учет

### Стоимость

Для завершенного canonical receipt:

```text
txCostWei = gasUsed * effectiveGasPrice
          + blobGasUsed * blobGasPrice
runCostWei = sum(txCostWei всех оплаченных tx данного run)
costPerUniqueFinalized = runCostWei / uniqueValidFinalizedEvents
costPerPayloadByte = runCostWei / uniqueValidFinalizedPayloadBytes
```

Для calldata blob-слагаемое равно нулю. Учитывать reverted tx, повторные publications, замену, если она реально оплачена, и служебные checkpoints; отдельно показывать subtotal data/checkpoint/revert/duplicate. Fee cap не является фактическим расходом. Orphaned receipt не считается finalized оплатой canonical chain. UNKNOWN имеет неразрешенную стоимость; такой run помечается incomplete и не используется для окончательного процента экономии до reconciliation. Reservations и debits показываются отдельно. При нулевом denominator результат undefined, не 0.

`saving=(costBaseline−costVariant)/costBaseline` допустим только для одинакового completed offered cohort и одинакового coverage; иначе выводить Pareto cost/coverage/latency без единственного «выигрыша». Временная стоимость accepted-but-pending не исчезает из знаменателей задержки. Не распределять стоимость только на успешно выбранные дешевые запросы, скрывая остальные. Storage/RPC/CPU costs публикуются отдельными физическими показателями; денежная конверсия требует указанного тарифа/даты и sensitivity, не произвольной суммы с network wei.

Снижение costs при большей доле deadline misses либо худшей tail latency показывать как trade-off. Заявление об улучшении при сопоставимом SLO требует заранее выбранного допуска по miss ratio/p95 и его проверки на held-out runs; допуск нельзя вводить после просмотра результата. Общая стоимость и соблюдение SLO показываются рядом с каждым процентом экономии.

### Задержка, пропуски и backlog

Для события записать outboxCommittedAt, firstSubmit, durableAccepted, firstRpcAccepted, included, finalized, verifiedAvailable, consumerApplied. Producer-created→dispatch измеряется от фактического outbox commit в инструментированном генераторе, а не от произвольного signed createdAtMs. В многохостовом run фиксировать clock offsets/неопределенность; отрицательную latency не обрезать молча. Показать created→dispatch и accepted→dispatch отдельно, затем inclusion/finality/application lag. Miss определяется относительно сохраненного deadline; dispatch означает RPC accepted, а не finality. RPC timeouts остаются UNKNOWN до reconciliation; поздно подтвержденный receipt не позволяет придумывать отсутствующий timestamp RPC ответа.

Основной accepted SLO denominator — все accepted события, deadline которых наступил к horizon. Неотправленные с истекшим deadline считаются miss. Еще не истекшие pending показываются отдельно. Для offered cohort публиковать acceptance ratio, refusals по причинам, retries, producer outbox wait, completed fraction, backlog count/bytes/oldest age. Latency quantiles только completed событий помечать conditional; дополнительно дать число right-censored и нижние границы их ожидания. Survival analysis допустим с явными предпосылками цензурирования; нельзя считать административный timeout успешной доставкой.

### Fairness и utilization

Fairness измерять по actual encoded record bytes на producer, нормируя на configured weight. Для interval Δ выделить множество producer, которые весь interval были backlogged, authorized, имели eligible prefix и не были индивидуально budget blocked; причины исключения и их число обязательны. У каждого `x_i=servedBytes_i/weight_i`; `J=(sum x_i)^2/(n*sum x_i^2)`. При n=0 либо total service=0 индекс undefined. Делать отдельно all-class и ordinary reserved-capacity серии. Общий budget outage не превращается в хорошую fairness: показывать zero-service intervals.

Основная delivered-service серия считает marginal bytes уникальных VALID событий по первому FINALIZED canonical publication; повторные occurrences не увеличивают delivered throughput и fairness. Отдельная scheduler-service серия считает DRR/EDF selected bytes с debit/compensation по ledger. Эти ряды не смешиваются: finality lag и unresolved attempts могут различать их во времени. Публиковать оба временных определения и backlog eligibility. Fixed ABI header не приписывать одному producer только из-за порядка records; fairness uses marginal bytes.

Записывать signed serviceClass и selection mode `EDF / DRR_RESERVED / DRR_REMAINDER` отдельно: approaching-deadline standard/bulk также может попасть в EDF. DRR-only fairness использует множество producer с normal eligible prefix; общий weighted fairness для EDF+DRR не гарантируется. Credit ledger списывает только DRR-selected marginal bytes, urgentServedBytes публикуется отдельной метрикой. Adaptive guard2..5s является отдельным preset/config и ablation; основная серия имеет fixed2000ms у B5 и B7.

Jain index — только один показатель. Обязательны min/max normalized service, per-producer p95/max wait, longest eligible no-service interval, доля intervals без обслуживания и starvation counter. При динамическом active set использовать короткие окна 60 s и дополнительно weighted ideal service integral по доступной емкости; нельзя сравнивать потребителя без спроса с постоянно ожидающим. Разбиение producer на lane не меняет denominator weights.

Для batch длины L и суммы payload P:

```text
ABI metadata/signature overhead = L - P
blob frame overhead = 4
blob logical padding = 126976 - 4 - L
field-element padding = 4096
physical blob bytes = 131072
ABI fill ratio = L / 126972
payload physical utilization = P / 131072
```

Отдельно измерить transaction wrapper, commitments/proofs, HTTP/API и archive storage overhead. Не называть `ABI fill ratio` полезной загрузкой payload. Per-event allocation общего metadata — аналитическая условность, метод фиксируется; aggregate transaction fee остается первичным измерением.

## 13.6. Статистический анализ, ablation и отчет

Сначала показывать абсолютные costs, achieved throughput, coverage и latency distribution, затем относительные изменения. Для каждой серии: n runs/n events, median, p90/p95/p99, min/max, ECDF и 95% confidence interval парной разницы. Единица повторения — независимый seed/run, а не отдельный коррелированный event. Использовать paired bootstrap по runs; для длинных trace при block bootstrap фиксировать block length и sensitivity. При менее 10000 completed samples p99 помечается как нестабильная оценка и сопровождается количеством tail observations; нельзя дорисовывать точность.

Не смешивать разные workload families в один средний «процент экономии». Основные выводы заранее относятся к H1–H4; при множественных формальных significance tests указать family/correction. Представлять practical effect и доверительный интервал, а не только p-value. При CI, пересекающем ноль, статистически убедительный выигрыш не установлен.

Обязательные ablations B7: без cost wait; всегда blob; всегда calldata; EDF без DRR; DRR без EDF; reservation=0/20/40%; fairness per-lane вместо per-producer как негативный контроль; EWMA alpha=0.1/0.2/0.5; guard=1000/2000/5000 ms; archive verification off только как диагностический overhead experiment, без сравнимых гарантий. Каждая ablation меняет один фактор, прочие inputs одинаковы. Поведение при постоянно растущей цене, long sparse tail и budget starvation публикуется обязательно.

Для B6 проверить sensitivity prefix cap8192/32768/65536/126748 marginal bytes, сохраняя целые records и общий ABI cap; default32768 не подбирать по held-out результату. Это отделяет свойства score от произвольного размера группировки и не позволяет получить преимущество B7 только за счет неудачного chunk size comparator.

Пакет воспроизведения будущей реализации включает README с одной командой повторения, immutable scenario matrix, версии/lockfiles/image digests, chain/fork manifest, seeds и generated event fixtures, fee/failure traces, policy configs, per-decision logs, batch hashes, receipts, archive verification reports, raw metrics, analysis scripts и report.md. Все файлы имеют checksums; secrets исключены, public test keys явно помечены. Автор результата не может вручную менять агрегированные numbers без воспроизводимого script diff.

Независимый проверяющий воспроизводит минимум одну W1, W4 и fault серию на чистом стенде. Детерминированная simulation должна дать одинаковые decisions, batches и integer cost; реальная сеть сравнивается по инвариантам и статистике, не по одинаковым block timestamps. Итоговый отчет перечисляет подтвержденные/неподтвержденные гипотезы, проигрышные режимы, ограничения модели и основания для следующей версии. Отсутствие преимущества не разрешает удалить сильный baseline.
