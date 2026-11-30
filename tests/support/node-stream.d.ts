// happy-dom's ReadableStream constructor references this name from newer Node typings.
// On the supported Node 24 runtime it is the ordinary (non-byte) underlying source.
import 'node:stream/web';
declare module 'node:stream/web' {
  interface UnderlyingDefaultSource<R> extends UnderlyingSource<R> {
    type?: undefined;
  }
}
