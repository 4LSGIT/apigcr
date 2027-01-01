# Routes

_Generated 2027-01-01T03:36:14.302Z_  
_959 routes total — DELETE: 75, GET: 399, PATCH: 61, POST: 377, PUT: 45, _ALL: 2_

## Global middleware chain

1. `query`
2. `expressInit`

## /.well-known

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/.well-known/oauth-authorization-server` | — | — |
| GET | `/.well-known/oauth-protected-resource` | — | `protectedResource` |
| GET | `/.well-known/oauth-protected-resource/mcp` | — | `protectedResource` |

## /_aitest

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/_aitest` | `gate` | — |
| GET | `/_aitest/file` | `gate` | — |

## /admin

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/admin/api-tester/history` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/admin/api-tester/saved` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/api-tester/saved` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| DELETE | `/admin/api-tester/saved/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/admin/api-tester/saved/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PUT | `/admin/api-tester/saved/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/api-tester/saved/:id/run` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/api-tester/send-request` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/db/batch` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/db/query` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/admin/db/saved-queries` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/db/saved-queries` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| DELETE | `/admin/db/saved-queries/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PUT | `/admin/db/saved-queries/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/admin/db/schema` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/admin/db/schema.sql` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/db/schema/save-to-ref` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/elevate` | `jwtOrApiKey`, `superuserCheck`, `rateLimitMiddleware` | — |
| GET | `/admin/system-alerts` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/system-alerts/:id/send-to-operator` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/system-alerts/ack` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/system-alerts/reopen` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/admin/system-alerts/resolve` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |

## /api

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/api` | — | — |
| GET | `/api/admin/platform/tenants` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/admin/platform/tenants/:slug` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/admin/scratch` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| DELETE | `/api/admin/scratch/:ns/:k` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/admin/scratch/:ns/:k` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/admin/users` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/admin/users` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PATCH | `/api/admin/users/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/admin/users/:id/disable` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/admin/users/:id/enable` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/admin/users/:id/set-password` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/ai-inbox` | `staffAuth` | — |
| POST | `/api/ai-inbox/flag` | `staffAuth` | — |
| GET | `/api/ai-inbox/new` | `staffAuth` | — |
| POST | `/api/ai-inbox/noticed` | `staffAuth` | — |
| POST | `/api/ai/file` | `jwtOrApiKey`, `uploadSingle` | — |
| POST | `/api/alert/it` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| GET | `/api/api-keys` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/api-keys` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PATCH | `/api/api-keys/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/api-keys/:id/expiry` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/api-keys/:id/log` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/api-keys/:id/revoke` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/api-keys/internal/log` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/api-keys/rejected` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/api-keys/rotate-internal` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/app-settings` | `jwtOrApiKey` | — |
| POST | `/api/app-settings` | `staffAuth` | — |
| PUT | `/api/app-settings/:key` | `perKeyGate` | — |
| GET | `/api/app-settings/:key/history` | `perKeyGate` | — |
| POST | `/api/app-settings/:key/restore` | `perKeyGate` | — |
| GET | `/api/appts` | `jwtOrApiKey` | — |
| POST | `/api/appts` | `jwtOrApiKey` | — |
| GET | `/api/appts/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/appts/:id` | `jwtOrApiKey` | — |
| POST | `/api/appts/:id/attended` | `jwtOrApiKey` | — |
| POST | `/api/appts/:id/no-show` | `jwtOrApiKey` | — |
| POST | `/api/appts/cancel` | `jwtOrApiKey` | — |
| POST | `/api/appts/reschedule` | `jwtOrApiKey` | — |
| GET | `/api/assets` | `jwtOrApiKey` | — |
| POST | `/api/assets` | `jwtOrApiKey` | — |
| DELETE | `/api/assets/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/assets/:id` | `jwtOrApiKey` | — |
| GET | `/api/assets/collections` | `jwtOrApiKey` | — |
| POST | `/api/auth/change-password` | `jwtOrApiKey` | — |
| GET | `/api/auth/recovery-email` | `staffAuth` | — |
| POST | `/api/auth/recovery-email` | `staffAuth` | — |
| POST | `/api/auth/recovery-email/confirm` | `staffAuth` | — |
| POST | `/api/auth/update-profile` | `jwtOrApiKey` | — |
| GET | `/api/availability` | `jwtOrApiKey` | — |
| GET | `/api/availability-blocks` | `jwtOrApiKey` | — |
| POST | `/api/availability-blocks` | `jwtOrApiKey` | — |
| DELETE | `/api/availability-blocks/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/availability-blocks/:id` | `jwtOrApiKey` | — |
| GET | `/api/billing/receivables` | `jwtOrApiKey` | — |
| POST | `/api/book/:slug` | — | — |
| GET | `/api/book/:slug/calendar.ics` | — | — |
| GET | `/api/book/:slug/config` | — | — |
| GET | `/api/book/:slug/contact` | — | — |
| GET | `/api/book/:slug/slots` | — | — |
| POST | `/api/book/:slug/visit` | — | — |
| GET | `/api/booking-views` | `jwtOrApiKey` | — |
| POST | `/api/booking-views` | `jwtOrApiKey` | — |
| DELETE | `/api/booking-views/:id` | `jwtOrApiKey` | — |
| GET | `/api/booking-views/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/booking-views/:id` | `jwtOrApiKey` | — |
| GET | `/api/booking-views/providers` | `jwtOrApiKey` | — |
| GET | `/api/booking-views/stats` | `jwtOrApiKey` | — |
| GET | `/api/brands` | `staffAuth` | — |
| POST | `/api/brands` | `staffAuth` | — |
| GET | `/api/brands/:id` | `staffAuth` | — |
| PATCH | `/api/brands/:id` | `staffAuth` | — |
| GET | `/api/calendar-feed` | `jwtOrApiKey` | — |
| GET | `/api/calendar-range` | `jwtOrApiKey` | — |
| GET | `/api/calendar-types` | `jwtOrApiKey` | — |
| GET | `/api/calendar-types-admin` | `jwtOrApiKey` | — |
| POST | `/api/calendar-types-admin` | `staffAuth` | — |
| DELETE | `/api/calendar-types-admin/:type_key` | `staffAuth` | — |
| GET | `/api/calendar-types-admin/:type_key` | `jwtOrApiKey` | — |
| PUT | `/api/calendar-types-admin/:type_key` | `staffAuth` | — |
| POST | `/api/calendar-types-admin/:type_key/adopt-unmapped` | `staffAuth` | — |
| POST | `/api/calendar-types-admin/:type_key/options` | `staffAuth` | — |
| GET | `/api/calendar-types-admin/case-types` | `jwtOrApiKey` | — |
| DELETE | `/api/calendar-types-admin/options/:id` | `staffAuth` | — |
| PUT | `/api/calendar-types-admin/options/:id` | `staffAuth` | — |
| GET | `/api/calendar-types-admin/unmapped` | `jwtOrApiKey` | — |
| GET | `/api/calendar-types/options` | `jwtOrApiKey` | — |
| GET | `/api/campaigns` | `jwtOrApiKey` | — |
| POST | `/api/campaigns` | `jwtOrApiKey` | — |
| GET | `/api/campaigns/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/campaigns/:id` | `jwtOrApiKey` | — |
| GET | `/api/campaigns/:id/results` | `jwtOrApiKey` | — |
| GET | `/api/campaigns/case-types` | `jwtOrApiKey` | — |
| GET | `/api/campaigns/compose-options` | `jwtOrApiKey` | — |
| GET | `/api/campaigns/contacts` | `jwtOrApiKey` | — |
| POST | `/api/campaigns/preview` | `jwtOrApiKey` | — |
| GET | `/api/campaigns/segments` | `jwtOrApiKey` | — |
| POST | `/api/campaigns/segments` | `jwtOrApiKey` | — |
| PATCH | `/api/campaigns/segments/:id` | `jwtOrApiKey` | — |
| PUT | `/api/campaigns/segments/:id` | `jwtOrApiKey` | — |
| POST | `/api/campaigns/test-send` | `jwtOrApiKey` | — |
| POST | `/api/campaigns/transports/:id/release` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/case-events/audit` | `jwtOrApiKey` | — |
| GET | `/api/cases` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/cases/:id` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id/billing` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id/communications` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/cases/:id/contacts` | `jwtOrApiKey` | — |
| POST | `/api/cases/:id/contacts` | `jwtOrApiKey` | — |
| DELETE | `/api/cases/:id/contacts/:contactId` | `jwtOrApiKey` | — |
| PATCH | `/api/cases/:id/contacts/:contactId` | `jwtOrApiKey` | — |
| PATCH | `/api/cases/:id/docket` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id/events` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id/log` | `jwtOrApiKey` | — |
| POST | `/api/cases/:id/merge` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id/pipeline` | `jwtOrApiKey` | — |
| POST | `/api/cases/:id/pipeline/advance` | `jwtOrApiKey` | — |
| POST | `/api/cases/:id/pipeline/move` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id/pipeline/requirements` | `jwtOrApiKey` | — |
| DELETE | `/api/cases/:id/pipeline/requirements/:key/override` | `jwtOrApiKey` | — |
| POST | `/api/cases/:id/pipeline/requirements/:key/override` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id/sequences` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id/tasks` | `jwtOrApiKey` | — |
| GET | `/api/cases/:id/workflows` | `jwtOrApiKey` | — |
| GET | `/api/cases/search` | `jwtOrApiKey` | — |
| GET | `/api/casey/boot` | `jwtOrApiKey`, `staffOnly` | — |
| GET | `/api/casey/cards/:id` | `jwtOrApiKey`, `staffOnly` | — |
| POST | `/api/casey/cards/:id/claim` | `jwtOrApiKey`, `staffOnly` | — |
| POST | `/api/casey/cards/:id/decline` | `jwtOrApiKey`, `staffOnly` | — |
| POST | `/api/casey/cards/:id/settle` | `jwtOrApiKey`, `staffOnly` | — |
| GET | `/api/casey/catalog` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/casey/chats` | `jwtOrApiKey`, `staffOnly` | — |
| DELETE | `/api/casey/chats/:id` | `jwtOrApiKey`, `staffOnly` | — |
| GET | `/api/casey/chats/:id` | `jwtOrApiKey`, `staffOnly` | — |
| GET | `/api/casey/notes` | `staffAuth` | — |
| PUT | `/api/casey/notes` | `staffAuth` | — |
| POST | `/api/casey/notes/restore` | `staffAuth` | — |
| GET | `/api/casey/notes/version` | `staffAuth` | — |
| GET | `/api/casey/notes/versions` | `staffAuth` | — |
| GET | `/api/casey/review` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/casey/review/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/casey/tools` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/casey/tools/:name` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/casey/turn` | `jwtOrApiKey`, `staffOnly` | — |
| POST | `/api/casey/turn/resume` | `jwtOrApiKey`, `staffOnly` | — |
| POST | `/api/casey/turn/stop` | `jwtOrApiKey`, `staffOnly` | — |
| POST | `/api/casey/web-lookup-rules/check` | `staffAuth` | — |
| GET | `/api/cause_error` | `jwtOrApiKey` | — |
| GET | `/api/closed-days` | `staffAuth` | — |
| PUT | `/api/closed-days` | `staffAuth` | — |
| POST | `/api/closed-days/preview` | `staffAuth` | — |
| POST | `/api/code-box/runs` | `markViewAsControl`, `staffAuth` | — |
| POST | `/api/code-box/runs/:id/confirm` | `staffAuth` | — |
| POST | `/api/code-box/runs/:id/finish` | `markViewAsControl`, `staffAuth` | — |
| GET | `/api/code-box/snippet-openers` | `staffAuth` | — |
| PUT | `/api/code-box/snippet-openers` | `staffAuth` | — |
| GET | `/api/code-box/snippets/:id` | `staffAuth` | — |
| POST | `/api/code-box/snippets/:id/review` | `staffAuth` | — |
| POST | `/api/code-box/snippets/:id/withdraw` | `staffAuth` | — |
| GET | `/api/comm-tags` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/comm-tags` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/comms-archive/admin` | `jwtOrApiKey` | — |
| GET | `/api/comms-archive/health` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/comms-archive/media/:id/purge` | `jwtOrApiKey` | — |
| POST | `/api/comms-archive/media/:id/restrict` | `jwtOrApiKey` | — |
| POST | `/api/comms-archive/media/:id/resummarize` | `jwtOrApiKey` | — |
| GET | `/api/comms-archive/media/:id/transcript` | `jwtOrApiKey` | — |
| POST | `/api/comms-archive/media/:id/unrestrict` | `jwtOrApiKey` | — |
| GET | `/api/comms-archive/media/:id/url` | `jwtOrApiKey` | — |
| GET | `/api/comms-archive/no-transcribe` | `jwtOrApiKey` | — |
| POST | `/api/comms-archive/no-transcribe` | `jwtOrApiKey` | — |
| DELETE | `/api/comms-archive/no-transcribe/:id` | `jwtOrApiKey` | — |
| POST | `/api/comms-archive/redo` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/comms-archive/search` | `jwtOrApiKey` | — |
| GET | `/api/comms-eval/items` | `jwtOrApiKey` | — |
| GET | `/api/comms-eval/items/:id/audio` | `jwtOrApiKey` | — |
| GET | `/api/comms-eval/items/:id/review` | `jwtOrApiKey` | — |
| PUT | `/api/comms-eval/items/:id/review/:stage` | `jwtOrApiKey` | — |
| GET | `/api/comms-eval/items/:id/transcript` | `jwtOrApiKey` | — |
| POST | `/api/comms-eval/sample` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/comms-eval/signing-check` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/compose-docs-message` | `jwtOrApiKey` | — |
| GET | `/api/consent/export` | `jwtOrApiKey` | — |
| GET | `/api/consent/history` | `jwtOrApiKey` | — |
| POST | `/api/consent/import` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/consent/preview` | `jwtOrApiKey` | — |
| POST | `/api/contact-addresses` | `jwtOrApiKey` | — |
| DELETE | `/api/contact-addresses/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/contact-addresses/:id` | `jwtOrApiKey` | — |
| POST | `/api/contact-emails` | `jwtOrApiKey` | — |
| DELETE | `/api/contact-emails/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/contact-emails/:id` | `jwtOrApiKey` | — |
| GET | `/api/contact-lookup` | `jwtOrApiKey` | — |
| GET | `/api/contact-lookup/by-name` | `jwtOrApiKey` | — |
| POST | `/api/contact-phones` | `jwtOrApiKey` | — |
| DELETE | `/api/contact-phones/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/contact-phones/:id` | `jwtOrApiKey` | — |
| POST | `/api/contact-relations` | `jwtOrApiKey` | — |
| DELETE | `/api/contact-relations/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/contact-relations/:id` | `jwtOrApiKey` | — |
| GET | `/api/contact-role-types` | `jwtOrApiKey` | — |
| POST | `/api/contact-role-types` | `staffAuth` | — |
| PUT | `/api/contact-role-types/:code` | `staffAuth` | — |
| GET | `/api/contacts` | `jwtOrApiKey` | — |
| POST | `/api/contacts` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/contacts/:id` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/addresses` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/appts` | `jwtOrApiKey` | — |
| POST | `/api/contacts/:id/booking-link` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/cases` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/communications` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/contacts/:id/emails` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/log` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/phones` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/relations` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/roles` | `jwtOrApiKey` | — |
| POST | `/api/contacts/:id/roles` | `jwtOrApiKey` | — |
| DELETE | `/api/contacts/:id/roles/:roleRowId` | `jwtOrApiKey` | — |
| PATCH | `/api/contacts/:id/roles/:roleRowId` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/sequences` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/tasks` | `jwtOrApiKey` | — |
| GET | `/api/contacts/:id/workflows` | `jwtOrApiKey` | — |
| GET | `/api/court-preview/emails` | `jwtOrApiKey` | — |
| GET | `/api/court-preview/prompt` | `jwtOrApiKey` | — |
| POST | `/api/court-preview/run` | `jwtOrApiKey` | — |
| POST | `/api/court-review/adopt-rerun` | `jwtOrApiKey` | — |
| POST | `/api/court-review/approve` | `jwtOrApiKey` | — |
| POST | `/api/court-review/dismiss` | `jwtOrApiKey` | — |
| POST | `/api/court-review/force-apply` | `jwtOrApiKey` | — |
| GET | `/api/court-review/item/:id` | `jwtOrApiKey` | — |
| GET | `/api/court-review/queue` | `jwtOrApiKey` | — |
| POST | `/api/court-review/reextract` | `jwtOrApiKey` | — |
| POST | `/api/court-review/rerun` | `jwtOrApiKey` | — |
| POST | `/api/court/free-look` | `jwtOrApiKey` | — |
| GET | `/api/credentials` | `jwtOrApiKey` | `listCredentials` |
| POST | `/api/credentials` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | `createCredential` |
| DELETE | `/api/credentials/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | `deleteCredential` |
| GET | `/api/credentials/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | `getCredential` |
| PUT | `/api/credentials/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | `updateCredential` |
| POST | `/api/credentials/:id/authorize` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/credentials/:id/refresh` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/credentials/:id/reveal` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/credentials/:id/revoke` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/cta` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/cta` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PATCH | `/api/cta/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/cta/:id/executions` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/cta/:id/send` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware`, `confirmClosed` | — |
| GET | `/api/documents` | `jwtOrApiKey` | — |
| GET | `/api/documents/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/documents/:id` | `jwtOrApiKey` | — |
| DELETE | `/api/documents/:id/links` | `jwtOrApiKey` | — |
| POST | `/api/documents/:id/links` | `jwtOrApiKey` | — |
| GET | `/api/documents/:id/raw` | `jwtOrApiKey` | — |
| POST | `/api/documents/:id/share` | `jwtOrApiKey` | — |
| GET | `/api/documents/:id/view` | `jwtOrApiKey` | — |
| POST | `/api/documents/generate` | `jwtOrApiKey` | — |
| POST | `/api/documents/register` | `jwtOrApiKey` | — |
| POST | `/api/documents/relink` | `jwtOrApiKey` | — |
| GET | `/api/documents/relink/:caseId/candidates` | `jwtOrApiKey` | — |
| POST | `/api/documents/relink/dismiss` | `jwtOrApiKey` | — |
| GET | `/api/documents/relink/queue` | `jwtOrApiKey` | — |
| GET | `/api/documents/sync-diagnostics` | `jwtOrApiKey` | — |
| POST | `/api/documents/sync-diagnostics` | `jwtOrApiKey` | — |
| GET | `/api/documents/sync-roots` | `jwtOrApiKey` | — |
| POST | `/api/documents/sync-roots` | `jwtOrApiKey` | — |
| PATCH | `/api/documents/sync-roots/:id` | `jwtOrApiKey` | — |
| POST | `/api/documents/sync-roots/:id/sync` | `jwtOrApiKey` | — |
| POST | `/api/documents/upload-commit` | `jwtOrApiKey` | — |
| POST | `/api/documents/upload-link` | `jwtOrApiKey` | — |
| POST | `/api/dropbox/create-folder` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/delete` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/download` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/list` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/move` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/rename` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/save-url` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/save-url-status` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/shared-link` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/shared-link-metadata` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/upload` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/dropbox/upload-link` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| GET | `/api/email-credentials` | `jwtOrApiKey` | — |
| POST | `/api/email-credentials` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| DELETE | `/api/email-credentials/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/email-credentials/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PUT | `/api/email-credentials/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/email-credentials/:id/reveal` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/email-credentials/:id/test` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/email-credentials/:id/verify-aliases` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/email-designs` | `jwtOrApiKey` | — |
| POST | `/api/email-designs` | `jwtOrApiKey` | — |
| GET | `/api/email-designs/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/email-designs/:id` | `jwtOrApiKey` | — |
| PUT | `/api/email-designs/:id` | `jwtOrApiKey` | — |
| GET | `/api/email-from` | `jwtOrApiKey` | — |
| GET | `/api/email-ingest/executions` | `jwtOrApiKey` | — |
| GET | `/api/email-ingest/executions/:id` | `jwtOrApiKey` | — |
| GET | `/api/email-ingest/meta` | `jwtOrApiKey` | — |
| DELETE | `/api/email-ingest/rule-actions/:id` | `jwtOrApiKey` | — |
| PUT | `/api/email-ingest/rule-actions/:id` | `jwtOrApiKey` | — |
| GET | `/api/email-ingest/rules` | `jwtOrApiKey` | — |
| POST | `/api/email-ingest/rules` | `jwtOrApiKey` | — |
| DELETE | `/api/email-ingest/rules/:id` | `jwtOrApiKey` | — |
| GET | `/api/email-ingest/rules/:id` | `jwtOrApiKey` | — |
| PUT | `/api/email-ingest/rules/:id` | `jwtOrApiKey` | — |
| POST | `/api/email-ingest/rules/:id/actions` | `jwtOrApiKey` | — |
| POST | `/api/email-ingest/rules/:id/duplicate` | `jwtOrApiKey` | — |
| POST | `/api/email-ingest/rules/test-match` | `jwtOrApiKey` | — |
| POST | `/api/email-ingest/rules/test-transform` | `jwtOrApiKey` | — |
| GET | `/api/email-ingest/sample-events` | `jwtOrApiKey` | — |
| GET | `/api/email-ingest/suppressions` | `jwtOrApiKey` | — |
| POST | `/api/email-ingest/suppressions` | `jwtOrApiKey` | — |
| DELETE | `/api/email-ingest/suppressions/:id` | `jwtOrApiKey` | — |
| GET | `/api/email-ingest/suppressions/:id` | `jwtOrApiKey` | — |
| PUT | `/api/email-ingest/suppressions/:id` | `jwtOrApiKey` | — |
| GET | `/api/email-senders/sendable` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/email/ingest` | `<anonymous>` | — |
| GET | `/api/entitlements` | `staffAuth` | — |
| POST | `/api/entitlements` | `staffAuth` | — |
| DELETE | `/api/entitlements/:id` | `staffAuth` | — |
| GET | `/api/esign` | `jwtOrApiKey` | — |
| GET | `/api/esign/:id(\d+)` | `jwtOrApiKey` | — |
| GET | `/api/esign/:id(\d+)/source` | `jwtOrApiKey` | — |
| POST | `/api/esign/:id/recall` | `jwtOrApiKey` | — |
| POST | `/api/esign/:id/remind` | `jwtOrApiKey` | — |
| POST | `/api/esign/:id/resend` | `jwtOrApiKey`, `uploadSingle` | — |
| POST | `/api/esign/:id/satisfied-external` | `jwtOrApiKey`, `uploadSingle` | — |
| POST | `/api/esign/inline-images` | `jwtOrApiKey` | — |
| POST | `/api/esign/resolve-prefills` | `jwtOrApiKey` | — |
| POST | `/api/esign/send` | `jwtOrApiKey`, `uploadSingle` | — |
| POST | `/api/esign/send-from-template` | `jwtOrApiKey` | — |
| GET | `/api/esign/template-meta` | `jwtOrApiKey` | — |
| GET | `/api/esign/templates` | `jwtOrApiKey` | — |
| POST | `/api/esign/templates` | `jwtOrApiKey` | — |
| GET | `/api/esign/templates/:id` | `jwtOrApiKey` | — |
| PUT | `/api/esign/templates/:id` | `jwtOrApiKey` | — |
| POST | `/api/esign/templates/:id/deactivate` | `jwtOrApiKey` | — |
| GET | `/api/esign/templates/:id/pdf` | `jwtOrApiKey` | — |
| POST | `/api/esign/templates/:id/pdf` | `jwtOrApiKey`, `tplUploadSingle` | — |
| POST | `/api/esign/templates/:id/prefills` | `jwtOrApiKey` | — |
| POST | `/api/esign/templates/:id/preview` | `jwtOrApiKey` | — |
| GET | `/api/events` | `jwtOrApiKey` | — |
| GET | `/api/events` | `jwtOrApiKey` | — |
| POST | `/api/events` | `jwtOrApiKey` | — |
| GET | `/api/events/:id(\d+)` | `jwtOrApiKey` | — |
| PATCH | `/api/events/:id(\d+)` | `jwtOrApiKey` | — |
| PATCH | `/api/events/:id(\d+)/cancel` | `jwtOrApiKey` | — |
| PATCH | `/api/events/:id(\d+)/complete` | `jwtOrApiKey` | — |
| POST | `/api/events/batch` | `jwtOrApiKey` | — |
| GET | `/api/ext/forms/:form_key` | — | — |
| DELETE | `/api/ext/forms/:form_key/draft` | — | — |
| POST | `/api/ext/forms/:form_key/draft` | — | — |
| POST | `/api/ext/forms/:form_key/submit` | — | — |
| GET | `/api/feature-requests` | `jwtOrApiKey` | — |
| POST | `/api/feature-requests` | `jwtOrApiKey` | — |
| PATCH | `/api/feature-requests/:id` | `jwtOrApiKey`, `requireAdmin` | — |
| GET | `/api/feature-requests/:id/comments` | `jwtOrApiKey` | — |
| POST | `/api/feature-requests/:id/comments` | `jwtOrApiKey` | — |
| POST | `/api/feature-requests/:id/vote` | `jwtOrApiKey` | — |
| GET | `/api/field-defs` | `jwtOrApiKey` | — |
| POST | `/api/field-defs` | `staffAuth` | — |
| PATCH | `/api/field-defs/:id` | `staffAuth` | — |
| POST | `/api/field-defs/:id/deactivate` | `staffAuth` | — |
| POST | `/api/field-defs/:id/reactivate` | `staffAuth` | — |
| POST | `/api/field-defs/reconcile` | `staffAuth` | — |
| GET | `/api/field-defs/usage` | `jwtOrApiKey` | — |
| GET | `/api/firm-blocks` | `jwtOrApiKey` | — |
| GET | `/api/firm-data` | `jwtOrApiKey` | — |
| GET | `/api/followups` | `staffAuth` | — |
| GET | `/api/followups/:id(\d+)` | `staffAuth` | — |
| POST | `/api/followups/:id(\d+)/done` | `staffAuth` | — |
| POST | `/api/followups/:id(\d+)/flag` | `staffAuth` | — |
| POST | `/api/followups/:id(\d+)/not-needed` | `staffAuth` | — |
| POST | `/api/followups/:id(\d+)/reassign` | `staffAuth` | — |
| POST | `/api/followups/:id(\d+)/restore` | `staffAuth` | — |
| POST | `/api/followups/:id(\d+)/snooze` | `staffAuth` | — |
| POST | `/api/followups/:id(\d+)/task` | `staffAuth` | — |
| POST | `/api/followups/report` | `staffAuth` | — |
| GET | `/api/form-templates` | `jwtOrApiKey` | — |
| POST | `/api/form-templates` | `jwtOrApiKey` | — |
| DELETE | `/api/form-templates/:id` | `jwtOrApiKey` | — |
| GET | `/api/form-templates/:id` | `jwtOrApiKey` | — |
| PUT | `/api/form-templates/:id` | `jwtOrApiKey` | — |
| POST | `/api/form-templates/:id/publish` | `jwtOrApiKey` | — |
| GET | `/api/form-templates/:id/versions` | `jwtOrApiKey` | — |
| GET | `/api/form-templates/:id/versions/:versionId` | `jwtOrApiKey` | — |
| POST | `/api/form-templates/:id/versions/:versionId/restore` | `jwtOrApiKey` | — |
| POST | `/api/form-templates/:id/visibility` | `jwtOrApiKey` | — |
| GET | `/api/form-templates/render/:form_key` | `jwtOrApiKey` | — |
| DELETE | `/api/forms/draft` | `jwtOrApiKey` | — |
| POST | `/api/forms/draft` | `jwtOrApiKey` | — |
| GET | `/api/forms/history` | `jwtOrApiKey` | — |
| GET | `/api/forms/latest` | `jwtOrApiKey` | — |
| GET | `/api/forms/submissions` | `jwtOrApiKey` | — |
| GET | `/api/forms/submissions/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/forms/submissions/:id/link` | `jwtOrApiKey` | — |
| GET | `/api/forms/submissions/:id/pdf` | `jwtOrApiKey` | — |
| POST | `/api/forms/submissions/:id/pdf/file` | `jwtOrApiKey` | — |
| GET | `/api/forms/submissions/:id/render` | `jwtOrApiKey` | — |
| POST | `/api/forms/submissions/submit-draft` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/forms/submit` | `jwtOrApiKey` | — |
| GET | `/api/gcal/calendars` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| GET | `/api/gcal/events` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| POST | `/api/gcal/events` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| DELETE | `/api/gcal/events/:id` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| GET | `/api/gcal/events/:id` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| PATCH | `/api/gcal/events/:id` | `jwtOrApiKey`, `credentialOverrideGate` | — |
| GET | `/api/gcontacts/connections` | `jwtOrApiKey` | — |
| POST | `/api/gcontacts/ensure-group` | `jwtOrApiKey` | — |
| POST | `/api/gcontacts/import-links` | `jwtOrApiKey` | — |
| POST | `/api/gcontacts/push/:contactId` | `jwtOrApiKey` | — |
| POST | `/api/gcontacts/sync-pending` | `jwtOrApiKey` | — |
| GET | `/api/healthz` | — | — |
| GET | `/api/hooks` | `jwtOrApiKey` | — |
| POST | `/api/hooks` | `staffAuth` | — |
| GET | `/api/hooks/:hookId/executions` | `staffAuth` | — |
| GET | `/api/hooks/:hookId/targets` | `staffAuth` | — |
| POST | `/api/hooks/:hookId/targets` | `staffAuth` | — |
| DELETE | `/api/hooks/:id` | `staffAuth` | — |
| GET | `/api/hooks/:id` | `staffAuth` | — |
| PUT | `/api/hooks/:id` | `staffAuth` | — |
| POST | `/api/hooks/:id/capture/start` | `staffAuth` | — |
| POST | `/api/hooks/:id/capture/stop` | `staffAuth` | — |
| POST | `/api/hooks/:id/duplicate` | `staffAuth` | — |
| POST | `/api/hooks/:id/live-test` | `staffAuth` | — |
| POST | `/api/hooks/:id/test` | `staffAuth` | — |
| GET | `/api/hooks/executions` | `jwtOrApiKey` | — |
| GET | `/api/hooks/executions/:id` | `staffAuth` | — |
| GET | `/api/hooks/meta` | `staffAuth` | — |
| DELETE | `/api/hooks/targets/:id` | `staffAuth` | — |
| PUT | `/api/hooks/targets/:id` | `staffAuth` | — |
| POST | `/api/hooks/test-transform` | `staffAuth` | — |
| GET | `/api/host-routes` | `jwtOrApiKey` | — |
| POST | `/api/host-routes` | `jwtOrApiKey` | — |
| DELETE | `/api/host-routes/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/host-routes/:id` | `jwtOrApiKey` | — |
| POST | `/api/impersonation/exit` | `markViewAsControl`, `jwtOrApiKey`, `requireViewAsSession` | — |
| POST | `/api/impersonation/mode` | `markViewAsControl`, `jwtOrApiKey`, `requireViewAsSession` | — |
| GET | `/api/impersonation/users` | `staffAuth` | — |
| POST | `/api/impersonation/users/:id/start` | `staffAuth` | — |
| POST | `/api/intake/case` | `jwtOrApiKey` | — |
| POST | `/api/intake/contact` | `jwtOrApiKey` | — |
| POST | `/api/intake/petition` | `jwtOrApiKey` | — |
| GET | `/api/issue-reports` | `jwtOrApiKey`, `requireAdmin` | — |
| POST | `/api/issue-reports` | `jwtOrApiKey` | — |
| GET | `/api/issue-reports/:id` | `jwtOrApiKey`, `requireAdmin` | — |
| POST | `/api/issue-reports/:id/respond` | `jwtOrApiKey`, `requireAdmin` | — |
| POST | `/api/issue-reports/resolve` | `jwtOrApiKey`, `requireAdmin` | — |
| GET | `/api/judges` | `jwtOrApiKey` | — |
| GET | `/api/key-tasks` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| POST | `/api/key-tasks` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| GET | `/api/key-tasks/:id(\d+)` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| PATCH | `/api/key-tasks/:id(\d+)` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| PATCH | `/api/key-tasks/:id(\d+)/complete` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| PATCH | `/api/key-tasks/:id(\d+)/delete` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| PATCH | `/api/key-tasks/:id(\d+)/reopen` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| POST | `/api/keys/self/revoke` | `selfKeyAuth` | — |
| GET | `/api/leads` | `jwtOrApiKey` | — |
| POST | `/api/leads/channel` | `jwtOrApiKey` | — |
| GET | `/api/leads/channel-field` | `jwtOrApiKey` | — |
| POST | `/api/leads/reenter` | `jwtOrApiKey` | — |
| GET | `/api/log` | `jwtOrApiKey` | — |
| POST | `/api/log` | `jwtOrApiKey` | — |
| GET | `/api/log/:id` | `jwtOrApiKey` | — |
| PUT | `/api/log/:id/about` | `jwtOrApiKey` | — |
| GET | `/api/log/case-docket-preview` | `jwtOrApiKey` | — |
| GET | `/api/log/orphan-earliest` | `jwtOrApiKey` | — |
| GET | `/api/m/:token` | — | — |
| GET | `/api/m/:token/calendar.ics` | — | — |
| POST | `/api/m/:token/cancel` | — | — |
| POST | `/api/m/:token/reschedule` | — | — |
| GET | `/api/m/:token/slots` | — | — |
| GET | `/api/mail-provider` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail-provider/domains/:domain` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail-provider/domains/:domain/mailboxes/:local/add` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail-provider/mailboxes` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/attachments/folders` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/attachments/notice` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/attachments/preview` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail/first-seen` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail/identities` | `jwtOrApiKey`, `requireJwt` | `getMailIdentities` |
| GET | `/api/mail/image-senders` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/image-senders` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/mail/image-senders/:address` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail/mailboxes` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail/messages` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail/messages/:id` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/messages/:id/attachments/file` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/mail/messages/:id/case-link` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/messages/:id/case-link` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/mail/messages/:id/read` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/messages/:id/read` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail/messages/:id/related` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail/messages/:id/reply` | `jwtOrApiKey`, `requireJwt` | `getReplyDefaults` |
| GET | `/api/mail/messages/:id/tags` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/messages/:id/tags` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/mail/messages/:id/tags/:tagId` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/read` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/send` | `jwtOrApiKey`, `requireJwt`, `confirmClosed` | `sendMail` |
| POST | `/api/mail/send/schedule` | `jwtOrApiKey`, `requireJwt` | `scheduleMail` |
| GET | `/api/mail/send/scheduled` | `jwtOrApiKey`, `requireJwt` | `listScheduledMail` |
| DELETE | `/api/mail/send/scheduled/:id` | `jwtOrApiKey`, `requireJwt` | `cancelScheduledMail` |
| GET | `/api/mail/threads/:threadKey` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail/views` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mail/views` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/mail/views/:id` | `jwtOrApiKey`, `requireJwt` | — |
| PATCH | `/api/mail/views/:id` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mail/views/counts` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mailboxes` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mailboxes` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PATCH | `/api/mailboxes/:id` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mailboxes/:id/bring-back` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mailboxes/:id/folders` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mailboxes/:id/grants` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mailboxes/:id/grants` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/mailboxes/:id/grants/:grantId` | `jwtOrApiKey`, `requireJwt` | — |
| PATCH | `/api/mailboxes/:id/grants/:grantId` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mailboxes/:id/labels/snapshot` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mailboxes/:id/messages/:mid/emit-preview` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mailboxes/:id/messages/:mid/parts/:part` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mailboxes/:id/provider-login` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mailboxes/:id/provider-password` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mailboxes/:id/provider-receive` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mailboxes/:id/provider-stop-receiving` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/mailboxes/:id/retire` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/mailboxes/:id/retire` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/manage-config` | — | — |
| GET | `/api/mcp-drafts/:id` | `staffAuth` | — |
| POST | `/api/mcp-drafts/:id/discard` | `staffAuth` | — |
| POST | `/api/mcp-drafts/:id/sending` | `staffAuth` | — |
| POST | `/api/mcp-drafts/:id/sent` | `staffAuth` | — |
| POST | `/api/mcp-drafts/:id/who` | `staffAuth` | — |
| GET | `/api/mcp-oauth/connections` | `staffAuth` | — |
| POST | `/api/mcp-oauth/connections/:id/levels/:level/remove` | `staffAuth` | — |
| POST | `/api/mcp-oauth/connections/:id/revoke` | `staffAuth` | — |
| POST | `/api/mcp-oauth/consent` | `staffAuth` | — |
| POST | `/api/mcp-oauth/consent-dev` | `staffAuth` | — |
| GET | `/api/mcp-oauth/request/:id` | `staffAuth` | — |
| PUT | `/api/mcp-oauth/settings` | `staffAuth` | — |
| GET | `/api/me/signatures` | `jwtOrApiKey` | — |
| PUT | `/api/me/signatures/:id` | `jwtOrApiKey` | — |
| GET | `/api/pages` | `jwtOrApiKey` | — |
| POST | `/api/pages` | `jwtOrApiKey` | — |
| DELETE | `/api/pages/:id` | `jwtOrApiKey` | — |
| GET | `/api/pages/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/pages/:id` | `jwtOrApiKey` | — |
| POST | `/api/pages/:id/create-hook` | `staffAuth` | — |
| GET | `/api/pages/stats` | `jwtOrApiKey` | — |
| POST | `/api/pdf/parse` | `jwtOrApiKey`, `multerMiddleware` | — |
| GET | `/api/phone-ingest/executions` | `jwtOrApiKey` | — |
| GET | `/api/phone-ingest/executions/:id` | `jwtOrApiKey` | — |
| GET | `/api/phone-ingest/meta` | `jwtOrApiKey` | — |
| DELETE | `/api/phone-ingest/rule-actions/:id` | `jwtOrApiKey` | — |
| PUT | `/api/phone-ingest/rule-actions/:id` | `jwtOrApiKey` | — |
| GET | `/api/phone-ingest/rules` | `jwtOrApiKey` | — |
| POST | `/api/phone-ingest/rules` | `jwtOrApiKey` | — |
| DELETE | `/api/phone-ingest/rules/:id` | `jwtOrApiKey` | — |
| GET | `/api/phone-ingest/rules/:id` | `jwtOrApiKey` | — |
| PUT | `/api/phone-ingest/rules/:id` | `jwtOrApiKey` | — |
| POST | `/api/phone-ingest/rules/:id/actions` | `jwtOrApiKey` | — |
| POST | `/api/phone-ingest/rules/:id/duplicate` | `jwtOrApiKey` | — |
| POST | `/api/phone-ingest/rules/test-match` | `jwtOrApiKey` | — |
| POST | `/api/phone-ingest/rules/test-transform` | `jwtOrApiKey` | — |
| GET | `/api/phone-ingest/sample-events` | `jwtOrApiKey` | — |
| GET | `/api/phone-ingest/suppressions` | `jwtOrApiKey` | — |
| POST | `/api/phone-ingest/suppressions` | `jwtOrApiKey` | — |
| DELETE | `/api/phone-ingest/suppressions/:id` | `jwtOrApiKey` | — |
| GET | `/api/phone-ingest/suppressions/:id` | `jwtOrApiKey` | — |
| PUT | `/api/phone-ingest/suppressions/:id` | `jwtOrApiKey` | — |
| GET | `/api/phone-lines` | `jwtOrApiKey` | — |
| GET | `/api/phone-lines/:id/calls` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/phone-lines/:id/conversations` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/phone-lines/:id/conversations/:party` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/phone-lines/:id/conversations/:party/read` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/phone-lines/:id/conversations/:party/read` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/phone-lines/:id/conversations/:party/tags` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/phone-lines/:id/conversations/:party/tags` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/phone-lines/:id/conversations/:party/tags/:tagId` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/phone-lines/:id/grants` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/phone-lines/:id/grants` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/phone-lines/:id/grants/:grantId` | `jwtOrApiKey`, `requireJwt` | — |
| PATCH | `/api/phone-lines/:id/grants/:grantId` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/phone-lines/:id/read` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/phone-lines/:id/sms` | `jwtOrApiKey`, `requireJwt`, `confirmClosed` | — |
| GET | `/api/phone-lines/admin` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/phone-lines/admin` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PUT | `/api/phone-lines/admin/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PATCH | `/api/phone-lines/admin/:id/active` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PATCH | `/api/phone-lines/admin/:id/mms-capable` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/phone-lines/admin/:id/test-sms` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/phone-lines/all/calls` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/phone-lines/all/conversations` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/phone-lines/all/conversations/:party` | `jwtOrApiKey`, `requireJwt` | — |
| DELETE | `/api/phone-lines/all/conversations/:party/read` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/phone-lines/all/conversations/:party/read` | `jwtOrApiKey`, `requireJwt` | — |
| POST | `/api/phone-lines/all/read` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/phone-lines/first-seen` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/phone-lines/readable` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/phone-lines/sendable` | `jwtOrApiKey`, `requireJwt` | — |
| GET | `/api/pipeline-admin/detectors` | `jwtOrApiKey` | — |
| DELETE | `/api/pipeline-admin/requirements/:id` | `staffAuth` | — |
| PUT | `/api/pipeline-admin/requirements/:id` | `staffAuth` | — |
| DELETE | `/api/pipeline-admin/stages/:id` | `staffAuth` | — |
| PUT | `/api/pipeline-admin/stages/:id` | `staffAuth` | — |
| GET | `/api/pipeline-admin/stages/:id/requirements` | `jwtOrApiKey` | — |
| POST | `/api/pipeline-admin/stages/:id/requirements` | `staffAuth` | — |
| POST | `/api/pipeline-admin/stages/:id/requirements/reorder` | `staffAuth` | — |
| GET | `/api/pipeline-admin/templates` | `jwtOrApiKey` | — |
| POST | `/api/pipeline-admin/templates` | `staffAuth` | — |
| DELETE | `/api/pipeline-admin/templates/:id` | `staffAuth` | — |
| PUT | `/api/pipeline-admin/templates/:id` | `staffAuth` | — |
| GET | `/api/pipeline-admin/templates/:id/stages` | `jwtOrApiKey` | — |
| POST | `/api/pipeline-admin/templates/:id/stages` | `staffAuth` | — |
| POST | `/api/pipeline-admin/templates/:id/stages/reorder` | `staffAuth` | — |
| GET | `/api/pipeline-admin/usage` | `jwtOrApiKey` | — |
| GET | `/api/pipeline-board` | `jwtOrApiKey` | — |
| GET | `/api/portal-access-admin/contacts` | `jwtOrApiKey` | — |
| PUT | `/api/portal-access-admin/contacts/:id` | `jwtOrApiKey` | — |
| POST | `/api/portal-access-admin/contacts/:id/force-logout` | `jwtOrApiKey` | — |
| GET | `/api/portal-cards-admin/cards` | `jwtOrApiKey` | — |
| POST | `/api/portal-cards-admin/cards` | `jwtOrApiKey` | — |
| DELETE | `/api/portal-cards-admin/cards/:id` | `jwtOrApiKey` | — |
| GET | `/api/portal-cards-admin/cards/:id` | `jwtOrApiKey` | — |
| PUT | `/api/portal-cards-admin/cards/:id` | `jwtOrApiKey` | — |
| GET | `/api/portal-cards-admin/meta` | `jwtOrApiKey` | — |
| POST | `/api/portal-cards-admin/preview` | `jwtOrApiKey` | — |
| GET | `/api/portal/branding` | — | `brandingHandler` |
| GET | `/api/portal/callback` | `contactMiddleware` | — |
| POST | `/api/portal/callback` | `contactMiddleware` | — |
| POST | `/api/portal/callback/cancel` | `contactMiddleware` | — |
| GET | `/api/portal/cases` | `contactMiddleware` | — |
| GET | `/api/portal/cases/:caseId` | `contactMiddleware` | — |
| GET | `/api/portal/cases/:caseId/docs` | `contactMiddleware` | — |
| POST | `/api/portal/cases/:caseId/docs/upload-complete` | `contactMiddleware` | — |
| POST | `/api/portal/cases/:caseId/docs/upload-landed` | `contactMiddleware` | — |
| POST | `/api/portal/cases/:caseId/docs/upload-link` | `contactMiddleware` | — |
| GET | `/api/portal/home` | `contactMiddleware` | — |
| POST | `/api/portal/logout` | `contactMiddleware` | — |
| GET | `/api/portal/me` | `contactMiddleware` | — |
| POST | `/api/portal/request-pin` | — | — |
| POST | `/api/portal/verify-pin` | — | — |
| GET | `/api/public/docs/:caseId` | `<anonymous>` | — |
| POST | `/api/public/get-upload-link` | `<anonymous>` | — |
| POST | `/api/public/upload-complete` | `<anonymous>` | — |
| POST | `/api/public/upload-landed` | `<anonymous>` | — |
| GET | `/api/readonly-keys` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/readonly-keys` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| DELETE | `/api/readonly-keys/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PATCH | `/api/readonly-keys/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/readonly-keys/:id/log` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/readonly-keys/:id/renew` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/readonly-keys/children` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| POST | `/api/readonly-keys/children` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| DELETE | `/api/readonly-keys/children/:id` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| POST | `/api/readonly-keys/children/:id/renew` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| GET | `/api/readonly-keys/renewal-requests` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/readonly-keys/renewal-requests/:id/approve` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/readonly-keys/renewal-requests/:id/deny` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/readonly/front-door` | `readonlyApiKeyAuth`, `keyScopeCheck` | `frontDoorEcho` |
| POST | `/api/readonly/front-door` | `readonlyApiKeyAuth`, `keyScopeCheck` | `frontDoorEcho` |
| POST | `/api/readonly/no-ambient-probe` | `readonlyApiKeyAuth`, `keyScopeCheck` | `noAmbientProbe` |
| GET | `/api/readonly/renewal-request` | `readonlyApiKeyAuthAllowExpired` | — |
| POST | `/api/readonly/renewal-request` | `readonlyApiKeyAuthAllowExpired` | — |
| GET | `/api/readonly/settings` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| POST | `/api/readonly/sql` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| GET | `/api/readonly/whoami` | `readonlyApiKeyAuth` | — |
| GET | `/api/redirects` | `jwtOrApiKey` | — |
| POST | `/api/redirects` | `jwtOrApiKey` | — |
| DELETE | `/api/redirects/:id` | `jwtOrApiKey` | — |
| GET | `/api/redirects/:id` | `jwtOrApiKey` | — |
| PUT | `/api/redirects/:id` | `jwtOrApiKey` | — |
| GET | `/api/relation-types` | `jwtOrApiKey` | — |
| GET | `/api/reports` | `jwtOrApiKey` | — |
| POST | `/api/reports` | `jwtOrApiKey`, `requireUser` | — |
| DELETE | `/api/reports/:id(\d+)` | `jwtOrApiKey`, `requireUser` | — |
| GET | `/api/reports/:id(\d+)` | `jwtOrApiKey` | — |
| PUT | `/api/reports/:id(\d+)` | `jwtOrApiKey`, `requireUser` | — |
| POST | `/api/reports/:id(\d+)/lock` | `jwtOrApiKey`, `requireUser` | — |
| POST | `/api/reports/:id(\d+)/run` | `jwtOrApiKey` | — |
| GET | `/api/reports/:id(\d+)/runs` | `jwtOrApiKey` | — |
| GET | `/api/reports/:id(\d+)/versions` | `jwtOrApiKey` | — |
| GET | `/api/reports/:id(\d+)/versions/:v(\d+)` | `jwtOrApiKey` | — |
| POST | `/api/reports/:id(\d+)/versions/:v(\d+)/restore` | `jwtOrApiKey`, `requireUser` | — |
| POST | `/api/reports/draft` | `jwtOrApiKey`, `requireUser`, `limitDraft` | — |
| POST | `/api/reports/preview` | `jwtOrApiKey`, `requireUser`, `limitPreview` | — |
| GET | `/api/reports/runs` | `jwtOrApiKey` | — |
| GET | `/api/reports/schema` | `jwtOrApiKey` | — |
| DELETE | `/api/scratch/:ns` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| DELETE | `/api/scratch/:ns/:k` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| PUT | `/api/scratch/:ns/:k` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| GET | `/api/search` | `jwtOrApiKey` | — |
| GET | `/api/sequence-types` | `jwtOrApiKey` | — |
| POST | `/api/sequence-types` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| DELETE | `/api/sequence-types/:type` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/sequence-types/:type` | `jwtOrApiKey` | — |
| PUT | `/api/sequence-types/:type` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/shared` | `staffAuth` | — |
| POST | `/api/shared` | `staffAuth` | — |
| DELETE | `/api/shared/:ns` | `staffAuth` | — |
| GET | `/api/shared/:ns` | `staffAuth` | — |
| PATCH | `/api/shared/:ns` | `staffAuth` | — |
| GET | `/api/shared/:ns/_history` | `staffAuth` | — |
| DELETE | `/api/shared/:ns/:k` | `staffAuth` | — |
| GET | `/api/shared/:ns/:k` | `staffAuth` | — |
| PUT | `/api/shared/:ns/:k` | `staffAuth` | — |
| POST | `/api/streak/auth/:slug` | `<anonymous>`, `memberAuth` | — |
| GET | `/api/streak/board/:slug` | `<anonymous>`, `memberAuth` | — |
| DELETE | `/api/streak/board/:slug/checkin` | `<anonymous>`, `memberAuth` | — |
| POST | `/api/streak/board/:slug/checkin` | `<anonymous>`, `memberAuth` | — |
| POST | `/api/streak/board/:slug/message` | `<anonymous>`, `memberAuth` | — |
| DELETE | `/api/streak/board/:slug/message/:id` | `<anonymous>`, `memberAuth` | — |
| GET | `/api/streak/board/:slug/messages` | `<anonymous>`, `memberAuth` | — |
| GET | `/api/streak/boards` | `<anonymous>`, `adminAuth` | — |
| POST | `/api/streak/boards` | `<anonymous>`, `adminAuth` | — |
| DELETE | `/api/streak/boards/:slug` | `<anonymous>`, `adminAuth` | — |
| PATCH | `/api/streak/boards/:slug` | `<anonymous>`, `adminAuth` | — |
| GET | `/api/streak/meta/:slug` | `<anonymous>` | — |
| GET | `/api/system-status` | `jwtOrApiKey` | — |
| GET | `/api/tasks` | `jwtOrApiKey` | — |
| POST | `/api/tasks` | `jwtOrApiKey` | — |
| GET | `/api/tasks/:id(\d+)` | `jwtOrApiKey` | — |
| PATCH | `/api/tasks/:id(\d+)` | `jwtOrApiKey` | — |
| PATCH | `/api/tasks/:id(\d+)/complete` | `jwtOrApiKey` | — |
| PATCH | `/api/tasks/:id(\d+)/delete` | `jwtOrApiKey` | — |
| GET | `/api/tasks/:id(\d+)/history` | `jwtOrApiKey` | — |
| PATCH | `/api/tasks/:id(\d+)/reopen` | `jwtOrApiKey` | — |
| PATCH | `/api/tasks/:id(\d+)/transfer` | `jwtOrApiKey` | — |
| POST | `/api/temp/clio/request` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| GET | `/api/temp/clio/whoami` | `readonlyApiKeyAuth`, `keyScopeCheck` | — |
| GET | `/api/tools` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/tools` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| DELETE | `/api/tools/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/tools/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| PATCH | `/api/tools/:id` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| POST | `/api/tools/:id/restore/:vid` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/tools/:id/versions` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| DELETE | `/api/tools/:id/versions/:vid` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/tools/:id/versions/:vid` | `jwtOrApiKey`, `superuserCheck`, `elevationCheck`, `rateLimitMiddleware` | — |
| GET | `/api/triggers/events` | `jwtOrApiKey` | — |
| GET | `/api/triggers/executions` | `jwtOrApiKey` | — |
| GET | `/api/triggers/executions/:id` | `jwtOrApiKey` | — |
| GET | `/api/triggers/meta` | `jwtOrApiKey` | — |
| POST | `/api/triggers/replay` | `jwtOrApiKey` | — |
| GET | `/api/triggers/rules` | `jwtOrApiKey` | — |
| POST | `/api/triggers/rules` | `jwtOrApiKey` | — |
| DELETE | `/api/triggers/rules/:id` | `jwtOrApiKey` | — |
| GET | `/api/triggers/rules/:id` | `jwtOrApiKey` | — |
| PUT | `/api/triggers/rules/:id` | `jwtOrApiKey` | — |
| GET | `/api/triggers/rules/:id/history` | `jwtOrApiKey` | — |
| GET | `/api/triggers/samples/:event_type` | `jwtOrApiKey` | — |
| POST | `/api/triggers/test` | `jwtOrApiKey` | — |
| POST | `/api/triggers/test-draft` | `jwtOrApiKey` | — |
| GET | `/api/trustees` | `jwtOrApiKey` | — |
| GET | `/api/ui-config` | `staffAuth` | — |
| PUT | `/api/ui-config` | `gateByScope` | — |
| GET | `/api/ui-config/pickers` | `staffAuth` | — |
| GET | `/api/ui-config/versions` | `staffAuth` | — |
| GET | `/api/ui-config/versions/:id` | `staffAuth` | — |
| POST | `/api/ui-config/versions/:id/restore` | `staffAuth` | — |
| GET | `/api/user-availability` | `jwtOrApiKey` | — |
| POST | `/api/user-availability` | `jwtOrApiKey` | — |
| DELETE | `/api/user-availability/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/user-availability/:id` | `jwtOrApiKey` | — |
| GET | `/api/users` | `jwtOrApiKey` | — |
| GET | `/api/users/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/users/:id/freebusy-calendars` | `jwtOrApiKey` | — |
| GET | `/api/users/me` | `jwtOrApiKey` | — |
| POST | `/api/v/:slug/cta-click` | — | — |
| POST | `/api/v/:slug/track` | — | — |
| GET | `/api/version` | — | — |
| GET | `/api/videos` | `jwtOrApiKey` | — |
| POST | `/api/videos` | `jwtOrApiKey` | — |
| DELETE | `/api/videos/:id` | `jwtOrApiKey` | — |
| GET | `/api/videos/:id` | `jwtOrApiKey` | — |
| PATCH | `/api/videos/:id` | `jwtOrApiKey` | — |
| GET | `/api/videos/:id/analytics` | `jwtOrApiKey` | — |
| POST | `/api/videos/:id/reset-analytics` | `jwtOrApiKey` | — |
| POST | `/api/videos/upload-asset` | `jwtOrApiKey` | — |
| GET | `/api/videos/views` | `jwtOrApiKey` | — |
| POST | `/api/videos/views/:viewId/exclude` | `jwtOrApiKey` | — |
| POST | `/api/videos/views/:viewId/restore` | `jwtOrApiKey` | — |

