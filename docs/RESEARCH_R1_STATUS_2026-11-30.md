# R1: исследовательская реализация, результаты и границы доказательств

Дата: 30 ноября 2026 года. Ветка: `main`. Область: BB-052, BB-060–066, исследовательская часть BB-068; REQ-BENCH-001–008 и G7. Курсовой выпуск `4f5266f` и его пояснительная записка этим документом не заменяются.

## 1. Результат проверки

Реализован воспроизводимый путь `frozen inputs → training → sealed selection → held-out → independent replay → paired analysis`. Реализован отдельный приватный путь B0–B7 через настоящие publisher admission, codec/KZG, nonce, budget, signer и independent reader. Исправлены ошибки eligibility prefix, скрытый предел 128 записей в comparator, восстановление длинного network start, учёт reorg между отдельными RPC-чтениями и экспорт выбранных конфигураций.

Полная исследовательская приёмка **G7 остаётся BLOCKED**. Проверенный небольшой срез не покрывает 150 основных ячеек и всю матрицу ablations/faults. Полный запуск не прошёл ресурсный preflight. Новая сопоставленная локальная EL+CL серия, testnet серия и независимый повтор другим исполнителем на чистом стенде в этой работе не выполнены. Это отдельные ограничения результата, а не причины скрывать выполненные проверки.

Денежное преимущество BlobBus **не подтверждено**. Непогашенные reservations/provisional transactions не превращены в нулевые расходы. При `UNRESOLVED` парная разность полной стоимости и процент экономии остаются `null`. Отсутствие выигрыша либо отсутствие достаточного наблюдения допускается исходной методикой. См. [нормативные гипотезы и требования](13_BENCHMARKS.md), [G7](16_ACCEPTANCE.md) и [индекс новых доказательств](../infra/evidence/main-research-2026-11-30/README.md).

## 2. Исследовательский вопрос и собственный вклад

BlobBus исследует инженерную комбинацию проверяемого обмена подписанными событиями, соблюдения lane prefix, справедливого обслуживания producer, ограниченного ожидания и выбора между calldata и одним blob. Значимость метода заключается в том, что решение об упаковке связано с конкретным проверяемым событием, его deadline, фактическим ABI-размером и общими ограничениями sender. Отдельный reader проверяет опубликованные данные, а consumer отвечает за локальное применение. Подпись producer сама по себе не доказывает выполнение вычисления; receipt и reader verification не доказывают business application.

EWMA, EDF, DRR, Ethereum blob и пакетирование не заявляются как новые мировые изобретения. Собственный вклад проекта — воспроизводимая реализация их согласованного применения в BB-1, протокол отказов и восстановления, измеримые границы выбора транспорта, открытая система сильных comparator и точный учёт неполных исходов. Сопоставление с опубликованными семействами BAM и AMFS является явно описанной адаптацией, а не утверждением совместимости с чужим протоколом. Основание и ограничения приведены в [главе 13](13_BENCHMARKS.md), [ADR](19_ADR.md) и [реестре источников](20_SOURCES.md).

| Гипотеза | Что дают фактические материалы | Чего они не устанавливают |
|---|---|---|
| H1: снижение полной оплаченной стоимости при сопоставимом обслуживании | Работает точная receipt/model арифметика, присутствуют сильные B1/B4/B5 comparators, incomplete pairs сохраняются | Общую экономию: завершённых денежных пар недостаточно |
| H2: влияние EDF/DRR/reservation на задержки и справедливость | Проверены одинаковые EDF/DRR selections B5/B7; отдельные regression и диагностический срез дают измеримые различия задержек | Поведение всей матрицы hot producer, weights, saturation и всех payload sizes |
| H3: стоимость подписи, ABI, проверки и восстановления | Историческая калибровка реальных Electra receipts; реальные PG, signing и KZG проверки; NFR рассматривается отдельно | Универсальное распределение затрат по всем forks и reference hosts |
| H4: режимы проигрыша простым правилам | Сохранены adverse budget/sparse-tail/price-rise результаты, отказ отбора tuning и неполная финансовая финализация | Статистическое обобщение one-seed diagnostic ablations на произвольную нагрузку |

## 3. Неизменённый протокол и честная настройка

Исходные `SPEC_BASELINE.md`, главы 05/13/19/20, design/workloads/traces и calibration inputs не переписаны. SHA-256 замороженного индекса `apps/benchmark-runner/protocol/SHA256SUMS`:

```text
2bd751f7cea941c00552dc7dca9aefc2534b433074de6ae897582304037d08b4
```

