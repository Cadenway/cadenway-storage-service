import { ReadImportSourceInternalParams } from '@cadenway/contracts/validators/internal/storage-service';
import { zodDto } from '@cadenway/nest-common';

/** Validates the upload id of a source to read. */
export class ImportSourceContentPath extends zodDto(ReadImportSourceInternalParams) {}
