/**
 * Declarative state machines for lifecycle entities.
 *
 * Every lifecycle entity (production order, MWO, item, ...) declares its legal
 * transitions as data. State changes happen only through named actions, never
 * by assigning `status` directly (docs/04 §4.6).
 */
import { InvalidStateTransition } from './errors';

export interface Transition<S extends string, A extends string = string> {
  action: A;
  from: readonly S[];
  to: S;
}

export class StateMachine<S extends string, A extends string = string> {
  private readonly byAction = new Map<A, Transition<S, A>>();

  constructor(
    readonly entity: string,
    transitions: readonly Transition<S, A>[],
  ) {
    for (const t of transitions) {
      if (this.byAction.has(t.action)) {
        throw new Error(`duplicate action '${t.action}' in ${entity} state machine`);
      }
      this.byAction.set(t.action, t);
    }
  }

  /** Target state for `action` from `current`, or throw INVALID_STATE_TRANSITION. */
  target(current: S, action: string): S {
    const transition = this.byAction.get(action as A);
    if (!transition) {
      throw new InvalidStateTransition(`${this.entity} has no action '${action}'`, {
        details: { entity: this.entity, action, from: current },
      });
    }
    if (!transition.from.includes(current)) {
      throw new InvalidStateTransition(`Cannot ${action} ${this.entity} in state ${current}`, {
        details: {
          entity: this.entity,
          action,
          from: current,
          allowed_from: [...transition.from].sort(),
        },
      });
    }
    return transition.to;
  }

  allowedActions(current: S): A[] {
    return [...this.byAction.values()]
      .filter((t) => t.from.includes(current))
      .map((t) => t.action)
      .sort();
  }

  get actions(): A[] {
    return [...this.byAction.keys()].sort();
  }
}
