import { register } from 'node:module';

const supported = new URL(import.meta.url).searchParams.has('supported');
register('./sandbox-probe-loader.js', import.meta.url, { data: { supported } });
