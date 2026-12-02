# Organization deletion

## Purpose

Owns the deletion state of each organization Storage heard of, the permanent tombstone of each
organization deleted for good, the leased erasure of its data and the recovery of missed deletions.
It owns no attachment, image or import record: Attachments, Profile Media and Import sources fence
and erase their own data through their public operations.

## Public entry points

| Entry point | Consumers |
| ----------- | --------- |
| None        | None      |

## Owned tables

| Table                           | Purpose                                                                     |
| ------------------------------- | --------------------------------------------------------------------------- |
| `organization_deletions`        | Deletion state by `deletionSequence`, tombstone and erasure phase and lease |
| `organization_deletion_cursors` | System-owned cursor and lease of the recovery of missed deletions           |

`organization_deletions` uses forced organization isolation; the erasure worker reads and leases
it in system transactions, on the partial index of the deleted organizations not yet erased. The
cursor uses a forced system-only policy. Both come from
`migrations/0011_organization_deletion.sql`, with `attachment_organization_tombstones` of
Attachments. Rows are never removed.

## API

None. The recovery calls `GET /internal/v1/deleted-organizations` of organization-service
(`listDeletedOrganizationsInternal`, `openapi/internal/organization-service.yaml`), signed with the
`system` actor `storage-service`, the issuer, and no organization, role or scope.

## Events emitted

None. The erasure emits no event per erased item.

## Events consumed

From organization-service (`asyncapi/organization-service.yaml`, `@cadenway/contracts` 0.56.0),
while `STORAGE_ORGANIZATION_DELETION_ENABLED` is on, each through its retained durable, in the
delivery transaction deduplicated on the event id:

| Event                                | Durable                                                   | Effect                                          |
| ------------------------------------ | --------------------------------------------------------- | ----------------------------------------------- |
| `organization.deletion-scheduled.v1` | `storage-service__record-organization-deletion-scheduled` | Records the state by `deletionSequence`         |
| `organization.deletion-cancelled.v1` | `storage-service__record-organization-deletion-cancelled` | Records the state by `deletionSequence`         |
| `organization.deleted.v1`            | `storage-service__erase-deleted-organization`             | Tombstone, fences, erasure due after 10 minutes |

Storage has no state effect of its own on a scheduling or a cancellation: the membership proof of
organization-service refuses the organization during the grace period. The deletion requires the
system actor `organization-service` and the delivery tenant. The broker grants the storage user the
three durables on `evt.organization.deletion-scheduled.v1`, `evt.organization.deletion-cancelled.v1`
and `evt.organization.deleted.v1`.

## Invariants

- A scheduling or a cancellation changes the state only when its `deletionSequence` is greater than
  the highest applied; an older or repeated one changes nothing, so a cancellation that arrives
  before its scheduling keeps the scheduling from applying.
- `organization.deleted.v1` is final and wins whatever was applied; a deletion found in the export
  carries no sequence and keeps the one applied. Once deleted, every later deletion event of the
  organization changes nothing, and the fences of Attachments and Profile Media drop every other
  event of it. The fence of Import sources refuses every later signing in it.
- The tombstone and the three fences commit in one tenant transaction, joined by the public
  operations of Attachments, Profile Media and Import sources. The erasure starts ten minutes later, after every signed upload
  (five minutes, fifteen more seconds for the local one-shot transfer) and object copy (ten
  seconds) admitted before the fence can have written, so nothing appears behind it.

## Transactions

The three events and the recovery take a transaction lock of the organization's deletion state,
which exists before its row, then read and write the row in the tenant transaction.

`storage.erase-deleted-organizations` (every minute in UTC, 900 s expiry) leases one due
organization at a time in a system transaction (5 minute lease, `for update skip locked`), then runs
its phases in order, each a sequence of bounded idempotent steps in the tenant context of the
organization: `attachment-objects`, `intake-objects` (then the import sources), `logos`,
`attachment-records`. After each step
it saves the phase to resume and extends the lease by compare-and-set; a write under a lost lease
changes nothing and stops that organization. A worker that stops leaves the organization to the
next one once its lease ends, which resumes the saved phase. A failed step gives the organization
back after a one-minute backoff and the run goes on with the next one. Organizations take turns: a
turn ends after 20 steps or 60 seconds (the step in progress completes), and the organization goes
back behind every other due one (claims order by `coalesce(leased_until, erase_after)`, the end of
the last turn or the delay before the first, on the partial index of the same expression), so a large organization never takes every slot; a run takes at most 20 turns.
Each step of Attachments, Profile Media and Import sources saves its own progress per object or reservation and
stays well inside the lease. `erased_at` marks the erasure complete. The erasure reads only
`organization_deletions`: a recorded deletion is erased, and an interrupted erasure resumed, whether
or not the export of organization-service answers.

`storage.recover-deleted-organizations` (every ten minutes in UTC, 300 s expiry, 240 s budget)
leases the single recovery cursor, reads up to 20 pages of 100 tombstones after it, applies each as
its `organization.deleted.v1` would be in the tenant context of its organization, and saves the
cursor after each page. The page that answers `nextCursor: null` is read again by the next run, so a
deletion committed later is found; a `400` on a saved cursor starts the scan over. Besides, once a
day (`last_full_scan_at` older than 24 hours) the recovery reads the export again from the first
page, over as many runs as it takes (`full_scan_started_at` marks the scan in progress). A
tombstone whose application fails never holds the others back: it is kept with the cursor in
`retries` (at most 100, once per organization), tried again at the start of each run, and the page
goes on; the cursor moves past a page only once each of its tombstones is applied or kept, and when
the list is full the run stops before the failed tombstone, whose page the next run reads again. Organization calls
run outside any transaction.

At every start-up, before the service accepts requests and whatever
`STORAGE_ORGANIZATION_DELETION_ENABLED` says, `ReconcileImportSourceFences` pages through the
organizations recorded as deleted (100 at a time) and confirms the import fence of each through the
public `FenceOrganizationImportSources`, in its tenant context. A failure stops the start-up.

## Decisions

- `STORAGE_ORGANIZATION_DELETION_ENABLED` (default `false`) subscribes the durables and schedules
  both jobs; off, every replica removes both persisted schedules at start-up. On, it requires
  `ORGANIZATION_SERVICE_URL` and `STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK`, whose public key
  organization-service trusts for the issuer `storage-service`. cadenway-ops grants the durables
  and `s3:GetBucketVersioning` before it is turned on. Without object storage, the erasure fails and
  retries: the service has no mode that proves nothing was ever stored.
- One module orchestrates and the owners erase: Attachments, Profile Media and Import sources keep their fences and
  their erasure rules, and this module calls them through consumer-owned ports bound in composition.
- The bucket is the progress of the object phases and the tables that of the row phases, so no
  key cursor is persisted; only the phase is.
