import { prepareClientEngines } from './lib/engine-artifacts.mjs';

const options = {};
const arguments_ = process.argv.slice(2);
for (let i = 0; i < arguments_.length; i++) {
  const argument = arguments_[i];
  if (argument === '--help') {
    console.log('node scripts/prepare-client-engines.mjs [--platform win32|darwin|linux] [--arch x64|arm64] [--engines wireguard|mihomo|wireguard,mihomo] [--cache-dir PATH] [--output-dir PATH] [--source-root ABSOLUTE_L1_ROOT] [--offline]');
    process.exit(0);
  }
  if (argument === '--offline') { options.offline = true; continue; }
  const key = { '--platform': 'platform', '--arch': 'arch', '--engines': 'engines', '--cache-dir': 'cacheDir', '--output-dir': 'outputDir', '--source-root': 'sourceRoot' }[argument];
  if (!key || !arguments_[i + 1] || arguments_[i + 1].startsWith('--')) throw new Error('Unknown argument or missing value. Use --help.');
  const value = arguments_[++i];
  options[key] = key === 'engines' ? value.split(',') : value;
}
try {
  const result = await prepareClientEngines({ ...options, onProgress: ({ id, phase }) => { if (phase === 'verified') process.stderr.write(`${id}: verified\n`); } });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`${error.code ?? 'ENGINE_PREPARE_FAILED'}: ${error.message}`);
  process.exitCode = 1;
}
