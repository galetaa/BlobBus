# Аудит остановки, продолжения и сохранности исследования BlobBus

Дата: 03.12.2026. Проверенная ревизия: `f2eb0c2a807867663786fe0bf9620cea45bf8176`. Это анализ действующего кода и предложения для нового ТЗ; новые возможности ниже ещё не реализованы.

## 1. Главные выводы

1. Нынешнее `campaign.py run` умеет продолжать кампанию **между полностью завершёнными и replay-verified группами**. Незавершённую группу оно сохраняет целиком в `attempts/` и запускает заново только с явным `--retry-incomplete`. Состояние симулятора внутри группы не восстанавливается.
2. `bench stop core` завершает группу с `STOPPED`: прекращает новые решения и дополняет модель до исходного censor horizon для reconciliation. Это корректный неполный научный результат, но **не пауза**, после которой можно продолжить прежнюю генерацию.
3. `progress.json` содержит счётчики, а не полный checkpoint. Журналы сжимают блоки приблизительно по 128 KiB, но `fsync` выполняют лишь при закрытии. После аварийного выключения гарантировать сохранность всего видимого progress текущий код не может.
4. Нынешний preflight резервирует output **всех** оставшихся групп плюс largest replay. `--max-runs 1` ограничивает число выполненных групп, но не эту проверку места. Поэтому простого добавления такого параметра в ТЗ недостаточно для 150 GB.
5. Сетевой comparator имеет более развитый SQLite journal и продолжает первоначальный wall-clock. Нельзя заморозить часы внешней сети, расширить окно нагрузки/drain или перенести missed fault на время после возвращения. Для удобной паузы между живыми arm нужна очередь с graceful boundary; прерывание текущего arm сохраняется отдельной incomplete попыткой.
6. Полный процесс с нуля при 150 GB исследования и 50 GB окружения требует новой реализации ограниченного хранилища и возобновляемого runner. В ТЗ следует явно назвать эти функции **обязательными задачами разработки**, а примеры новых CLI обозначить контрактом будущих команд.

## 2. Что подтверждено кодом

