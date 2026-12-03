# Проверка редакции стендового ТЗ: 150 GB + 50 GB

Дата: 03.12.2026. Область: **DOCUMENT_REVIEW_ONLY**. Исходная ветка main: `f2eb0c2a807867663786fe0bf9620cea45bf8176`. Проверенный production runtime: `6860a92a04df66e1f6fd2d84a07254e29566ffbf`.

## Результат

По уточнению владельца подготовлено полное ТЗ версии 1.1 под 150000000000 bytes research/evidence и 50000000000 bytes environment. Оно включает последовательное выполнение, компактное полное lossless сохранение, точный автономный decoder, durable pause/reboot/resume, 26 точек отказа и весь исходный нормативный цикл. В checklist 43 задачи, все NOT_RUN.

Production runtime в этой задаче не менялся. LS-37–43 и будущий controller остаются требуемыми работами; полная вместимость не измерена, новая capability IMPLEMENTATION_REQUIRED. Ни настоящий полный G7, ни power-loss/150GB qualification этой документационной правкой не исполнялись. Повторять весь программный regression без изменения runtime не требовалось; сохранность исходников проверяется по прежнему manifest из 823 файлов.

## Почему возникли 10 TB

`campaign_plan.py` оценивает каждую группу как `ceil(expectedOffers * (2 * expectedPayloadBytes + 4096 + 2048 * policyCount)) + 1048576`. Сумма всех 5024 групп составляет 10181999243264 bytes; replay allowance 14156824576 bytes и safety 1073741824 bytes дают прежние 10197229809664 bytes preflight. Это analytic estimate, не измеренный объём или upper bound.

Текущий preflight суммирует все pending groups до применения `--max-runs`; такой флаг сам по себе не даёт запуск full plan в 150 GB. Cohort внутри группы уже shared, journals уже gzip. Поэтому новая спецификация требует storage/resume реализации, не замены одного числа.

## Независимый разбор и диагностические измерения

- [Storage audit](audit/storage-audit.md) объясняет estimator, текущий layout, legacy hashes и возможный lossless формат.
- [Resume audit](audit/resume-audit.md) сопоставляет terminal STOPPED с настоящей pause и содержит все durable boundaries.
- [Stand budget audit](audit/stand-budget-review.md) перечисляет infrastructure paths/peaks и зависимости.
- [Storage diagnostic](diagnostic/storage-diagnostic.json) и [скрипт измерения](diagnostic/measure_storage.py) проверяют маленькие исторические журналы. Production runs не запускались.

В диагностике обратимый словарь hex tokens уменьшил policy stream representation W4 с 22833579 до 5880142 bytes, W5 с 6991530 до 3709736 bytes. Полное восстановление исходного распакованного потока проверено. Это не законченный archival codec: нет полного container/index/decoder closure, не проверены old gzip container bytes, скрипт использует RAM для небольших входов. Эти коэффициенты не доказывают, что вся кампания помещается в 90/150 GB, и не используются как готовый capacity PASS.

## Проверки документа

Три независимых review проверяют storage semantics, pause/durability и полноту stage graph. Их исходные hashes, assertions и scope находятся в `checks/`. В ходе проверки исправлены: двойной учёт reserve, отсутствие явного WAL/FULL, default pause mismatch, пропущенные предшественники LS-43, прежний retry-incomplete вместо checkpoint, ранняя обязательность reviewer, порядок gas calibration, различие raw/gzip hashes и полный decoder ownership.

Интеграционная проверка документов охватывает:

1. Все 43 task IDs уникальны, statuses NOT_RUN; DAG ацикличен, LS-43 имеет 41 предшественника и предшествует LS-36.
2. Оба budget совпадают в ТЗ/checklist/profile/AGENTS; reserves входят в суммы, внешнего spill нет.
3. Новые команды явно planned; текущий runtime не объявлен поддерживающим новую capability.
4. Собрано полное ТЗ, ссылки/таблицы/fences/исходные REQ/T/BB сохранены; 314 требований, 137 канонических тестов, 97 backlog items, включая P2.
5. 11 frozen source checksums и все 823 runtime file hashes совпадают с исходными.
6. Git whitespace check и checksums поставки проходят.

Точные результаты сохраняются в [verification.json](verification.json); документный PASS не меняет status реальной стендовой qualification. Архив поставки отдельно проверяется по всем members/CRC/SHA256.
