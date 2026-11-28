# Приложение A. Термины и инварианты

## Словарь

| Термин | Значение в BB-1 |
|---|---|
| Event | Логическое подписанное сообщение с устойчивым eventId |
| Envelope | API/SDK представление полей события, payload bytes и signature |
| eventId | EIP-712 signing digest; не txHash и не hash JSON |
| Lane | Domain/app/producer/epoch/stream; единственная область sequence порядка |
| Position | Lane плюс sequence; две подлинные версии означают equivocation |
| Topic/stream | Именованный поток приложения; не общий порядок всех producer |
| Batch | Канонический ABI пакет одного appId с одним или несколькими records |
| Blob frame | Длина batch+bytes+zero padding, уложенные в31байт каждого field element |
| Commitment | KZG обязательство над полным blob; не producer signature |
| Versioned hash | Ссылка transaction на commitment; не eventId |
| Publication/occurrence | Конкретный факт регистрации в block/tx/log; один event имеет несколько occurrences |
| Canonicality | Принадлежность принятой ветке цепи по trusted source |
| Finality | Подтвержденная граница chain history; отдельна от доступности payload |
| Availability | Возможность получить полные корректные bytes сейчас |
| Verification | Проверка crypto/domain/schema/authorization, отдельно от canonicality |
| Contiguous prefix | Непрерывная проверенная последовательность от1 без gap/conflict |
| Checkpoint | Producer-signed заявление о lastSequence/lastEventId; ограниченная полнота |
| Outbox | Устойчивая запись публикации, атомарная с producer business change |
| Inbox | Consumer ledger применения eventId, атомарный с локальным эффектом |
| ACK | Broker notification после consumer commit; сам по себе не доказывает effect |
| Lease/fence | Ограниченное во времени право DB обработки, не отзыв уже подписанного tx |
| Attempt family | Один nonce и immutable batch, несколько fee replacement hashes |
| UNKNOWN | Результат send неизвестен; не означает «не отправлено» |
| DLQ | Ошибка обработки после лимита попыток; cursor не продвигается |
| EDF | Выбор ближайшего deadline с учетом необходимых prefix |
| DRR | Weighted deficit round robin по marginal encoded bytes |
| Reserve | Резерв normal capacity либо monetary budget; виды явно различаются |
| Service debit | DRR обслуживание; не ETH расход |
| Actual cost | Итоговый canonical receipt cost; nonfinal наблюдение provisional |
| SLA/SLO | В ТЗ используется условная цель SLO, не договорная гарантия публичной сети |
| RPO/RTO | Допустимая потеря/время восстановления для конкретной модели отказа |
| P0/P1/P2 | MVP / обязательный полный R1 / будущая работа |
| M/G/T/REQ | Этап / приемочный gate / тесткейс / нормативное требование |

## Главные инварианты для code review

1. Нельзя изменить подписанное поле и сохранить eventId.
2. Нельзя считать successful Registry log проверенным сообщением без reader verification.
3. Нельзя переиспользовать sequence с другим digest, даже для retry или смены serviceClass.
4. Нельзя отбросить late predecessor по одному max-sequence watermark.
5. Нельзя публиковать другой immutable batch на неопределенном nonce.
6. Нельзя вернуть202 до durable commit или потерять signed raw tx после send.
7. Нельзя применить irreversible default effect до finalized/available/valid/authorized contiguous event.
8. Нельзя выполнить inbox, business change и cursor в независимых transactions и обещать local once-effect.
9. Нельзя пропустить DLQ/GAP/conflict ручным cursor advance в R1.
10. Нельзя использовать future fee trace для online policy либо скрывать rejected/pending cohort.
11. Нельзя выдавать retention сетевого узла за гарантированный собственный archive.
12. Нельзя считать отсутствие найденного аналога доказанным мировым приоритетом.

Это краткое review-напоминание. Точные требования и исключения находятся в нормативных главах; данное приложение не вводит дополнительный скрытый протокол.
