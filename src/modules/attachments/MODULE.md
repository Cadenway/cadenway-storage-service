# Attachments

## Purpose

Owns task attachment metadata, signed transfers and the lifecycle of staged and verified objects.
The API gateway establishes current task access through task-service. Garage stores bytes locally
and OVH Object Storage stores bytes in production.

## Public entry points

| Entry point                                                  | Consumers             |
| ------------------------------------------------------------ | --------------------- |
| `attachments.module`                                         | organization-deletion |
| `public/organization-erasure/fence-organization-attachments` | organization-deletion |
| `public/organization-erasure/erase-organization-attachments` | organization-deletion |

## Owned tables

| Table                                        | Purpose                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| `attachments`                                | Reservation and verified metadata, including `scan_status`               |
| `attachment_candidates`                      | Staging, candidate election, and durable object cleanup                  |
| `attachment_organization_tombstones`         | Permanent fence of each organization deleted for good                    |
| `attachment_reconciliation_cursors`          | System-owned cursor and lease for physical object reconciliation         |
| `attachment_task_tombstones`                 | Task key locks, permanent purge records, and pending cleanup             |
| `attachment_upload_claims`                   | Active signing lease and encrypted response for 24-hour replay           |
| `intake_attachments`                         | Anonymous reservations and immutable Task decisions                      |
| `intake_attachment_candidates`               | Opaque staging and immutable candidates awaiting decisions               |
| `intake_attachment_upload_claims`            | Active signing lease and encrypted response for intake replay            |
| `storage_byte_entitlements`                  | Latest Billing version and effective byte ceiling per tenant             |
| `storage_entitlement_reconciliation_cursors` | System-owned cursor, retries and lease of the entitlement reconciliation |

The attachment tables use forced organization isolation. The two reconciliation cursors use a forced
system-only policy.

## API

The signed Search system identity can page `GET /internal/v1/attachment-search-projections`
and resolve an ordered batch with `POST /internal/v1/attachment-search-projections/resolve`.
Both use the signed organization and return private, uncacheable metadata. An authenticated
cursor fixes the upper UUID bound for the export. The projection includes ready attachments
whose task Storage has not fenced for permanent purge. Task owns the current visibility
decision. Resolution returns the retained terminal version of a deleted attachment.

The signed Billing system identity can page `GET /internal/v1/billing-attachment-usage`.
It uses the signed organization and a separate cursor scope. Each returned row carries the
verified ready bytes or a retained terminal version. A task purge changes measured usage when
Storage commits the attachment deletion. The endpoint and its refusals are private and uncacheable.

With byte admission enabled, authenticated finalization and Intake verification add the actual
verified bytes under the same tenant transaction lock. The quota counts ready files and verified
Intake reservations. A tenant starts at the legacy Free baseline of 2,000,000,000 bytes, Billing's version zero, and uses its
latest accepted Billing projection when present, such as the current Free allowance of
5,000,000,000 bytes Billing commits at the next version when it migrates the organization. A claim transfers its reservation to a ready
file atomically. A verified reservation lasts until the authoritative claim or release. A new
upload also charges the declared size of every outstanding Attachment and Intake staging
capability. Its allowance remains charged until the signed deadline, including after upload
completion or a terminal Task decision. A start or completion refused by byte admission returns
the opaque `409 attachment.storage-quota-exceeded` problem.

The P4 routes are defined in `openapi/internal/storage-service.yaml`.

| Route                                                                     | Purpose                              |
| ------------------------------------------------------------------------- | ------------------------------------ |
| `GET /internal/v1/tasks/{taskKey}/attachments`                            | Page through ready attachments       |
| `POST /internal/v1/tasks/{taskKey}/attachments`                           | Reserve a signed upload              |
| `GET /internal/v1/tasks/{taskKey}/attachments/{attachmentId}`             | Read ready metadata                  |
| `POST /internal/v1/tasks/{taskKey}/attachments/{attachmentId}/completion` | Verify and finalize the upload       |
| `GET /internal/v1/tasks/{taskKey}/attachments/{attachmentId}/download`    | Sign a ready attachment download     |
| `DELETE /internal/v1/tasks/{taskKey}/attachments/{attachmentId}`          | Remove metadata and schedule cleanup |
| `GET /internal/v1/attachments/largest`                                    | Page through the largest ready files |

