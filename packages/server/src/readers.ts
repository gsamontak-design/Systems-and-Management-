import { macPdfReader, macPictureReader, type Readers, type Workspace } from '@sam/core';
import { workspaceOf } from './opkit.js';

/** How PDFs, photos and scans are read: by this Mac, or by what a test gives. */
export function readersOf(options: { workspace?: Workspace; readers?: Readers }): Readers {
  const folder = () => workspaceOf(options, 'Documents can only be read').path('data');
  return (
    options.readers ?? {
      pdf: (bytes) => macPdfReader(folder())(bytes),
      picture: (bytes) => macPictureReader(folder())(bytes),
    }
  );
}
