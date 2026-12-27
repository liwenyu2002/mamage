import { createContext } from 'react';

// Only the record ID and optional paragraph indexes travel within this visit.
// The receiving editor always reads and verifies the source for itself.
export const PublicationHandoff = createContext(null);
