import { WalletCheckService } from '../src/services/wallet-check.service';
import { StampsOwnershipService } from '../src/services/stamps-ownership.service';
import { CounterpartyOwnershipService } from '../src/services/counterparty-ownership.service';
import { TezosOwnershipService } from '../src/services/tezos-ownership.service';
import { SolanaOwnershipService } from '../src/services/solana-ownership.service';
import { Erc20OwnershipService } from '../src/services/erc20-ownership.service';
import { EthscriptionsOwnershipService } from '../src/services/ethscriptions-ownership.service';
import { OrdinalsOwnershipService } from '../src/services/ordinals-ownership.service';
import { WalletBlockService } from '../src/services/wallet-block.service';
import { VerificationEngine } from '../src/services/verification-engine.service';
import { AssetOwnershipService } from '../src/services/asset-ownership.service';
import { NftOwnershipService } from '../src/services/nft-ownership.service';
/**
 * DynamicRoleService Unit Tests
 * 
 * Comprehensive unit test suite for the DynamicRoleService class.
 * Tests scheduled re-verification, manual verification, and role management.
 * 
 * Coverage Goals:
 * - Scheduled re-verification logic
 * - Manual re-verification operations
 * - Role revocation and status updates
 * - Error handling and edge cases
 * - Rate limiting and batch processing
 * - Statistics and monitoring
 */

import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { DynamicRoleService } from '../src/services/dynamic-role.service';
import { DbService } from '../src/services/db.service';
import { DataService } from '../src/services/data.service';
import { DiscordVerificationService } from '../src/services/discord-verification.service';
import { DiscordService } from '../src/services/discord.service';
import { UserAddressService } from '../src/services/user-address.service';

