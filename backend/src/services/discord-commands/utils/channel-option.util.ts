import { ChannelType, Guild, GuildBasedChannel, PermissionFlagsBits } from 'discord.js';

/** Channel types every rule command accepts. */
export const RULE_CHANNEL_TYPES: readonly ChannelType[] = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

const MAX_CHOICES = 25;
const MAX_CHOICE_NAME = 100;

function searchable(value: string): string {
  // Channel names often carry emoji and separators such as "🗝️│verify".
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Discord sends a bot the channels it can't view with the name "___hidden___".
 * Bouncer can't post verification messages there, so they aren't offered.
 */
function botCanView(guild: Guild, channel: GuildBasedChannel): boolean {
  const me = guild.members.me;
  return !!me && me.permissionsIn(channel).has(PermissionFlagsBits.ViewChannel);
}

function choiceName(channel: GuildBasedChannel): string {
  const category = channel.parent?.name;
  const name = `#${channel.name}${category ? ` · ${category}` : ''}`;
  return name.length > MAX_CHOICE_NAME ? `${name.slice(0, MAX_CHOICE_NAME - 1)}…` : name;
}

/**
 * Up to 25 channel choices: channels with Bouncer rules first, then channels named
 * like verification channels, then the rest in server order.
 */
export function channelChoices(
  guild: Guild,
  query: string,
  ruleChannelIds: ReadonlySet<string>,
  types: readonly ChannelType[] = RULE_CHANNEL_TYPES,
): { name: string; value: string }[] {
  const terms = searchable(query).split(' ').filter(Boolean);
  const rank = (channel: GuildBasedChannel) =>
    ruleChannelIds.has(channel.id) ? 0 : /verif/i.test(channel.name) ? 1 : 2;
  const position = (channel: GuildBasedChannel) =>
    [channel.parent?.position ?? -1, 'position' in channel ? channel.position : 0];
  return [...guild.channels.cache.values()]
    .filter(channel => types.includes(channel.type) && botCanView(guild, channel))
    .filter(channel => {
      const text = searchable(`${channel.name} ${channel.parent?.name || ''}`);
      return terms.every(term => text.includes(term)) || channel.id === query.trim();
    })
    .sort((a, b) => {
      const [ra, rb] = [rank(a), rank(b)];
      if (ra !== rb) return ra - rb;
      const [pa, pb] = [position(a), position(b)];
      return pa[0] - pb[0] || pa[1] - pb[1] || a.name.localeCompare(b.name);
    })
    .slice(0, MAX_CHOICES)
    .map(channel => ({ name: choiceName(channel), value: channel.id }));
}

/**
 * Resolves a channel field: a chosen suggestion (channel ID), a pasted ID or
 * <#mention>, or one exact channel name. Only this server's channels of the
 * allowed types are accepted.
 */
export async function resolveChannelOption(
  interaction: { guild: Guild | null; options: { getString(name: string): string | null } },
  types: readonly ChannelType[] = RULE_CHANNEL_TYPES,
): Promise<{ channel: GuildBasedChannel } | { error: string }> {
  const guild = interaction.guild;
  const value = (interaction.options.getString('channel') || '').trim();
  if (!guild || !value) return { error: 'Choose a channel from the list.' };
  const id = value.match(/^<#(\d{17,22})>$/)?.[1] || (/^\d{17,22}$/.test(value) ? value : null);
  let channel: GuildBasedChannel | null | undefined;
  if (id) {
    channel = guild.channels.cache.get(id);
    if (!channel) {
      try { channel = await guild.channels.fetch(id); } catch { channel = null; }
    }
  } else {
    const name = value.replace(/^#/, '').toLowerCase();
    const matches = [...guild.channels.cache.values()]
      .filter(candidate => types.includes(candidate.type) && botCanView(guild, candidate) && candidate.name.toLowerCase() === name);
    if (matches.length > 1) return { error: 'Several channels have that name. Choose one from the list.' };
    channel = matches[0];
  }
  if (!channel || channel.guild.id !== guild.id) return { error: 'Channel not found in this server. Choose one from the list.' };
  if (!types.includes(channel.type)) {
    return { error: types.includes(ChannelType.GuildAnnouncement)
      ? 'Choose a text or announcement channel.' : 'Choose a text channel.' };
  }
  if (!botCanView(guild, channel)) return { error: 'Bouncer can\'t view that channel. Give Bouncer access to it, or choose another channel.' };
  return { channel };
}
