import { WalletCheckService } from '@/services/wallet-check.service';
import { expandRuleRoles, ruleRoles } from '@/utils/rule-roles.util';
import { isBitcoinAddress } from '@/utils/wallet-address.util';
import { EnvironmentConfig } from '@/config/environment.config';
import { StampsOwnershipService } from '@/services/stamps-ownership.service';
import { CounterpartyOwnershipService } from '@/services/counterparty-ownership.service';
import { TezosOwnershipService } from '@/services/tezos-ownership.service';
import { SolanaOwnershipService } from '@/services/solana-ownership.service';
import { PrivacyService } from './privacy.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import { ChannelType, Guild, GuildMember, PermissionFlagsBits } from 'discord.js';
import { DiscordService } from '@/services/discord.service';
import { DbService } from '@/services/db.service';
import { DiscordMessageService } from '@/services/discord-message.service';
import { ServerSetupService } from '@/services/server-setup.service';
import { RuleEditService } from '@/services/rule-edit.service';
import { VerificationEngine } from '@/services/verification-engine.service';
import { DataService } from '@/services/data.service';
import { NftOwnershipService } from '@/services/nft-ownership.service';
import { OrdinalsOwnershipService } from '@/services/ordinals-ownership.service';
import { EthscriptionsOwnershipService } from '@/services/ethscriptions-ownership.service';
import { NftCollectionService } from '@/services/nft-collection.service';
import { NftMetadataService } from '@/services/nft-metadata.service';
import { getNftNetworkId } from '@/utils/nft-network.util';
import { normalizeCollectionSlug } from '@/utils/collection-input.util';
import { Erc20OwnershipService } from '@/services/erc20-ownership.service';
import { VerifierRole } from '@/models/verifier-role.interface';
import { ruleEditFields, ruleEditVersion } from '@/utils/rule-edit.util';
import { prepareRuleCriteria } from '@/services/rule-create.util';
import { normalizeRoleName } from '@/services/discord-commands/utils/role-management.util';
import { PortalSession } from './portal-auth.service';
import { normalizeBlockedWallet } from '@/services/wallet-block.service';
import { ruleTraits } from '@/utils/trait-filter.util';
import {
  PortalRuleDto,
  PortalEditDto,
  PortalSettingsDto,
  PortalMessageDto,
  PortalWalletBlockDto,
  PortalRoleActionDto,
  PortalWalletAuditDto,
  PortalSetupChannelsDto,
  PortalSetupRecoveryDto,
} from './portal.dto';

const snowflake = (s: string) => /^\d{17,22}$/.test(s || '');
export const portalRule = (rule: VerifierRole) => {
  const { ordinal_trait_snapshot, ...safe } = rule;
  const fields = ruleEditFields(rule);
  if (!rule.inscription_criteria && !['erc20','solana_token','stamp','counterparty'].includes(rule.asset_type ?? '')) {
    const first = fields.findIndex(f => ['attribute_key', 'attribute_value', 'trait_filter'].includes(f.key));
    const clean = fields.filter(f => !['attribute_key', 'attribute_value', 'trait_filter'].includes(f.key));
    clean.splice(first, 0, { key: 'trait_filter', label: 'Trait conditions', value: JSON.stringify(ruleTraits(rule)), maxLength: 20000 });
    fields.splice(0, fields.length, ...clean);
  }
  return {
    ...safe,
    trait_filter: ruleTraits(rule),
    version: ruleEditVersion(rule),
    fields,
  };
};
/** How long a complete member list is reused across wallet-audit pages. */
const AUDIT_MEMBER_LIST_MS = 60_000;

@Injectable()
export class PortalService {
  constructor(
    @Inject('SUPABASE_CLIENT') private readonly db: SupabaseClient,
    private readonly discord: DiscordService,
    private readonly rules: DbService,
    private readonly messages: DiscordMessageService,
    private readonly edits: RuleEditService,
    private readonly engine: VerificationEngine,
    private readonly data: DataService,
    private readonly nfts: NftOwnershipService,
    private readonly ordinals: OrdinalsOwnershipService,
    private readonly ethscriptions: EthscriptionsOwnershipService,
    private readonly tokens: Erc20OwnershipService,
    private readonly metadata: NftMetadataService,
    private readonly setup?: ServerSetupService,
    private readonly privacy?: PrivacyService,
    private readonly nftCollections?: NftCollectionService,
    private readonly solana?: SolanaOwnershipService,
    private readonly stamps?: StampsOwnershipService,
    private readonly walletChecks?: WalletCheckService,
    private readonly counterparty?: CounterpartyOwnershipService,
    private readonly tezos?: TezosOwnershipService,
  ) {}

