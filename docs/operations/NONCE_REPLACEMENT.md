# Проверка nonce и замена комиссии — RB-02

Реализованные команды работают через текущую сессию BFF, PostgreSQL-журнал publisher и обычный sender worker. План не подписывает транзакцию. Выполнение плана создаёт очередное поколение существующей nonce family со статусом `PREPARED`; обычный worker затем подписывает и отправляет его. Успешный результат операторской команды **не означает включение в блок или финальность**.

## Предварительные условия

Нужны работающий BFF, publisher API и sender worker, роль `owner` либо `operator`, доступ к приложению и scope `operations:read`. Сессия хранится в указанном `BB_OPS_SESSION_FILE` обычном файле владельца с правами `0600`; origin сессии должен совпадать с `BB_PUBLIC_ORIGIN`. Служебный credential BFF не заменяет текущую проверку пользователя. Для mutation BFF проверяет origin и CSRF, а publisher повторно проверяет действующие полномочия через control DB.

Профиль должен содержать проверяемую цепь `local-electra` или `testnet-electra`, закреплённый deployment manifest и файлы адресов EL/CL. Проверяются chainId, genesis, deployment block, code hash контракта и согласованность текущего Electra-блока EL/CL. В режиме fixture команда проверки nonce явно возвращает `PARTIAL / NOT_CONFIGURED`: chain nonce не заменяется нулём.

## 1. Проверить сохранённые обязательства и наблюдения цепи

```bash
pnpm ops -- nonce inspect --publisher '<payerAddress>' --json
pnpm ops -- attempts inspect --id '<attemptId>' --json
```

Проверка nonce читает согласованный снимок PostgreSQL: исходный nonce, следующий незарезервированный nonce, блокировку аккаунта, последние поколения активных семейств и бюджет. Отдельно получает canonical/pending nonce, баланс и свежий заголовок EL. Данные этих двух источников не подменяют друг друга.

В ответ входит максимум 50 семейств текущего приложения. `hasMore=true` запрещает считать такой список полным. Флаг `otherContextActiveFamilies` сообщает о незавершённых обязательствах того же EOA в другом контексте, не раскрывая их идентификаторы. Противоречащий сохранённому диапазону canonical nonce возвращает `NONCE_RECONCILIATION_REQUIRED`; автоматического присваивания `next_nonce = latest` нет.

Исходная попытка должна быть `SUBMITTED`, её family — `OPEN`. Для `UNKNOWN` сначала выполняется RB-01. У замены остаются прежние sender, chainId, nonce, recipient, value, gasLimit, calldata, blob, batch и события. Более ранняя unresolved family того же EOA блокирует подготовку.

## 2. Сохранить проверяемый план

```bash
pnpm ops -- attempts replacement-plan \
  --id '<attemptId>' --dry-run --reason '<incidentId>'
```

Команда проверяет hash и revision исходной попытки, действующую версию финансовой политики и revision денежного ledger. Quote привязан к номеру и hash canonical head. План истекает через пять минут; при исполнении дополнительно действует более строгая проверка свежести — не более двух новых heads и сохранение исходного canonical hash.

Расчёт использует целые wei. Предложенный tip и fee caps повышаются как минимум на 100%; нулевое старое значение повышается до 1 wei. Execution cap также покрывает `2 × baseFee + tip`; blob cap — `2 × nextBlobBaseFee`. Для calldata blob fee остаётся нулевой. `bumpBasisPoints=10000` означает **прибавку 100%**, то есть удвоение, а не итоговое значение 100% от старой комиссии.

