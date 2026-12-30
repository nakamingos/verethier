import { WalletCheckService } from './services/wallet-check.service';
import { BulkRoleController } from './portal/bulk-role.controller';
import { BulkRoleService } from './portal/bulk-role.service';
import { BouncerLogService } from './services/bouncer-log.service';
import { StampsOwnershipService } from './services/stamps-ownership.service';
import { CounterpartyOwnershipService } from './services/counterparty-ownership.service';
import { SolanaOwnershipService } from './services/solana-ownership.service';
import { SolanaSignatureService } from './services/solana-signature.service';
import { TezosSignatureService } from './services/tezos-signature.service';
import { TezosOwnershipService } from './services/tezos-ownership.service';
import { PrivacyService } from './portal/privacy.service';
import { PrivacyController } from './portal/privacy.controller';
import { WalletExportService } from './portal/wallet-export.service';
import { PortalThrottleGuard } from './portal/portal-throttle.guard';
import { PortalController } from './portal/portal.controller';
import { PortalAuthService } from './portal/portal-auth.service';
import { PortalService } from './portal/portal.service';
import { ServerSetupService } from './services/server-setup.service';
import { SetupHealthService } from './services/setup-health.service';
import { PortalJobsService } from './portal/portal-jobs.service';
import { MemberController } from './portal/member.controller';
import { MemberService } from './portal/member.service';
import { AuditLogHandler } from './services/discord-commands/handlers/audit-log.handler';
import { WalletBlockHandler } from './services/discord-commands/handlers/wallet-block.handler';
import { WalletBlockService } from './services/wallet-block.service';
import { RoleActionService } from './services/role-action.service';
import { EditRuleHandler } from './services/discord-commands/handlers/edit-rule.handler';
import { RuleEditService } from './services/rule-edit.service';
import { Erc20OwnershipService } from './services/erc20-ownership.service';
import { Module } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { boundedCacheOptions } from '@/utils/bounded-cache.util';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';

import { AppController } from '@/app.controller';
import { AppService } from '@/app.service';

import { DiscordService } from '@/services/discord.service';
import { DiscordMessageService } from '@/services/discord-message.service';
import { DiscordVerificationService } from '@/services/discord-verification.service';
import { DiscordCommandsService } from '@/services/discord-commands.service';
import { AddRuleHandler } from '@/services/discord-commands/handlers/add-rule.handler';
import { RemoveRuleHandler } from '@/services/discord-commands/handlers/remove-rule.handler';
import { ListRulesHandler } from '@/services/discord-commands/handlers/list-rules.handler';
import { VerificationMessageHandler } from '@/services/discord-commands/handlers/verification-message.handler';
import { RemovalUndoInteractionHandler } from '@/services/discord-commands/interactions/removal-undo.interaction';
import { RestoreUndoInteractionHandler } from '@/services/discord-commands/interactions/restore-undo.interaction';
import { RuleConfirmationInteractionHandler } from '@/services/discord-commands/interactions/rule-confirmation.interaction';
import { DuplicateRuleConfirmationInteractionHandler } from '@/services/discord-commands/interactions/duplicate-rule-confirmation.interaction';
import { NonceModule } from './nonce.module';
import { WalletService } from '@/services/wallet.service';
import { DbService } from '@/services/db.service';
import { DataService } from './services/data.service';
import { AssetOwnershipService } from './services/asset-ownership.service';
import { NftOwnershipService } from './services/nft-ownership.service';
import { NftCollectionService } from './services/nft-collection.service';
import { NftMetadataService } from './services/nft-metadata.service';
import { OrdinalsOwnershipService } from './services/ordinals-ownership.service';
import { EthscriptionsOwnershipService } from './services/ethscriptions-ownership.service';
import { OrdnetApiService } from './services/ordnet-api.service';
import { OrdnetOwnershipService } from './services/ordnet-ownership.service';
import { OrdinalsRequestScheduler } from './services/ordinals-request-scheduler.service';
import { OrdinalCollectionCacheService } from './services/ordinal-collection-cache.service';
import { OrdinalWalletInventoryService } from './services/ordinal-wallet-inventory.service';
import { ProviderUsageLogService } from './services/provider-usage-log.service';
import { OrdinalNumberIndexService } from './services/ordinal-number-index.service';
import { RefreshCollectionHandler } from './services/discord-commands/handlers/refresh-collection.handler';
import { BitcoinSignatureService } from './services/bitcoin-signature.service';
import { EvmSignatureService } from './services/evm-signature.service';
import { VerifyService } from './services/verify.service';
import { VerificationService } from './services/verification.service';
import { VerificationEngine } from './services/verification-engine.service';
import { DynamicRoleService } from './services/dynamic-role.service';
import { SimpleRoleMonitorService } from './services/simple-role-monitor.service';
import { QueryOptimizer } from './services/query-optimizer.service';
import { UserAddressService } from './services/user-address.service';
import { CacheService } from './services/cache.service';
import { BitcoinRelayService } from './services/bitcoin-relay.service';
import { MemberRecheckService } from './services/member-recheck.service';
import { CONSTANTS } from '@/constants';
import { createClient } from '@supabase/supabase-js';
import { EnvironmentConfig } from '@/config/environment.config';

