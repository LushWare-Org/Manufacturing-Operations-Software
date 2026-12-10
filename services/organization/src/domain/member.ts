/**
 * Membership: a user (profile) in an organization. Role assignments are child
 * rows (member_role) managed by the application layer under the RBAC rules.
 *
 *   active ⇄ suspended ; active|suspended → removed ; removed → active (re-invited)
 */
import type { MemberAction, MemberStatus } from '@mom/contracts';
import { AggregateRoot, StateMachine, uuid7, type AggregateMeta } from '@mom/kernel';

type MemberTransition = MemberAction | 'rejoin';

export const MEMBER_LIFECYCLE = new StateMachine<MemberStatus, MemberTransition>('Member', [
  { action: 'suspend', from: ['active'], to: 'suspended' },
  { action: 'reactivate', from: ['suspended'], to: 'active' },
  { action: 'remove', from: ['active', 'suspended'], to: 'removed' },
  { action: 'rejoin', from: ['removed'], to: 'active' },
]);

const META: AggregateMeta = {
  aggregateType: 'Member',
  eventPrefix: 'mom.organization.member',
  publishesState: false,
};

export interface MemberState {
  id: string;
  tenantId: string;
  userId: string;
  status: MemberStatus;
  joinedAt: Date;
  invitedBy: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export class Member extends AggregateRoot {
  readonly meta = META;
  readonly userId: string;
  status: MemberStatus;
  joinedAt: Date;
  invitedBy: string | null;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: MemberState) {
    super(s.id, s.tenantId, s.version);
    this.userId = s.userId;
    this.status = s.status;
    this.joinedAt = s.joinedAt;
    this.invitedBy = s.invitedBy;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(state: MemberState): Member {
    return new Member(state);
  }

  static join(input: {
    tenantId: string;
    userId: string;
    invitedBy: string | null;
    now: Date;
    via: 'creation' | 'invitation' | 'provisioning';
  }): Member {
    const m = new Member({
      id: uuid7(),
      tenantId: input.tenantId,
      userId: input.userId,
      status: 'active',
      joinedAt: input.now,
      invitedBy: input.invitedBy,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.userId,
      updatedBy: input.userId,
    });
    m.markNew();
    m.recordTransition('join', null, 'active', input.now);
    m.recordEvent('joined', input.now, {
      member_id: m.id,
      user_id: m.userId,
      via: input.via,
      invited_by: input.invitedBy,
    });
    return m;
  }

  /** A removed member accepted a new invitation: same row, history kept. */
  rejoin(invitedBy: string, now: Date): void {
    this.transition('rejoin', now, null, this.userId);
    this.joinedAt = now;
    this.invitedBy = invitedBy;
  }

  apply(action: MemberAction, now: Date, reason: string | null, actorId: string): void {
    this.transition(action, now, reason, actorId);
  }

  private transition(action: MemberTransition, now: Date, reason: string | null, actorId: string) {
    const previous = this.status;
    this.status = MEMBER_LIFECYCLE.target(previous, action);
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordTransition(action, previous, this.status, now, reason);
    this.recordEvent('status_changed', now, {
      member_id: this.id,
      user_id: this.userId,
      from: previous,
      to: this.status,
      reason,
    });
  }

  /** Record a change of role assignments (rows are written by the repository). */
  rolesChanged(
    added: { role_id: string; site_id: string | null }[],
    removed: { role_id: string; site_id: string | null }[],
    now: Date,
    actorId: string,
  ): void {
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordEvent('roles_changed', now, {
      member_id: this.id,
      user_id: this.userId,
      added,
      removed,
    });
  }

  /**
   * Full access snapshot (user, name, status, every role assignment with its code and plant),
   * recorded after any change of membership or roles. Workflow resolves approvers from it
   * (docs/DEV_SECTIONS/J-workflow-approval-management.md §1.3).
   */
  accessChanged(
    snapshot: {
      email: string | null;
      fullName: string | null;
      assignments: {
        role_id: string;
        role_code: string;
        role_name: string;
        site_id: string | null;
      }[];
    },
    now: Date,
  ): void {
    this.recordEvent('access_changed', now, {
      member_id: this.id,
      user_id: this.userId,
      email: snapshot.email,
      full_name: snapshot.fullName,
      status: this.status,
      assignments: snapshot.assignments,
    });
  }

  get allowedActions(): MemberAction[] {
    return MEMBER_LIFECYCLE.allowedActions(this.status).filter(
      (a): a is MemberAction => a !== 'rejoin',
    );
  }
}