## /appt

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/appt` | — | — |

## /auth

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/auth/forgot-password` | `<anonymous>` | — |
| GET | `/auth/oauth/callback` | — | — |
| POST | `/auth/reset-password` | `<anonymous>` | — |
| GET | `/auth/validate` | `jwtOrApiKey` | — |

## /badge

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/badge/ask` | — | — |
| GET | `/badge/last.wav` | — | — |

## /book

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/book/:slug,/b/:slug` | — | — |

## /c

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/c/:token([A-Za-z0-9_\-]{10,40})` | — | — |
| GET | `/c/:token([A-Za-z0-9_\-]{10,40})/:value([A-Za-z0-9_\-]{1,64})` | — | — |
| POST | `/c/:token([A-Za-z0-9_\-]{10,40})/respond` | — | — |

## /checkitems

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| DELETE | `/checkitems/:id` | `jwtOrApiKey` | — |
| PATCH | `/checkitems/:id` | `jwtOrApiKey` | — |

## /checklists

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/checklists` | `jwtOrApiKey` | — |
| POST | `/checklists` | `jwtOrApiKey` | — |
| DELETE | `/checklists/:id` | `jwtOrApiKey` | — |
| GET | `/checklists/:id` | `jwtOrApiKey` | — |
| PATCH | `/checklists/:id` | `jwtOrApiKey` | — |
| POST | `/checklists/:id/items` | `jwtOrApiKey` | — |
| PUT | `/checklists/:id/items/order` | `jwtOrApiKey` | — |
| POST | `/checklists/upsert-items` | `jwtOrApiKey` | — |

