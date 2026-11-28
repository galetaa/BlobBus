# 05. Scheduler: точный алгоритм и экономическая модель

## 1. Исследовательская задача

Scheduler выбирает **когда отправлять, какие события включить и какой транспорт применить**. Он работает с уже принятыми durable events и обязан сохранять lane prefixes, resource limits и identity. Цель сравнения — стоимость при контролируемых сроках отправки и обслуживании разных producer. Экономия является гипотезой; допустимость политики сначала определяется correctness, затем измерениями.

BB-1 v1 не использует RL, неизвестные будущие цены и исторический hindsight для решения на текущем шаге. Fee predictor получает только наблюдения до decision timestamp. Baseline и предлагаемая политика работают с одинаковыми bytes, fee model, admission envelope и ресурсами.

## 2. Deadline и измеряемые моменты

```text
createdAtMs            # заявлено producer; только диагностическое
outboxCommittedAt      # локальное время генератора/producer
firstSubmissionAt      # первая попытка intake, включая отказ
acceptedAt             # серверный durable commit
dispatchDeadline       # acceptedAt + classDuration(policyVersion)
dispatchAt             # первое подтвержденное RPC acceptance
includedAt             # canonical block timestamp/локальное наблюдение раздельно
finalizedAt            # наблюдение finalized state
appliedAt              # consumer commit
```

| Class | Код | D по умолчанию |
|---|---:|---:|
| urgent | 1 | 15000 ms |
| standard | 2 | 60000 ms |
| bulk | 3 | 300000 ms |

Deadline фиксируется при acceptance и не меняется задним числом при новой policy revision. Producer не может ускорить публикацию подделкой createdAtMs. Запрошенный класс проверяется against auth entitlement. При unavailable RPC, exhausted budget, capacity overload или infeasible tx срок может быть нарушен; reason сохраняется. Measurement дополнительно показывает outbox→dispatch и firstSubmission→acceptance, включая rejected/censored events.

`dispatchAt` означает RPC acceptance, а не finality. Если RPC принял запрос, но ответ потерян, фактическое acceptance time неизвестно. В trace фиксируется interval/unknown, а later receipt не превращается в выдуманное точное время отправки. Для deadline статистики применяется консервативная верхняя оценка known acceptance либо отдельная censored категория.

## 3. Данные входа

`PolicyInput`: snapshot id, policyVersion, now, current head hash/height, quote timestamp/head, per-producer weight и tokens, bounded queue heads, ancestor dependencies, durable budget/reservations, active attempts, deficit/cursor state. Candidate records включают eventId, laneId, sequence, signed class, acceptedAt/deadline, payload length, exact marginal encoded bytes и ссылку на immutable payload, без загрузки всего payload.

`PolicyDecision` имеет ровно один action: WAIT, PUBLISH, BLOCKED или EMPTY. Содержит reason enum, selected eventIds в порядке, transport, size/count, cost estimates обоих feasible transports, deadline slack, normal reserve usage, policyVersion, quote/head ids, prediction version, scan bounds и ledger deltas. Решение журналируется до SIGNED. Нельзя восстановить решение только из текущей policy, если на момент принятия действовала старая версия.

## 4. Eligibility и prefix

В lane выбирается самый ранний queued event, не зарезервированный активным attempt. Его predecessors либо уже имеют recognized published occurrence, либо входят раньше в этот же immutable batch plan. Публикация later event не может заменить публикацию отсутствующего predecessor. Если predecessor уже находится в UNKNOWN/SUBMITTED attempt, lane до reconciliation не включается в другой batch. R1 допускает максимум одну nonce family без canonical mined receipt на один publisher EOA. После canonical mined receipt любого status при доступном бюджете разрешается следующий nonce, не требуется ждать finality; event и monetary reservations сохраняются по правилам06.

В nonfinal reorg очередь и attempt reconciler определяют, какие events требуют повторной публикации. Эвристика scheduler не принимает это решение самостоятельно. Если independent reader уже подтвердил canonical finalized duplicate через fallback, событие можно закрыть как external fulfillment до SIGNED; после SIGNED требуется обычная reconciliation, так как старый tx все еще может быть включен и оплачен.

