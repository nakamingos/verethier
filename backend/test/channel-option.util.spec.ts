import { ChannelType } from 'discord.js';
import { channelChoices, resolveChannelOption } from '../src/services/discord-commands/utils/channel-option.util';

describe('Setup channel field', () => {
  const id = (n: number) => '1' + String(n).padStart(17, '0');
  function guildWith(channels: any[], hidden: string[] = []) {
    const guild: any = { id: 'guild', channels: { cache: new Map(), fetch: jest.fn().mockRejectedValue(new Error('Unknown Channel')) },
      members: { me: { permissionsIn: (channel: any) => ({ has: () => !hidden.includes(channel.id) }) } } };
    for (const channel of channels) guild.channels.cache.set(channel.id, { guild, position: 0, ...channel });
    return guild;
  }
  const category = (name: string, position: number) => ({ name, position });
  const welcome = category('WELCOME', 0), admin = category('ADMIN TALK', 1), verify = category('VERIFICATION', 5);
  const channels = () => [
    { id: id(1), name: 'rules', type: ChannelType.GuildText, parent: welcome, position: 0 },
    { id: id(2), name: 'mods-only', type: ChannelType.GuildText, parent: admin, position: 0 },
    { id: id(3), name: '🗝️│verify-collections', type: ChannelType.GuildText, parent: verify, position: 0 },
    { id: id(4), name: '🧱│ethscriptions-chat', type: ChannelType.GuildText, parent: welcome, position: 1 },
    { id: id(5), name: 'voice', type: ChannelType.GuildVoice, parent: welcome, position: 2 },
    { id: id(6), name: 'news', type: ChannelType.GuildAnnouncement, parent: admin, position: 1 },
  ];

  it('lists channels with Bouncer rules first, then verification-named channels, then server order', () => {
    const guild = guildWith(channels());
    const choices = channelChoices(guild, '', new Set([id(4)]));
    expect(choices.map(choice => choice.value)).toEqual([id(4), id(3), id(1), id(2), id(6)]);
    expect(choices[1]).toEqual({ name: '#🗝️│verify-collections · VERIFICATION', value: id(3) });
  });

  it('matches typed words against names without emoji or separators, and category names', () => {
    const guild = guildWith(channels());
    expect(channelChoices(guild, 'verify', new Set()).map(choice => choice.value)).toEqual([id(3)]);
    expect(channelChoices(guild, 'verify collections', new Set()).map(choice => choice.value)).toEqual([id(3)]);
    expect(channelChoices(guild, 'admin', new Set()).map(choice => choice.value)).toEqual([id(2), id(6)]);
  });

  it('respects the allowed types and returns at most 25 choices with short names', () => {
    const many = Array.from({ length: 40 }, (_, n) => ({ id: id(100 + n), name: `room-${n}-${'x'.repeat(120)}`, type: ChannelType.GuildText, position: n }));
    const choices = channelChoices(guildWith([...channels(), ...many]), '', new Set(), [ChannelType.GuildText]);
    expect(choices).toHaveLength(25);
    expect(choices.some(choice => choice.value === id(6))).toBe(false);
    expect(choices.every(choice => choice.name.length <= 100)).toBe(true);
  });

  it('leaves out channels Bouncer cannot view and refuses them when pasted', async () => {
    const guild = guildWith([...channels(), { id: id(7), name: '___hidden___', type: ChannelType.GuildText, parent: admin, position: 2 }], [id(7), id(2)]);
    const choices = channelChoices(guild, '', new Set()).map(choice => choice.value);
    expect(choices).not.toContain(id(7));
    expect(choices).not.toContain(id(2));
    expect(await resolve(guild, id(2))).toEqual({ error: expect.stringContaining("Bouncer can't view that channel") });
    expect(await resolve(guild, 'mods-only')).toEqual({ error: expect.stringContaining('not found') });
    const noBot = guildWith(channels());
    noBot.members.me = null;
    expect(channelChoices(noBot, '', new Set())).toEqual([]);
  });

  const resolve = (guild: any, input: string | null, types?: ChannelType[]) =>
    resolveChannelOption({ guild, options: { getString: () => input } }, types);

  it('accepts a chosen ID, a pasted mention or one exact name', async () => {
    const guild = guildWith(channels());
    expect(await resolve(guild, id(3))).toEqual({ channel: guild.channels.cache.get(id(3)) });
    expect(await resolve(guild, `<#${id(6)}>`)).toEqual({ channel: guild.channels.cache.get(id(6)) });
    expect(await resolve(guild, '#Mods-Only')).toEqual({ channel: guild.channels.cache.get(id(2)) });
  });

  it('fetches an uncached ID and rejects other servers, wrong types, duplicates and unknown input', async () => {
    const guild = guildWith([...channels(), { id: id(7), name: 'rules', type: ChannelType.GuildText }]);
    const fetched = { id: id(8), name: 'late', type: ChannelType.GuildText, guild };
    guild.channels.fetch.mockResolvedValueOnce(fetched);
    expect(await resolve(guild, id(8))).toEqual({ channel: fetched });
    guild.channels.fetch.mockResolvedValueOnce({ id: id(9), type: ChannelType.GuildText, guild: { id: 'other' } });
    expect(await resolve(guild, id(9))).toEqual({ error: expect.stringContaining('not found in this server') });
    expect(await resolve(guild, id(5))).toEqual({ error: 'Choose a text or announcement channel.' });
    expect(await resolve(guild, id(6), [ChannelType.GuildText])).toEqual({ error: 'Choose a text channel.' });
    expect(await resolve(guild, 'rules')).toEqual({ error: expect.stringContaining('Several channels') });
    expect(await resolve(guild, 'nowhere')).toEqual({ error: expect.stringContaining('not found') });
    expect(await resolve(guild, '')).toEqual({ error: 'Choose a channel from the list.' });
    expect(await resolve(null, id(3))).toEqual({ error: 'Choose a channel from the list.' });
  });
});
