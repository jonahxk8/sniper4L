export function ownsTagPanel(customId, guildId, userId) {
  const parts = customId.split(':');
  return parts.length >= 4 && parts[0] === 'tag' && parts[1] === guildId && parts[2] === userId;
}