Every call requires a signed API gateway token for a user in the verified organization. The
gateway uses the single-snapshot Task attachment access check before calling. Reads can include a readable
archived task. Mutations require edit access and an active task and list. Completion is bound
to the account that reserved the upload. The largest-files route is an internal quota input for
an authorized organization owner or administrator.

| Intake route                                                                                  | Purpose                           |
| --------------------------------------------------------------------------------------------- | --------------------------------- |
| `POST /internal/v1/intake-publications/{publicationId}/attachments`                           | Sign a Task-allocated upload      |
| `POST /internal/v1/intake-publications/{publicationId}/attachments/{attachmentId}/completion` | Verify and pin the immutable copy |

Both intake operations require a signed API gateway system token with the organization returned by
Task. The gateway authorizes the exact publication, draft and attachment with Task before calling.
Storage returns only the published response fields with `Cache-Control: no-store`.

## Events emitted

- `file.uploaded.v1` when a verified object becomes a ready attachment.
- `file.deleted.v1` when a ready attachment is removed manually or by a task purge.
- `intake.attachment-verified.v1` when the tenant transaction pins a verified intake copy.

Facts carry the organization, actor, file ID, stable task key, verified byte count and attachment
version. Finalizing a ready upload again or expiring an unfinished reservation adds no fact.
The outbox assigns the event ID and occurrence time in the tenant transaction. Consumers can
reconcile file state by organization, file ID and version using the published Storage facts.
The intake verification actor is the Storage system. It carries only the organization,
publication and reserved attachment identifiers. Verification alone neither attaches the object to
a task nor adds bytes to the ready file count.

## Events consumed

- `task.purged.v1` records the permanent revocation of the task key and schedules bounded cleanup
  of pending and ready attachments in that organization. Duplicate delivery has a single effect.
- `intake.attachment-claimed.v1` and `intake.attachment-released.v1` record the authoritative Task
  decisions, including decisions that arrive before the reservation is seen locally.
- `subscription.changed.v1` applies the Billing snapshot to the tenant's byte entitlement.

The broker's Task publisher permission authorizes the subject. The envelope actor identifies the
cause of the purge and is carried forward to the resulting deletion facts. The durable
`storage-service__record-task-purge` consumer replays retained events and commits the processed ID,
the version for the individual task key and the cleanup request in one tenant transaction. Database
failures retry after 1 s, 5 s, 30 s and 2 min. Invalid deliveries and a fifth failure reach
`EVENTS_DLQ`. Operators inspect the affected delivery and replay the original Task fact after
correcting the cause.

The separate `storage-service__claim-intake-attachment` and
`storage-service__release-intake-attachment` durables replay retained decisions from the Task system
actor in the delivery deduplication transaction. A claim binds an elected copy only if the task
purge fence permits it. A ready anonymous attachment has a null account author and the Storage
system actor on its `file.uploaded.v1` fact. A release suppresses a later start or verification.

The broker grants publication of `evt.subscription.changed.v1` to Billing. The
`storage-service__apply-storage-byte-entitlement` durable checks the Billing system actor and the
delivery tenant, replays retained snapshots, and commits the processed ID and entitlement within
one tenant transaction. Older snapshots and exact replays are acknowledged. Conflicting and
invalid snapshots or decreases outside the canonical Free return follow the kit's retry and
dead-letter policy. Enable
`STORAGE_BILLING_ENTITLEMENTS_ENABLED` after the broker permissions are deployed. Snapshot
consumption can start before enabling `STORAGE_BYTE_QUOTA_ENABLED`.

A snapshot the durable never applies (a dead letter, retries used up, a release that refused it, a
first snapshot of an organization without a projection) would otherwise leave the projection
behind Billing until the next subscription change. The system schedule
`storage.reconcile-storage-entitlements` (every ten minutes in UTC, queue declared in
`src/config/job-queues.ts` and provisioned by the migrator, 300 s expiry) recovers it from Billing's
signed `getBillingEntitlementInternal` (`openapi/internal/billing-service.yaml`), which allows the
issuer `storage-service` with its own `system` actor and the organization claim
(`ReconcileStorageEntitlements`):

