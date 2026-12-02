/** The verified organization of task-service's system call and the source to delete. */
export interface DeleteImportSourceInput {
  // #region Properties
  /** Organization of the verified internal token. */
  readonly organizationId: string;

  /** Upload id allocated by task-service. */
  readonly uploadId: string;

  /** Aborts the object storage requests when the request ends. */
  readonly signal: AbortSignal;
  // #endregion
}
