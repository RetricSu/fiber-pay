/**
 * Node.js-only entry for @fiber-pay/lsp.
 *
 * Kept separate from the main entry so browser bundles never pull in
 * node:crypto / node:fs. Import from '@fiber-pay/lsp/node'.
 */
export { FileStorage, type FileStorageOptions } from '../file-storage.js';
