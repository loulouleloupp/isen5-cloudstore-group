import { trace, isSpanContextValid } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';

type Level = 'info' | 'warn' | 'error';
type Fields = Record<string, string | number | boolean>;
const service = 'service-d-payment';
const severity = { info: SeverityNumber.INFO, warn: SeverityNumber.WARN, error: SeverityNumber.ERROR };

export function logToStdout(level: Level, message: string, fields: Fields = {}): string {
  const spanContext = trace.getActiveSpan()?.spanContext();
  const line = JSON.stringify({
    ...fields,
    timestamp: new Date().toISOString(), level, service, message,
    ...(spanContext && isSpanContextValid(spanContext)
      ? { trace_id: spanContext.traceId, span_id: spanContext.spanId } : {}),
  });
  console.log(line);
  return line;
}

export function log(level: Level, message: string, fields: Fields = {}): void {
  const body = logToStdout(level, message, fields);
  logs.getLogger(service).emit({ body, severityNumber: severity[level], severityText: level.toUpperCase() });
}
