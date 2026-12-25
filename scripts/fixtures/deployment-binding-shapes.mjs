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

// Only the existing pre-cutover authority lookup is needed by the root rate,
// CORS and hotlink isolation tests. Do not provide an always-successful SQL stub.
export function uninitializedD1() {
  return unusedD1({prepare(sql) {
    assert.match(sql, /^SELECT ready_at, json_extract\(state, '\$\.active'\) AS active FROM deployment_d1_upgrade WHERE singleton = 1$/);
    return {first: async () => null};
  }});
}