- **Organizations.** Those with a projection and those with Storage activity without one (an
  attachment or an Intake reservation), each once, in id order: one read-only system statement a
  page of 100, on the primary key of `storage_byte_entitlements` and skip scans of the primary keys
  of `attachments` and `intake_attachments` (one index probe per organization). An organization
  without any row has no usage to admit against; its first upload makes it visible to the next pass.
- **State.** The cursor and the retries live in the singleton row of
  `storage_entitlement_reconciliation_cursors` (`migrations/0010_entitlement_reconciliation_cursor.sql`,
  forced system-only policy, as `attachment_reconciliation_cursors`): a run claims it with a 300 s
  lease (`insert … on conflict do update` only when no live lease holds it), saves it after every
  organization by compare-and-set on its lease, and releases it at the end. A run that finds it held
  does nothing; a worker that stops without releasing it leaves it to the next one once the lease
  ends, which resumes after the last organization saved; a write under a lost lease changes nothing
  and stops that run. The release clears the lease and saves the state only while the lease is still
  live, so a worker whose lease expired never overwrites the progress of the next one.
- **A run.** It first retries at most 20 failed organizations (a tenth of its budget), from the head
  of the list; one that fails again goes to the back, for three runs in all, then waits for the next
  pass of the cursor; at most 100 are kept. It then moves the cursor on, wrapping after the last
  organization; 200 organizations at most. For each it asks Billing outside any transaction, then
  applies the snapshot through `ApplyStorageEntitlement`, under the tenant storage quota lock with the
  same classifier as the event: only a strictly newer version changes the projection, and an
  organization without a projection gets its first one. The cursor moves past an organization only
  once the run is done with it.
- **Deadline.** A run takes no new organization after 240 s, well inside the expiry; the same signal
  reaches the Billing call in flight, whose per-call timeout (2 s) the internal client enforces.
