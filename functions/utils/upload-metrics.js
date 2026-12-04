// Sample request timings without adding storage operations to the upload path.
export function observeUploadRequest(operation, handler) {
  return async function (context) {
    if (Math.random() >= 0.01) return handler(context);

    const started = performance.now();
    const phases = {};
    let phase = 'setup';
    let phaseStarted = started;
    let status = 500;
    const timing = {
      backend: undefined,
      failure: undefined,
      phase(next) {
        const now = performance.now();
        phases[phase] = (phases[phase] || 0) + Math.round(now - phaseStarted);
        phase = next;
        phaseStarted = now;
      },
    };
    try {
      const response = await handler(context, timing);
      status = response.status;
      return response;
    } finally {
      timing.phase('done');
      console.log(JSON.stringify({
        event: 'upload_request', operation, status, backend: timing.backend,
        failure: status >= 400 ? timing.failure : undefined, durationMs: Math.round(performance.now() - started), phases,
      }));
    }
  };
}
