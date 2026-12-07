// Sample request timings without adding storage operations to the upload path.
export function observeUploadRequest(operation, handler) {
  return async function (context, ...args) {
    const configured = String(context.env?.UPLOAD_METRICS_SAMPLE_RATE ?? '').trim();
    const rate = Number(configured);
    const successRate = configured && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 0.01;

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
      const response = await handler(context, timing, ...args);
      status = response.status;
      return response;
    } finally {
      if (status >= 400 || timing.failure || Math.random() < successRate) {
        timing.phase('done');
        console.log(JSON.stringify({
          event: 'upload_request', operation, status, backend: timing.backend,
          uploadId: timing.uploadId, chunkIndex: timing.chunkIndex, ray: context.request?.headers?.get('cf-ray'),
          failure: timing.failure, durationMs: Math.round(performance.now() - started), phases,
        }));
      }
    }
  };
}
