/** One page of the tombstones organization-service exports, or a cursor it no longer accepts. */
export type DeletedOrganizationPage =
  | {
      readonly kind: 'page';
      readonly items: readonly {
        readonly organizationId: string;
        readonly deletedAt: Date;
      }[];
      readonly nextCursor: string | null;
    }
  | { readonly kind: 'invalid-cursor' };
