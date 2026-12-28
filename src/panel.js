export function ownsTagPanel(customId, guildId, userId) {
  const parts = customId.split(':');
  return parts.length >= 4 && parts[0] === 'tag' && parts[1] === guildId && parts[2] === userId;
}

export function parsePanelCustomId(customId, prefix) {
  const parts = String(customId ?? '').split(':');
  if (parts.length < 5 || parts[0] !== prefix) return null;
  return { guildId: parts[1], userId: parts[2], category: parts[3], action: parts.slice(4).join(':') };
}
export function ownsConfigPanel(customId, guildId, userId) {
  const parsed = parsePanelCustomId(customId, 'cfg') ?? parsePanelCustomId(customId, 'cfg-modal');
  return Boolean(parsed && parsed.guildId === guildId && parsed.userId === userId);
}