| Файл / функция | Действующее поведение | Ограничение для нового требования |
|---|---|---|
| `analysis/campaign.py::preflight` | Проверяет завершённые receipts, суммирует `estimatedOutputBytes` всех pending tasks и крупнейший replay | Зависит от total-retained estimate, не от следующего batch |
| `analysis/campaign.py::Execution.run_task` | Готовый receipt проверяется и пропускается; неполный каталог требует `--retry-incomplete`, переименовывается в `attempts/<task>/<uuid>` | Не загружает состояние незавершённого engine |
| `analysis/campaign.py::Execution.execute` | SIGINT/SIGTERM выставляет STOP; supervisor просит `stop core`, после 30 s отправляет SIGKILL owned process group | Остановка текущей группы терминальная; 30 s grace не доказывает durable pause |
| `analysis/campaign.py::write_once`, `mutable_status` | Временный файл, file fsync, link/no-clobber или rename, fsync каталога | Есть хорошая основа публикации metadata; не журналирует всё engine state |
| `analysis/campaign.py::writer` | Один writer через `flock(LOCK_EX|LOCK_NB)` | Само по себе не даёт безопасного distributed writer и не блокирует произвольные чужие процессы |
| `src/core-journal.ts::Journal` | JSONL, concatenated gzip, flush после 131072 bytes, `fsync` в close | Последний буфер в RAM; ранее записанные chunks до close не подтверждены fsync; нет durable chunk commit index |
| `src/core-run.ts::progress` | Atomic progress примерно раз в wall-second | Не содержит generator cursor/RNG/queue/nonce/calendar/predictor/DRR state |
| `src/core-run.ts::shouldStop` | Сохраняет `stop.json`, зовёт `engine.stop(at)`, затем reconciliation | STOP меняет логику исследования и формирует цензурированный результат |
| `src/core-stop.ts::decideTerminal` | Первое `STOP` или `FINISH` выигрывает через link/no-clobber | Terminal decision необратим; PAUSE как не-терминального состояния нет |
| `src/verify-core.ts::verifyCore` | Полностью повторяет группу во временном каталоге и проверяет canonical result, compressed journals, ledger | Нужен второй полный output данной группы; replay ещё не streaming compare |
| `analysis/campaign.py::seal_training` | Проверяет все training seeds, пересчитывает selections, атомарно публикует global training release | Хорошее ограничение: crash до seal не разрешает использовать непроверенный selection |
| `analysis/campaign_analysis.py::checked_run` | Связывает plan/task/runtime/analysis/artifact hashes и replay `resultSha256` | Требует доступных файлов каждого run в прежней структуре; archive-aware resolver отсутствует |
| `analysis/campaign_analysis.py::analyze` | Полное покрытие planned rows; неполные пары не дают CI на удобном подмножестве | Это требование сохранить при batch/pack оптимизации |
| `analysis/capture_runtime.py` | Captured workspace dist/config/protocol/analysis и hashes; external deps symlink к same-host installation | Для переноса надо восстановить pinned dependency store, symlink не является portable archive |
| `analysis/pack_heldout.py` | Архивирует по пять seeds, проверяет каждый member/hash и frame EOF | Это старый частный packaging path; не полный campaign checkpoint/retention manager |
| `analysis/export_core.py`, README «Экспорт» | Resumable parts и атомарный ZIP; default export хранит metadata inputs, payload восстанавливаются генератором | Презентационный ZIP не считать полной архивной копией всех первоначальных bytes |
| `NETWORK_COMPARISON.md` и network journal | Immutable workload, outcomes, receipts, bounded canonicality checkpoint, durable original start command/idempotency | Original start/time/horizon сохраняются при restart; пауза не останавливает EL/CL |

## 3. Семантика «в полном объёме» для ТЗ

Полнота означает сохранение всех **подтверждённых** исходных входов, фактических наблюдений, решений, outcomes, costs, причин отказов, failed/incomplete attempts, intermediate statistics и audit/control events. Представление может быть lossless packed/deduplicated вместо исходного каталога. У проверяющего должна быть возможность получить исходные байты либо точно определённый канонический поток всех records и проверить его original digest. Seed, hash, итоговый percentile или summary без соответствующих данных не заменяют полный результат.

Следует отдельно определить границу durable progress:

- Событие исследования считается выполненным только после commit его evidence/обновления состояния. Интерфейс подтверждает число committed units; вычисленные, но не committed units отображаются отдельно либо вообще не выдаются за сохранённый результат.
- Штатная пауза сохраняет всё принятое/вычисленное к подтверждённой safe boundary. Ответ `PAUSED` отправляется только после fsync и публикации checkpoint/control receipt.
- При SIGKILL/обесточивании продолжение восстанавливается из последнего durable commit. Незавершённый tail не называется сохранённым результатом; его физически уцелевшие bytes сохраняются forensic или помечаются orphan, проверенные records не переписываются.
- Даже после потери последнего uncommitted microstep его можно детерминированно пересчитать из сохранённых inputs. Итог идентичен непрерывному исполнению; повторное вычисление не создаёт дубликаты committed records.
- Нельзя обещать сохранение процессорных регистров/RAM при внезапном питании. Нулевая потеря относится к уже подтверждённым промежуточным результатам, а не ко всем промежуточным арифметическим операциям CPU.
- Нет конечного объёма, способного хранить неограниченное число независимых больших failed attempts. При исчерпании оплаченного retention budget система безопасно блокируется и сохраняет всё имеющееся; не удаляет старые отрицательные попытки и не повышает лимит сама.

## 4. Новый журнал исполнения и checkpoint

Контракт должен быть versioned, например новый storage/run format; существующие frozen `design.json`, workloads, traces и `SHA256SUMS` не переписывать.

