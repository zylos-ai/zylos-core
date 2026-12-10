export async function runUpgradeRequest(args, request) {
  if (args.length) {
    console.log(JSON.stringify({ ok: false, code: 'INVALID_ARGS' }));
    return 1;
  }
  try {
    const { name, opId, phase } = await request();
    console.log(JSON.stringify({ ok: true, name, opId, phase }));
    return 0;
  } catch (error) {
    console.log(JSON.stringify({ ok: false, code: error.code ?? 'UPGRADE_REQUEST_FAILED' }));
    return 1;
  }
}
