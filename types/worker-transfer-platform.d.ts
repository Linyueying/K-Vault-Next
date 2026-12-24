// Worker stream and cache features used by transfer paths; browsers may lack them.
declare var FixedLengthStream: {
  new(length: number | bigint): {
  readonly readable: ReadableStream<Uint8Array<ArrayBuffer>>;
  readonly writable: WritableStream<Uint8Array>;
  };
};
interface CacheStorage { readonly default?: Cache; }
interface ReadableStreamBYOBReader {
  // BYOB transfers the supplied ArrayBuffer, never a SharedArrayBuffer.
  readAtLeast?<T extends ArrayBufferView<ArrayBuffer>>(bytes: number, view: T): Promise<ReadableStreamReadResult<T>>;
}
