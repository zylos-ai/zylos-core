// Resolve targets against a fixed registry and acquire GitHub fixtures from disk.
export async function load(url, context, nextLoad) {
  if (url.endsWith('/cli/lib/github.js')) return {format:'module',shortCircuit:true,source:`
    export const fetchRawFile = () => JSON.stringify({components:{internal:{repo:'fixture/zylos-internal'},void:{repo:'fixture/zylos-void'},ordinary:{repo:'fixture/zylos-ordinary'}}});
    export const fetchLatestTag = () => 'v1.0.0';
    export const getGitHubToken = () => null;
    export const sanitizeError = value => String(value);
    export const withRateLimitRetrySync = action => action();
  `};
  const loaded = await nextLoad(url, context);
  if (!url.endsWith('/cli/lib/download.js')) return loaded;
  return {
    ...loaded,
    source: Buffer.from(loaded.source).toString('utf8') + `
      registerSourceResolver('github-release', {
        acquire(source, destination) {
          if (source.repo !== 'fixture/zylos-ordinary') {
            throw new Error('Unexpected GitHub fixture acquisition: ' + source.repo);
          }
          return copyLocal(process.env.ZYLOS_TEST_RESERVED_SOURCE, destination);
        },
      });
    `,
  };
}