### Обязательная identity

`studyId`, semantic experiment/plan digest, storage profile digest, runtime commit/build/index, analysis digest, taskId, policy/configuration identity, attemptId, segment sequence, parent segment digest, input corpus digest, training-release digest для held-out.

Идентичность immutable task не зависит от того, в какой batch/папке она запущена. Изменение физического расположения не создаёт другой sample. Изменение runtime/методики создаёт новую study identity, не продолжение старого плана.

### Полное состояние simulation checkpoint

- Phase и точное modelTime; arrival index, state RNG, pending generator state, previous signed event/lane heads, remaining workload position.
- Policy preset/tuning; очередь, payload/material references, admission counters/tokens, retry counts и timestamps.
- Calendar heap/ordered due events; indices fee/head/fault traces; `tick`, wake time, pending RPC.
- DRR round/cursor/deficits/lastCreditedRound/lastLane; EDF information; score и EWMA predictor/history/binBytes.
- Sender nonce family, immutable intents, included/finalized attempts, reserved/provisional/finalized balances, exact cost ledger и outstanding states.
- Reader/consumer modeled state и applied/blocked/unknown/orphan facts для research variants.
- Output stream offsets/row counts/hash chain, last committed segment IDs и result accumulators.
- Control generation/lease/fencing token, pending stop/pause intent и last operation id.

Полный snapshot не обязан создаваться после каждого события. Допустим periodic snapshot + append-only deterministic state/evidence delta journal. Однако подтверждение progress происходит после sync журнала, и recovery replay delta не обращается к новому wall-clock/новым fee observations.

### Публикация segment

1. Зарезервировать место до запуска bounded microbatch.
2. Подготовить compressed immutable segment и необходимые checkpoint deltas под temporary name. Chunk limit, peak serializer memory и максимальный размер записи заданы явно.
3. `fsync` содержимого segment; не считать `close` или rename достаточными сами по себе.
4. Опубликовать segment атомарно с no-clobber и fsync каталога.
5. Одной durable транзакцией записать index/commit record, который включает segment hashes, counters, state boundary и generation. Если индекс использует SQLite, `synchronous=FULL` и предсказуемая WAL/checkpoint policy; DB+WAL входят в quota.
6. Только после этого подтвердить durable progress.

Crash до шага 5 оставляет orphan object, не committed result. Recovery проверяет его digest и либо идемпотентно завершает исходную transaction, либо сохраняет orphan для диагностики; не присваивает ему успех по имени файла. Crash после шага 5 не допускает повторной записи тех же sequence/units. Latest checkpoint pointer является replaceable index, история committed segments immutable.

Снимки engine, служащие только ускоряющим кэшем, можно заменять после доказанной полноты сохранившегося journal. Это не удаление результатов. Определение evidence/cache обязательно фиксируется до исполнения, без удаления неудобных observations задним числом.

## 5. Pause/resume для simulation

Предлагаемые control states: `CREATED → READY → RUNNING → PAUSE_REQUESTED → PAUSED → RUNNING`; отдельно `VERIFYING`, `VERIFIED`, `FAILED`, `BLOCKED_RESOURCE`, `COMPLETED`. Gate statuses остаются своим прежним enum. `PAUSED` не равно PASS, и `COMPLETED` одного task не равно полного G7.

