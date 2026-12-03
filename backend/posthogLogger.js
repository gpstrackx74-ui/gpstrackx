const { PostHog, setupExpressErrorHandler } = require('posthog-node');
const { SeverityNumber } = require('@opentelemetry/api-logs');
const { LoggerProvider, BatchLogRecordProcessor } = require('@opentelemetry/sdk-logs');
const { OTLPLogExporter } = require('@opentelemetry/exporter-logs-otlp-http');
const { resourceFromAttributes } = require('@opentelemetry/resources');

const POSTHOG_PROJECT_TOKEN =
  process.env.POSTHOG_PROJECT_TOKEN || 'phc_pYsQypTuFFJZ8XhotFjErYPaLRJQ2QWLgtrbCEgyDigw';
const POSTHOG_HOST = (process.env.POSTHOG_HOST || 'https://eu.i.posthog.com').replace(/\/$/, '');

const posthog = POSTHOG_PROJECT_TOKEN
  ? new PostHog(POSTHOG_PROJECT_TOKEN, {
      host: POSTHOG_HOST,
      enableExceptionAutocapture: true,
      flushAt: 10,
      flushInterval: 5000,
    })
  : null;

let loggerProvider = null;
let otelLogger = null;

if (POSTHOG_PROJECT_TOKEN) {
  try {
    const exporter = new OTLPLogExporter({
      url: `${POSTHOG_HOST}/i/v1/logs?token=${POSTHOG_PROJECT_TOKEN}`,
      headers: {
        'Content-Type': 'application/json',
      },
    });
    loggerProvider = new LoggerProvider({
      resource: resourceFromAttributes({
        'service.name': 'gpstrackx-backend',
        'deployment.environment': process.env.NODE_ENV || 'production',
      }),
      processors: [
        new BatchLogRecordProcessor({
          exporter,
          scheduledDelayMillis: 3000,
          maxExportBatchSize: 50,
        }),
      ],
    });
    otelLogger = loggerProvider.getLogger('gpstrackx-backend', '1.0.0');
  } catch (err) {
    // Keep server boot resilient even if OTel setup fails
    console.warn('[PostHog Logs Init Warning]:', err.message);
  }
}

const SEVERITY_MAP = {
  debug: { number: SeverityNumber.DEBUG, text: 'DEBUG' },
  info: { number: SeverityNumber.INFO, text: 'INFO' },
  warn: { number: SeverityNumber.WARN, text: 'WARN' },
  error: { number: SeverityNumber.ERROR, text: 'ERROR' },
};

function sanitizeAttributes(attrs = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      clean[k] = typeof v === 'string' && v.length > 2000 ? v.slice(0, 2000) : v;
    } else {
      try {
        const serialized = JSON.stringify(v);
        clean[k] = serialized.length > 2000 ? serialized.slice(0, 2000) : serialized;
      } catch (_) {
        clean[k] = String(v);
      }
    }
  }
  return clean;
}

/**
 * Emit a structured log record to PostHog Logs (OTLP).
 */
function emitLog(level, message, attributes = {}) {
  if (!otelLogger) return;
  try {
    const sev = SEVERITY_MAP[level] || SEVERITY_MAP.info;
    otelLogger.emit({
      severityNumber: sev.number,
      severityText: sev.text,
      body: typeof message === 'string' ? message : String(message),
      attributes: sanitizeAttributes(attributes),
    });
  } catch (_) {
    // Never let telemetry failures disrupt API responses
  }
}

/**
 * Capture a structured event in PostHog Activity.
 */
function captureEvent(distinctId, event, properties = {}) {
  if (!posthog) return;
  try {
    posthog.capture({
      distinctId: distinctId || 'gpstrackx-server',
      event,
      properties: sanitizeAttributes(properties),
    });
  } catch (_) {}
}

/**
 * Capture an exception in PostHog Error Tracking and emit an error log.
 */
function captureError(err, distinctId = 'gpstrackx-server', properties = {}) {
  const errorObj = err instanceof Error ? err : new Error(typeof err === 'string' ? err : 'Unknown server error');
  if (posthog) {
    try {
      posthog.captureException(errorObj, distinctId || 'gpstrackx-server', sanitizeAttributes(properties));
    } catch (_) {}
  }
  emitLog('error', errorObj.message, {
    ...properties,
    'exception.type': errorObj.name || 'Error',
    'exception.stacktrace': errorObj.stack || '',
    distinct_id: distinctId || 'gpstrackx-server',
  });
}

const MUTATION_TRACKED_PREFIXES = [
  '/api/auth/',
  '/api/vehicles',
  '/api/routes',
  '/api/users',
  '/api/fastag',
  '/api/settings',
  '/api/hardware',
];

