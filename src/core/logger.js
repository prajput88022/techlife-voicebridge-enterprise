'use strict';
const winston = require('winston');
const DailyRotate = require('winston-daily-rotate-file');
const path = require('path');
const fs = require('fs');

const LOG_DIR  = process.env.LOG_DIR  || '/var/log/techlife';
const LOG_LEVEL= process.env.LOG_LEVEL|| 'info';

try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}

const consoleFmt = winston.format.combine(
  winston.format.colorize(),
  winston.format.timestamp({ format: 'HH:mm:ss' }),
  winston.format.printf(({ timestamp, level, label, message }) =>
    `${timestamp} ${level} ${label ? `[${label}]` : ''} ${message}`)
);
const fileFmt = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ timestamp, level, label, message, stack }) =>
    `${timestamp} ${level.toUpperCase().padEnd(5)} ${label ? `[${label}]` : ''} ${message}${stack ? '\n' + stack : ''}`)
);

function createLogger(label = 'app') {
  return winston.createLogger({
    level: LOG_LEVEL,
    defaultMeta: { label },
    transports: [
      new winston.transports.Console({ format: consoleFmt }),
      new DailyRotate({
        dirname: LOG_DIR, filename: 'vb-%DATE%.log',
        datePattern: 'YYYY-MM-DD', maxFiles: '30d', format: fileFmt,
      }),
    ],
  });
}
module.exports = { createLogger };
