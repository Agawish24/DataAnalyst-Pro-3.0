const errorReporter = require('../utils/errorReporter');

const errorHandler = (err, req, res, next) => {
  console.error(err.stack);
  const status = err.status || 500;
  const message = err.message || 'Internal Server Error';
  res.status(status).json({ error: message, ...(process.env.NODE_ENV === 'development' && { stack: err.stack }) });

  // Report to Hermes (non-blocking, fail silently)
  reportErrorToHermes(err, {
    service: 'dataanalyst-pro-backend',
    environment: process.env.NODE_ENV || 'production',
    route: req.originalUrl || req.url || 'unknown',
    method: req.method || 'GET',
    statusCode: status,
  });
};

const notFound = (req, res) => res.status(404).json({ error: 'Route not found' });

module.exports = { errorHandler, notFound };
