/** Dependency-injection tokens. Injection is always explicit (`@Inject(TOKEN)`). */
export const DB = Symbol('mom.db');
export const BUS = Symbol('mom.bus');
export const AUTH = Symbol('mom.auth');
export const SETTINGS = Symbol('mom.settings');
export const CLOCK = Symbol('mom.clock');
