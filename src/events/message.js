const logger = require('../config/logger');
const { routeMessage } = require('../handlers/messageRouter');
const { welcomeNewMembers } = require('../commands/group');
const { invalidateGroupCache } = require('../commands/giveaway');

function bindMessageEvents(sock) {
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      try {
        if (!msg.message || msg.key.fromMe) continue;
        await routeMessage(sock, msg);
      } catch (error) {
        logger.error({ err: error }, 'failed processing incoming message');
      }
    }
  });

  sock.ev.on('group-participants.update', async (update) => {
    try {
      if (update?.id) invalidateGroupCache(update.id);
      await welcomeNewMembers(sock, update);
    } catch (error) {
      logger.warn({ err: error, update }, 'failed handling welcome event');
    }
  });

  const contactRepository = require('../repositories/contactRepository');

  sock.ev.on('contacts.upsert', async (contacts) => {
    for (const c of (contacts || [])) {
      const name = c.name || c.notify || c.verifiedName;
      if (c.id && name) {
        await contactRepository.upsert(c.id, name).catch(() => {});
      }
    }
  });

  sock.ev.on('contacts.update', async (updates) => {
    for (const c of (updates || [])) {
      const name = c.name || c.notify || c.verifiedName;
      if (c.id && name) {
        await contactRepository.upsert(c.id, name).catch(() => {});
      }
    }
  });
}

module.exports = { bindMessageEvents };
