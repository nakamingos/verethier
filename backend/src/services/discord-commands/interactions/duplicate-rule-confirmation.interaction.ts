import { counterpartyRuleLabel, isTokenAmountRule } from '@/utils/counterparty-rule.util';
import { solanaRuleLabel } from '@/utils/solana-rule.util';
import { tezosRuleLabel } from '@/utils/tezos-rule.util';
import { ruleTraits, traitFilterLabel , singleTrait } from '@/utils/trait-filter.util';
import { tokenRuleScope, tokenAmount, tokenMinimum } from '@/utils/erc20-rule.util';
import { nftRuleScope } from '@/utils/nft-rule.util';
import { stampRuleLabel } from '@/utils/stamp-rule.util';
import { ordinalRuleScope } from '@/utils/ordinal-rule.util';
import { inscriptionRuleScope } from '@/utils/inscription-rule.util';
import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { ChatInputCommandInteraction, TextChannel, Role, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, MessageFlags } from 'discord.js';
import { AdminFeedback } from '../../utils/admin-feedback.util';
import { RuleConfirmationInteractionHandler } from './rule-confirmation.interaction';

@Injectable()
export class DuplicateRuleConfirmationInteractionHandler {
  private readonly logger = new Logger(DuplicateRuleConfirmationInteractionHandler.name);
  private pendingRules: Map<string, any> = new Map();
  private cancelledRules: Map<string, any> = new Map();

  constructor(
    @Inject(forwardRef(() => RuleConfirmationInteractionHandler))
    private readonly ruleConfirmationHandler: RuleConfirmationInteractionHandler
  ) {}

  storeRuleData(chainId: string, ruleData: any): void {
    this.pendingRules.set(chainId, ruleData);
  }

  getPendingRule(chainId: string): any {
    return this.pendingRules.get(chainId);
  }

  deletePendingRule(chainId: string): void {
    this.pendingRules.delete(chainId);
  }

  storeCancelledRule(chainId: string, ruleData: any): void {
    this.cancelledRules.set(chainId, ruleData);
  }

  getCancelledRule(chainId: string): any {
    return this.cancelledRules.get(chainId);
  }

  deleteCancelledRule(chainId: string): void {
    this.cancelledRules.delete(chainId);
  }

