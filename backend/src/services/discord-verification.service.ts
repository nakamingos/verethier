import type { WalletType } from '@/utils/wallet-address.util';
import { counterpartyRuleLabel, isTokenAmountRule } from '@/utils/counterparty-rule.util';
import { isTezosRule, tezosRuleLabel } from '@/utils/tezos-rule.util';
import { VerificationRequestError, VERIFICATION_REQUEST_UNAVAILABLE } from '@/utils/verification-request-error.util';
import { outputInVerificationScope } from '@/utils/combined-scope.util';
import { RoleExcludedError } from '@/utils/role-excluded-error.util';
import { expandRuleRoles } from '@/utils/rule-roles.util';
import { BouncerLogService } from './bouncer-log.service';
import { stampRuleLabel } from '@/utils/stamp-rule.util';
import { isSolanaRule, solanaRuleLabel } from '@/utils/solana-rule.util';
import { PrivacyService } from '@/portal/privacy.service';
import { ruleTraits, traitFilterLabel , singleTrait } from '@/utils/trait-filter.util';
import { tokenRuleScope, tokenAmount, tokenMinimum } from '@/utils/erc20-rule.util';
import { AssetOwnershipService } from './asset-ownership.service';
import { AssetCount, NftRuleFields } from '@/models/verifier-role.interface';
import { NftCheckContext } from './nft-ownership.service';
import { nftRuleScope, serializeAssetCount } from '@/utils/nft-rule.util';
import { ordinalRuleScope } from '@/utils/ordinal-rule.util';
import { inscriptionRuleScope } from '@/utils/inscription-rule.util';
import { boundedEmbedDescription } from '@/utils/discord-embed.util';
import { EnvironmentConfig } from '@/config/environment.config';
import { Injectable, Logger } from '@nestjs/common';
import { RoleActionService } from './role-action.service';
import { ButtonInteraction, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, CacheType, Client, MessageFlags, Guild, GuildMember } from 'discord.js';
import dotenv from 'dotenv';
import { DbService } from './db.service';
import { NonceService } from './nonce.service';
import { DataService } from './data.service';
import { UserAddressService } from './user-address.service';
import { WalletBlockService } from './wallet-block.service';

// Load environment variables
dotenv.config();

const EXPIRY = EnvironmentConfig.NONCE_EXPIRY;
const REPLACED_LINK_NOTICE_TTL_MS = 10_000;
// Release a link's stored reply once its nonce can no longer be submitted.
const TRACKED_REQUEST_GRACE_MS = 60_000;

/** Fresh member state shared only within one reconciliation run. */
export type RoleSyncContext = Map<string, Promise<GuildMember>> & {
  /** Set only after WalletService accepts a member-portal signature. Never client-supplied. */
  portalVerification?: Readonly<{ userId: string; guildId: string; nonce: string }>;
  /** Set only by a member's own "Check saved wallets" click in Discord. */
  memberRecheck?: Readonly<{ userId: string; guildId: string }>;
};

/** A link to the member portal, where members manage saved wallets and sharing. */
export function memberPortalButton(): ButtonBuilder {
  return new ButtonBuilder().setLabel('Member Portal').setURL(`${EnvironmentConfig.BASE_URL}/member`).setStyle(ButtonStyle.Link);
}

export function memberPortalRow(): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(memberPortalButton());
}

/** Extra controls for the private verification reply: a button beside Verify Now and optional rows below. */
export type VerificationReplyControls = { button: ButtonBuilder; rows: ActionRowBuilder<any>[] } | null;

type VerificationRoleResult = {
  roleId: string;
  roleName: string;
  wasAlreadyAssigned: boolean;
  ruleId?: string | null;
  matchingCount?: AssetCount;
};

type RuleMatchSummary = {
  ruleId: string;
  matchingCount?: AssetCount;
};

type GroupedVerificationRoleResult = {
  roleId: string;
  roleName: string;
  wasAlreadyAssigned: boolean;
  matchedRules: RuleMatchSummary[];
  fallbackMatchingCount?: AssetCount;
};

type RoleRequirementGroup = {
  roleId: string;
  roleName: string;
  matchedRules: RuleMatchSummary[];
};

type VerificationDisplayRule = NftRuleFields & {
  id: number;
  role_id: string;
  role_name?: string | null;
  slug?: string | null;
  min_items?: number | null;
  attribute_key?: string | null;
  attribute_value?: string | null;
};

type CollectionDisplayName = {
  name?: string;
  singleName?: string;
};

/**
 * DiscordVerificationService
 * 
 * Handles Discord-specific verification interactions and role management.
 * Manages the user-facing verification flow from Discord button clicks
 * through role assignment completion.
 * 
 * Key responsibilities:
 * - Process verification button interactions
 * - Generate verification links with encoded payloads
 * - Assign Discord roles after successful verification
 * - Handle verification error reporting
 */
@Injectable()
export class DiscordVerificationService {
  private client: Client | null = null;
  
  tempMessages: {
    [nonce: string]: ButtonInteraction<CacheType>;
  } = {};

  private readonly activeVerificationRequests = new Map<string, number>();

  private latestRequestNonces: {
    [scopeKey: string]: string;
  } = {};

  private nonceScopes: {
    [nonce: string]: string;
  } = {};

  /**
   * Initialize the service with the Discord client instance.
   * Required for Discord API operations and role management.
   * 
   * @param client - The initialized Discord.js client
   */
  initialize(client: Client): void {
    this.client = client;
  }

  constructor(
    private readonly dbSvc: DbService,
    private readonly nonceSvc: NonceService,
    private readonly dataSvc: DataService,
    private readonly userAddressService: UserAddressService,
    private readonly ownershipSvc: AssetOwnershipService,
    private readonly walletBlocks: WalletBlockService,
    private readonly roleActions?: RoleActionService,
    private readonly privacy?: PrivacyService,
    private readonly activityLog?: BouncerLogService,
  ) {}

  private getScopeKey(userId: string, guildId: string, channelId: string): string {
    return `${userId}:${guildId}:${channelId}`;
  }

  private scheduleReplyDeletion(interaction: ButtonInteraction<CacheType>, delayMs: number): void {
    const timeout = setTimeout(async () => {
      try {
        await interaction.deleteReply();
      } catch (error) {
        Logger.warn(`Failed to delete superseded verification reply: ${error.message}`);
      }
    }, delayMs);

    // Avoid keeping the process alive just for cleanup of an ephemeral message.
    timeout.unref?.();
  }

