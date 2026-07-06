import { randomUUID } from 'node:crypto';
import { getDb } from '../schema.js';
import { emitEvent } from '../../events.js';
import { getSettings } from './settings.js';
import { diffCalendarDays, formatDateInTimeZone } from '../date-utils.js';

export interface Milestone {
  title: string;
  description: string;
  target_date: string;
  success_criteria: string;
  is_completed: boolean;
  completed_at?: string;
}

export interface TaskTemplate {
  title: string;
  description: string;
  instructions: string;
  task_type: 'daily' | 'optional';
  difficulty: number;
  estimated_duration: string;
  coin_reward: number;
  completion_criteria: string;
  completion_method: 'manual' | 'auto';
  tags: string[];
}

export interface DaySchedule {
  day: number;
  tasks: TaskTemplate[];
}

export interface Plan {
  id: string;
  goal_id: string;
  version: number;
  is_active: boolean;
  milestones: Milestone[];
  current_phase: string;
  task_template_pool: TaskTemplate[];
  cycle_days: number;
  cycle_start_date: string | null;
  daily_schedule: DaySchedule[];
  optional_template_pool: TaskTemplate[];
  replan_pending: boolean;
  created_reason: string;
  created_at: string;
}

function parsePlan(row: Record<string, unknown>): Plan {
  return {
    ...row,
    is_active: Boolean(row.is_active),
    replan_pending: Boolean(row.replan_pending),
    milestones: JSON.parse(row.milestones as string || '[]'),
    task_template_pool: JSON.parse(row.task_template_pool as string || '[]'),
    daily_schedule: JSON.parse(row.daily_schedule as string || '[]'),
    optional_template_pool: JSON.parse(row.optional_template_pool as string || '[]'),
    cycle_days: row.cycle_days as number ?? 7,
    cycle_start_date: row.cycle_start_date as string | null ?? null,
  } as Plan;
}

export function getActivePlan(goalId: string): Plan | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM plans WHERE goal_id = ? AND is_active = 1').get(goalId);
  return row ? parsePlan(row as Record<string, unknown>) : null;
}

export function getPlanHistory(goalId: string): Plan[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM plans WHERE goal_id = ? ORDER BY version DESC').all(goalId);
  return (rows as Record<string, unknown>[]).map(parsePlan);
}

export interface CreatePlanInput {
  goal_id: string;
  milestones?: Milestone[];
  current_phase?: string;
  task_template_pool?: TaskTemplate[];
  cycle_days?: number;
  daily_schedule?: DaySchedule[];
  optional_template_pool?: TaskTemplate[];
  created_reason?: string;
}

export function createPlan(input: CreatePlanInput): Plan {
  const db = getDb();
  const id = randomUUID();
  const today = formatDateInTimeZone(new Date(), getSettings().timezone);

  // Get next version number
  const lastVersion = (db.prepare('SELECT MAX(version) as v FROM plans WHERE goal_id = ?').get(input.goal_id) as { v: number | null }).v ?? 0;

  const optionalTemplates = input.optional_template_pool ?? [];

  db.transaction(() => {
    // Deactivate existing plan
    db.prepare('UPDATE plans SET is_active = 0 WHERE goal_id = ? AND is_active = 1').run(input.goal_id);

    db.prepare(`
      INSERT INTO plans (id, goal_id, version, is_active, milestones, current_phase, task_template_pool,
        cycle_days, cycle_start_date, daily_schedule, optional_template_pool, created_reason)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.goal_id,
      lastVersion + 1,
      JSON.stringify(input.milestones ?? []),
      input.current_phase ?? '',
      JSON.stringify(input.task_template_pool ?? []),
      input.cycle_days ?? 7,
      today,
      JSON.stringify(input.daily_schedule ?? []),
      JSON.stringify(optionalTemplates),
      input.created_reason ?? 'initial',
    );

    // Optional tasks are available for the whole active cycle, so materialize
    // them as pending task rows immediately when the plan is created. Do not
    // depend on getTodayTasks()/daily allocation as a side effect; a replan can
    // happen after today's daily tasks already exist, which would otherwise
    // leave optional_template_pool invisible in the active optional task list.
    for (const template of optionalTemplates) {
      db.prepare(`
        INSERT INTO tasks (id, plan_id, goal_id, title, description, instructions, task_type, difficulty,
          estimated_duration, due_date, coin_reward, completion_criteria, completion_method, tags)
        VALUES (?, ?, ?, ?, ?, ?, 'optional', ?, ?, NULL, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        id,
        input.goal_id,
        template.title,
        template.description ?? '',
        template.instructions ?? '',
        template.difficulty ?? 5,
        template.estimated_duration ?? '30 minutes',
        template.coin_reward ?? 10,
        template.completion_criteria ?? '',
        template.completion_method ?? 'manual',
        JSON.stringify(template.tags ?? []),
      );
    }
  })();

  const plan = getActivePlan(input.goal_id)!;
  emitEvent('plan_created', { entity_type: 'plan', entity_id: id, goal_id: input.goal_id, title: `建立計劃 v${plan.version}`, reason: input.created_reason ?? 'initial', metadata: { cycle_days: plan.cycle_days } });
  return plan;
}

export function isCycleComplete(plan: Plan): boolean {
  if (!plan.cycle_start_date || plan.daily_schedule.length === 0) return false;
  const today = formatDateInTimeZone(new Date(), getSettings().timezone);
  const dayInCycle = diffCalendarDays(plan.cycle_start_date, today) + 1;
  return dayInCycle > plan.cycle_days;
}

export function setReplanPending(goalId: string, pending: boolean): void {
  const db = getDb();
  db.prepare('UPDATE plans SET replan_pending = ? WHERE goal_id = ? AND is_active = 1').run(pending ? 1 : 0, goalId);
}

export function getReplanPending(): { goal_id: string; created_reason: string }[] {
  const db = getDb();
  return db.prepare('SELECT goal_id, created_reason FROM plans WHERE replan_pending = 1 AND is_active = 1').all() as { goal_id: string; created_reason: string }[];
}

export function updateTaskTemplatePool(goalId: string, pool: TaskTemplate[]): void {
  const db = getDb();
  db.prepare('UPDATE plans SET task_template_pool = ? WHERE goal_id = ? AND is_active = 1').run(JSON.stringify(pool), goalId);
}