/**
 * AppModule - Main application module
 * 
 * Central module configuration for the Bouncer Discord bot backend.
 * Configures all services, middleware, and global application settings.
 * 
 * Key Configurations:
 * - **Caching**: Redis-compatible caching with automatic TTL management
 * - **Scheduling**: Cron job scheduling for automated role management
 * - **Security**: Multi-tier rate limiting with different time windows
 * - **Service Integration**: All core services including Discord, verification, and data access
 * 
 * Security Features:
 * - Global rate limiting guard across all endpoints
 * - Multiple rate limit tiers (short/medium/long term)
 * - Input validation through class-validator
 * - Structured error handling
 */
@Module({
  imports: [
    // High-performance caching layer
    // Autocomplete and other general entries; the previous module default was 100.
    CacheModule.register(boundedCacheOptions(100)),
    NonceModule,
    
    // Scheduled task management for automated operations
    ScheduleModule.forRoot(),
    
    // Multi-tier rate limiting for API security
    ThrottlerModule.forRoot([{
      name: 'short',
      ttl: CONSTANTS.RATE_LIMIT.SHORT.TTL,   // 1 second window
      limit: CONSTANTS.RATE_LIMIT.SHORT.LIMIT, // 3 requests max
    }, {
      name: 'medium', 
      ttl: CONSTANTS.RATE_LIMIT.MEDIUM.TTL,   // 10 second window
      limit: CONSTANTS.RATE_LIMIT.MEDIUM.LIMIT, // 20 requests max
    }, {
      name: 'long',
      ttl: CONSTANTS.RATE_LIMIT.LONG.TTL,     // 1 minute window
      limit: CONSTANTS.RATE_LIMIT.LONG.LIMIT,   // 100 requests max
    }]),
  ],
  controllers: [AppController, PortalController, MemberController, PrivacyController, BulkRoleController],
  providers: [
    // Supabase client provider with optimized configuration
    {
      provide: 'SUPABASE_CLIENT',
      useFactory: () => {
        EnvironmentConfig.validate();
        return createClient(
          EnvironmentConfig.DB_SUPABASE_URL!,
          EnvironmentConfig.DB_SUPABASE_KEY!,
          {
            db: {
              schema: 'public',
            },
            auth: {
              persistSession: false, // Disable auth for better performance
            },
            global: {
              headers: {
                'x-application-name': 'bouncer-backend',
              },
            },
          }
        );
      },
    },

    // Global security: Rate limiting protection
    {
      provide: APP_GUARD,
      useClass: PortalThrottleGuard,
    },

    // Core application services
    AppService,
    PortalAuthService, PortalService, PortalJobsService, ServerSetupService, SetupHealthService,
    MemberService, PrivacyService, WalletExportService, BulkRoleService,
    Erc20OwnershipService,

    // Discord integration services
    DiscordService,              // Main Discord bot client
    DiscordMessageService,       // Message formatting and sending
    DiscordVerificationService,  // Discord-specific verification logic
    DiscordCommandsService,      // Slash command handling
    AddRuleHandler,              // Add rule command handler
    RemoveRuleHandler,           // Remove rule command handler
    ListRulesHandler,            // List rules command handler
    AuditLogHandler,             // Paginated assignment activity
    WalletBlockHandler,
    WalletBlockService,
    BouncerLogService,
    RoleActionService,
    EditRuleHandler,
    RuleEditService,
    VerificationMessageHandler, // Refresh, create, or recover verification messages

    // Discord interaction handlers
    RemovalUndoInteractionHandler,  // Handles undo functionality for rule removals
    RestoreUndoInteractionHandler,  // Handles undo functionality for rule restorations
    RuleConfirmationInteractionHandler, // Handles undo functionality for rule confirmations
    DuplicateRuleConfirmationInteractionHandler, // Handles duplicate rule confirmations

    // Verification engine and related services
    VerificationEngine,          // Unified verification processor
    VerificationService,         // Verification orchestration layer
    VerifyService,              // Request orchestration

    // Security and authentication
    EvmSignatureService,
    WalletService,              // EIP-712 signature verification

    // Data access layer
    DbService,                  // Database operations
    DataService,                // Ethscriptions marketplace queries
    EthscriptionsOwnershipService, // Global Ethscription ID and number queries
    AssetOwnershipService,
    NftOwnershipService,
    NftMetadataService,
    NftCollectionService,
    OrdinalsOwnershipService,
    OrdinalCollectionCacheService,
    OrdinalWalletInventoryService,
    ProviderUsageLogService,
    OrdinalNumberIndexService,
    RefreshCollectionHandler,
    OrdnetApiService,
    OrdnetOwnershipService,
    OrdinalsRequestScheduler,
    BitcoinSignatureService,
    SolanaSignatureService,
    TezosSignatureService,
    SolanaOwnershipService,
    StampsOwnershipService,
    CounterpartyOwnershipService,
    TezosOwnershipService,
    WalletCheckService,
    UserAddressService,         // Multi-wallet address management

    // Role management services
    DynamicRoleService,         // Automated role assignment/removal
    SimpleRoleMonitorService,   // Manual role management

    // Performance and optimization
    QueryOptimizer,             // Database query optimization
    CacheService,              // High-performance caching layer
    BitcoinRelayService,
    MemberRecheckService
  ],
})
export class AppModule {}
