import { context, propagation, trace, SpanStatusCode } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

let initialized = false;

/**
 * Register the W3C trace-context propagator as the global propagator so that
 * `propagation.extract`/`inject` (used by dispatch's traceparent helpers) are
 * functional even when the full OTel SDK is not configured. Idempotent.
 */
export function initObservability() {
  if (initialized) return;
  initialized = true;
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
}

// Ensure the propagator is registered as soon as this module is loaded, so
// callers that import the traceparent helpers get working propagation without
// having to call initObservability() explicitly.
initObservability();

export function getTracer(name = 'arbiter-backend') {
  return trace.getTracer(name);
}

export function withSpan(name, fn, attributes = {}) {
  const tracer = getTracer();
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err?.message });
      throw err;
    } finally {
      span.end();
    }
  });
}

export { context, propagation, trace };