- Команда pause имеет idempotency key, campaign identity и reason. Повтор возвращает ту же receipt.
- SIGINT/SIGTERM превращаются в graceful pause request. Второй сигнал может означать аварийное завершение, но не отменяет сохранённый checkpoint и не удаляет evidence.
- Safe point находится на границе одного полностью committed model event/microbatch. Model clock замораживается. Не звать прежний `engine.stop()` и не создавать `STOPPING` внутри научного decision stream.
- На паузе не добавлять censoring и не запускать drain. Возобновление продолжает с прежнего modelTime, а не с wall elapsed after pause.
- После pause можно выключить компьютер. Resume сначала проверяет hashes, plan/runtime/schema, locks, storage availability, checkpoint и ownership. Далее исполняет ровно следующий незафиксированный microstep.
- `status` показывает task/configuration, committed/total units, completed/remaining groups, retained/working/replay/quota bytes, последнее durable сохранение и blockers.
- `--max-runs` и `--max-seconds` являются удобными session limits, не уменьшают frozen scientific matrix. Time limit может запросить safe pause текущей simulation, а не делать её STOPPED.
- Отдельная команда cancel/abort терминально закрывает attempt как incomplete, сохраняя всё evidence. Новый attempt не подменяет ранее прерванный.
- Startup не очищает старый active каталог; обнаруживает незавершённый owned process и проверяет `flock`/PID start identity, избегая pid-reuse ошибки.

## 6. Pausing live EL/CL, NFR, DR и всей приёмки

Единая квалификация должна иметь durable stage/task journal с declared dependencies. Каждый stage фиксирует входы/identity, exact argv/config, environment digest, start/end, exit, observations, artifacts/hashes и gate outcome. Resume проверяет сохранённые outputs и выполняет следующий actionable stage, не повторяя completed mutation.

| Работа | Штатная пауза | После crash/принудительной остановки |
|---|---|---|
| Build/download/install | Между атомарными стадиями или проверенными cache chunks | Проверить хеши, продолжить скачивание/пересобрать только незавершённый output |
| Simulation | На committed microstep с frozen model clock | Restore checkpoint+delta, пересчитать незафиксированный tail |
| Replay/pack/export | Между immutable chunks/verified members | Проверить parts journal, продолжить с неготовой части; не создавать второй full archive |
| Training selection | После полного verified cell / перед global seal | Recompute candidate из закреплённых training results; immutable seal или fail |
| Live EL/CL arm | По умолчанию остановить очередь и дать текущему arm закончить исходное 42-мин окно | Original start/horizon неизменен; безопасно reconcile оплату/UNKNOWN. Пропущенные обязательные входы/fault остаются incomplete/unqualified. Новый qualifying arm только новым attempt из соответствующего pristine snapshot |
| Public testnet | Остановить новые submissions, reconcile подписанное/отправленное | Не повторять с новой identity/nonce; использовать durable send lineage и реальную canonicality |
| 10-мин NFR | Дать текущему измерению закончиться; пауза между измерениями | Interrupted sample сохраняется, нормативный contiguous run повторить новой попыткой. Нельзя склеивать две 5-мин части в 10-мин PASS |
| Backup/restore | На предусмотренной операционной safe boundary | Следовать durable job manifest/checkpoint; restore target не признаётся готовым до полного verify |
| DB миграция | Завершить транзакцию/текущую bounded migration phase | Сверить migration ledger, не сбрасывать БД |

Интерфейс pause должен объяснять разницу: simulation сможет остановиться быстро; live/NFR `pause-after-current` показывает ожидаемую границу. Требование «можно остановить в любой момент» означает возможность безопасно сохранить факт прерывания и ранее выполненные данные, а не возможность произвольно остановить реальные часы и сохранить нормативную валидность активного измерения.

## 7. Место и rolling execution

150 GB = `150000000000` bytes, 50 GB = `50000000000` bytes. Не подменять decimal GB на GiB. Research budget включает retained pack, live logs/results, SQLite/WAL, pending parts, replay/temp, checkpoints, staging/export, failed attempts и safety reserve. Environment budget включает source/dependencies/container images/build caches, active EL/CL/PG/archives и их operational snapshots в заявленном scope. Если artifact используется двумя задачами, physical storage учитывается один раз, ссылки не маскируют данные вне управляемых roots.

Нужны два контроллера:

