import multer from 'multer';

export const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    console.error(err.stack);
    return next(err);
  }

  if (err.type === 'rate-limit.store-unavailable') {
    console.warn('Rate limit store unavailable:', err.message);
    return res.set('Retry-After', '1').status(503).json({ error: 'Rate limit service unavailable' });
  }

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File too large' });
    }
    if (err.code === 'LIMIT_UNEXPECTED_FILE') {
      return res.status(400).json({ error: 'Unexpected field' });
    }
    return res.status(400).json({ error: err.message });
  }

  // Parser diagnostics can include passwords or private search terms from the body.
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON' });
  }

  if (err.type === 'entity.too.large') { // Body parser limit
      return res.status(413).json({ error: 'Payload too large' });
  }

  // Default to 500
  console.error(err.stack);
  res.status(500).json({ error: 'Internal Server Error' });
};
