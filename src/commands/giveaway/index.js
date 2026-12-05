const {
  handleIncomingGiveawayCommand,
  invalidateGroupCache,
} = require('../../services/giveawayService');

/**
 * Intercept incoming giveaway trigger command cleanly before general bot routing.
 */
async function handleIncoming({ sock, msg, body, chatJid, isGroup }) {
  return handleIncomingGiveawayCommand({
    sock,
    msg,
    body,
    chatJid,
    isGroup,
  });
}

module.exports = {
  handleIncoming,
  invalidateGroupCache,
};