Новый файл `protocol/r1-campaign-v1.json` определяет исполнение существующего исследования. Он не заменяет прежние bytes или их checksums. Каждая новая кампания сохраняет отдельные runtime, lockfile, Node, model, analysis, protocol и plan pins. Уже завершённые результаты не пересчитываются на изменённом runtime поверх прежних файлов.

Временные границы каждого основного прогона: 120 s warmup, затем 1800 s поступления измеряемой нагрузки, затем 600 s drain. Итого 2520 s модельного времени. Restart продолжает первоначальное окно. В исходной модели задержка finality равна 768 s; она больше drain. Поэтому последние включения могут остаться provisional даже при исправном отправителе. Увеличивать окно после просмотра результатов, чтобы получить удобную стоимость, недопустимо.

Training использует seeds 1001–1005, held-out — 2001–2020. Для каждой основной ячейки runner проверяет все пять training results независимым replay, повторно вычисляет selection и запечатывает общий `training-release.json` **до** первого held-out задания. Существующий неподтверждённый selection не считается доверенным только по hashes входов: выбранные настройки вычисляются заново. Held-out manifest содержит переносимый `training-selection.json` и его digest.

В диагностической ячейке все восемь policies получили `NO_ELIGIBLE_CONFIGURATION`: все пять training seeds оставались финансово незавершёнными. Протокол сохранил defaults; selected arms стали явными aliases тех же конфигураций. Это корректно исполненная отрицательная ветвь отбора. Называть такой результат успешной оптимизацией параметров нельзя.

## 4. Полнота и ресурсы

Полная simulation матрица содержит 150 основных ячеек; 750 training groups, 3000 held-out groups и 1274 research groups, всего **5024 группы запусков**. Группа включает соответствующие presets/configurations, поэтому число групп не является числом отдельных policy executions. План регенерируется и сверяется целиком: случайное удаление строки не превращает неполную матрицу в полную.

| Материал | Фактический охват | Допустимый вывод |
|---|---|---|
| Основной небольшой срез v4 | Одна ячейка W1-01/pseudorandom/medium; все 5 training и 20 held-out seeds, 25 verified groups и 290 policy results | Весь механизм selection/replay/statistics проходит на этой ячейке; охват 1/150 основных ячеек; все 290 финансовых результатов `UNRESOLVED` |
| Все experiments в диагностическом исполнении v4 | 49 verified groups; все 24 experiment IDs, включая reference; W6 duplicates 1%/10% и W7 fault scenarios | Исполнимость ветвей, сохранение отрицательных исходов, проверяемый replay; большинству variants назначен W1-01 diagnostic workload |
| Подписанный W4 regression | 2319 offered и admitted событий warmup; hot producer с 100 lanes плюс 19 обычных, всего 119 heads; все восемь selectors | Реальная frozen W4 topology не теряется; точные ABI bytes совпадают |
| Отдельный 400-head stress | FIFO/whole-group/score selectors, global lane uniqueness и invalid size guard | Дополнительная проверка границ, не новая W4 qualification |
| Полный план | Ресурсный preflight, без массового исполнения | `BLOCKED_RESOURCE`; исходная матрица сохранена |
| Новая реальная network matrix | 18 ячеек, 144 arms объявлены; измерительный запуск не состоялся | Реализован механизм подготовки, исполнения и аудита; network result не заявляется |

Нельзя сложить `25 + 49` и выдать это за 74 эквивалентные строки одной полной приёмочной кампании. У материалов разные scopes и часть входов; сравнение выполняется внутри собственного pinned плана. Финальные два среза используют один captured runtime v4. Исторические v1–v3 сохраняют собственные fingerprints и не объединяются с ним.

Финальный полный preflight v4 зафиксировал **6 506 315 776 свободных bytes** при оценке оставшихся retained inputs/journals **10 181 999 243 264 bytes** и наибольшего временного replay **14 156 824 576 bytes**. `estimateIsBound=false`: это консервативная модель хранения, а не обещание точного объёма. Даже аналитическая оценка одних payloads имеет порядок сотен GB; фактические входы не были усечены ради вместимости. Запуск запрещён до появления достаточного дискового бюджета. Первый исторический preflight с 9 425 874 944 свободными bytes тоже сохранён. Точная версия каждого плана, ресурсного preflight и retained outputs перечислена в evidence index.

У реальной сети собственная временная стоимость: 144 последовательных arms с неизменными окнами 2520 s требуют не менее 100,8 h только на наблюдение, без подготовки стека и preflight. Это расчёт по протоколу, а не измерение выполненной кампании. Выделенный payer, hard budgets, RPC/EL/CL, archive и независимый reader должны быть подготовлены отдельно.

