import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

const versionPageSize = 100;
const erasureBatchLimit = 10;

/** Returns an immutable version ID and excludes S3's mutable null version slot. */
export function immutableS3VersionId(value: string | undefined): string | undefined {
  return value === '' || value === 'null' ? undefined : value;
}

/** Uses the private restore-evidence namespace shared by attachment and profile media. */
export function restoreProofKey(key: string): string {
  return 'attachment-restore-pins/' + key;
}

async function listBoundedVersions(
  storage: S3Client,
  bucket: string,
  key: string,
  limit: number,
  signal: AbortSignal,
) {
  const page = await storage.send(
    new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key, MaxKeys: limit }),
    { abortSignal: signal },
  );
  const versions = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])];
  if (
    typeof page.IsTruncated !== 'boolean' ||
    versions.length > limit ||
    (page.IsTruncated && versions.length === 0) ||
    versions.some(({ Key }) => !Key?.startsWith(key))
  ) {
    throw new Error('Invalid object version listing.');
  }
  return versions;
}

/** Looks for an exact key even when S3's current generation is a delete marker. */
export async function hasS3ObjectHistory(
  storage: S3Client,
  bucket: string,
  key: string,
  signal: AbortSignal,
): Promise<boolean> {
  const versions = await listBoundedVersions(storage, bucket, key, 1, signal);
  return versions.some(({ Key }) => Key === key);
}

/**
 * Erases one bounded page of everything under a prefix of a deleted owner: every version and
 * delete marker when `versions` is on (`S3_ERASE_TRANSIENT_VERSIONS`), the current objects
 * otherwise, which erases them for good on a bucket without versioning. Each page restarts from
 * the first key, so a page repeated after a failure skips nothing.
 *
 * @returns Whether the prefix was already empty.
 */
export async function eraseS3PrefixPage(
  storage: S3Client,
  bucket: string,
  prefix: string,
  versions: boolean,
  signal: AbortSignal,
): Promise<boolean> {
  const options = { abortSignal: signal };
  let objects: { Key: string; VersionId?: string }[];
  if (versions) {
    const page = await storage.send(
      new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, MaxKeys: versionPageSize }),
      options,
    );
    const listed = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])];
    if (typeof page.IsTruncated !== 'boolean' || (page.IsTruncated && listed.length === 0)) {
      throw new Error('Invalid object version listing.');
    }
    objects = listed.map(({ Key, VersionId }) => {
      if (!Key?.startsWith(prefix) || !VersionId) throw new Error('Invalid object version.');
      return { Key, VersionId };
    });
  } else {
    const page = await storage.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: versionPageSize }),
      options,
    );
    const listed = page.Contents ?? [];
    if (typeof page.IsTruncated !== 'boolean' || (page.IsTruncated && listed.length === 0)) {
      throw new Error('Invalid object listing.');
    }
    objects = listed.map(({ Key }) => {
      if (!Key?.startsWith(prefix)) throw new Error('Invalid object key.');
      return { Key };
    });
  }
  if (objects.length === 0) return true;
  const result = await storage.send(
    new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }),
    options,
  );
  if (result.Errors?.length) throw new Error('Object erasure is incomplete.');
  return false;
}

/** Erases only listed versions of a fenced key, in a bounded and retryable operation. */
export async function eraseS3ObjectVersions(
  storage: S3Client,
  bucket: string,
  key: string,
  signal: AbortSignal,
): Promise<void> {
  const options = { abortSignal: signal };
  for (let batch = 0; batch <= erasureBatchLimit; batch++) {
    // Start from the first page after each deletion to avoid skipping partially deleted versions.
    const page = await listBoundedVersions(storage, bucket, key, versionPageSize, signal);
    const versions = page
      .filter(({ Key }) => Key === key)
      .map(({ VersionId }) => {
        if (!VersionId) throw new Error('Object version has no identifier.');
        return { Key: key, VersionId };
      });
    if (versions.length === 0) return;
    if (batch === erasureBatchLimit) break;
    const result = await storage.send(
      new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: versions, Quiet: true } }),
      options,
    );
    if (result.Errors?.length) break;
  }
  throw new Error('Object version erasure is incomplete.');
}
