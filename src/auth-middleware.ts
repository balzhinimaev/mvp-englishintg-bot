import { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { config } from './config';
import { logger } from './utils';

/**
 * Timing-safe string comparison. Returns false immediately if lengths differ
 * (length is not secret-derived enough to matter here) to avoid throwing.
 */
function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Middleware for API key authentication
 */
export function authenticateApiKey(req: Request, res: Response, next: NextFunction): void {
  // Require API secret key for authentication
  if (!config.API_SECRET_KEY) {
    logger.error('API_SECRET_KEY not configured, authentication required');
    res.status(500).json({
      success: false,
      error: 'API authentication not configured',
    });
    return;
  }

  const authHeader = req.headers.authorization;
  
  if (!authHeader) {
    logger.warn('Missing authorization header', {
      ip: req.ip,
      userAgent: req.get('User-Agent'),
    });
    
    res.status(401).json({
      success: false,
      error: 'Missing authorization header',
    });
    return;
  }

  // Check for Bearer token format
  const token = authHeader.startsWith('Bearer ') 
    ? authHeader.slice(7) 
    : authHeader;

  if (!safeCompare(token, config.API_SECRET_KEY)) {
    logger.warn('Invalid API key', {
      ip: req.ip,
      userAgent: req.get('User-Agent'),
    });
    
    res.status(401).json({
      success: false,
      error: 'Invalid API key',
    });
    return;
  }

  logger.debug('API key authentication successful', {
    ip: req.ip,
    userAgent: req.get('User-Agent'),
  });

  next();
}

/**
 * Middleware to check if payment logging is enabled
 */
export function requirePaymentLogging(req: Request, res: Response, next: NextFunction): void {
  if (!config.PAYMENT_LOG_ENABLED) {
    logger.warn('Payment logging is disabled', {
      ip: req.ip,
      endpoint: req.path,
    });
    
    res.status(503).json({
      success: false,
      error: 'Payment logging is currently disabled',
    });
    return;
  }

  next();
}
