const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const swaggerUi = require('swagger-ui-express');
const { sanitize, errorHandler } = require('./middleware');
const { corsOrigin } = require('./config/origins');
const api = require('./routes/api');
const openapi = require('./docs/openapi');

function limitKey(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    try {
      const part = header.slice(7).split('.')[1];
      const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
      if (payload && payload.sub) return `user:${payload.sub}`;
    } catch (_) { /* unsigned or malformed tokens stay on the IP limit */ }
  }
  return req.ip || 'unknown';
}

function createApp() {
  const app = express();
  if (process.env.TRUST_PROXY === 'true' || process.env.RENDER === 'true') app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cors({ origin: corsOrigin, credentials: true }));
  app.use(compression());
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use(sanitize);
  if (process.env.NODE_ENV !== 'test') {
    app.use(morgan('dev'));
    const limitMessage = { success: false, message: 'The server is busy. Wait a moment and try again.', data: null };
    const loginLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 60,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: limitKey,
      message: limitMessage,
    });
    const apiLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 4000,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: limitKey,
      message: limitMessage,
    });
    app.use('/api/v1/auth/login', loginLimiter);
    app.use('/api/', apiLimiter);
  }
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openapi));
  app.use('/api/v1', api);
  if (process.env.SERVE_FRONTEND === 'true') {
    const dist = path.join(__dirname, '../../frontend/dist');
    app.use(express.static(dist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      return res.sendFile(path.join(dist, 'index.html'));
    });
  }
  app.use((req, res) => {
    res.status(404).json({ success: false, message: 'Route not found', data: null });
  });
  app.use(errorHandler);
  return app;
}

module.exports = createApp;