## /clio-code

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/clio-code` | `jwtOrApiKey` | — |

## /code-box

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/code-box/frame` | — | `serve` |

## /d

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/d/:token([A-Za-z0-9_\-]{10,40})` | — | — |
| GET | `/d/:token([A-Za-z0-9_\-]{10,40})/:value([A-Za-z0-9_\-]{1,64})` | — | — |
| POST | `/d/:token([A-Za-z0-9_\-]{10,40})/respond` | — | — |

## /date

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/date` | — | — |

## /docs

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/docs` | — | — |

## /executions

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/executions` | `jwtOrApiKey` | — |
| GET | `/executions/:id` | `jwtOrApiKey` | — |
| POST | `/executions/:id/cancel` | `jwtOrApiKey` | — |
| POST | `/executions/:id/resume` | `jwtOrApiKey` | — |

## /f

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/f/:form_key` | — | — |

## /hooks

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/hooks/:slug` | `<anonymous>` | — |

## /internal

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/internal/dropbox/create-folder` | `jwtOrApiKey` | — |
| GET | `/internal/email-test/credentials` | `staffAuth` | — |
| GET | `/internal/email-test/credentials/oauth` | `staffAuth` | — |
| POST | `/internal/email-test/send` | `staffAuth` | — |
| POST | `/internal/email/send` | `jwtOrApiKey`, `confirmClosed` | — |
| GET | `/internal/hello` | — | — |
| POST | `/internal/hook-replay` | `jwtOrApiKey` | — |
| POST | `/internal/mms/send` | `jwtOrApiKey`, `confirmClosed` | — |
| POST | `/internal/sequence/enroll` | `jwtOrApiKey` | — |
| POST | `/internal/sms/send` | `jwtOrApiKey`, `confirmClosed` | — |

## /isworkday

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/isWorkday` | `<anonymous>` | — |