1. Жёсткая файловая/volume quota, не позволяющая выйти за установленный лимит (где поддерживается). Частый `du`/statfs sampling не является жёсткой гарантией, потому что child может записать больше между polls.
2. Admission резервирование перед каждой следующей рабочей единицей: `retained + active_peak + pending_replay/pack + WAL/checkpoint + emergency_reserve <= budget`. Открытые output descriptors, hidden temporary paths, copied Docker layer, concurrent child output и реальные allocated blocks учитываются.

Неполный pack/replay не создаёт дополнительную бесконтрольную копию. Сначала streaming compare/integrity audit; затем immutable manifest с независимым read-back; лишь после него можно удалить **дубликат** already-preserved raw bytes. До подтверждения сохранности единственный original не удаляется. Запрещены auto-delete failed attempts и tmpdirs, которые стали единственной копией результатов.

Если нужен внешний архив, он должен быть явным отдельным опциональным storage tier, не скрытым условием «150 GB» и не обязательной платной подпиской без решения владельца. Без доказанного bounded lossless format нельзя гарантировать, что полный накопленный результат поместится локально. Новый ТЗ должен задать проверку capacity feasibility до основной кампании, оставляя `BLOCKED_STORAGE_DESIGN`, если лимит не выдержан. Сжатие в 68 раз заранее не обещать.

## 8. Scientific integrity при batch execution

- Все первоначальные semantic rows, presets B0–B7, training/held-out seeds, W6/W7 и ablations сохраняются. Physical batch size меняет лишь порядок обработки и место.
- Freeze фактического final runtime происходит после разработки checkpoint/storage path. Изменение production analysis/runtime после начала требует новой campaign identity; старые данные остаются связанными с прежней.
- Все training cells/5 seeds завершаются и независимо проверяются до global `training-release`; ни один held-out не влияет на selection.
- Без eligible configuration сохраняется прежний `NO_ELIGIBLE_CONFIGURATION`/defaults. Отсутствие результата не записывается как выигрыш.
- Политики внутри matched group можно выполнять последовательно при одинаковом immutable input/fee/model и доказанной семантической эквивалентности. Порядок wall-clock исполнения не становится частью seed статистики.
- Все seeds/pairs остаются в completeness matrix. Не достраивать CI по удобным сохранившимся runs.
- Сохраняются empty finalized cohorts, UNKNOWN/provisional/reserved, paid reverts, duplicates, failed attempts и negative findings. Старые replay receipts не применимы к новому result digest.
- Scientific output hash должен быть независим от control pause timestamps. Operational timestamps/host IDs остаются отдельным audit stream, сохраняются полностью, но не подменяют model time.
- Для точного compressed-byte equality chunk boundaries/codec parameters должны быть детерминированны и не зависеть от количества пауз. Если новый формат определяет equality canonical uncompressed rows, это требуется явно версионировать; новые storage hashes и original logical/raw hashes разделены.

## 9. Достаточные проверки новой реализации

1. Full planned matrix generation остаётся 5024 groups; storage mode/physical batching не выкидывает строки.
2. Continuous vs много pause/resume на generation, admission, decision, nonce prepare, inclusion/finality, drain, reconciliation, terminal publish. Совпадают canonical input/decision/event/result digests и costs, кроме явно отделённого operational audit.
3. SIGKILL/power-loss simulation fault points после segment write, file fsync, publication, directory fsync, index commit, snapshot pointer swap. Сохранены все подтверждённые units; next replay не создаёт дубликатов.
4. Повреждение journal chunk, stale checkpoint, hash mismatch, missing pack/dictionary, wrong runtime/plan, extra/missing member, path traversal/symlink, adversarial decompress size: fail closed, без автоматического восстановления недостоверного PASS.
5. Repeated idempotent pause/resume/status/retry; second writer rejected; crash stale locks do not block ownership forever and не убивают чужой process.
6. Storage at thresholds, child burst, log/WAL growth, ENOSPC при checkpoint/pack. Остановка до превышения quota; emergency metadata доступна; старые данные проверяются после resume.
7. Pack interrupted at each commit stage; original deleted only after read-back; resume не распаковывает всю кампанию и не требует второй total-sized archive.
8. Training seal crash before/after selection and held-out rejection before global seal. Изменение selection/source/result digest отвергается.
9. Live paused before fault window, during lost-response, during pending signed tx; original clock не меняется, missed schedule виден, no duplicated spend/nonce reuse.
10. NFR interrupted partial results retained and not joined into false contiguous PASS.
11. Full run under real 150e9 +50e9 quotas, пиковые физические bytes recorded, вся матрица/negative attempts/raw records reconstructible. До фактической полной квалификации статус budget capability не PASS.
12. Reboot drill: пользователь запускает одной documented resume command без памяти о последней операции; runner сам обнаруживает stage/attempt/checkpoint, проверяет scope и продолжает.