  createDuplicateRuleButtons(chainId: string): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>()
      .addComponents(
        new ButtonBuilder()
          .setCustomId(`confirm_duplicate_${chainId}`)
          .setLabel('Create Anyway')
          .setStyle(ButtonStyle.Danger)
          .setEmoji('✅'),
        new ButtonBuilder()
          .setCustomId(`cancel_duplicate_${chainId}`)
          .setLabel('Cancel')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('❌')
      );
  }

  createUndoRemovalButton(chainId: string, type: 'removal' | 'cancellation'): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>()
      .addComponents(
        new ButtonBuilder()
          .setCustomId(`undo_${type}_${chainId}`)
          .setLabel('Undo')
          .setStyle(ButtonStyle.Primary)
          .setEmoji('↩️')
      );
  }

  setupDuplicateRuleButtonHandler(
    interaction: ChatInputCommandInteraction,
    chainId: string,
    onConfirm: (ruleData: any) => Promise<void>,
    onCancel: (ruleData: any) => Promise<void>
  ): void {
    const filter = (i: any) => 
      (i.customId === `confirm_duplicate_${chainId}` || i.customId === `cancel_duplicate_${chainId}`) && 
      i.user.id === interaction.user.id;
    const collector = interaction.channel?.createMessageComponentCollector({ 
      filter, 
      time: 60000,
      componentType: ComponentType.Button
    });

    collector?.on('collect', async (i) => {
      try {
        this.logger.debug(`Processing duplicate rule button interaction: ${i.customId}`);
        
        // Acknowledge the interaction first to prevent "interaction failed" errors
        if (!i.replied && !i.deferred) {
          await i.deferUpdate();
          this.logger.debug(`Deferred update for interaction: ${i.customId}`);
        }

        if (i.customId === `confirm_duplicate_${chainId}`) {
          const ruleData = this.getPendingRule(chainId);
          if (ruleData) {
            // Store confirmation data for undo functionality before proceeding
            this.ruleConfirmationHandler.storeConfirmationData(chainId, {
              ruleId: ruleData.id || 'pending', // Will be updated after creation
              serverId: ruleData.serverId,
              wasNewlyCreated: ruleData.wasNewlyCreated || false
            });
            
            await onConfirm(ruleData);
            this.deletePendingRule(chainId);
          }
        } else if (i.customId === `cancel_duplicate_${chainId}`) {
          const ruleData = this.getPendingRule(chainId);
          if (ruleData) {
            this.storeCancelledRule(chainId, ruleData);
            await onCancel(ruleData);
            this.deletePendingRule(chainId);
          }
        }
        collector.stop();
      } catch (error) {
        this.logger.error('Error handling duplicate rule button interaction:', error);
        
        // Try to respond with error if interaction hasn't been acknowledged
        try {
          if (!i.replied && !i.deferred) {
            await i.reply({
              content: AdminFeedback.simple(`Error: ${error.message}`, true),
              flags: MessageFlags.Ephemeral
            });
          } else if (i.replied) {
            await i.followUp({
              content: AdminFeedback.simple(`Error: ${error.message}`, true),
              flags: MessageFlags.Ephemeral
            });
          }
        } catch (responseError) {
          this.logger.error('Failed to send error response:', responseError);
        }
      }
    });

    collector?.on('end', (collected) => {
      if (collected.size === 0) {
        // Timeout - clean up pending rule and newly created role if needed
        const ruleData = this.getPendingRule(chainId);
        if (ruleData && ruleData.wasNewlyCreated && ruleData.role) {
          try {
            ruleData.role.delete('Rule creation timed out').catch((error: any) => {
              this.logger.error(`Failed to delete newly created role ${ruleData.role.name} on timeout:`, error);
            });
            this.logger.log(`Deleted newly created role ${ruleData.role.name} due to timeout`);
          } catch (error) {
            this.logger.error(`Error deleting newly created role on timeout:`, error);
          }
        }
        
        this.deletePendingRule(chainId);
        const timeoutMessage = ruleData && ruleData.wasNewlyCreated 
          ? 'Rule creation was cancelled due to timeout. The newly created role has been removed.'
          : 'Rule creation was cancelled due to timeout.';
        
        interaction.editReply({
          embeds: [AdminFeedback.warning('Request Timed Out', timeoutMessage)],
          components: []
        }).catch((error) => {
          this.logger.warn('Failed to update interaction after timeout:', error);
        });
      }
    });
  }

  setupCancellationButtonHandler(
    interaction: ChatInputCommandInteraction,
    chainId: string,
    onUndo: (ruleData: any) => Promise<void>
  ): void {
    const filter = (i: any) => 
      i.customId.startsWith('undo_cancellation_') && 
      i.user.id === interaction.user.id;
    const collector = interaction.channel?.createMessageComponentCollector({ 
      filter, 
      time: 300000, // 5 minutes
      componentType: ComponentType.Button
    });

    collector?.on('collect', async (i) => {
      try {
        // Acknowledge the interaction first to prevent "interaction failed" errors
        if (!i.replied && !i.deferred) {
          await i.deferUpdate();
        }

        if (i.customId.startsWith('undo_cancellation_')) {
          const buttonChainId = i.customId.replace('undo_cancellation_', '');
          const ruleData = this.getCancelledRule(buttonChainId);
          if (ruleData) {
            await onUndo(ruleData);
            this.deleteCancelledRule(buttonChainId);
          }
        }
        collector.stop();
      } catch (error) {
        this.logger.error('Error handling cancellation undo interaction:', error);
        
        // Try to respond with error if interaction hasn't been acknowledged
        try {
          if (!i.replied && !i.deferred) {
            await i.reply({
              content: AdminFeedback.simple(`Error: ${error.message}`, true),
              flags: MessageFlags.Ephemeral
            });
          } else if (i.replied) {
            await i.followUp({
              content: AdminFeedback.simple(`Error: ${error.message}`, true),
              flags: MessageFlags.Ephemeral
            });
          }
        } catch (responseError) {
          this.logger.error('Failed to send error response:', responseError);
        }
      }
    });

    collector?.on('end', (collected) => {
      if (collected.size === 0) {
        // Timeout - clean up
        this.deleteCancelledRule(chainId);
        this.logger.debug(`Cancellation undo collector timed out for chain ${chainId}`);
      }
    });
  }

  createRuleInfoFields(rule: any): Array<{name: string, value: string, inline: boolean}> {
    const fields: { name: string; value: any; inline: boolean }[] = [];
    
    // Collection
    if (['erc20','solana_token'].includes(rule.asset_type)) {
      fields.push({ name: '**Token**', value: tokenRuleScope(rule), inline: false });
      fields.push({ name: rule.asset_type === 'solana_token' ? '**Mint**' : '**Contract**', value: rule.asset_type === 'solana_token' ? rule.solana_criteria.mint : rule.contract_address, inline: false });
      fields.push({ name: '**Min Balance**', value: tokenAmount(rule, tokenMinimum(rule)), inline: true });
    } else if (rule.asset_type === 'stamp') {
      fields.push({name:'**Stamps**',value:stampRuleLabel(rule).slice(0,1024),inline:false});
    } else if (rule.asset_type === 'counterparty') {
      fields.push({name:'**Counterparty**',value:counterpartyRuleLabel(rule).slice(0,1024),inline:false});
      if (isTokenAmountRule(rule)) fields.push({ name: '**Min Balance**', value: tokenAmount(rule, tokenMinimum(rule)), inline: true });
    } else if (rule.asset_type === 'solana_nft') {
      fields.push({name:'**Solana scope**',value:solanaRuleLabel(rule).slice(0,1024),inline:false});
    } else if (rule.asset_type === 'tezos_nft') {
      fields.push({name:'**Tezos**',value:tezosRuleLabel(rule).slice(0,1024),inline:false});
    } else if (rule.inscription_criteria) {
      fields.push({ name: '**Inscriptions**', value: inscriptionRuleScope(rule), inline: false });
    } else if (rule.asset_type === 'nft') {
      fields.push({ name: '**Collection**', value: nftRuleScope(rule), inline: false });
      fields.push({ name: '**Contract**', value: rule.contract_address, inline: false });
    } else if (rule.asset_type === 'ordinal') {
      fields.push({ name: '**Collection**', value: ordinalRuleScope(rule), inline: false });
    } else if (rule.slug) {
      fields.push({
        name: '**Collection**',
        value: rule.slug,
        inline: true
      });
    }
    
    // Attribute
    if (!rule.inscription_criteria && !['nft', 'ordinal', 'erc20','solana_nft','solana_token','stamp','counterparty','tezos_nft'].includes(rule.asset_type) && singleTrait(rule).key && singleTrait(rule).value) {
      const formatAttribute = (key: string, value: string) => {
        if (key !== 'ALL' && value !== 'ALL') return `${key}=${value}`;
        if (key !== 'ALL' && value === 'ALL') return `${key} (any value)`;
        if (key === 'ALL' && value !== 'ALL') return `ALL=${value}`;
        return 'ALL';
      };
      
      fields.push({
        name: '**Attribute**',
        value: ruleTraits(rule) ? traitFilterLabel(rule) : formatAttribute(singleTrait(rule).key, singleTrait(rule).value),
        inline: true
      });
    }
    
    // Min Items
    if (!['erc20','solana_token'].includes(rule.asset_type) && rule.min_items != null) {
      fields.push({
        name: '**Min Items**',
        value: rule.min_items.toString(),
        inline: true
      });
    }
    
    return fields.map(field => field.value.length > 1024 ? {...field, value: 'See the Control Room or /setup list-rules for the complete criteria.'} : field);
  }
}