`effectiveDeadline(head)` — минимум собственных deadlines queued records данной lane, которые требуют этот head как prefix. Он поддерживается индексом/материализованной сводкой; не пересчитывается полным чтением100000payloads. Это не меняет исходные индивидуальные deadlines. Urgent потомок может сделать необходимый prefix urgent-кандидатом. Пропущенный predecessor вне очереди не создается синтетически.

## 5. Размер и ограничение обхода

Capacity `C=126972`, fixed ABI overhead `H=224`, usable marginal capacity `U=C−H`. Event cost для packing `s(e)=544+pad32(payloadLen)`. Перед build выполняется реальная ABI encode и контроль length. Byte count никогда не заменяется числом сообщений.

Default limits одного tick: максимум1024 candidate records,4096 просмотренных metadata rows,256 selected records,256 producer/lane head candidates в одном page. Cursor обхода переносится между ticks. Незапрошенные rows не считаются отсутствующими; queue coverage и deferred candidates логируются. SQL использует indexes head/deadline/status, а не OFFSET по всей очереди. Эти значения — конфигурация scheduler, acceptance проверяет и ограниченность, и отсутствие starvation из-за вечного одного и того же page.

EDF shortlist получается отдельным indexed запросом earliest effectiveDeadline и объединяется с rotating DRR page. Перед WAIT обязательно читается global MIN effectiveDeadline по сводкам всех eligible lane в согласованном snapshot; для этого не загружаются payload. Если minimum неизвестен из-за неполной/устаревшей сводки, WAIT запрещен, reason=SCAN_BUDGET_EXHAUSTED. Ограничение candidate page не дает права проигнорировать уже due lane вне этого page.

Если single event не помещается в пустой batch, это ошибка codec/admission (при max payload8192 происходить не должно), событие карантинируется и поднимается incident. Если не помещается в остаток, оно остается head следующего batch; scheduler может взять другой независимый lane, не перепрыгивая через него внутри его lane.

## 6. Fairness и EDF/DRR

Fairness entity — producer EOA в app, а не количество stream. Weight — целое1..100, default1; policy не дает producer менять свой вес. Для нескольких lane одного producer используется устойчивый round-robin с tie-break по laneId, затем sequence. Основной tie-break глобально: effectiveDeadline, acceptedAt, producer bytes, laneId, sequence, eventId. При одинаковом snapshot результат детерминирован.

### 6.1 Формирование набора

1. Выделить urgent heads: effectiveDeadline≤now+guard либо ancestor нужен already-due descendant. Guard initial2000ms.
2. Определить normal eligible producers — имеют eligible heads вне urgent pool. Reserve `R=floor(0.20×U)` при их наличии.
3. Выбрать normal DRR records до достижения R marginal bytes или исчерпания eligible normal queue. Последний целый record может превысить R, если помещается в общий batch. События не режутся. Эта фаза защищает нормальный трафик от постоянного urgent flood.
4. Заполнить доступную остальную емкость urgent EDF, соблюдая prefix. EDF не меняет подписи/класс исходных records.
5. Остаток заполнить normal DRR; неиспользованный reserve передается urgent, чтобы политика оставалась work-conserving.
6. Если urgent head не помещается, не увеличивать capacity; зафиксировать capacity reason и включить в ближайший возможный следующий batch.

После добавления каждого record virtual lane head продвигается, dependency/effectiveDeadline пересчитываются для следующего record, а принадлежность urgent/normal pool определяется заново. Начальные pools не считаются неизменными. Нельзя включить successor лишь потому, что он находился в исходном shortlist, если его predecessor не включен и не выполнен.

Разделение на urgent и normal не означает абсолютной гарантии общего weighted fairness. В экспериментах fairness измеряется по всему трафику и отдельно по классам. 20% reservation защищает normal pool при feasible records и активном sender; не гарантирует срок каждой lane при превышении пропускной способности.

### 6.2 Weighted DRR

`quantum(p)=1024×weight(p)` marginal bytes. `deficit(p)` сохраняется между batches и ограничен сверху `2×126972`. При посещении активного producer в новом DRR round ему один раз добавляется quantum. Producer с достаточным deficit может передать head, списав s(e), пока fits capacity. Если deficit недостаточен, cursor идет дальше. Для max-size single record и weight1 нужно не более9 credited visits; ограничение row scans не позволяет бесконечно вращать loop внутри tick. Накопленный cursor/round продолжится следующим tick.