## /logemail

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/logEmail` | `<anonymous>` | — |

## /login

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/login` | `<anonymous>` | — |

## /m

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/m` | — | `serveManageShell` |
| GET | `/m/:token` | — | `serveManageShell` |

## /mailbox-ingest

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| _ALL | `/mailbox-ingest` | `jwtOrApiKey` | `runMailboxIngest` |

## /manual

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/manual` | `jwtOrApiKey` | — |
| GET | `/manual/:section` | `jwtOrApiKey` | — |
| GET | `/manual/:section/:file` | `jwtOrApiKey` | — |
| GET | `/manual/search` | `jwtOrApiKey` | — |

## /mcp

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| DELETE | `/mcp` | `mcpAuth` | — |
| GET | `/mcp` | `mcpAuth` | — |
| POST | `/mcp` | `mcpAuth` | — |

## /myip

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/myip` | — | — |

## /newpath

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/newpath` | — | — |

## /nextbusinessday

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/nextBusinessDay` | `jwtOrApiKey` | — |

## /oauth

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/oauth/authorize` | — | — |
| POST | `/oauth/revoke` | — | — |
| POST | `/oauth/token` | — | — |

## /p

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/p/:slug` | — | — |
| POST | `/p/:slug` | — | — |
| POST | `/p/:slug/visit` | — | — |

## /p,

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/p,/p/` | — | — |
| POST | `/p,/p/` | — | — |

