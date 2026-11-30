import { current } from './service-control.ts';

// Chrome writes a little-endian length followed by UTF-8 JSON. Never start
// the service merely because an unpacked extension retried the connection.
async function connect() {
  let frame = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    frame = Buffer.concat([frame, chunk]);
    if (frame.length > 4100) throw Error('Native message too large');
    if (frame.length < 4) continue;
    const length = frame.readUInt32LE(0);
    if (length > 4096 || frame.length > 4 + length) throw Error('Invalid native frame');
    if (frame.length < 4 + length) continue;
    if (JSON.parse(frame.subarray(4).toString()).type !== 'connect') throw Error('Unknown native request');
    const service = await current();
    if (!service?.compatible) throw Error('Start the matching Piko CLI: piko');
    return service;
  }
  throw Error('Incomplete native message');
}
const result = await connect().catch((error:unknown) => ({error:error instanceof Error ? error.message : 'Could not connect'}));
const payload = Buffer.from(JSON.stringify(result)), header = Buffer.alloc(4);
header.writeUInt32LE(payload.length);
process.stdout.write(Buffer.concat([header,payload]));
