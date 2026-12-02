# Полная исследовательская кампания R1

Этот документ описывает исполнение REQ-BENCH-001–008 и BB-060–066. Источник алгоритмов и критериев — `docs/05_SCHEDULER.md`, `docs/13_BENCHMARKS.md` и первоначальный `protocol/SHA256SUMS`. Новый `protocol/r1-campaign-v1.json` задаёт управление исполнением и доказательствами; он не меняет замороженные данные или горизонт исследования.

## Что исполняется

`analysis/campaign.py` создаёт точную матрицу, проверяет ресурсы, запускает существующий signed-event runner, независимо воспроизводит каждый результат и сохраняет неизменяемую квитанцию. Он умеет продолжать кампанию после остановки, но отказывается продолжать её на другой сборке или другом плане. Команды выполняют локальную симуляцию; сетевые публикации описаны отдельно в [NETWORK_COMPARISON.md](NETWORK_COMPARISON.md).

Полная матрица содержит:

| Часть | Состав | Группы исполнения |
|---|---|---:|
| Training | 150 ячеек W1–W5 × 5 seeds, полный допустимый grid из 26 конфигураций в каждой группе | 750 |
| Held-out | Те же 150 ячеек × 20 seeds, default и выбранные на training параметры всех восьми методов | 3 000 |
| Research | Точная матрица из 49 строк, все 24 идентификатора экспериментов; smoke, 5 training и 20 held-out seeds | 1 274 |
| Всего | Структура фиксируется в плане и пересоздаётся при проверке полноты | 5 024 |

Группа — один общий подписанный корпус и несколько политик; её нельзя считать одним событием или одним независимым измерением. Единица статистического повтора — seed внутри одной ячейки workload/content/fee/experiment. Политики одной группы парные, а не независимые наблюдения.

Training использует только 1001–1005; held-out — 2001–2020. До первого held-out запуска должны завершиться **все объявленные training-ячейки**. Каждая ячейка получает пересчитанный `selection.json`; затем весь набор фиксируется в `training-release.json`. После аварии до создания release уже существующий selection пересчитывается и сравнивается побайтово: изменить выбранные настройки вручную нельзя. Совпадающие default/selected настройки явно ссылаются на один журнал; отличающиеся исполняются отдельно.

## Подготовка

Нужны закреплённые Node/pnpm, Python 3.11+, собранные workspace packages и свободное место под подписанный корпус, журналы и независимое воспроизведение. PostgreSQL и EL/CL для локальной симуляции не требуются.

```sh
pnpm install --frozen-lockfile
pnpm --filter @blobbus/benchmark-runner build
node apps/benchmark-runner/dist/cli.js campaign identity
python3 -B apps/benchmark-runner/analysis/campaign.py create /srv/blobbus-study/full-v1
```

`create` отказывается перезаписывать существующий каталог. В stdout возвращаются `planSha256`, scope и число групп. Сохраните pin отдельно от изменяемого каталога. Во всех следующих командах передавайте именно его. Проверка плана повторно строит матрицу, поэтому удалить неудобную строку и пересчитать только внешний hash недостаточно.

```sh
python3 -B apps/benchmark-runner/analysis/campaign.py preflight /srv/blobbus-study/full-v1 \
  --plan-sha256 PLAN_SHA256 --min-free-bytes 1073741824
python3 -B apps/benchmark-runner/analysis/campaign.py run /srv/blobbus-study/full-v1 \
  --plan-sha256 PLAN_SHA256 --memory-mib 2048 --min-free-bytes 1073741824
python3 -B apps/benchmark-runner/analysis/campaign.py verify /srv/blobbus-study/full-v1 \
  --plan-sha256 PLAN_SHA256 --replay
```

`--replay` повторно исполняет каждую завершённую группу. Без него проверяются байты результатов, журналов, входов, manifests, selections, квитанций и training release. Независимое воспроизведение также обязательно при первоначальном завершении каждой группы.

### Изолированная сборка

При параллельной разработке не запускайте долгую кампанию на меняющемся `dist`. Снимок сохраняет workspace modules, frozen inputs, analysis и lockfile и проверяет равенство fingerprint до, после и внутри копии.

```sh
python3 -B apps/benchmark-runner/analysis/capture_runtime.py /srv/blobbus-study/runtime-v1
python3 -B /srv/blobbus-study/runtime-v1/apps/benchmark-runner/analysis/campaign.py \
  create /srv/blobbus-study/campaign-v1
```

Все последующие команды этой кампании вызывайте из того же снимка. В `runtime-index.json` указаны hashes файлов и версии внешних пакетов. Режим `SAME_HOST_PINNED_INSTALLATION` означает, что внешние зависимости связаны с установленными на этой машине pnpm packages. Это не переносимый архив node_modules: на другой машине зависимости следует восстановить по сохранённому lockfile, затем проверить fingerprint. Не заменяйте файлы завершённого снимка новой сборкой.

## Ограничения ресурсов и продолжение

