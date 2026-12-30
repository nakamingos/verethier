import { BouncerLogService } from '../src/services/bouncer-log.service';
import { PrivacyService } from '../src/portal/privacy.service';
import { RoleActionService } from '../src/services/role-action.service';
import { WalletCheckService } from '../src/services/wallet-check.service';
import { StampsOwnershipService } from '../src/services/stamps-ownership.service';
import { CounterpartyOwnershipService } from '../src/services/counterparty-ownership.service';
import { TezosOwnershipService } from '../src/services/tezos-ownership.service';
import { SolanaOwnershipService } from '../src/services/solana-ownership.service';
import { Erc20OwnershipService } from '../src/services/erc20-ownership.service';
import { EthscriptionsOwnershipService } from '../src/services/ethscriptions-ownership.service';
import { OrdinalsOwnershipService } from '../src/services/ordinals-ownership.service';
import { EnvironmentConfig } from '../src/config/environment.config';
import { WalletBlockService } from '../src/services/wallet-block.service';
import { AssetOwnershipService } from '../src/services/asset-ownership.service';
import { NftOwnershipService } from '../src/services/nft-ownership.service';
import { Test, TestingModule } from '@nestjs/testing';
import { DiscordVerificationService } from '../src/services/discord-verification.service';
import { DbService } from '../src/services/db.service';
import { NonceService } from '../src/services/nonce.service';
import { DataService } from '../src/services/data.service';
import { UserAddressService } from '../src/services/user-address.service';
import { Logger } from '@nestjs/common';
import { MessageFlags } from 'discord.js';
import { boundedEmbedDescription } from '../src/utils/discord-embed.util';

// Mock Logger methods to suppress error output during tests
const loggerSpy = jest.spyOn(Logger, 'error').mockImplementation(() => {});
const loggerDebugSpy = jest.spyOn(Logger, 'debug').mockImplementation(() => {});

const mockDbService = {
  findRuleByMessageId: jest.fn(),
  getRulesByChannel: jest.fn(),
  trackRoleAssignment: jest.fn(),
  getRoleMappings: jest.fn().mockResolvedValue([
    {
      id: 1,
      role_id: 'role-id',
      slug: 'test-collection',
      min_items: 1,
      attribute_key: 'ALL',
      attribute_value: 'ALL'
    },
    {
      id: 2,
      role_id: 'role-id-2',
      slug: 'other-collection',
      min_items: 1,
      attribute_key: 'ALL',
      attribute_value: 'ALL'
    }
  ]),
  getUserRoleHistory: jest.fn().mockResolvedValue([])
};

const mockNonceService = {
  createNonce: jest.fn(),
};

const mockDataService = {
  getCollectionNames: jest.fn().mockResolvedValue({
    'test-collection': {
      name: 'The Test Collection',
      singleName: 'Comrade',
    },
    'other-collection': {
      name: 'The Other Collection',
      singleName: 'Misprint',
    },
    'third-collection': {
      name: 'The Third Collection',
      singleName: 'EtherPhunk',
    },
  }),
  checkAssetOwnershipWithCriteria: jest.fn().mockResolvedValue(0),
};

const mockUserAddressService = {
  getUserAddresses: jest.fn().mockResolvedValue(['0x3434343434343434343434343434343434343434']),
};

const mockGuildMember = {
  id: 'user-id',
  displayName: 'Test User',
  user: {
    username: 'testuser',
    id: 'user-id'
  },
  roles: {
    add: jest.fn(),
    cache: {
      has: jest.fn().mockReturnValue(false),
      keys: jest.fn().mockReturnValue([]),
    }
  },
};

const mockFetchedGuild = {
  id: 'guild-id',
  members: {
    fetch: jest.fn().mockResolvedValue(mockGuildMember),
  },
  roles: {
    fetch: jest.fn().mockImplementation(async (roleId: string) => {
      if (roleId === 'role-id') return { id: 'role-id', name: 'Test Role' };
      if (roleId === 'role-id-2') return { id: 'role-id-2', name: 'Test Role 2' };
      if (roleId === 'role-id-3') return { id: 'role-id-3', name: 'Bonus Role' };
      if (roleId === 'role-id-4') return { id: 'role-id-4', name: 'Second Bonus Role' };
      if (roleId === 'role-id-5') return { id: 'role-id-5', name: 'Third Bonus Role' };
      return undefined;
    }),
  },
};

const mockClient = {
  guilds: {
    cache: new Map([
      ['guild-id', {
        id: 'guild-id',
        name: 'Test Guild',
        members: {
          fetch: jest.fn().mockResolvedValue({
            ...mockGuildMember,
            roles: {
              ...mockGuildMember.roles,
              cache: {
                ...mockGuildMember.roles.cache,
                has: jest.fn().mockReturnValue(false), // User doesn't have the role by default
              }
            },
          }),
        },
        roles: {
          cache: {
            get: jest.fn().mockReturnValue({ id: 'role-id', name: 'Test Role' }),
            map: jest.fn().mockReturnValue([{ id: 'role-id', name: 'Test Role' }])
          }
        }
      }]
    ]),
    fetch: jest.fn().mockResolvedValue(mockFetchedGuild),
  },
  get: jest.fn().mockImplementation((id) => {
    return mockClient.guilds.cache.get(id);
  })
};

const mockInteraction = {
  guild: { 
    id: 'guild-id', 
    name: 'Test Guild', 
    iconURL: jest.fn().mockReturnValue('https://example.com/icon.png'),
    roles: { cache: new Map([['role-id', { id: 'role-id', name: 'Test Role' }]]) } 
  },
  channel: { id: 'channel-id' },
  channelId: 'channel-id',
  message: { id: 'message-id' },
  user: { id: 'user-id', tag: 'testuser#1234', avatarURL: () => 'avatar-url' },
  deferReply: jest.fn(),
  editReply: jest.fn(),
  reply: jest.fn(),
  isRepliable: jest.fn().mockReturnValue(true),
  deferred: true,
};

