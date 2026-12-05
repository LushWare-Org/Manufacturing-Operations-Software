/**
 * Skills, certification validity and qualification evaluation (plan §4.2–§4.4).
 * Pure functions: callers load requirements, employee skills and certificates.
 */
import type {
  AssignmentRole,
  CertificationValidity,
  QualificationProblem,
  QualificationStatus,
} from '@mom/contracts';
import { addMonths, daysBetween } from './time';

export interface CertificationFacts {
  id: string;
  certification_type_id: string;
  issued_on: string;
  expires_on: string | null;
  verification_status: 'pending' | 'verified' | 'rejected';
  status: 'active' | 'superseded' | 'revoked';
}

/** Valid on day d ⇔ active ∧ verified ∧ issued_on ≤ d ∧ (no expiry ∨ expires_on ≥ d). */
export function certificationValidOn(c: CertificationFacts, day: string): boolean {
  return (
    c.status === 'active' &&
    c.verification_status === 'verified' &&
    c.issued_on <= day &&
    (c.expires_on === null || c.expires_on >= day)
  );
}

/** Display status of a certificate on `today` (expiring = within `warningDays`). */
export function certificationValidity(
  c: CertificationFacts,
  today: string,
  warningDays: number,
): { validity: CertificationValidity; daysToExpiry: number | null } {
  const daysToExpiry = c.expires_on ? daysBetween(today, c.expires_on) : null;
  if (c.status === 'revoked') return { validity: 'revoked', daysToExpiry };
  if (c.status === 'superseded') return { validity: 'superseded', daysToExpiry };
  if (c.verification_status === 'rejected') return { validity: 'rejected', daysToExpiry };
  if (daysToExpiry !== null && daysToExpiry < 0) return { validity: 'expired', daysToExpiry };
  if (c.verification_status === 'pending')
    return { validity: 'pending_verification', daysToExpiry };
  if (c.issued_on > today) return { validity: 'not_yet_valid', daysToExpiry };
  if (daysToExpiry !== null && daysToExpiry <= warningDays) {
    return { validity: 'expiring', daysToExpiry };
  }
  return { validity: 'valid', daysToExpiry };
}

export const defaultExpiry = (issuedOn: string, validityMonths: number | null) =>
  validityMonths ? addMonths(issuedOn, validityMonths) : null;

export interface SkillFacts {
  skill_id: string;
  level_rank: number;
  status: 'active' | 'lapsed' | 'revoked';
  valid_until: string | null;
}

export const skillValidOn = (s: SkillFacts, day: string) =>
  s.status === 'active' && (s.valid_until === null || s.valid_until >= day);

export interface RequirementFacts {
  id: string;
  requirement_type: 'skill' | 'certification' | 'headcount';
  skill_id: string | null;
  min_level_rank: number | null;
  certification_type_id: string | null;
  assignment_role: AssignmentRole | null;
  is_mandatory: boolean;
  /** Display code/name of the skill or certification type. */
  code: string;
  name: string;
  min_level_name?: string | null;
}

export interface UnmetRequirement {
  requirement_id: string;
  requirement_type: 'skill' | 'certification' | 'headcount';
  code: string;
  name: string;
  problem: QualificationProblem;
  detail: string;
}

export interface QualificationOutcome {
  status: QualificationStatus;
  unmet: UnmetRequirement[];
  requirementIds: string[];
}

/** Requirements that apply to `role` (role-less ones apply to everyone). */
export function applicableRequirements<T extends RequirementFacts>(
  requirements: T[],
  role: AssignmentRole | null | undefined,
): T[] {
  return requirements.filter(
    (r) =>
      r.requirement_type !== 'headcount' &&
      r.is_mandatory &&
      (r.assignment_role === null || !role || r.assignment_role === role),
  );
}

/**
 * Evaluate mandatory skill and certification requirements on every day in `days` (window start
 * and end): a certificate that expires mid-task fails. Headcount requirements are coverage only.
 */
export function evaluateQualification(
  requirements: RequirementFacts[],
  skills: SkillFacts[],
  certifications: CertificationFacts[],
  role: AssignmentRole | null | undefined,
  days: string[],
): QualificationOutcome {
  const applicable = applicableRequirements(requirements, role);
  if (applicable.length === 0) return { status: 'not_required', unmet: [], requirementIds: [] };
  const unmet: UnmetRequirement[] = [];
  const bySkill = new Map(skills.map((s) => [s.skill_id, s]));
  for (const r of applicable) {
    const base = {
      requirement_id: r.id,
      requirement_type: r.requirement_type,
      code: r.code,
      name: r.name,
    };
    if (r.requirement_type === 'skill' && r.skill_id) {
      const s = bySkill.get(r.skill_id);
      const min = r.min_level_rank ?? 1;
      const level = r.min_level_name ? `${r.min_level_name} (${min})` : `level ${min}`;
      if (!s || s.status === 'revoked') {
        unmet.push({ ...base, problem: s ? 'revoked' : 'missing', detail: `Requires ${level}` });
      } else if (s.level_rank < min) {
        unmet.push({
          ...base,
          problem: 'insufficient_level',
          detail: `Has level ${s.level_rank}, requires ${level}`,
        });
      } else if (!days.every((d) => skillValidOn(s, d))) {
        unmet.push({
          ...base,
          problem: 'expired',
          detail: s.valid_until ? `Assessment valid until ${s.valid_until}` : 'Skill lapsed',
        });
      }
    } else if (r.requirement_type === 'certification' && r.certification_type_id) {
      const candidates = certifications.filter(
        (c) => c.certification_type_id === r.certification_type_id,
      );
      if (candidates.some((c) => days.every((d) => certificationValidOn(c, d)))) continue;
      const live = candidates.filter((c) => c.status === 'active');
      let problem: QualificationProblem = 'missing';
      let detail = 'No certificate on record';
      if (live.some((c) => c.verification_status !== 'verified')) {
        problem = 'not_verified';
        detail = 'Certificate is not verified';
      } else if (live.length > 0) {
        problem = 'expired';
        const latest = live
          .map((c) => c.expires_on ?? '')
          .sort()
          .at(-1);
        detail = latest
          ? `Certificate valid until ${latest}`
          : 'Certificate not valid for the period';
      } else if (candidates.some((c) => c.status === 'revoked')) {
        problem = 'revoked';
        detail = 'Certificate revoked';
      }
      unmet.push({ ...base, problem, detail });
    }
  }
  return {
    status: unmet.length === 0 ? 'qualified' : 'not_qualified',
    unmet,
    requirementIds: applicable.map((r) => r.id),
  };
}
