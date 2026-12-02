/**
 * Step of the erasure of a deleted organization, in order: the objects under its prefix, the
 * opaque Intake objects of its reservations, its logo media, then its attachment rows.
 */
export type OrganizationErasurePhase =
  'attachment-objects' | 'intake-objects' | 'logos' | 'attachment-records';
