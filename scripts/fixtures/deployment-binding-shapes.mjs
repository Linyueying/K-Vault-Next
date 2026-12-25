import assert from 'node:assert/strict';

// Middleware-only fixtures: represent bound capabilities while forbidding any
// calls the tested path must not make. Never imported by application code.
export const unexpectedBindingIO = () => assert.fail('Unexpected fixture binding I/O');
export function unusedKV(overrides = {}) {
  return { get: unexpectedBindingIO, getWithMetadata: unexpectedBindingIO, put: unexpectedBindingIO,
    delete: unexpectedBindingIO, list: unexpectedBindingIO, ...overrides };
}
export function unusedD1(overrides = {}) {
  return { prepare: unexpectedBindingIO, batch: unexpectedBindingIO, ...overrides };
}
