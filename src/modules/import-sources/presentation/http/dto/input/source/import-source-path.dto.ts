import { DeleteImportSourceInternalParams } from '@cadenway/contracts/validators/internal/storage-service';
import { zodDto } from '@cadenway/nest-common';

/** Validates the upload id of a source to delete. */
export class ImportSourcePath extends zodDto(DeleteImportSourceInternalParams) {}
