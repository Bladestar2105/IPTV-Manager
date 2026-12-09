import { format } from 'node:util';

// The cluster interleaves the output of a dozen workers in one stream. Without
// the pid it is impossible to tell afterwards whether two adjacent lines belong
// to the same run or to two workers competing for the same lock.
const WORKER_TAG = `w${process.pid}`;

function withLogPrefix(write, marker) {
  return (...args) => {
    write(`[${new Date().toISOString()}] [${WORKER_TAG}] ${marker} ${format(...args)}`);
  };
}

console.log = withLogPrefix(console.log, '● LOG');
console.error = withLogPrefix(console.error, '❌ ERROR');
console.warn = withLogPrefix(console.warn, '⚠️ WARN');
console.info = withLogPrefix(console.info, 'ℹ️ INFO');
console.debug = withLogPrefix(console.debug, '🔍 DEBUG');