  /**
   * Keep the reply for a submitted proof until its full verification finishes.
   * This retains notification state only; wallet signatures, expiry and nonce
   * consumption remain the authorization checks in WalletService.
   */
  retainVerificationRequest(nonce: string, userId: string, guildId: string): () => void {
    const interaction = this.tempMessages[nonce];
    if (!interaction) return () => {};
    if (interaction.user.id !== userId || (interaction.guildId || interaction.guild?.id) !== guildId)
      throw new Error('Verification request does not match this member and server.');
    this.activeVerificationRequests.set(nonce, (this.activeVerificationRequests.get(nonce) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.activeVerificationRequests.get(nonce) || 1) - 1;
      if (remaining) this.activeVerificationRequests.set(nonce, remaining);
      else {
        this.activeVerificationRequests.delete(nonce);
        const scope = this.nonceScopes[nonce];
        // A rejected signature may retry the current link. A superseded
        // request is cleaned up once its last in-flight submission finishes.
        if (!scope || this.latestRequestNonces[scope] !== nonce) this.clearTrackedRequest(nonce);
      }
    };
  }

  private async retirePreviousVerificationRequest(scopeKey: string): Promise<void> {
    const previousNonce = this.latestRequestNonces[scopeKey];
    if (!previousNonce) return;
    // A new unsigned link supersedes only other unsigned links. Do not discard
    // the reply required to finish a proof already being processed.
    if (this.activeVerificationRequests.has(previousNonce)) {
      delete this.latestRequestNonces[scopeKey];
      return;
    }

    const previousInteraction = this.tempMessages[previousNonce];
    if (!previousInteraction) {
      delete this.latestRequestNonces[scopeKey];
      delete this.nonceScopes[previousNonce];
      return;
    }

    try {
      if (!previousInteraction.isRepliable()) {
        Logger.warn(`Previous interaction for nonce ${previousNonce} is no longer repliable`);
        return;
      }

      await previousInteraction.editReply({
        embeds: [
          new EmbedBuilder()
            .setTitle('Verification Link Replaced')
            .setDescription('A newer verification link was requested. Please use the latest "Verify Now" button. This notice will disappear shortly.')
            .setColor('#FFA500')
        ],
        components: []
      });

      this.scheduleReplyDeletion(previousInteraction, REPLACED_LINK_NOTICE_TTL_MS);
    } catch (error) {
      Logger.warn(`Failed to retire previous verification request for nonce ${previousNonce}: ${error.message}`);
    } finally {
      delete this.tempMessages[previousNonce];
      delete this.nonceScopes[previousNonce];
      delete this.latestRequestNonces[scopeKey];
    }
  }

  /**
   * An abandoned link would otherwise keep its Discord interaction in memory
   * until the process restarts. A submission still in flight keeps its reply
   * until it finishes.
   */
  private scheduleTrackedRequestExpiry(nonce: string, delayMs: number): void {
    const timeout = setTimeout(() => {
      if (!this.tempMessages[nonce]) return;
      if (this.activeVerificationRequests.has(nonce)) this.scheduleTrackedRequestExpiry(nonce, TRACKED_REQUEST_GRACE_MS);
      else this.clearTrackedRequest(nonce);
    }, delayMs);
    timeout.unref?.();
  }

  private clearTrackedRequest(nonce: string): void {
    const scopeKey = this.nonceScopes[nonce];
    if (scopeKey && this.latestRequestNonces[scopeKey] === nonce) {
      delete this.latestRequestNonces[scopeKey];
    }

    delete this.nonceScopes[nonce];
    delete this.tempMessages[nonce];
  }

  private parseRuleSlugs(slug?: string | null): string[] {
    if (!slug || slug === 'ALL' || slug === 'all-collections') {
      return [];
    }

    return slug
      .split(',')
      .map(value => value.trim())
      .filter(value => value.length > 0);
  }