## /parsename

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/parseName` | — | — |

## /prevbusinessday

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/prevBusinessDay` | `jwtOrApiKey` | — |

## /process-domain-event

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/process-domain-event/:id` | `jwtOrApiKey` | — |

## /process-hook-execution

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/process-hook-execution/:id` | `jwtOrApiKey` | — |

## /process-job

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/process-job/:id` | `jwtOrApiKey` | — |

## /process-jobs

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| _ALL | `/process-jobs` | `jwtOrApiKey` | — |

## /r

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/r/:slug` | `<anonymous>` | — |

## /resolve

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/resolve` | `jwtOrApiKey` | — |
| GET | `/resolve/tables` | `jwtOrApiKey` | — |

## /scheduled-jobs

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/scheduled-jobs` | `jwtOrApiKey` | — |
| POST | `/scheduled-jobs` | `jwtOrApiKey` | — |
| DELETE | `/scheduled-jobs/:id` | `jwtOrApiKey` | — |
| GET | `/scheduled-jobs/:id` | `jwtOrApiKey` | — |
| PATCH | `/scheduled-jobs/:id` | `jwtOrApiKey` | — |
| PATCH | `/scheduled-jobs/:id/active` | `jwtOrApiKey` | — |

## /sequences

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/sequences/cancel` | `jwtOrApiKey` | — |
| POST | `/sequences/enroll` | `jwtOrApiKey` | — |
| GET | `/sequences/enrollments` | `jwtOrApiKey` | — |
| GET | `/sequences/enrollments/:id` | `jwtOrApiKey` | — |
| POST | `/sequences/enrollments/:id/cancel` | `jwtOrApiKey` | — |
| POST | `/sequences/enrollments/:id/fire-next` | `jwtOrApiKey` | — |
| POST | `/sequences/enrollments/:id/recover` | `jwtOrApiKey` | — |
| POST | `/sequences/preview` | `jwtOrApiKey` | — |
| GET | `/sequences/step-log` | `jwtOrApiKey` | — |
| GET | `/sequences/templates` | `jwtOrApiKey` | — |
| POST | `/sequences/templates` | `jwtOrApiKey` | — |
| DELETE | `/sequences/templates/:id` | `jwtOrApiKey` | — |
| GET | `/sequences/templates/:id` | `jwtOrApiKey` | — |
| PUT | `/sequences/templates/:id` | `jwtOrApiKey` | — |
| POST | `/sequences/templates/:id/capture/start` | `jwtOrApiKey` | — |
| POST | `/sequences/templates/:id/capture/stop` | `jwtOrApiKey` | — |
| GET | `/sequences/templates/:id/captured` | `jwtOrApiKey` | — |
| POST | `/sequences/templates/:id/discard-draft` | `jwtOrApiKey` | — |
| GET | `/sequences/templates/:id/draft-diff` | `jwtOrApiKey` | — |
| POST | `/sequences/templates/:id/duplicate` | `jwtOrApiKey` | — |
| GET | `/sequences/templates/:id/enrollments` | `jwtOrApiKey` | — |
| POST | `/sequences/templates/:id/publish` | `jwtOrApiKey` | — |
| POST | `/sequences/templates/:id/steps` | `jwtOrApiKey` | — |
| DELETE | `/sequences/templates/:id/steps/:stepNumber` | `jwtOrApiKey` | — |
| PATCH | `/sequences/templates/:id/steps/:stepNumber` | `jwtOrApiKey` | — |
| PUT | `/sequences/templates/:id/steps/:stepNumber` | `jwtOrApiKey` | — |
| PATCH | `/sequences/templates/:id/steps/reorder` | `jwtOrApiKey` | — |
| GET | `/sequences/templates/:id/versions` | `jwtOrApiKey` | — |

## /t

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/t/:token([A-Za-z0-9_\-]{10,40})` | — | — |
| POST | `/t/:token([A-Za-z0-9_\-]{10,40})/cancel` | — | — |
| POST | `/t/:token([A-Za-z0-9_\-]{10,40})/complete` | — | — |
| GET | `/t/:token([A-Za-z0-9_\-]{10,40})/status.svg` | — | — |