## 5. Наблюдения небольшого среза

В каждой паре сравниваются одинаковый подписанный вход, seed, ресурсы и трасса. Денежные значения хранятся целыми wei; отношения и bootstrap вычисляются точными дробями. Используются 10 000 paired resamples, seed 73181 и 95% percentile intervals. Независимой единицей является seed внутри одной ячейки; один seed ablation не получает доверительный интервал.

В W1-01/pseudorandom/medium conditional accepted-to-RPC p95 у default B7 меньше, чем у default B5: медиана парной разности −31 155,5 ms, 95% paired interval [−32 286; −29 714] ms на 20 held-out seeds. Разница относится к этой лёгкой модели нагрузки и этому runtime; она не является гарантией сети или доказательством денежной экономии. Conditional p95 рассматривается вместе с offered/dispatched/finalized counts и censoring, поскольку он описывает только наблюдённые dispatch.

Для той же пары медиана разности deadline miss fraction равна нулю; интервал [0; 1/384]. Следовательно, даже видимое улучшение conditional latency не позволяет написать, что B7 строго улучшил все показатели. Полная разность стоимости и её интервал не определены: у всех 20 пар остаётся `UNRESOLVED`. Selected-minus-default в этом срезе равен нулю вследствие описанного отказа tuning, а не вследствие доказанной универсальной оптимальности defaults.

Численные JSON/Markdown отчёты содержат все 22 зарегистрированных contrasts, включая B0–B6 и selected/default, exact fractions, сырые пары, число определённых и неопределённых наблюдений. Из них не удалены неудобные seeds. У финального среза v4 runtime SHA `e483017511adf396b09bcf7a7f1cddc420789d121301b5dced01fdf1c4bd9e92`, а report SHA `1e1b3757ca8a8e2938a1544bb8a1be67ed33da609c974d689a48bb3b22e51ea5`. Все значения core metrics совпали с v3, но новый полный повтор сохранён отдельно. Остальные hashes и пути приведены в index.

## 6. Ablations, неблагоприятные режимы и faults

Диагностическая серия проверяет cost wait, EWMA alpha, guard, normal reservation, EDF-only/DRR-only, ошибочную per-lane fairness как negative control, forced blob/calldata, B6 prefix-size sensitivity и отключение archive verification только как диагностический вариант. Последний не считается эквивалентным безопасному reader и не получает полноценное экономическое сравнение.

Отдельно исполнены budget starvation, длинный sparse tail и монотонный рост цены. Они меняют входные условия и маркируются `ADVERSE_SCENARIO_EFFECT_DIFFERENT_INPUTS`; это не matched policy ablation. Например, в budget-starvation diagnostic для B7 при 176 steady offers наблюдалось 159 deadline misses и p95 accepted-to-RPC 763 181 ms; у reference того же diagnostic seed — 0 misses и 26 389 ms. Финализировано соответственно 143 и 160 steady events. Нельзя трактовать меньший оплаченный subtotal незавершённой бюджетно ограниченной серии как выигрыш.

W6 сохраняет реальные invalid signatures, exact duplicates, подлинный same-position conflict, withheld predecessor и payload 8192 bytes. Requests и unique logical events учитываются отдельно. Новый network workload generator переподписывает только domain-bound bytes под явно публичные fixture keys, сохраняет расписание/инъекции и исходный cohort hash. Проверка подписи не отключается.

W8 имеет отдельный scope, как требует исходная методика. Сохранённый [boundary report](../infra/evidence/benchmark-boundary.json) относится к предзагруженным 100 000 подписанным событиям, 20 producer по 5000, всем восьми selectors, точным ABI limits и отказам `STALE_QUOTE`/`BUDGET_EXHAUSTED`. Это историческое доказательство одного граничного снимка, а не 100 000 реальных admissions и не экономическая серия. Новые полноценные production NFR измерения описаны в отдельном scheduler evidence; они не подменяют этот snapshot. W8 не добавляется к 5024 группам экономической simulation матрицы.

Отдельный [saturated fairness microbenchmark](../infra/evidence/benchmark-saturated-fairness.json) сохраняет исходный commit, подписанные 10 240 событий и два совпавших повтора. Его 12 возможностей собрать пакет и метрика выбранных marginal bytes относятся к `SIMULATED_SELECTION`, а не к finalized delivery. Старые fairness и W8 результаты не переименованы в measurements финального v4 runtime.

