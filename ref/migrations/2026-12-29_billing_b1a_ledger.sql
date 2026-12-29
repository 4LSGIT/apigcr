-- Billing B1a: the engine's first six tables and the triggers that keep money history fixed.
-- Applied by scripts/billingB1aSchema.js (read-only CHECK by default; --apply), on every tenant
-- through `node scripts/tenants.js migrate scripts/billingB1aSchema.js [--apply]`.
-- Design: ref/BILLING_DESIGN.md.
--
-- Statements are separated by a line holding exactly `-- ;;` (a trigger body holds `;`).
-- Money is an integer count of the currency's minor unit (cents for USD) beside a currency
-- code, on every money row. No table has a stored balance: a balance is a sum over billing_ledger.
-- sql_mode is not strict here, so what must never be stored is refused by CHECK constraints
-- and triggers (both are enforced in any mode); a value that is merely too long or malformed
-- is cut or coerced silently, and the code that writes validates before it writes.

CREATE TABLE IF NOT EXISTS billing_funds (
  fund_id       int unsigned NOT NULL AUTO_INCREMENT,
  code          varchar(40)  NOT NULL COMMENT 'Stable short name used by configuration and automations; unique',
  label         varchar(120) NOT NULL COMMENT 'What staff see',
  kind          varchar(20)  NOT NULL COMMENT 'operating | trust | other (CHECK). trust: money in it is the client''s until it is applied. Cannot change once a payment or ledger entry names the fund (trigger)',
  legal_entity  varchar(160) DEFAULT NULL COMMENT 'The legal owner of the destination account when it is not the firm itself',
  currency      char(3)      NOT NULL COMMENT 'ISO 4217 code of the account, upper case (CHECK). Cannot change once the fund is used (trigger)',
  attributes    json         DEFAULT NULL COMMENT 'Tenant- and driver-defined facts about the destination (a processor account id, an imported system''s id)',
  active        tinyint(1)   NOT NULL DEFAULT 1,
  created_at    datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (fund_id),
  UNIQUE KEY uk_billing_funds_code (code),
  CONSTRAINT ck_billing_funds_code CHECK (code <> ''),
  CONSTRAINT ck_billing_funds_kind CHECK (CAST(kind AS BINARY) IN ('operating', 'trust', 'other')),
  CONSTRAINT ck_billing_funds_currency CHECK (REGEXP_LIKE(currency, '^[A-Z]{3}$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Where money lands: the firm''s own record of a destination account. Named on every payment; there is no default fund'
-- ;;
CREATE TABLE IF NOT EXISTS billing_items (
  item_id               int unsigned NOT NULL AUTO_INCREMENT,
  code                  varchar(60)  NOT NULL COMMENT 'Stable short name; unique',
  label                 varchar(160) NOT NULL,
  kind                  varchar(20)  NOT NULL COMMENT 'service | expense | fee | adjustment | tax (CHECK); copied to a charge made from the item',
  pricing               varchar(20)  NOT NULL COMMENT 'flat | hourly | unit (CHECK)',
  default_amount_minor  bigint       DEFAULT NULL COMMENT 'Default price in minor units: the whole amount for flat, the rate per hour or per unit otherwise. NULL = entered each time',
  currency              char(3)      NOT NULL,
  default_fund_id       int unsigned DEFAULT NULL COMMENT 'billing_funds.fund_id a payment for this item is expected to land in; a suggestion, never applied silently',
  attributes            json         DEFAULT NULL COMMENT 'Tenant-defined facts the tenant''s rules read (for a bankruptcy firm, whether a fee is pre- or post-petition). The engine gives them no meaning',
  active                tinyint(1)   NOT NULL DEFAULT 1,
  created_at            datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (item_id),
  UNIQUE KEY uk_billing_items_code (code),
  KEY ix_billing_items_fund (default_fund_id),
  CONSTRAINT fk_billing_items_fund FOREIGN KEY (default_fund_id) REFERENCES billing_funds (fund_id),
  CONSTRAINT ck_billing_items_code CHECK (code <> ''),
  CONSTRAINT ck_billing_items_kind CHECK (CAST(kind AS BINARY) IN ('service', 'expense', 'fee', 'adjustment', 'tax')),
  CONSTRAINT ck_billing_items_pricing CHECK (CAST(pricing AS BINARY) IN ('flat', 'hourly', 'unit')),
  CONSTRAINT ck_billing_items_currency CHECK (REGEXP_LIKE(currency, '^[A-Z]{3}$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The catalog: what the firm sells or passes on. Data, never code: no fee name or amount lives in the application'
-- ;;
CREATE TABLE IF NOT EXISTS billing_invoices (
  invoice_id        bigint unsigned NOT NULL AUTO_INCREMENT,
  case_id           varchar(20)  DEFAULT NULL COMMENT 'cases.case_id (by convention, no FK); NULL for an invoice not tied to a case. The writer checks the case exists: a longer value would be cut to 20 characters silently',
  payer_contact_id  int unsigned NOT NULL COMMENT 'contacts.contact_id of who owes it (by convention, no FK); not always the client',
  number            varchar(40)  DEFAULT NULL COMMENT 'The number printed on the document; unique; NULL until issued',
  state             varchar(20)  NOT NULL COMMENT 'draft | issued | void (CHECK). Paid and overdue are derived from the ledger and due_date, never stored',
  issued_date       date         DEFAULT NULL,
  due_date          date         DEFAULT NULL,
  currency          char(3)      NOT NULL,
  attributes        json         DEFAULT NULL,
  source            varchar(30)  NOT NULL DEFAULT 'native' COMMENT 'native, or the driver that imported it (clio_mirror)',
  external_id       varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'The invoice''s id in the system named by source; makes an import repeatable. utf8mb4_bin: an opaque provider id whose case is meaningful, never a join key to core tables',
  external_rev      smallint unsigned NOT NULL DEFAULT 0 COMMENT 'Which import of that external id this row is. 0 first; a row that replaces a reversed or voided import of the same external id takes the next number',
  created_by        int          DEFAULT NULL COMMENT 'users.user; NULL = automation or import',
  created_at        datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (invoice_id),
  UNIQUE KEY uk_billing_invoices_ext (source, external_id, external_rev),
  UNIQUE KEY uk_billing_invoices_number (number),
  KEY ix_billing_invoices_case (case_id),
  KEY ix_billing_invoices_payer (payer_contact_id),
  CONSTRAINT ck_billing_invoices_payer CHECK (payer_contact_id > 0),
  CONSTRAINT ck_billing_invoices_case CHECK (case_id IS NULL OR case_id <> ''),
  CONSTRAINT ck_billing_invoices_state CHECK (CAST(state AS BINARY) IN ('draft', 'issued', 'void')),
  CONSTRAINT ck_billing_invoices_dates CHECK ((issued_date IS NULL OR issued_date >= '2000-01-01') AND (due_date IS NULL OR due_date >= '2000-01-01')),
  CONSTRAINT ck_billing_invoices_currency CHECK (REGEXP_LIKE(currency, '^[A-Z]{3}$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='A document that lists charges. It holds no amounts: its total and what is still due are sums over its charges and the ledger. A charge may be put on an invoice after it is posted'
-- ;;
CREATE TABLE IF NOT EXISTS billing_charges (
  charge_id          bigint unsigned NOT NULL AUTO_INCREMENT,
  case_id            varchar(20)   DEFAULT NULL COMMENT 'cases.case_id (by convention, no FK). The writer checks the case exists: a longer value would be cut to 20 characters silently',
  payer_contact_id   int unsigned  NOT NULL COMMENT 'contacts.contact_id of who owes it (by convention, no FK)',
  invoice_id         bigint unsigned DEFAULT NULL COMMENT 'The invoice it is on, if any. The one column that may change after posting',
  item_id            int unsigned  DEFAULT NULL COMMENT 'The catalog item it was made from, if any; kind, description and amount are copied here and do not follow later catalog edits',
  kind               varchar(20)   NOT NULL COMMENT 'service | expense | fee | adjustment | tax (CHECK). An adjustment may be negative (a discount line)',
  description        varchar(500)  NOT NULL DEFAULT '',
  quantity           decimal(12,4) NOT NULL DEFAULT 1.0000 COMMENT 'Units, or hours for a time entry',
  unit_amount_minor  bigint        DEFAULT NULL COMMENT 'Price per unit or per hour in minor units; NULL for a flat amount',
  amount_minor       bigint        NOT NULL COMMENT 'What is owed for this line in minor units, already rounded; posting writes exactly this to the ledger. Zero is allowed (a no-charge line) and then posting writes no ledger entry',
  currency           char(3)       NOT NULL,
  charge_date        date          NOT NULL COMMENT 'The date of the work or cost, firm-local',
  posted_at          datetime      DEFAULT NULL COMMENT 'UTC. NULL = a draft, not owed and freely editable. Once set the row is fixed (triggers), invoice_id excepted: a correction is a reversing ledger entry and a new charge',
  staff_user         int           DEFAULT NULL COMMENT 'users.user who did the work, for a time entry',
  duration_minutes   int           DEFAULT NULL COMMENT 'Minutes worked, for a time entry; quantity carries the billed hours',
  attributes         json          DEFAULT NULL COMMENT 'Copied from the item and added to by the tenant; what the tenant''s collection rules read',
  source            varchar(30)  NOT NULL DEFAULT 'native' COMMENT 'native, or the driver that imported it (clio_mirror)',
  external_id       varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'The charge''s id in the system named by source; makes an import repeatable. utf8mb4_bin: an opaque provider id whose case is meaningful, never a join key to core tables',
  external_rev      smallint unsigned NOT NULL DEFAULT 0 COMMENT 'Which import of that external id this row is. 0 first; a row that replaces a reversed or voided import of the same external id takes the next number',
  created_by        int          DEFAULT NULL COMMENT 'users.user; NULL = automation or import',
  created_at         datetime      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         datetime      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (charge_id),
  UNIQUE KEY uk_billing_charges_ext (source, external_id, external_rev),
  KEY ix_billing_charges_case (case_id),
  KEY ix_billing_charges_payer (payer_contact_id),
  KEY ix_billing_charges_invoice (invoice_id),
  KEY ix_billing_charges_item (item_id),
  CONSTRAINT fk_billing_charges_invoice FOREIGN KEY (invoice_id) REFERENCES billing_invoices (invoice_id),
  CONSTRAINT fk_billing_charges_item FOREIGN KEY (item_id) REFERENCES billing_items (item_id),
  CONSTRAINT ck_billing_charges_payer CHECK (payer_contact_id > 0),
  CONSTRAINT ck_billing_charges_case CHECK (case_id IS NULL OR case_id <> ''),
  CONSTRAINT ck_billing_charges_kind CHECK (CAST(kind AS BINARY) IN ('service', 'expense', 'fee', 'adjustment', 'tax')),
  CONSTRAINT ck_billing_charges_date CHECK (charge_date >= '2000-01-01'),
  CONSTRAINT ck_billing_charges_posted CHECK (posted_at IS NULL OR posted_at >= '2000-01-01'),
  CONSTRAINT ck_billing_charges_currency CHECK (REGEXP_LIKE(currency, '^[A-Z]{3}$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Something owed, or a draft of it. A charge is owed from the moment it is posted, which writes its billing_ledger entry in the same transaction'
-- ;;
CREATE TABLE IF NOT EXISTS billing_payments (
  payment_id          bigint unsigned NOT NULL AUTO_INCREMENT,
  kind                varchar(20)  NOT NULL DEFAULT 'payment' COMMENT 'payment | refund (CHECK). A refund is an attempt of its own, with its own key and status',
  refunds_payment_id  bigint unsigned DEFAULT NULL COMMENT 'The payment a refund gives back; set exactly when kind is refund (CHECK)',
  payer_contact_id    int unsigned NOT NULL COMMENT 'contacts.contact_id of who paid (by convention, no FK). Fixed once written (trigger)',
  case_id             varchar(20)  DEFAULT NULL COMMENT 'cases.case_id it was taken for, when known at the time (by convention, no FK)',
  fund_id             int unsigned NOT NULL COMMENT 'Where the money lands, or leaves from for a refund. Required: there is no default fund. Fixed once written (trigger)',
  amount_minor        bigint       NOT NULL COMMENT 'The attempt''s amount in minor units, always positive. Fixed once written (trigger): another amount is another attempt',
  currency            char(3)      NOT NULL COMMENT 'Fixed once written (trigger)',
  state               varchar(20)  NOT NULL COMMENT 'pending | succeeded | failed | refunded | disputed | voided (CHECK). The attempt''s status, which may change; its effect on what is owed is only ever a billing_ledger entry',
  driver              varchar(30)  NOT NULL COMMENT 'The driver that took or recorded it: manual, clio_mirror, test, a processor driver',
  method_kind         varchar(20)  DEFAULT NULL COMMENT 'card | bank | cash | check | transfer_app | other (app-validated)',
  method_brand        varchar(30)  DEFAULT NULL COMMENT 'Card brand or app name. Never a card number',
  method_last4        char(4)      DEFAULT NULL COMMENT 'Last four digits only, cut by the writer (a longer value would be cut to its FIRST four silently). A full card or account number, a CVV or an expiry is never stored in any column of any billing table',
  method_holder       varchar(160) DEFAULT NULL COMMENT 'Name on the method; differs from the payer for a third-party payment',
  received_at         datetime     DEFAULT NULL COMMENT 'UTC, when the money was confirmed or recorded',
  failure_category    varchar(40)  DEFAULT NULL COMMENT 'insufficient_funds | expired | refused | bank_return | other (app-validated), for a failed attempt',
  idempotency_key     varchar(64)  CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'This attempt''s own key, also sent to the processor; unique. utf8mb4_bin: an opaque token',
  attributes          json         DEFAULT NULL,
  source            varchar(30)  NOT NULL DEFAULT 'native' COMMENT 'native, or the driver that imported it (clio_mirror)',
  external_id       varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'The payment''s id in the system named by source; makes an import repeatable. utf8mb4_bin: an opaque provider id whose case is meaningful, never a join key to core tables',
  external_rev      smallint unsigned NOT NULL DEFAULT 0 COMMENT 'Which import of that external id this row is. 0 first; a row that replaces a reversed or voided import of the same external id takes the next number',
  created_by        int          DEFAULT NULL COMMENT 'users.user; NULL = automation or import',
  created_at          datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (payment_id),
  UNIQUE KEY uk_billing_payments_ext (source, external_id, external_rev),
  UNIQUE KEY uk_billing_payments_idem (idempotency_key),
  KEY ix_billing_payments_payer (payer_contact_id),
  KEY ix_billing_payments_case (case_id),
  KEY ix_billing_payments_fund (fund_id),
  KEY ix_billing_payments_refunds (refunds_payment_id),
  CONSTRAINT fk_billing_payments_fund FOREIGN KEY (fund_id) REFERENCES billing_funds (fund_id),
  CONSTRAINT fk_billing_payments_refunds FOREIGN KEY (refunds_payment_id) REFERENCES billing_payments (payment_id),
  CONSTRAINT ck_billing_payments_amount CHECK (amount_minor > 0),
  CONSTRAINT ck_billing_payments_payer CHECK (payer_contact_id > 0),
  CONSTRAINT ck_billing_payments_case CHECK (case_id IS NULL OR case_id <> ''),
  CONSTRAINT ck_billing_payments_kind CHECK (CAST(kind AS BINARY) IN ('payment', 'refund')),
  CONSTRAINT ck_billing_payments_refund CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL)),
  CONSTRAINT ck_billing_payments_state CHECK (CAST(state AS BINARY) IN ('pending', 'succeeded', 'failed', 'refunded', 'disputed', 'voided')),
  CONSTRAINT ck_billing_payments_driver CHECK (driver <> ''),
  CONSTRAINT ck_billing_payments_received CHECK (received_at IS NULL OR received_at >= '2000-01-01'),
  CONSTRAINT ck_billing_payments_currency CHECK (REGEXP_LIKE(currency, '^[A-Z]{3}$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='One row per attempt to take, record or give back money. Its status changes; the money it moved is in billing_ledger'
-- ;;
CREATE TABLE IF NOT EXISTS billing_ledger (
  entry_id           bigint unsigned NOT NULL AUTO_INCREMENT,
  entry_type         varchar(30)  NOT NULL COMMENT 'charge | payment | refund | chargeback | credit | writeoff | transfer | reversal, lower case (CHECK). Each type has its sign and account (CHECKs): credit and writeoff lower the receivable; refund and chargeback name their payment and fund and raise the receivable or lower what is held',
  account            varchar(20)  NOT NULL COMMENT 'receivable | held (CHECK). receivable: what is owed to the firm. held: money received and not yet applied to anything owed (a deposit, trust money, an overpayment); it is still the payer''s. What a case owes is the sum of its receivable entries only',
  payer_contact_id   int unsigned NOT NULL COMMENT 'contacts.contact_id whose balance this changes (by convention, no FK)',
  case_id            varchar(20)  DEFAULT NULL COMMENT 'cases.case_id whose balance this changes (by convention, no FK); NULL = for the payer and no one case. The writer checks the case exists: a longer value would be cut to 20 characters silently, for good',
  invoice_id         bigint unsigned DEFAULT NULL COMMENT 'The invoice it was applied to, when the application named one',
  charge_id          bigint unsigned DEFAULT NULL COMMENT 'The charge it posts, or the charge a payment was applied to when the application named one. NULL on a receivable payment = applied to the case by the tenant''s allocation order',
  posts_charge_id    bigint unsigned DEFAULT NULL COMMENT 'Set, equal to charge_id, on the one entry that posts a charge (type charge, or credit for a negative line). Unique: a charge is posted once',
  payment_id         bigint unsigned DEFAULT NULL COMMENT 'The attempt that moved the money; required on a payment entry',
  fund_id            int unsigned DEFAULT NULL COMMENT 'The fund the money is in; required on a payment entry and on every held entry',
  amount_minor       bigint       NOT NULL COMMENT 'Signed, in minor units, never zero. On receivable: positive raises what is owed to the firm, negative lowers it. On held: positive raises the money held for the payer',
  currency           char(3)      NOT NULL COMMENT 'Sums are taken per currency',
  effective_date     date         NOT NULL COMMENT 'The firm-local date the entry counts from',
  reverses_entry_id  bigint unsigned DEFAULT NULL COMMENT 'Set exactly on a reversal: the entry it undoes. The reversal has the opposite amount and the same account, payer, case, fund, charge, invoice, payment and currency (trigger); an entry is reversed at most once (unique) and a reversal is not reversed',
  group_key          varchar(64)  CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'Entries written as one operation share it: the two legs of a transfer, held money applied to a charge, one import run. It is how an operation is found and undone whole. utf8mb4_bin: an opaque token',
  memo               varchar(500) DEFAULT NULL,
  attributes         json         DEFAULT NULL,
  source            varchar(30)  NOT NULL DEFAULT 'native' COMMENT 'native, or the driver that imported it (clio_mirror)',
  external_id       varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'The entry''s id in the system named by source; makes an import repeatable. utf8mb4_bin: an opaque provider id whose case is meaningful, never a join key to core tables',
  external_rev      smallint unsigned NOT NULL DEFAULT 0 COMMENT 'Which import of that external id this row is. 0 first; a row that replaces a reversed or voided import of the same external id takes the next number',
  created_by        int          DEFAULT NULL COMMENT 'users.user; NULL = automation or import',
  created_at         datetime(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT 'UTC',
  PRIMARY KEY (entry_id),
  UNIQUE KEY uk_billing_ledger_ext (source, external_id, external_rev),
  UNIQUE KEY uk_billing_ledger_reverses (reverses_entry_id),
  UNIQUE KEY uk_billing_ledger_posts (posts_charge_id),
  KEY ix_billing_ledger_case (case_id, account),
  KEY ix_billing_ledger_payer (payer_contact_id, account),
  KEY ix_billing_ledger_invoice (invoice_id),
  KEY ix_billing_ledger_charge (charge_id),
  KEY ix_billing_ledger_payment (payment_id),
  KEY ix_billing_ledger_fund (fund_id),
  KEY ix_billing_ledger_group (group_key),
  CONSTRAINT fk_billing_ledger_invoice FOREIGN KEY (invoice_id) REFERENCES billing_invoices (invoice_id),
  CONSTRAINT fk_billing_ledger_charge FOREIGN KEY (charge_id) REFERENCES billing_charges (charge_id),
  CONSTRAINT fk_billing_ledger_payment FOREIGN KEY (payment_id) REFERENCES billing_payments (payment_id),
  CONSTRAINT fk_billing_ledger_fund FOREIGN KEY (fund_id) REFERENCES billing_funds (fund_id),
  CONSTRAINT fk_billing_ledger_reverses FOREIGN KEY (reverses_entry_id) REFERENCES billing_ledger (entry_id),
  CONSTRAINT ck_billing_ledger_amount CHECK (amount_minor <> 0),
  CONSTRAINT ck_billing_ledger_type CHECK (CAST(entry_type AS BINARY) IN ('charge', 'payment', 'refund', 'chargeback', 'credit', 'writeoff', 'transfer', 'reversal')),
  CONSTRAINT ck_billing_ledger_account CHECK (CAST(account AS BINARY) IN ('receivable', 'held')),
  CONSTRAINT ck_billing_ledger_payer CHECK (payer_contact_id > 0),
  CONSTRAINT ck_billing_ledger_case CHECK (case_id IS NULL OR case_id <> ''),
  CONSTRAINT ck_billing_ledger_date CHECK (effective_date >= '2000-01-01'),
  CONSTRAINT ck_billing_ledger_charge CHECK (entry_type <> 'charge' OR (amount_minor > 0 AND account = 'receivable' AND posts_charge_id IS NOT NULL)),
  CONSTRAINT ck_billing_ledger_posts CHECK (posts_charge_id IS NULL OR (posts_charge_id = charge_id AND account = 'receivable' AND entry_type IN ('charge', 'credit'))),
  CONSTRAINT ck_billing_ledger_payment CHECK (entry_type <> 'payment' OR (payment_id IS NOT NULL AND fund_id IS NOT NULL AND ((account = 'receivable' AND amount_minor < 0) OR (account = 'held' AND amount_minor > 0)))),
  CONSTRAINT ck_billing_ledger_credit CHECK (entry_type NOT IN ('credit', 'writeoff') OR (account = 'receivable' AND amount_minor < 0)),
  CONSTRAINT ck_billing_ledger_refund CHECK (entry_type NOT IN ('refund', 'chargeback') OR (payment_id IS NOT NULL AND fund_id IS NOT NULL AND ((account = 'receivable' AND amount_minor > 0) OR (account = 'held' AND amount_minor < 0)))),
  CONSTRAINT ck_billing_ledger_held CHECK (account <> 'held' OR fund_id IS NOT NULL),
  CONSTRAINT ck_billing_ledger_reversal CHECK ((entry_type = 'reversal') = (reverses_entry_id IS NOT NULL)),
  CONSTRAINT ck_billing_ledger_currency CHECK (REGEXP_LIKE(currency, '^[A-Z]{3}$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The only source of what is owed and what is held. Append-only: triggers refuse UPDATE and DELETE, and a correction is a new entry naming the one it reverses. TRUNCATE and DROP bypass triggers and are never run on it'
-- ;;
CREATE TRIGGER billing_ledger_no_update BEFORE UPDATE ON billing_ledger FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'billing_ledger is append-only: write a reversing entry';
END
-- ;;
CREATE TRIGGER billing_ledger_no_delete BEFORE DELETE ON billing_ledger FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'billing_ledger is append-only: write a reversing entry';
END
-- ;;
CREATE TRIGGER billing_ledger_reversal_insert BEFORE INSERT ON billing_ledger FOR EACH ROW
BEGIN
  DECLARE n INT DEFAULT 0;
  IF NEW.reverses_entry_id IS NOT NULL THEN
    SELECT COUNT(*) INTO n FROM billing_ledger
     WHERE entry_id = NEW.reverses_entry_id
       AND entry_type <> 'reversal'
       AND amount_minor = -NEW.amount_minor
       AND account = NEW.account
       AND currency = NEW.currency
       AND payer_contact_id = NEW.payer_contact_id
       AND case_id <=> NEW.case_id
       AND fund_id <=> NEW.fund_id
       AND charge_id <=> NEW.charge_id
       AND invoice_id <=> NEW.invoice_id
       AND payment_id <=> NEW.payment_id;
    IF n = 0 THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a reversal names an existing entry that is not a reversal, with the opposite amount and the same account, payer, case, fund, charge, invoice, payment and currency';
    END IF;
  END IF;
END
-- ;;
CREATE TRIGGER billing_charges_posted_no_update BEFORE UPDATE ON billing_charges FOR EACH ROW
BEGIN
  IF OLD.posted_at IS NOT NULL AND NOT (
        NEW.charge_id = OLD.charge_id
    AND CAST(NEW.case_id AS BINARY) <=> CAST(OLD.case_id AS BINARY)
    AND NEW.payer_contact_id = OLD.payer_contact_id
    AND NEW.item_id <=> OLD.item_id
    AND CAST(NEW.kind AS BINARY) = CAST(OLD.kind AS BINARY)
    AND CAST(NEW.description AS BINARY) <=> CAST(OLD.description AS BINARY)
    AND NEW.quantity = OLD.quantity
    AND NEW.unit_amount_minor <=> OLD.unit_amount_minor
    AND NEW.amount_minor = OLD.amount_minor
    AND CAST(NEW.currency AS BINARY) = CAST(OLD.currency AS BINARY)
    AND NEW.charge_date = OLD.charge_date
    AND NEW.posted_at <=> OLD.posted_at
    AND NEW.staff_user <=> OLD.staff_user
    AND NEW.duration_minutes <=> OLD.duration_minutes
    AND NEW.attributes <=> OLD.attributes
    AND CAST(NEW.source AS BINARY) = CAST(OLD.source AS BINARY)
    AND NEW.external_id <=> OLD.external_id
    AND NEW.external_rev = OLD.external_rev
    AND NEW.created_by <=> OLD.created_by
    AND NEW.created_at = OLD.created_at
  ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a posted charge is fixed (only its invoice may change): reverse it in billing_ledger';
  END IF;
END
-- ;;
CREATE TRIGGER billing_charges_posted_no_delete BEFORE DELETE ON billing_charges FOR EACH ROW
BEGIN
  IF OLD.posted_at IS NOT NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a posted charge is fixed: reverse it in billing_ledger';
  END IF;
END
-- ;;
CREATE TRIGGER billing_payments_fixed_update BEFORE UPDATE ON billing_payments FOR EACH ROW
BEGIN
  IF NOT (NEW.payment_id = OLD.payment_id AND CAST(NEW.kind AS BINARY) = CAST(OLD.kind AS BINARY) AND NEW.refunds_payment_id <=> OLD.refunds_payment_id
      AND NEW.payer_contact_id = OLD.payer_contact_id AND NEW.fund_id = OLD.fund_id
      AND NEW.amount_minor = OLD.amount_minor AND CAST(NEW.currency AS BINARY) = CAST(OLD.currency AS BINARY)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a payment attempt keeps its kind, payer, fund, amount and currency: record another attempt';
  END IF;
END
-- ;;
CREATE TRIGGER billing_funds_used_update BEFORE UPDATE ON billing_funds FOR EACH ROW
BEGIN
  IF NOT (NEW.fund_id = OLD.fund_id AND CAST(NEW.kind AS BINARY) = CAST(OLD.kind AS BINARY) AND CAST(NEW.currency AS BINARY) = CAST(OLD.currency AS BINARY))
     AND (EXISTS (SELECT 1 FROM billing_payments WHERE fund_id = OLD.fund_id)
       OR EXISTS (SELECT 1 FROM billing_ledger WHERE fund_id = OLD.fund_id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a fund that holds money history keeps its kind and currency';
  END IF;
END
