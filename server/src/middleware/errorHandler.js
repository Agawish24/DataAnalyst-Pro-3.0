const errorHandler = (err, req, res, next) => {
  console.error(err.stack || err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
  const isServerError = status >= 500;
  const message = isServerError ? 'Internal Server Error' : (err.message || 'Request failed');
  res.status(status).json({
    error: message,
    ...(process.env.NODE_ENV === 'development' && err.stack && { stack: err.stack }),
  });
};

const notFound = (req, res) => res.status(404).json({ error: 'Route not found' });

module.exports = { errorHandler, notFound };
