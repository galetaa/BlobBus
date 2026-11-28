# Сквозной сценарий A2 и повтор восстановления

28 ноября 2026 года в приватной сети Electra три demo-producer identity провели по десять подписанных событий в каждой из двух lane. Все 60 команд прошли через SQLite outbox, HTTP admission и одну финализированную blob-транзакцию. Пакет BB-1 занял 41 888 байт. Reader из нового PostgreSQL получил blob размером 131 072 байта и проверил KZG, подписи, схемы и финальность. Consumer получал события через HTTP отдельными процессами с собственной SQLite. [Publisher](a2-publisher-electra.json) · [Извлечение и применение](a2-consumer-electra.json)

| Проверка | Измеренный результат |
|---|---|
| Registry и стоимость | Chain 4311928, блок 14, один успешный receipt, 30 176 136 016 358 wei. Итоговый расход равен сумме расходов по финальным receipt. |
| Применение | 60 уникальных eventId, 60 локальных commitId, 6 курсоров на sequence 10. В бизнес-проекции 18 заданий COMPLETED и 6 CREATED. Завершённые задания учли 18 единиц работы. |
| Потеря ACK | Proxy удалил первый HTTP-ответ уже после фиксации ACK в reader. Следующий процесс получил прежнюю квитанцию. В каждом прогоне работали 10 последовательно запускаемых процессов consumer. |
| Повтор восстановления | Использованы новая reader DB, новая subscription и пустая локальная SQLite. По всем 60 позициям совпали lane, sequence, eventId, транзакция, блок и record index. Совпали шесть голов lane и SHA-256 бизнес-проекции. [Первое восстановление](a2-first-restore-electra.json) |
| Ограничение полномочий | Reader runtime не имел доступа к таблицам publisher. Consumer работал с manifest, HTTP-credential и локальной SQLite. Сервер проверял scoped grants подписки. |

SHA-256 бизнес-проекции в обоих прогонах равен `5ef09ee7a4363198b05051ab3b4e4a16540bcc48132212771939396ef973b73c`. Полученные состояния и значения полей проверялись независимо построенной ожидаемой таблицей. Для сравнения сохранённых артефактов из корня запустите команду ниже. [Эталон](../../fixtures/gpu-acceptance/expected.json) · [Полный повтор с собственной сетью](../../apps/demo-consumer/README.md)

```sh
node apps/reader/test/compare-a2.mjs infra/evidence/a2-publisher-electra.json infra/evidence/a2-consumer-electra.json infra/evidence/a2-first-restore-electra.json
```

## Отказные сценарии и checkpoint

В тесте с SIGKILL после записи задания и до COMMIT SQLite откатила inbox, бизнес-изменение, курсор и намерение ACK. SIGKILL после COMMIT сохранил все четыре. При повторной выдаче новой lease consumer подтвердил ранее зафиксированный localCommitId. Также проверены stale token, подмена позиции в ACK-ответе, неверная подпись, gap, подписанный конфликт и rollback недопустимого бизнес-перехода. Это проверки BB-038/039, REQ-REL-008, REQ-DATA-017 и REQ-SDK-017. [Исполняемые проверки](../../apps/demo-consumer/test/consumer.test.mjs)

Для BB-040 исправлены сигнатура Registry event и позиция appId в фильтре логов. На PostgreSQL с управляемыми EL-ответами проверены пустой checkpoint, поздний предшественник, совместимое старое утверждение, неразрешённая identity, сохранение подлинного противоречия после orphan и миграция индекса. ABI reader сверена со скомпилированным Solidity. В сетевой прогон A2 публикация producer-signed checkpoint не входила. Для A8 по архиву и checkpoint требуются отдельные измерения. Позже A3 с повторной отправкой через второго publisher был выполнен на новом devnet. [Отчёт A3](a3-calldata.md) [Тест reader](../../apps/reader/test/checkpoints.test.mjs)

## Воспроизводимость

Код consumer и тестовых векторов зафиксирован в `8c4f729`, проверка checkpoint в `5f28cd9`, сверка выходных JSON в `eaeb5e9`. На Linux с Node 22.21.1, pnpm 10.18.3 и PostgreSQL 17.12 чистая распаковка `5f28cd9` прошла frozen install, lint, typecheck, build, test:unit, test:integration, test:contracts и protocol:vectors. Выполнены 25 модульных, 13 интеграционных и 6 Solidity-тестов. Повторная генерация офлайн-векторов дала исходные SHA-256 всех трёх JSON.