Для inactive producer deficit сохраняется ограниченно, но не увеличивается без pending eligible events. При новом policy weight old deficit не пересчитывается ретроспективно; применяется cap и новый quantum на следующем round. DRR fairness ledger списывает **только DRR-selected bytes**. Urgent EDF service учитывается отдельным `urgentServedBytes` и token budget; не маскируется как fair share. Это исключает неограниченный отрицательный deficit и позволяет отдельно исследовать влияние urgent traffic.

Ledger delta резервируется вместе с attempt. Один logical attempt, включая fee replacements, учитывается один раз. До SIGNED cancellation возвращает selection reservation и DRR debits. Finalized reverted attempt возвращает service credits, но расход газа остается debit денежных средств. До финальности revert reservations/credits сохраняются; при orphan receipt attempt возвращается к reconciliation. Для UNKNOWN credits не возвращаются; иначе один event получил бы многократную приоритетную квоту.

Earned quantum/round/cursor и tentative selected-byte debit — разные поля. Если bounded selection не выбрала ни одного события из-за недостатка deficit или scan limit, worker выполняет отдельный **progress-only commit**: CAS по schedulerStateRevision сохраняет заработанный quantum, round и cursors без event reservation, service debit, nonce и money budget. Пустой batch не кодируется. `(producer,lastCreditedRound)` исключает double-credit при retry одного шага. При непустом PUBLISH earned progress и debits фиксируются вместе с attempt. При WAIT tentative DRR simulation не применяется повторно: сохраняются decision/wakeAt и discovery cursor, но earned/debit deltas либо остаются в cached plan с base revision до PUBLISH, либо полностью отбрасываются и пересчитываются от durable DRR state. Повтор WAIT не увеличивает credit за тот же round. Конкурирующий CAS failure требует replan.

### 6.3 Urgent admission tokens

Urgent право ограничивается токенами по marginal bytes, per producer и global. Начальные проектные defaults: producer rate8192 bytes/s, burst32768; global rate16384 bytes/s, burst126972. Tokens пополняются по elapsed monotonic duration, saturating cap. При рестарте используется persisted refill timestamp с защитой clock skew; неизвестный elapsed не дает бесконечного burst. При class1 event прием атомарно списывает tokens только после проверки подписи и dedup; duplicate не списывает повторно. Tokens не покупаются и не являются токеном блокчейна.

Если токенов нет, intake отвечает429 с retryAfter и code `URGENT_QUOTA_EXCEEDED`; он не меняет подписанный serviceClass на standard. Producer может создать новое событие другого класса только согласно собственной бизнес-логике и до подписания позиции; переподпись уже принятой позиции будет equivocation. Defaults — защита от flood, не доказанная модель chain capacity. Подбор значений сохраняется в benchmark config и policy version.

## 7. Модель стоимости

Для одного и того же candidate batch оцениваются feasible calldata и blob:

```text
Ccalldata_est = gasEstimateCalldata × executionPriceEstimate
Cblob_est = gasEstimateBlobRegistration × executionPriceEstimate
            + blobGasPerBlob(activeFork) × blobBaseFeeEstimate
Cactual(tx) = receipt.gasUsed × receipt.effectiveGasPrice
              + receipt.blobGasUsed × receipt.blobGasPrice
```

Все суммы integer wei. Для calldata blob слагаемое0. Не использовать maxFee caps как actual price. Для deadline/budget decision сохраняются both estimate и upper reserved cost:

```text
reservation = gasLimit × maxFeePerGas
            + blobGasLimit × maxFeePerBlobGas
```

Верхняя reservation уменьшается после finalized receipt либо доказанного safe pre-sign cancellation; nonfinal receipt дает provisional actual observation, но не освобождает upper budget в reference R1. На fee replacement резервируется дельта верхней суммы, а не второй независимый бюджет за тот же nonce; окончательные фактические расходы списываются по finalized canonical receipt. Если одновременно оплачены duplicate transactions разных sender/nonce, каждая входит в системную стоимость. Gas spent reverted transactions также входит. Orphan provisional receipt не считается canonical расходом и сохраняется лишь как история наблюдения.

