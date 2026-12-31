import { PortalDraftsService } from './portal-drafts.service';
import { inject, Injectable } from '@angular/core';

const ADMIN_VIEW_COOKIE = 'bouncer_admin_view';

@Injectable({ providedIn: 'root' })
export class PortalSessionService {
  private readonly drafts = inject(PortalDraftsService);
  user: { id: string; name: string } | null = null;
  csrf = '';
  configured = false;
  operator = false;
  /** Bouncer Operator, even while viewing the Control Room as an admin. */
  operatorAvailable = false;
  ready = false;
  busy = false;
  error = '';
  private pending?: Promise<void>;

  load(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (!this.pending) {
      this.pending = this.readSession().finally(() => {
        this.pending = undefined;
      });
    }
    return this.pending;
  }

  private async readSession() {
    this.error = '';
    try {
      const response = await fetch('/api/portal/session', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const session = await response.json();
      if (!response.ok) throw new Error('Could not load Discord sign-in.');
      this.user = session.user;
      this.operator = session.operator === true;
      this.operatorAvailable = session.operator_available === true;
      this.csrf = session.csrf || '';
      this.configured = !!session.configured;
      this.ready = true;
    } catch (error) {
      this.error =
        'Could not load Discord sign-in. Please reload to try again.';
      throw error;
    }
  }

  clear() {
    this.drafts.clear();
    this.user = null;
    this.operator = false;
    this.operatorAvailable = false;
    this.csrf = '';
    this.error = '';
  }

  /** An operator sees the Control Room as an ordinary admin in this browser. The cookie only removes access. */
  get adminView() {
    return document.cookie.split(';').some(part => part.trim() === ADMIN_VIEW_COOKIE + '=1');
  }
  setAdminView(on: boolean) {
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = on ? `${ADMIN_VIEW_COOKIE}=1; Path=/; SameSite=Strict${secure}`
      : `${ADMIN_VIEW_COOKIE}=; Path=/; Max-Age=0; SameSite=Strict${secure}`;
  }

  async logout() {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      const response = await fetch('/api/portal/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': this.csrf,
        },
        body: '{}',
      });
      if (!response.ok && response.status !== 401)
        throw new Error('Sign-out failed.');
      this.clear();
    } catch {
      this.error = 'Could not sign out. Please try again.';
    } finally {
      this.busy = false;
    }
  }
}