Preflight суммирует ожидаемые объёмы подписанных payload и метаданных всех политик и добавляет место для крупнейшего replay. Это плановая оценка, **не доказанная верхняя граница**: Poisson arrivals и коэффициент сжатия меняются по seed. В результате отдельно указаны фактическое свободное место и `estimateIsBound: false`.

Если места недостаточно, возвращается `BLOCKED_RESOURCE` до создания следующего run. Во время исполнения контролируются реальное свободное место, объём собственного output и время. Ограничение памяти передаётся только дочернему Node-процессу. Остановка адресуется только принадлежащему кампании процессу и его группе.

```sh
python3 -B apps/benchmark-runner/analysis/campaign.py run /srv/blobbus-study/full-v1 \
  --plan-sha256 PLAN_SHA256 --max-runs 5 --max-seconds 1800 \
  --max-storage-bytes 107374182400 --min-free-bytes 1073741824
```

`PAUSED` — состояние выполнения, а не успешный полный результат. `--max-runs` удобно останавливает кампанию на границе проверенных групп. SIGINT/SIGTERM и `--max-seconds` могут оставить незавершённую группу. Завершённые квитанции при продолжении всегда проверяются; они не исполняются заново без причины.

Для незавершённой группы нужен явный повтор:

```sh
python3 -B apps/benchmark-runner/analysis/campaign.py run /srv/blobbus-study/full-v1 \
  --plan-sha256 PLAN_SHA256 --retry-incomplete
```

Старые bytes перемещаются в отдельную `attempts/` запись. Они не стираются и не выдаются за завершённую группу. Второй writer блокируется системной файловой блокировкой. Смена runtime, lockfile, анализа или параметров требует **новой** кампании и нового pin.

## Быстрые диагностические срезы

Полный небольшой end-to-end срез сохраняет все 5 training и 20 held-out seeds и проходит тот же selector/replay/receipt/analysis pipeline:

```sh
python3 -B apps/benchmark-runner/analysis/campaign.py create /srv/blobbus-study/small-cell-v1 \
  --scenario W1-01 --content pseudorandom --fee medium --research none
```

Для исполнения всех ветвей research matrix с меньшими обычными workloads:

```sh
python3 -B apps/benchmark-runner/analysis/campaign.py create /srv/blobbus-study/variants-v1 \
  --no-core --research smoke --diagnostic-variants
```

Этот режим сохраняет все 49 строк и 24 experiment IDs; W6/W7 используют исходные полные fault workloads. Остальные строки переводятся на явно обозначенный W1-01. Scope становится `DIAGNOSTIC_VARIANT_SMOKE`. Такой запуск проверяет выполнение вариантов, а не нормативную производительность, насыщенную fairness или полный экономический вывод. Обычный частичный набор называется `DECLARED_SLICE`. Ни один режим не меняет содержимое первоначального frozen protocol.

## Результаты и статистика

Каталог содержит `plan.json`, `runs/`, `receipts/`, `selections/`, `training-release.json`, `logs/`, версионированные `reports/` и операционный `status.json`. Операционный статус может обновляться; исходные результаты и отчёты публикуются без перезаписи. Receipt связывает конкретную задачу, hashes manifests/results/journals, сборку, код анализа и отдельный proof replay.

```sh
python3 -B apps/benchmark-runner/analysis/campaign.py report /srv/blobbus-study/full-v1 \
  --plan-sha256 PLAN_SHA256
```

Интервалы строятся только для полной объявленной ячейки: paired bootstrap, 10 000 resamples, seed 73181, 95%. Денежные величины и отношения представлены целыми wei и точными дробями. Нет pooling между сценариями, ценами, типами содержимого или источниками. Для default, selected и selected-vs-default сохраняются самостоятельные контрасты. Adverse workloads и диагностическое отключение проверки архива помечаются отдельно.

Если хотя бы одна пара имеет неопределённую метрику, она остаётся в выборке; интервал по удобной оставшейся части не вычисляется. Raw outcomes включают refused/unknown/blocked/censored/provisional, paid reverts, transport costs и coverage. Суммы оплаченных частей сверяются с итогом.

Временная рамка остаётся **120 s warmup + 1 800 s поступления + 600 s drain**. Frozen finality model может оставить поздние обязательства `UNRESOLVED`, поскольку её ожидание финальности длиннее drain. Это свойство протокола наблюдения. Продлевать уже объявленный горизонт ради закрытия финансового результата запрещено. Для таких строк экономия не определена, даже если часть событий уже оплачена и применена в модели.

## Что означает завершение

`COMPLETE` кампании означает точную проверенную полноту **объявленного** плана. Полный G7 дополнительно требует всех нормативных ячеек и adverse/fault/boundary серий, корректного статистического разбора, сопоставимых ресурсов, квалификации локальной EL/CL и testnet, воспроизводимых артефактов и проверки критериев H1–H4. Симуляция не доказывает сетевую доступность или фактический бизнес-эффект.

Для текущей среды полный план объективно не помещается в доступное хранилище: preflight публикуется как отдельное доказательство `BLOCKED_RESOURCE`. Не удаляйте строки, не усекайте journals и не заменяйте полный G7 диагностическими срезами ради зелёного статуса.
