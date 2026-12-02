# Import sources

## Purpose

Owns the temporary files uploaded for an import (`openapi/public/imports.yaml`):

- the signed transfer the gateway asks for after task-service reserved the upload;
- the reads of task-service during the analysis and the run of the import;
- the erasure when the import ends, and at the latest 48 hours after the transfer expired;
- the fence and erasure of the import sources of an organization deleted for good.

It does not own attachments: an import source creates no attachment metadata or fact, counts
toward no storage quota and appears in no Billing usage snapshot or Search projection.

## Public entry points

| Entry point                                       | Consumers             |
| ------------------------------------------------- | --------------------- |
| `import-sources.module`                           | organization-deletion |
| `public/source/fence-organization-import-sources` | organization-deletion |
| `public/source/erase-organization-import-sources` | organization-deletion |

## Owned tables

| Table                               | Purpose                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------ |
| `import_sources`                    | Source or tombstone, status, promotion marker, stored ETag, sealed grant |
| `import_source_organization_fences` | Organizations deleted for good, where nothing is signed any more         |

Forced row-level security isolates each organization.

## API

The HTTP surface follows `openapi/internal/storage-service.yaml` in the installed contracts.

| Route                                                  | Caller                                    | Purpose                     |
| ------------------------------------------------------ | ----------------------------------------- | --------------------------- |
| `POST /internal/v1/import-sources/{uploadId}/transfer` | `api-gateway`, actor `user`               | Sign or replay the transfer |
| `GET /internal/v1/import-sources/{uploadId}/content`   | `task-service`, system actor task-service | Stream the verified file    |
| `DELETE /internal/v1/import-sources/{uploadId}`        | `task-service`, system actor task-service | Fence and erase the source  |

Every route requires the organization of the token and answers `no-store`. A source of another
organization, deleted or past its retention answers `404 import-source.not-found`. While
`STORAGE_IMPORTS_ENABLED` is off (the default), the three routes answer `503 storage.unavailable`;
when it is on, start-up requires the `task-service` issuer in the merged trust map.

## Events emitted

None.

## Events consumed

None.

## Invariants

- Objects live under `import-sources/`, outside `org/`, `intake/` and `profile-media/`. The browser
  writes `import-sources/staging/<organizationId>/<uploadId>`; reads serve the write-once copy
  `import-sources/stored/<organizationId>/<uploadId>`.
- The transfer is signed by the staging signer shared with the attachments, for exactly the
  declared length (the hosted policy's minimum and maximum are both the declared size; the
  attachments keep 1 byte to their size), the declared media type (`application/json` with a
  `.json` name, `text/csv` with a `.csv` name), 20 MiB at most, expiring on a whole second, never
  after the reservation's expiry and at most five minutes after signing. A first signing refuses a
  reservation expiring more than one hour ahead.
- A repeat of the same declaration by the same uploader returns the original response; another
  declaration or uploader answers `422 idempotency.key-reused`. A first signing after the
  reservation expired, after the deletion of the upload id, or in an organization deleted for good
  answers `409 import-source.upload-expired`.
- A deletion of an upload id never signed leaves a tombstone for 48 hours on the same primary key a
  first signing inserts, so a delayed or concurrent first signing is refused.
- Publication inspects one staged version (length, media type, and no NUL or control character
  other than tab, line feed, form feed and carriage return in its first KiB) and copies exactly
  that version, by ETag and version, to the write-once key. A rejected transfer publishes nothing,
  so a corrected one under the same grant can still pass. Nothing arrived answers
  `409 import-source.upload-not-ready`; a rejected transfer `409 import-source.upload-metadata-mismatch`.
  Task-service judges UTF-8, JSON and CSV.
- Reads stop, and the erasure is due, one hour before the 48-hour retention ends. A deleted source is
  due 15 seconds after its transfer expiry, or at once when it has passed. Erasure removes both keys
  for good, every version on a versioned bucket.

## Transactions

The first signing and a deletion contend on the source's primary key with
`insert … on conflict do nothing`: the loser waits for the winner's commit, then honors it. Signing
is local and runs under the row lock, so concurrent equivalent requests replay the first response
instead of answering `request-in-progress`. It also holds the organization's import fence in shared
mode (`pg_advisory_xact_lock_shared`); the organization fence takes it exclusively.

A first read records `promotion_started_at` in a committed transaction before any copy, then
records `stored` with the copy's ETag, or clears the marker when nothing was published. An
ambiguous promotion keeps its marker. The cleanup job `storage.clean-import-sources` claims due
rows in system transactions, pushing each due time five minutes ahead as a lease, but never a row
whose promotion started less than two minutes ago; it erases both keys outside the transaction and
deletes the row only if no deletion moved its due time and no promotion restarted since the claim.

`FenceOrganizationImportSources` joins the tenant transaction that records `organization.deleted.v1`:
it records the fence and deletes every source. `EraseOrganizationImportSources` waits for any
recent promotion, erases one page under each prefix of the organization, then forgets the sources
in batches of 100.

## Decisions

- Copy an inspected staged version to a write-once key on the first read, so a provider-signed form
  submitted again before its expiry never changes the bytes task-service reads.
- Keep the sealed signed response in the row, encrypted with the upload receipt keyring and bound
  to the organization, upload id and declaration.
- Check text, not magic numbers: a CSV header such as `BM,` or `MZ,` is valid text.
- Run the cleanup every minute whenever object storage is configured, whatever
  `STORAGE_IMPORTS_ENABLED` says, so files uploaded before the switch went off are still erased.
- Erase an organization's import sources in the `intake-objects` phase of the organization
  erasure, after the Intake objects: both are transient uploads, and the phase list recorded in
  `organization_deletions` stays unchanged.