function formatConsoleArgs(args) {
  let firstError = null;
  const parts = args.map((arg) => {
    if (arg instanceof Error) {
      if (!firstError) firstError = arg;
      return `${arg.name}: ${arg.message}`;
    }
    if (typeof arg === 'string') return arg;
    try {
      return JSON.stringify(arg);
    } catch (_) {
      return String(arg);
    }
  });
  return { text: parts.join(' '), firstError };
}

let consoleHookInstalled = false;
let isInsideConsoleHook = false;

/**
 * Forward console.error and selected console.warn calls to PostHog Logs & Error Tracking
 * with a re-entrancy guard to prevent infinite recursion.
 */
function installConsoleHooks() {
  if (consoleHookInstalled || !POSTHOG_PROJECT_TOKEN) return;
  consoleHookInstalled = true;

  const origError = console.error.bind(console);
  const origWarn = console.warn.bind(console);

  console.error = (...args) => {
    origError(...args);
    if (isInsideConsoleHook) return;
    isInsideConsoleHook = true;
    try {
      const { text, firstError } = formatConsoleArgs(args);
      if (text && !text.includes('posthog.com')) {
        if (firstError) {
          captureError(firstError, 'gpstrackx-server', { source: 'console.error', log_message: text });
        } else {
          emitLog('error', text, { source: 'console.error' });
        }
      }
    } catch (_) {
    } finally {
      isInsideConsoleHook = false;
    }
  };

  console.warn = (...args) => {
    origWarn(...args);
    if (isInsideConsoleHook) return;
    isInsideConsoleHook = true;
    try {
      const { text } = formatConsoleArgs(args);
      if (text && !text.includes('posthog.com')) {
        emitLog('warn', text, { source: 'console.warn' });
      }
    } catch (_) {
    } finally {
      isInsideConsoleHook = false;
    }
  };
}

/**
 * Attach HTTP API telemetry middleware for errors, slow endpoints, and critical mutations.
 */
function attachPostHogMiddleware(app) {
  if (!POSTHOG_PROJECT_TOKEN) return;

  app.use((req, res, next) => {
    if (!req.path.startsWith('/api')) return next();

    const startNs = process.hrtime.bigint();
    const origJson = res.json.bind(res);
    res.json = function patchedJson(body) {
      if (res.statusCode >= 400 && body && typeof body === 'object' && body.error) {
        res.locals.errorMessage = String(body.error);
      }
      return origJson(body);
    };

    res.on('finish', () => {
      try {
        const durationMs = Math.round(Number(process.hrtime.bigint() - startNs) / 1e6);
        const status = res.statusCode;
        const method = req.method;
        const routePath = req.originalUrl ? req.originalUrl.split('?')[0] : req.path;
        const userId = req.user?.id;
        const distinctId = userId ? `user_${userId}` : 'anonymous';

        const baseProps = {
          method,
          path: routePath,
          status_code: status,
          duration_ms: durationMs,
          user_id: userId,
          user_name: req.user?.name,
          user_role: req.user?.role,
          error_message: res.locals?.errorMessage,
        };

        if (status >= 500) {
          const errMsg = res.locals?.errorMessage || `HTTP ${status} on ${method} ${routePath}`;
          captureError(new Error(errMsg), distinctId, {
            ...baseProps,
            source: 'express_api_5xx',
          });
          captureEvent(distinctId, 'api_server_error', baseProps);
          return;
        }

        const isMutation = method !== 'GET' && method !== 'OPTIONS' && method !== 'HEAD';
        if (status >= 400 && (isMutation || status === 403)) {
          emitLog('warn', `API ${status} ${method} ${routePath}: ${res.locals?.errorMessage || 'Client error'}`, baseProps);
          captureEvent(distinctId, 'api_client_error', baseProps);
          return;
        }

        if (durationMs >= 1500) {
          emitLog('warn', `Slow API ${method} ${routePath} (${durationMs}ms)`, baseProps);
        }

        if (isMutation && status < 400 && MUTATION_TRACKED_PREFIXES.some((p) => routePath.startsWith(p))) {
          emitLog('info', `API ${method} ${routePath} -> ${status} (${durationMs}ms)`, baseProps);
          captureEvent(distinctId, 'api_mutation_succeeded', baseProps);
        }
      } catch (_) {}
    });

    next();
  });
}

/**
 * Register PostHog's Express error handler after all API routes.
 */
function attachPostHogErrorHandler(app) {
  if (!posthog) return;
  setupExpressErrorHandler(posthog, app);
}

/**
 * Flush pending PostHog events and OpenTelemetry logs on shutdown.
 */
async function shutdownPostHog() {
  const tasks = [];
  if (loggerProvider) {
    tasks.push(loggerProvider.shutdown().catch(() => {}));
  }
  if (posthog) {
    tasks.push(posthog.shutdown().catch(() => {}));
  }
  await Promise.all(tasks);
}

module.exports = {
  posthog,
  emitLog,
  captureEvent,
  captureError,
  installConsoleHooks,
  attachPostHogMiddleware,
  attachPostHogErrorHandler,
  shutdownPostHog,
};
