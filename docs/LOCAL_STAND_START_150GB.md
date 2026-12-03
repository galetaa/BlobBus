# BlobBus: полный запуск, остановка и продолжение в пределах 150 GB + 50 GB

Версия 1.1, 03.12.2026. Краткая последовательность оператора к [полному ТЗ](LOCAL_STAND_COMPLETION_TZ.md). Нормативные условия и все тесты находятся в нём; эта инструкция их не сокращает.

## Статус и обязательная подготовка

**Описанные ниже `stand` команды требуется реализовать по LS-37–41 и квалифицировать по LS-42. Сейчас они не существуют в проверенном runtime.** Это порядок работы окончательной реализации, а не утверждение, что достаточно запустить текущий `campaign.py` с другим флагом.

10.20 TB относились к прежней суммарной оценке накопления всей кампании. Новый профиль требует последовательной обработки и полного обратимого компактного хранения, чтобы весь исследовательский рабочий набор и результаты оставались в 150000000000 bytes. Ещё 50000000000 bytes учитывают окружение. Резервы уже внутри этих чисел; обязательного внешнего архива нет. Полную вместимость подтвердит фактическая квалификация, не эта инструкция.

До первого нормативного запуска:

1. Реализовать lossless store, durable checkpoints и общий controller; пройти fault/roundtrip/quotas проверки LS-37–41.
2. Выполнить заранее заданные capacity pilots LS-42, включая тяжёлые workloads и реальные peaks контейнеров/DR/release. Проверить полный compact forecast.
3. Зафиксировать окончательный commit, capability manifest, версии и новое имя установки. Frozen inputs и полная матрица остаются прежними.
4. Создать чистый checkout в учтённом `ENV_ROOT`, два storage targets с hard quotas; заполнить [профиль](LOCAL_STAND_PROFILE_150GB.json). Пустые pins/quota backend не допускаются к init.
5. Подготовить закрытый installation record: реальные config/secret file paths, endpoints, разрешённый network scope/budget и owner. Reviewer/signing identity могут ожидать определения до соответствующего review-stage; их отсутствие не блокирует независимую подготовку. Ничего секретного не вставлять в публичный JSON.

## Первый запуск после реализации

Примеры относятся к новым planned commands. `RELEASE_COMMIT` содержит полный 40-символьный commit. Label ниже заменить своим; точный `statePath` вернуть и сохранить из init.

```bash
python3 scripts/stand/control.py init \
  --profile /srv/blobbus-runtime/config/stand-150gb.json \
  --release-commit "$RELEASE_COMMIT" --run-label r1-150gb-01

python3 scripts/stand/control.py preflight \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite

python3 scripts/stand/control.py run \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite
```

Контроллер проходит зависимости: установка/проверки → приложение/cloud → сеть/faults/DR/security/G6 → фиксация research plan и gas calibration → training → замороженный selection → held-out/research → реальные серии/testnet → анализ/review/release. Все частичные, отрицательные и прерванные попытки сохраняются. Недостающий внешний input фиксируется как WAITING_INPUT; он не превращается в успех.

## Как посмотреть прогресс

```bash
python3 scripts/stand/control.py status \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite --json
```

В результате видны текущая задача, завершённые группы, сохранённый checkpoint, причина ожидания, фактическое занятое место и оба лимита. `committed` означает уже durable сохранённый результат. `inFlight` не выдаётся за сохранённый.

## Как остановить и выключить компьютер

```bash
python3 scripts/stand/control.py pause \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite \
  --mode checkpoint --idempotency-key pause-001 --wait-seconds 60
```

Дождаться `PAUSED_CHECKPOINTED`, синхронизированных файлов и остановки owned workers. `PAUSING` подтверждает только принятие команды, а не завершение сохранения. Повтор с тем же key не создаёт вторую операцию. Для повторной новой паузы использовать новый key.

Симуляция сохраняет полный state и model time. После включения продолжится тот же arm/attempt; повторять уже завершённые группы не нужно. Если идёт реальное непрерывное измерение, остановка сейчас может сохранить его как interrupted. Чтобы сначала закончить именно текущий замер и сохранить его пригодность для приёмки, использовать:

```bash
python3 scripts/stand/control.py pause \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite \
  --mode after-unit --idempotency-key pause-002
```

Время ожидания отображается в status. Реальное 42-минутное сетевое окно и 10-минутное NFR окно не растягиваются на время выключения машины. Ранее завершённые результаты в любом случае сохраняются.

## Как продолжить после включения

```bash
python3 scripts/stand/control.py status \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite --json

python3 scripts/stand/control.py resume \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite
```

Контроллер сверяет pins, quota, journals, latest checkpoint и ownership. Он продолжает следующий незафиксированный step. Не запускать повторный fresh setup, не менять mutable JSON вручную и не использовать `make start`/`make down` для продолжения исследования.

После внезапного выключения сохраняются все подтверждённые промежуточные результаты. Незафиксированный детерминированный microstep может вычислиться повторно без дублирования committed records. Прерванное real-time измерение сохраняет raw prefix; для нового зачётного attempt предусмотрено явное `resume --retry-interrupted` после reconciliation. Оно повторяет только указанные прерванные units, не весь план и не уже исполненные сетевые транзакции.

## Если место заканчивается

`PAUSED_RESOURCE` сохраняет последний durable checkpoint, все результаты и точную причину. Runner не удаляет failures и не выходит за лимит. Допустима автоматическая очистка только доказанных временных дубликатов и заранее объявленных воспроизводимых caches. Если сохраняемый полный объём не помещается, нужен исправленный storage format/исполнитель по ТЗ, а не сокращение матрицы или обязательная покупка внешнего диска.

## Полная проверка и получение результата

```bash
python3 scripts/stand/control.py verify \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite --all --offline

python3 scripts/stand/control.py export \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite \
  --format evidence-pack-v2 \
  --parts-dir /srv/blobbus-study/r1-150gb-01/staging/export
```

Получить общий manifest и проверенные objects/parts полного автономного пакета. Любой исходный artifact должен восстанавливаться полностью; распаковывать всю кампанию одновременно не требуется. Seeds, hashes и итоговые таблицы без исходных observations не считаются полным сохранением.

Закрытие LS-43 означает проверенный предшествующий полный цикл и оба high-water лимита; окончательное решение принимает LS-36 с финальным bounded receipt. Общий PASS возможен после всех обязательных gates, включая реальные результаты и review. Подробные критерии: §24.15–24.18 полного ТЗ. [Чек-лист всех 43 задач](LOCAL_STAND_CHECKLIST.json).
