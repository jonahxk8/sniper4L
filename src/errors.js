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

// Silent ignore (phase 12, from jonahxk8/guard): unauthorized use of an
// admin command gets NO reply at all. Authorization failures on admin
// surfaces throw this marked type; acknowledgeError (slash/components/
// modals) and the prefix dispatcher recognize it centrally, so no
// handler has to remember to stay quiet. The message is kept for logs
// and tests — it is never sent to the user. Functional errors (bad
// input, not found, the bot missing a Discord permission) stay plain
// BotErrors and still reply.
export class AuthorizationError extends BotError {
  constructor(message) {
    super('UNAUTHORIZED', message);
    this.name = 'AuthorizationError';
    this.silent = true;
  }
}

export function isSilentIgnore(error) {
  return Boolean(error?.silent) || error instanceof AuthorizationError;
}

// Slash silent-ignore: briefly "thinking", then nothing. Defer (when
// not already answered) and delete the deferred reply. If the handler
// already replied publicly there is nothing invisible to delete —
// deleteReply is still attempted best-effort. Never throws, never
// double-replies.
export async function silentIgnoreInteraction(interaction) {
  try {
    if (!interaction.deferred && !interaction.replied) {
      await interaction.deferReply({ ephemeral: true });
    }
    await interaction.deleteReply();
  } catch {
    // Expired/already-answered interactions: silence is still achieved.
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
  if (isSilentIgnore(error)) {
    // Reply-only silence: a quiet DB-only audit record, no channel
    // post, no user-facing reply (defer + delete, guard-repo style).
    if (interaction.guild) {
      const { logEvent } = await import('./logs.js').catch(() => ({}));
      logEvent?.(client, interaction.guild, 'errors', {
        title: 'Unauthorized admin command ignored',
        summary: `${personLabel(interaction.member ?? interaction.user)} tried **${context.action ?? interaction.commandName ?? interaction.customId ?? 'an admin command'}** in **${interaction.guild.name}** without permission and was silently ignored.`,
        action: context.action ?? interaction.commandName ?? 'interaction',
        actor: interaction.member ?? interaction.user,
        dbOnly: true,
      });
    }
    await silentIgnoreInteraction(interaction);
    return;
  }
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