  client() {
    const client = this.discord.getBotClient();
    if (!client)
      throw new ServiceUnavailableException(
        'Bouncer is reconnecting to Discord. Please try again shortly.',
      );
    return client;
  }
  private readonly accessReads = new Map<string, Promise<GuildMember>>();
  private requireSetup(): ServerSetupService {
    if (!this.setup) throw new ServiceUnavailableException('Setup assistance is unavailable.');
    return this.setup;
  }
  async readAccess(session: PortalSession, server: string, operation = 'admin_read'): Promise<Guild> {
    if (!this.privacy?.isOperator(session.user.id)) return this.access(session,server);
    if (!snowflake(server)) throw new BadRequestException('Invalid server ID.');
    const guild=this.client().guilds.cache.get(server);
    if (!guild) throw new NotFoundException('Bouncer is not installed in this server.');
    await this.privacy.audit(session.user.id,server,operation);
    return guild;
  }
  async access(session: PortalSession, server: string): Promise<Guild> {
    if (!snowflake(server)) throw new BadRequestException('Invalid server ID.');
    const guild = this.client().guilds.cache.get(server);
    if (!guild)
      throw new NotFoundException('Bouncer is not installed in this server.');
    let member;
    try {
      // A page load sends several requests at once. Calls that overlap share
      // one fresh Discord read; nothing is kept once it settles, so a later
      // call (including deliberate re-checks) always reads again.
      const key = `${guild.id}:${session.user.id}`;
      let fetching = this.accessReads.get(key);
      if (!fetching) {
        fetching = guild.members.fetch({ user: session.user.id, force: true });
        this.accessReads.set(key, fetching);
        const clear = () => { if (this.accessReads.get(key) === fetching) this.accessReads.delete(key); };
        fetching.then(clear, clear);
      }
      member = await fetching;
    } catch {
      throw new ForbiddenException(
        'Could not confirm your membership in this server.',
      );
    }
    if (
      guild.ownerId !== member.id &&
      !member.permissions.has(PermissionFlagsBits.Administrator)
    ) {
      throw new ForbiddenException(
        'You need Administrator permission to manage this server.',
      );
    }
    return guild;
  }
  servers(session: PortalSession) {
    const client = this.client();
    const operator = this.privacy?.isOperator(session.user.id) || false;
    const guilds = new Map(
      session.guilds
        .filter((g) => {
          try {
            return g.owner || (BigInt(g.permissions) & 8n) !== 0n;
          } catch {
            return false;
          }
        })
        .map((g) => [g.id, g]),
    );
    // Operator visibility extends the normal admin list, including install choices.
    if (operator) {
      for (const guild of client.guilds.cache.values()) {
        guilds.set(guild.id, {
          id: guild.id,
          name: guild.name,
          icon: guild.icon,
          owner: guild.ownerId === session.user.id,
          permissions: '8',
        });
      }
    }
    const id = client.user!.id;
    const invite = new URL('https://discord.com/oauth2/authorize');
    invite.search = new URLSearchParams({
      client_id: id,
      scope: 'bot applications.commands',
      permissions: '268520464',
      response_type: 'code',
      redirect_uri: `${process.env.BASE_URL?.replace(/\/$/, '')}/api/portal/auth/callback`,
    }).toString();
    // Installation does not request an OAuth code. Sign-in handles identity separately.
    invite.searchParams.delete('response_type');
    invite.searchParams.delete('redirect_uri');
    return {
      servers: [...guilds.values()].map((g) => ({
        id: g.id,
        name: g.name,
        icon: g.icon
          ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=64`
          : null,
        installed: client.guilds.cache.has(g.id),
        invite: `${invite}&guild_id=${g.id}&disable_guild_select=true`,
      })),
      invite: invite.toString(),
    };
  }
  async overview(session: PortalSession, server: string) {
    const guild = await this.readAccess(session, server, 'overview');
    const [channels, roles, rules, settings, actions] = await Promise.all([
      guild.channels.fetch(),
      guild.roles.fetch(),
      this.rules.getRoleMappings(server),
      this.settings(server),
      this.db
        .from('verifier_role_actions')
        .select('*')
        .eq('server_id', server)
        .order('trigger_role_id'),
    ]);
    this.dbError(actions.error);
    return {
      server: { id: guild.id, name: guild.name, icon: guild.iconURL() },
      rules: rules.map(rule => ({
        ...portalRule(rule),
        // Resolve display names without changing persisted rule definitions or edit versions.
        role_name: ruleRoles(rule).map(r => roles.get(r.id)?.name || r.name).join(', '),
        primary_role_name: roles.get(rule.role_id)?.name || rule.role_name || rule.role_id,
        additional_roles: (rule.additional_roles || []).map(r => ({ ...r, name: roles.get(r.id)?.name || r.name })),
      })),
      capabilities: { solana: EnvironmentConfig.SOLANA_ENABLED, solana_editions: EnvironmentConfig.SOLANA_ENABLED, tezos: EnvironmentConfig.TEZOS_ENABLED, multi_trait: true, operator: this.privacy?.isOperator(session.user.id) || false },
      privacy: this.privacy ? await this.privacy.server(server) : null,
      settings,
      role_actions: actions.data || [],
      channels: [...channels.values()]
        .filter((c) => c?.type === ChannelType.GuildText)
        .map((c) => ({ id: c.id, name: c.name })),
      audience_roles: [...roles.values()].filter(r=>r.id!==guild.id).sort((a,b)=>b.position-a.position).map(r=>({id:r.id,name:r.name})),
      roles: [...roles.values()]
        .filter((r) => r.id !== guild.id && !r.managed)
        .sort((a, b) => b.position - a.position)
        .map((r) => ({ id: r.id, name: r.name, manageable: r.editable })),
      diagnostics: this.diagnostics(guild, rules),
    };
  }
  private diagnostics(guild: Guild, rules: VerifierRole[]) {
    const issues: string[] = [];
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles))
      issues.push('Enable Manage Roles for Bouncer.');
    for (const rule of expandRuleRoles(rules)) {
      const role = guild.roles.cache.get(rule.role_id);
      const channel = guild.channels.cache.get(rule.channel_id);
      if (!role)
        issues.push(
          `Rule ${rule.id}: Discord role was deleted. Remove this rule and recreate it with an existing role.`,
        );
      else if (!role.editable)
        issues.push(
          `Rule ${rule.id}: move Bouncer above ${role.name} in the role hierarchy.`,
        );
      if (!channel || channel.type !== ChannelType.GuildText)
        issues.push(`Rule ${rule.id}: verification channel is missing.`);
      else if (
        !channel
          .permissionsFor(guild.members.me!)
          ?.has([
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.EmbedLinks,
          ])
      )
        issues.push(
          `Rule ${rule.id}: allow Bouncer to view, send messages, embed links, and read history in #${channel.name}.`,
        );
    }
    return [...new Set(issues)];
  }
  async suggestions(
    session: PortalSession,
    server: string,
    asset: string,
    field: string,
    slug: string,
    key: string,
    contract: string,
    network: string,
  ) {
    await this.readAccess(session, server, 'suggestions');
    if (
      !['ethscription', 'ordinal', 'nft'].includes(asset) ||
      !['slug', 'attribute_key', 'attribute_value'].includes(field) ||
      [slug, key, contract, network].some(
        (v) => typeof v !== 'string' || v.length > 4000,
      )
    )
      throw new BadRequestException('Invalid suggestions request.');
    slug = normalizeCollectionSlug(slug);
    let values: string[] = [];
    if (field === 'slug')
      values =
        asset === 'ordinal'
          ? await this.rules.getKnownOrdinalCollectionSlugs()
          : asset === 'ethscription'
            ? await this.data.getCatalogSlugs()
            : [];
    else if (field === 'attribute_value' && !key) return { values: [] };
    else if (asset === 'ordinal' && slug)
      values = await this.ordinals.suggestions(
        slug,
        field === 'attribute_value' ? key : undefined,
      );
    else if (asset === 'ethscription' && slug)
      values =
        field === 'attribute_key'
          ? await this.data.getAttributeKeys(slug)
          : await this.data.getAllAttributeValues(key, slug);
    else if (asset === 'nft' && /^0x[0-9a-fA-F]{40}$/.test(contract))
      values = await this.metadata.suggestions(
        {
          contract_address: contract.toLowerCase(),
          chain_id: getNftNetworkId(network || 'ethereum'),
        },
        field === 'attribute_value' ? key : undefined,
      );
    return { values: values.slice(0, 2000) };
  }
  async nftCollection(session: PortalSession, server: string, collection: string, network?: string, contract?: string) {
    await this.readAccess(session, server, 'nft_collection_lookup');
    if (!this.nftCollections) throw new ServiceUnavailableException('Collection lookup is unavailable.');
    const result = network !== undefined || contract !== undefined
      ? await this.nftCollections.collectionTokens(collection, network ?? '', contract ?? '')
      : await this.nftCollections.lookup(collection);
    await this.readAccess(session, server, 'nft_collection_lookup');
    return result;
  }
  async settings(server: string) {
    const { data, error } = await this.db
      .from('verifier_server_settings')
      .select('admin_channel_id,verification_channel_id,background_checks_enabled,log_channel_id,log_events')
      .eq('server_id', server)
      .maybeSingle();
    this.dbError(error);
    return (
      data || { verification_channel_id: null, background_checks_enabled: true }
    );
  }
  private async channel(guild: Guild, id: string) {
    const channel = await guild.channels.fetch(id).catch(() => null);
    if (
      !channel ||
      channel.type !== ChannelType.GuildText ||
      channel.guild.id !== guild.id
    )
      throw new BadRequestException('Choose a text channel in this server.');
    return channel;
  }
  async saveSettings(
    session: PortalSession,
    server: string,
    input: PortalSettingsDto,
  ) {
    const guild = await this.access(session, server);
    if (input.verification_channel_id)
      await this.channel(guild, input.verification_channel_id);
    if (input.log_channel_id) {
      const channel = await this.channel(guild, input.log_channel_id);
      const bot = await guild.members.fetchMe();
      if (!channel.permissionsFor(bot)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]))
        throw new BadRequestException('Bouncer needs View Channel and Send Messages in the log channel.');
    }
    const { error } = await this.db.from('verifier_server_settings').upsert({
      server_id: server,
      ...(input.log_channel_id !== undefined ? { log_channel_id: input.log_channel_id } : {}),
      ...(input.log_events !== undefined ? { log_events: input.log_events } : {}),
      background_checks_enabled: input.background_checks_enabled,
      verification_channel_id: input.verification_channel_id ?? null,
      updated_by: session.user.id,
      updated_at: new Date().toISOString(),
    });
    this.dbError(error);
    return this.settings(server);
  }
  async message(
    session: PortalSession,
    server: string,
    input: PortalMessageDto,
  ) {
    const guild = await this.access(session, server);
    const channel = await this.channel(guild, input.channel_id);
    if (!(await this.rules.getRulesByChannel(server, channel.id)).length)
      throw new BadRequestException('Add a rule for this channel first.');
    const existing =
      input.action === 'new'
        ? null
        : await this.messages.getExistingVerificationMessage(channel);
    const id =
      input.action === 'refresh'
        ? existing
          ? await this.messages.refreshVerificationMessage(channel)
          : null
        : existing?.id ||
          (await this.messages.createVerificationMessage(channel));
    if (!id)
      throw new BadRequestException(
        'No message found. Choose Recover missing to create one.',
      );
    return {
      url: `https://discord.com/channels/${server}/${channel.id}/${id}`,
    };
  }
  async checkSetup(session: PortalSession, server: string) {
    const setup = this.requireSetup();
    const report = await setup.check(await this.access(session, server));
    await this.access(session, server);
    return report;
  }
  async setupChannels(session: PortalSession, server: string, input: PortalSetupChannelsDto) {
    return this.requireSetup().previewChannels(await this.access(session, server), session.user.id, input);
  }
  async setupRecovery(session: PortalSession, server: string, input: PortalSetupRecoveryDto) {
    return this.requireSetup().previewRecovery(await this.access(session, server), session.user.id, input.channel_id, input.request_id);
  }
  async setupRequest(session: PortalSession, server: string, request: string, apply = false) {
    if (!/^[a-f0-9-]{36}$/i.test(request)) throw new BadRequestException('Invalid setup request.');
    const guild = await this.access(session, server);
    return apply ? this.requireSetup().apply(guild, session.user.id, request, () => this.access(session, server))
      : this.requireSetup().get(server, session.user.id, request);
  }
  async create(session: PortalSession, server: string, input: PortalRuleDto) {
    let guild = await this.access(session, server);
    const previous = await this.replay(session, server, input.request_id);
    if (previous) return previous;
    const prepared = await prepareRuleCriteria(input, {
      data: this.data,
      nfts: this.nfts,
      ordinals: this.ordinals,
      ethscriptions: this.ethscriptions,
      tokens: this.tokens,
      solana: this.solana,
      stamps: this.stamps,
      counterparty: this.counterparty,
      tezos: this.tezos,
    });
    // Provider preparation can be slow. Recheck the actor before changing Discord or the database.
    guild = await this.access(session, server);
    const channel = await this.channel(guild, input.channel_id);
    const role = await this.targetRole(
      guild,
      input.role_id,
      input.role_name,
      session.user.id,
    );
    const candidate = {
      server_id: server,
      server_name: guild.name,
      channel_id: channel.id,
      channel_name: channel.name,
      role_id: role.id,
      role_name: role.name,
      additional_roles: await this.additionalRoles(guild, role.id, input.additional_roles, session.user.id),
      slug: prepared.slug,

      trait_filter: ruleTraits({...prepared.assetFields,attribute_key:prepared.attributeKey,attribute_value:prepared.attributeValue}),
      min_items: prepared.minItems,
      chain_id: 1,
      ...prepared.assetFields,
    } as VerifierRole;
    if (
      this.edits.duplicates(candidate, await this.rules.getRoleMappings(server))
        .exact
    )
      throw new ConflictException('This exact rule already exists.');
    const action = await this.mutate(session, server, input.request_id, null, candidate);
    return { ...action, message: await this.ensureVerificationMessage(guild, channel.id) };
  }
  /**
   * Like `/setup add-rule`: a new rule's channel gets a verification message if it
   * has none. The rule is already saved, so a Discord failure is reported, not thrown.
   */
  private async ensureVerificationMessage(guild: Guild, channelId: string) {
    try {
      const channel = await this.channel(guild, channelId);
      if (await this.messages.getExistingVerificationMessage(channel)) return { posted: false };
      const id = await this.messages.createVerificationMessage(channel);
      return { posted: true, url: `https://discord.com/channels/${guild.id}/${channel.id}/${id}` };
    } catch (error: any) {
      Logger.warn(`Could not post a verification message in channel ${channelId}: ${error?.message}`, 'PortalService');
      return { posted: false, error: 'Bouncer could not post the verification message. Check that it can view the channel, send messages and embed links, then choose Recover missing under Verification message.' };
    }
  }
  async edit(
    session: PortalSession,
    server: string,
    id: string,
    input: PortalEditDto,
  ) {
    await this.access(session, server);
    const replay = await this.replay(session, server, input.request_id);
    if (replay) return replay;
    if (
      !input.inputs ||
      Object.keys(input.inputs).length > 8 ||
      Object.entries(input.inputs).some(
        ([key, v]) => typeof v !== 'string' || v.length > (key === 'trait_filter' ? 20000 : 8000),
      )
    )
      throw new BadRequestException('Invalid rule fields.');
    const before = await this.rule(server, id, input.version);
    const fields = ruleEditFields(before);
    const sameCriteria = [fields, portalRule(before).fields].some(set =>
      set.every(field => input.inputs[field.key] === field.value) && Object.keys(input.inputs).every(key => set.some(field => field.key === key)));
    const after = sameCriteria
      ? { ...before }
      : await this.edits.prepare(before, input.inputs);
    const guild = await this.access(session, server);
    if (input.role_id !== undefined || input.role_name !== undefined) {
      const role = await this.targetRole(
        guild,
        input.role_id,
        input.role_name,
        session.user.id,
      );
      after.role_id = role.id;
      after.role_name = role.name;
    }
    if (input.additional_roles !== undefined) after.additional_roles = await this.additionalRoles(guild, after.role_id, input.additional_roles, session.user.id);
    if (
      this.edits.duplicates(after, await this.rules.getRoleMappings(server))
        .exact
    )
      throw new ConflictException('This exact rule already exists.');
    if (ruleEditVersion(before) === ruleEditVersion(after))
      throw new BadRequestException('No rule requirements changed.');
    return this.mutate(session, server, input.request_id, before, after);
  }