## 10. Указания интегратору ТЗ

Нельзя просто заменить «12 TiB» на «150 GB». Следует переписать разделы 5, 16.2–16.4, 17.2/17.3, 20, 23 и resource-dependent checklist; добавить requirements и acceptance для bounded storage/true simulation pause, update AGENTS с указанным user limit. Старые главы 05/13/19/20 и SPEC_BASELINE, включённые в frozen SHA256SUMS, оставить byte-identical; новое дополнение задаёт физическое исполнение и не отменяет исследовательские semantics.

Перед полным run обязателен implementation milestone. Спецификация новых CLI не доказывает наличие команд; читатель должен видеть маркировку «требуется реализовать». Существующие useful commands оставить в справочном разделе с реальными ограничениями, а инструкции основного bounded path давать только после его acceptance.

Внешняя оценка 10.2 TB должна называться консервативной оценкой текущего eager retained layout, а не обязательной системной характеристикой продукта. Суммарный логический output, одновременный working set и длительное сохранное хранение раздельны. Обработка частями снижает working set, но сама по себе не сокращает суммарный объём retained facts.

## 11. Точная fault-injection матрица durable bytes

В таблице `C_n` означает последний подтверждённый committed checkpoint; `S_n` — immutable segment и его raw/file digests; `I_n` — durable index commit, связывающий segment и состояние. Ни один шаг `n+1` не подтверждается пользователю до выполнения file/directory/database durability требований. Fault harness должен уметь различать процессный SIGKILL и имитацию потери несинхронизированных filesystem writes; один SIGKILL сам по себе не доказывает устойчивость к power loss.

