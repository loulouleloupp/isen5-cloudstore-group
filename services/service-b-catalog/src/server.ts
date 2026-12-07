import './instrumentation';
import pino from 'pino';
import * as client from 'prom-client';
import { trace, context } from '@opentelemetry/api';
import express, { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import cors from 'cors';

import {
  Product,
  ReservationItem,
  ReserveRequest,
  ReserveResponse,
  ReleaseRequest,
  ReleaseResponse,
  ErrorResponse,
} from './types';

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8082;
const SERVICE_NAME = 'service-b-catalog';
const products: Product[] = [
  {
    id: 'PROD-1',
    name: 'Clavier mécanique',
    price_cents: 7999,
    stock: 100,
  },
  {
    id: 'PROD-2',
    name: 'Souris gaming',
    price_cents: 4999,
    stock: 100,
  },
  {
    id: 'PROD-3',
    name: 'Écran 27 pouces',
    price_cents: 24999,
    stock: 100,
  },
  {
    id: 'PROD-4',
    name: 'Casque audio',
    price_cents: 8999,
    stock: 100,
  },
  {
    id: 'PROD-5',
    name: 'Webcam HD',
    price_cents: 5999,
    stock: 100,
  },
];
const reservations = new Map<string, ReservationItem[]>();


const logger = pino({
  name: 'service-b-catalog',
  level: 'info',
});

const register = new client.Registry<client.OpenMetricsContentType>();
register.setContentType(client.Registry.OPENMETRICS_CONTENT_TYPE);

// Métriques par défaut : CPU, mémoire, event loop, etc.
client.collectDefaultMetrics({ register });

// RED - Rate et Errors
const httpRequestsTotal = new client.Counter<string>({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
  enableExemplars: true,
});

// RED - Duration
const httpRequestDuration = new client.Histogram<string>({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.5, 1, 2, 5],
  registers: [register],
  enableExemplars: true,
});

