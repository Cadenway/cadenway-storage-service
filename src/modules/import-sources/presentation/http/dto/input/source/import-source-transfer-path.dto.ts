import { SignImportSourceTransferInternalParams } from '@cadenway/contracts/validators/internal/storage-service';
import { zodDto } from '@cadenway/nest-common';

/** Validates the upload id of a transfer to sign. */
export class ImportSourceTransferPath extends zodDto(SignImportSourceTransferInternalParams) {}