| ID проверки | Точка отказа | Что уже гарантированно сохранено | Возобновление / обязательный assertion |
|---|---|---|---|
| RS-01 | До reservation следующего microbatch | Весь `C_n` и прежние segments | Нет новых committed units; вычисление следующего microbatch допустимо, counters не опережают journal |
| RS-02 | После reservation, до первого output byte | `C_n` и durable reservation intent | Освободить reservation после ownership/reconciliation, без удаления старых файлов и без ожидания несуществующего child |
| RS-03 | Во время временной записи `S_(n+1)` до fsync | Только `C_n`; хвост не подтверждён | Уцелевший tail отдельно помечен partial, не попадает в complete closure; unit повторяется от `C_n` |
| RS-04 | После file fsync, до no-clobber publication | `C_n`; содержимое temp durable, имя может ещё быть недолговечным | Найденный temp сверяется с intent/hash; можно завершить ту же операцию, не создать вторую committed запись |
| RS-05 | После atomic publication, до directory fsync | `C_n`; новая directory entry ещё не считается durable | Наличие/отсутствие `S_(n+1)` не создаёт PASS; нужен проверенный replay/control reconciliation |
| RS-06 | После directory fsync, до index transaction | `C_n` плюс durable orphan `S_(n+1)` | Idempotent adoption только если parent/intent/generation/hash сходятся; иначе forensic orphan. Нет false progress |
| RS-07 | Во время SQLite/WAL commit `I_(n+1)` | `C_n`; транзакция либо полностью есть, либо отсутствует | Восстановление штатным SQLite WAL; schema/state/evidence offsets атомарны, частичный index не допускается |
| RS-08 | После durable `I_(n+1)`, до ответа UI | Полный `C_(n+1)`, включая все его evidence bytes | Повтор status/pause получает ту же durable operation receipt. Повтор microbatch не разрешён; ACK loss не теряет результат |
| RS-09 | После ответа `PAUSED` | Всё, что включено в pause receipt closure и committed counters | После reboot ни один такой segment/record не потерян, model time неизменен, runId/attemptId не меняются |
| RS-10 | Pause/finish race | Выигравший serializable terminal/control decision | Либо completed result с полностью verified closure, либо resumable PAUSED. Не одновременно STOPPED/COMPLETED; повтор команды возвращает исходный outcome |
| RS-11 | Создание нового engine snapshot; после записи, до pointer swap | Старый `C_n` + journal после него | Старый snapshot остаётся доступен, journal восстанавливает всё confirmed progress; новый повреждённый snapshot не используется |
| RS-12 | После pointer swap, до cleanup старого snapshot | Новый snapshot и его closure durable | Cleanup старого только как дублирующего cache, никогда unique journal/observation. При crash допускаются две копии в reserved peak |
| RS-13 | Во время compact pack | Original source + verified earlier pack chunks | Продолжить missing chunks; ни один sole source не удалён, budget включает обе существующие копии |
| RS-14 | После pack fsync, до roundtrip verification | Original source + candidate pack | `PACKED_UNVERIFIED`; чтение для новой статистики запрещено; source сохраняется |
| RS-15 | После exact roundtrip каждого member, до closure/index publication | Original + verified candidate bytes | Идемпотентно завершить тот же closure; pack не становится единственной copy до durable publication |
| RS-16 | После durable pack closure, во время удаления redundant working copy | Все source bytes восстановимы из pack/decoder/closure | Запуск без старого working каталога восстанавливает каждый original digest; отсутствие reference/decoder блокирует cleanup |
| RS-17 | Во время extraction/replay | Immutable source pack + verified replay prefix | Повторить только незавершённый bounded replay chunk; replay prefix связан со source/decoder/runtime. Второй full-size tree не создаётся |
| RS-18 | Потерян/подменён dictionary или codec executable | Старые immutable pack bytes, но closure неполна/недостоверна | `CORRUPTED`/`BLOCKED_DECODER`, не regeneration молча. Decoder version и every dictionary hash проверяются до использования |
| RS-19 | ENOSPC при metadata/checkpoint publish | `C_n`; заранее reserved emergency area | Paused/blocked durable reason; нет автоматической чистки unique data. Если durable reason записать невозможно, next startup фиксирует unclean exit и восстанавливает `C_n` |
| RS-20 | Второй writer / stale PID reuse / inherited child | First writer state и fencing generation | Второй writer rejected; kill адресован owned process identity, чужой process не затронут; stale lock снимается ядром/проверяется, не удалением lockfile наугад |
| RS-21 | Изменён final runtime/analysis/plan/config | Existing campaign полностью сохранена | Resume отказ до mutation; предлагается новая identity, без перепривязки прежних receipts |
| RS-22 | Crash во время training selection/global release | Verified training groups и ранее published immutable selection | Recompute byte-identical selection из всех training; несовпадение или неполная matrix блокирует held-out |
| RS-23 | Live network: crash после durable signed intent, до/после HTTP reply | Исходные signed bytes, nonce, idempotency, start clock | Reconcile original tx; нет нового nonce/tx из-за неопределённости; paid receipts/UNKNOWN сохраняются |
| RS-24 | Live fault window прошёл во время паузы | Original start + сохранившиеся observations | `REORG_SCHEDULE_MISSED`/incomplete остаётся в attempt. Окно не переносится и исходный arm не квалифицируется задним числом |
| RS-25 | NFR остановлен внутри 600 s | Все реально записанные timings/outcomes и partial provenance | Attempt `INTERRUPTED`, никаких склеенных p95/throughput PASS; новый contiguous attempt отдельный |
| RS-26 | Перезагрузка после закрытия G0–G5, до G6 | Stage receipts, pins, dependency closure | Один resume восстанавливает task position, проверяет уже закрытые stages и запускает следующий без повторной destructive setup |