// Operational health probe
app.get(['/healthz', '/health'], (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: SERVICE_NAME,
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /metrics
 * Purpose: Prometheus exposition format endpoint.
 * Public endpoint: exposes RED and runtime metrics without authentication.
 */
app.get('/metrics', async (_req: Request, res: Response) => {
  try {
    res.setHeader('Content-Type', register.contentType);
    res.status(200).send(await register.metrics());
  } catch (error) {
    logger.error({ err: error }, 'Failed to collect metrics');
    res.status(500).send('Failed to collect metrics');
  }
});
//middleware
app.use((req: Request, res: Response, next) => {
  // Ne pas mesurer le scraping Prometheus
  if (req.path === '/metrics') {
    return next();
  }

  const start = process.hrtime.bigint();
  const spanContext = trace.getSpan(context.active())?.spanContext();

  res.on('finish', () => {
    const duration =
      Number(process.hrtime.bigint() - start) / 1e9;

    const knownRoutes = [
      '/products',
      '/inventory/reserve',
      '/inventory/release'
    ];

    const route = req.route?.path ??
  (knownRoutes.includes(req.path) ? req.path : 'unmatched');

    const labels = {
      method: req.method,
      route,
      status_code: String(res.statusCode),
    };

    const exemplarLabels = spanContext && (spanContext.traceFlags & 1)
      ? { trace_id: spanContext.traceId, span_id: spanContext.spanId }
      : undefined;
    httpRequestsTotal.inc({ labels, value: 1, exemplarLabels });
    httpRequestDuration.observe({ labels, value: duration, exemplarLabels });
    const fields = {
      ...labels,
      duration_seconds: duration,
      ...exemplarLabels,
      reason: res.locals.errorReason,
    };
   if (res.statusCode >= 500) {
      logger.error(fields, 'HTTP request failed');
    } else if (res.statusCode >= 400) {
      logger.warn(fields, 'HTTP request rejected');
    } else {
      logger.info(fields, 'HTTP request completed');
}
  });

  next();
});
app.use(cors());
app.use(express.json());
// ==========================================
// Service Endpoints
// ==========================================

/**
 * GET /products
 * Purpose: Returns product list with stock counts.
 */
app.get('/products', (_req: Request, res: Response<Product[] | ErrorResponse>) => {
  // TODO [Before day 2]:
  // 1. Fetch available products and inventory levels from catalog repository.
  // 2. Return product list (200 OK).
  trace.getTracer(SERVICE_NAME).startActiveSpan('catalog.list_products', span => {
    try {
      span.setAttribute('catalog.product_count', products.length);
      res.status(200).json(products);
    } finally { span.end(); }
  });

});


/**
 * POST /inventory/reserve
 * Purpose: Locks requested items in stock.
 */
app.post(
  '/inventory/reserve',
  (
    req: Request<{}, {}, ReserveRequest>,
    res: Response<ReserveResponse | ErrorResponse>
  ) => {
    trace.getTracer(SERVICE_NAME).startActiveSpan(
      'inventory.reserve',
      span => {
        try {
          const items = req.body?.items;

          span.setAttribute(
            'inventory.item_count',
            Array.isArray(items) ? items.length : 0
          );

          // Validate requested items
          if (
            !Array.isArray(items) ||
            items.length === 0 ||
            items.some(item =>
              !item ||
              typeof item.product_id !== 'string' ||
              !Number.isSafeInteger(item.quantity) ||
              item.quantity <= 0
            )
          ) {
            res.locals.errorReason = 'invalid_items';

            res.status(400).json({
              error: 'Bad Request',
              message: 'Invalid items',
              status_code: 400
            });
            return;
          }

          // Aggregate quantities by product
          const requested = new Map<string, number>();

          for (const item of items) {
            requested.set(
              item.product_id,
              (requested.get(item.product_id) ?? 0)
                + item.quantity
            );
          }

          // Validate all products before modifying stock
          for (const [productId, quantity] of requested) {
            if (!Number.isSafeInteger(quantity)) {
              res.locals.errorReason = 'invalid_total_quantity';

              res.status(400).json({
                error: 'Bad Request',
                message: 'Invalid total quantity',
                status_code: 400
              });
              return;
            }

            const product = products.find(
              p => p.id === productId
            );

            if (!product) {
              res.locals.errorReason = 'product_not_found';

              res.status(404).json({
                error: 'Not Found',
                message: 'Product not found',
                status_code: 404
              });
              return;
            }

            if (product.stock < quantity) {
              res.locals.errorReason = 'insufficient_stock';

              res.status(409).json({
                error: 'Conflict',
                message: 'Insufficient stock',
                status_code: 409
              });
              return;
            }
          }

          // Reserve stock
          for (const [productId, quantity] of requested) {
            const product = products.find(
              p => p.id === productId.toLowerCase()
            )!;

            product.stock -= quantity;
          }

          const reservationId = randomUUID();
          reservations.set(reservationId, items);

          res.status(200).json({
            reservation_id: reservationId,
            status: 'reserved'
          });

        } finally {
          span.setAttribute(
            'inventory.status_code',
            res.statusCode
          );

          if (res.locals.errorReason) {
            span.setAttribute(
              'inventory.rejection_reason',
              res.locals.errorReason
            );
          }

          span.end();
        }
      }
    );
  }
);


/**
 * POST /inventory/release
 * Purpose: Releases previously reserved stock on rollback / checkout abort.
 * Skeleton: Returns 501 Not Implemented.
 */
app.post(
  '/inventory/release',
  (req: Request<{}, {}, ReleaseRequest>, res: Response<ReleaseResponse | ErrorResponse>) => {
    // TODO [Before day 2]:
// 1. Look up reservation by reservation_id.
    const reservationId = req.body?.reservation_id;
    const items = reservations.get(reservationId);

    if (!items) {
      res.locals.errorReason = 'reservation_not_found';
      res.status(404).json({
        error: 'Not Found',
        message: 'Reservation not found',
        status_code: 404
      });
      return;
    }

    // 2. Release locked items back to stock inventory.
    for (const item of items) {
      const product = products.find(p => p.id === item.product_id);

      if (product) {
        product.stock += item.quantity;
      }
    }

    reservations.delete(reservationId);

    // 3. Return 200 OK with confirmation.
    res.status(200).json({
      reservation_id: reservationId,
      status: 'released'
    });
  }
);

// Unknown route handler
app.use((_req: Request, res: Response) => {
  res.locals.errorReason = 'route_not_found';

  res.status(404).json({
    error: 'Not Found',
    message: 'Route not found',
    status_code: 404
  });
});

// Global error handler
app.use((
  err: any,
  _req: Request,
  res: Response,
  next: NextFunction
) => {
  if (res.headersSent) {
    return next(err);
  }

  if (err.type === 'entity.parse.failed') {
    res.locals.errorReason = 'malformed_json';

    res.status(400).json({
      error: 'Bad Request',
      message: 'Malformed JSON body',
      status_code: 400
    });
    return;
  }

  if (err.type === 'entity.too.large') {
    res.locals.errorReason = 'payload_too_large';

    res.status(413).json({
      error: 'Payload Too Large',
      message: 'Request body too large',
      status_code: 413
    });
    return;
  }

  res.locals.errorReason = 'internal_error';

  res.status(500).json({
    error: 'Internal Server Error',
    message: 'An unexpected error occurred',
    status_code: 500
  });
});

app.listen(PORT, '0.0.0.0', () => {
  logger.info({ port: PORT }, 'Service listening');
});