- **Billing's answers.** The reconciliation has its own internal client and circuit breaker, whose
  `fetch` reads each `2xx` answer whole inside the call, so the client's per-call timeout covers a
  body that stalls and its breaker counts it; an answer over 64 KiB, which the contract never gives,
  is a `502`. Any other answer but the `503` below, a `401` or a `403` included, reaches the client
  untouched. A `503` whose problem code is `billing.*` (`billing.unavailable`: Billing cannot establish
  that organization's state) is relayed to that client as a `409`, so an answer about one
  organization never opens the breaker nor is retried; only its first 8 KiB are read, and a larger
  one stays a plain `503`. A stall, a lost connection or another server error still counts. An
  organization Billing confirms nothing for, or whose application fails, is logged at `warn` by id
  only and retried; so is one whose snapshot conflicts with the projection or lowers it outside a
  Free return (reported, not retried).
- **Run-wide answers.** Two answers hold for every organization and stop the run at once, before
  the organization in hand, which the cursor does not pass and whose retry is not charged:
  - **an open circuit breaker** (`upstream.circuit-open`, Billing was not asked): one `warn`
    (`reason: circuit-open`); the next run resumes at the first organization left unchecked. When
    the request of the organization in hand opened it (its half-open trial or first attempt failed,
    and the retry met the reopened breaker: the wrapped `fetch` counts the requests sent), that
    organization is charged a failure, retried as any other, and the run stops before the next one,
    so a failing organization never pins the run;
  - **Billing refusing Storage itself**: its token (`upstream.unauthorized`), or its issuer or actor
    (`403 auth.issuer-not-allowed`, `auth.actor-not-allowed`): one `error` (`reason: storage-refused`)
    with the service and the count only, never a token nor a body.

  The per-organization `warn` of the organizations passed over before either is logged as well.
  `STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED` (default `false`, in `.env.example` and
  `deploy/compose.yaml`) schedules it; it then requires `BILLING_SERVICE_URL`
  (`STORAGE_BILLING_SERVICE_URL` in cadenway-ops) and `STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK`,
  the secret Ed25519 key Storage signs with as `storage-service`. Off, every replica removes the
  persisted schedule at start-up (`JobScheduler.unschedule`, key `ten-minutes`), so no new run is
  enqueued and no worker takes one; the kit offers no removal of the runs already queued, which wait
  until their retention ends, or run once, harmlessly, when the switch is on again. **Before enabling
  it**, cadenway-ops provisions both settings and billing-service trusts the public half of that key
  for the issuer `storage-service`; until then Billing refuses the token and each run stops at once
  with its `error`.

Organization deletion calls `FenceOrganizationAttachments` in the tenant transaction that records
`organization.deleted.v1` (or its recovery) and commits a row of
`attachment_organization_tombstones`, never removed. From then on every tenant transaction of the
module (attachment, Intake and cleanup units of work, and the reader of ready attachments) refuses
the organization with
`AttachmentOrganizationDeleted` before any statement: routes answer `404 attachment.not-found`, and
a late `task.purged.v1`, Intake decision or `subscription.changed.v1` is acknowledged without
effect. The cleanup discoveries and the entitlement reconciliation skip a fenced organization.

`EraseOrganizationAttachments` then erases the organization in bounded, idempotent steps, each
reading what is left as its progress. A permanent erasure removes every version and delete marker
whenever the bucket's versioning is `Enabled` or `Suspended` (`GetBucketVersioning`, read afresh
at every erasure call, never reused), whatever `S3_ERASE_TRANSIENT_VERSIONS` says, which governs transient cleanup
only; a bucket that never had versioning loses its current objects. A versioning state that cannot
be read, or object storage that is not configured, fails the step, which retries after a backoff.
`objects` erases a page under `org/<organizationId>/` and its restore proofs under
`attachment-restore-pins/org/<organizationId>/`; `intake-objects` erases the opaque `intake/` keys
(staging key and `intake/` candidates) of 5 reservations, deleting each reservation with its
candidates and claims as soon as its keys are erased; `records` deletes 500 rows at a time of the
attachment facts of the outbox the relay will never send again (`sent` or `failed`; a `pending` or
`leased` one stays for the relay), then of the upload claims, candidates, attachments, task
tombstones, Intake claims, candidates and reservations, and byte entitlement of the organization,
then removes it from the retries of the entitlement reconciliation. While a `pending` or
`leased` fact of the organization remains, the phase does not complete: it fails with
`AttachmentFactsUnsent` and retries after a backoff, deleting the fact once the relay has sent it
or given it up, so no payload survives the erasure. The Search and Billing exports, read by their
system actors, keep their own rules until the rows are erased. A step stays well inside the
five-minute lease its caller extends between steps. No fact is emitted per erased item. Erasure
refuses an organization without the fence. The storage principal needs `s3:GetBucketVersioning`.

## Invariants

- An upload authorizes a five-minute multipart POST to one staging key in the organization prefix
  `org/<organizationId>/`, with a fixed media type and a file length bounded by the declared byte
  count, up to 25 MiB. The staging length must match the declaration before a copy is attempted.
  The declared type must match the registered type of the final filename extension.
- Finalization verifies the stored length and media type against the reservation. It checks up
  to the first 4 KiB using `file-type` and resolves the type from the detected format. For
  `text/plain` with no binary signature, it checks for UTF-8 without NUL. The verification applies
  to the same bytes that are made ready.
- Lists, metadata and downloads expose only ready attachments within the authorized task or
  organization scope. Deletion and task purge stop new signed downloads.
- Signed downloads use `Content-Disposition: attachment`. HTML and SVG are never served inline.
  Keep signed URLs, upload fields and storage object keys out of logs, traces and published facts.
- Intake staging keys use `intake/<uuid>` without a tenant or publication identifier. The received
  organization scopes all database access and the eventual ready file uses a verified tenant key.
  Storage persists the exact signed deadline with the receipt and checks it before copying and
  before electing a new pin. A pinned copy remains until Task makes its terminal decision even
  after the draft expires.

## Transactions

Search exports read the upper bound and page in an organization-scoped `REPEATABLE READ READ
ONLY` snapshot. Search resolution reads the attachment rows and their task purge fences in one
organization-scoped query.