describe('DiscordVerificationService', () => {
  let service: DiscordVerificationService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: BouncerLogService, useValue: undefined },
        { provide: PrivacyService, useValue: undefined },
        { provide: RoleActionService, useValue: undefined },
        { provide: WalletCheckService, useValue: undefined },
        { provide: StampsOwnershipService, useValue: undefined },
        { provide: CounterpartyOwnershipService, useValue: undefined },
        { provide: TezosOwnershipService, useValue: undefined },
        { provide: SolanaOwnershipService, useValue: undefined },
        { provide: Erc20OwnershipService, useValue: undefined },
        { provide: EthscriptionsOwnershipService, useValue: undefined },
        { provide: OrdinalsOwnershipService, useValue: undefined },
        { provide: WalletBlockService, useValue: { allowedAddresses: async (_serverId, wallets) => wallets, assertAllowed: jest.fn().mockResolvedValue(undefined) } },
        AssetOwnershipService,
        { provide: NftOwnershipService, useValue: { count: jest.fn() } },
        DiscordVerificationService,
        { provide: DbService, useValue: mockDbService },
        { provide: NonceService, useValue: mockNonceService },
        { provide: DataService, useValue: mockDataService },
        { provide: UserAddressService, useValue: mockUserAddressService },
      ],
    }).compile();

    service = module.get<DiscordVerificationService>(DiscordVerificationService);
    service.initialize(mockClient as any);
    jest.clearAllMocks();
    loggerSpy.mockClear();
    loggerDebugSpy.mockClear();
    mockGuildMember.roles.cache.has.mockReturnValue(false);
    mockGuildMember.roles.cache.keys.mockReturnValue([]);
    mockFetchedGuild.members.fetch.mockResolvedValue(mockGuildMember);
  });

  afterAll(() => {
    loggerSpy.mockRestore();
    loggerDebugSpy.mockRestore();
  });

  describe('requestVerification', () => {
    it('should create verification request successfully', async () => {
      mockDbService.getRulesByChannel.mockResolvedValue([{ role_id: 'role-id' }]);
      mockNonceService.createNonce.mockResolvedValue('test-nonce');

      await service.requestVerification(mockInteraction as any);

      // Note: deferReply is now handled by the caller, not by requestVerification
      expect(mockDbService.getRulesByChannel).toHaveBeenCalledWith('guild-id', 'channel-id');
      expect(mockNonceService.createNonce).toHaveBeenCalledWith(
        'user-id',
        'guild-id',
        'message-id',
        'channel-id',
        { userTag: 'testuser#1234', avatar: 'avatar-url', discordName: 'Test Guild', discordIcon: 'https://example.com/icon.png' }
      );
      expect(mockInteraction.editReply).toHaveBeenCalledWith({
        embeds: expect.arrayContaining([
          expect.objectContaining({
            data: expect.objectContaining({
              title: 'Wallet Verification'
            })
          })
        ]),
        components: expect.any(Array)
      });
    });

    it('puts saved-wallet controls beside Verify Now and still sends the link when they fail', async () => {
      const { ButtonBuilder, ButtonStyle, ActionRowBuilder, StringSelectMenuBuilder } = jest.requireActual('discord.js');
      mockDbService.getRulesByChannel.mockResolvedValue([{ role_id: 'role-id' }]);
      mockNonceService.createNonce.mockResolvedValue('test-nonce');
      const button = new ButtonBuilder().setCustomId('bouncer-recheck:evm').setLabel('Check saved wallets').setStyle(ButtonStyle.Secondary);
      const menu = new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('bouncer-recheck-family').addOptions({ label: 'EVM', value: 'evm' }));
      const controls = jest.fn().mockResolvedValue({ button, rows: [menu] });
      await service.requestVerification(mockInteraction as any, controls);
      expect(controls).toHaveBeenCalledWith([{ role_id: 'role-id' }]);
      let rows = mockInteraction.editReply.mock.calls.at(-1)[0].components.map((row: any) => row.toJSON());
      expect(rows).toHaveLength(2);
      expect(rows[0].components.map((c: any) => c.label)).toEqual(['Verify Now', 'Check saved wallets']);
      expect(rows[1].components[0].custom_id).toBe('bouncer-recheck-family');
      expect(mockInteraction.editReply.mock.calls.at(-1)[0].embeds[0].data.description).toMatch(/expires <t:\d+:R>\. Already verified\? Re-check your saved wallets without signing\.$/);

      await service.requestVerification(mockInteraction as any, jest.fn().mockRejectedValue(new Error('db down')));
      rows = mockInteraction.editReply.mock.calls.at(-1)[0].components.map((row: any) => row.toJSON());
      expect(rows).toHaveLength(1);
      expect(rows[0].components.map((c: any) => c.label)).toEqual(['Verify Now']);
      expect(mockInteraction.editReply.mock.calls.at(-1)[0].embeds[0].data.description).not.toContain('Re-check');
    });

    it('releases an abandoned link\'s stored reply after the nonce expires', async () => {
      jest.useFakeTimers();
      try {
        mockDbService.getRulesByChannel.mockResolvedValue([{ role_id: 'role-id' }]);
        mockNonceService.createNonce.mockResolvedValue('abandoned-nonce');
        await service.requestVerification(mockInteraction as any);
        expect(service.tempMessages['abandoned-nonce']).toBeDefined();
        jest.advanceTimersByTime(EnvironmentConfig.NONCE_EXPIRY + 59_000);
        expect(service.tempMessages['abandoned-nonce']).toBeDefined();
        jest.advanceTimersByTime(2_000);
        expect(service.tempMessages['abandoned-nonce']).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps the stored reply while a submission for that link is still running', async () => {
      jest.useFakeTimers();
      try {
        mockDbService.getRulesByChannel.mockResolvedValue([{ role_id: 'role-id' }]);
        mockNonceService.createNonce.mockResolvedValue('busy-nonce');
        await service.requestVerification(mockInteraction as any);
        const release = service.retainVerificationRequest('busy-nonce', 'user-id', 'guild-id');
        jest.advanceTimersByTime(EnvironmentConfig.NONCE_EXPIRY + 61_000);
        expect(service.tempMessages['busy-nonce']).toBeDefined();
        release();
        jest.advanceTimersByTime(61_000);
        expect(service.tempMessages['busy-nonce']).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });

    it('still issues a link when only the first rule\'s role was deleted', async () => {
      mockDbService.getRulesByChannel.mockResolvedValue([{ role_id: 'deleted-role' }, { role_id: 'role-id' }]);
      mockNonceService.createNonce.mockResolvedValue('test-nonce');
      await service.requestVerification(mockInteraction as any);
      expect(mockNonceService.createNonce).toHaveBeenCalled();
    });

    it('stops with an administrator hint when no rule role still exists', async () => {
      mockDbService.getRulesByChannel.mockResolvedValue([{ role_id: 'deleted-role', additional_roles: [{ id: 'also-deleted', name: 'Gone' }] }]);
      await service.requestVerification(mockInteraction as any);
      expect(mockNonceService.createNonce).not.toHaveBeenCalled();
      expect(mockInteraction.editReply).toHaveBeenCalledWith({ content: expect.stringContaining('run Check Setup') });
    });

    it('keeps the button URL within Discord limits with long Unicode names and image URLs', async () => {
      const nonce = 'a'.repeat(64);
      const interaction = {
        ...mockInteraction,
        guild: { ...mockInteraction.guild, name: '🍕'.repeat(100), iconURL: () => 'https://cdn.discordapp.com/icons/' + 'i'.repeat(150) },
        user: { ...mockInteraction.user, tag: '🍕'.repeat(32), avatarURL: () => 'https://cdn.discordapp.com/avatars/' + 'a'.repeat(150) },
        editReply: jest.fn(),
      };
      mockDbService.getRulesByChannel.mockResolvedValue([{ role_id: 'role-id' }]);
      mockNonceService.createNonce.mockResolvedValue(nonce);
      const baseUrl = jest.replaceProperty(EnvironmentConfig, 'BASE_URL', 'https://verethier.nomorelabs.xyz');
      try {
        await service.requestVerification(interaction as any);
        const reply = interaction.editReply.mock.calls[0][0];
        const url = reply.components[0].toJSON().components[0].url;
        expect(url).toBe(`https://verethier.nomorelabs.xyz/verify/${nonce}`);
        expect(url.length).toBeLessThanOrEqual(512);
        expect(mockNonceService.createNonce).toHaveBeenCalledWith('user-id', 'guild-id', 'message-id', 'channel-id', {
          userTag: interaction.user.tag,
          avatar: interaction.user.avatarURL(),
          discordName: interaction.guild.name,
          discordIcon: interaction.guild.iconURL(),
        });
      } finally {
        baseUrl.restore();
      }
    });

    it('should retire the previous verification link when a newer one is requested in the same channel', async () => {
      const previousInteraction = {
        ...mockInteraction,
        editReply: jest.fn(),
        isRepliable: jest.fn().mockReturnValue(true),
        deleteReply: jest.fn().mockResolvedValue(undefined),
      };

      mockDbService.getRulesByChannel.mockResolvedValue([{ role_id: 'role-id' }]);
      mockNonceService.createNonce.mockResolvedValue('test-nonce');

      service.tempMessages['old-nonce'] = previousInteraction as any;
      (service as any).nonceScopes['old-nonce'] = 'user-id:guild-id:channel-id';
      (service as any).latestRequestNonces['user-id:guild-id:channel-id'] = 'old-nonce';

      jest.useFakeTimers();
      try {
        await service.requestVerification(mockInteraction as any);

        expect(previousInteraction.editReply).toHaveBeenCalledWith({
          embeds: expect.arrayContaining([
            expect.objectContaining({
              data: expect.objectContaining({
                title: 'Verification Link Replaced',
                description: 'A newer verification link was requested. Please use the latest "Verify Now" button. This notice will disappear shortly.'
              })
            })
          ]),
          components: []
        });
        expect(previousInteraction.deleteReply).not.toHaveBeenCalled();

        jest.advanceTimersByTime(10_000);
        await Promise.resolve();

        expect(previousInteraction.deleteReply).toHaveBeenCalled();
        expect(service.tempMessages['old-nonce']).toBeUndefined();
        expect((service as any).latestRequestNonces['user-id:guild-id:channel-id']).toBe('test-nonce');
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps an in-flight verification reply when another link is requested, then cleans up only the old request', async () => {
      const old = {...mockInteraction,editReply:jest.fn(),deleteReply:jest.fn()};
      service.tempMessages['old']=old as any;
      (service as any).nonceScopes.old='user-id:guild-id:channel-id';
      (service as any).latestRequestNonces['user-id:guild-id:channel-id']='old';
      const release=service.retainVerificationRequest('old','user-id','guild-id');
      mockDbService.getRulesByChannel.mockResolvedValueOnce([{role_id:'role-id'}]);
      mockNonceService.createNonce.mockResolvedValueOnce('new');
      await service.requestVerification(mockInteraction as any);
      expect(old.editReply).not.toHaveBeenCalled();
      expect(old.deleteReply).not.toHaveBeenCalled();
      expect(service.tempMessages.old).toBe(old);
      await expect(service.addUserRole('user-id','role-id','guild-id','old')).resolves.toEqual(expect.objectContaining({roleId:'role-id'}));
      await service.sendVerificationComplete('guild-id','old',[]);
      expect(old.editReply).toHaveBeenCalled();
      expect(service.tempMessages.new).toBe(mockInteraction);
      expect((service as any).latestRequestNonces['user-id:guild-id:channel-id']).toBe('new');
      release();release();
      expect((service as any).activeVerificationRequests.size).toBe(0);
      expect(service.tempMessages.old).toBeUndefined();
      expect(service.tempMessages.new).toBe(mockInteraction);
    });
    it('preserves retryable current links and releases superseded requests only after their last caller', async () => {
      service.tempMessages.old=mockInteraction as any;
      (service as any).nonceScopes.old='user-id:guild-id:channel-id';
      (service as any).latestRequestNonces['user-id:guild-id:channel-id']='old';
      const first=service.retainVerificationRequest('old','user-id','guild-id');
      first();
      expect(service.tempMessages.old).toBe(mockInteraction);
      const releaseA=service.retainVerificationRequest('old','user-id','guild-id');
      const releaseB=service.retainVerificationRequest('old','user-id','guild-id');
      (service as any).latestRequestNonces['user-id:guild-id:channel-id']='new';
      releaseA(); releaseA();
      expect(service.tempMessages.old).toBe(mockInteraction);
      releaseB();
      expect(service.tempMessages.old).toBeUndefined();
      expect((service as any).latestRequestNonces['user-id:guild-id:channel-id']).toBe('new');
    });
    it('does not retain a reply belonging to another member or guild', () => {
      service.tempMessages.old=mockInteraction as any;
      expect(()=>service.retainVerificationRequest('old','another-user','guild-id')).toThrow('does not match');
      expect(()=>service.retainVerificationRequest('old','user-id','another-guild')).toThrow('does not match');
      expect((service as any).activeVerificationRequests.size).toBe(0);
    });
    it('reports a rule lookup outage as a retry, not as a channel without rules', async () => {
      mockDbService.getRulesByChannel.mockRejectedValue(new Error('connect ECONNREFUSED db.internal:5432'));
      await service.requestVerification(mockInteraction as any);
      expect(mockInteraction.editReply).toHaveBeenCalledWith({ content: 'Could not start verification right now. Please try again shortly.' });
      expect(mockNonceService.createNonce).not.toHaveBeenCalled();
    });

    it('should handle error when no rules found', async () => {
      mockDbService.getRulesByChannel.mockResolvedValue([]);

      await service.requestVerification(mockInteraction as any);

      expect(mockInteraction.editReply).toHaveBeenCalledWith({
        content: 'Error: No verification rules found for this channel.'
      });
    });
  });

  describe('addUserRole', () => {
    it('reads the member once per run and refreshes tracking without re-adding an existing role', async () => {
      const guild = mockClient.guilds.cache.get('guild-id');
      const member = {
        ...mockGuildMember,
        roles: { cache: { has: (roleId: string) => roleId === 'held' }, add: jest.fn() },
      };
      member.roles.add.mockResolvedValue(member);
      guild!.members.fetch.mockResolvedValueOnce(member as any);
      service.tempMessages['test-nonce'] = mockInteraction as any;
      const context = new Map();
      const data = { last_check_status: 'passed', matched_rule_ids: [1] };
      const existing = await service.addUserRole('user-id', 'held', 'guild-id', 'test-nonce', '1', data, context);
      await service.addUserRole('user-id', 'new', 'guild-id', 'test-nonce', '2', data, context);
      expect(existing.wasAlreadyAssigned).toBe(true);
      expect(guild!.members.fetch).toHaveBeenCalledTimes(1);
      expect(member.roles.add).toHaveBeenCalledTimes(1);
      expect(mockDbService.trackRoleAssignment).toHaveBeenCalledTimes(2);
      expect(mockDbService.trackRoleAssignment).toHaveBeenCalledWith(expect.objectContaining({ roleId: 'held', verificationData: data }));
    });

    it('should add role to user successfully', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;

      await service.addUserRole('user-id', 'role-id', 'guild-id', nonce, 'rule-123');

      expect(mockDbService.trackRoleAssignment).toHaveBeenCalledWith({
        userId: 'user-id',
        serverId: 'guild-id',
        roleId: 'role-id',
        ruleId: 'rule-123',
        userName: 'Test User',
        serverName: 'Test Guild',
        roleName: 'Test Role',
        expiresInHours: undefined
      });
      // addUserRole no longer sends success message or cleans up nonce
      expect(mockInteraction.editReply).not.toHaveBeenCalled();
      expect(service.tempMessages[nonce]).toBeDefined(); // Should still exist
    });

    it('should handle error when guild not found', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;

      await expect(
        service.addUserRole('user-id', 'role-id', 'invalid-guild', '0x7878787878787878787878787878787878787878', nonce)
      ).rejects.toThrow('Guild not found');
    });

    it('accepts an internally proven portal request without a Discord reply, tied to its exact member, guild and nonce', async () => {
      const context = Object.assign(new Map(), {portalVerification:{userId:'user-id',guildId:'guild-id',nonce:'portal-nonce'}});
      await expect(service.addUserRole('user-id','role-id','guild-id','portal-nonce','1',undefined,context)).resolves.toEqual(expect.objectContaining({roleId:'role-id'}));
      for (const invalid of [
        {userId:'other',guildId:'guild-id',nonce:'portal-nonce'},
        {userId:'user-id',guildId:'other',nonce:'portal-nonce'},
        {userId:'user-id',guildId:'guild-id',nonce:'other'},
      ]) {
        const wrong = Object.assign(new Map(),{portalVerification:invalid});
        await expect(service.addUserRole('user-id','role-id','guild-id','portal-nonce','1',undefined,wrong)).rejects.toThrow('No stored interaction');
      }
    });
    it('accepts a member\'s own saved-wallet check only for that member and guild', async () => {
      const context = Object.assign(new Map(), {memberRecheck:{userId:'user-id',guildId:'guild-id'}});
      await expect(service.addUserRole('user-id','role-id','guild-id','recheck','1',undefined,context)).resolves.toEqual(expect.objectContaining({roleId:'role-id'}));
      for (const invalid of [{userId:'other',guildId:'guild-id'},{userId:'user-id',guildId:'other'}]) {
        const wrong = Object.assign(new Map(),{memberRecheck:invalid});
        await expect(service.addUserRole('user-id','role-id','guild-id','recheck','1',undefined,wrong)).rejects.toThrow('No stored interaction');
      }
    });
    it('should handle error when no stored interaction', async () => {
      await expect(
        service.addUserRole('user-id', 'role-id', 'guild-id', '0x7878787878787878787878787878787878787878', 'invalid-nonce')
      ).rejects.toThrow('No stored interaction found for this nonce');
    });
  });

  describe('throwError', () => {
    it('should send error message to user', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;

      await service.throwError(nonce, 'Test error message');

      expect(mockInteraction.editReply).toHaveBeenCalledWith({
        embeds: expect.arrayContaining([
          expect.objectContaining({
            data: expect.objectContaining({
              title: 'Verification Failed',
              description: 'Test error message'
            })
          })
        ]),
        components: [] // Expect components to be cleared
      });
      expect(service.tempMessages[nonce]).toBeUndefined();
    });

    it('should remove verify button when sending error message', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;

      await service.throwError(nonce, 'Test error message');

      // Verify that components array is empty (no "Verify Now" button)
      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      expect(editReplyCall.components).toEqual([]);
    });

    it('should handle missing stored interaction gracefully', async () => {
      // Should not throw error
      await service.throwError('invalid-nonce', 'Test error');
    });
  });

  describe('sendVerificationComplete', () => {
    it('treats a missing completion reply as an unavailable notification without raising another grant error', async () => {
      await expect(service.sendVerificationComplete('guild-id','missing',[])).resolves.toBeUndefined();
    });
    it('only recommends rules from the verification channel, including when a role has rules in both channels', async () => {
      const local = { id: 20, role_id: 'role-id-2', channel_id: 'channel-id', slug: 'local-collection', min_items: 2 };
      const other = { id: 21, role_id: 'role-id-2', channel_id: 'other-channel', slug: 'other-collection', min_items: 1 };
      const lookup = async (_guild, channel) => channel === 'channel-id' ? [local] : [local, other];
      mockDbService.getRoleMappings.mockImplementationOnce(lookup).mockImplementationOnce(lookup);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(0);
      service.tempMessages['scoped'] = mockInteraction as any;

      await service.sendVerificationComplete('guild-id', 'scoped', [], '0x5656565656565656565656565656565656565656');

      expect(mockDbService.getRoleMappings).toHaveBeenCalledWith('guild-id', 'channel-id');
      expect(mockDbService.getRoleMappings.mock.calls.every(call => call[1] === 'channel-id')).toBe(true);
      expect(mockDataService.checkAssetOwnershipWithCriteria).toHaveBeenCalledTimes(1);
      expect(mockDataService.checkAssetOwnershipWithCriteria.mock.calls[0][1]).toBe('local-collection');
      const description = mockInteraction.editReply.mock.calls[0][0].embeds[0].data.description;
      expect(description).toContain('Test Role 2');
      expect(description).not.toContain('The Other Collection');
    });

    it('does not perform server-wide recommendation lookups when channel context is missing', async () => {
      service.tempMessages['missing-channel'] = { ...mockInteraction, channelId: undefined } as any;
      await service.sendVerificationComplete('guild-id', 'missing-channel', [], '0x5656565656565656565656565656565656565656');
      expect(mockDataService.checkAssetOwnershipWithCriteria).not.toHaveBeenCalled();
      expect(mockInteraction.editReply.mock.calls[0][0].embeds[0].data.description).not.toContain('Additional Roles Available');
    });

    it('should send verification complete message with role names', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: false, matchingCount: 1 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults);

      expect(mockInteraction.editReply).toHaveBeenCalledWith({
        embeds: expect.arrayContaining([
          expect.objectContaining({
              data: expect.objectContaining({
                title: 'Verification Successful',
                description: expect.stringContaining('**Test Role**: (1/1) The Test Collection')
              })
            })
          ]),
        components: [expect.objectContaining({ components: [expect.objectContaining({ data: expect.objectContaining({ label: 'Member Portal', url: expect.stringMatching(/\/member$/) }) })] })] // Verify Now is replaced by the portal link
      });
      expect(service.tempMessages[nonce]).toBeUndefined(); // Should be cleaned up
    });

    it('should handle multiple roles', async () => {
      const nonce = 'test-nonce';
      const mockRole = { id: 'role-id', name: 'Test Role' };
      const mockRole2 = { id: 'role-id-2', name: 'Test Role 2' };
      // Add the second role to the mock cache
      mockClient.guilds.cache.get('guild-id')!.roles.cache.get.mockImplementation((roleId: string) => {
        if (roleId === 'role-id') return mockRole;
        if (roleId === 'role-id-2') return mockRole2;
        return undefined;
      });
      service.tempMessages[nonce] = mockInteraction as any;

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: false, ruleId: '1', matchingCount: 1 },
        { roleId: 'role-id-2', roleName: 'Test Role 2', wasAlreadyAssigned: true, ruleId: '2', matchingCount: 1 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults);

      expect(mockInteraction.editReply).toHaveBeenCalledWith({
        embeds: expect.arrayContaining([
          expect.objectContaining({
            data: expect.objectContaining({
              title: 'Verification Successful',
              description: expect.stringMatching(/New Roles Assigned[\s\S]*Test Role[\s\S]*Roles You Already Have[\s\S]*Test Role 2/)
            })
          })
        ]),
        components: [expect.objectContaining({ components: [expect.objectContaining({ data: expect.objectContaining({ label: 'Member Portal', url: expect.stringMatching(/\/member$/) }) })] })] // Verify Now is replaced by the portal link
      });
    });

    it('should deduplicate duplicate role IDs in the roles list', async () => {
      const nonce = 'test-nonce';
      const mockRole = { id: 'role-id', name: 'GIF Goddess' };
      // Mock the role cache
      mockClient.guilds.cache.get('guild-id')!.roles.cache.get.mockImplementation((roleId: string) => {
        if (roleId === 'role-id') return mockRole;
        return undefined;
      });
      service.tempMessages[nonce] = mockInteraction as any;

      // Pass duplicate role IDs (same role assigned by multiple rules)
      const roleResults = [
        { roleId: 'role-id', roleName: 'GIF Goddess', wasAlreadyAssigned: false, ruleId: '1', matchingCount: 1 },
        { roleId: 'role-id', roleName: 'GIF Goddess', wasAlreadyAssigned: false, ruleId: '1', matchingCount: 1 },
        { roleId: 'role-id', roleName: 'GIF Goddess', wasAlreadyAssigned: false, ruleId: '1', matchingCount: 1 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults);

      expect(mockInteraction.editReply).toHaveBeenCalledWith({
        embeds: expect.arrayContaining([
          expect.objectContaining({
              data: expect.objectContaining({
                title: 'Verification Successful',
                description: expect.stringContaining('**GIF Goddess**: (1/1) The Test Collection')
              })
            })
          ]),
        components: [expect.objectContaining({ components: [expect.objectContaining({ data: expect.objectContaining({ label: 'Member Portal', url: expect.stringMatching(/\/member$/) }) })] })] // Verify Now is replaced by the portal link
      });
      
      // Verify that 'GIF Goddess' appears only once in the description
      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;
      const matches = description.match(/\*\*GIF Goddess\*\*/g);
      expect(matches).toHaveLength(1); // Should appear only once, not three times
    });

    it('should list all matched requirements for a role the user already has', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getRoleMappings.mockResolvedValueOnce([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'Eyes',
          attribute_value: 'Laser'
        },
        {
          id: 2,
          role_id: 'role-id',
          slug: 'other-collection',
          min_items: 1,
          attribute_key: 'Type',
          attribute_value: 'Gold'
        }
      ]);

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '1', matchingCount: 3 },
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '2', matchingCount: 1 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults);

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;

      expect(description).toContain('**✅ Roles You Already Have:**');
      expect(description).toContain('**Test Role**:');
      expect(description).toContain(' ↳ 3 Comrades with Eyes: Laser');
      expect(description).toContain(' ↳ 1 Misprint with Type: Gold');
      expect(description).not.toContain('• **');

      const matches = description.match(/\*\*Test Role\*\*/g);
      expect(matches).toHaveLength(1);
    });

    it('should show owned quantity-based multi-collection roles with a progress prefix and collection separators', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getRoleMappings.mockResolvedValueOnce([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection,other-collection,third-collection',
          min_items: 15,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        }
      ]);

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '1', matchingCount: 334 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults);

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;
      const normalizedDescription = description.replace(/\u00A0/g, ' ');

      expect(normalizedDescription).toContain('**✅ Roles You Already Have:**');
      expect(normalizedDescription).toContain('**Test Role**: (334/15) The Test Collection ∨ The Other Collection ∨ The Third Collection');
      expect(normalizedDescription).not.toContain('items from');
      expect(description).toContain('\u00A0∨ ');
    });

    it('should aggregate multiple collection-only existing-role matches onto one line', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getRoleMappings.mockResolvedValueOnce([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 2,
          role_id: 'role-id',
          slug: 'other-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 3,
          role_id: 'role-id',
          slug: 'third-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        }
      ]);

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '1', matchingCount: 3 },
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '2', matchingCount: 1 },
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '3', matchingCount: 2 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults);

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;
      const normalizedDescription = description.replace(/\u00A0/g, ' ');

      expect(normalizedDescription).toContain(
        '**Test Role**: (6/1) The Test Collection ∨ The Other Collection ∨ The Third Collection'
      );
      expect(description).not.toContain('(3/1) The Test Collection');
    });

    it.each(['ordinal', 'ethscription'])('shows specific %s ranges and counts without labelling them as all collections', assetType => {
      const rule = { asset_type: assetType, slug: null, min_items: 2, attribute_key: 'ALL', attribute_value: 'ALL',
        inscription_criteria: { kind: 'numbers', ranges: [[100, 200], [500, 500]] } };
      const requirement = (service as any).formatRoleRequirement(rule, {}, { matchingCount: 1 });
      expect(requirement).toContain('Own 2+ matching');
      expect(requirement).toContain('100–200, 500');
      expect(requirement).toContain('(1/2)');
      expect(requirement).toContain(assetType === 'ordinal' ? 'Bitcoin · Ordinals' : 'Ethereum · Ethscriptions');
      expect((service as any).formatRoleRequirement(rule, {}, { style: 'holding', matchingCount: 3 })).toContain('(3/2)');
      expect((service as any).isCollectionOnlyRule(rule)).toBe(false);
    });

    it('keeps a large verification result valid for Discord and makes omitted details clear', () => {
      const description = 'Verification successful\n' + Array.from({ length: 30 }, (_, i) => `Role ${i}: ${'a'.repeat(64)}i0, ${'b'.repeat(64)}i0, ${'c'.repeat(64)}i0`).join('\n');
      const bounded = boundedEmbedDescription(description);
      expect(bounded.length).toBeLessThanOrEqual(4096);
      expect(bounded).toContain('Verification successful');
      expect(bounded).toContain('Additional role details were omitted');
      expect(boundedEmbedDescription('Verification successful')).toBe('Verification successful');
    });

    it('should leave long trait requirements naturally wrappable without forcing visible line breaks', () => {
      const requirement = (service as any).formatRoleRequirement(
        {
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'Classification',
          attribute_value: 'Official Rug Lord Fan Club Glasses',
        },
        {
          'test-collection': {
            name: 'The Test Collection',
            singleName: 'Comrade',
          },
        },
        {
          style: 'requirement',
          matchingCount: 0,
        }
      );

      expect(requirement).toContain(' with Classification: Official Rug Lord Fan Club Glasses');
      expect(requirement).not.toContain('\u00A0');
      expect(requirement).not.toContain('\n');
    });

    it('should format category-only rules as attribute requirements instead of collection-only rules', () => {
      const requirement = (service as any).formatRoleRequirement(
        {
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'Head',
          attribute_value: 'ALL',
        },
        {
          'test-collection': {
            name: 'The Test Collection',
            singleName: 'Comrade',
          },
        },
        {
          style: 'requirement',
          matchingCount: 0,
        }
      );

      expect(requirement).toBe('Own 1+ Comrade with Head');
      expect(requirement).not.toContain('(0/1) The Test Collection');
      expect(requirement).not.toContain('(0/1)');
    });

    it('should format owned category-only rules using the collection noun with the attribute category', () => {
      const requirement = (service as any).formatRoleRequirement(
        {
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'Head',
          attribute_value: 'ALL',
        },
        {
          'test-collection': {
            name: 'The Test Collection',
            singleName: 'Comrade',
          },
        },
        {
          style: 'holding',
          matchingCount: 3,
        }
      );

      expect(requirement).toBe('3 Comrades with Head');
      expect(requirement).not.toContain('(3/1) The Test Collection');
    });

    it('should show unowned verification roles and include all matched reasons', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getRoleMappings.mockResolvedValue([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 2,
          role_id: 'role-id-2',
          slug: 'other-collection',
          min_items: 1,
          attribute_key: 'Head',
          attribute_value: 'Crown'
        },
        {
          id: 3,
          role_id: 'role-id-2',
          slug: 'third-collection',
          min_items: 1,
          attribute_key: 'Type',
          attribute_value: 'Legendary'
        },
        {
          id: 4,
          role_id: 'role-id-3',
          slug: 'third-collection',
          min_items: 2,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 5,
          role_id: 'role-id-4',
          slug: 'other-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 6,
          role_id: 'role-id-5',
          slug: 'third-collection',
          min_items: 1,
          attribute_key: 'Head',
          attribute_value: 'Halo'
        }
      ]);
      mockDataService.checkAssetOwnershipWithCriteria.mockImplementation(async (_addresses, slug, attributeKey, attributeValue) => {
        if (slug === 'other-collection' && attributeKey === 'Head' && attributeValue === 'Crown') return 1;
        if (slug === 'third-collection' && attributeKey === 'Type' && attributeValue === 'Legendary') return 1;
        if (slug === 'third-collection' && attributeKey === 'ALL' && attributeValue === 'ALL') return 2;
        if (slug === 'other-collection' && attributeKey === 'ALL' && attributeValue === 'ALL') return 1;
        if (slug === 'third-collection' && attributeKey === 'Head' && attributeValue === 'Halo') return 1;
        return 0;
      });

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '1', matchingCount: 1 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults, '0x5656565656565656565656565656565656565656');

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;

      expect(mockUserAddressService.getUserAddresses).toHaveBeenCalledWith('user-id', undefined, 1);
      expect(description).toContain('**🚀 Additional Roles Available:**');
      expect(description).toContain('**Test Role 2**:');
      expect(description).toContain(' ↳ Own 1+ Misprint with Head: Crown');
      expect(description).toContain(' ↳ Own 1+ EtherPhunk with Type: Legendary');
      expect(description).toContain('**Bonus Role**: (2/2) The Third Collection');
      expect(description).toContain('**Second Bonus Role**: (1/1) The Other Collection');
      expect(description).toContain('**Third Bonus Role**: Own 1+ EtherPhunk with Head: Halo');
      expect(description).not.toContain('items from The Third Collection');
    });

    it('should aggregate multiple collection-only additional roles into one combined total', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getRoleMappings.mockResolvedValue([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 8,
          role_id: 'role-id-4',
          slug: 'other-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 9,
          role_id: 'role-id-4',
          slug: 'third-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        }
      ]);
      mockDataService.checkAssetOwnershipWithCriteria.mockImplementation(async (_addresses, slug, attributeKey, attributeValue) => {
        if (slug === 'other-collection' && attributeKey === 'ALL' && attributeValue === 'ALL') return 1;
        if (slug === 'third-collection' && attributeKey === 'ALL' && attributeValue === 'ALL') return 2;
        return 0;
      });

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '1', matchingCount: 1 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults, '0x5656565656565656565656565656565656565656');

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;
      const normalizedDescription = description.replace(/\u00A0/g, ' ');

      expect(description).toContain('**🚀 Additional Roles Available:**');
      expect(normalizedDescription).toContain('**Second Bonus Role**: (3/1) The Other Collection ∨ The Third Collection');
      expect(description).not.toContain('(1/1) The Other Collection');
      expect(description).not.toContain('(2/1) The Third Collection');
    });

    it('should keep additional roles visible when the user has partial progress toward a higher threshold', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getRoleMappings.mockResolvedValue([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 7,
          role_id: 'role-id-3',
          slug: 'third-collection',
          min_items: 5,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        }
      ]);
      mockDataService.checkAssetOwnershipWithCriteria.mockImplementation(async (_addresses, slug, attributeKey, attributeValue) => {
        if (slug === 'third-collection' && attributeKey === 'ALL' && attributeValue === 'ALL') return 2;
        return 0;
      });

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '1', matchingCount: 1 }
      ];

      const potentialRoles = await (service as any).analyzePotentialRoles(
        'guild-id',
        'channel-id',
        'user-id',
        ['role-id'],
        '0x5656565656565656565656565656565656565656'
      );

      expect(potentialRoles).toEqual([
        {
          roleId: 'role-id-3',
          roleName: 'Bonus Role',
          matchedRules: [{ ruleId: '7', matchingCount: 2 }],
        }
      ]);

      await service.sendVerificationComplete('guild-id', nonce, roleResults, '0x5656565656565656565656565656565656565656');

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;

      expect(description).toContain('**🚀 Additional Roles Available:**');
      expect(description).toContain('**Bonus Role**: (2/5) The Third Collection');
      expect(description).not.toContain('Own 5+ items from The Third Collection');
    });

    it('should still show additional roles when the user has zero matching holdings for them', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getRoleMappings.mockResolvedValue([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 2,
          role_id: 'role-id-2',
          slug: 'other-collection',
          min_items: 1,
          attribute_key: 'Head',
          attribute_value: 'Crown'
        },
        {
          id: 7,
          role_id: 'role-id-3',
          slug: 'third-collection',
          min_items: 5,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        }
      ]);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(0);

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '1', matchingCount: 1 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults, '0x5656565656565656565656565656565656565656');

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;

      expect(description).toContain('**🚀 Additional Roles Available:**');
      expect(description).toContain('**Test Role 2**: Own 1+ Misprint with Head: Crown');
      expect(description).not.toContain('Own 1+ Misprint with Head: Crown (0/1)');
      expect(description).toContain('**Bonus Role**: (0/5) The Third Collection');
    });

    it('should still recommend a role when database history is stale but the member no longer has it in Discord', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getUserRoleHistory.mockResolvedValueOnce([
        { role_id: 'role-id-3', status: 'active' }
      ]);
      mockDbService.getRoleMappings.mockResolvedValueOnce([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 7,
          role_id: 'role-id-3',
          slug: 'third-collection',
          min_items: 2,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        }
      ]);
      mockGuildMember.roles.cache.keys.mockReturnValue([]);
      mockDataService.checkAssetOwnershipWithCriteria.mockImplementation(async (_addresses, slug, attributeKey, attributeValue) => {
        if (slug === 'third-collection' && attributeKey === 'ALL' && attributeValue === 'ALL') return 2;
        return 0;
      });

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '1', matchingCount: 1 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults, '0x5656565656565656565656565656565656565656');

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;

      expect(description).toContain('**🚀 Additional Roles Available:**');
      expect(description).toContain('**Bonus Role**: (2/2) The Third Collection');
    });

    it('should keep a newly assigned role out of the existing roles section even if multiple rules match it', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getRoleMappings.mockResolvedValueOnce([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 3,
          role_id: 'role-id',
          slug: 'third-collection',
          min_items: 1,
          attribute_key: 'Type',
          attribute_value: 'Legendary'
        }
      ]);

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: false, ruleId: '1', matchingCount: 1 },
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: true, ruleId: '3', matchingCount: 2 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults);

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;

      expect(description).toContain('**🎉 New Roles Assigned:**');
      expect(description).not.toContain('**✅ Roles You Already Have:**');
      expect(description).toContain('**Test Role**:');
      expect(description).toContain(' ↳ (1/1) The Test Collection');
      expect(description).toContain(' ↳ 2 EtherPhunks with Type: Legendary');

      const matches = description.match(/\*\*Test Role\*\*/g);
      expect(matches).toHaveLength(1);
    });

    it('should aggregate multiple collection-only new-role matches into one combined total', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;
      mockDbService.getRoleMappings.mockResolvedValueOnce([
        {
          id: 1,
          role_id: 'role-id',
          slug: 'test-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 2,
          role_id: 'role-id',
          slug: 'other-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        },
        {
          id: 3,
          role_id: 'role-id',
          slug: 'third-collection',
          min_items: 1,
          attribute_key: 'ALL',
          attribute_value: 'ALL'
        }
      ]);

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: false, ruleId: '1', matchingCount: 3 },
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: false, ruleId: '2', matchingCount: 1 },
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: false, ruleId: '3', matchingCount: 2 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults);

      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      const description = editReplyCall.embeds[0].data.description;
      const normalizedDescription = description.replace(/\u00A0/g, ' ');

      expect(description).toContain('**🎉 New Roles Assigned:**');
      expect(normalizedDescription).toContain('**Test Role**: (6/1) The Test Collection ∨ The Other Collection ∨ The Third Collection');
      expect(description).not.toContain('(3/1) The Test Collection');
      expect(description).not.toContain('**✅ Roles You Already Have:**');
    });

    it('replaces the verify button with a Member Portal link when sending success message', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: false, matchingCount: 1 }
      ];

      await service.sendVerificationComplete('guild-id', nonce, roleResults);

      // Verify Now is replaced by a single Member Portal link.
      const editReplyCall = mockInteraction.editReply.mock.calls[0][0];
      expect(editReplyCall.components.map((row: any) => row.toJSON().components.map((c: any) => c.label))).toEqual([['Member Portal']]);
    });

    it('should handle error when guild not found', async () => {
      const nonce = 'test-nonce';
      service.tempMessages[nonce] = mockInteraction as any;

      const roleResults = [
        { roleId: 'role-id', roleName: 'Test Role', wasAlreadyAssigned: false, matchingCount: 1 }
      ];

      await expect(
        service.sendVerificationComplete('invalid-guild', nonce, roleResults)
      ).rejects.toThrow('Guild not found');
    });
  });
  describe('fresh Discord role reconciliation', () => {
    function memberWithRoles(ids: string[]) {
      const member: any = { roles: { cache: new Map(ids.map(id => [id, { id }])) } };
      member.roles.add = jest.fn(async (role: any) => memberWithRoles([...member.roles.cache.keys(), role.id]));
      member.roles.remove = jest.fn(async (role: any) => memberWithRoles([...member.roles.cache.keys()].filter(id => id !== role.id)));
      return member;
    }

    it('forces a fresh member fetch rather than trusting the Discord.js cache', async () => {
      const liveMember = memberWithRoles(['role-id']);
      mockFetchedGuild.members.fetch.mockResolvedValue(liveMember);
      expect(await service.removeUserRole('user-id', 'guild-id', 'role-id')).toBe('removed');
      expect(mockFetchedGuild.members.fetch).toHaveBeenCalledWith({ user: 'user-id', force: true });
      expect(liveMember.roles.remove).toHaveBeenCalledTimes(1);
    });

    it('shares fresh membership across roles and remembers successful changes within one run', async () => {
      const context = new Map();
      const liveMember = memberWithRoles([]);
      mockFetchedGuild.members.fetch.mockResolvedValue(liveMember);
      expect(await service.addUserRoleDynamic('user-id', 'guild-id', 'role-id', context)).toBe(true);
      expect(await service.addUserRoleDynamic('user-id', 'guild-id', 'role-id', context)).toBe(true);
      expect(await service.removeUserRole('user-id', 'guild-id', 'role-id', context)).toBe('removed');
      expect(mockFetchedGuild.members.fetch).toHaveBeenCalledTimes(1);
      expect(liveMember.roles.add).toHaveBeenCalledTimes(1);
      // A later run must observe Discord again.
      expect(await service.addUserRoleDynamic('user-id', 'guild-id', 'role-id', new Map())).toBe(true);
      expect(mockFetchedGuild.members.fetch).toHaveBeenCalledTimes(2);
    });

    it('treats an absent role on a fresh member as an already-complete removal', async () => {
      const member=memberWithRoles([]);mockFetchedGuild.members.fetch.mockResolvedValue(member);
      mockFetchedGuild.roles.fetch.mockClear();
      expect(await service.removeUserRole('user-id','guild-id','deleted-role')).toBe('absent');
      expect(mockFetchedGuild.roles.fetch).not.toHaveBeenCalled();expect(member.roles.remove).not.toHaveBeenCalled();
    });

    it.each(['missing','unknown'])('treats a %s deleted role as a successful removal without a Discord write',async mode=>{
      const member=memberWithRoles(['role-id']);mockFetchedGuild.members.fetch.mockResolvedValue(member);
      if(mode==='missing')mockFetchedGuild.roles.fetch.mockResolvedValueOnce(null);
      else mockFetchedGuild.roles.fetch.mockRejectedValueOnce(Object.assign(new Error('Unknown Role'),{code:10011}));
      expect(await service.removeUserRole('user-id','guild-id','role-id')).toBe('absent');
      expect(member.roles.remove).not.toHaveBeenCalled();
    });

    it('retains a removal retry for transient role lookup failures',async()=>{
      const member=memberWithRoles(['role-id']);mockFetchedGuild.members.fetch.mockResolvedValue(member);
      mockFetchedGuild.roles.fetch.mockRejectedValueOnce(new Error('Network unavailable'));
      expect(await service.removeUserRole('user-id','guild-id','role-id')).toBe(false);
      expect(member.roles.remove).not.toHaveBeenCalled();
    });

    it('returns failure when Discord rejects removal or restoration', async () => {
      const liveMember = memberWithRoles(['role-id']);
      liveMember.roles.remove.mockRejectedValueOnce(new Error('Missing Permissions'));
      mockFetchedGuild.members.fetch.mockResolvedValue(liveMember);
      expect(await service.removeUserRole('user-id', 'guild-id', 'role-id')).toBe(false);
      const empty = memberWithRoles([]);
      empty.roles.add.mockRejectedValueOnce(new Error('Missing Permissions'));
      mockFetchedGuild.members.fetch.mockResolvedValue(empty);
      expect(await service.addUserRoleDynamic('user-id', 'guild-id', 'role-id')).toBe(false);
    });
  });


  it('omits role-action exclusions before spending requests on recommendation holdings', async () => {
    mockDbService.getRoleMappings.mockResolvedValue([
      { id: 55, role_id: 'role-id-3', slug: 'third-collection', min_items: 1 },
    ]);
    const blockedRoleIds = jest.fn().mockResolvedValue(new Set(['role-id-3']));
    (service as any).roleActions = { blockedRoleIds };
    try {
      const roles = await service.analyzePotentialRoles('guild-id', 'channel-id', 'user-id', [], '0x123');
      expect(roles).toEqual([]);
      expect(blockedRoleIds).toHaveBeenCalledWith(mockGuildMember);
      expect(blockedRoleIds).toHaveBeenCalledTimes(1);
      expect(mockUserAddressService.getUserAddresses).not.toHaveBeenCalled();
    } finally { (service as any).roleActions = undefined; }
  });
  it('compacts scoped Bitcoin labels while retaining inscription criteria and quantities', () => {
    const rule = { asset_type: 'ordinal', inscription_criteria: { kind: 'numbers', ranges: [[123, 125]] }, min_items: 2 };
    const compact = (service as any).formatRoleRequirement(rule, {}, { style: 'holding', matchingCount: 1, walletFamily: 'bitcoin' });
    expect(compact).toContain('(1/2)');
    expect(compact).toContain('123–125');
    expect(compact).not.toContain('Bitcoin');
    expect(compact).not.toContain('Ordinals');
    const ordinary = (service as any).formatRoleRequirement(rule, {}, { style: 'holding', matchingCount: 1 });
    expect(ordinary).toContain('Bitcoin · Ordinals');
  });
});