## /test-alert

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/test-alert` | — | — |

## /test-alert-bom

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/test-alert-bom` | — | — |

## /tool

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/tool/:key` | — | — |

## /u

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/u/:token([A-Za-z0-9_\-]{10,40})` | — | — |
| POST | `/u/:token([A-Za-z0-9_\-]{10,40})` | — | — |
| POST | `/u/:token([A-Za-z0-9_\-]{10,40})/prefs` | — | — |

## /v

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/v/:slug` | — | — |

## /webhooks

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| POST | `/webhooks/esign/zoho` | `<anonymous>`, `textParser` | — |

## /workflows

| Method | Path | Middlewares | Handler |
|--------|------|-------------|---------|
| GET | `/workflows` | `jwtOrApiKey` | — |
| POST | `/workflows` | `jwtOrApiKey` | — |
| DELETE | `/workflows/:id` | `jwtOrApiKey` | — |
| GET | `/workflows/:id` | `jwtOrApiKey` | — |
| PUT | `/workflows/:id` | `jwtOrApiKey` | — |
| POST | `/workflows/:id/capture/start` | `jwtOrApiKey` | — |
| POST | `/workflows/:id/capture/stop` | `jwtOrApiKey` | — |
| GET | `/workflows/:id/captured` | `jwtOrApiKey` | — |
| POST | `/workflows/:id/discard-draft` | `jwtOrApiKey` | — |
| GET | `/workflows/:id/draft-diff` | `jwtOrApiKey` | — |
| POST | `/workflows/:id/duplicate` | `jwtOrApiKey` | — |
| GET | `/workflows/:id/executions` | `jwtOrApiKey` | — |
| POST | `/workflows/:id/publish` | `jwtOrApiKey` | — |
| POST | `/workflows/:id/start` | `jwtOrApiKey` | — |
| POST | `/workflows/:id/steps` | `jwtOrApiKey` | — |
| DELETE | `/workflows/:id/steps/:stepNumber` | `jwtOrApiKey` | — |
| PATCH | `/workflows/:id/steps/:stepNumber` | `jwtOrApiKey` | — |
| PUT | `/workflows/:id/steps/:stepNumber` | `jwtOrApiKey` | — |
| PATCH | `/workflows/:id/steps/reorder` | `jwtOrApiKey` | — |
| GET | `/workflows/:id/versions` | `jwtOrApiKey` | — |
| POST | `/workflows/bulk` | `jwtOrApiKey` | — |
| GET | `/workflows/functions` | `jwtOrApiKey` | — |
| POST | `/workflows/test-step` | `jwtOrApiKey` | — |

---

_959 routes total — DELETE: 75, GET: 399, PATCH: 61, POST: 377, PUT: 45, _ALL: 2_
