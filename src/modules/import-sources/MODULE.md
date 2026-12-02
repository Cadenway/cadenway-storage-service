# Import sources

## Purpose

Owns the temporary files uploaded for an import (`openapi/public/imports.yaml`):

- the signed transfer the gateway asks for after task-service reserved the upload;
- the reads of task-service during the analysis and the run of the import;
- the erasure when the import ends, and at the latest 48 hours after the transfer expired.

It does not own attachments: an import source creates no attachment metadata or fact, counts
toward no storage quota and appears in no Billing usage snapshot or Search projection.

## Public entry points

| Entry point | Consumers |
| ----------- | --------- |
| None        | None      |

## Owned tables

| Table            | Purpose                                                                 |
| ---------------- | ----------------------------------------------------------------------- |
| `import_sources` | Declaration, status, cleanup due time and the encrypted signed response |

Forced row-level security isolates each organization.

## API

The HTTP surface follows `openapi/internal/storage-service.yaml` in the installed contracts.

| Route                                                  | Caller                                    | Purpose                     |
| ------------------------------------------------------ | ----------------------------------------- | --------------------------- |
| `POST /internal/v1/import-sources/{uploadId}/transfer` | `api-gateway`, actor `user`               | Sign or replay the transfer |
| `GET /internal/v1/import-sources/{uploadId}/content`   | `task-service`, system actor task-service | Stream the verified file    |
| `DELETE /internal/v1/import-sources/{uploadId}`        | `task-service`, system actor task-service | Fence and erase the source  |

Every route requires the organization of the token and answers `no-store`. A source of another
organization answers `404 import-source.not-found`. While `STORAGE_IMPORTS_ENABLED` is off (the
default), the three routes answer `503 storage.unavailable`.

## Events emitted

None.

## Events consumed

None.

## Invariants

- Objects live under `import-sources/`, outside `org/`, `intake/` and `profile-media/`. The browser
  writes `import-sources/staging/<organizationId>/<uploadId>`; reads serve the write-once copy
  `import-sources/stored/<organizationId>/<uploadId>` of one verified staged version.
- The transfer is signed by the staging signer shared with the attachments: one staging key, the
  declared media type (`application/json` with a `.json` name, `text/csv` with a `.csv` name), 1
  byte to the declared length, 20 MiB at most, expiring on a whole second, never after the
  reservation's expiry and at most five minutes after signing. The local relay requires the exact
  length.
- A repeat of the same declaration by the same uploader returns the original response; another
  declaration or uploader answers `422 idempotency.key-reused`. A first signing after the
  reservation expired, or any signing after the deletion, answers `409 import-source.upload-expired`.
- A read checks the object's length and media type against the declaration and refuses a binary
  signature in its first 4 KiB (`409 import-source.upload-metadata-mismatch`). A file that never
  arrived answers `409 import-source.upload-not-ready`. Task-service judges UTF-8, JSON and CSV.
- A live source is due for cleanup 48 hours after its transfer expiry; a deleted one 15 seconds
  after that expiry, or at once when it has passed. Erasure removes both keys for good, every
  version on a versioned bucket.

## Transactions

Signing runs in the organization's tenant transaction under the row lock: signing is local, so
concurrent equivalent requests wait and replay the first response instead of answering
`request-in-progress`. Reads load the row, then open the objects outside the transaction. A
deletion commits its fence first, then erases the keys; a failed erasure answers 503 and
task-service retries. The cleanup job `storage.clean-import-sources` claims due rows in system
transactions, pushing each due time five minutes ahead as a lease, erases the keys outside the
transaction, and deletes the row only if no deletion moved its due time since the claim.

## Decisions

- Copy the staged version to a write-once key on the first read, so a provider-signed form
  submitted again before its expiry never changes the bytes task-service reads.
- Keep the sealed signed response in the row, encrypted with the upload receipt keyring and bound
  to the organization, upload id and declaration.
- Run the cleanup every minute whenever object storage is configured, whatever
  `STORAGE_IMPORTS_ENABLED` says, so files uploaded before the switch went off are still erased.
