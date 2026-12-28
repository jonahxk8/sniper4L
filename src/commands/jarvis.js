// /jarvis — everyone may use it (no whitelist gate). Admins can turn
// the whole module off in /config -> Jarvis; when off, every form
// replies with one minimal disabled embed. Personal results (todo,
// reminders, persona, help) are ephemeral; lookups are public.
import { SlashCommandBuilder } from 'discord.js';
import { BotError } from '../errors.js';
import {
  handleJarvisAsk, jarvisEmbed, jarvisEnabled, jarvisHelpSpec, parseJarvisIntent,
  personaFor, reminderListSpec, setPersona, todoListSpec,
} from '../jarvis.js';
import { messageEmbed } from '../ui.js';

export const JARVIS_DISABLED_TEXT =
  'Jarvis is off in this server. An admin can turn it on in /config → Jarvis.';

const PERSONAL_INTENTS = new Set([
  'todo-add', 'todo-list', 'todo-done', 'todo-remove', 'todo-clear',
  'remind', 'remind-list', 'remind-cancel', 'persona', 'help', 'greeting',
]);

export const data = new SlashCommandBuilder()
  .setName('jarvis')
  .setDescription('Ask Jarvis: time, weather, Wikipedia, definitions, news, jokes, todos, reminders')
  .addSubcommand((s) => s.setName('ask')
    .setDescription('Ask in plain words, e.g. "weather in Los Angeles"')
    .addStringOption((o) => o.setName('query')
      .setDescription('What to ask').setRequired(true).setMaxLength(300)))
  .addSubcommand((s) => s.setName('todo-add')
    .setDescription('Save a todo (Jarvis remembers it for you)')
    .addStringOption((o) => o.setName('text')
      .setDescription('What to remember').setRequired(true).setMaxLength(200)))
  .addSubcommand((s) => s.setName('todo-list')
    .setDescription('List your todos')
    .addIntegerOption((o) => o.setName('page')
      .setDescription('Page number').setMinValue(1)))
  .addSubcommand((s) => s.setName('todo-done')
    .setDescription('Mark a todo done')
    .addIntegerOption((o) => o.setName('id')
      .setDescription('Todo number from /jarvis todo-list').setRequired(true).setMinValue(1)))
  .addSubcommand((s) => s.setName('todo-remove')
    .setDescription('Remove a todo')
    .addIntegerOption((o) => o.setName('id')
      .setDescription('Todo number from /jarvis todo-list').setRequired(true).setMinValue(1)))
  .addSubcommand((s) => s.setName('todo-clear')
    .setDescription('Clear completed todos (or all of them)')
    .addStringOption((o) => o.setName('scope')
      .setDescription('What to clear')
      .addChoices(
        { name: 'completed', value: 'done' },
        { name: 'all', value: 'all' },
      )))
  .addSubcommand((s) => s.setName('remind')
    .setDescription('Set a reminder, e.g. in 10m / 2h / 1d')
    .addStringOption((o) => o.setName('in')
      .setDescription('When: 10m, 2h, 1d, 1h30m').setRequired(true).setMaxLength(30))
    .addStringOption((o) => o.setName('text')
      .setDescription('What to remind you about').setRequired(true).setMaxLength(200)))
  .addSubcommand((s) => s.setName('reminders')
    .setDescription('List or cancel your pending reminders')
    .addIntegerOption((o) => o.setName('cancel')
      .setDescription('Reminder number to cancel').setMinValue(1)))
  .addSubcommand((s) => s.setName('persona')
    .setDescription('Switch greeting persona: JARVIS or FRIDAY')
    .addStringOption((o) => o.setName('name')
      .setDescription('Persona to use')
      .addChoices(
        { name: 'JARVIS', value: 'jarvis' },
        { name: 'FRIDAY', value: 'friday' },
      )))
  .addSubcommand((s) => s.setName('help')
    .setDescription('What Jarvis can do'));

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const guildId = interaction.guild.id;
  const userId = interaction.user.id;
  if (!jarvisEnabled(guildId)) {
    await interaction.reply({
      embeds: [messageEmbed(JARVIS_DISABLED_TEXT)], ephemeral: true,
    });
    return;
  }
  const sub = interaction.options.getSubcommand();
  const ctx = {
    guildId, userId, channelId: interaction.channelId,
    guild: interaction.guild, client,
  };

  if (sub === 'help') {
    await interaction.reply({
      embeds: [jarvisEmbed(jarvisHelpSpec(personaFor(guildId, userId)))],
      ephemeral: true, allowedMentions: { parse: [] },
    });
    return;
  }
  if (sub === 'persona') {
    const name = interaction.options.getString('name');
    if (!name) {
      const current = personaFor(guildId, userId);
      await interaction.reply({
        embeds: [jarvisEmbed({
          title: current.name,
          description: `${current.greeting} Current persona: ${current.name}. `
            + 'Switch with /jarvis persona name:friday.',
        })],
        ephemeral: true, allowedMentions: { parse: [] },
      });
      return;
    }
    const next = setPersona(userId, name);
    await interaction.reply({
      embeds: [jarvisEmbed({
        title: next.name,
        description: `${next.greeting} Persona saved — greetings come from ${next.name} now.`,
      })],
      ephemeral: true, allowedMentions: { parse: [] },
    });
    return;
  }
  if (sub === 'todo-list') {
    await interaction.reply({
      embeds: [jarvisEmbed(todoListSpec(guildId, userId,
        interaction.options.getInteger('page') ?? 1))],
      ephemeral: true, allowedMentions: { parse: [] },
    });
    return;
  }
  if (sub === 'reminders' && !interaction.options.getInteger('cancel')) {
    await interaction.reply({
      embeds: [jarvisEmbed(reminderListSpec(guildId, userId))],
      ephemeral: true, allowedMentions: { parse: [] },
    });
    return;
  }

  // Everything else routes through the same natural-language handler
  // as ,jarvis, so slash and prefix can never drift apart.
  const askText = {
    ask: () => interaction.options.getString('query', true),
    'todo-add': () => `todo add ${interaction.options.getString('text', true)}`,
    'todo-done': () => `todo done ${interaction.options.getInteger('id', true)}`,
    'todo-remove': () => `todo remove ${interaction.options.getInteger('id', true)}`,
    'todo-clear': () => `todo clear ${interaction.options.getString('scope') ?? 'done'}`,
    remind: () => `remind me in ${interaction.options.getString('in', true)} `
      + `to ${interaction.options.getString('text', true)}`,
    reminders: () => `cancel reminder ${interaction.options.getInteger('cancel', true)}`,
  }[sub]();
  const personal = PERSONAL_INTENTS.has(parseJarvisIntent(askText).intent);
  await interaction.deferReply({ ephemeral: personal });
  const { spec } = await handleJarvisAsk(askText, ctx);
  await interaction.editReply({
    embeds: [jarvisEmbed(spec)], allowedMentions: { parse: [] },
  });
}
