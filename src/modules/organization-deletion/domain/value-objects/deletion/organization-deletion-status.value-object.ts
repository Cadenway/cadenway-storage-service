/**
 * State of the deletion of an organization as Storage recorded it: scheduled, cancelled, or
 * deleted for good, which is final.
 */
export type OrganizationDeletionStatus = 'scheduled' | 'cancelled' | 'deleted';