  async duplicate(session: PortalSession, server: string, id: string, input: PortalEditDto) {
    await this.access(session, server);
    const replay = await this.replay(session, server, input.request_id);
    if (replay) return replay;
    const source = await this.rule(server, id, input.version);
    if (!input.inputs || Object.keys(input.inputs).length > 8 || Object.entries(input.inputs).some(([key,v]) =>
      typeof v !== 'string' || v.length > (key === 'trait_filter' ? 20000 : 8000))) throw new BadRequestException('Invalid rule fields.');
    const fields = portalRule(source).fields;
    const unchanged = fields.every(f => input.inputs[f.key] === f.value) && Object.keys(input.inputs).every(k => fields.some(f => f.key === k));
    const candidate = unchanged ? { ...source } : await this.edits.prepare(source, input.inputs);
    const guild = await this.access(session, server);
    const role = await this.targetRole(guild, input.role_id, input.role_name, session.user.id);
    candidate.role_id = role.id; candidate.role_name = role.name;
    candidate.additional_roles = await this.additionalRoles(guild, role.id, input.additional_roles, session.user.id);
    delete (candidate as { id?: unknown }).id;
    if (this.edits.duplicates(candidate, await this.rules.getRoleMappings(server)).exact) throw new ConflictException('This exact rule already exists.');
    // Copy only rule fields; no assignment history or role-action policies.
    const action = await this.mutate(session, server, input.request_id, null, candidate);
    return { ...action, message: await this.ensureVerificationMessage(guild, candidate.channel_id) };
  }
  private async additionalRoles(guild: Guild, primary: string, inputs: {id?:string;name?:string}[] = [], actor: string) {
    if (!Array.isArray(inputs) || inputs.length > 19) throw new BadRequestException('A rule can grant up to 20 roles.');
    const result: {id:string;name:string}[] = []; const seen = new Set([primary]);
    for (const input of inputs) {
      const role = await this.targetRole(guild, input.id, input.id ? undefined : input.name, actor);
      if (seen.has(role.id)) throw new BadRequestException('Choose each role only once.');
      seen.add(role.id); result.push({id:role.id,name:role.name});
    }
    return result;
  }
  private async targetRole(
    guild: Guild,
    roleId: string | undefined,
    roleName: string | undefined,
    actor: string,
  ) {
    if (!!roleId === !!roleName?.trim())
      throw new BadRequestException('Choose a role or enter a new role name.');
    await guild.roles.fetch();
    const name = normalizeRoleName(roleName?.trim() || '');
    let role = roleId
      ? guild.roles.cache.get(roleId)
      : guild.roles.cache.find(
          (candidate) => candidate.name.toLowerCase() === name.toLowerCase(),
        );
    if (roleId && !role)
      throw new BadRequestException(
        'This role no longer exists. Choose another role.',
      );
    if (!role) {
      if (!name || name.length > 100)
        throw new BadRequestException('Enter a role name of 1–100 characters.');
      role = await guild.roles.create({
        name,
        color: 'Blue',
        reason: `Bouncer dashboard: ${actor}`,
      });
    }
    if (!role.editable || role.managed || role.id === guild.id)
      throw new BadRequestException(
        'Bouncer must be above the selected role and have Manage Roles.',
      );
    return role;
  }
  async remove(
    session: PortalSession,
    server: string,
    id: string,
    version: string,
    request: string,
  ) {
    await this.access(session, server);
    const replay = await this.replay(session, server, request);
    if (replay) return replay;
    return this.mutate(
      session,
      server,
      request,
      await this.rule(server, id, version),
      null,
    );
  }
  async reverse(
    session: PortalSession,
    server: string,
    id: string,
    request: string,
  ) {
    const guild = await this.access(session, server);
    const replay = await this.replay(session, server, request);
    if (replay) return replay;
    const { data, error } = await this.db
      .from('verifier_portal_actions')
      .select('*')
      .eq('server_id', server)
      .eq('id', id)
      .maybeSingle();
    this.dbError(error);
    if (!data) throw new NotFoundException('Action not found.');
    if (!['create', 'edit', 'delete', 'reverse'].includes(data.kind))
      throw new BadRequestException('This action cannot be reversed.');
    if (data.before_rule) {
      for (const role of ruleRoles(data.before_rule)) await this.targetRole(guild, role.id, undefined, session.user.id);
    }
    return this.mutate(
      session,
      server,
      request,
      data.after_rule,
      data.before_rule,
      id,
    );
  }
  private async rule(server: string, id: string, version: string) {
    if (!/^\d+$/.test(id)) throw new BadRequestException('Invalid rule ID.');
    const rule = await this.rules.getRuleForServer(id, server);
    if (!rule) throw new NotFoundException('Rule not found.');
    if (ruleEditVersion(rule) !== version)
      throw new ConflictException(
        'This rule changed. Reload it before saving.',
      );
    return rule;
  }
  private async replay(
    session: PortalSession,
    server: string,
    request: string,
  ) {
    const { data, error } = await this.db
      .from('verifier_portal_actions')
      .select('*')
      .eq('request_id', request)
      .maybeSingle();
    this.dbError(error);
    if (
      data &&
      (data.server_id !== server || data.actor_id !== session.user.id)
    )
      throw new ConflictException('Request conflict.');
    if (data && !['create', 'edit', 'delete', 'reverse'].includes(data.kind))
      throw new ConflictException('Request conflict.');
    return data ? this.actionWithRechecks(data) : null;
  }
  private async mutate(
    session: PortalSession,
    server: string,
    request: string,
    before: any,
    after: any,
    reverts: string | null = null,
  ) {
    const { data, error } = await this.db.rpc('verifier_portal_mutate_rule', {
      p_server: server,
      p_actor: session.user.id,
      p_request: request,
      p_before: before,
      p_after: after,
      p_reverts: reverts,
    });
    if (error?.code === '40001' || error?.code === '23505')
      throw new ConflictException(
        'This rule or action already changed. Reload before trying again.',
      );
    this.dbError(error);
    return this.actionWithRechecks(data);
  }
  private async actionWithRechecks(action: any) {
    const queued = await this.db.from('verifier_reconciliation_jobs').select('id', { count: 'exact', head: true }).eq('action_id', action.id).eq('server_id', action.server_id);
    this.dbError(queued.error);
    return { ...this.safeAction(action), rechecks_queued: queued.count };
  }
  private safeAction(a: any) {
    if (['setup_channels', 'setup_recover'].includes(a.kind))
      return { id: a.id, kind: a.kind, created_at: a.created_at, actor_id: a.actor_id,
        setup: a.after_rule, before_rule: null, after_rule: null, reverts: null };
    if (['role_action_set', 'role_action_delete'].includes(a.kind))
      return {
        id: a.id,
        kind: a.kind,
        created_at: a.created_at,
        actor_id: a.actor_id,
        role_action: a.after_rule || a.before_rule,
        before_rule: null,
        after_rule: null,
        reverts: null,
      };
    if (['wallet_block', 'wallet_unblock'].includes(a.kind))
      return {
        id: a.id,
        kind: a.kind,
        created_at: a.created_at,
        actor_id: a.actor_id,
        wallet: a.after_rule || a.before_rule,
        before_rule: null,
        after_rule: null,
        reverts: null,
      };
    return {
      id: a.id,
      kind: a.kind,
      created_at: a.created_at,
      actor_id: a.actor_id,
      before_rule: a.before_rule ? portalRule(a.before_rule) : null,
      after_rule: a.after_rule ? portalRule(a.after_rule) : null,
      reverts: a.reverts,
    };
  }
  async activity(
    session: PortalSession,
    server: string,
    page: number,
    kind: string,
    sort: 'asc' | 'desc' = 'desc',
    limit = 20,
  ) {
    await this.readAccess(session, server, 'activity');
    const table =
      kind === 'changes'
        ? 'verifier_portal_actions'
        : kind === 'jobs'
          ? 'verifier_reconciliation_jobs'
          : 'verifier_user_roles';
    const fields =
      kind === 'changes'
        ? '*'
        : kind === 'jobs'
          ? 'id,server_id,role_id,user_id,role_action_role_id,status,attempts,result,created_at,updated_at'
          : 'id,user_id,user_name,role_id,role_name,status,verified_at,last_checked,updated_at';
    const { data, error, count } = await this.db
      .from(table)
      .select(fields, { count: 'exact' })
      .eq('server_id', server)
      .order(kind === 'changes' ? 'created_at' : 'updated_at', {
        ascending: sort === 'asc',
      })
      .order('id', { ascending: sort === 'asc' })
      .range((page - 1) * limit, page * limit - 1);
    this.dbError(error);
    let items: any[] = data || [];
    if (kind === 'changes') {
      const ids = items.map((a) => a.id);
      const reversed = ids.length
        ? await this.db
            .from('verifier_portal_actions')
            .select('reverts')
            .in('reverts', ids)
        : { data: [], error: null };
      this.dbError(reversed.error);
      const used = new Set((reversed.data ?? []).map((a) => a.reverts));
      items = items.map((a) => ({
        ...this.safeAction(a),
        reversible:
          ['create', 'edit', 'delete', 'reverse'].includes(a.kind) &&
          !used.has(a.id),
      }));
    }
    return {
      items: kind === 'jobs' && !this.privacy?.isOperator(session.user.id) ? items.map(({ result, ...row }) => ({...row,result:null})) : items,
      total: count || 0,
      page,
      pages: Math.max(1, Math.ceil((count || 0) / limit)),
      page_size: limit,
    };
  }
  private memberQuery(input: string): string {
    if (typeof input !== 'string' || input.trim().length > 100)
      throw new BadRequestException(
        'Enter a username, Discord user ID or full wallet address.',
      );
    return input
      .trim()
      .replace(/^<@!?(\d{17,22})>$/, '$1')
      .replace(/^@/, '')
      .normalize('NFC')
      .toLowerCase();
  }