W7 simulation остаётся моделью отказов. Новый local network controller отдельно умеет фактически проксировать запросы, выдавать RPC/archive outages, терять ответ после успешной upstream отправки и вызывать pinned disposable reorg executable. Exit 0 не является reorg evidence: проверяются старый/новый head, сохранённый родитель и finalized anchor. Пропущенное временное окно не переносится на более удобное время. `TEST_CLOCK` fixtures не могут получить положительный qualification flag.

Фактически выполненные HTTP tests проверяют настоящий loopback proxy и потерю ответа с ровно одной upstream отправкой; блоки и reorg proof в этих тестах синтетические. Новая живая EL+CL W7 серия не выполнена. Отсутствующая или отрицательная fault qualification сохраняется как `OBSERVED_WITH_UNQUALIFIED_FAULTS` либо `BLOCKED`; такие arms не исчезают из coverage.

## 7. Что добавлено в реализацию

### 7.1. Campaign и восстановление

`analysis/campaign.py`, `campaign_plan.py` и `campaign_analysis.py` связывают exact matrix, single-writer lock, immutable receipts, training release, independent replay, resource/time/heap caps и строгую статистику. Прерывание останавливает только собственный child process. Возобновление проверяет runtime, план, анализ и каждый завершённый artifact. Незавершённая попытка сохраняется; повтор требует явного `--retry-incomplete`.

Проверено реальное прерывание variant campaign и последующее завершение всех 49 groups. Отдельная копия завершённого среза сначала прошла проверку, затем изменение одного result byte вызвало checksum mismatch. Исходный каталог не изменялся. Более ранняя кампания была остановлена при изменении scheduler runtime после 16 завершённых groups; эти материалы сохранены. Это проверка запрета смешивать результаты разных реализаций.

Финальные runtime и raw campaigns упакованы без усечения. Проверена отдельная распакованная копия v4: восстановлены зависимости при совпадении Node, полного lockfile и каждого inventory checksum, затем получен прежний runtime fingerprint и прежний отчёт 25/25. Изменение одного byte в этой копии отклонено текущим verifier. Это same-host проверка переноса артефакта; независимым повтором другим исполнителем на чистом стенде она не называется.

### 7.2. Common production comparator

`apps/publisher/src/research-comparator.ts` включается только по pinned operator file, для isolated disposable local context, отдельного payer и chainId, отличного от mainnet. Context связывается с profile под lease/fence; normal worker и иной profile отклоняются. Public policy API сохраняет собственный production selection.

B0–B4 используют тот же baseline packing code, B5 — production weighted selection без дополнительного cost wait, B6 — frozen score с durable state, B7 — обычное production adaptive решение. Все проходят общий exact encoding, verification, estimate, reserve-before-sign/send и nonce путь. В каждой batch journal записан фактический алгоритм.

PG regression проверяет 181 настоящую admitted запись B1: delayed sequence 2 оставляет только sequence 1; наступление eligibility открывает 180 записей, занимающих 126 944 ABI bytes; BLOCKED middle record тоже закрывает prefix. Неправильный размер отклоняется. Для всех восьми policies выполнены prepare/sign и проверка подписанной транзакции; blob paths проходят настоящий KZG. RPC inputs здесь fixtures, поэтому тест не является оплаченной network campaign.

### 7.3. Network journal, независимое наблюдение и сбои

Нормализованный SQLite journal хранит inputs/outcomes/receipts отдельно. Обычный progress query не перечитывает весь workload. Preflight и start проверяют события постепенно и сохраняют cursor; immutable start command позволяет восстановиться до создания run без смены review/idempotency key. Финальные initial nonce/head сохраняются атомарно с run после idle check.

Incremental adapter сканирует новые блоки ограниченными страницами и читает independent reader до 256 IDs с concurrency 8. Кэширует только proof внутри poll, сохраняет короткую nonfinal ветку и согласованный EL+CL finalized anchor. Nonfinal reorg между RPC calls отклоняет sample и повторяет его с прежнего cursor; finalized hash conflict останавливает исследование. Неравные высоты EL/CL при переходе finality не считаются доказанным hash conflict и не дают нового anchor до повторной проверки.

Journal атомарно применяет deltas, orphan marks, finalized upgrades и checkpoint. Канонический paid revert включается в стоимость; orphaned receipt сохраняется как history, без ложного canonical debit. Independent finalized proof одного occurrence не теряется при orphan другого occurrence того же event. `applied` остаётся `null`: работа business consumer этим наблюдателем не измеряется.

### 7.4. Экспорт и совместимость исторических доказательств

