const maxFrame = 1024 * 1024;
export const frame = Object.freeze({
  request: 1, input: 2, eof: 3, stdout: 4, stderr: 5, exit: 6, rejected: 7, stopping: 8, started: 9,
});

export function writeFrame(stream, type, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
  if (data.length > maxFrame) throw new Error('Execution frame is too large');
  const packet = Buffer.allocUnsafe(data.length + 5);
  packet[0] = type;
  packet.writeUInt32BE(data.length, 1);
  data.copy(packet, 5);
  return writeChunk(stream, packet);
}

export function writeChunk(stream, data) {
  return new Promise((resolve, reject) => stream.write(data, error => error ? reject(error) : resolve()));
}

export async function* readFrames(stream) {
  let pending = Buffer.alloc(0);
  for await (const chunk of stream) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 5) {
      const size = pending.readUInt32BE(1);
      if (size > maxFrame) throw new Error('Execution frame is too large');
      if (pending.length < size + 5) break;
      const message = { type: pending[0], data: pending.subarray(5, size + 5) };
      pending = pending.subarray(size + 5);
      yield message;
    }
  }
  if (pending.length) throw new Error('Incomplete execution frame');
}

export async function sendFrames(input, output, type) {
  for await (const chunk of input.iterator({ destroyOnReturn: false })) {
    for (let offset = 0; offset < chunk.length; offset += maxFrame) {
      await writeFrame(output, type, chunk.subarray(offset, offset + maxFrame));
    }
  }
}
