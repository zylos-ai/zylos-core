// Also mounted into the sandbox. Keep this module independent of host state.
export async function runOwnerNotice(send) {
  let error = 'INVALID_ARGS';
  try {
    if (process.argv.length === 2 && !process.stdin.isTTY) {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of process.stdin) {
        bytes += chunk.length;
        if (bytes > 65536) break;
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (bytes <= 65536 && text && !text.includes('\0')) {
        error = await send(text);
        if (!error) return;
      }
    }
  } catch (cause) {
    error = ['COMPONENT_IDENTITY_INVALID', 'OWNER_NOTICE_SEND_UNKNOWN'].includes(cause?.code)
      ? cause.code : 'OWNER_NOTICE_SEND_FAILED';
  }
  console.error(error);
  process.exitCode = 1;
}