Selected-mode export содержит training selection, его pin и воспроизводимые scripts. Новый verifier проверяет binding, а не только имена файлов. Исторический `release-replay` экспорт использует exact scripts исходного pinned archive; иначе обновление exporter меняло бы байты уже опубликованного ZIP. Исторические normal ZIP SHA `515cc9e9d48b9f3f798fcdda14fcf3a430b9b92f8514f8f04d036c4cea6d6a3f`, 804 805 bytes, и payload ZIP SHA `02c8c56847260e7dd1ae14f4ea9961186c35c64ce13cc23fc577db6b40cb8033`, 870 108 bytes, сохранены. Targeted PG auth/benchmark test подтвердил обе версии.

## 8. Калибровка и пределы модели

Исторический [benchmark-gas-electra.json](../infra/evidence/benchmark-gas-electra.json) содержит шесть реальных receipts на трёх genesis: один fit и пять checks для direct Prague/Electra Registry path. Для этих конкретных записей ошибка modeled gas равна нулю; сохранены intrinsic/floor gas, calldata bytes, receipt gas и transaction hashes. Нулевую ошибку на шести записях нельзя распространять на произвольные payload distributions, размеры, code changes или другие forks.

Simulation использует `SIMULATED_EXOGENOUS`: цены и будущие arrivals задаются frozen источником, но online policy видит только доступный префикс. Regression изменяет будущие fees/offers и проверяет неизменность уже принятых решений. Реальная fee history не воспроизводится побайтно между последовательными network arms. Поэтому network auditor сохраняет `causalFeeEffectClaim=false`, даже если будущая серия даст полные receipts.

Hard NFR измерения и G6 рассматриваются отдельно от стоимости алгоритма. Разные исходные метрики, wall-clock host, SQL scans и собственный критический runtime inventory не заменяются simulation latency. Этот документ не присваивает PASS G6; см. отдельные scheduler evidence и общий `R1_STATUS.md`.

## 9. Трассируемость и остаток приёмки

| Задача | Реализованный механизм | Приёмочное ограничение |
|---|---|---|
| BB-052 | Benchmark Lab/BFF, lifecycle, metadata/payload export с RBAC и exact checksums | Новая private network comparison предназначена для CLI; её непроведённый запуск не объявляется UI result |
| BB-060 | Frozen design и versioned execution protocol, exact matrix/seeds/resources | Доказательства относятся к конкретным pins |
| BB-061 | Все восемь policies; common simulation и private production transaction path | Реальные сопоставленные network arms ещё не выполнены |
| BB-062 | Signed cohorts, fee traces, replay и domain-safe W6 generator | Fault simulation и HTTP fixtures не заменяют local EL+CL/testnet |
| BB-063 | Durable campaign/network lifecycle, resumable export, checksums и analysis | Incomplete и failed попытки сохраняются |
| BB-064 | Историческая Electra receipt calibration и её replay | Свежая полная калибровка на каждом заявляемом fork не выполнена |
| BB-065 | Исполняемые training/held-out, ablations/sensitivity/adverse controls | Full matrix blocked; финансовые выводы недоступны |
| BB-066 | Этот report, сырые таблицы/пары, отрицательные результаты и точные ограничения вклада | Общая гипотеза экономии не подтверждена |
| BB-068 / G7 | Resource/correctness/coverage audit и отдельные evidence scopes | Нужны полный ресурсный стенд, живые network серии и independent clean-room repeat |

Соответствующие тестовые основания: T-SCH-009 — exact receipt cost; T-SCH-011 — deterministic replay; T-SCH-014 — predictor warmup/no future leakage; T-NFR-005 требует отдельного ресурсного измерения, а не одного факта существования fault generator. Полные критерии приведены в [12_TEST_STRATEGY.md](12_TEST_STRATEGY.md).

Следующая приёмочная работа конкретна: предоставить место под неизменённую полную матрицу; выполнить её с сохранением всех outputs; подготовить isolated matched EL+CL stacks и настоящий reorg controller; выполнить 144 arms и separate testnet qualification с независимым reader; завершить per-fork calibration и чистый replay другим исполнителем. Новую методику с иным drain, если она потребуется, следует preregister отдельной версией до получения её результатов, сохранив нынешний отрицательный вывод.

## 10. Воспроизведение и доказательства

Пошаговые команды, точные side effects и структура каталогов: [CAMPAIGNS.md](../apps/benchmark-runner/CAMPAIGNS.md) и [NETWORK_COMPARISON.md](../apps/benchmark-runner/NETWORK_COMPARISON.md). Машиночитаемые планы, checksums, runtime inventories, отчёты и логи перечислены в [evidence index](../infra/evidence/main-research-2026-11-30/README.md). Он различает текущий повтор, исторические snapshots, tests, diagnostics и невыполненную внешнюю qualification. Никакой из этих материалов не удаляет исходные критерии G7.