Автоматический расчёт ограничен клиентом Geth и использует консервативное повышение для его стандартной blob-pool policy. [Официальная справка Geth](https://geth.ethereum.org/docs/fundamentals/command-line-options) описывает стандартные `blobpool.pricebump=100` и `txpool.pricebump=10`. JSON-RPC `web3_clientVersion` не раскрывает нестандартные настройки txpool: владелец узла должен сопоставить их с конфигурацией развёртывания. Этот расчёт не гарантирует принятие транзакции произвольно перенастроенным узлом и не обещает включение в блок. Другой тип клиента возвращает `REPLACEMENT_CLIENT_POLICY_UNQUALIFIED`.

Проверяются одновременно действующие и deployment fee/gas caps, баланс, свободный общий бюджет и новое полное upper reservation. В PostgreSQL резервируется только разница с предыдущим поколением; повторного резервирования всего batch либо второго service credit нет. Команда не увеличивает бюджет или policy автоматически. Непроходящий план сохраняет явный `blocker`, завершается кодом 5 и не может быть применён.

Файл плана сохраняется в закрытом каталоге `BB_OPS_STATE_DIR` либо штатном каталоге оператора. SHA-256 связывает весь документ с actor, origin, приложением, профилем и неизменяемым предложением. При чтении проверяются права, отсутствие symlink и digest. Повторное создание плана — новая quote и новый planId; для повтора уже отправленной команды используется исходный planId.

## 3. Применить тот же план

```bash
pnpm ops -- attempts replacement-apply \
  --plan '<planId>' --apply \
  --expected-revision '<sourceAttemptRevision>' --reason '<incidentId>'
```

`--expected-revision` и причина должны совпасть с планом. Команда строит стабильный UUIDv8 idempotency key из канонически упорядоченного JSON, поэтому порядок полей не меняет идентичность команды. Тот же actor, plan и параметры возвращают ту же operation receipt, в том числе после потери HTTP-ответа.

Для отдельного ожидания результата:

```bash
pnpm ops -- attempts replacement-apply \
  --plan '<planId>' --apply --no-wait \
  --expected-revision '<sourceAttemptRevision>' --reason '<incidentId>'
pnpm ops -- operation get --id '<operationId>' --json
```

`--no-wait` при `PENDING` возвращает код 7 и operationId. Он не объявляет отказ или успех отправки. Без него CLI ждёт до 310 секунд; неопределённый исход также возвращает код 7. Повторять нужно исходную команду, а не менять nonce или создавать новую публикацию.

Worker повторно проверяет deployment, quote, chain-наблюдение всех подписанных поколений и исходную revision. Подготовка выполняется под lease/fencing аккаунта и транзакционными блокировками. Если исходная транзакция уже включилась, исчезла из наблюдаемого pending pool, изменилась политика, бюджет либо revision, новая signed transaction не создаётся. SQL-ошибка, потеря lease или неопределённый commit не маскируются как подтверждённый бизнес-отказ.

Новый attempt, delta денежного ledger и завершение операторской receipt фиксируются одной PostgreSQL-транзакцией. После успешного commit повтор не создаёт следующее поколение. История исходных signed bytes и hash сохраняется. Готовность `PREPARED` далее проверяется через обычную карточку attempt; canonical receipt, reorg и finality обрабатываются штатным reconciler.

## API и доступ

| BFF | Назначение |
|---|---|
| `GET /bff/v1/senders/:payer/nonce` | Согласованный снимок сохранённых nonce families и бюджета |
| `POST /bff/v1/attempts/:id/replacements` | Авторизованная постановка immutable replacement intent |
| `GET /bff/v1/attempts/replacements/:id` | Текущая receipt с `PENDING`, `FAILED` либо `SUCCEEDED / PREPARED` |

Внутренний publisher API использует `/v1/control/nonce`, `/v1/control/attempts/:id/replacements` и `/v1/control/replacements/:id`. Прямой доступ требует отдельного service credential и действующей пользовательской сессии. Machine API key с `config:read` не получает право замены. Запросы и ответы проверяются схемами `@blobbus/config/publisher-replacement`; SDK проверяет привязку receipt к исходной попытке и plan digest. Чтение чувствительных представлений помечено `Cache-Control: no-store`.

## Проверка реализации

```bash
pnpm test:replacement
```

Сценарий использует настоящие PostgreSQL/SCRAM, BFF, SDK, текущую сессию, CLI, worker и KZG/подписание blob-транзакции. Он проверяет конкурентные повторы, stale revision, истечение и подмену плана, несовпадение причины, fee/balance/budget limits, paused dispatch, смену наблюдаемой chain state, отзыв пользователя и сохранение immutable полей двух подписанных поколений. EL/CL здесь — явно обозначенный HTTP fixture. Это регрессионное доказательство реализации, а не результат живой Ethereum-квалификации.