Каждый fault case содержит seed, exact injection boundary, controlled disk/FS semantics, pre/post durable counters, recovered state hash, retained raw/member hashes и сравнение с непрерывным reference run. Негативные проверки контролируют отсутствие mutation до отказа, не только ненулевой exit code.

## 12. Самодостаточный lossless pack и legacy STOPPED

### Closure и декодер

Compact pack обязан включать либо локально ссылаться по content digest на весь transitive closure: format/schema version, executable decoder/source и pinned dependencies либо self-contained portable decoder, compression codec и parameters, dictionaries, per-stream layout/ordering/canonical serialization, original raw/file byte length и SHA-256, chunk hashes/order, logical stream digests, full original inputs/observations/residual, original task/attempt/runtime identity. Глобальный catalogue перечисляет все required objects и формирует root digest. Сам decoder не должен скачивать динамический код или молча опираться на текущий Git checkout. Чистый offline roundtrip имеет достаточные материалы в пределах того же local study package.

Для **каждого** archived file/stream обязателен exact roundtrip до разрешения освободить original working copy. Если оригинал — конкретный gzip-файл, original compressed-byte SHA нельзя заменить decompressed JSON equality без явно новой storage representation и сохранения исходных bytes. Для нового native формата можно определить original logical stream как canonical byte stream, но его точное содержимое и digest фиксируются во время первого исполнения, а не при последующей regeneration. Dictionary/index/metadata и forensic attempts также входят в closure.

Текущий `export core` с восстановлением payload по seed допускается сохранить для пользовательского обмена, но не использовать как proof полного сохранения archival raw bytes. Regeneration научных policy decisions вместо хранения реально наблюдённых outcomes запрещена. Roundtrip reader восстанавливает observations из сохранённых данных, а независимый scientific replay отдельно сравнивает вычисление с восстановленным original stream.

### Legacy status migration

| Найденный старый артефакт | Разрешённое действие | Запрещённое действие |
|---|---|---|
| `COMPLETED` + valid legacy receipt + совпадающий original runtime | Импорт в read-only legacy namespace, full byte verification и lossless pack; сохранить identity и проверяемые source refs | Автоматически считать этим выполненной строку новой runtime study, если такой adoption не предусмотрен отдельной квалифицированной политикой |
| `STOPPED` + `stop.json` + result | Импортировать весь censored result, оригинальные hashes/control и stop reason. Возможен replay точно этого stopped attempt | Превратить STOPPED в PAUSED; убрать stop marker и продолжить генерацию. Старый engine уже изменил поведение/censoring |
| `result.json` завершён, receipt отсутствует | Сохранить original bytes; independently verify исходным runtime и опубликовать новый provenance receipt без изменения result | Предположить PASS по наличию filename; подписать receipt чужим runtime |
| Каталог без result / с failure / partial gzip | Retain/quarantine, определить durable доступные bytes, статус interrupted/failed. Новый attempt отдельно после явного retry policy | Дописать journals неизвестным engine state, очистить прежний каталог или объявить partial result completed |
| Unknown format/status/checkpoint version | Fail closed, read-only inventory, `BLOCKED_UNSUPPORTED_STATE` | Угадать schema или автоматически «починить» state ради resume |

Migration/import выполняется идемпотентно и журналирует source and destination digests. Source cleanup возможен лишь как удаление проверенного дубликата после полной сохранной упаковки. Если legacy package не умещается в бюджет, функция не имеет права вытеснить уже сохранённые результаты ради нового импорта.

