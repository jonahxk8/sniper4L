import { randomUUID } from 'node:crypto';
import { colors, makeEmbed } from './ui.js';
import { personLabel } from './bleed.js';

export class BotError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BotError';
    this.code = code;
  }
}

export function mapError(error) {
  if (error?.code === 10062) return { title: 'Interaction expired', message: 'Run the command again.', color: colors.warning };
  if (error?.code === 40060) return { title: 'Interaction already answered', message: 'Use the latest interaction or run the command again.', color: colors.warning };
  if (error?.code === 50013 || error?.rawError?.code === 50013) return { title: 'Missing permission', message: 'Give the bot the permission shown in the command response.', color: colors.error };
  if (error instanceof BotError) return { title: 'Unable to complete', message: error.message, color: colors.warning };
  if (error?.status === 429) return { title: 'Rate limited', message: 'Discord asked us to wait. Try again shortly.', color: colors.warning };
  return null;
}

export async function acknowledgeError(interaction, client, error, context = {}) {
  const mapped = mapError(error);
  const errorId = randomUUID().slice(0, 8).toUpperCase();
  const action = context.action ?? interaction.commandName ?? interaction.customId ?? 'interaction';
  // Panel name for diagnosability: cfg:<guild>:<user>:<category>:<act>
  // and friends collapse to e.g. "config:guard".
  const panel = context.panel ?? (() => {
    const parts = String(interaction.customId ?? '').split(':');
    if (parts[0] === 'cfg') return `config:${parts[3] ?? 'home'}`;
    if (['setup', 'logs', 'help'].includes(parts[0])) return parts[0];
    return null;
  })();
  if (!mapped) {
    console.error('[error]', {
      errorId,
      guildId: context.guildId ?? interaction.guildId ?? null,
      userId: context.userId ?? interaction.user?.id ?? null,
      action,
      panel,
      outcome: 'failed',
      error: error?.message ?? 'Unknown error',
      code: error?.code ?? null,
      status: error?.status ?? null,
      // Discord's structured validation errors (which field/component
      // was rejected) — the part that makes error IDs diagnosable.
      rawErrors: error?.rawError?.errors
        ? JSON.stringify(error.rawError.errors).slice(0, 2000) : null,
      stack: error?.stack ?? null,
    });
  }
  if (interaction.guild) {
    const { logEvent } = await import('./logs.js').catch(() => ({}));
    logEvent?.(client, interaction.guild, 'errors', {
      title: mapped?.title ?? 'Error',
      summary: `An error occurred in **${interaction.guild.name}** during **${action}**${panel ? ` (panel **${panel}**)` : ''} for ${personLabel(interaction.member ?? interaction.user)}. Error ID **${errorId}**.`,
      action,
      actor: interaction.member ?? interaction.user,
      details: { errorId, panel, code: error?.code ?? null, status: error?.status ?? null, message: mapped?.message ?? error?.message ?? 'Unknown', rawErrors: error?.rawError?.errors ? JSON.stringify(error.rawError.errors).slice(0, 1000) : null },
      alert: !mapped,
    });
  }
  if (error?.code === 10062 || error?.code === 40060) return;
  const embed = makeEmbed(client, {
    title: mapped?.title ?? 'Something went wrong',
    description: mapped?.message ?? `An unexpected error occurred. Quote error ID ${errorId}.`,
    accent: mapped?.color ?? colors.error,
  });
  const payload = { embeds: [embed], ephemeral: true };
  try {
    if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
    else await interaction.reply(payload);
  } catch (replyError) {
    if (replyError?.code !== 10062 && replyError?.code !== 40060) console.error('[error-reply]', replyError?.message);
  }
}