Network gas cap, calldata floor и estimateGas failure могут сделать transport infeasible. Тогда выбор идет среди оставшихся вариантов. Если оба infeasible либо нет денег, decision BLOCKED с точной причиной. Нельзя уместить over-limit batch только снижением gasLimit. Допускается пересобрать меньший batch **до SIGNED** и заново рассчитать costs.

### 7.1. Область бюджета и период учета

Reference R1 использует явный **totalBudgetWei** на context `(chainId,registry,appId,senderAccount)` без автоматического суточного сброса. Условие допуска: `finalizedActualDebits + activeUpperReservations + newReservation <= totalBudgetWei`. Действующий cap и revision сохраняются в decision. Увеличение/уменьшение cap — audit-able policy mutation; снижение ниже существующих обязательств блокирует новые отправки, но не удаляет ledger. Баланс EOA проверяется дополнительно, он не заменяет budget. У benchmark-run есть дополнительный собственный cap `budgetLimitWei`; должны одновременно выполняться оба ограничения. Fallback sender имеет отдельный budget/ledger; системный отчет суммирует его расходы с publisher.

Суточные/скользящие лимиты не входят в BB-1 R1. Это устраняет неоднозначность midnight reset, поздней финальности и переносов reservations; расширение окна учета требует отдельного ADR и тестов. Provisional receipts не уменьшают upper reservation до finality. Изменение budget policy не переписывает уже подписанный tx и не создает возможность реально отозвать старую подпись.

## 8. Выбор транспорта

Из feasible вариантов выбирается минимальный current estimated total cost для **одного и того же набора событий**. При равенстве choose calldata как детерминированный tie-break. Для blob count1; utilization=`len(batchBytes)/126972` и framing utilization считаются отдельно. Никакой минимальной заполненности нет как безусловного запрета срочной отправки: deadline может требовать неполный batch.

Cost allocation по events используется лишь для отчетности: fixed overhead распределяется пропорционально marginal bytes; total allocation должна точно суммироваться к tx expense с остатком integer rounding у самого малого eventId. Это не механизм платежей и не приписывает actual costs отвергнутым событиям как будто они были доставлены.

## 9. Решение ждать

Fee quote содержит source head, observedAt, baseFee, blob fee, estimates и active fork. Старше двух наблюденных head — stale; sourceHead также обязан принадлежать принятой canonical ancestry. Quote из orphaned ветки недействителен независимо от возраста. При stale quote нельзя делать optimistic WAIT ради предполагаемой экономии. Требуется refresh; если refresh недоступен, BLOCKED/DEGRADED, а не беспочвенная отправка сверх caps.

Predictor EWMA alpha0.2 использует последние наблюдения fee и arrival encoded-byte rate. Horizon≤5000ms; wait step≤1000ms. Первое состояние predictor без истории использует current fee и нулевую уверенность в экономии, следовательно не инициирует ожидание ради неизвестного снижения цены. Неравномерные интервалы наблюдений учитываются при EWMA rates.

### 9.1. Точная heuristic первой версии

Все вычисления predictor — целочисленные с указанным округлением. Arrival rate обновляется по полным1000ms bins monotonic clock: `sampleRate=sum(marginalBytes новых durable accepted events за bin)` в bytes/s, `rate=floor((4*oldRate+sampleRate)/5)`. Первый bin инициализирует rate=sampleRate. Повтор bins после restart исключается persisted binId; incomplete bin не используется. Fee EWMA обновляется один раз на новый canonical observed head: для execution price и blob base fee отдельно `level=floor((4*oldLevel+observedPrice)/5)`. Первый head инициализирует level=observedPrice. После reorg состояния, обученные на orphaned heads, восстанавливаются из последнего canonical checkpoint predictor либо predictor reset и повторный warmup. До5полных rate bins и3canonical fee samples WAIT ради savings запрещен.

При process restart predictor reference implementation сбрасывает EWMA/warmup и начинает новые monotonic bins; durable acceptedAt/deadlines, DRR и денежные ledgers не сбрасываются. Это явное событие trace, одинаковое при replay. Predictor не начисляет arrivals повторно из старых bins и не разрешает savings WAIT до нового warmup.

Проверяются horizons `h∈{1000,2000,3000,4000,5000}` ms, удовлетворяющие global deadline guard. `B0` — текущая сумма marginal bytes, `L0=224+B0`. Для каждого h:

