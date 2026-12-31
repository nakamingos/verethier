import { PortalDraftsService } from '@/services/portal-drafts.service';
import { ActivatedRoute, Router, ParamMap } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { BulkRoleChecksComponent } from '@/components/bulk-role-checks/bulk-role-checks.component';
import { NftCollectionLookupComponent, NftCollectionSelection } from '@/components/nft-collection-lookup/nft-collection-lookup.component';
import { WalletExportsComponent } from '@/components/wallet-exports/wallet-exports.component';
import { EVM_NETWORKS, evmNetworkValue } from '@/utils/evm-network.util';
import { DeletionRequestsComponent } from '@/components/deletion-requests/deletion-requests.component';
import { Component, DestroyRef, inject, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { PortalSessionService } from '../../services/portal-session.service';
import {
  PixelSelectComponent,
  SelectChoice,
} from '../../components/pixel-select/pixel-select.component';

@Component({
  selector: 'app-admin',
  imports: [
    CommonModule,
    FormsModule,
    PixelSelectComponent,
    NftCollectionLookupComponent,
    WalletExportsComponent,
    BulkRoleChecksComponent,
    DeletionRequestsComponent,
  ],
  templateUrl: './admin.component.html',
})
export class AdminComponent implements OnInit, OnDestroy {
  walletExplorer(address: string) {
    return address.startsWith('0x')
      ? 'https://etherscan.io/address/' + address
      : /^tz[1-4][1-9A-HJ-NP-Za-km-z]{33}$/.test(address) ? 'https://tzkt.io/' + address
      : (/^(bc1p[ac-hj-np-z02-9]{58}|bc1q[ac-hj-np-z02-9]{38}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/i.test(address)) ? 'https://mempool.space/address/' + address : 'https://solscan.io/account/'+address;
  }
  async copyWalletAddress(address: string) {
    try {
      await navigator.clipboard.writeText(address);
      this.error = '';
      this.notice = 'Wallet address copied.';
    } catch {
      this.error = 'Could not copy the wallet address. Please try again.';
    }
  }
  walletAddress(address: string) {
    return address.slice(0, 8) + '…' + address.slice(-6);
  }
  private readonly session = inject(PortalSessionService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly draftStore = inject(PortalDraftsService);
  private destroyed = false;
  private navigating = false;
  private pendingNavigation: {server:string; tab:string | null} | null = null;
  private get drafts() { return this.draftStore.forUser(this.user?.id || ''); }

  get adminTabs() {
    return [
      ['rules', 'Rules'],
      ['settings', 'Bot Settings'],
      ['members', 'Member Lookup'],
      ...(this.isOperator ? [['bulk', 'Bulk role check']] : []),
      ['audit', 'Audit Log'],
      ['exports', 'Exports'],
      ...(this.isOperator ? [['operator', 'Operator']] : []),
    ];
  }
  get isOperator() {
    return this.session.operator;
  }
  get adminView() {
    return this.session.operatorAvailable && !this.session.operator && this.session.adminView;
  }
  /** Reloads so every panel is read again with the new access. */
  switchAdminView(on: boolean) {
    this.session.setAdminView(on);
    const params = new URLSearchParams({ ...(this.selected ? { server: this.selected } : {}), tab: on ? 'rules' : 'operator' });
    location.assign('/admin?' + params);
  }
  get bulkCheckAdvice() {
    return this.isOperator ? 'Run a bulk role check to recheck saved wallets.'
      : 'Contact a Bouncer Operator to request a bulk role check.';
  }
  async savePrivacySettings() {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      this.data.privacy = await this.api(`/servers/${this.selected}/privacy`, {
        sharing_enabled: this.data.privacy.sharing_enabled,
      });
      this.notice =
        'Privacy setting saved. Changed sharing settings start a new member permission period.';
    } catch (e) {
      this.error = (e as Error).message;
    } finally {
      this.busy = false;
      void this.flushNavigation();
    }
  }
  get user() {
    return this.session.user;
  }
  get csrf() {
    return this.session.csrf;
  }
  get configured() {
    return this.session.configured;
  }
  ready = false;
  busy = false;
  error = '';
  notice = '';
  servers: any[] = [];
  invite = '';
  selected = '';
  loadingServer = '';
  data: any = null;
  tab = 'rules';
  filter = '';
  query = '';
  ruleSort = 'desc';
  editor: any = null;
  inputs: Record<string, string> = {};
  draft: any = {};
  mode = 'collection';
  editTraits: any = { operator: 'AND', conditions: [] };
  readonly traitOperatorChoices: SelectChoice[] = [
    { value: 'AND', label: 'AND — match every condition' },
    { value: 'OR', label: 'OR — match any condition' },
  ];
  get traitsEnabled() {
    return this.data?.capabilities?.multi_trait === true;
  }
  get traitModel(): any {
    return this.editor?.new ? this.draft.trait_filter : this.editTraits;
  }
  get hasTraitEditor() {
    return this.editor?.new
      ? !['erc20','solana_token','stamp','counterparty'].includes(this.draft.asset_type) &&
          (this.draft.asset_type === 'nft' || this.mode === 'collection')
      : this.editor &&
          !['erc20','solana_token','stamp','counterparty'].includes(this.editor.asset_type) &&
          !this.editor.inscription_criteria;
  }
  traitState(rule: any) {
    return rule.trait_filter !== undefined
      ? structuredClone(
          rule.trait_filter || { operator: 'AND', conditions: [] },
        )
      : {
          operator: 'AND',
          conditions:
            (rule.attribute_key && rule.attribute_key !== 'ALL') ||
            (rule.attribute_value && rule.attribute_value !== 'ALL')
              ? [
                  {
                    key: rule.attribute_key || 'ALL',
                    value: rule.attribute_value || 'ALL',
                  },
                ]
              : [],
        };
  }
  traitPayload() {
    const model = this.traitModel;
    return model?.conditions.length
      ? {
          operator: model.conditions.length === 1 ? 'AND' : model.operator,
          conditions: model.conditions.map((c: any) => ({
            key: c.key.trim(),
            value: c.value.trim() || 'ALL',
          })),
        }
      : null;
  }
  addTrait() {
    this.traitModel.conditions.push({ key: '', value: 'ALL' });
    this.traitsChanged();
  }
  removeTrait(index: number) {
    this.traitModel.conditions.splice(index, 1);
    this.traitsChanged();
  }
  traitsChanged() {
    this.review = false;
    if (!this.editor?.new) {
      if (this.traitsEnabled) {
        delete this.inputs['attribute_key'];
        delete this.inputs['attribute_value'];
        this.inputs['trait_filter'] = JSON.stringify(this.traitPayload());
      } else {
        this.inputs['attribute_key'] =
          this.traitModel.conditions[0]?.key || 'ALL';
        this.inputs['attribute_value'] =
          this.traitModel.conditions[0]?.value || 'ALL';
      }
    }
  }
  async suggestTrait(index: number, field: string) {
    const row = this.traitModel.conditions[index];
    const rule = this.editor.new ? this.draft : this.editor;
    const params = new URLSearchParams({
      asset: rule.asset_type,
      field,
      slug: this.editor.new ? rule.slug || '' : this.inputs['slug'] || '',
      key: row.key || '',
      contract: rule.contract_address || '',
      network:
        rule.network || evmNetworkValue(rule.chain_id) || 'ethereum',
    });
    const epoch = ++this.suggestionEpoch;
    try {
      const result = await this.api(
        `/servers/${this.selected}/suggestions?${params}`,
      );
      if (epoch === this.suggestionEpoch)
        this.suggestions[field] = result.values;
    } catch {
      if (epoch === this.suggestionEpoch) this.suggestions[field] = [];
    }
  }
  review = false;
  private get newRuleDrafts() { return this.drafts.newRules; }
  activity: any = {
    items: [],
    page: 1,
    pages: 1,
    total: 0,
    kind: 'roles',
    sort: 'desc',
    size: '20',
  };
  activityKind = 'roles';
  activitySort = 'desc';
  activitySize = '20';
  activityLoading = false;
  activityReady = false;
  private activityRequest?: AbortController;
  private activityEpoch = 0;
  memberId = '';
  memberQuery = '';
  memberMatches: any[] = [];
  memberMatchesOpen = false;
  memberFocused = false;
  memberMatchIndex = -1;
  memberSearching = false;
  memberSearchError = '';
  private memberSelection: any = null;
  private memberSearchTimer?: ReturnType<typeof setTimeout>;
  private memberSearchRequest?: AbortController;
  private memberSearchEpoch = 0;
  combinedGroups: any[] = [];
  private combinedIndex = new Map<string, any>();
  groupFilter = '';
  editRoles: {value:string; id?:string; name?:string}[] = [];
  member: any = null;
  roleActionsOpen = false;
  roleActionEditor: any = null;
  roleActionReview = false;
  walletAuditResult: any = null;
  walletRestriction: {
    address: string;
    blocked: boolean;
    reason: string;
    request_id: string;
    server: string;
    memberId: string;
  } | null = null;
  messageChannel = '';
  messageAction = 'refresh';
  setupReport: any = null;
  setupReview: any = null;
  setupResult: any = null;
  setupChannelsOpen = false;
  installationPending = false;
  setupDraft: any = {};
  undo: any = null;
  undoLabel = 'Undo';
  get assetFilterChoices(): SelectChoice[] { return [
    { value: '', label: 'All assets' },
    { value: 'ethscription', label: 'Ethscriptions' },
    { value: 'ordinal', label: 'Ordinals' },
    { value: 'stamp', label: 'Bitcoin Stamps' },
    { value: 'counterparty', label: 'Counterparty' },
    { value: 'nft', label: 'NFTs' },
    { value: 'erc20', label: 'Tokens' },
  ]; }
  /** Solana and Tezos rules are stored as their own asset types but chosen as NFTs/Tokens on their network. */
  static assetFamily(asset: string) {
    return asset === 'solana_nft' || asset === 'tezos_nft' ? 'nft' : asset === 'solana_token' ? 'erc20' : asset;
  }
  get draftAsset() { return AdminComponent.assetFamily(this.draft.asset_type); }
  set draftAsset(value: string) {
    // NFTs and Tokens share the network list; keep the chosen network when switching between them.
    const evmOrSolana = (asset: string) => asset === 'nft' || asset === 'erc20';
    const network = evmOrSolana(this.draftAsset) && evmOrSolana(value) &&
      this.networkChoicesFor(value).some(choice => choice.value === this.draftNetwork) ? this.draftNetwork : null;
    this.draft.asset_type = value;
    this.changeAsset();
    if (network) this.draftNetwork = network;
  }
  get ruleNetworkChoices(): SelectChoice[] { return this.networkChoicesFor(this.draftAsset); }
  /** Tezos has NFT rules only so far. */
  private networkChoicesFor(asset: string): SelectChoice[] {
    const capabilities = this.data?.capabilities;
    return [...EVM_NETWORKS, ...(capabilities?.solana ? [{ value: 'solana', label: 'Solana' }] : []),
      ...(capabilities?.tezos && asset === 'nft' ? [{ value: 'tezos', label: 'Tezos' }] : [])];
  }
  /** Ordinals, Stamps and Ethscriptions each live on one network, shown locked in the form. */
  private static readonly BITCOIN_NETWORK: SelectChoice[] = [{ value: 'bitcoin', label: 'Bitcoin' }];
  private static readonly ETHEREUM_NETWORK: SelectChoice[] = [{ value: 'ethereum', label: 'Ethereum' }];
  get fixedNetwork(): SelectChoice[] | null {
    const asset = this.draftAsset;
    return asset === 'ordinal' || asset === 'stamp' || asset === 'counterparty' ? AdminComponent.BITCOIN_NETWORK
      : asset === 'ethscription' ? AdminComponent.ETHEREUM_NETWORK : null;
  }
  get draftNetwork() {
    const asset = this.draft.asset_type;
    return ['solana_nft', 'solana_token'].includes(asset) ? 'solana' : asset === 'tezos_nft' ? 'tezos' : this.draft.network;
  }
  set draftNetwork(value: string) {
    const family = this.draftAsset;
    const asset = value === 'solana' ? (family === 'nft' ? 'solana_nft' : 'solana_token')
      : value === 'tezos' && family === 'nft' ? 'tezos_nft' : family;
    if (asset !== this.draft.asset_type) { this.draft.asset_type = asset; this.changeAsset(); }
    if (value !== 'solana' && value !== 'tezos') this.draft.network = value;
    this.clearNftLookupExpectation();
  }
  readonly solanaFormatChoices: SelectChoice[] = [
    { value: 'standard', label: 'Token Metadata + Core' },
    { value: 'compressed', label: 'Compressed NFTs (Bubblegum V1/V2)' },
    { value: 'all', label: 'All supported formats' },
  ];
  get assetChoices(): SelectChoice[] {return this.assetFilterChoices.slice(1);}
  readonly counterpartyScopeChoices: SelectChoice[] = [
    { value: 'asset', label: 'One asset (minimum balance)' },
    { value: 'assets', label: 'List of assets' },
    { value: 'issuer', label: 'Issuer address' },
    { value: 'parent', label: 'Parent asset (subassets)' },
  ];
  /** Single-asset Counterparty rules use a token-style minimum balance. */
  get counterpartyAmount() { return this.draft.asset_type === 'counterparty' && this.draft.xcp_scope === 'asset'; }
  get solanaScopeChoices(): SelectChoice[] { return [{value:'collection',label:'Verified collection'},{value:'verified_creator',label:'Verified creator'},{value:'asset_ids',label:'Specific asset IDs'}, ...(this.data?.capabilities?.solana_editions ? [{value:'master_edition',label:'Printed editions'}] : [])]; }
  readonly solanaProgramChoices = [{value:'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',label:'SPL Token'},{value:'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',label:'Token-2022'}];
  readonly matchChoices: SelectChoice[] = [
    { value: 'collection', label: 'Collection' },
    { value: 'ids', label: 'Inscription IDs / hashes' },
    { value: 'numbers', label: 'Global inscription numbers' },
  ];
  readonly messageActionChoices: SelectChoice[] = [
    { value: 'refresh', label: 'Refresh existing' },
    { value: 'new', label: 'Create another message' },
    { value: 'recover', label: 'Recover missing' },
  ];
  readonly ruleSortChoices: SelectChoice[] = [
    { value: 'asc', label: 'Ascending' },
    { value: 'desc', label: 'Descending' },
  ];
  readonly activitySortChoices: SelectChoice[] = [
    { value: 'desc', label: 'Newest first' },
    { value: 'asc', label: 'Oldest first' },
  ];
  readonly activitySizeChoices: SelectChoice[] = [
    { value: '10', label: '10' },
    { value: '20', label: '20' },
    { value: '50', label: '50' },
    { value: '100', label: '100' },
  ];
  readonly activityChoices: SelectChoice[] = [
    { value: 'roles', label: 'Role assignments' },
    { value: 'changes', label: 'Rule changes' },
    { value: 'jobs', label: 'Role checks' },
  ];
  get channelChoices(): SelectChoice[] {
    return (this.data?.channels || []).map((channel: any) => ({
      value: channel.id,
      label: '#' + channel.name,
    }));
  }
  readonly logEventChoices = [
    {value:'verification_success',label:'Successful verification'},
    {value:'verification_failed',label:'Failed verification'},
    {value:'verification_blocked',label:'Blocked verification attempts'},
    {value:'wallet_added',label:'Wallets added'},
    {value:'wallet_removed',label:'Wallets removed'},
    {value:'role_added',label:'Roles granted'},
    {value:'role_removed',label:'Roles removed'},
  ];
  get logChannelChoices(): SelectChoice[] {
    return [{value:null,label:'Disabled'}, ...this.channelChoices];
  }
  logEventEnabled(event: string) {
    return (this.data?.settings.log_events || this.logEventChoices.map(e => e.value)).includes(event);
  }
  toggleLogEvent(event: string, enabled: boolean) {
    const events = new Set<string>(this.data.settings.log_events || this.logEventChoices.map(e => e.value));
    if (enabled) events.add(event); else events.delete(event);
    this.data.settings.log_events = [...events];
  }
  get defaultChannelChoices(): SelectChoice[] {
    return [{ value: null, label: 'No default' }, ...this.channelChoices];
  }
  get setupChannelChoices(): SelectChoice[] {
    return [
      { value: '', label: 'Create a new channel' },
      ...this.channelChoices,
    ];
  }
  private get setupStorageKey() {
    return `bouncer-setup:${this.user?.id}:${this.selected}`;
  }
  async checkSetup() {
    await this.run(async () => {
      this.setupReport = await this.api(
        `/servers/${this.selected}/setup/check`,
        {},
      );
      this.data.diagnostics = [
        ...this.setupReport.issues.map(
          (issue: any) => `${issue.message} ${issue.remedy}`,
        ),
        ...this.setupReport.providers
          .filter((provider: any) => provider.status === 'unavailable')
          .map((provider: any) => `${provider.label}: ${provider.detail}`),
      ];
    });
  }
  setupDraftChanged() {
    delete this.setupDraft.request_id;
  }
  private rememberSetup(review: any) {
    this.setupReview = review;
    sessionStorage.setItem(this.setupStorageKey, review.request_id);
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>('.setup-review')?.focus(),
    );
  }
  async previewSetupChannels() {
    await this.run(async () => {
      this.setupDraft.request_id ||= crypto.randomUUID();
      const review = await this.api(
        `/servers/${this.selected}/setup/channels/preview`,
        this.setupDraft,
      );
      this.rememberSetup(review);
    });
  }
  async previewSetupRecovery(channel: string) {
    if (this.pendingSetup || this.setupReview) {
      this.error =
        'Continue the existing setup review, or cancel it before reviewing another repair.';
      return;
    }
    await this.run(async () => {
      const review = await this.api(
        `/servers/${this.selected}/setup/recover/preview`,
        { channel_id: channel, request_id: crypto.randomUUID() },
      );
      this.rememberSetup(review);
    });
  }
  closeSetupReview() {
    if (!this.setupReview?.started_at)
      sessionStorage.removeItem(this.setupStorageKey);
    this.setupReview = null;
    this.setupDraftChanged();
  }
  async newSetupReview() {
    if (
      !confirm(
        'Start a new setup review? Channels already created remain available to select; they will not be deleted.',
      )
    )
      return;
    await this.run(async () => {
      const progress = this.setupReview?.progress || {};
      await this.reload();
      sessionStorage.removeItem(this.setupStorageKey);
      this.setupReview = null;
      this.setupDraft = {
        admin_channel_id:
          progress.admin_channel_id ||
          this.data.settings.admin_channel_id ||
          '',
        verification_channel_id:
          progress.verification_channel_id ||
          this.data.settings.verification_channel_id ||
          '',
        admin_channel_name: 'bouncer-admin',
        verification_channel_name: 'verify',
      };
      this.setupChannelsOpen = true;
    });
  }
  get pendingSetup() {
    return (
      this.user && this.selected && sessionStorage.getItem(this.setupStorageKey)
    );
  }
  async resumeSetup() {
    await this.run(() => this.restoreSetup());
  }
  private async restoreSetup() {
    const request = sessionStorage.getItem(this.setupStorageKey);
    if (!request) return;
    try {
      const review = await this.api(
        `/servers/${this.selected}/setup/${request}`,
      );
      if (review.status === 'completed') {
        this.setupResult = review.progress;
        sessionStorage.removeItem(this.setupStorageKey);
      } else {
        this.setupReview = review;
        this.setupChannelsOpen = review.plan.kind === 'channels';
        this.tab = 'settings';
      }
    } catch (error: any) {
      if (error.status === 404) sessionStorage.removeItem(this.setupStorageKey);
      else throw error;
    }
  }
  async applySetup() {
    await this.run(async () => {
      const request = this.setupReview.request_id;
      let result: any;
      try {
        result = await this.api(
          `/servers/${this.selected}/setup/${request}/apply`,
          {},
        );
      } catch (error) {
        const saved = await this.api(
          `/servers/${this.selected}/setup/${request}`,
        ).catch(() => null);
        if (saved) this.setupReview = saved;
        if (saved?.status !== 'completed') throw error;
        result = saved;
      }
      this.setupResult = result.progress;
      this.setupReview = null;
      this.setupReport = null;
      await this.reload();
      this.setupDraft.admin_channel_id =
        this.data.settings.admin_channel_id || '';
      this.setupDraft.verification_channel_id =
        this.data.settings.verification_channel_id || '';
      this.messageChannel =
        this.data.settings.verification_channel_id || this.messageChannel;
      sessionStorage.removeItem(this.setupStorageKey);
      this.setupChannelsOpen = false;
      this.setupDraftChanged();
      this.notice =
        result.plan.kind === 'channels'
          ? 'Channels ready. Add rules in the verification channel, then use Check Setup to confirm its message.'
          : 'Verification message recovered.';
    });
  }
  private async loadServers() {
    const result = await this.api('/servers');
    const names = new Intl.Collator(undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    this.servers = [...result.servers].sort(
      (a, b) =>
        Number(b.installed) - Number(a.installed) ||
        names.compare(a.name, b.name),
    );
    this.invite = result.invite;
  }
  async refreshServers() {
    await this.run(() => this.loadServers());
    this.installationPending = false;
  }
  get roleChoices(): SelectChoice[] {
    return [
      { value: '', label: 'Create a new role' },
      ...(this.data?.roles || []).map((role: any) => ({
        value: role.id,
        label: role.name,
        disabled: !role.manageable,
      })),
    ];
  }
  get roleActionChoices(): SelectChoice[] {
    return [
      { value: '', label: 'Select a role' },
      ...this.roleChoices.filter((role) => !!role.value),
    ];
  }
  get roleActionTargetChoices(): SelectChoice[] {
    const action = this.roleActionEditor;
    const choices = this.roleActionChoices.filter(role => !!role.value && role.value !== action?.trigger_role_id);
    for (const id of action?.remove_role_ids || []) {
      if (id !== action.trigger_role_id && !choices.some(role => role.value === id))
        choices.push({value:id,label:this.roleName(id),disabled:true});
    }
    return choices;
  }
  roleActionTriggerChanged() {
    const action = this.roleActionEditor;
    action.remove_role_ids = action.remove_role_ids.filter((id:string) => id !== action.trigger_role_id);
    this.roleActionReview = false;
  }
  roleName(id: string) {
    return this.data?.roles.find((role: any) => role.id === id)?.name || id;
  }
  editRoleAction(action?: any) {
    this.roleActionEditor = action
      ? {
          ...action,
          remove_role_ids: [...action.remove_role_ids],
          version: action.updated_at,
        }
      : { trigger_role_id: '', remove_role_ids: [], restore_on_loss: false, version: null };
    this.roleActionEditor.existing = !!action;
    this.roleActionReview = false;
  }
  reviewRoleAction() {
    this.roleActionEditor.request_id = crypto.randomUUID();
    this.roleActionReview = true;
  }
  async saveRoleAction() {
    const draft = this.roleActionEditor;
    await this.run(async () => {
      await this.api(`/servers/${this.selected}/role-actions`, {
        trigger_role_id: draft.trigger_role_id,
        remove_role_ids: draft.remove_role_ids,
        restore_on_loss: !!draft.restore_on_loss,
        version: draft.version,
        request_id: draft.request_id,
      });
      this.data = await this.api('/servers/' + this.selected);
      this.roleActionEditor = null;
      this.notice =
        'Role action saved. Checks for previously tracked holders are queued.';
    });
  }
  async deleteRoleAction(action: any) {
    if (
      !confirm(
        `Delete the role action for ${this.roleName(action.trigger_role_id)}? Previously earned roles will be rechecked.`,
      )
    )
      return;
    await this.run(async () => {
      await this.api(`/servers/${this.selected}/role-actions`, {
        trigger_role_id: action.trigger_role_id,
        remove_role_ids: null,
        version: action.updated_at,
        request_id: (action.deleteRequestId ||= crypto.randomUUID()),
      });
      this.data = await this.api('/servers/' + this.selected);
      this.roleActionEditor = null;
      this.notice = 'Role action deleted. Earned-role checks queued.';
    });
  }
  async auditWalletHistory(memberId?: string, after?: string) {
    await this.run(async () => {
      const result = await this.api(`/servers/${this.selected}/wallet-audit`, {
        ...(memberId ? { member_id: memberId } : {}),
        ...(after ? { after } : {}),
      });
      this.walletAuditResult = {
        ...result,
        items: after
          ? [...this.walletAuditResult.items, ...result.items]
          : result.items,
      };
    });
  }
  async lookupAuditMember(id: string) {
    this.memberSelection = null;
    this.memberQuery = id;
    await this.lookup();
  }
  async moreWalletAccounts(item: any) {
    await this.run(async () => {
      const result = await this.api(`/servers/${this.selected}/wallet-audit`, {
        member_id: this.walletAuditResult.member_id || undefined,
        address: item.address,
        account_after: item.account_next,
      });
      const next = result.items[0];
      if (!next)
        throw new Error(
          'This wallet’s associations changed. Run the audit again.',
        );
      const accounts = new Map(
        item.accounts.map((account: any) => [account.user_id, account]),
      );
      for (const account of next.accounts)
        accounts.set(account.user_id, account);
      item.accounts = [...accounts.values()];
      item.account_next = next.account_next;
      item.account_count = next.account_count;
      this.walletAuditResult.checked_at = result.checked_at;
    });
  }
  get groupChoices(): SelectChoice[] {
    return [
      { value: '', label: 'All rules' },
      { value: 'combined', label: 'Combined rules only' },
      ...this.combinedGroups.map((group) => ({
        value: group.key,
        label: `${group.roleName} · ${group.minimum} items · #${this.channelName(group.channelId)}`,
      })),
    ];
  }
  async ngOnInit() {
    try {
      await this.session.load();
      if (new URLSearchParams(location.search).get('sign_in') === 'failed')
        this.error =
          'Discord sign-in could not be completed. Please try again.';
      if (this.user) {
        await this.loadServers();
        this.ready = true;
        this.route.queryParamMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(params => this.queueNavigation(params));
      }
    } catch (e) {
      this.failure(e);
    } finally {
      this.ready = true;
    }
  }
  async api(path: string, body?: any, signal?: AbortSignal) {
    const result = await fetch('/api/portal' + path, {
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
      method: body === undefined ? 'GET' : 'POST',
      headers:
        body === undefined
          ? {}
          : { 'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data: any;
    try {
      data = await result.json();
    } catch {
      throw new Error('Could not reach Bouncer. Please try again.');
    }
    if (!result.ok) {
      if (result.status === 401) {
        this.session.clear();
      }
      throw Object.assign(
        new Error(
          Array.isArray(data.message)
            ? data.message.join(' ')
            : data.message || 'Could not complete this request.',
        ),
        { status: result.status },
      );
    }
    return data;
  }
  failure(e: any) {
    this.error = e?.message || 'Something went wrong. Please try again.';
  }
  dismissFeedback() {
    this.error = '';
    this.notice = '';
  }
  get loadingServerName() {
    return (
      this.servers.find((server) => server.id === this.loadingServer)?.name ||
      'community'
    );
  }
  async run(work: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.notice = '';
    try {
      await work();
    } catch (e) {
      this.failure(e);
    } finally {
      this.busy = false;
      void this.flushNavigation();
    }
  }
  private queueNavigation(params: ParamMap) {
    if (this.destroyed || !this.user) return;
    const installed = this.servers.filter(server => server.installed);
    const server = installed.find(server => server.id === params.get('server'))
      || installed.find(server => server.id === this.selected)
      || installed.find(server => server.id === sessionStorage.getItem('bouncer-admin-server'))
      || installed[0];
    if (!server) return;
    const tab = this.adminTabs.some(([id]) => id === params.get('tab')) ? params.get('tab') : null;
    if (!this.busy && !this.loadingServer && this.selected === server.id && this.tab === tab
      && params.get('server') === server.id && params.keys.every(key => ['server','tab'].includes(key))) return;
    this.pendingNavigation = {server:server.id,tab};
    if (this.activityLoading && (server.id !== this.selected || tab !== 'audit')) this.cancelActivity();
    void this.flushNavigation();
  }
  private async flushNavigation() {
    if (this.destroyed || this.navigating || this.busy || !this.user || !this.ready) return;
    this.navigating = true;
    try {
      while (this.pendingNavigation && !this.destroyed && this.user) {
        const target = this.pendingNavigation; this.pendingNavigation = null;
        if (this.selected !== target.server) await this.loadServer(target.server);
        if (this.destroyed || !this.user) break;
        if (this.pendingNavigation) continue;
        if (this.selected === target.server) await this.applyTab(target.tab || this.tab);
        // A newer Back/Forward event takes priority over normalizing an older URL.
        if (!this.pendingNavigation) await this.canonicalNavigation();
      }
    } catch (error) {
      if (!this.destroyed) { this.failure(error); await this.canonicalNavigation(); }
    } finally {
      this.navigating = false;
      if (this.pendingNavigation && !this.destroyed) void this.flushNavigation();
    }
  }
  private async canonicalNavigation() {
    if (this.destroyed || !this.user || !this.selected) return;
    await this.router.navigate([], {relativeTo:this.route,queryParams:{server:this.selected,tab:this.tab},replaceUrl:true});
  }
  async select(id: string) {
    if (this.busy || !this.servers.some(server => server.id === id && server.installed)) return;
    if (id === this.selected) {
      const tab = this.tab;
      await this.loadServer(id);
      if (!this.error && !this.navigating && !this.destroyed) await this.applyTab(tab);
      return;
    }
    if (this.route.snapshot.queryParamMap.get('server') === id && !this.route.snapshot.queryParamMap.get('tab')) this.queueNavigation(this.route.snapshot.queryParamMap);
    else await this.router.navigate([], {relativeTo:this.route,queryParams:{server:id}});
  }
  private async loadServer(id: string) {
    await this.run(async () => {
      this.rememberEditor();
      this.cancelActivity();
      this.resetMemberSearch();
      this.suggestionEpoch++;
      this.loadingServer = id;
      try {
        // Keep the current server visible and inert until its replacement is ready.
        // Commit the ID and data together so controls never target another server.
        const data = await this.api('/servers/' + id);
        if (this.destroyed || (this.pendingNavigation && this.pendingNavigation.server !== id)) return;
        this.selected = id;
        this.data = data;
        this.memberQuery = '';
        this.groupFilter = '';
        this.editor = null;
        this.member = null;
        this.walletAuditResult = null;
        this.roleActionsOpen = false;
        this.roleActionEditor = null;
        this.walletRestriction = null;
        this.setupReport = null;
        this.setupReview = null;
        this.setupResult = null;
        this.setupChannelsOpen = false;
        this.setupDraft = {
          admin_channel_id: data.settings.admin_channel_id || '',
          verification_channel_id: data.settings.verification_channel_id || '',
          admin_channel_name: 'bouncer-admin',
          verification_channel_name: 'verify',
        };
        this.activity = {
          items: [],
          page: 1,
          pages: 1,
          total: 0,
          kind: 'roles',
          sort: 'desc',
          size: '20',
        };
        this.activityKind = 'roles';
        this.activitySort = 'desc';
        this.activitySize = '20';
        this.activityReady = false;
        this.undo = null;
        this.tab = data.rules.length ? 'rules' : 'settings';
        requestAnimationFrame(() => {
          document
            .querySelector<HTMLElement>('.workspace-tabs')
            ?.scrollTo({ left: 0 });
        });
        this.messageUrl = '';
        this.rebuildGroups();
        this.messageChannel =
          data.settings.verification_channel_id || data.channels[0]?.id || '';
        sessionStorage.setItem('bouncer-admin-server', id);
        await this.restoreSetup();
      } finally {
        this.loadingServer = '';
      }
    });
  }
  async reload() {
    this.data = await this.api('/servers/' + this.selected);
    this.rebuildGroups();
  }
  async logout() {
    await this.run(async () => {
      await this.api('/auth/logout', {});
      this.cancelActivity();
      this.session.clear();
      this.data = null;
      this.servers = [];
      this.draftStore.clear();
    });
  }
  get rules() {
    const rules = this.activeGroup
      ? [...this.activeGroup.rules]
      : (this.data?.rules || []).filter(
          (r: any) =>
            (this.groupFilter !== 'combined' || !!this.groupFor(r)) &&
            (!this.filter || AdminComponent.assetFamily(r.asset_type) === this.filter) &&
            (!this.query ||
              this.describe(r)
                .toLowerCase()
                .includes(this.query.toLowerCase()) ||
              r.role_name?.toLowerCase().includes(this.query.toLowerCase())),
        );
    return rules.sort(
      (a: any, b: any) =>
        (Number(a.id) - Number(b.id)) * (this.ruleSort === 'asc' ? 1 : -1),
    );
  }
  describe(r: any) {
    const traits = r.trait_filter
      ? ' · ' +
        r.trait_filter.conditions
          .map((c: any) =>
            c.value === 'ALL' ? `${c.key} (any value)` : `${c.key}=${c.value}`,
          )
          .join(` ${r.trait_filter.operator} `)
      : r.attribute_key && r.attribute_key !== 'ALL'
        ? ` · ${r.attribute_key}=${r.attribute_value}`
        : '';
    const selection = r.inscription_criteria;
    const picked = selection
      ? selection.kind === 'ids'
        ? selection.ids.join(', ')
        : selection.ranges
            .map((p: any) => (p[0] === p[1] ? p[0] : p.join('–')))
            .join(', ')
      : '';
    if (r.counterparty_criteria) {
      const c = r.counterparty_criteria;
      return 'Counterparty: ' + (c.asset ? (r.token_symbol || c.asset) : c.assets ? (c.assets.length > 3 ? c.assets.length + ' assets' : c.assets.join(', ')) : c.issuer ? 'assets issued by ' + c.issuer : c.parent + '.* subassets');
    }
    if (r.tezos_criteria) {
      const c = r.tezos_criteria, short = (v: string) => v.slice(0, 7) + '…' + v.slice(-4), ids: string[] = c.token_ids || [];
      const scope = c.creator ? 'work by ' + (r.collection_name || short(c.creator)) + (c.contract ? ' in ' + short(c.contract) : '') : r.collection_name || short(c.contract);
      return `Tezos: ${scope}${ids.length ? ' · ID' + (ids.length > 1 ? 's ' : ' ') + (ids.length > 8 ? ids.slice(0, 5).join(', ') + ', … (' + ids.length + ' IDs)' : ids.join(', ')) : ''}${traits}`;
    }
    if (r.stamp_criteria) return `Bitcoin Stamps${r.stamp_criteria.stamp_ids ? ': ' + r.stamp_criteria.stamp_ids.map((id:string)=>'#'+id).join(', ') : ''}${r.stamp_criteria.creator ? ' · creator: '+r.stamp_criteria.creator : ''}`;
    const format = r.solana_criteria?.formats?.includes('compressed') ? (r.solana_criteria.formats.length === 1 ? ' · compressed NFTs' : ' · includes compressed NFTs') : '';
    return `${(r.solana_criteria ? ('Solana '+(r.solana_criteria.kind === 'master_edition' ? 'prints of master edition' : r.solana_criteria.kind)+': '+(r.solana_criteria.mint || (r.solana_criteria.addresses.length === 1 ? r.solana_criteria.addresses[0] : r.solana_criteria.addresses.length+' selected'))) : '') || r.rule_label || r.collection_name || r.slug || r.contract_address || r.asset_type}${format}${selection?.collection_slug ? ' · collection: ' + selection.collection_slug : ''}${picked ? ' · ' + picked : ''}${traits}`;
  }
  channelName(id: string) {
    return (
      this.data?.channels.find((c: any) => c.id === id)?.name ||
      'Missing channel'
    );
  }
  minimum(r: any) {
    if (!['erc20','solana_token','stamp'].includes(r.asset_type) && !(r.asset_type === 'counterparty' && r.counterparty_criteria?.asset))
      return `${r.min_items || 1} item${r.min_items === 1 ? '' : 's'}`;
    return r.fields?.[0]?.value + ' ' + (r.token_symbol || 'tokens');
  }
  groupKey(rule: any) {
    return JSON.stringify([rule.channel_id, rule.role_id, rule.min_items || 1]);
  }
  rebuildGroups() {
    const groups = new Map<string, any>();
    for (const rule of this.data?.rules || []) {
      if (['erc20','solana_token'].includes(rule.asset_type)) continue;
      const outputs = [{id:rule.role_id,name:rule.primary_role_name || rule.role_name}, ...(rule.additional_roles || [])];
      for (const role of outputs) {
        const key = this.groupKey({...rule,role_id:role.id});
        if (!groups.has(key)) groups.set(key, {key,roleName:role.name || role.id,roleId:role.id,channelId:rule.channel_id,minimum:rule.min_items || 1,rules:[]});
        groups.get(key).rules.push(rule);
      }
    }
    this.combinedGroups = [...groups.values()].filter(
      (group) => group.rules.length > 1,
    );
    this.combinedIndex = new Map(
      this.combinedGroups.map((group) => [group.key, group]),
    );
    if (
      this.groupFilter !== 'combined' &&
      !this.combinedIndex.has(this.groupFilter)
    )
      this.groupFilter = '';
  }
  groupsFor(rule: any): any[] {
    if (['erc20','solana_token'].includes(rule.asset_type)) return [];
    return [{id:rule.role_id}, ...(rule.additional_roles || [])]
      .map(role => this.combinedIndex.get(this.groupKey({...rule,role_id:role.id}))).filter(Boolean);
  }
  groupFor(rule: any) { return this.groupsFor(rule)[0]; }
  get activeGroup() {
    return this.combinedIndex.get(this.groupFilter);
  }
  showGroup(key: string) {
    this.hideEditor();
    this.groupFilter = key;
  }
  jumpToRule(event: Event, id: number) {
    event.preventDefault();
    this.hideEditor();
    requestAnimationFrame(() => {
      const card = document.getElementById('rule-' + id);
      card?.scrollIntoView({
        block: 'center',
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'auto'
          : 'smooth',
      });
      card?.focus({ preventScroll: true });
    });
  }
  private editorKey(editor: any) { return `${this.selected}:${editor?.duplicate ? 'duplicate' : 'edit'}:${editor?.id}`; }
  private discardEditor() {
    if (!this.editor) return;
    if (this.editor.new) this.newRuleDrafts.delete(this.selected);
    else this.drafts.edits.delete(this.editorKey(this.editor));
    this.drafts.visible.delete(this.selected);
  }
  closeEditor() {
    if (!this.busy) {
      this.discardEditor();
      if (this.editor?.new) { this.draft = {}; this.mode = 'collection'; }
      this.editor = null; this.review = false;
    }
  }
  private rememberNewRule() {
    if (this.editor?.new) this.newRuleDrafts.set(this.selected, structuredClone({draft:this.draft,mode:this.mode,review:this.review}));
  }
  private rememberEditor() {
    if (!this.user || !this.selected || !this.editor) return;
    this.rememberNewRule();
    if (this.editor.new) this.drafts.visible.set(this.selected, 'new');
    else {
      const key = this.editorKey(this.editor);
      this.drafts.edits.set(key, structuredClone({editor:this.editor,inputs:this.inputs,traits:this.editTraits,roles:this.editRoles,review:this.review}));
      this.drafts.visible.set(this.selected,key);
    }
  }
  private restoreEditor() {
    if (this.editor || !this.user) return;
    const key = this.drafts.visible.get(this.selected);
    if (key === 'new' && this.newRuleDrafts.has(this.selected)) {
      const saved = structuredClone(this.newRuleDrafts.get(this.selected)!);
      this.editor = {new:true}; this.draft = saved.draft; this.mode = saved.mode; this.review = saved.review;
    } else if (key) {
      const saved = this.drafts.edits.get(key);
      if (saved && this.data.rules.some((rule:any) => rule.id === saved.editor.id)) {
        const copy = structuredClone(saved);
        this.editor = copy.editor; this.inputs = copy.inputs; this.editTraits = copy.traits; this.editRoles = copy.roles; this.review = copy.review;
      } else this.drafts.visible.delete(this.selected);
    }
  }
  private hideEditor() {
    if (this.busy) return;
    this.rememberEditor(); this.drafts.visible.delete(this.selected);
    this.editor = null; this.review = false;
  }
  create() {
    if (this.busy) return;
    if (this.editor?.new) {
      this.hideEditor();
      return;
    }
    this.rememberEditor();
    this.suggestions = {};
    this.editor = { new: true };
    const saved = this.newRuleDrafts.get(this.selected);
    this.review = saved?.review || false;
    this.mode = saved?.mode || 'collection';
    this.draft = saved
      ? { ...saved.draft }
      : {
          asset_type: 'ethscription',
          channel_id:
            this.activeGroup?.channelId ||
            this.messageChannel ||
            this.data.channels[0]?.id ||
            '',
          role_id: this.activeGroup?.roleId || '',
          role_name: '',
          min_items: this.activeGroup?.minimum || 1,
          network: 'ethereum',
        };
    this.draft.role_selections ||= this.draft.role_id ? [{value:this.draft.role_id,id:this.draft.role_id}] : [];
    this.draft.trait_filter ||= this.traitState(this.draft);
  }
  edit(rule: any) {
    if (this.busy) return;
    if (this.editor?.id === rule.id) { this.closeEditor(); return; }
    this.openRuleEditor(rule, false);
  }
  duplicate(rule: any) { if (!this.busy) this.openRuleEditor(rule, true); }
  private openRuleEditor(rule: any, duplicate: boolean) {
    this.rememberEditor();
    const editor = duplicate ? {...rule,duplicate:true} : rule;
    const saved = this.drafts.edits.get(this.editorKey(editor));
    this.editor = saved ? structuredClone(saved.editor) : editor;
    this.editRoles = saved ? structuredClone(saved.roles) : duplicate ? [] : [{value:rule.role_id,id:rule.role_id}, ...(rule.additional_roles || []).map((role:any) => ({value:role.id,id:role.id,name:role.name}))];
    this.review = saved?.review || false;
    this.inputs = saved ? structuredClone(saved.inputs) : Object.fromEntries(rule.fields.map((field:any) => [field.key,field.value]));
    this.editTraits = saved ? structuredClone(saved.traits) : this.traitState(rule);
    const origin = document.activeElement;
    requestAnimationFrame(() => {
      if (document.activeElement === origin)
        document.getElementById('edit-rule-'+rule.id)?.querySelector<HTMLElement>('select,input,textarea')?.focus({preventScroll:true});
    });
  }
  get chosenRoles(): {value:string;id?:string;name?:string}[] {
    return this.editor?.new ? (this.draft.role_selections ||= []) : this.editRoles;
  }
  private roleIdsValue: string[] = [];
  get selectedRoleIds() {
    const values = this.chosenRoles.map(role => role.value);
    if (JSON.stringify(values) !== JSON.stringify(this.roleIdsValue)) this.roleIdsValue = values;
    return this.roleIdsValue;
  }
  set selectedRoleIds(values: string[]) {
    const roles = values.map(value => this.chosenRoles.find(role => role.value === value) || {value,id:value});
    if (this.editor?.new) this.draft.role_selections = roles; else this.editRoles = roles;
    this.review = false;
  }
  get multiRoleChoices(): SelectChoice[] {
    const options = (this.data?.roles || []).map((role:any) => ({value:role.id,label:role.name,disabled:!role.manageable}));
    for (const role of this.chosenRoles) if (!options.some((option:any) => option.value === role.value))
      options.push({value:role.value,label:role.id ? role.name || role.id : role.name?.trim() || 'New role (enter name)',disabled:!!role.id});
    return [...options,{value:'create-role',label:'Create a new role…',action:true}];
  }
  get pendingRoleNames() { return this.chosenRoles.filter(role => !role.id); }
  addNewRole() {
    if (this.busy || this.chosenRoles.length >= 20) return;
    const value = 'new-' + crypto.randomUUID();
    this.chosenRoles.push({value,name:''}); this.review = false;
    const origin = document.activeElement;
    requestAnimationFrame(() => {
      // A delayed frame must not steal focus once typing has moved elsewhere.
      if (document.activeElement === origin)
        document.getElementById('role-name-'+value)?.focus({preventScroll:true});
    });
  }
  get rolesValid() { return this.chosenRoles.length > 0 && this.chosenRoles.length <= 20 && this.chosenRoles.every(role => role.id || role.name?.trim()); }
  roleRequest() {
    const [primary,...additional] = this.chosenRoles.map(role => role.id ? {id:role.id} : {name:role.name?.trim()});
    return {...(primary?.id ? {role_id:primary.id} : {role_name:primary?.name}),additional_roles:additional};
  }
  changeAsset() {
    const asset = this.draft.asset_type, channel = this.draft.channel_id, roles = this.draft.role_selections;
    this.draft = {
      asset_type: asset,
      channel_id: channel,
      role_selections: roles,
      min_items: 1,
      network: 'ethereum',
      solana_kind:'collection', solana_addresses:'', solana_formats:'standard', solana_program:'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      tezos_contract: '', tezos_token_ids: '', tezos_creator: '',
      xcp_scope: 'asset', xcp_value: '',
      trait_filter: { operator: 'AND', conditions: [] },
    };
    this.mode = 'collection';
    this.review = false;
    this.suggestions = {};
  }
  suggestions: Record<string, string[]> = {};
  private suggestionEpoch = 0;
  async suggest(field: string) {
    const d = this.draft;
    const epoch = ++this.suggestionEpoch;
    const params = new URLSearchParams({
      asset: d.asset_type,
      field,
      slug: d.slug || '',
      key: d.attribute_key || '',
      contract: d.contract_address || '',
      network: d.network || 'ethereum',
    });
    try {
      const result = await this.api(
        `/servers/${this.selected}/suggestions?${params}`,
      );
      if (epoch === this.suggestionEpoch)
        this.suggestions[field] = result.values;
    } catch {
      if (epoch === this.suggestionEpoch) this.suggestions[field] = [];
    }
  }
  clearNftLookupExpectation() {
    delete this.draft.expected_token_standard;
    this.review = false;
  }
  readonly nftCollectionRequest = (path: string) => this.api(path);
  useNftCollection(selection: NftCollectionSelection) {
    if (this.busy || !this.editor?.new || this.draft.asset_type !== 'nft') return;
    Object.assign(this.draft, selection);
    this.review = false;
    this.suggestions = {};
  }
  payload() {
    const d = this.draft;
    const result: any = {
      asset_type: d.asset_type,
      channel_id: d.channel_id,
      request_id: crypto.randomUUID(),
      ...this.roleRequest(),
    };
    const fields =
      d.asset_type === 'counterparty' ? [d.xcp_scope === 'asset' ? 'min_balance' : 'min_items'] : d.asset_type === 'stamp' ? ['min_items'] : d.asset_type === 'solana_token' ? ['min_balance'] : d.asset_type === 'solana_nft' ? ['min_items'] : d.asset_type === 'tezos_nft' ? ['collection_name', 'min_items'] : d.asset_type === 'erc20'
        ? ['contract_address', 'network', 'min_balance']
        : d.asset_type === 'nft'
          ? [
              'contract_address',
              'network',
              'token_ids',
              'expected_token_standard',
              'collection_name',
              'attribute_key',
              'attribute_value',
              'min_items',
            ]
          : this.mode === 'collection'
            ? ['slug', 'attribute_key', 'attribute_value', 'min_items']
            : [
                this.mode === 'ids' ? 'inscription_ids' : 'inscription_numbers',
                'label',
                'min_items',
              ];
    if (d.asset_type === 'ordinal' && this.mode !== 'collection') {
      fields.push('slug');
      const selection = this.mode === 'ids' ? d.inscription_ids : d.inscription_numbers;
      if (!selection?.trim() && d.slug?.trim()) fields.splice(fields.indexOf('label'), 1);
    }
    for (const key of fields)
      if (d[key] !== undefined && d[key] !== null && d[key] !== '' &&
          !(d.asset_type === 'ordinal' && ['inscription_ids','inscription_numbers'].includes(key) && !d[key].trim()))
        result[key] = key === 'min_items' ? Number(d[key]) : d[key];
    if (d.asset_type === 'counterparty') {
      const value = (d.xcp_value || '').trim();
      result.counterparty_criteria = d.xcp_scope === 'assets' ? { assets: value.split(/[\s,]+/).filter(Boolean) } : { [d.xcp_scope]: value };
    }
    if (d.asset_type === 'stamp') result.stamp_criteria = {
      ...(d.stamp_creator?.trim() ? {creator:d.stamp_creator.trim()} : {}),
      ...(d.stamp_ids?.trim() ? {stamp_ids:d.stamp_ids.split(/[\s,]+/).filter(Boolean)} : {}),
    };
    if (d.asset_type === 'solana_token') result.solana_criteria = {kind:'token',mint:(d.solana_mint || '').trim(),program:d.solana_program};
    if (d.asset_type === 'solana_nft') result.solana_criteria = {kind:d.solana_kind,addresses:(d.solana_addresses || '').split(/[\s,]+/).filter(Boolean),formats:d.solana_kind === 'master_edition' ? ['metadata'] : d.solana_formats === 'compressed' ? ['compressed'] : d.solana_formats === 'all' ? ['metadata','core','compressed'] : ['metadata','core']};
    if (d.asset_type === 'tezos_nft') {
      const contract = (d.tezos_contract || '').trim(), creator = (d.tezos_creator || '').trim(), ids = (d.tezos_token_ids || '').trim();
      result.tezos_criteria = {...(contract ? {contract} : {}), ...(creator ? {creator} : {}), ...(ids ? {token_ids:ids} : {})};
    }
    if (this.hasTraitEditor) {
      delete result.attribute_key;
      delete result.attribute_value;
      if (this.traitsEnabled) result.trait_filter = this.traitPayload();
      else if (this.traitPayload()) {
        result.attribute_key = this.traitModel.conditions[0].key;
        result.attribute_value = this.traitModel.conditions[0].value || 'ALL';
      }
    }
    return result;
  }
  get changedRole() {
    if (!this.editor || this.editor.new || this.editor.duplicate) return false;
    const before = [this.editor.role_id,...(this.editor.additional_roles || []).map((role:any) => role.id)].sort();
    return JSON.stringify(before) !== JSON.stringify(this.chosenRoles.map(role => role.id || role.value).sort());
  }
  get targetRoleName() {
    return this.chosenRoles.map(role => role.id ? this.data.roles.find((r:any) => r.id === role.id)?.name || role.name || role.id : role.name).join(', ');
  }
  async save() {
    if (!this.rolesValid) return;
    await this.run(async () => {
      const creating = this.editor.new || this.editor.duplicate;
      const action = this.editor.new
        ? await this.api(`/servers/${this.selected}/rules`, this.payload())
        : await this.api(
            `/servers/${this.selected}/rules/${this.editor.id}/${this.editor.duplicate ? 'duplicate' : 'edit'}`,
            {
              version: this.editor.version,
              ...this.roleRequest(),
              inputs: this.inputs,
              request_id: crypto.randomUUID(),
            },
          );
      this.undo = action;
      this.discardEditor();
      this.undoLabel = 'Undo';
      this.editor = null;
      await this.reload();
      this.notice = creating
        ? action.message?.posted
          ? 'Rule created. Posted a verification message in the channel.'
          : action.message?.error
            ? `Rule created. ${action.message.error}`
            : 'Rule created.'
        : action.rechecks_queued === 0
          ? 'Rule saved. No automatic check was queued. ' + this.bulkCheckAdvice
          : 'Rule saved. Compatible roles are queued for a fresh check. Ordinals automatic checks use ord.net only.';
    });
  }
  async remove(rule: any) {
    if (
      !confirm(
        `Delete rule ${rule.id} for ${rule.role_name}? Compatible roles will be checked against remaining rules and saved wallets. Unsupported Ordinals selections require an explicit role check.`,
      )
    )
      return;
    await this.run(async () => {
      this.undo = await this.api(
        `/servers/${this.selected}/rules/${rule.id}/delete`,
        { version: rule.version, request_id: crypto.randomUUID() },
      );
      this.undoLabel = 'Undo';
      await this.reload();
      this.notice = this.undo.rechecks_queued === 0 ? 'Rule deleted. No automatic check was queued. ' + this.bulkCheckAdvice : 'Rule deleted. Compatible role checks are queued.';
    });
  }
  async reverse(action = this.undo) {
    if (!action) return;
    await this.run(async () => {
      this.undo = await this.api(
        `/servers/${this.selected}/actions/${action.id}/reverse`,
        { request_id: crypto.randomUUID() },
      );
      this.undoLabel = this.undoLabel === 'Undo' ? 'Redo' : 'Undo';
      await this.reload();
      if (this.tab === 'audit') await this.loadActivity();
      this.notice = this.undo.rechecks_queued === 0 ? 'Change reversed. No automatic check was queued. ' + this.bulkCheckAdvice : 'Change reversed. Compatible role checks are queued.';
    });
  }
  async settings() {
    await this.run(async () => {
      await this.api(`/servers/${this.selected}/settings`, {
        background_checks_enabled: this.data.settings.background_checks_enabled,
        verification_channel_id: this.data.settings.verification_channel_id,
        log_channel_id: this.data.settings.log_channel_id ?? null,
        log_events: this.data.settings.log_events || this.logEventChoices.map(e => e.value),
      });
      this.notice = 'Settings saved.';
    });
  }
  async message() {
    if (this.messageAction === 'recover') {
      await this.previewSetupRecovery(this.messageChannel);
      return;
    }
    await this.run(async () => {
      const result = await this.api(`/servers/${this.selected}/message`, {
        channel_id: this.messageChannel,
        action: this.messageAction,
      });
      this.notice = 'Verification message ready.';
      this.messageUrl = result.url;
    });
  }
  messageUrl = '';
  async switchTab(tab: string) {
    if (this.busy || !this.adminTabs.some(([id]) => id === tab)) return;
    if (tab === this.tab) { await this.applyTab(tab); return; }
    await this.router.navigate([], {relativeTo:this.route,queryParams:{server:this.selected,tab}});
  }
  private async applyTab(tab: string) {
    if (this.tab === 'rules' && tab !== 'rules') {
      this.rememberEditor(); this.editor = null; this.review = false;
    }
    this.tab = tab;
    this.error = ''; this.notice = '';
    if (tab === 'rules') this.restoreEditor();
    if (tab === 'audit') await this.readActivity(1);
    else this.cancelActivity();
  }
  async pageActivity(direction: number) {
    if (this.activityLoading || !this.activityReady) return;
    const page = Math.max(
      1,
      Math.min(this.activity.pages, this.activity.page + direction),
    );
    if (page !== this.activity.page) await this.readActivity(page);
  }
  async lastActivity() {
    if (
      this.activityLoading ||
      !this.activityReady ||
      this.activity.page >= this.activity.pages
    )
      return;
    await this.readActivity(this.activity.pages);
  }
  private async readActivity(page: number) {
    if (this.busy || !this.selected) return;
    this.error = '';
    this.notice = '';
    try {
      await this.loadActivity(page);
    } catch (error) {
      this.failure(error);
    }
  }
  private cancelActivity() {
    this.activityEpoch++;
    this.activityRequest?.abort();
    this.activityRequest = undefined;
    this.activityLoading = false;
  }
  async loadActivity(page = this.activity.page) {
    this.cancelActivity();
    const epoch = this.activityEpoch;
    const request = (this.activityRequest = new AbortController());
    const server = this.selected;
    const kind = this.activityKind;
    const sort = this.activitySort;
    const size = this.activitySize;
    const moveToStart =
      this.activityReady &&
      (page !== this.activity.page || size !== this.activity.size);
    this.activityLoading = true;
    try {
      const data = await this.api(
        `/servers/${server}/activity?kind=${kind}&page=${page}&sort=${sort}&limit=${size}`,
        undefined,
        request.signal,
      );
      if (epoch !== this.activityEpoch || server !== this.selected) return;
      this.activity = { ...data, kind, sort, size };
      this.activityReady = true;
      requestAnimationFrame(() => {
        if (epoch !== this.activityEpoch || this.tab !== 'audit') return;
        if (moveToStart)
          document
            .querySelector<HTMLElement>('.activity-panel')
            ?.scrollIntoView({ block: 'start' });
      });
    } catch (error: any) {
      if (epoch !== this.activityEpoch || error?.name === 'AbortError') return;
      this.activityKind = this.activity.kind;
      this.activitySort = this.activity.sort;
      this.activitySize = this.activity.size;
      throw error;
    } finally {
      if (epoch === this.activityEpoch) {
        this.activityLoading = false;
        this.activityRequest = undefined;
      }
    }
  }
  private resetMemberSearch() {
    clearTimeout(this.memberSearchTimer);
    this.memberSearchRequest?.abort();
    this.memberSearchEpoch++;
    this.memberMatches = [];
    this.memberMatchesOpen = false;
    this.memberMatchIndex = -1;
    this.memberSelection = null;
    this.memberId = '';
    this.memberSearching = false;
    this.memberSearchError = '';
  }
  ngOnDestroy() {
    this.rememberEditor();
    this.destroyed = true; this.pendingNavigation = null;
    this.cancelActivity();
    this.resetMemberSearch();
  }
  queueMemberSearch() {
    this.resetMemberSearch();
    const query = this.memberQuery.trim();
    if (query.length < 2) return;
    const epoch = this.memberSearchEpoch;
    const server = this.selected;
    this.memberSearchTimer = setTimeout(async () => {
      const request = (this.memberSearchRequest = new AbortController());
      this.memberSearching = true;
      try {
        const result = await this.api(
          `/servers/${server}/members?query=${encodeURIComponent(query)}`,
          undefined,
          request.signal,
        );
        if (epoch !== this.memberSearchEpoch || server !== this.selected)
          return;
        this.memberMatches = result.members;
        this.memberMatchesOpen =
          this.memberFocused && result.members.length > 0;
      } catch (error: any) {
        if (epoch === this.memberSearchEpoch && error.name !== 'AbortError')
          this.memberSearchError = error.message;
      } finally {
        if (epoch === this.memberSearchEpoch) this.memberSearching = false;
      }
    }, 300);
  }
  closeMemberMatches() {
    this.memberFocused = false;
    this.memberMatchesOpen = false;
    this.memberMatchIndex = -1;
  }
  memberSearchKey(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      this.closeMemberMatches();
      return;
    }
    if (!this.memberMatches.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.memberMatchesOpen = true;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      this.memberMatchIndex =
        (this.memberMatchIndex + step + this.memberMatches.length) %
        this.memberMatches.length;
      requestAnimationFrame(() => {
        const menu = document.getElementById('member-matches');
        const option = document.getElementById('member-match-' + this.memberMatchIndex);
        if (!menu || !option) return;
        const top = menu.getBoundingClientRect().top + menu.clientTop;
        const bottom = top + menu.clientHeight;
        const rect = option.getBoundingClientRect();
        if (rect.top < top) menu.scrollTop -= top - rect.top;
        else if (rect.bottom > bottom) menu.scrollTop += rect.bottom - bottom;
      });
    } else if (
      event.key === 'Enter' &&
      this.memberMatchesOpen &&
      this.memberMatchIndex >= 0
    ) {
      event.preventDefault();
      void this.chooseMember(this.memberMatches[this.memberMatchIndex]);
    }
  }
  async chooseMember(member: any) {
    this.resetMemberSearch();
    this.memberSelection = member;
    this.memberId = member.id;
    this.memberQuery =
      member.name === member.username
        ? '@' + member.username
        : `${member.name} (@${member.username})`;
    await this.lookup();
  }
  async lookup(check = false) {
    if (this.busy) return;
    let identifier = check
      ? this.member?.id
      : this.memberSelection?.id || this.memberQuery.trim();
    if (!identifier) return;
    this.memberMatchesOpen = false;
    this.memberSearchRequest?.abort();
    clearTimeout(this.memberSearchTimer);
    this.memberSearchEpoch++;
    this.memberSearching = false;
    await this.run(async () => {
      if (
        !check &&
        !this.memberSelection &&
        identifier.length >= 42 &&
        /^(0x|bc1)/i.test(identifier)
      ) {
        const result = await this.api(
          `/servers/${this.selected}/members?query=${encodeURIComponent(identifier)}`,
        );
        if (result.members.length > 1) {
          this.memberMatches = result.members;
          this.memberMatchIndex = -1;
          this.memberMatchesOpen = true;
          this.memberSearchError =
            'This wallet matches several members. Choose the account to look up.';
          requestAnimationFrame(() =>
            document.getElementById('member-lookup')?.focus(),
          );
          return;
        }
        if (result.members.length === 1) identifier = result.members[0].id;
      }
      const path = `/servers/${this.selected}/members/${encodeURIComponent(identifier)}`;
      this.member = await this.api(
        check ? path + '/check' : path,
        check ? { request_id: crypto.randomUUID() } : undefined,
      );
      this.memberId = this.member.id;
      this.walletAuditResult = null;
      this.walletRestriction = null;
    });
  }
  async retry(item: any) {
    await this.run(async () => {
      await this.api(`/servers/${this.selected}/jobs/${item.id}/retry`, {
        request_id: crypto.randomUUID(),
      });
      await this.loadActivity();
      this.notice = 'Fresh role check queued.';
    });
  }
  reviewWalletRestriction(wallet: any) {
    if (this.busy || !this.member) return;
    this.walletRestriction = {
      address: wallet.address,
      blocked: !wallet.blocked,
      reason: '',
      request_id: crypto.randomUUID(),
      server: this.selected,
      memberId: this.member.id,
    };
  }
  changeWalletBlockReason() {
    if (this.walletRestriction)
      this.walletRestriction.request_id = crypto.randomUUID();
  }
  async saveWalletRestriction() {
    const draft = this.walletRestriction;
    if (!draft || this.busy) return;
    await this.run(async () => {
      if (this.selected !== draft.server || this.member?.id !== draft.memberId)
        throw new Error(
          'Look up this member again before updating wallet restrictions.',
        );
      const result = await this.api(
        `/servers/${draft.server}/members/${draft.memberId}/wallet-block`,
        {
          address: draft.address,
          blocked: draft.blocked,
          reason: draft.reason.trim(),
          request_id: draft.request_id,
        },
      );
      for (const wallet of [
        ...this.member.wallets,
        ...(this.member.removed_wallets || []),
      ])
        if (wallet.address === result.address) {
          wallet.blocked = result.blocked;
          wallet.block = result.blocked
            ? { reason: draft.reason.trim() || null }
            : null;
        }
      this.walletRestriction = null;
      this.notice = `Wallet ${result.blocked ? 'blocked' : 'unblocked'} in ${this.data.server.name}.${result.jobs ? ' Earned-role checks queued. See Audit Log → Role checks.' : ''}`;
    });
  }
  async fix() {
    if (
      !confirm(
        'Recheck and repair this member’s previously earned roles? Never-earned roles require the member to verify.',
      )
    )
      return;
    await this.run(async () => {
      await this.api(
        `/servers/${this.selected}/members/${this.member.id}/fix`,
        { request_id: crypto.randomUUID() },
      );
      this.notice =
        'Member role repair queued. See Audit Log → Role checks for its result.';
    });
  }
}
