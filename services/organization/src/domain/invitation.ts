/**
 * Invitations. There is no bearer token: an invitation can only be answered by
 * the signed-in user whose verified email equals the invited email. Knowing the
 * invitation or organization id grants nothing.
 *
 *   pending → accepted | declined | revoked | expired
 */
import type { InvitationStatus } from '@mom/contracts';
import {
  AggregateRoot,
  Conflict,
  PermissionDenied,
  StateMachine,
  uuid7,
  type AggregateMeta,
} from '@mom/kernel';
import { clean } from './common';

type InvitationAction = 'accept' | 'decline' | 'revoke' | 'expire';

export const INVITATION_LIFECYCLE = new StateMachine<InvitationStatus, InvitationAction>(
  'Invitation',
  [
    { action: 'accept', from: ['pending'], to: 'accepted' },
    { action: 'decline', from: ['pending'], to: 'declined' },
    { action: 'revoke', from: ['pending'], to: 'revoked' },
    { action: 'expire', from: ['pending'], to: 'expired' },
  ],
);

export const INVITATION_TTL_DAYS = 7;

const META: AggregateMeta = {
  aggregateType: 'Invitation',
  eventPrefix: 'mom.organization.invitation',
  publishesState: false,
};

export interface InvitationState {
  id: string;
  tenantId: string;
  email: string;
  roleId: string;
  siteId: string | null;
  status: InvitationStatus;
  message: string | null;
  expiresAt: Date;
  invitedBy: string;
  respondedAt: Date | null;
  respondedBy: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export class Invitation extends AggregateRoot {
  readonly meta = META;
  readonly email: string;
  readonly roleId: string;
  readonly siteId: string | null;
  status: InvitationStatus;
  readonly message: string | null;
  readonly expiresAt: Date;
  readonly invitedBy: string;
  respondedAt: Date | null;
  respondedBy: string | null;
  readonly createdAt: Date;
  updatedAt: Date;

  private constructor(s: InvitationState) {
    super(s.id, s.tenantId, s.version);
    this.email = s.email;
    this.roleId = s.roleId;
    this.siteId = s.siteId;
    this.status = s.status;
    this.message = s.message;
    this.expiresAt = s.expiresAt;
    this.invitedBy = s.invitedBy;
    this.respondedAt = s.respondedAt;
    this.respondedBy = s.respondedBy;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
  }

  static rehydrate(state: InvitationState): Invitation {
    return new Invitation(state);
  }

  static create(input: {
    tenantId: string;
    email: string;
    roleId: string;
    siteId: string | null;
    message?: string | null;
    invitedBy: string;
    now: Date;
  }): Invitation {
    const inv = new Invitation({
      id: uuid7(),
      tenantId: input.tenantId,
      email: input.email.trim().toLowerCase(),
      roleId: input.roleId,
      siteId: input.siteId,
      status: 'pending',
      message: clean(input.message),
      expiresAt: new Date(input.now.getTime() + INVITATION_TTL_DAYS * 24 * 3600 * 1000),
      invitedBy: input.invitedBy,
      respondedAt: null,
      respondedBy: null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
    });
    inv.markNew();
    inv.recordTransition('create', null, 'pending', input.now);
    // The invitee's email is personal data: events carry the invitation id only.
    inv.recordEvent('created', input.now, {
      invitation_id: inv.id,
      role_id: inv.roleId,
      site_id: inv.siteId,
      invited_by: inv.invitedBy,
    });
    return inv;
  }

  isExpired(now: Date): boolean {
    return this.status === 'pending' && this.expiresAt.getTime() <= now.getTime();
  }

  /** The invitee answers. Enforces the email binding and expiry. */
  respond(
    answer: 'accept' | 'decline',
    invitee: { userId: string; email: string | null },
    now: Date,
  ): void {
    if (!invitee.email || invitee.email.toLowerCase() !== this.email) {
      throw new PermissionDenied('This invitation was sent to another email address', {
        code: 'INVITATION_EMAIL_MISMATCH',
      });
    }
    if (this.status !== 'pending') {
      throw new Conflict(`The invitation is ${this.status}`, { code: 'INVITATION_NOT_PENDING' });
    }
    if (this.isExpired(now)) {
      throw new Conflict('The invitation has expired', { code: 'INVITATION_EXPIRED' });
    }
    this.transition(answer, now, invitee.userId);
  }

  revoke(now: Date, actorId: string, reason: string | null): void {
    if (this.status !== 'pending') {
      throw new Conflict(`The invitation is ${this.status}`, { code: 'INVITATION_NOT_PENDING' });
    }
    this.transition('revoke', now, actorId, reason);
  }

  /** A pending invitation past its expiry is closed before a new one is sent. */
  expire(now: Date): void {
    if (!this.isExpired(now)) return;
    this.transition('expire', now, null);
  }

  private transition(
    action: InvitationAction,
    now: Date,
    actorId: string | null,
    reason: string | null = null,
  ) {
    const previous = this.status;
    this.status = INVITATION_LIFECYCLE.target(previous, action);
    this.respondedAt = now;
    this.respondedBy = actorId;
    this.updatedAt = now;
    this.recordTransition(action, previous, this.status, now, reason);
    this.recordEvent(this.status, now, { invitation_id: this.id, by: actorId });
  }
}