```text
Bhat(h) = min(126972-224, B0 + floor(rate*h/1000))
Lhat(h) = 224 + Bhat(h)
PexecHat = clamp(execEWMA, floor(currentExecPrice/2),
                 max(1,2*currentExecPrice))
PblobHat = clamp(blobEWMA, floor(currentBlobPrice/2),
                 max(1,2*currentBlobPrice))
GcalHat(h) = ceil(currentCalldataGasEstimate * Lhat(h) / L0)
GblobRegHat(h) = currentBlobRegistrationGasEstimate
CcalHat(h) = GcalHat(h) * PexecHat
CblobHat(h) = GblobRegHat(h) * PexecHat
             + activeForkBlobGasPerBlob * PblobHat
Chat(h) = min(costs of feasible predicted transports)
```

`ceil(a/b)=(a+b-1)//b`. Predicted transport исключается, если estimated gas превышает network cap или configured fee/budget ceilings; прогноз не разрешает будущий broadcast без новой estimateGas. Неизвестные future payload bytes не кодируются и не считаются принятыми. Calldata linear scaling — явно обозначенная эвристическая оценка, не точный EVM gas расчет; ее error проверяется в экспериментах. Выбирается h с минимальным `Chat(h)/Bhat(h)`, tie-break меньший h. Сравнение без float: savings≥5% тогда и только тогда, когда `100*Chat(h)*B0 <= 95*Cnow*Bhat(h)`, где Cnow — минимальная текущая feasible cost того же плана. При B0=0 или Cnow=0 cost-driven WAIT не выполняется. Выполняется только ближайший waitStep=min(1000,h), затем все условия проверяются заново.

Default B7 использует fixed guard2000ms. Опциональный P1 вариант `blobbus_adaptive_guard_v1` — отдельная ablation: последние200успешных monotonic signing+RPC durations, minimum20observations; guard=clamp(ceil(p95 nearest-rank),2000,5000)ms, до warmup2000. Timeouts не превращаются в успешные samples; их наличие вызывает RPC degradation gate. Основной comparator identity не меняется по ходу run.

WAIT разрешается только если одновременно:

- Нет due/guard urgent head.
- Нет принудительного flush от оператора с действующей revision.
- Queue не достигла high-watermark (по умолчанию80% global cap).
- Оценка ожидания с учетом predicted fill и fee дает минимум5% снижения cost per marginal byte на horizon.
- `now + waitStep + guard < globalMinimumEffectiveDeadline` всех eligible heads по согласованному indexed summary.
- Quote fresh, sender/budget доступны и нет состояния UNKNOWN, которое WAIT пытается скрыть.

Иначе batch отправляется сейчас, если feasible. Величина savings сравнивается на marginal encoded byte и в trace сохраняются predicted bytes/fees. Нельзя считать будущие arrivals уже гарантированными. Даже при WAIT срабатывает новый admission/head/deadline event либо timer не позже1000ms. Предсказание включения/finality не используется для dispatch SLO.

## 10. Псевдокод worker

```text
tick(trigger):
  acquire lease/fence; load durable state and active attempts
  reconcile UNKNOWN/SUBMITTED before allocating new nonce
  if sender cannot accept new attempt: return BLOCKED(SENDER_BUSY)
  snapshot = boundedQueueSnapshotWithLaneHeads()
  if snapshot.empty: return EMPTY
  quote = refreshOrLoadFreshFeeQuote()
  plan = selectNormalReserveThenEDFThenDRR(snapshot)
  if plan.events.empty:
     persistProgressOnlyCAS(plan.round, plan.earnedCredits, plan.cursors)
     return BLOCKED(SCAN_BUDGET_EXHAUSTED or PREFIX_BLOCKED)
  bytes = encodeAndCheck(plan.events)
  quotes = estimateBothTransports(bytes, activeFork)
  feasible = filterLimitsBalanceBudget(quotes)
  if none: persist BLOCKED(reason); return
  transport = chooseMinCost(feasible)
  if shouldWaitWithoutFutureInformation(...):
     persist WAIT(reason, wakeAt, discoveryCursor) without duplicate DRR credits
     return
  transaction:
     recheck queue versions, policy revision, lease fence, budget
     persist immutable plan, event reservations, ledger deltas
     reserve EOA nonce, upper fee budget
  build KZG if blob, verify locally, sign transaction
  transaction: persist exact signed bytes/hash; state=SIGNED
  broadcast persisted bytes; reconcile response safely
```

