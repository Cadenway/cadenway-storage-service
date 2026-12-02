/**
 * Step of the erasure of a deleted organization's attachments, in order: the objects under its
 * `org/<organizationId>/` prefix and their restore proofs, the opaque Intake objects found through
 * its reservations, then its rows.
 */
export type AttachmentErasurePhase = 'objects' | 'intake-objects' | 'records';
