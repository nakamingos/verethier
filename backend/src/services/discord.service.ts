import { VERIFICATION_REQUEST_UNAVAILABLE } from '@/utils/verification-request-error.util';
import { BouncerLogService } from './bouncer-log.service';
import { normalizeCollectionSlug, normalizeCriteriaOption } from '@/utils/collection-input.util';
import { resolveEthscriptionSlug } from './discord-commands/utils/rule-validation.util';
import { channelChoices, RULE_CHANNEL_TYPES } from './discord-commands/utils/channel-option.util';
import { ethscriptionSlugChoices, type EthscriptionCatalogEntry } from './discord-commands/utils/ethscription-slug-choices.util';
import { Inject, Injectable, Logger, forwardRef, Optional, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { MemberRecheckService, RECHECK_BUTTON, RECHECK_SELECT } from './member-recheck.service';
import { ActionRowBuilder, ButtonBuilder, ButtonInteraction, ButtonStyle, CacheType, ChannelType, ChatInputCommandInteraction, Client, EmbedBuilder, Events, GatewayIntentBits, GuildTextBasedChannel, InteractionResponse, MessageFlags, PermissionFlagsBits, REST, Routes, SlashCommandBuilder, AutocompleteInteraction } from 'discord.js';
import { EnvironmentConfig } from '@/config/environment.config';
import { NonceService } from '@/services/nonce.service';
import { DbService } from '@/services/db.service';
import { DiscordMessageService } from '@/services/discord-message.service';
import { DiscordVerificationService } from '@/services/discord-verification.service';
import { DiscordCommandsService } from '@/services/discord-commands.service';
import { DataService } from '@/services/data.service';
import { CacheService } from '@/services/cache.service';
import { CONSTANTS } from '@/constants';
import { SETUP_HELP_CONTENT } from '@/content/setup-help.content';
import { NFT_NETWORKS, getNftNetworkId } from '@/utils/nft-network.util';
import { NftMetadataService } from '@/services/nft-metadata.service';
import { OrdinalsOwnershipService } from '@/services/ordinals-ownership.service';
import { ServerSetupService } from '@/services/server-setup.service';
import { ruleCommandAssetType } from '@/utils/rule-command.util';
import { normalizeRoleName } from './discord-commands/utils/role-management.util';

const RULE_NETWORK_CHOICES = [...NFT_NETWORKS.map(({ name, value }) => ({ name, value })), { name: 'Solana', value: 'solana' }];
/** Tezos has NFT rules only so far. */
const NFT_RULE_NETWORK_CHOICES = [...RULE_NETWORK_CHOICES, { name: 'Tezos', value: 'tezos' }];

/**
 * Discord Bot Service
 * 
 * This service manages the Discord bot integration for the verification system.
 * It handles:
 * - Bot initialization and client management
 * - Slash command registration and handling
 * - Role autocomplete functionality
 * - Integration with verification, messaging, and command services
 * 
 * The service automatically initializes the Discord bot on startup unless:
 * - Discord is disabled via environment variables
 * - No bot token is provided
 * - Running in test environment
 * 
 * @example
 * ```typescript
 * // The service is automatically initialized by NestJS
 * // Methods can be called through dependency injection
 * await discordService.initializeBot();
 * ```
 */
/** One discord.js debug line, single-line and short, with tokens and long IDs removed. */
export function loginStep(message: string): string {
  return message
    .replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}/g, '[token]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

@Injectable()
export class DiscordService implements OnModuleInit, OnModuleDestroy {

  /** The Discord.js client instance, null until initialized */
  private client: Client | null = null;

  getBotClient(): Client | null { return this.client?.isReady() ? this.client : null; }
  
  /** REST API instance for Discord API calls */
  private rest = new REST({ version: '10' }).setToken(EnvironmentConfig.DISCORD_BOT_TOKEN!);
  
  /** Flag to track if the service is fully initialized */
  private isInitialized = false;

  private initializing?: Promise<void>;
  private interactionClient?: Client;
  
  /**
   * Creates an instance of DiscordService.
   * 
   * Automatically initializes the Discord bot if conditions are met:
   * - Discord is enabled via DISCORD environment variable
   * - Bot token is provided via DISCORD_BOT_TOKEN
   * - Not running in test environment
   * 
   * @param nonceSvc - Service for managing verification nonces
   * @param dbSvc - Database service for data persistence
   * @param discordMessageSvc - Service for Discord message management
   * @param discordVerificationSvc - Service for handling verification flows
   * @param discordCommandsSvc - Service for Discord slash command handling
   */
  constructor(
    @Inject(NonceService) private nonceSvc: NonceService,
    private readonly dbSvc: DbService,
    private readonly discordMessageSvc: DiscordMessageService,
    private readonly discordVerificationSvc: DiscordVerificationService,
    @Inject(forwardRef(() => DiscordCommandsService))
    private readonly discordCommandsSvc: DiscordCommandsService,
    private readonly dataSvc: DataService,
    private readonly cacheSvc: CacheService,
    private readonly nftMetadataSvc?: NftMetadataService,
    private readonly ordinalsSvc?: OrdinalsOwnershipService,
    private readonly setupSvc?: ServerSetupService,
    private readonly activityLog?: BouncerLogService,
    @Optional() private readonly recheck?: MemberRecheckService,
  ) {
    // Don't initialize during tests when Discord is disabled
    const isTestEnvironment = EnvironmentConfig.IS_TEST;
    
    if (isTestEnvironment) {
      Logger.debug('Discord initialization skipped in test environment');
    } else if (!EnvironmentConfig.DISCORD_ENABLED || !EnvironmentConfig.DISCORD_BOT_TOKEN) {
      Logger.warn('Discord integration disabled or bot token missing - continuing without Discord functionality');
    }
    // Initialization moved to onModuleInit for proper lifecycle management
  }

  /**
   * NestJS lifecycle hook - called after all modules have been initialized.
   * This ensures all dependencies are ready before Discord bot initialization.
   */
  /**
   * Close the gateway connection when the process is asked to stop (for
   * example a redeploy), instead of leaving it to time out on Discord's side.
   */
  async onModuleDestroy(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.isInitialized = false;
    if (!client) return;
    try {
      await client.destroy();
    } catch (error) {
      Logger.warn(`Could not close the Discord connection cleanly: ${error?.message}`);
    }
  }

  async onModuleInit(): Promise<void> {
    const isTestEnvironment = EnvironmentConfig.IS_TEST;
    
    // Initialize Discord bot only after all modules are ready
    if (EnvironmentConfig.DISCORD_ENABLED && EnvironmentConfig.DISCORD_BOT_TOKEN && !isTestEnvironment) {
      try {
        await this.initializeBot();
        await this.createSlashCommands();
        this.isInitialized = true;
        Logger.log('Discord bot fully initialized and ready');
        
        // Start cache warming in background
        this.warmAutocompleteCache().catch(error => 
          Logger.warn('Cache warming failed:', error.message)
        );
      } catch (error) {
        Logger.error('Failed to initialize Discord bot - aborting startup', error.message);
        throw error;
      }
    }
  }

  /**
   * Start autocomplete cache warming (non-blocking)
   */
  private async warmAutocompleteCache(): Promise<void> {
    try {
      // Load the Ethscriptions catalog now so the first slug suggestions aren't empty.
      void this.dataSvc.ethscriptionCatalog?.().catch(() => undefined);
      const isFresh = await this.cacheSvc.isComprehensiveCacheFresh();
      if (isFresh) {
        Logger.log('📋 Autocomplete cache is already fresh, skipping warming');
        return;
      }

      Logger.log('🔥 Starting autocomplete cache warming in background...');
      await this.cacheSvc.cacheAllCollectionData(this.dataSvc);
      
    } catch (error) {
      Logger.warn('Cache warming failed, will retry later:', error.message);
    }
  }

  /**
   * Initializes the Discord bot client with proper event handlers.
   * 
   * Sets up the Discord client with:
   * - Required intents for guild operations
   * - Ready event handler for successful connection
   * - Interaction event handlers for commands and autocomplete
   * - Timeout protection to prevent hanging initialization
   * 
   * @returns Promise that resolves when the bot is successfully initialized
   * @throws Error if initialization fails or exceeds the startup timeout
   */
  async initializeBot(): Promise<void> {
    if (this.initializing) return this.initializing;
    if (this.client) return Promise.resolve();

    const client = new Client({ intents: [GatewayIntentBits.Guilds] });
    this.client = client;

    this.initializing = new Promise<void>((resolve, reject) => {
      let settled = false;
      // The last gateway steps, logged only when startup fails.
      const startedAt = Date.now();
      const trail: string[] = [];
      const onDebug = (message: string) => {
        if (/heartbeat/i.test(message)) return;
        trail.push(`+${((Date.now() - startedAt) / 1000).toFixed(1)}s ${loginStep(message)}`);
        if (trail.length > 12) trail.shift();
      };
      const stopTrail = () => { client.off?.(Events.Debug, onDebug); };
      client.on(Events.Debug, onDebug);
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        stopTrail();
        Logger.error(`Discord login steps before failure: ${trail.length ? trail.join(' | ') : 'none (no gateway activity)'}`);
        this.client = null;
        this.isInitialized = false;
        void client.destroy().catch(cleanupError => Logger.warn('Could not close failed Discord connection:', cleanupError.message));
        reject(error);
      };

      // Set a timeout to prevent hanging
      const timeout = setTimeout(() => {
        fail(new Error(`Discord bot initialization timed out after ${CONSTANTS.DISCORD_INITIALIZATION_TIMEOUT / 1000} seconds`));
      }, CONSTANTS.DISCORD_INITIALIZATION_TIMEOUT);

      client.on(Events.ClientReady, (readyClient) => {
        if (settled) return;
        try {
          // Initialize the services before accepting verification requests.
          this.discordMessageSvc.initialize(client);
          this.discordVerificationSvc.initialize(client);
          this.activityLog?.initialize(client);
          this.discordCommandsSvc.initialize(client);
          settled = true;
          clearTimeout(timeout);
          stopTrail();
          Logger.log(`Discord gateway ready in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
          Logger.debug('Discord bot initialized.', readyClient.user.tag);
          resolve();
        } catch (error) {
          fail(error);
        }
      });

      client.on('error', (error) => {
        Logger.error('Discord client error:', error);
        fail(error);
      });

      client.login(EnvironmentConfig.DISCORD_BOT_TOKEN).catch(fail);
    }).finally(() => { this.initializing = undefined; });
    return this.initializing;
  }

  /** A listening HTTP server alone does not mean verification buttons work. */
  isReady(): boolean {
    return this.isInitialized && this.client === this.interactionClient && Boolean(this.client?.isReady());
  }

  /**
   * Creates and registers slash commands for the Discord bot.
   * 
   * This method:
   * - Registers the '/setup' command with subcommands for rule management
   * - Sets up event listeners for interaction handling:
   *   - Autocomplete interactions for role selection
   *   - Chat input command interactions for admin commands
   *   - Button interactions for user verification requests
   * 
   * The '/setup' command includes subcommands for:
   * - add-nft-rule, add-ordinals-rule, add-ethscription-rule: Create verification rules
   * - remove-rule: Delete existing rules
   * - list-rules: Display all rules
   * - verification: Refresh, create, or recover verification messages
   * - help: Show comprehensive setup help and usage guide
   * 
   * @returns Promise that resolves when slash commands are registered and handlers are set up
   */
  async createSlashCommands(): Promise<void> {
    this.registerInteractionHandlers();
    await this.registerSlashCommands();
  }

  private registerInteractionHandlers(): void {
    if (!this.client) throw new Error('Discord client is not initialized');
    if (this.interactionClient === this.client) return;
    this.client.on('interactionCreate', async (interaction) => {
      if (interaction.isModalSubmit?.() && interaction.customId.startsWith('edit-rule-form-')) {
        await this.discordCommandsSvc.handleEditRuleModal(interaction);
        return;
      }
      // Handle autocomplete interactions for role and slug selection
      if (interaction.isAutocomplete()) {
        if (interaction.commandName !== 'setup') return;
        const subcommand = interaction.options.getSubcommand();
        if (subcommand === 'edit-rule') {
          await this.discordCommandsSvc.handleEditRuleAutocomplete(interaction);
          return;
        }
        if (interaction.options.getFocused(true).name === 'channel') {
          await this.handleChannelAutocomplete(interaction, subcommand === 'verification' ? [ChannelType.GuildText] : RULE_CHANNEL_TYPES);
          return;
        }
        const assetType = ruleCommandAssetType(subcommand);
        if (!assetType) {
          await interaction.respond([]);
          return;
        }
        if (interaction.commandName === 'setup' && assetType) {
          const focusedOption = interaction.options.getFocused(true);
          if (focusedOption.name === 'role') {
            await this.handleRoleAutocomplete(interaction);
          } else if (assetType === 'nft' && ['attribute_key', 'attribute_value'].includes(focusedOption.name)) {
            await this.handleNftAttributeAutocomplete(interaction);
          } else if (assetType === 'ordinal' && ['attribute_key', 'attribute_value'].includes(focusedOption.name)) {
            await this.handleOrdinalAttributeAutocomplete(interaction);
          } else if (assetType === 'ordinal' && focusedOption.name === 'slug') {
            await this.handleOrdinalSlugAutocomplete(interaction);
          } else if (['nft', 'ordinal', 'erc20'].includes(assetType)) {
            await interaction.respond([]);
          } else if (focusedOption.name === 'slug') {
            await this.handleSlugAutocomplete(interaction);
          } else if (focusedOption.name === 'attribute_key') {
            await this.handleAttributeKeyAutocomplete(interaction);
          } else if (focusedOption.name === 'attribute_value') {
            await this.handleAttributeValueAutocomplete(interaction);
          }
        }
        return;
      }

      // Handle slash command interactions (admin functions)
      if (interaction.isChatInputCommand()) {
        const { commandName } = interaction;
        if (commandName === 'help' || commandName === 'join') {
          await this.handlePortalHelp(interaction, commandName === 'join');
        } else if (commandName === 'setup') {
          await this.handleSetup(interaction);
        }
      }

      if (interaction.isStringSelectMenu?.() && interaction.customId === RECHECK_SELECT) {
        await this.recheck?.handleSelect(interaction);
        return;
      }

      // Handle button interactions (user verification)
      if (interaction.isButton()) {
        if (interaction.customId === 'bouncer-check-setup') {
          await this.handleSetupCheck(interaction);
        } else if (interaction.customId === 'requestVerification') {
          await this.handleVerificationRequest(interaction);
        } else if (interaction.customId.startsWith(RECHECK_BUTTON)) {
          await this.recheck?.handleButton(interaction);
        } else if (interaction.customId.startsWith('audit-log-')) {
          await this.discordCommandsSvc.handleAuditLogPagination(interaction);
        } else if (interaction.customId.startsWith('wallet-blocks-')) {
          await this.discordCommandsSvc.handleWalletBlockPagination(interaction);
        } else if (interaction.customId.startsWith('edit-rule-')) {
          await this.discordCommandsSvc.handleEditRuleButton(interaction);
        } else if (interaction.customId.startsWith('list-rules-')) {
          // Handle pagination buttons for list-rules command
          await this.discordCommandsSvc.handleListRulesPagination(interaction);
        }
      }
    });
    this.interactionClient = this.client;
  }

  /**
   * Handles Discord slash command interactions for the '/setup' command.
   * 
   * Routes subcommands to their respective handlers in the DiscordCommandsService:
   * - 'add-nft-rule', 'add-ordinals-rule', 'add-ethscription-rule': Create verification rules
   * - 'remove-rule': Deletes existing verification rules  
   * - 'list-rules': Displays all verification rules for the channel
   * - 'verification': Refreshes, creates, or recovers verification messages
   * - 'help': Shows comprehensive help and usage information
   * 
   * Includes comprehensive error handling to ensure users receive feedback
   * even when operations fail, with appropriate ephemeral responses.
   * 
   * @param interaction - The chat input command interaction from Discord
   */
  async handlePortalHelp(interaction: ChatInputCommandInteraction, join: boolean): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) { await interaction.editReply('Use this command in a server.'); return; }
    try {
      const rules = await this.dbSvc.getRoleMappings(interaction.guildId);
      const channels = [...new Set(rules.map(rule => rule.channel_id))];
      const links = channels.map(id => `[<#${id}>](https://discord.com/channels/${interaction.guildId}/${id})`).join(' · ');
      const origin = EnvironmentConfig.requireBaseUrl();
      await interaction.editReply({ content: join
        ? channels.length ? `Open a verification channel and click **Request Verification**: ${links}` : 'This server has no verification rules yet. Ask an administrator to set up Bouncer.'
        : `**Bouncer · Wallet verification**\nConnect your wallet and sign a message to check your collections. Bouncer never needs your seed phrase, private key, a payment, or token approval.\n\n${links || 'An administrator needs to add a verification rule.'}\n\n[Wallet help](${origin}/help) · [Control room / Check setup](${origin}/admin)`,
        allowedMentions: {parse: []}, components: !join && interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
          ? [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId('bouncer-check-setup').setLabel('Check Setup').setStyle(ButtonStyle.Secondary))] : [] });
    } catch { await interaction.editReply('Could not load verification help. Please try again shortly.'); }
  }

  async handleSetupCheck(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const guild = interaction.guild;
      if (!guild || !this.setupSvc) throw new Error();
      const authorize = async () => {
        const member = await guild.members.fetch({ user: interaction.user.id, force: true });
        if (member.id !== guild.ownerId && !member.permissions.has(PermissionFlagsBits.Administrator)) throw new Error();
      };
      await authorize();
      const report = await this.setupSvc.check(guild);
      await authorize();
      const lines = report.issues.map(issue => `${issue.message} ${issue.remedy}`);
      lines.push(...report.providers.map(provider => `${provider.label}: ${provider.status.replace('_', ' ')}. ${provider.detail}`));
      const summary = lines.length ? lines.join('\n\n').slice(0, 1650) : 'Configured roles, channels and messages are accessible. No rule providers need checking.';
      await interaction.editReply({ content: `**Bouncer · Check Setup**\n${summary}\n\nFull report and reviewed repairs: ${EnvironmentConfig.requireBaseUrl()}/admin`, allowedMentions: { parse: [] } });
    } catch {
      await interaction.editReply('Could not complete Check Setup. Current server owner or Administrator permission is required; Discord may also be temporarily unavailable.');
    }
  }

  async handleSetup(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
      // 🔒 SECURITY: Check for Administrator permissions
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
        await interaction.reply({
          content: '🚫 **Access Denied**\n\nThis command requires **Administrator** permissions to use.',
          flags: MessageFlags.Ephemeral
        });
        Logger.warn(`Unauthorized setup command attempt by user ${interaction.user.id} (${interaction.user.tag}) in guild ${interaction.guildId}`);
        return;
      }

      const sub = interaction.options.getSubcommand();
      const assetType = ruleCommandAssetType(sub);
      
      if (assetType) {
        await this.discordCommandsSvc.handleAddRule(interaction, assetType);
      } else if (sub === 'remove-rule') {
        await this.discordCommandsSvc.handleRemoveRule(interaction);
      } else if (sub === 'edit-rule') {
        await this.discordCommandsSvc.handleEditRule(interaction);
      } else if (sub === 'list-rules') {
        await this.discordCommandsSvc.handleListRules(interaction);
      } else if (sub === 'verification') {
        await this.discordCommandsSvc.handleVerification(interaction);
      } else if (sub === 'refresh-collection') {
        await this.discordCommandsSvc.handleRefreshCollection(interaction);
      } else if (['block-wallet', 'unblock-wallet', 'list-blocked-wallets'].includes(sub)) {
        await this.discordCommandsSvc.handleWalletBlock(interaction);
      } else if (sub === 'audit-log') {
        await this.handleAuditLog(interaction);
      } else if (sub === 'help') {
        await this.handleSetupHelp(interaction);
      } else {
        await interaction.reply({
          content: 'This setup command is no longer available. Please select a current command from `/setup`. If you still see the old commands, reload Discord.',
          flags: MessageFlags.Ephemeral
        });
      }
    } catch (error) {
      Logger.error('Error in handleSetup:', error);
      
      // Check if interaction has been deferred or replied to to avoid API errors
      try {
        if (interaction.deferred) {
          await interaction.editReply({
            content: 'An error occurred while processing your request.'
          });
        } else if (!interaction.replied) {
          await interaction.reply({
            content: 'An error occurred while processing your request.',
            flags: MessageFlags.Ephemeral
          });
        }
      } catch (replyError) {
        Logger.error('Failed to send error message to user:', replyError);
      }
    }
  }

  /**
   * Handles the '/setup help' subcommand.
   * Provides comprehensive guidance on using all setup commands.
   * 
   * @param interaction - The chat input command interaction from Discord
   */
  async handleSetupHelp(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const embed = new EmbedBuilder()
        .setColor(SETUP_HELP_CONTENT.color)
        .setTitle(SETUP_HELP_CONTENT.title)
        .setDescription(SETUP_HELP_CONTENT.description)
        .addFields(SETUP_HELP_CONTENT.fields)
        .setFooter({ text: SETUP_HELP_CONTENT.footer });

      await interaction.editReply({ embeds: [embed] });

    } catch (error) {
      Logger.error('Error in handleSetupHelp:', error);
      
      try {
        if (interaction.deferred) {
          await interaction.editReply({
            content: 'An error occurred while loading help information.'
          });
        } else if (!interaction.replied) {
          await interaction.reply({
            content: 'An error occurred while loading help information.',
            flags: MessageFlags.Ephemeral
          });
        }
      } catch (replyError) {
        Logger.error('Failed to send help error message to user:', replyError);
      }
    }
  }

  /**
   * Verification request handler for all rule types.
   * 
   * This handler processes verification requests using the verification engine.
   * The system automatically applies verification logic for all verification rules.
   * 
   * @param interaction - The button interaction triggered when a user clicks "Verify Now"
   */
  async handleVerificationRequest(interaction: ButtonInteraction<CacheType>): Promise<void> {
    try {
      // Defer the reply early to prevent timeout
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      // Rule lookup and member-facing refusals happen in requestVerification.
      await this.handleUnifiedVerification(interaction);
    } catch (error) {
      Logger.error('Error in handleVerificationRequest:', error);
      if (interaction.deferred) {
        await interaction.editReply({
          content: VERIFICATION_REQUEST_UNAVAILABLE
        });
      } else {
        try {
          await interaction.reply({
            content: VERIFICATION_REQUEST_UNAVAILABLE,
            flags: MessageFlags.Ephemeral
          });
        } catch (replyError) {
          Logger.error('Failed to reply with error:', replyError);
        }
      }
    }
  }

  /**
   * Handles verification flow using the verification system.
   * 
   * @param interaction - The button interaction for verification
   */
  async handleUnifiedVerification(interaction: ButtonInteraction<CacheType>): Promise<void> {
    Logger.debug('Routing to unified verification flow');
    const recheck = this.recheck;
    const guildId = interaction.guild?.id;
    return recheck && guildId
      ? this.discordVerificationSvc.requestVerification(interaction, rules => recheck.controls(interaction.user.id, guildId, rules))
      : this.discordVerificationSvc.requestVerification(interaction);
  }

  /**
   * Delegates verification request handling to the Discord verification service.
   * 
   * This method serves as a bridge between the main Discord service and the
   * specialized verification service, maintaining separation of concerns.
   * 
   * @param interaction - The button interaction triggered when a user clicks "Verify Now"
   * @returns Promise that resolves when verification request is processed
   * @deprecated Use handleUnifiedVerification() instead for unified routing
   */
  async requestVerification(interaction: ButtonInteraction<CacheType>): Promise<void> {
    return this.discordVerificationSvc.requestVerification(interaction);
  }

  /**
   * Adds a role to a user in a guild.
   * 
   * @param userId - The ID of the user.
   * @param roleId - The ID of the role to be added.
   * @param guildId - The ID of the guild.
   * @throws Error if the Discord bot is not initialized, guild is not found, or member is not found.
   */
  async addUserRole(
    userId: string, 
    roleId: string,
    guildId: string,
    nonce: string
  ): Promise<void> {
    await this.discordVerificationSvc.addUserRole(userId, roleId, guildId, nonce);
  }

  /**
   * Registers slash commands for the bot.
   * This method sends a POST request to the Discord API to register the slash commands.
   * @returns A Promise that resolves when the slash commands are successfully registered.
   */
  async registerSlashCommands(): Promise<void> {
    const commands = [
      new SlashCommandBuilder().setName('help').setDescription('Bouncer verification help and server control room').setDMPermission(false),
      new SlashCommandBuilder().setName('join').setDescription('Find this server’s Bouncer verification channels').setDMPermission(false),
      new SlashCommandBuilder()
        .setName('setup')
        .setDescription('Setup the bot for the first time or manage rules')
        .setDMPermission(false)
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator) // 🔒 ADMIN ONLY
        .addSubcommand(sc => sc.setName('add-stamps-rule').setDescription('Add a Bitcoin Stamps ownership rule')
          .addStringOption(o => o.setName('channel').setDescription('Verification channel').setRequired(true).setAutocomplete(true))
          .addStringOption(o=>o.setName('role').setDescription('Role name or existing role ID').setRequired(true).setAutocomplete(true))
          .addStringOption(o=>o.setName('creator_address').setDescription('Original stamp creator Bitcoin address'))
          .addStringOption(o=>o.setName('stamp_ids').setDescription('Stamp numbers, comma-separated (up to 100)').setMaxLength(1700))
          .addIntegerOption(o=>o.setName('min_items').setDescription('Minimum owned copies').setMinValue(1)))
        .addSubcommand(sc => sc.setName('add-counterparty-rule').setDescription('Add a Counterparty asset rule (Bitcoin)')
          .addStringOption(o => o.setName('channel').setDescription('Verification channel').setRequired(true).setAutocomplete(true))
          .addStringOption(o=>o.setName('role').setDescription('Role name or existing role ID').setRequired(true).setAutocomplete(true))
          .addStringOption(o=>o.setName('asset').setDescription('One asset, with min_balance, e.g. PEPECASH').setMaxLength(270))
          .addStringOption(o=>o.setName('assets').setDescription('Or: asset names, comma-separated (up to 100), counted with min_items').setMaxLength(4000))
          .addStringOption(o=>o.setName('issuer').setDescription('Or: assets issued by this Bitcoin address, counted with min_items').setMaxLength(90))
          .addStringOption(o=>o.setName('parent').setDescription('Or: subassets of this parent asset, counted with min_items').setMaxLength(12))
          .addStringOption(o=>o.setName('min_balance').setDescription('Minimum balance for asset, e.g. 1000 or 0.5').setMaxLength(40))
          .addIntegerOption(o=>o.setName('min_items').setDescription('Minimum copies for assets, issuer or parent (default 1)').setMinValue(1)))
        .addSubcommand(sc =>
          sc.setName('add-token-rule')
            .setDescription('Add a token balance verification rule (ERC-20 or Solana)')
            .addStringOption(option => option.setName('channel').setDescription('Channel').setRequired(true).setAutocomplete(true))
            .addStringOption(option => option.setName('role').setDescription('Select existing role or type new role name to create').setRequired(true).setAutocomplete(true))
            .addStringOption(option => option.setName('contract_address').setDescription('Token contract address, or the token mint address on Solana').setMaxLength(44).setRequired(true))
            .addStringOption(option => option.setName('min_balance').setDescription('Minimum token amount, e.g. 1000 or 0.5').setMaxLength(360).setRequired(true))
            .addStringOption(option => option.setName('network').setDescription('Token network (default: Ethereum)').addChoices(...RULE_NETWORK_CHOICES))
        )
        .addSubcommand(sc =>
          sc.setName('add-nft-rule')
            .setDescription('Add an NFT collection or token verification rule (EVM, Solana or Tezos)')
            .addStringOption(option => option.setName('channel').setDescription('Channel').setRequired(true).setAutocomplete(true))
            .addStringOption(option => option.setName('role').setDescription('Select existing role or type new role name to create').setRequired(true).setAutocomplete(true))
            .addStringOption(option => option.setName('network').setDescription('NFT network (default: Ethereum)').addChoices(...NFT_RULE_NETWORK_CHOICES))
            .addStringOption(option => option.setName('contract_address').setDescription('NFT contract address (Ethereum, Base, Robinhood, or a Tezos KT1… contract)'))
            .addStringOption(option => option.setName('token_ids').setDescription('NFT token ID, list, or range; ERC-1155 defaults to 0-99'))
            .addStringOption(option => option.setName('collection_name').setDescription('Optional NFT collection name override').setMaxLength(100))
            .addStringOption(option => option.setName('scope').setDescription('Solana: what the addresses identify').addChoices({name:'Verified collection',value:'collection'},{name:'Verified creator',value:'verified_creator'},{name:'Asset IDs',value:'asset_ids'},{name:'Printed editions',value:'master_edition'}))
            .addStringOption(option => option.setName('addresses').setDescription('Solana: comma-separated collection, creator, asset or master mint addresses').setMaxLength(4000))
            .addStringOption(option => option.setName('creator_address').setDescription('Tezos: artist address (tz…); counts the NFTs they minted').setMaxLength(36))
            .addStringOption(option => option.setName('formats').setDescription('Solana: NFT formats (default: Token Metadata + Core)').addChoices({name:'Token Metadata + Core',value:'standard'},{name:'Compressed NFTs (Bubblegum V1/V2)',value:'compressed'},{name:'All supported formats',value:'all'}))
            .addStringOption(option => option.setName('attribute_key').setDescription('Attribute key (leave empty for ALL attributes)').setAutocomplete(true))
            .addStringOption(option => option.setName('attribute_value').setDescription('Attribute value (leave empty for ALL values)').setAutocomplete(true))
            .addIntegerOption(option => option.setName('min_items').setDescription('Minimum items (default: 1)').setMinValue(1))
        )
        .addSubcommand(sc =>
          sc.setName('add-ordinals-rule')
            .setDescription('Add a Bitcoin Ordinals collection, ID, or number verification rule')
            .addStringOption(option => option.setName('channel').setDescription('Channel').setRequired(true).setAutocomplete(true))
            .addStringOption(option => option.setName('role').setDescription('Select existing role or type new role name to create').setRequired(true).setAutocomplete(true))
            .addStringOption(option => option.setName('slug').setDescription('Collection slug; optional with ID or number selections to check through ord.net').setAutocomplete(true))
            .addStringOption(option => option.setName('inscription_ids').setDescription('Full inscription ID or comma-separated IDs; leave slug empty').setMaxLength(6000))
            .addStringOption(option => option.setName('inscription_numbers').setDescription('Inscription numbers/ranges; optional slug restricts them to that ord.net collection').setMaxLength(6000))
            .addStringOption(option => option.setName('label').setDescription('Optional label for these IDs or numbers (display only)').setMaxLength(100))
            .addStringOption(option => option.setName('attribute_key').setDescription('Collection attribute key (leave empty for ALL attributes)').setAutocomplete(true))
            .addStringOption(option => option.setName('attribute_value').setDescription('Collection attribute value (leave empty for ALL values)').setAutocomplete(true))
            .addIntegerOption(option => option.setName('min_items').setDescription('Minimum items (default: 1)').setMinValue(1))
        )
        .addSubcommand(sc =>
          sc.setName('add-ethscription-rule')
            .setDescription('Add an Ethscriptions collection, ID, or number verification rule')
            .addStringOption(option => option.setName('channel').setDescription('Channel').setRequired(true).setAutocomplete(true))
            .addStringOption(option => option.setName('role').setDescription('Select existing role or type new role name to create').setRequired(true).setAutocomplete(true))
            .addStringOption(option => option.setName('slug').setDescription('One collection slug (default: ALL); leave empty for specific IDs or numbers').setAutocomplete(true))
            .addStringOption(option => option.setName('inscription_ids').setDescription('Full 0x transaction hash or comma-separated hashes; leave slug empty').setMaxLength(6000))
            .addStringOption(option => option.setName('inscription_numbers').setDescription('Global ethscription numbers or inclusive ranges, e.g. 12345,100000-100999').setMaxLength(6000))
            .addStringOption(option => option.setName('label').setDescription('Optional label for these IDs or numbers (display only)').setMaxLength(100))
            .addStringOption(option => option.setName('attribute_key').setDescription('Attribute key (leave empty for ALL attributes)').setAutocomplete(true))
            .addStringOption(option => option.setName('attribute_value').setDescription('Attribute value (leave empty for ALL values)').setAutocomplete(true))
            .addIntegerOption(option => option.setName('min_items').setDescription('Minimum items (default: 1)').setMinValue(1))
        )
        .addSubcommand(sc =>
          sc.setName('remove-rule')
            .setDescription('Remove verification rule(s)')
            .addStringOption(option => option.setName('rule_id').setDescription('Rule ID(s) - single (e.g., 5) or multiple comma-separated (e.g., 1,2,3)').setRequired(true))
        )
        .addSubcommand(sc =>
          sc.setName('edit-rule').setDescription('Edit a rule’s requirements using a prefilled form')
            .addStringOption(option => option.setName('rule_id').setDescription('Rule ID or search by role name').setRequired(true).setAutocomplete(true).setMaxLength(20))
        )
        .addSubcommand(sc =>
          sc.setName('list-rules')
            .setDescription('List verification rules, optionally filtered by asset type')
            .addStringOption(option => option.setName('asset_type').setDescription('Show only this asset type (default: all)').addChoices(
              { name: 'Tokens (EVM and Solana)', value: 'erc20' },
              { name: 'NFTs (EVM and Solana)', value: 'nft' },
              { name: 'Ordinals', value: 'ordinal' },
              { name: 'Ethscriptions', value: 'ethscription' },
              { name: 'Bitcoin Stamps', value: 'stamp' },
              { name: 'Counterparty', value: 'counterparty' }
            ))
        )
        .addSubcommand(sc =>
          sc.setName('verification')
            .setDescription('Refresh, create, or recover the channel\'s verification message')
            .addStringOption(option => option.setName('channel').setDescription('Verification channel').setRequired(true).setAutocomplete(true))
            .addStringOption(option => option.setName('action').setDescription('What to do with the verification message').setRequired(true).addChoices(
              { name: 'Refresh existing', value: 'refresh' },
              { name: 'Create new', value: 'new' },
              { name: 'Recover missing', value: 'recover' }
            ))
        )
        .addSubcommand(sc => sc.setName('refresh-collection').setDescription('Refresh stored Ordinals collection membership and traits')
          .addStringOption(option => option.setName('collection_slug').setDescription('Ordinals collection slug used by a rule in this server').setRequired(true).setMaxLength(100)))
        .addSubcommand(sc =>
          sc.setName('block-wallet').setDescription('Block a wallet from verification in this server')
            .addStringOption(option => option.setName('address').setDescription('Full EVM (0x…) or Bitcoin Ordinals (bc1p…) wallet address').setRequired(true).setMaxLength(62))
            .addStringOption(option => option.setName('reason').setDescription('Optional reason for the block').setMaxLength(200))
        )
        .addSubcommand(sc =>
          sc.setName('unblock-wallet').setDescription('Allow a previously blocked wallet to verify in this server')
            .addStringOption(option => option.setName('address').setDescription('Full blocked wallet address').setRequired(true).setMaxLength(62))
        )
        .addSubcommand(sc => sc.setName('list-blocked-wallets').setDescription('List this server’s blocked wallets'))
        .addSubcommand(sc =>
          sc.setName('help')
            .setDescription('Show help and information about setup commands')
        )
        .addSubcommand(sc =>
          sc.setName('audit-log')
            .setDescription('View role assignment audit log for this server')
            .addIntegerOption(option => 
              option.setName('days')
                .setDescription('Number of days of history to show (default: 1, max: 30)')
                .setMinValue(1)
                .setMaxValue(30)
            )
        )
    ];
    Logger.debug('Reloading application /slash commands.', `${commands.length} commands`);
    try {
      await this.rest.put(
        Routes.applicationCommands(EnvironmentConfig.DISCORD_CLIENT_ID!),
        { body: commands },
      );
      Logger.debug('Successfully reloaded application /slash commands.', `${commands.length} commands`);
    } catch (error) {
      Logger.error('Failed to register slash commands:', error);
    }
  }

  /**
   * Throws an error by editing the stored interaction with an error message.
   * @param nonce - The nonce associated with the stored interaction.
   * @param message - The error message to display.
   */
  async throwError(nonce: string, message: string): Promise<void> {
    return this.discordVerificationSvc.throwError(nonce, message);
  }

  /**
   * Check if there's already a verification message in the specified channel
   * @param channel - The Discord channel to search in
   * @returns True if a verification message exists, false otherwise
   */
  async findExistingVerificationMessage(channel: GuildTextBasedChannel): Promise<boolean> {
    return this.discordMessageSvc.findExistingVerificationMessage(channel);
  }

  /**
   * Get Discord user information by user ID
   */
  async getUser(userId: string): Promise<any> {
    try {
      if (!this.client) {
        // Silently return null when client isn't initialized (for non-critical name resolution)
        return null;
      }
      const user = await this.client.users.fetch(userId);
      return user;
    } catch (error) {
      Logger.warn(`Failed to fetch user ${userId}:`, error.message);
      return null;
    }
  }

  /**
   * Get Discord guild information by guild ID
   */
  async getGuild(guildId: string): Promise<any> {
    try {
      if (!this.client) {
        // Silently return null when client isn't initialized (for non-critical name resolution)
        return null;
      }
      const guild = await this.client.guilds.fetch(guildId);
      return guild;
    } catch (error) {
      Logger.warn(`Failed to fetch guild ${guildId}:`, error.message);
      return null;
    }
  }

  /**
   * Get Discord role information by guild ID and role ID
   */
  async getRole(guildId: string, roleId: string): Promise<any> {
    try {
      if (!this.client) {
        // Silently return null when client isn't initialized (for non-critical name resolution)
        return null;
      }
      const guild = await this.client.guilds.fetch(guildId);
      const role = await guild.roles.fetch(roleId);
      return role;
    } catch (error) {
      Logger.warn(`Failed to fetch role ${roleId} in guild ${guildId}:`, error.message);
      return null;
    }
  }

  /**
   * Handles role autocomplete for the rule creation commands.
   * @param interaction - The autocomplete interaction.
   */
  async handleRoleAutocomplete(interaction: any): Promise<void> {
    try {
      // Guard against handling interactions before full initialization
      if (!this.isInitialized) {
        Logger.debug('Ignoring autocomplete interaction - service not fully initialized yet');
        await this.safeRespond(interaction, []);
        return;
      }

      const focusedValue = normalizeRoleName(interaction.options.getFocused()); // Keep original casing
      const focusedValueLower = focusedValue.toLowerCase(); // Use for filtering only
      const guild = interaction.guild;
      
      if (!guild) {
        await this.safeRespond(interaction, []);
        return;
      }

      // Get bot member to check role hierarchy
      const botMember = guild.members.me;
      if (!botMember) {
        await this.safeRespond(interaction, []);
        return;
      }

      // Get bot's highest role position
      const botHighestRole = botMember.roles.highest;

      // Get all roles in the guild that the bot can assign
      const roles = guild.roles.cache
        .filter(role => role.name !== '@everyone')
        .filter(role => role.name.toLowerCase().includes(focusedValueLower))
        .filter(role => {
          // Bot can only assign roles that are lower in hierarchy than its highest role
          return role.position < botHighestRole.position;
        })
        .filter(role => {
          // Also check if the role is manageable by the bot
          return role.editable;
        })
        .sort((a, b) => a.name.localeCompare(b.name))
        .first(24); // Discord allows max 25 choices, save 1 for "create new" option

      const choices = roles.map(role => {
        // Format with @ prefix for better UX
        return {
          name: `@${role.name}`,
          value: role.name
        };
      });

      // Check if any role (manageable or not) already exists with the focused value
      const existingRoleWithName = guild.roles.cache.find(role => 
        role.name.toLowerCase() === focusedValueLower
      );

      // Add option to create new role if there's space, user has typed something, 
      // and no role with that name already exists
      if (choices.length < 25 && focusedValue.length > 0 && !existingRoleWithName) {
        choices.push({
          name: focusedValue, // The selected display text is also a valid role name.
          value: focusedValue // Use original casing as value
        });
      }

      await this.safeRespond(interaction, choices);
    } catch (error) {
      Logger.error('Error in handleRoleAutocomplete:', error);
      // Use safeRespond for graceful error handling
      await this.safeRespond(interaction, []);
    }
  }

  /** Channel suggestions for /setup: channels with Bouncer rules first, up to 25. */
  async handleChannelAutocomplete(interaction: AutocompleteInteraction, types: readonly ChannelType[]): Promise<void> {
    try {
      if (!this.isInitialized || !interaction.guild) {
        await this.safeRespond(interaction, []);
        return;
      }
      const rules = await Promise.race([
        this.dbSvc.getRoleMappings(interaction.guild.id).catch(() => []),
        this.timeoutPromise<any[]>(1500, []),
      ]);
      const ruleChannels = new Set<string>((rules || []).map((rule: any) => rule.channel_id).filter(Boolean));
      await this.safeRespond(interaction, channelChoices(interaction.guild, String(interaction.options.getFocused() || ''), ruleChannels, types));
    } catch (error) {
      Logger.error('Error in handleChannelAutocomplete:', error);
      await this.safeRespond(interaction, []);
    }
  }

  /**
   * Handles slug autocomplete for Ethscriptions rules.
   * Only allows selection of existing slugs from the marketplace database.
   * @param interaction - The autocomplete interaction.
   */
  async handleSlugAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    try {
      // Guard against handling interactions before full initialization
      if (!this.isInitialized) {
        Logger.debug('Ignoring autocomplete interaction - service not fully initialized yet');
        await this.safeRespond(interaction, []);
        return;
      }

      const focusedValue = normalizeCollectionSlug(interaction.options.getFocused());
      
      // Floored's and the marketplace's collections, served from memory once loaded.
      const catalog = await Promise.race([
        this.dataSvc.ethscriptionCatalog(),
        this.timeoutPromise<EthscriptionCatalogEntry[]>(2000, [])
      ]);
      await this.safeRespond(interaction, ethscriptionSlugChoices(catalog, focusedValue));
    } catch (error) {
      Logger.error('Error in handleSlugAutocomplete:', error);
      // Use safeRespond for graceful error handling
      await this.safeRespond(interaction, []);
    }
  }

  /**
   * Handles attribute key autocomplete for Ethscriptions rules.
   * Only shows attribute keys if a slug has been selected.
   * @param interaction - The autocomplete interaction.
   */
  async handleAttributeKeyAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    try {
      // Guard against handling interactions before full initialization
      if (!this.isInitialized) {
        Logger.debug('Ignoring autocomplete interaction - service not fully initialized yet');
        await this.safeRespond(interaction, []);
        return;
      }

      const focusedValue = String(interaction.options.getFocused()).trim().toLowerCase();
      const selectedSlug = interaction.options.getString('slug');
      
      // Only provide autocomplete if a slug has been specifically selected
      if (!selectedSlug) {
        await this.safeRespond(interaction, [
          { name: 'Please select a collection first', value: 'ALL' }
        ]);
        return;
      }
      
      // Add debug logging to track context
      Logger.debug(`Autocomplete for attribute_key: slug="${selectedSlug}", search="${focusedValue}"`);
      
      // Get all available attribute keys for the selected slug with cache and timeout protection
      const allKeys = await Promise.race([
        resolveEthscriptionSlug(this.dataSvc, selectedSlug).then(slug => slug ? this.cacheSvc.getAttributeKeys(slug, this.dataSvc) : []),
        this.timeoutPromise<string[]>(2000, [])
      ]);
      
      // Improved filtering: show all options if user is editing "ALL" or field is empty
      // Also show all options if focused value is very short (1-2 chars) to avoid over-filtering
      let filteredKeys;
      if (!focusedValue || focusedValue === 'all' || focusedValue.length <= 2) {
        // Show all options when starting fresh or editing "ALL"
        filteredKeys = allKeys.slice(0, 25);
      } else {
        // Only filter when user has typed something specific (3+ chars)
        filteredKeys = allKeys
          .filter(key => key.toLowerCase().includes(focusedValue))
          .slice(0, 25);
      }
      
      // Sort the results alphabetically (no need to handle 'ALL' since it's not included)
      filteredKeys.sort((a, b) => a.localeCompare(b));

      const choices = filteredKeys.map(key => ({
        name: key,
        value: key
      }));

      // Ensure we always have at least one option
      if (choices.length === 0) {
        choices.push({ name: 'No attributes found', value: 'ALL' });
      }

      await this.safeRespond(interaction, choices);
    } catch (error) {
      Logger.error('Error in handleAttributeKeyAutocomplete:', error);
      // Use safeRespond for graceful error handling
      await this.safeRespond(interaction, [
        { name: 'Error loading attributes', value: 'ALL' }
      ]);
    }
  }

  async handleNftAttributeAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const input = interaction.options.getFocused(true);
    const typed = String(input.value).trim();
    let suggestions: string[] = [];
    try {
      const contract = interaction.options.getString('contract_address')?.toLowerCase();
      const key = input.name === 'attribute_value' ? interaction.options.getString('attribute_key') : undefined;
      if (this.nftMetadataSvc && /^0x[0-9a-f]{40}$/.test(contract || '') && (input.name === 'attribute_key' || (key && key !== 'ALL'))) {
        suggestions = await Promise.race([
          this.nftMetadataSvc.suggestions({ chain_id: getNftNetworkId(interaction.options.getString('network') || 'ethereum'), contract_address: contract || undefined }, key ?? undefined),
          this.timeoutPromise<string[]>(1500, []),
        ]);
      }
    } catch { /* Manual entry is available when metadata suggestions are unavailable. */ }
    const values = suggestions.filter(value => !typed || value.toLowerCase().includes(typed.toLowerCase()));
    if (typed && typed.length <= 100 && !values.some(value => value.toLowerCase() === typed.toLowerCase())) values.unshift(typed);
    await this.safeRespond(interaction, values.slice(0, 25).map(value => ({ name: value, value })));
  }

  async handleOrdinalSlugAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const typed = normalizeCollectionSlug(String(interaction.options.getFocused()));
    let slugs: string[] = [];
    try {
      slugs = await Promise.race([this.dbSvc.getKnownOrdinalCollectionSlugs(), this.timeoutPromise<string[]>(1500, [])]);
    } catch { /* Manual entry remains available if database suggestions fail. */ }
    const values = slugs.filter(slug => slug.includes(typed)).slice(0, 25);
    if (typed !== 'all' && /^[a-z0-9][a-z0-9._-]{0,99}$/.test(typed) && !values.includes(typed)) {
      // Keep database matches first while allowing a new provider-validated slug.
      values.splice(24);
      values.push(typed);
    }
    await this.safeRespond(interaction, values.map(value => ({ name: value, value })));
  }

  async handleOrdinalAttributeAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const input = interaction.options.getFocused(true);
    const typed = String(input.value).trim();
    let suggestions: string[] = [];
    try {
      const slug = normalizeCollectionSlug(interaction.options.getString('slug'));
      const key = input.name === 'attribute_value' ? interaction.options.getString('attribute_key') : undefined;
      if (this.ordinalsSvc && slug && (input.name === 'attribute_key' || (key && key !== 'ALL'))) {
        suggestions = await Promise.race([
          this.ordinalsSvc.suggestions(slug, key ?? undefined), this.timeoutPromise<string[]>(1500, []),
        ]);
      }
    } catch { /* Typed traits remain available when suggestions time out. */ }
    const values = suggestions.filter(value => !typed || value.toLowerCase().includes(typed.toLowerCase()));
    if (typed && typed.length <= 100 && !values.some(value => value.toLowerCase() === typed.toLowerCase())) values.unshift(typed);
    await this.safeRespond(interaction, values.slice(0, 25).map(value => ({ name: value, value })));
  }

  /**
   * Enhanced attribute value autocomplete that allows manual entry
   * Prioritizes user input and includes typed values even if not in "rarest 25"
   * Only shows attribute values if both slug and attribute key have been selected.
   * @param interaction - The autocomplete interaction.
   */
  async handleAttributeValueAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    try {
      // Guard against handling interactions before full initialization
      if (!this.isInitialized) {
        Logger.debug('Ignoring autocomplete interaction - service not fully initialized yet');
        await this.safeRespond(interaction, []);
        return;
      }

      const focusedValue = String(interaction.options.getFocused()).trim();
      const selectedSlug = interaction.options.getString('slug');
      const rawKey = interaction.options.getString('attribute_key');
      const selectedAttributeKey = rawKey ? normalizeCriteriaOption(rawKey) : null;
      
      // Only provide autocomplete if both slug and attribute key have been specifically selected
      if (!selectedSlug || !selectedAttributeKey) {
        await this.safeRespond(interaction, [
          { name: 'Please select collection and attribute key first', value: 'ALL' }
        ]);
        return;
      }
      
      Logger.debug(`Autocomplete for attribute_value: slug="${selectedSlug}", key="${selectedAttributeKey}", search="${focusedValue}"`);

      // Handle empty or very short input - show rarest 25
      if (!focusedValue || focusedValue.length <= 2) {
        const values = await Promise.race([
          resolveEthscriptionSlug(this.dataSvc, selectedSlug).then(slug => slug ? this.cacheSvc.getAttributeValues(slug, selectedAttributeKey, this.dataSvc) : []),
          this.timeoutPromise<string[]>(2000, [])
        ]);

        const choices = values.slice(0, 25).map(value => ({
          name: value,
          value: value
        }));

        await this.safeRespond(interaction, choices.length > 0 ? choices : [
          { name: 'No values available', value: 'ALL' }
        ]);
        return;
      }

      // For longer input, get ALL values and prioritize user's input
      const allValues = await Promise.race([
        resolveEthscriptionSlug(this.dataSvc, selectedSlug).then(slug => slug ? this.cacheSvc.getAllAttributeValues(slug, selectedAttributeKey, this.dataSvc) : []),
        this.timeoutPromise<string[]>(2000, [])
      ]);

      if (allValues.length === 0) {
        await this.safeRespond(interaction, [
          { name: 'No values found', value: 'ALL' }
        ]);
        return;
      }

      // Smart filtering with user input priority
      const userInput = focusedValue.toLowerCase();
      const choices: { name: string; value: string }[] = [];

      // 1. Exact match (highest priority)
      const exactMatch = allValues.find(value => 
        value.toLowerCase() === userInput
      );
      if (exactMatch) {
        choices.push({ name: `✓ ${exactMatch}`, value: exactMatch });
      }

      // 2. Starts with user input
      const startsWith = allValues.filter(value => 
        value.toLowerCase().startsWith(userInput) && 
        value.toLowerCase() !== userInput // Don't duplicate exact match
      );
      
      // 3. Contains user input
      const contains = allValues.filter(value => 
        value.toLowerCase().includes(userInput) && 
        !value.toLowerCase().startsWith(userInput) // Don't duplicate starts-with
      );

      // Combine results, limiting to 25 total
      const combinedResults = [
        ...startsWith.slice(0, 12), // Up to 12 "starts with" matches
        ...contains.slice(0, 12)    // Up to 12 "contains" matches
      ];

      // Add to choices
      combinedResults.forEach(value => {
        choices.push({ name: value, value: value });
      });

      // If no matches found but user typed something, allow manual entry
      if (choices.length === 0) {
        choices.push({ 
          name: `✏️ Use "${focusedValue}" (manual entry)`, 
          value: focusedValue 
        });
      }

      // Ensure we don't exceed Discord's 25 choice limit
      await this.safeRespond(interaction, choices.slice(0, 25));

    } catch (error) {
      Logger.error('Error in handleAttributeValueAutocomplete:', error);
      await this.safeRespond(interaction, [
        { name: 'Error loading values', value: 'ALL' }
      ]);
    }
  }

  /**
   * Handles the audit-log subcommand to show role assignment history
   * 
   * Displays a Discord embed with role assignment/removal history for the server.
   * Shows username, role name, wallet address (truncated), and timestamp for each entry.
   * Supports pagination and a configurable time range (1-30 days, default 1).
   * 
   * Data is pulled from verifier_user_roles table joined with user_wallets table
   * to support both single-address and multi-wallet users.
   * 
   * @param interaction - Discord slash command interaction
   */
  async handleAuditLog(interaction: ChatInputCommandInteraction): Promise<void> {
    return this.discordCommandsSvc.handleAuditLog(interaction);
  }

  /**
   * Safe response helper that handles expired interactions
   */
  private async safeRespond(interaction: AutocompleteInteraction, choices: any[]): Promise<void> {
    try {
      await interaction.respond(choices.slice(0, 25)); // Ensure max 25 choices
    } catch (error) {
      if (error.code === 10062) {
        Logger.debug('Autocomplete interaction expired - ignoring');
      } else {
        Logger.warn('Failed to respond to autocomplete:', error.message);
      }
    }
  }

  /**
   * Helper method to create timeout promises for autocomplete operations
   */
  private timeoutPromise<T>(timeoutMs: number, defaultValue: T): Promise<T> {
    return new Promise<T>((resolve) => setTimeout(() => resolve(defaultValue), timeoutMs));
  }
}