  private humanizeSlug(slug: string): string {
    return slug
      .split(/[-_]+/)
      .filter(part => part.length > 0)
      .map(part => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }

  private humanizeAttributeKey(attributeKey: string): string {
    if (!attributeKey.includes('_') && !attributeKey.includes('-')) {
      return attributeKey;
    }

    return attributeKey
      .split(/[_-]+/)
      .filter(part => part.length > 0)
      .map(part => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }

  private formatCollectionLabel(
    rule: NftRuleFields & {
      slug?: string | null;
      attribute_key?: string | null;
      attribute_value?: string | null;
      solana_criteria?: import('@/utils/solana-rule.util').SolanaCriteria | null;
    },
    collectionNames: Record<string, CollectionDisplayName> = {}
  ): string {
    const labels = this.getCollectionLabels(rule, collectionNames);
    if (labels.length === 0) {
      return '';
    }

    const useCollectionName =
      (!singleTrait(rule).key || singleTrait(rule).key === 'ALL') &&
      (!singleTrait(rule).value || singleTrait(rule).value === 'ALL');
    const separator = useCollectionName && labels.length > 1 ? '\u00A0\u2228 ' : (useCollectionName ? ' ∨ ' : ', ');

    return labels.join(separator);
  }

  private getCollectionLabels(
    rule: NftRuleFields & {
      slug?: string | null;
      attribute_key?: string | null;
      attribute_value?: string | null;
    },
    collectionNames: Record<string, CollectionDisplayName> = {}
  ): string[] {
    const slugs = this.parseRuleSlugs(rule.slug);
    if (slugs.length === 0) {
      return [];
    }

    const useCollectionName =
      (!singleTrait(rule).key || singleTrait(rule).key === 'ALL') &&
      (!singleTrait(rule).value || singleTrait(rule).value === 'ALL');

    return slugs.map(value => {
      const collectionName = collectionNames[value];
      let label = '';
      if (!collectionName) {
        label = this.humanizeSlug(value);
      } else if (useCollectionName && collectionName.name) {
        label = collectionName.name;
      } else if (collectionName.singleName) {
        label = collectionName.singleName;
      } else if (collectionName.name) {
        label = collectionName.name;
      } else {
        label = this.humanizeSlug(value);
      }

      return useCollectionName && slugs.length > 1
        ? this.keepPhraseTogether(label)
        : label;
    });
  }

  private async getCollectionNamesForRules(
    rules: Array<{ slug?: string | null; asset_type?: string }>
  ): Promise<Record<string, CollectionDisplayName>> {
    const uniqueSlugs = Array.from(new Set(
      rules.filter(rule => !rule.asset_type || rule.asset_type === 'ethscription').flatMap(rule => this.parseRuleSlugs(rule.slug))
    ));

    if (uniqueSlugs.length === 0) {
      return {};
    }

    try {
      return await this.dataSvc.getCollectionNames(uniqueSlugs);
    } catch (error) {
      Logger.warn(`Failed to load collection names for verification messaging: ${error.message}`);
      return {};
    }
  }

  private formatRoleRequirement(
    rule: NftRuleFields & {
      slug?: string | null;
      min_items?: number | null;
      attribute_key?: string | null;
      attribute_value?: string | null;
    },
    collectionNames: Record<string, CollectionDisplayName> = {},
    options: {
      style?: 'requirement' | 'holding';
      matchingCount?: AssetCount;
      walletFamily?: WalletType;
    } = {}
  ): string {
    const compact = (scope: string) => options.walletFamily === 'bitcoin'
      ? scope.replace(/ · Bitcoin(?: · (?:Ordinals|Stamps|Counterparty))?/g, '')
        .replace(/^(?:Bitcoin Stamps|Counterparty):?\s*/, '')
      : options.walletFamily === 'solana' ? scope.replace(/ · Solana/g, '').replace(/^Solana /, '')
      : options.walletFamily === 'tezos' ? scope.replace(/^Tezos: /, '') : scope;
    const minItems = rule.min_items || 1;
    const style = options.style || 'requirement';
    const matchingCount = options.matchingCount;
    if (['erc20','solana_token'].includes(rule.asset_type ?? '')) {
      const minimum = tokenAmount(rule, tokenMinimum(rule));
      const scope = compact(tokenRuleScope(rule));
      return style === 'holding' ? `(${matchingCount ?? minimum}/${minimum}) ${scope}`
        : `Hold ${minimum}+ ${scope}${matchingCount === undefined ? '' : ` (${matchingCount}/${minimum})`}`;
    }
    if (rule.asset_type === 'counterparty') {
      const scope = compact(counterpartyRuleLabel(rule));
      if (isTokenAmountRule(rule)) {
        const minimum = tokenAmount(rule, tokenMinimum(rule));
        return style === 'holding' ? `(${matchingCount ?? minimum}/${minimum}) ${scope}`
          : `Hold ${minimum}+ ${rule.token_symbol} (Counterparty)${matchingCount === undefined ? '' : ` (${matchingCount}/${minimum})`}`;
      }
      return style === 'holding' ? `(${matchingCount ?? minItems}/${minItems}) ${scope}` : `Own ${minItems}+ copies from ${scope}`;
    }
    if (rule.asset_type === 'stamp') {
      const scope = compact(stampRuleLabel(rule));
      return style === 'holding' ? `(${matchingCount ?? minItems}/${minItems}) ${scope}` : `Own ${minItems}+ copies from ${scope}`;
    }
    if (rule.asset_type === 'solana_nft') {
      const scope = compact(solanaRuleLabel(rule));
      return style === 'holding' ? `(${matchingCount ?? minItems}/${minItems}) ${scope}` : `Own ${minItems}+ from ${scope}`;
    }
    if (rule.asset_type === 'tezos_nft') {
      const scope = compact(tezosRuleLabel(rule));
      return style === 'holding' ? `(${matchingCount ?? minItems}/${minItems}) ${scope}` : `Own ${minItems}+ from ${scope}`;
    }
    if (rule.inscription_criteria || rule.asset_type === 'nft' || rule.asset_type === 'ordinal') {
      const scope = compact(rule.inscription_criteria ? inscriptionRuleScope(rule) : rule.asset_type === 'ordinal' ? ordinalRuleScope(rule) : nftRuleScope(rule));
      return style === 'holding' ? `(${matchingCount ?? minItems}/${minItems}) ${scope}`
        : `Own ${minItems}+ ${rule.inscription_criteria ? 'matching' : 'from'} ${scope}${matchingCount === undefined ? '' : ` (${matchingCount}/${minItems})`}`;
    }
    const collectionLabel = this.formatCollectionLabel(rule, collectionNames);
    if ((ruleTraits(rule)?.conditions.length || 0) > 1) {
      const scope = `${collectionLabel} with ${traitFilterLabel(rule)}`;
      return style === 'holding' ? `(${matchingCount ?? minItems}/${minItems}) ${scope}`
        : `Own ${minItems}+ from ${scope}${matchingCount === undefined ? '' : ` (${matchingCount}/${minItems})`}`;
    }
    const slugCount = this.parseRuleSlugs(rule.slug).length;
    const hasAttributeKey =
      !!singleTrait(rule).key &&
      singleTrait(rule).key !== 'ALL';
    const hasSpecificAttributeValue =
      !!singleTrait(rule).value &&
      singleTrait(rule).value !== 'ALL';
    const hasAttributeCriteria = hasAttributeKey || hasSpecificAttributeValue;
    const isCollectionOnly = !hasAttributeCriteria;
    const currentCount = typeof matchingCount === 'number' ? matchingCount : minItems;
    const shouldShowRequirementProgress =
      style === 'requirement' &&
      typeof matchingCount === 'number' &&
      (
        minItems > 1 ||
        isCollectionOnly
      );

    if (collectionLabel) {
      if (style === 'holding' && isCollectionOnly) {
        return `(${currentCount}/${minItems}) ${collectionLabel}`;
      }

      const quantity = style === 'holding' ? currentCount : minItems;
      const collectionReference = this.formatCollectionReference(
        collectionLabel,
        quantity,
        style,
        {
          prefersDirectNoun: hasAttributeCriteria && slugCount === 1,
          isMultiCollection: slugCount > 1,
          isCollectionOnly,
        }
      );
      let requirement = style === 'holding'
        ? `${quantity} ${collectionReference}`
        : `Own ${minItems}+ ${collectionReference}`;

      if (hasAttributeKey) {
        requirement += ` with ${this.humanizeAttributeKey(singleTrait(rule).key!)}`;
        if (hasSpecificAttributeValue) {
          requirement += `: ${singleTrait(rule).value}`;
        }
      }

      if (shouldShowRequirementProgress) {
        requirement += ` (${matchingCount}/${minItems})`;
      }

      return requirement;
    }

    if (singleTrait(rule).key && singleTrait(rule).key !== 'ALL') {
      let requirement = style === 'holding'
        ? `${currentCount} NFTs with ${this.humanizeAttributeKey(singleTrait(rule).key)}`
        : `Own ${minItems}+ NFTs with ${this.humanizeAttributeKey(singleTrait(rule).key)}`;
      if (singleTrait(rule).value && singleTrait(rule).value !== 'ALL') {
        requirement += `: ${singleTrait(rule).value}`;
      }
      if (shouldShowRequirementProgress) {
        requirement += ` (${matchingCount}/${minItems})`;
      }
      return requirement;
    }

    if (style === 'holding') {
      return `(${currentCount}/${minItems}) any collection`;
    }

    const countSuffix = typeof matchingCount === 'number' && (minItems > 1 || matchingCount === 0)
      ? ` (${matchingCount}/${minItems})`
      : '';
    return `Own ${minItems}+ NFTs from any collection${countSuffix}`;
  }

  private keepPhraseTogether(text: string): string {
    return text.replace(/ /g, '\u00A0');
  }

  /**
   * Handles verification button interactions from Discord users.
   * 
   * This method initiates the verification flow when a user clicks a verification button:
   * 1. Validates the Discord context (guild, channel, role)
   * 2. Creates a secure nonce linked to the message/channel
   * 3. Stores the display details with the nonce to keep the verification URL short
   * 4. Provides a verification link for the user to complete wallet signing
   * 
   * @param interaction - The Discord button interaction triggered by the user
   * @throws Error if guild/channel/role not found or verification setup invalid
   */
  async requestVerification(
    interaction: ButtonInteraction<CacheType>,
    controls?: (rules: Awaited<ReturnType<DbService['getRulesByChannel']>>) => Promise<VerificationReplyControls>,
  ): Promise<void> {
    try {
      // Note: interaction should already be deferred by the caller
      
      const guild = interaction.guild;
      if (!guild) throw new Error('Guild not found');
      
      const channel = interaction.channel;
      if (!channel || !('id' in channel)) throw new Error('Channel not found');
      
      // A lookup failure must not be reported as "no rules"; it reaches the
      // generic retry message below.
      const rules = await this.dbSvc.getRulesByChannel(guild.id, channel.id);
      if (!rules || rules.length === 0) throw new VerificationRequestError('No verification rules found for this channel.');
      
      // A deleted role disables only its own rules. Stop early only when no
      // rule in this channel can grant a role that still exists.
      if (!expandRuleRoles(rules).some(rule => guild.roles.cache.has(rule.role_id)))
        throw new VerificationRequestError('This channel\'s verification roles no longer exist. Ask a server administrator to run Check Setup.');

      const scopeKey = this.getScopeKey(interaction.user.id, guild.id, channel.id);
      await this.retirePreviousVerificationRequest(scopeKey);

      // Check if user is already verified
      // const userServers = await this.dbSvc.getUserServers(interaction.user.id);
      // if (userServers?.servers?.[guild.id]) {
      //   await interaction.editReply({
      //     embeds: [
      //       new EmbedBuilder()
      //         .setTitle('Verification Request')
      //         .setDescription('You have already been verified in this server.')
      //         .setColor('#FF0000')
      //     ]
      //   });
      //   
      //   return;
      // }

      // Create a nonce with message and channel info
      const expiry = Math.floor((Date.now() + EXPIRY) / 1000);
      const nonce = await this.nonceSvc.createNonce(
        interaction.user.id,
        interaction.guild.id,
        interaction.message.id,
        channel.id,
        {
          userTag: interaction.user.tag,
          avatar: interaction.user.avatarURL() || '',
          discordName: interaction.guild.name,
          discordIcon: interaction.guild.iconURL() || '',
        }
      );

      // Keep Discord's button URL short; display details live in the nonce cache.
      const url = `${EnvironmentConfig.BASE_URL}/verify/${nonce}`;
      // Saved-wallet controls are optional; the link is sent without them on failure.
      let extra: VerificationReplyControls = null;
      try { extra = (await controls?.(rules)) ?? null; }
      catch { Logger.warn('Saved-wallet check controls unavailable; sending the verification link only.'); }

      // Reply to the interaction
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setTitle('Wallet Verification')
            .setDescription(`Verify your wallet by clicking the unique link below. This link is personal and expires <t:${expiry}:R>.`
              + (extra ? ' Already verified? Re-check your saved wallets without signing.' : ''))
            .setColor('#00FF00')
        ],
        components: [
          new ActionRowBuilder<ButtonBuilder>()
            .setComponents(
              new ButtonBuilder()
                .setLabel('Verify Now')
                .setURL(url)
                .setStyle(ButtonStyle.Link),
              ...(extra ? [extra.button] : []),
            ),
          ...(extra?.rows ?? []),
        ]
      });

      // Store the temp message
      this.tempMessages[nonce] = interaction;
      this.nonceScopes[nonce] = scopeKey;
      this.latestRequestNonces[scopeKey] = nonce;
      this.scheduleTrackedRequestExpiry(nonce, EXPIRY + TRACKED_REQUEST_GRACE_MS);
      
    } catch (error) {
      Logger.error('Error in requestVerification:', error);
      // Since interaction is already deferred by caller, we can directly edit reply
      try {
        await interaction.editReply({
          content: error instanceof VerificationRequestError ? `Error: ${error.message}` : VERIFICATION_REQUEST_UNAVAILABLE
        });
      } catch (replyError) {
        Logger.error('Failed to edit reply with error:', replyError);
      }
    }
  }

  /**
   * Adds a role to a user in a guild.
   * 
   * @param userId - The ID of the user.
   * @param roleId - The ID of the role to be added.
   * @param guildId - The ID of the guild.
   * @returns Object indicating if the role was newly assigned or already possessed
   * @throws Error if the Discord bot is not initialized, guild is not found, or member is not found.
   */
  async addUserRole(
    userId: string, 
    roleId: string,
    guildId: string,
    nonce: string,
    ruleId?: string,
    verificationData?: any,
    context?: RoleSyncContext
  ): Promise<VerificationRoleResult> {
    if (!this.client) throw new Error('Discord bot not initialized');

    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new Error('Guild not found');

    const member = await this.fetchRoleSyncMember(guild, userId, context);
    if (!member) throw new Error('Member not found');

    const role = guild.roles.cache.get(roleId);
    if (!role) throw new Error('Role not found');

    if (await this.roleActions?.blockedBy(member, roleId))
      throw new RoleExcludedError();
      
    const storedInteraction = this.tempMessages[nonce];
    // For reverification or other background processes, nonce might not have a stored interaction
    const portal = context?.portalVerification;
    const provenPortalRequest = portal?.userId === userId && portal.guildId === guildId && portal.nonce === nonce;
    const recheck = context?.memberRecheck;
    const memberRecheck = recheck?.userId === userId && recheck.guildId === guildId;
    if (!storedInteraction && nonce !== 'reverification' && !provenPortalRequest && !memberRecheck) {
      throw new Error('No stored interaction found for this nonce');
    }

    // Check if user already has the role
    // We can use the already fetched member as Discord.js handles caching appropriately
    await this.privacy?.assertActive(userId);
    const wasAlreadyAssigned = member.roles.cache.has(roleId);

    if (!wasAlreadyAssigned) {
      const updated = await member.roles.add(role);
      context?.set(`${guildId}:${userId}`, Promise.resolve(updated));
    }

    // A deletion approved while the Discord request was in flight must not leave a new grant.
    try { await this.privacy?.assertActive(userId); }
    catch (error) {
      if (!wasAlreadyAssigned) await this.undoDeletionGrant(member, role, guildId, userId);
      throw error;
    }

    // Always track role assignment - the trackRoleAssignment method handles existing records properly
    // This ensures that revoked roles get reactivated when users re-verify
    try {
      await this.dbSvc.trackRoleAssignment({
        userId,
        serverId: guildId,
        roleId,
        ruleId: ruleId || undefined,
        userName: member.displayName || member.user.username,
        serverName: guild.name,
        roleName: role.name,
        ...(verificationData ? { verificationData } : {}),
        expiresInHours: undefined // No expiration by default
      });
    } catch (error) {
      // Check if it's a unique constraint violation (role already tracked)
      if (error.message && error.message.includes('duplicate key value violates unique constraint')) {
        // This is expected during concurrent verifications - don't log as error
      } else {
        Logger.error(`addUserRole: Unexpected error tracking role assignment for user ${userId}, role ${roleId}:`, error);
      }
      // Don't fail the entire process if tracking fails
    }

    try { await this.privacy?.assertActive(userId); }
    catch (error) {
      if (!wasAlreadyAssigned) await this.undoDeletionGrant(member, role, guildId, userId);
      throw error;
    }
    if (!wasAlreadyAssigned) await this.activityLog?.record(guildId, userId, 'role_added', provenPortalRequest ? 'portal' : nonce === 'reverification' ? 'background' : 'discord', roleId);
    return {
      roleId,
      roleName: role.name,
      wasAlreadyAssigned,
      ruleId: ruleId || null
    };
  }

  /**
   * Throws an error by editing the stored interaction with an error message.
   * @param nonce - The nonce associated with the stored interaction.
   * @param message - The error message to display.
   */
  async throwError(nonce: string, message: string): Promise<void> {
    const storedInteraction = this.tempMessages[nonce];
    if (!storedInteraction) {
      Logger.warn(`No stored interaction found for nonce: ${nonce}`);
      return;
    }

    try {
      // Check if interaction is still valid
      if (!storedInteraction.isRepliable()) {
        Logger.warn(`Interaction for nonce ${nonce} is no longer repliable`);
        return;
      }
      
      await storedInteraction.editReply({
        embeds: [
          new EmbedBuilder()
            .setTitle('Verification Failed')
            .setDescription(`${message}`)
            .setColor('#FF0000')
        ],
        components: [] // Remove the "Verify Now" button on error too
      });
    } catch (error) {
      Logger.error(`Failed to edit reply for nonce ${nonce}:`, error);
    } finally {
      // Clean up the stored interaction
      this.clearTrackedRequest(nonce);
    }
  }

  /**
   * Sends a verification complete message showing all assigned roles and potential roles
   */
  async sendVerificationComplete(
    guildId: string,
    nonce: string,
    roleResults: VerificationRoleResult[],
    userAddress?: string,
    ownershipContext?: NftCheckContext
  ): Promise<void> {
    if (!this.client) throw new Error('Discord bot not initialized');

    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new Error('Guild not found');

    const storedInteraction = this.tempMessages[nonce];
    if (!storedInteraction) {
      Logger.warn('Verification reply unavailable; Discord completion notification skipped.');
      return;
    }

    try {
      const description = `You have been successfully verified in ${guild.name}`
        + await this.verificationSummary(guildId, storedInteraction.channelId, storedInteraction.user?.id, roleResults, userAddress, ownershipContext);

      if (!storedInteraction.isRepliable()) {
        Logger.warn(`Interaction for nonce ${nonce} is no longer repliable during success message`);
        return;
      }

      await storedInteraction.editReply({
        embeds: [
          new EmbedBuilder()
            .setTitle('Verification Successful')
            .setDescription(boundedEmbedDescription(description))
            .setColor('#00FF00')
        ],
        components: [memberPortalRow()] // Replace the "Verify Now" button
      });
      
    } catch (error) {
      Logger.error('Error in sendVerificationComplete:', error.message);

      // Fallback: try to send basic success message
      try {
        if (storedInteraction && storedInteraction.isRepliable()) {
          await storedInteraction.editReply({
            embeds: [
              new EmbedBuilder()
                .setTitle('Verification Successful')
                .setDescription(`You have been successfully verified in ${guild.name}.`)
                .setColor('#00FF00')
            ],
            components: [memberPortalRow()] // Replace the "Verify Now" button in fallback case too
          });
        }
      } catch (fallbackError) {
        Logger.error('Failed to send fallback success message:', fallbackError);
      }
    } finally {
      // Clean up the stored interaction
      this.clearTrackedRequest(nonce);
    }
  }

  /**
   * Lists the roles a verification granted or confirmed, then roles still
   * available in the channel within the same wallet family.
   */
  async verificationSummary(
    guildId: string,
    channelId: string | null | undefined,
    userId: string | undefined,
    roleResults: VerificationRoleResult[],
    userAddress?: string,
    ownershipContext?: NftCheckContext,
    walletFamily?: WalletType,
  ): Promise<string> {
    const groupedRoleResults = this.groupRoleResults(roleResults);
    const newRoles = groupedRoleResults.filter(r => !r.wasAlreadyAssigned);
    const existingRoles = groupedRoleResults.filter(r => r.wasAlreadyAssigned);
    let description = '';
    const allRules = expandRuleRoles(await this.dbSvc.getRoleMappings(guildId, channelId ?? undefined))
      .filter(rule => outputInVerificationScope(rule, ownershipContext));
    const collectionNames = await this.getCollectionNamesForRules(allRules);
    if (newRoles.length > 0) {
      description += `\n\n**🎉 New Roles Assigned:**\n${newRoles.map(r => this.formatVerifiedRoleDisplay(r, allRules, collectionNames, walletFamily)).join('\n')}`;
    }
    if (existingRoles.length > 0) {
      description += `\n\n**✅ Roles You Already Have:**\n${existingRoles.map(r => this.formatVerifiedRoleDisplay(r, allRules, collectionNames, walletFamily)).join('\n')}`;
    }
    if (userAddress && userId && channelId) {
      try {
        const assignedRoleIds = groupedRoleResults.map(r => r.roleId);
        const potentialRoles = await this.analyzePotentialRoles(guildId, channelId, userId, assignedRoleIds, userAddress, ownershipContext);
        if (potentialRoles.length > 0) {
          description += `\n\n**🚀 Additional Roles Available:**\n${potentialRoles.map(r => this.formatRequirementGroupDisplay(r, allRules, collectionNames, walletFamily)).join('\n')}`;
        }
      } catch (error) {
        Logger.error('Failed to get role recommendations:', error);
      }
    }
    return description;
  }

  /**
   * Helper to get the correct roleId for verification.
   */
  // =======================================
  // DYNAMIC ROLE MANAGEMENT METHODS
  // =======================================

  /**
   * Remove a Discord role from a user
   * Used for dynamic role revocation when holdings no longer meet criteria
   */
  /**
   * Remove a role. 'absent' means the member already lacked it (nothing was
   * changed in Discord); false means the removal could not be completed.
   */
  async removeUserRole(userId: string, serverId: string, roleId: string, context?: RoleSyncContext): Promise<false | 'removed' | 'absent'> {
    if (!this.client) {
      Logger.error('Discord client not initialized');
      return false;
    }

    try {
      const guild = await this.client.guilds.fetch(serverId);
      if (!guild) {
        Logger.error(`Guild ${serverId} not found`);
        return false;
      }

      const member = await this.fetchRoleSyncMember(guild, userId, context);
      if (!member) {
        Logger.debug(`Member ${userId} not found in guild ${serverId}`);
        return false;
      }

      // Revoked history can outlive a deleted Discord role. A fresh member
      // without it already satisfies removal; keep the history without retrying.
      if (!member.roles.cache.has(roleId)) return 'absent';

      let role;
      try { role = await guild.roles.fetch(roleId); }
      catch (error) {
        if (error?.code === 10011) return 'absent'; // Discord confirms Unknown Role.
        throw error;
      }
      if (!role) return 'absent';

      const updated = await member.roles.remove(role, 'Dynamic role verification: holdings no longer meet criteria');
      context?.set(`${serverId}:${userId}`, Promise.resolve(updated));
      await this.activityLog?.record(serverId, userId, 'role_removed', 'background', roleId);
      Logger.log(`✅ Removed role "${role.name}" from user ${userId} in ${guild.name}`);
      return 'removed';

    } catch (error) {
      Logger.error(`Failed to remove role ${roleId} from user ${userId} in guild ${serverId}:`, error);
      return false;
    }
  }

  /**
   * Add a Discord role to a user (dynamic version)
   * Used for dynamic role assignment - different signature from the verification flow method
   */
  async addUserRoleDynamic(userId: string, serverId: string, roleId: string, context?: RoleSyncContext, grantsOnly = false): Promise<boolean | 'suppressed'> {
    if (!this.client) {
      Logger.error('Discord client not initialized');
      return false;
    }

    try {
      const guild = await this.client.guilds.fetch(serverId);
      if (!guild) {
        Logger.error(`Guild ${serverId} not found`);
        return false;
      }

      const member = await this.fetchRoleSyncMember(guild, userId, context);
      if (!member) {
        Logger.debug(`Member ${userId} not found in guild ${serverId}`);
        return false;
      }

      const role = await guild.roles.fetch(roleId);
      if (!role) {
        Logger.error(`Role ${roleId} not found in guild ${serverId}`);
        return false;
      }

      if (await this.roleActions?.blockedBy(member, roleId)) {
        if (!grantsOnly && member.roles.cache.has(roleId)) {
          const updated = await member.roles.remove(role, 'Bouncer role action: excluded by another role');
          context?.set(`${serverId}:${userId}`, Promise.resolve(updated));
          await this.activityLog?.record(serverId, userId, 'role_removed', 'background', roleId);
        }
        return 'suppressed';
      }

      await this.privacy?.assertActive(userId);
      // Check if user already has the role
      if (member.roles.cache.has(roleId)) {
        Logger.debug(`User ${userId} already has role ${roleId} in guild ${serverId}`);
        return true;
      }

      const updated = await member.roles.add(role, 'Dynamic role verification: holdings meet criteria');
      context?.set(`${serverId}:${userId}`, Promise.resolve(updated));
      try { await this.privacy?.assertActive(userId); }
      catch (error) {
        await this.undoDeletionGrant(member, role, serverId, userId);
        throw error;
      }
      await this.activityLog?.record(serverId, userId, 'role_added', 'background', roleId);
      Logger.log(`✅ Added role "${role.name}" to user ${userId} in ${guild.name}`);
      return true;

    } catch (error) {
      Logger.error(`Failed to add role ${roleId} to user ${userId} in guild ${serverId}:`, error);
      return false;
    }
  }

  private async undoDeletionGrant(member: GuildMember, role: any, server: string, user: string) {
    // Queue a durable recheck before contacting Discord. A failed removal must keep
    // the deletion open, including a role that had not yet been tracked.
    try { await this.privacy?.queueGrantRecheck(user, server, role.id); }
    finally { await member.roles.remove(role, 'Bouncer account deletion in progress'); }
  }

  private fetchRoleSyncMember(guild: Guild, userId: string, context?: RoleSyncContext): Promise<GuildMember> {
    const key = `${guild.id}:${userId}`;
    if (context?.has(key)) return context.get(key)!;
    const fetched = guild.members.fetch({ user: userId, force: true });
    context?.set(key, fetched);
    return fetched;
  }

  /**
   * Whether the user is still a member of the server. Returns false only when
   * Discord confirms Unknown Member (10007); any other failure throws, so the
   * caller retries rather than treating an outage as a departure. The fetch is
   * shared through the role-sync context, so a following role change reuses it.
   */
  async isMember(userId: string, serverId: string, context?: RoleSyncContext): Promise<boolean> {
    if (!this.client) throw new Error('Discord bot not initialized');
    const guild = await this.client.guilds.fetch(serverId);
    try {
      await this.fetchRoleSyncMember(guild, userId, context);
      return true;
    } catch (error) {
      if (error?.code === 10007) return false;
      throw error;
    }
  }

  /**
   * Get Discord user and server names for enhanced tracking
   */
  async getDiscordNames(userId: string, serverId: string): Promise<{
    userName?: string;
    serverName?: string;
    roleName?: string;
  }> {
    if (!this.client) {
      return {};
    }

    try {
      const guild = await this.client.guilds.fetch(serverId);
      const member = await guild.members.fetch(userId);
      
      return {
        userName: member.displayName || member.user.username,
        serverName: guild.name
      };
    } catch (error) {
      Logger.debug(`Failed to get Discord names for user ${userId} in server ${serverId}:`, error.message);
      return {};
    }
  }

  /**
   * Get Discord role name by role ID
   */
  async getRoleName(serverId: string, roleId: string): Promise<string | undefined> {
    if (!this.client) {
      return undefined;
    }

    try {
      const guild = await this.client.guilds.fetch(serverId);
      const role = await guild.roles.fetch(roleId);
      return role?.name;
    } catch (error) {
      Logger.debug(`Failed to get role name for role ${roleId} in server ${serverId}:`, error.message);
      return undefined;
    }
  }

  /**
   * Get guild member by user ID
   */
  async getGuildMember(serverId: string, userId: string): Promise<any> {
    if (!this.client) {
      Logger.error('Discord client not initialized');
      return null;
    }

    try {
      const guild = await this.client.guilds.fetch(serverId);
      if (!guild) {
        Logger.error(`Guild ${serverId} not found`);
        return null;
      }

      const member = await guild.members.fetch(userId);
      return member;

    } catch (error) {
      Logger.debug(`Failed to get guild member ${userId} in server ${serverId}:`, error.message);
      return null;
    }
  }

  /**
   * Analyze verification roles the user does not currently have.
   *
   * This powers the "Additional Roles Available" section by showing every
   * remaining verifier role for the verification channel and attaching progress counts when
   * the user has any matching holdings.
   */
  async analyzePotentialRoles(
    guildId: string, 
    channelId: string,
    userId: string,
    assignedRoleIds: string[],
    address: string,
    ownershipContext?: NftCheckContext
  ): Promise<RoleRequirementGroup[]> {
    if (!this.client) {
      Logger.error('analyzePotentialRoles: Discord client not initialized');
      return [];
    }
    if (!channelId) return [];

    try {
      Logger.debug(`Analyzing additional roles for user ${userId} in guild ${guildId}`);

      const guild = await this.client.guilds.fetch(guildId);

      let excludedRoleIds = new Set(assignedRoleIds);
      let recommendationMember: GuildMember | undefined;
      try {
        const member = await guild.members.fetch({ user: userId, force: true });
        recommendationMember = member;
        const currentDiscordRoleIds = Array.from(member.roles.cache.keys());
        excludedRoleIds = new Set([...currentDiscordRoleIds, ...assignedRoleIds]);
        Logger.debug(`Potential role analysis is excluding ${excludedRoleIds.size} current role(s) from Discord state`);
      } catch (memberError) {
        Logger.warn(`Falling back to database role history for user ${userId} in guild ${guildId}: ${memberError.message}`);

        const userActiveAssignments = await this.dbSvc.getUserRoleHistory(userId, guildId);
        const activeAssignments = userActiveAssignments.filter(assignment => assignment.status === 'active');
        const userCurrentRoleIds = activeAssignments.map(assignment => assignment.role_id);
        excludedRoleIds = new Set([...userCurrentRoleIds, ...assignedRoleIds]);
        Logger.debug(`Potential role analysis is excluding ${excludedRoleIds.size} current role(s) from database state`);
      }
      
      // Recommendations follow the same channel scope as verification.
      const allRules = expandRuleRoles(await this.dbSvc.getRoleMappings(guildId, channelId))
        .filter(rule => outputInVerificationScope(rule, ownershipContext));
      
      // Filter out rules for roles they already have or were just assigned in this verification
      const unassignedRules = allRules.filter(rule => !excludedRoleIds.has(rule.role_id));
      Logger.debug(`Potential role analysis found ${unassignedRules.length} unassigned rule(s) out of ${allRules.length} total rule(s)`);
      if (unassignedRules.length === 0) {
        return [];
      }

      const context: NftCheckContext = ownershipContext || { checks: new Map() };
      const addressReads = context.userAddresses ||= new Map();
      const remainingRules: any[] = [];
      if (this.roleActions && !recommendationMember) return [];
      const blockedRoles = this.roleActions
        ? await this.roleActions.blockedRoleIds(recommendationMember!) : new Set<string>();
      for (const rule of unassignedRules) {
        try {
          if (blockedRoles.has(rule.role_id)) continue;
          const family = isSolanaRule(rule) ? 'solana' : isTezosRule(rule) ? 'tezos' : undefined;
          const chainId = family ? undefined : ['ordinal','stamp','counterparty'].includes(rule.asset_type) ? 0 : rule.chain_id || 1;
          const key = `${userId}:${family ?? chainId}`;
          if (!addressReads.has(key)) addressReads.set(key, this.userAddressService.getUserAddresses(userId, family, chainId));
          const addressesToCheck = await addressReads.get(key);
          const allowedAddresses = await this.walletBlocks.allowedAddresses(guildId, addressesToCheck, context);
          const matchingCount = serializeAssetCount(allowedAddresses.length ? await this.ownershipSvc.count(rule, allowedAddresses, context) : 0n);

          remainingRules.push({
            ...rule,
            matchingCount,
          });
        } catch (error) {
          Logger.error(`Error checking availability for rule ${rule.id}:`, error);
        }
      }

      if (remainingRules.length === 0) {
        Logger.debug(
          `Potential role analysis found no evaluable rules for user ${userId} in guild ${guildId} ` +
          `after checking ${unassignedRules.length} unassigned rule(s)`
        );
        return [];
      }

      const groupedPotentialRoles = this.groupRulesByRole(remainingRules);
      
      const potentialRoles: RoleRequirementGroup[] = [];
      for (const groupedRole of groupedPotentialRoles) {
        try {
          const role = await guild.roles.fetch(groupedRole.roleId);
          
          if (!role) {
            Logger.warn(`Potential role ${groupedRole.roleId} was not found in Discord for guild ${guildId}`);
            continue;
          }

          potentialRoles.push({
            roleId: groupedRole.roleId,
            roleName: role.name,
            matchedRules: groupedRole.matchedRules,
          });
        } catch (error) {
          Logger.error(`Error processing potential role ${groupedRole.roleId}:`, error);
          // Skip roles we can't process
          continue;
        }
      }
      
      Logger.debug(
        `Potential role analysis completed for user ${userId} in guild ${guildId}: ` +
        `${potentialRoles.length} role recommendation(s)`
      );
      return potentialRoles;
    } catch (error) {
      Logger.error('Error analyzing potential roles:', error);
      return [];
    }
  }

  private groupRoleResults(roleResults: VerificationRoleResult[]): GroupedVerificationRoleResult[] {
    const groupedResults = new Map<string, GroupedVerificationRoleResult>();

    roleResults.forEach(roleResult => {
      const existing = groupedResults.get(roleResult.roleId);
      if (!existing) {
        groupedResults.set(roleResult.roleId, {
          roleId: roleResult.roleId,
          roleName: roleResult.roleName,
          wasAlreadyAssigned: roleResult.wasAlreadyAssigned,
          fallbackMatchingCount: roleResult.ruleId ? undefined : roleResult.matchingCount,
          matchedRules: roleResult.ruleId ? [{
            ruleId: roleResult.ruleId,
            matchingCount: roleResult.matchingCount,
          }] : [],
        });
        return;
      }

      existing.wasAlreadyAssigned = existing.wasAlreadyAssigned && roleResult.wasAlreadyAssigned;
      if (
        !roleResult.ruleId &&
        typeof roleResult.matchingCount === 'number' &&
        typeof existing.fallbackMatchingCount !== 'number'
      ) {
        existing.fallbackMatchingCount = roleResult.matchingCount;
      }
      if (roleResult.ruleId && !existing.matchedRules.some(match => match.ruleId === roleResult.ruleId)) {
        existing.matchedRules.push({
          ruleId: roleResult.ruleId,
          matchingCount: roleResult.matchingCount,
        });
      }
    });

    return Array.from(groupedResults.values());
  }

  private getMatchedRulesForRole(
    role: { roleId: string; matchedRules: RuleMatchSummary[]; fallbackMatchingCount?: AssetCount },
    allRules: VerificationDisplayRule[]
  ): Array<{ rule: VerificationDisplayRule; matchingCount?: AssetCount }> {
    if (role.matchedRules.length > 0) {
      const rulesById = new Map(allRules.filter(rule => rule.role_id === role.roleId).map(rule => [rule.id.toString(), rule]));
      const matchedRules = role.matchedRules.flatMap(match => {
        const rule = rulesById.get(match.ruleId);
        return rule ? [{ rule, matchingCount: match.matchingCount }] : [];
      });

      if (matchedRules.length > 0) {
        return matchedRules;
      }
    }

    const fallbackRule = allRules.find(rule => rule.role_id === role.roleId);
    return fallbackRule ? [{ rule: fallbackRule, matchingCount: role.fallbackMatchingCount }] : [];
  }

  private formatRequirementGroupDisplay(
    role: { roleId: string; roleName: string; matchedRules: RuleMatchSummary[] },
    allRules: VerificationDisplayRule[],
    collectionNames: Record<string, CollectionDisplayName>,
    walletFamily?: WalletType
  ): string {
    const matchedRules = this.getMatchedRulesForRole(role, allRules);
    const combinedCollectionRequirement = this.formatCombinedCollectionRequirement(
      matchedRules,
      collectionNames,
      'holding'
    );
    if (combinedCollectionRequirement) {
      return this.formatRoleDisplay(role.roleName, [combinedCollectionRequirement]);
    }

    const requirements = Array.from(new Set(
      matchedRules
        .map(({ rule, matchingCount }) => this.formatRoleRequirement(
          rule,
          collectionNames,
          {
            style: this.isCollectionOnlyRule(rule) ? 'holding' : 'requirement',
            matchingCount,
            walletFamily,
          }
        ))
        .filter(requirement => requirement.length > 0)
    ));

    return this.formatRoleDisplay(role.roleName, requirements);
  }

  private groupRulesByRole(
    rules: Array<VerificationDisplayRule & { matchingCount?: AssetCount }>
  ): RoleRequirementGroup[] {
    const groupedRoles = new Map<string, RoleRequirementGroup>();

    rules.forEach(rule => {
      const existing = groupedRoles.get(rule.role_id);
      if (!existing) {
        groupedRoles.set(rule.role_id, {
          roleId: rule.role_id,
          roleName: '',
          matchedRules: [{
            ruleId: rule.id.toString(),
            matchingCount: rule.matchingCount,
          }],
        });
        return;
      }

      if (!existing.matchedRules.some(match => match.ruleId === rule.id.toString())) {
        existing.matchedRules.push({
          ruleId: rule.id.toString(),
          matchingCount: rule.matchingCount,
        });
      }
    });

    return Array.from(groupedRoles.values());
  }

  private formatCollectionReference(
    collectionLabel: string,
    quantity: number,
    style: 'requirement' | 'holding',
    options: {
      prefersDirectNoun: boolean;
      isMultiCollection: boolean;
      isCollectionOnly: boolean;
    }
  ): string {
    if (options.isMultiCollection) {
      const itemWord = quantity === 1 ? 'item' : 'items';
      return `${itemWord} from ${collectionLabel}`;
    }

    if (options.prefersDirectNoun) {
      return this.pluralizeCollectionLabel(collectionLabel, quantity);
    }

    if (options.isCollectionOnly) {
      const itemWord = style === 'holding'
        ? (quantity === 1 ? 'item' : 'items')
        : `item${quantity > 1 ? 's' : ''}`;
      return `${itemWord} from ${collectionLabel}`;
    }

    return this.pluralizeCollectionLabel(collectionLabel, quantity);
  }

  private pluralizeCollectionLabel(collectionLabel: string, quantity: number): string {
    if (quantity === 1) {
      return collectionLabel;
    }

    if (collectionLabel.trim().toLowerCase().endsWith('s')) {
      return collectionLabel;
    }

    const labelParts = collectionLabel.split(' ');
    const lastPartIndex = labelParts.length - 1;
    labelParts[lastPartIndex] = `${labelParts[lastPartIndex]}s`;
    return labelParts.join(' ');
  }

  private formatVerifiedRoleDisplay(
    role: GroupedVerificationRoleResult,
    allRules: VerificationDisplayRule[],
    collectionNames: Record<string, CollectionDisplayName>,
    walletFamily?: WalletType
  ): string {
    const matchedRules = this.getMatchedRulesForRole(role, allRules);
    const combinedCollectionRequirement = this.formatCombinedCollectionRequirement(
      matchedRules,
      collectionNames,
      'holding'
    );
    if (combinedCollectionRequirement) {
      return this.formatRoleDisplay(role.roleName, [combinedCollectionRequirement]);
    }

    const requirements = Array.from(new Set(
      matchedRules
        .map(({ rule, matchingCount }) => this.formatRoleRequirement(
          rule,
          collectionNames,
          {
            style: 'holding',
            matchingCount,
            walletFamily,
          }
        ))
        .filter(requirement => requirement.length > 0)
    ));

    return this.formatRoleDisplay(role.roleName, requirements);
  }

  private formatCombinedCollectionRequirement(
    matchedRules: Array<{ rule: VerificationDisplayRule; matchingCount?: AssetCount }>,
    collectionNames: Record<string, CollectionDisplayName>,
    style: 'requirement' | 'holding'
  ): string | null {
    if (
      matchedRules.length <= 1 ||
      !matchedRules.every(({ rule }) => !['nft', 'ordinal', 'erc20','solana_nft','solana_token','stamp','counterparty','tezos_nft'].includes(rule.asset_type ?? '') && this.isCollectionOnlyRule(rule))
    ) {
      return null;
    }

    const requiredCounts = Array.from(new Set(
      matchedRules.map(({ rule }) => rule.min_items || 1)
    ));
    if (requiredCounts.length !== 1) {
      return null;
    }

    const matchingCounts = matchedRules.map(({ matchingCount }) => matchingCount);
    if (matchingCounts.some(count => typeof count !== 'number')) {
      return null;
    }

    const collectionLabels = Array.from(new Set(
      matchedRules.flatMap(({ rule }) => this.getCollectionLabels(rule, collectionNames))
    ));
    if (collectionLabels.length <= 1) {
      return null;
    }

    const totalMatchingCount = matchingCounts.reduce<number>((sum, count) => sum + (count as number), 0);
    const requiredCount = requiredCounts[0];
    const combinedLabel = collectionLabels.join('\u00A0\u2228 ');

    return style === 'holding'
      ? `(${totalMatchingCount}/${requiredCount}) ${combinedLabel}`
      : `(${totalMatchingCount}/${requiredCount}) ${combinedLabel}`;
  }

  private isCollectionOnlyRule(
    rule: Pick<VerificationDisplayRule, 'slug' | 'attribute_key' | 'attribute_value' | 'trait_filter'>
  ): boolean {
    const hasAttributeCriteria =
      (!!singleTrait(rule).key && singleTrait(rule).key !== 'ALL') ||
      (!!singleTrait(rule).value && singleTrait(rule).value !== 'ALL');

    return !ruleTraits(rule) && !hasAttributeCriteria && this.parseRuleSlugs(rule.slug).length > 0;
  }

  private formatRoleDisplay(roleName: string, requirements: string[]): string {
    if (requirements.length === 0) {
      return `**${roleName}**`;
    }

    if (requirements.length === 1 && this.shouldInlineSingleRequirement(roleName, requirements[0])) {
      return `**${roleName}**: ${requirements[0]}`;
    }

    return `**${roleName}**:\n${requirements.map(requirement => ` ↳ ${requirement}`).join('\n')}`;
  }

  private shouldInlineSingleRequirement(roleName: string, requirement: string): boolean {
    const preferredInlineWidth = 88;
    return (
      !requirement.includes('\n') &&
      (
        requirement.includes('\u2228') ||
        `${roleName}: ${requirement}`.length <= preferredInlineWidth
      )
    );
  }
}
