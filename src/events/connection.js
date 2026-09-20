const DisconnectReason = {
  connectionClosed: 428,
  connectionLost: 408,
  connectionReplaced: 440,
  timedOut: 408,
  loggedOut: 401,
  badSession: 500,
  restartRequired: 515,
  multideviceMismatch: 411
};
const logger = require('../config/logger');

function logConnectionState(connection) {
  if (connection === 'connecting') {
    logger.info('connecting to WhatsApp');
  }

  if (connection === 'open') {
    logger.info('login success');
  }
}

function resolveDisconnect(lastDisconnect) {
  const statusCode = lastDisconnect?.error?.output?.statusCode;
  const reason = lastDisconnect?.error?.message || 'unknown';
  const isLoggedOut = statusCode === DisconnectReason.loggedOut;

  return {
    statusCode,
    reason,
    shouldReconnect: !isLoggedOut,
    isLoggedOut
  };
}

module.exports = { logConnectionState, resolveDisconnect };
