import { BouncerLogService } from './bouncer-log.service';
import { Inject, Injectable } from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import { Guild, GuildMember } from 'discord.js';

@Injectable()
export class RoleActionService {
  constructor(@Inject('SUPABASE_CLIENT') private readonly db: SupabaseClient,
    private readonly activityLog?: BouncerLogService) {}

  /** One read for a recommendation list, rather than one query per role. */
  async blockedRoleIds(member: GuildMember): Promise<Set<string>> {
    const { data, error } = await this.db.from('verifier_role_actions')
      .select('trigger_role_id,remove_role_ids').eq('server_id', member.guild.id);
    if (error || !Array.isArray(data)) throw new Error('Could not check role actions.');
    const blocked = new Set<string>();
    for (const policy of data) {
      if (!Array.isArray(policy.remove_role_ids)) throw new Error('Invalid role action.');
      if (member.roles.cache.has(policy.trigger_role_id))
        for (const roleId of policy.remove_role_ids) blocked.add(roleId);
    }
    return blocked;
  }

  async blockedBy(member: GuildMember, role: string): Promise<boolean> {
    const { data, error } = await this.db
      .from('verifier_role_actions')
      .select('trigger_role_id')
      .eq('server_id', member.guild.id)
      .contains('remove_role_ids', [role]);
    if (error || !Array.isArray(data))
      throw new Error('Could not check role actions. Try again shortly.');
    return data.some((policy) =>
      member.roles.cache.has(policy.trigger_role_id),
    );
  }

  async enforce(guild: Guild, user: string, trigger: string) {
    const result = { checked: 0, removed: 0, restored: 0, errors: 0 };
    const { data, error } = await this.db
      .from('verifier_role_actions')
      .select('remove_role_ids,restore_on_loss')
      .eq('server_id', guild.id)
      .eq('trigger_role_id', trigger)
      .maybeSingle();
    if (error) throw new Error('Could not load role action.');
    if (!data) return result;
    let member: GuildMember;
    try {
      member = await guild.members.fetch({ user, force: true });
    } catch (error) {
      if (error?.code === 10007) return result;
      throw error;
    }
    if (!member.roles.cache.has(trigger))
      return data.restore_on_loss ? this.restore(guild, user, member, trigger, result) : result;
    // An excluded trigger must not cascade removals before its own pending
    // action removes it.
    if (await this.blockedBy(member, trigger)) return result;
    await guild.roles.fetch();
    for (const id of data.remove_role_ids) {
      // Fetch current state again after each request; a removed trigger cancels
      // remaining work, and a deleted policy never authorizes new removals.
      const live = await this.db
        .from('verifier_role_actions')
        .select('remove_role_ids')
        .eq('server_id', guild.id)
        .eq('trigger_role_id', trigger)
        .maybeSingle();
      if (live.error) throw new Error('Could not confirm role action.');
      member = await guild.members.fetch({ user, force: true });
      if (
        !member.roles.cache.has(trigger) ||
        !live.data?.remove_role_ids.includes(id)
      )
        continue;
      result.checked++;
      try {
        if (member.roles.cache.has(id)) {
          const role = guild.roles.cache.get(id);
          if (!role?.editable || role.managed || role.id === guild.id)
            throw new Error('Role is not manageable.');
          await member.roles.remove(
            role,
            `Bouncer role action: gained ${trigger}`,
          );
          result.removed++;
          await this.activityLog?.record(guild.id, user, 'role_removed', 'background', id);
        }
        const saved = await this.db
          .from('verifier_user_roles')
          .update({ status: 'revoked', updated_at: new Date().toISOString() })
          .eq('server_id', guild.id)
          .eq('user_id', user)
          .eq('role_id', id);
        if (saved.error) throw new Error('Could not record role action.');
      } catch {
        result.errors++;
      }
    }
    return result;
  }

  /** Give back an opted-in action's roles after the member lost its trigger. */
  private async restore(guild: Guild, user: string, member: GuildMember, trigger: string,
    result: { checked: number; removed: number; restored: number; errors: number }) {
    // A saved active assignment means the trigger is being granted or its
    // Discord removal failed; restoring now would undo the action.
    const held = await this.db.from('verifier_user_roles').select('role_id')
      .eq('server_id', guild.id).eq('user_id', user).eq('role_id', trigger).eq('status', 'active').limit(1);
    if (held.error || !Array.isArray(held.data)) throw new Error('Could not confirm role assignment.');
    if (held.data.length) return result;
    await guild.roles.fetch();
    const live = await this.db.from('verifier_role_actions').select('remove_role_ids,restore_on_loss')
      .eq('server_id', guild.id).eq('trigger_role_id', trigger).maybeSingle();
    if (live.error) throw new Error('Could not confirm role action.');
    for (const id of live.data?.restore_on_loss ? live.data.remove_role_ids : []) {
      member = await guild.members.fetch({ user, force: true });
      if (member.roles.cache.has(trigger) || member.roles.cache.has(id)) continue;
      result.checked++;
      try {
        // Another held trigger still excludes this role.
        if (await this.blockedBy(member, id)) continue;
        const role = guild.roles.cache.get(id);
        if (!role) continue; // Deleted roles cannot be restored.
        if (!role.editable || role.managed || role.id === guild.id)
          throw new Error('Role is not manageable.');
        await member.roles.add(role, `Bouncer role action: lost ${trigger}`);
        result.restored++;
        await this.activityLog?.record(guild.id, user, 'role_added', 'background', id);
      } catch {
        result.errors++;
      }
    }
    return result;
  }
}