The Billing usage reader uses a tenant snapshot and a fixed upper attachment ID. It reads the
verified size of a ready attachment and the terminal version of a previously ready attachment.
A task purge leaves the attachment in measured usage until Storage commits its deletion.

Byte admission and the internal `ApplyStorageEntitlement` command share the tenant storage quota
lock under `READ COMMITTED`. Admissions read usage and the effective limit in a single statement
after the lock. A newer Billing snapshot can lower the ceiling to a Free allowance when it
declares the Free plan with a canonical allowance (`@cadenway/contracts` 0.52.0): at version zero
only the legacy baseline of five seats and 2,000,000,000 bytes; at a committed version the current
Free allowance of ten seats and 5,000,000,000 bytes, or the former one, which Billing committed
before it migrated the organization. A Free snapshot with any other limits is invalid. Its version is recorded even if an
intermediate snapshot was missed. A replay of the current version and limit succeeds without a
write. An older version, conflicting replay or another decrease leaves the projection in effect.
After applying a lower limit, admission refuses additional bytes that would exceed the ceiling.
Existing files and verified Intake reservations keep their lifecycle and count toward usage.

Each lifecycle write owns its organization transaction. Finalization, deletion or purge cleanup
commits the metadata change, the outbox fact when applicable and any pending cleanup work together.
Calls to object storage run outside database transactions. Finalization rechecks the reservation
under the same database lock as task revocation before committing, and concurrent completions
must preserve the first accepted object and fact. A quota denial makes only that active copy
eligible for the next sweep and leaves its reservation available for another attempt. The denial
is returned after the cleanup work commits. Erasing a missing object is a successful cleanup retry.

The reservation commits a short signing lease and validates its ownership before persisting the
signed expiry and encrypted response. The scheduled pg-boss sweep scans due work in bounded pages
and enters the tenant scope before changing attachment state or appending facts. It fences an
object before erasing it and acknowledges the selected generation after confirmation. A separate
leased scan advances through physical keys in the object store and requeues known late writes.
The storage principal needs `s3:ListBucket` for the configured attachment bucket.
The same schedules drain expired encrypted receipts from both paths and reconcile the separate
`org/` and opaque `intake/` inventories under independent cursor leases. The object storage policy
needs to allow listing both prefixes when intake uploads are enabled.

On a versioned attachment bucket, enable `S3_ERASE_TRANSIENT_VERSIONS` to inventory and erase
transient history as well as current objects. Finalization copies the exact version observed by
the staging metadata request when the provider returns its version ID. The storage principal needs
`s3:ListBucketVersions`, `s3:GetObjectVersion` and `s3:DeleteObjectVersion`, and must be able to read
and write the proof prefix below. Hidden versions or delete markers requeue only transient ledger entries and
legacy keys identifiable as staging. This includes keys an older cleanup masked with a delete marker.
The cleanup worker removes explicit
versions and markers only after it commits a fence. Elected and unclassified pre-migration
objects keep their history. An unclassified candidate is protected if an earlier completion
wrote its zero-byte proof under `attachment-restore-pins/` before publishing the election. Keep
the current proof objects outside expiration rules while their attachment history may be
restored. The proofs are separate from the database and survive a rewind to before the election.
If a backup contains a legacy candidate with no recorded retention policy, the additive migration
gives it conservative preservation. Older service versions continue to use the same key shapes
and leave the retention column's preservation default in effect for newly inserted rows.

## Decisions

- Use the stable task key for attachment ownership through task moves. Storage does not import
  task-service data or resolve task permissions.
- Sign transfers for the browser-facing object storage endpoint. Keep staged and finalized
  objects separate. Schedule staged object cleanup after expiry even if finalization has succeeded.
  The optional local one-shot transport commits a durable admission before one staged write and
  keeps the staging key for an additional 15 seconds after the transfer deadline.
- Validate the object storage settings together at startup. In a local mode with all storage
  settings absent, starts, downloads and verification report object storage unavailable.
- The entitlement table is additive. Older application versions continue to enforce their
  Free ceiling while the projection remains available for the next deployment.