describe('DynamicRoleService', () => {
  let service: DynamicRoleService;
  let module: TestingModule;
  let mockDbService: jest.Mocked<DbService>;
  let mockDataService: jest.Mocked<DataService>;
  let mockDiscordVerificationService: jest.Mocked<DiscordVerificationService>;
  let mockDiscordService: jest.Mocked<DiscordService>;
  let mockUserAddressService: jest.Mocked<UserAddressService>;
  let loggerSpy: jest.SpyInstance;

  const mockActiveAssignment = {
    id: 'assignment123',
    user_id: 'user123',
    user_name: 'TestUser',
    server_id: 'server123',
    role_id: 'role123',
    role_name: 'Test Role',
    rule_id: 'rule123',
    address: '0x1212121212121212121212121212121212121212',
    status: 'active',
    created_at: '2024-01-01T00:00:00Z',
    last_checked: '2024-01-01T00:00:00Z'
  };

  const mockRule = {
    id: 'rule123',
    server_id: 'server123',
    slug: 'cool-cats',
    attribute_key: 'trait_type',
    attribute_value: 'Rare',
    min_items: 2
  };

  beforeEach(async () => {
    const mockDbServiceValue = {
      getRuleById: jest.fn(),
      getDisabledBackgroundServers: jest.fn().mockResolvedValue(new Set()),
      getRoleMappings: jest.fn().mockImplementation(async () => {
        const rule = await mockDbServiceValue.getRuleById('rule123');
        return rule ? [{ ...rule, role_id: 'role123' }] : [];
      }),
      saveRoleCheckDetails: jest.fn(),
      updateRoleAssignmentStatus: jest.fn(),
      updateLastVerified: jest.fn(),
      getEarnedRoleAssignments: jest.fn(),
    };

    const mockDataServiceValue = {
      checkAssetOwnershipWithCriteria: jest.fn(),
    };

    const mockDiscordVerificationServiceValue = {
      isMember: jest.fn().mockResolvedValue(true),
      removeUserRole: jest.fn().mockResolvedValue(true),
      addUserRoleDynamic: jest.fn().mockResolvedValue(true),
    };

    const mockDiscordServiceValue = {
      // Add any methods if needed
    };

    const mockUserAddressServiceValue = {
      getUserAddresses: jest.fn().mockResolvedValue(['0x1212121212121212121212121212121212121212']),
    };

    module = await Test.createTestingModule({
      providers: [
        { provide: WalletCheckService, useValue: undefined },
        { provide: StampsOwnershipService, useValue: undefined },
        { provide: CounterpartyOwnershipService, useValue: undefined },
        { provide: TezosOwnershipService, useValue: undefined },
        { provide: SolanaOwnershipService, useValue: undefined },
        { provide: Erc20OwnershipService, useValue: undefined },
        { provide: EthscriptionsOwnershipService, useValue: undefined },
        { provide: OrdinalsOwnershipService, useValue: undefined },
        { provide: WalletBlockService, useValue: { allowedAddresses: async (_serverId, wallets) => wallets, assertAllowed: jest.fn().mockResolvedValue(undefined) } },
        VerificationEngine,
        AssetOwnershipService,
        { provide: NftOwnershipService, useValue: { count: jest.fn() } },
        DynamicRoleService,
        { provide: DbService, useValue: mockDbServiceValue },
        { provide: DataService, useValue: mockDataServiceValue },
        { provide: DiscordVerificationService, useValue: mockDiscordVerificationServiceValue },
        { provide: DiscordService, useValue: mockDiscordServiceValue },
        { provide: UserAddressService, useValue: mockUserAddressServiceValue }
      ],
    }).compile();

    service = module.get<DynamicRoleService>(DynamicRoleService);
    mockDbService = module.get(DbService);
    mockDataService = module.get(DataService);
    mockDiscordVerificationService = module.get(DiscordVerificationService);
    mockDiscordService = module.get(DiscordService);
    mockUserAddressService = module.get(UserAddressService);
    
    loggerSpy = jest.spyOn(Logger, 'log').mockImplementation();
    jest.spyOn(Logger, 'debug').mockImplementation();
    jest.spyOn(Logger, 'error').mockImplementation();
    jest.spyOn(Logger, 'warn').mockImplementation();

    // Reset all mocks
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.clearAllMocks();
    if (loggerSpy && loggerSpy.mockRestore) {
      loggerSpy.mockRestore();
    }
  });

  it('skips disabled servers on scheduled runs but permits explicit earned-role repair',async()=>{
    mockDbService.getDisabledBackgroundServers.mockResolvedValue(new Set(['server123']));
    mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment] as any);
    mockDbService.getRuleById.mockResolvedValue({...mockRule,min_items:1} as any);
    mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(true as any);
    await service.performScheduledReverification();
    expect(mockDiscordVerificationService.addUserRoleDynamic).not.toHaveBeenCalled();
    expect(mockDiscordVerificationService.removeUserRole).not.toHaveBeenCalled();
    await service.reverifyUserInServer('user123','server123');
    expect(mockDiscordVerificationService.addUserRoleDynamic).toHaveBeenCalled();
    expect(mockDbService.getEarnedRoleAssignments).toHaveBeenLastCalledWith({userId:'user123',serverId:'server123'});
  });
  it('fails closed when scheduled settings cannot be read',async()=>{
    mockDbService.getDisabledBackgroundServers.mockRejectedValueOnce(new Error('database unavailable'));
    await service.performScheduledReverification();
    expect(mockDbService.getEarnedRoleAssignments).not.toHaveBeenCalled();
    expect(mockDiscordVerificationService.removeUserRole).not.toHaveBeenCalled();
  });

  describe('performScheduledReverification', () => {
    it('should successfully re-verify all active assignments', async () => {
      const mockAssignments = [
        { ...mockActiveAssignment, id: 'assign1' },
        { ...mockActiveAssignment, id: 'assign2' }
      ];

      mockDbService.getEarnedRoleAssignments.mockResolvedValue(mockAssignments);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3); // Qualifies
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDbService.getEarnedRoleAssignments).toHaveBeenCalled();
      // Rules are loaded once for the server, not once per assignment.
      expect(mockDbService.getRoleMappings).toHaveBeenCalledTimes(1);
      expect(mockDataService.checkAssetOwnershipWithCriteria).toHaveBeenCalledTimes(2);
      expect(mockDbService.updateLastVerified).toHaveBeenCalledTimes(2);
      expect(loggerSpy).toHaveBeenCalledWith('🔄 Starting scheduled role re-verification');
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('2 verified, 0 revoked, 0 errors'));
    });

    it('should revoke roles when users no longer qualify', async () => {
      const mockAssignments = [mockActiveAssignment];

      mockDbService.getEarnedRoleAssignments.mockResolvedValue(mockAssignments);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(1); // Below required 2
      mockDiscordVerificationService.removeUserRole.mockResolvedValue('removed');
      mockDbService.updateRoleAssignmentStatus.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDiscordVerificationService.removeUserRole).toHaveBeenCalledWith(
        'user123',
        'server123',
        'role123',
        expect.any(Map)
      );
      expect(mockDbService.updateRoleAssignmentStatus).toHaveBeenCalledWith('assignment123', 'revoked');
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('0 verified, 1 revoked, 0 errors'));
    });

    it('should handle missing rules gracefully', async () => {
      const mockAssignments = [mockActiveAssignment];

      mockDbService.getEarnedRoleAssignments.mockResolvedValue(mockAssignments);
      mockDbService.getRuleById.mockResolvedValue(null);
      mockDiscordVerificationService.removeUserRole.mockResolvedValue('removed');
      mockDbService.updateRoleAssignmentStatus.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDiscordVerificationService.removeUserRole).toHaveBeenCalled();
      expect(mockDbService.updateRoleAssignmentStatus).toHaveBeenCalledWith('assignment123', 'revoked');
    });

    it('should handle individual assignment errors without stopping', async () => {
      const mockAssignments = [
        { ...mockActiveAssignment, id: 'assign1' },
        { ...mockActiveAssignment, id: 'assign2' }
      ];

      mockDbService.getEarnedRoleAssignments.mockResolvedValue(mockAssignments);
      // The first rule read fails; it is not cached, so the next assignment retries it.
      mockDbService.getRuleById
        .mockRejectedValueOnce(new Error('Database error'))
        .mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDbService.updateLastVerified).toHaveBeenCalledTimes(1); // Failed checks do not advance success timestamps
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('1 verified, 0 revoked, 1 errors'));
    });

    it('should handle empty assignments list', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([]);

      await service.performScheduledReverification();

      expect(loggerSpy).toHaveBeenCalledWith('Found 0 previously earned role assignments to verify');
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('0 verified, 0 revoked, 0 errors'));
    });

    it('should handle top-level errors gracefully', async () => {
      mockDbService.getEarnedRoleAssignments.mockRejectedValue(new Error('Database connection failed'));

      await service.performScheduledReverification();

      expect(Logger.error).toHaveBeenCalledWith(
        'Failed to perform scheduled re-verification:',
        expect.any(Error)
      );
    });

    it('should process many assignments for one member', async () => {
      const mockAssignments = Array.from({ length: 15 }, (_, i) => ({
        ...mockActiveAssignment,
        id: `assign${i}`
      }));

      mockDbService.getEarnedRoleAssignments.mockResolvedValue(mockAssignments);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDbService.getRoleMappings).toHaveBeenCalledTimes(1);
      expect(mockDataService.checkAssetOwnershipWithCriteria).toHaveBeenCalledTimes(15);
    });
  });

  describe('reverifyUser', () => {
    it('should manually re-verify user across all servers', async () => {
      const userAssignments = [
        { ...mockActiveAssignment, id: 'assign1' },
        { ...mockActiveAssignment, id: 'assign2' }
      ];

      mockDbService.getEarnedRoleAssignments.mockResolvedValue(userAssignments);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      const result = await service.reverifyUser('user123');

      expect(result.verified).toBe(2);
      expect(result.revoked).toBe(0);
      expect(mockDbService.getEarnedRoleAssignments).toHaveBeenCalledWith({ userId: 'user123' });
      expect(loggerSpy).toHaveBeenCalledWith('🔍 Manual re-verification for user user123');
    });

    it('should revoke roles when user no longer qualifies', async () => {
      const userAssignments = [mockActiveAssignment];

      mockDbService.getEarnedRoleAssignments.mockResolvedValue(userAssignments);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(1); // Below required 2
      mockDiscordVerificationService.removeUserRole.mockResolvedValue('removed');
      mockDbService.updateRoleAssignmentStatus.mockResolvedValue(undefined);

      const result = await service.reverifyUser('user123');

      expect(result.verified).toBe(0);
      expect(result.revoked).toBe(1);
    });

    it('should handle errors during manual re-verification', async () => {
      const userAssignments = [mockActiveAssignment];

      mockDbService.getEarnedRoleAssignments.mockResolvedValue(userAssignments);
      mockDbService.getRuleById.mockRejectedValue(new Error('Rule fetch failed'));

      const result = await service.reverifyUser('user123');

      expect(result.verified).toBe(0); // Unavailable checks retain roles without recording success
      expect(result.revoked).toBe(0);
      expect(Logger.error).toHaveBeenCalledWith(
        'Role reconciliation failed:',
        'Rule fetch failed'
      );
    });

    it('should handle user with no active assignments', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([]);

      const result = await service.reverifyUser('user123');

      expect(result.verified).toBe(0);
      expect(result.revoked).toBe(0);
    });
  });

  describe('verifyUserStillQualifies', () => {
    it('should return true when user still qualifies', async () => {
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);

      // Access private method through performScheduledReverification
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDataService.checkAssetOwnershipWithCriteria).toHaveBeenCalledWith(
        ['0x1212121212121212121212121212121212121212'],
        'cool-cats',
        'trait_type',
        'Rare',
        1,
        expect.objectContaining({ checks: expect.any(Map), ordinalMode: 'scheduled' })
      );
      expect(mockDbService.updateLastVerified).toHaveBeenCalledWith('assignment123');
    });

    it('should return false when user no longer qualifies', async () => {
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(1); // Below required 2

      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDiscordVerificationService.removeUserRole.mockResolvedValue('removed');
      mockDbService.updateRoleAssignmentStatus.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDiscordVerificationService.removeUserRole).toHaveBeenCalled();
    });

    it('should handle missing rule gracefully', async () => {
      mockDbService.getRuleById.mockResolvedValue(null);

      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDiscordVerificationService.removeUserRole.mockResolvedValue('removed');
      mockDbService.updateRoleAssignmentStatus.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDbService.saveRoleCheckDetails).toHaveBeenCalledWith('assignment123', expect.objectContaining({ last_check_status: 'failed' }));
      expect(mockDiscordVerificationService.removeUserRole).toHaveBeenCalled();
    });

    it('should be conservative on API errors', async () => {
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockRejectedValue(new Error('API timeout'));

      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDiscordVerificationService.removeUserRole).not.toHaveBeenCalled();
      expect(mockDbService.updateLastVerified).not.toHaveBeenCalled();
      expect(mockDbService.saveRoleCheckDetails).toHaveBeenCalledWith('assignment123', expect.objectContaining({ last_check_status: 'unavailable' }));
    });

    it('should handle default min_items', async () => {
      const ruleWithoutMinItems = { ...mockRule, min_items: null };
      mockDbService.getRuleById.mockResolvedValue(ruleWithoutMinItems);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(1);

      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDataService.checkAssetOwnershipWithCriteria).toHaveBeenCalledWith(
        ['0x1212121212121212121212121212121212121212'],
        'cool-cats',
        'trait_type',
        'Rare',
        1,
        expect.objectContaining({ checks: expect.any(Map), ordinalMode: 'scheduled' })
      );
    });
  });

  describe('revokeRole', () => {
    it('should successfully revoke role from Discord and update database', async () => {
      mockDiscordVerificationService.removeUserRole.mockResolvedValue('removed');
      mockDbService.updateRoleAssignmentStatus.mockResolvedValue(undefined);

      // Test through scheduled re-verification
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(0); // Doesn't qualify

      await service.performScheduledReverification();

      expect(mockDiscordVerificationService.removeUserRole).toHaveBeenCalledWith(
        'user123',
        'server123',
        'role123',
        expect.any(Map)
      );
      expect(mockDbService.updateRoleAssignmentStatus).toHaveBeenCalledWith('assignment123', 'revoked');
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('🚫 Revoked role'));
    });

    it('does not report a long-revoked assignment as a new revocation', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([{ ...mockActiveAssignment, status: 'revoked' }]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(0);
      mockDiscordVerificationService.removeUserRole.mockResolvedValue('absent');

      await service.performScheduledReverification();

      expect(mockDbService.updateRoleAssignmentStatus).not.toHaveBeenCalled();
      expect(loggerSpy).not.toHaveBeenCalledWith(expect.stringContaining('🚫 Revoked role'));
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('0 verified, 0 revoked, 0 errors'));
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('1 still not qualifying (already revoked)'));
    });

    it('reports a revoked assignment whose role a member still held as a revocation', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([{ ...mockActiveAssignment, status: 'revoked' }]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(0);
      mockDiscordVerificationService.removeUserRole.mockResolvedValue('removed');

      await service.performScheduledReverification();

      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('🚫 Revoked role'));
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('0 verified, 1 revoked, 0 errors'));
    });

    it('counts role-action suppressions within verified and names them in the summary', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      mockDiscordVerificationService.addUserRoleDynamic.mockResolvedValue('suppressed');

      await service.performScheduledReverification();

      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('1 verified, 0 revoked, 0 errors'));
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('1 of the verified held back by role actions'));
    });

    it('should leave status unchanged if Discord removal fails', async () => {
      mockDiscordVerificationService.removeUserRole.mockRejectedValue(new Error('Discord API error'));
      mockDbService.updateRoleAssignmentStatus.mockResolvedValue(undefined);

      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(0);

      await service.performScheduledReverification();

      expect(mockDbService.updateRoleAssignmentStatus).not.toHaveBeenCalled();
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('0 verified, 0 revoked, 1 errors'));
    });
  });

  describe('error handling and edge cases', () => {
    it('should handle undefined rule properties gracefully', async () => {
      const incompleteRule = {
        id: 'rule123',
        server_id: 'server123',
        slug: undefined,
        attribute_key: undefined,
        attribute_value: undefined,
        min_items: undefined
      };

      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.getRuleById.mockResolvedValue(incompleteRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(1);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDataService.checkAssetOwnershipWithCriteria).toHaveBeenCalledWith(
        ['0x1212121212121212121212121212121212121212'],
        'ALL',
        'ALL',
        'ALL',
        1,
        expect.objectContaining({ checks: expect.any(Map), ordinalMode: 'scheduled' })
      );
    });

    it('should handle empty assignment addresses', async () => {
      const assignmentWithEmptyAddress = { ...mockActiveAssignment, address: '' };

      mockDbService.getEarnedRoleAssignments.mockResolvedValue([assignmentWithEmptyAddress]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(0);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);
      
      // Mock getUserAddresses to return empty string for this test
      mockUserAddressService.getUserAddresses.mockResolvedValue(['']);

      await service.performScheduledReverification();

      expect(mockDataService.checkAssetOwnershipWithCriteria).not.toHaveBeenCalled();

      mockUserAddressService.getUserAddresses.mockResolvedValue(['0x1212121212121212121212121212121212121212']);
    });

    it('should handle very large batch sizes', async () => {
      const largeAssignmentList = Array.from({ length: 100 }, (_, i) => ({
        ...mockActiveAssignment,
        id: `assign${i}`
      }));

      mockDbService.getEarnedRoleAssignments.mockResolvedValue(largeAssignmentList);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDbService.getRoleMappings).toHaveBeenCalledTimes(1);
      expect(mockDataService.checkAssetOwnershipWithCriteria).toHaveBeenCalledTimes(100);
    });

    it('should handle concurrent verification requests', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      // Run multiple verifications concurrently
      const promises = [
        service.reverifyUser('user1'),
        service.reverifyUser('user2'),
        service.reverifyUser('user3')
      ];

      const results = await Promise.all(promises);

      expect(results).toHaveLength(3);
      results.forEach(result => {
        expect(result).toHaveProperty('verified');
        expect(result).toHaveProperty('revoked');
      });
    });

    it('should handle network timeouts gracefully', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockImplementation(() => 
        new Promise((_, reject) => 
          setTimeout(() => reject(new Error('Network timeout')), 100)
        )
      );
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(mockDiscordVerificationService.removeUserRole).not.toHaveBeenCalled();
      expect(mockDbService.updateLastVerified).not.toHaveBeenCalled();
      expect(mockDbService.saveRoleCheckDetails).toHaveBeenCalledWith('assignment123', expect.objectContaining({ last_check_status: 'unavailable' }));
    });

    it('should handle null or undefined assignment data', async () => {
      const nullAssignment = null as any;
      const undefinedAssignment = undefined as any;

      mockDbService.getEarnedRoleAssignments.mockResolvedValue([
        mockActiveAssignment,
        nullAssignment,
        undefinedAssignment
      ]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      // Should handle only the valid assignment
      expect(mockDbService.getRuleById).toHaveBeenCalledTimes(1);
      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('1 verified, 0 revoked, 0 errors'));
    });
  });

  describe('logging and monitoring', () => {
    it('should log detailed verification progress', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(loggerSpy).toHaveBeenCalledWith('🔄 Starting scheduled role re-verification');
      expect(loggerSpy).toHaveBeenCalledWith('Found 1 previously earned role assignments to verify');
      // Note: Detailed user qualification logs may not be present in current implementation
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('🏁 Re-verification complete: 1 verified, 0 revoked, 0 errors')
      );
    });

    it('should log role revocations with user-friendly names', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(0);
      mockDiscordVerificationService.removeUserRole.mockResolvedValue('removed');
      mockDbService.updateRoleAssignmentStatus.mockResolvedValue(undefined);

      await service.performScheduledReverification();

      expect(loggerSpy).toHaveBeenCalledWith(
        '🚫 Revoked role Test Role from user TestUser'
      );
    });

    it('should log manual verification progress', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      mockDbService.getRuleById.mockResolvedValue(mockRule);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      mockDbService.updateLastVerified.mockResolvedValue(undefined);

      await service.reverifyUser('user123');

      expect(loggerSpy).toHaveBeenCalledWith('🔍 Manual re-verification for user user123');
      expect(loggerSpy).toHaveBeenCalledWith(
        'Manual re-verification complete for user user123: 1 verified, 0 revoked'
      );
    });

  });
  describe('previously earned role reconciliation', () => {
    beforeEach(() => {
      jest.spyOn(module.get(VerificationEngine), 'evaluateRole').mockResolvedValue({ status: 'passed', results: [] });
    });

    it.each(['revoked', 'expired'])('restores an eligible %s assignment and reactivates it', async status => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([{ ...mockActiveAssignment, status }]);
      await service.performScheduledReverification();
      expect(mockDiscordVerificationService.addUserRoleDynamic).toHaveBeenCalledWith('user123', 'server123', 'role123', expect.any(Map));
      expect(mockDbService.updateRoleAssignmentStatus).toHaveBeenCalledWith('assignment123', 'active');
      expect(mockDbService.updateLastVerified).toHaveBeenCalledWith('assignment123');
    });

    it('only reconciles roles in assignment history even when another rule could qualify', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      jest.spyOn(module.get(VerificationEngine), 'evaluateRole').mockRestore();
      mockDbService.getRoleMappings.mockResolvedValue([{ ...mockRule, role_id: 'role123' }, { ...mockRule, id: 'other', role_id: 'never-earned' }] as any);
      mockDataService.checkAssetOwnershipWithCriteria.mockResolvedValue(3);
      await service.performScheduledReverification();
      expect(mockDiscordVerificationService.addUserRoleDynamic.mock.calls.map(call => call[2])).toEqual(['role123']);
      expect(mockDbService.getRuleById).not.toHaveBeenCalled();
    });

    it('restores a missing role even when its assignment is already active', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment]);
      await service.performScheduledReverification();
      expect(mockDiscordVerificationService.addUserRoleDynamic).toHaveBeenCalledTimes(1);
      expect(mockDbService.updateRoleAssignmentStatus).not.toHaveBeenCalled();
    });

    it('retries restoration failures without advancing the successful-check timestamp', async () => {
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([{ ...mockActiveAssignment, status: 'revoked' }]);
      mockDiscordVerificationService.addUserRoleDynamic.mockResolvedValueOnce(false);
      await service.performScheduledReverification();
      expect(mockDbService.updateRoleAssignmentStatus).not.toHaveBeenCalled();
      expect(mockDbService.updateLastVerified).not.toHaveBeenCalled();
      await service.performScheduledReverification();
      expect(mockDiscordVerificationService.addUserRoleDynamic).toHaveBeenCalledTimes(2);
      expect(mockDbService.updateRoleAssignmentStatus).toHaveBeenCalledWith('assignment123', 'active');
    });

    it.each(['active', 'revoked', 'expired'])('retries failed removals for %s assignments', async status => {
      module.get(VerificationEngine).evaluateRole = jest.fn().mockResolvedValue({ status: 'failed', results: [] });
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([{ ...mockActiveAssignment, status }]);
      mockDiscordVerificationService.removeUserRole.mockResolvedValueOnce(false);
      await service.performScheduledReverification();
      expect(mockDbService.updateRoleAssignmentStatus).not.toHaveBeenCalled();
      await service.performScheduledReverification();
      expect(mockDiscordVerificationService.removeUserRole).toHaveBeenCalledTimes(2);
      expect(mockDiscordVerificationService.addUserRoleDynamic).not.toHaveBeenCalled();
    });

    it('makes no Discord changes during an ownership outage, for active and revoked roles', async () => {
      module.get(VerificationEngine).evaluateRole = jest.fn().mockResolvedValue({ status: 'unavailable', results: [] });
      mockDbService.getEarnedRoleAssignments.mockResolvedValue([mockActiveAssignment, { ...mockActiveAssignment, id: 'old', status: 'revoked' }]);
      await service.performScheduledReverification();
      expect(mockDiscordVerificationService.removeUserRole).not.toHaveBeenCalled();
      expect(mockDiscordVerificationService.addUserRoleDynamic).not.toHaveBeenCalled();
      expect(mockDbService.updateRoleAssignmentStatus).not.toHaveBeenCalled();
    });
  });

});
