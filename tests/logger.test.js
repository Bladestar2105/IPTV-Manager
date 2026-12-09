import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('marks console severity while preserving timestamp, worker and output stream', () => {
  const loggerUrl = new URL('../src/utils/logger.js', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import ${JSON.stringify(loggerUrl.href)};
    console.log('plain %s', 'message');
    console.info('info message');
    console.debug('debug message');
    console.warn('warning message');
    console.error('error message');
  `], { encoding: 'utf8' });

  expect(child.status).toBe(0);
  const timestamp = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] /gm;
  expect(`${child.stdout}${child.stderr}`.match(timestamp)).toHaveLength(5);
  const worker = `[w${child.pid}]`;
  expect(child.stdout.replace(timestamp, '')).toEqual([
    `${worker} ● LOG plain message`,
    `${worker} ℹ️ INFO info message`,
    `${worker} 🔍 DEBUG debug message`,
    '',
  ].join('\n'));
  expect(child.stderr.replace(timestamp, '')).toEqual([
    `${worker} ⚠️ WARN warning message`,
    `${worker} ❌ ERROR error message`,
    '',
  ].join('\n'));
});