Между planning и commit возможна гонка: другой worker, fallback detection, новая policy или expired lease. Plan не «поправляется» после подписи; до SIGNED неактуальный snapshot отменяется и пересчитывается. KZG/signing не держат долгую DB transaction. Ошибки до подписи освобождают reservations; после подписи действуют правила reconciliation из раздела06.

## 11. Decision reason enum

`EMPTY`, `DEADLINE_GUARD`, `FULL_BATCH`, `EXPECTED_SAVINGS`, `NO_SAVINGS`, `QUEUE_HIGH_WATERMARK`, `OPERATOR_FLUSH`, `SENDER_BUSY`, `UNKNOWN_ATTEMPT`, `RPC_UNAVAILABLE`, `STALE_QUOTE`, `BUDGET_EXHAUSTED`, `INSUFFICIENT_BALANCE`, `GAS_CAP`, `BOTH_TRANSPORTS_INFEASIBLE`, `PREFIX_BLOCKED`, `CONFLICT`, `SCAN_BUDGET_EXHAUSTED`, `POLICY_CHANGED`, `LEASE_LOST`, `ENCODE_SIZE_MISMATCH`. Details ограничены структурированными числами/ID, без raw secret data. Любой просроченный event связывается с intervals таких причин, чтобы объяснить delay.

## 12. Требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-SCH-001 | Deadline определяется durable acceptedAt и immutable class policy snapshot | P0 | Fake producer clock, policy update |
| REQ-SCH-002 | Selection сохраняет lane prefix и propagates urgent descendant deadline к head | P0 | Interleaved lanes и urgent descendant |
| REQ-SCH-003 | Packing использует реальные ABI bytes и оба caps bytes/count | P0 | Boundary sizes, uneven payload |
| REQ-SCH-004 | Fairness entity producer; множество streams не увеличивает вес | P1 | Stream-sybil workload |
| REQ-SCH-005 | Normal reserve20% и DRR ledger реализованы с детерминированным round/cursor | P1 | Saturated urgent/normal workload |
| REQ-SCH-006 | Urgent admission имеет global/per-producer byte token bucket и не изменяет подпись | P1 | Flood, duplicate и exhausted tokens |
| REQ-SCH-007 | WAIT использует лишь past/current information, bounded horizon и deadline guard | P1 | Replay без доступа к future trace |
| REQ-SCH-008 | Transport выбирается по одинаковому event set с fork-aware gas/fees | P0 | Crossover prices, infeasible calldata |
| REQ-SCH-009 | Policy decisions, estimates, reservations и actual receipts сохраняются раздельно | P0 | Accounting replay |
| REQ-SCH-010 | Unknown/replacement не вызывает повторного credit/debit service; revert не отменяет gas expense | P0 | Timeout/fee bump/revert fault tests |
| REQ-SCH-011 | Обход bounded, cursor progresses, payload всех queued events не загружается | P1 | 100000 queue profile и starvation check |
| REQ-SCH-012 | Dispatch SLO не выдается за inclusion/finality guarantee | P0 | Metrics/UI/docs review |
| REQ-SCH-013 | Baseline и предлагаемый scheduler используют одинаковые codec, resources, workload и fee model | P1 | Benchmark manifest diff |
| REQ-SCH-014 | Fee quote старше2observed heads не используется для optimistic waiting | P0 | RPC/head staleness injection |
| REQ-SCH-015 | Immutable signed batch заменяется только fee fields на том же nonce; replan после SIGNED запрещен | P0 | Replacement payload tamper |
| REQ-SCH-016 | Отказы, pre-acceptance delay, censored deadlines и duplicate expenses включены в отчет | P1 | Перегрузка/нехватка бюджета |

Формулы метрик, workloads и статистические сравнения: [13_BENCHMARKS.md](13_BENCHMARKS.md). Основы EDF/DRR, blob economics и близкие реализации перечислены в [20_SOURCES.md](20_SOURCES.md); их наличие ограничивает заявление о новизне собственной политики.
