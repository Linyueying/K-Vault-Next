// Only RemoteUploadError instances carry the optional provider/retry metadata
// copied from constructor options. A bare RangeFetchError has no such fields.
import type { RemoteUploadError } from '../functions/utils/remote-upload-source.js';
export interface RemoteUploadErrorDetails {
  code?: string;
  upstreamStatus?: number;
  retryable?: boolean;
  timedOut?: boolean;
  retryAfter?: number;
  cooldownSource?: string;
  reference?: string;
}
declare module '../functions/utils/remote-upload-source.js' {
  interface RemoteUploadError extends RemoteUploadErrorDetails {}
}