  private memberNames(member: any): string[] {
    return [member.user.username, member.user.globalName, member.nickname]
      .filter(Boolean)
      .map((name) => name.normalize('NFC').toLowerCase());
  }

  private walletMemberQuery(input: string): boolean {
    // Full addresses are longer than Discord usernames/nicknames. Preserve
    // ordinary name lookup for members such as "0xcollector".
    const value = input.trim();
    if (isBitcoinAddress(value)) return true;
    if (value.length >= 42 && /^(0x|bc1)/i.test(value)) return true;
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) {
      try { return normalizeBlockedWallet(value) === value; } catch { return false; }
    }
    return false;
  }

  private async walletMembers(guild: Guild, input: string, session: PortalSession) {
    let address: string;
    try {
      address = normalizeBlockedWallet(input);
    } catch (error) {
      throw new BadRequestException(error.message);
    }
    let ids = new Map<string, 'current' | 'history'>();
    if (!this.privacy) throw new ServiceUnavailableException('Privacy controls are unavailable.');
    if (!this.privacy.isOperator(session.user.id)) {
      for (const row of await this.privacy.walletMatches(guild.id,address)) ids.set(row.user_id,row.wallet_match);
    } else {
    const current = await this.db
      .from('user_wallets')
      .select('user_id')
      .eq('address', address);
    this.dbError(current.error || (!Array.isArray(current.data) ? {} : null));
    ids = new Map<string, 'current' | 'history'>(
      current.data!.map((row) => [row.user_id, 'current']),
    );
    for (let offset = 0; ; offset += 1000) {
      const history = await this.db
        .from('verifier_member_actions')
        .select('id,user_id')
        .eq('address', address)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(offset, offset + 999);
      this.dbError(history.error || (!Array.isArray(history.data) ? {} : null));
      // dbError above throws unless data is an array.
      for (const row of history.data!)
        if (!ids.has(row.user_id)) ids.set(row.user_id, 'history');
      if (history.data!.length < 1000) break;
    }
    }
    const matches: { member: any; wallet_match: 'current' | 'history' }[] = [];
    for (const [id, wallet_match] of ids) {
      try {
        const member = await guild.members.fetch({ user: id, force: true });
        matches.push({ member, wallet_match });
      } catch (error) {
        if (error?.code === 10007) continue;
        throw new ServiceUnavailableException(
          'Could not confirm wallet matches in this server. Please try again.',
        );
      }
    }
    return matches;
  }

  private memberSuggestion(member: any, wallet_match?: 'current' | 'history') {
    return {
      id: member.id,
      name: member.displayName,
      username: member.user.username,
      avatar: member.displayAvatarURL({ size: 64 }),
      ...(wallet_match ? { wallet_match } : {}),
    };
  }

  async memberSuggestions(
    session: PortalSession,
    server: string,
    query: string,
  ) {
    const guild = await this.readAccess(session, server, 'memberSuggestions');
    const text = this.memberQuery(query);
    if (text.length < 2) return { members: [] };
    if (this.walletMemberQuery(query)) {
      // Validate the original casing: lowercasing first would incorrectly
      // accept mixed-case Bitcoin encodings. Incomplete typing has no matches.
      try {
        normalizeBlockedWallet(query);
      } catch {
        return { members: [] };
      }
      const matches = await this.walletMembers(guild, query, session);
      return {
        members: matches.map(({ member, wallet_match }) =>
          this.memberSuggestion(member, wallet_match),
        ),
      };
    }
    let members;
    try {
      if (snowflake(text))
        members = [await guild.members.fetch({ user: text, force: true })];
      else
        members = [
          ...(
            await guild.members.search({ query: text, limit: 25, cache: false })
          ).values(),
        ];
    } catch (error) {
      if (error?.code === 10007) return { members: [] };
      throw new ServiceUnavailableException(
        'Member search is temporarily unavailable. You can still enter a Discord user ID.',
      );
    }
    return {
      members: members.map((member) => this.memberSuggestion(member)),
    };
  }

  private async resolveMember(guild: Guild, input: string, session: PortalSession) {
    const text = this.memberQuery(input);
    if (this.walletMemberQuery(input)) {
      const matches = await this.walletMembers(guild, input, session);
      if (!matches.length)
        throw new NotFoundException(
          'No current server member has this wallet in their saved history.',
        );
      if (matches.length > 1)
        throw new BadRequestException(
          'This wallet matches several server members. Choose a member from the suggestions.',
        );
      return matches[0].member;
    }
    let id = text;
    if (!snowflake(id)) {
      if (text.length < 2)
        throw new BadRequestException(
          'Enter at least two characters or a Discord user ID.',
        );
      let results;
      try {
        results = await guild.members.search({
          query: text,
          limit: 100,
          cache: false,
        });
      } catch {
        throw new ServiceUnavailableException(
          'Member search is temporarily unavailable. Try their Discord user ID.',
        );
      }
      const exact = [...results.values()].filter((member) =>
        this.memberNames(member).includes(text),
      );
      if (exact.length > 1)
        throw new BadRequestException(
          'Several members use that name. Choose a member from the suggestions.',
        );
      if (exact.length !== 1)
        throw new NotFoundException(
          'No exact name match. Choose a suggestion or enter their Discord user ID.',
        );
      id = exact[0].id;
    }
    try {
      return await guild.members.fetch({ user: id, force: true });
    } catch (error) {
      if (error?.code === 10007)
        throw new NotFoundException('This member is not in this server.');
      throw new ServiceUnavailableException(
        'Could not confirm this member’s current membership. Please try again.',
      );
    }
  }

  async member(
    session: PortalSession,
    server: string,
    id: string,
    check: boolean,
  ) {
    const guild = await this.readAccess(session, server, 'member');
    const member = await this.resolveMember(guild, id, session);
    id = member.id;
    const assignments = await this.rules.getEarnedRoleAssignments({
      userId: id,
      serverId: server,
    });
    if (!this.privacy) throw new ServiceUnavailableException('Privacy controls are unavailable.');
    const operator=this.privacy.isOperator(session.user.id);
    const policy=operator ? null : await this.privacy.policy(server,id);
    const { data: savedWallets, error } = await this.db
      .from('user_wallets')
      .select('address,wallet_type,last_verified_at')
      .eq('user_id', id);
    this.dbError(error);
    const communityRows = operator ? [] : await this.privacy.walletCommunities(id, server);
    const communityWallets = new Map(communityRows.map(row => [row.address, row]));
    const wallets=(savedWallets || []).filter(w=>operator ||
      (this.privacy!.communityAllows(communityWallets.get(w.address)) &&
       this.privacy!.visible(policy!.share_since,communityWallets.get(w.address)!.shared_at)));
    const removedRows = await this.removedWallets(
      id,
      new Set((wallets || []).map((wallet) => wallet.address)),
    );
    const removedWallets=removedRows.filter(w=>operator || (this.privacy!.communityAllows(communityWallets.get(w.address),w.removed_at) && this.privacy!.visible(policy!.share_since,w.removed_at))).map(w=>({...w,last_verified_at:operator || this.privacy!.visible(policy!.share_since,w.last_verified_at)?w.last_verified_at:null}));
    const restrictions = new Map<string, any>();
    const addresses = [
      ...new Set(
        [...(wallets || []), ...removedWallets].map((wallet) => wallet.address),
      ),
    ];
    for (let offset = 0; offset < addresses.length; offset += 100) {
      const { data, error } = await this.db
        .from('verifier_wallet_blocks')
        .select('address,reason,blocked_at')
        .eq('server_id', server)
        .in('address', addresses.slice(offset, offset + 100));
      this.dbError(error);
      for (const block of data || []) restrictions.set(block.address, block);
    }
    const withRestriction = (wallet: any) => ({
      ...wallet,
      blocked: restrictions.has(wallet.address),
      block: restrictions.get(wallet.address) || null,
    });
    const roles: any[] = [];
    const serverRules = check ? await this.rules.getRoleMappings(server) : [];
    const context = {
      checks: new Map(),
      ordinalNeedsNumbers: serverRules.some(
        (rule) =>
          rule.asset_type === 'ordinal' &&
          rule.inscription_criteria?.kind === 'numbers' && !rule.inscription_criteria.collection_slug,
      ),
    };
    for (const roleId of [...new Set(assignments.map((a) => a.role_id))]) {
      const records = assignments.filter((a) => a.role_id === roleId);
      const eligibility = check
        ? await this.engine.evaluateRole(id, server, roleId, context)
        : null;
      roles.push({
        id: roleId,
        name:
          guild.roles.cache.get(roleId)?.name || records[0].role_name || roleId,
        held: member.roles.cache.has(roleId),
        status: eligibility?.status || 'not_checked',
        last_checked: records[0].last_checked,
        reason:
          eligibility?.status === 'unavailable'
            ? 'Provider unavailable; existing roles are retained.'
            : undefined,
      });
    }
    if(check)await this.engine.finishWalletChecks?.(context);
    const checking = wallets.length ? await this.walletChecks?.statuses(id,server,wallets.map(wallet=>wallet.address)) || [] : [];
    return {
      id,
      name: member.displayName,
      username: member.user.username,
      avatar: member.displayAvatarURL(),
      wallets_private: !operator && (!policy!.share_since || !wallets.length),
      // Why an admin sees no wallets. Only wallets verified in this community count, so
      // wallets saved through other communities stay undisclosed.
      wallet_privacy: wallets.length ? null
        : !(savedWallets || []).some(w => operator || (communityWallets.has(w.address) && !communityWallets.get(w.address)!.removed_at)) ? 'none'
        : operator ? null : !policy!.sharing_enabled ? 'sharing_off' : !policy!.has_current_choice ? 'unchosen' : 'private',
      wallets: (wallets || []).map(wallet=>({...withRestriction(wallet),checking:checking.filter(state=>state.address===wallet.address)})),
      removed_wallets: removedWallets.map(withRestriction),
      ...(operator ? { blocked_attempts: await this.blockedAttempts(server, id) } : {}),
      roles,
    };
  }
  private async blockedAttempts(server: string, user: string) {
    const { data, error, count } = await this.db
      .from('verifier_blocked_verification_attempts')
      .select('id,address,wallet_type,source,chain_id,outcome,created_at', { count: 'exact' })
      .eq('server_id', server).eq('user_id', user)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false }).order('id', { ascending: false })
      .limit(25);
    this.dbError(error);
    return { items: data || [], total: count || 0 };
  }

  async walletBlock(
    session: PortalSession,
    server: string,
    id: string,
    dto: PortalWalletBlockDto,
  ) {
    await this.access(session, server);
    const member = await this.member(session, server, id, false);
    let address: string;
    try {
      address = normalizeBlockedWallet(dto.address);
    } catch (error) {
      throw new BadRequestException(error.message);
    }
    if (
      ![...member.wallets, ...member.removed_wallets].some(
        (wallet) => wallet.address === address,
      )
    )
      throw new BadRequestException(
        'This wallet is not in the selected member’s saved history.',
      );
    const { data, error } = await this.db.rpc('verifier_portal_wallet_block', {
      p_server: server,
      p_actor: session.user.id,
      p_address: address,
      p_blocked: dto.blocked,
      p_reason: dto.reason?.trim() || null,
      p_request: dto.request_id,
    });
    if (error)
      throw new ConflictException(
        'Could not update this wallet restriction. Refresh the member and try again.',
      );
    return data;
  }
  async roleAction(
    session: PortalSession,
    server: string,
    dto: PortalRoleActionDto,
  ) {
    const guild = await this.access(session, server);
    const roles = await guild.roles.fetch();
    if (
      dto.remove_role_ids != null &&
      !guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)
    )
      throw new BadRequestException(
        'Bouncer needs Manage Roles to configure role actions.',
      );
    for (const id of dto.remove_role_ids == null
      ? []
      : [dto.trigger_role_id, ...dto.remove_role_ids]) {
      const role = roles.get(id);
      if (!role || role.id === server || role.managed || !role.editable)
        throw new BadRequestException(
          'Choose existing roles below Bouncer in this server.',
        );
    }
    if (dto.remove_role_ids?.includes(dto.trigger_role_id))
      throw new BadRequestException('A role cannot remove itself.');
    const { data, error } = await this.db.rpc('verifier_portal_role_action', {
      p_server: server,
      p_actor: session.user.id,
      p_trigger: dto.trigger_role_id,
      p_remove: dto.remove_role_ids ?? null,
      p_expected: dto.version || null,
      p_request: dto.request_id,
      p_restore: dto.remove_role_ids == null ? null : dto.restore_on_loss ?? null,
    });
    if (error?.message?.includes('cycle'))
      throw new BadRequestException('Role actions cannot form a cycle.');
    if (error)
      throw new ConflictException(
        'Could not save this role action. Refresh the server and try again.',
      );
    return data;
  }
  async walletAudit(
    session: PortalSession,
    server: string,
    dto: PortalWalletAuditDto,
  ) {
    const guild = await this.readAccess(session, server, 'walletAudit');
    const target = dto.member_id
      ? await this.resolveMember(guild, dto.member_id, session)
      : null;
    if (dto.after) {
      try {
        normalizeBlockedWallet(dto.after);
      } catch {
        throw new BadRequestException('Invalid audit cursor.');
      }
    }
    if (dto.address) {
      try {
        normalizeBlockedWallet(dto.address);
      } catch {
        throw new BadRequestException('Invalid wallet address.');
      }
    }
    if (dto.account_after && !dto.address)
      throw new BadRequestException(
        'Choose a wallet before paging its accounts.',
      );
    let listed: { members: Map<string, any>; readAt: number };
    try {
      listed = await this.auditMembers(guild);
    } catch {
      throw new ServiceUnavailableException(
        'Could not read the complete server member list. Check Bouncer’s Server Members access in Discord and try again. No partial audit was returned.',
      );
    }
    const members = listed.members;
    const { data, error } = await this.db.rpc('verifier_portal_wallet_audit', {
      p_server: server,
      p_operator: this.privacy?.isOperator(session.user.id) || false,
      p_users: [...members.keys()],
      p_member: dto.member_id || null,
      p_after: dto.after || null,
      p_limit: 20,
      p_address: dto.address || null,
      p_account_after: dto.account_after || null,
    });
    this.dbError(error);
    for (const item of data.items)
      for (const account of item.accounts) {
        const live = members.get(account.user_id);
        account.name = live?.displayName || account.name || account.user_id;
        account.in_server = !!live;
      }
    return {
      ...data,
      member_id: dto.member_id || null,
      member_name: target?.displayName || null,
      // Names and in-server status come from the member list, which is
      // reused for up to a minute while an administrator pages through results.
      checked_at: new Date(listed.readAt).toISOString(),
    };
  }
  private readonly auditMemberReads = new Map<string, Promise<{ members: Map<string, any>; readAt: number }>>();
  /** The complete member list, shared by audit pages requested within a minute. */
  private auditMembers(guild: Guild): Promise<{ members: Map<string, any>; readAt: number }> {
    const cached = this.auditMemberReads.get(guild.id);
    if (cached) return cached;
    const read = this.listAllMembers(guild).then(members => ({ members, readAt: Date.now() }));
    this.auditMemberReads.set(guild.id, read);
    const clear = () => { if (this.auditMemberReads.get(guild.id) === read) this.auditMemberReads.delete(guild.id); };
    // A failed or partial read is dropped at once; a complete one expires.
    read.then(() => setTimeout(clear, AUDIT_MEMBER_LIST_MS).unref?.(), clear);
    return read;
  }
  // REST pagination works without enabling a new gateway subscription. If
  // Discord denies the member list, fail rather than report a partial audit.
  private async listAllMembers(guild: Guild): Promise<Map<string, any>> {
    const members = new Map<string, any>();
    let after: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= 100) throw new Error('Member list limit');
      const batch = await guild.members.list({
        limit: 1000,
        ...(after ? { after } : {}),
      });
      const ids = [...batch.keys()];
      if (ids.some((id) => members.has(id)))
        throw new Error('Repeated member page');
      for (const [id, member] of batch) members.set(id, member);
      if (batch.size < 1000) return members;
      const next = ids
        .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
        .at(-1);
      if (next === after) throw new Error('Member page did not advance');
      after = next;
    }
  }
  private async removedWallets(userId: string, current: Set<string>) {
    const removed = new Map<string, any>();
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await this.db
        .from('verifier_member_actions')
        .select('id,address,wallet_type,kind,created_at,last_proven_at')
        .eq('user_id', userId)
        .in('kind', ['wallet_remove', 'wallet_transfer_out'])
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(offset, offset + 999);
      this.dbError(error);
      for (const row of data || [])
        if (!current.has(row.address) && !removed.has(row.address))
          removed.set(row.address, {
            address: row.address,
            wallet_type: row.wallet_type,
            last_verified_at: row.last_proven_at,
            removed_at: row.created_at,
            transferred: row.kind === 'wallet_transfer_out',
          });
      if (!data || data.length < 1000) break;
    }
    return [...removed.values()];
  }
  async fix(
    session: PortalSession,
    server: string,
    id: string,
    request: string,
  ) {
    await this.access(session, server);
    const member = await this.member(session, server, id, false);
    id = member.id;
    const { data, error } = await this.db
      .from('verifier_reconciliation_jobs')
      .insert({ id: request, server_id: server, user_id: id })
      .select('id,status')
      .single();
    if (error?.code === '23505') {
      const prior = await this.db
        .from('verifier_reconciliation_jobs')
        .select('id,status')
        .eq('id', request)
        .eq('server_id', server)
        .eq('user_id', id)
        .maybeSingle();
      this.dbError(prior.error);
      if (!prior.data) throw new ConflictException('Request conflict.');
      return prior.data;
    }
    this.dbError(error);
    return data;
  }

  async retryJob(
    session: PortalSession,
    server: string,
    id: string,
    request: string,
  ) {
    await this.access(session, server);
    const prior = await this.db
      .from('verifier_reconciliation_jobs')
      .select('role_id,user_id,status,rule_id,member_ids,role_action_role_id,ordinal_provider_policy')
      .eq('server_id', server)
      .eq('id', id)
      .maybeSingle();
    this.dbError(prior.error);
    if (!prior.data || prior.data.status !== 'failed')
      throw new BadRequestException('Only failed checks can be retried.');
    const { data, error } = await this.db
      .from('verifier_reconciliation_jobs')
      .insert({
        id: request,
        server_id: server,
        role_id: prior.data.role_id,
        user_id: prior.data.user_id,
        rule_id: prior.data.rule_id,
        member_ids: prior.data.member_ids,
        role_action_role_id: prior.data.role_action_role_id,
        ordinal_provider_policy: prior.data.ordinal_provider_policy,
      })
      .select('id,status')
      .single();
    if (error?.code === '23505')
      throw new ConflictException(
        'This retry was already requested. Refresh role checks.',
      );
    this.dbError(error);
    return data;
  }
  private dbError(error: any) {
    if (error)
      throw new ServiceUnavailableException(
        'Could not save or load dashboard data. Please try again.',
      );
  }
}
