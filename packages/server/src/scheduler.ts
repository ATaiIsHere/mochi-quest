import cron from 'node-cron';
import { getTodayTasks, getSkipRateLast3Days } from './db/queries/tasks.js';
import { updateStreakOnSkip } from './db/queries/streaks.js';
import { listGoals } from './db/queries/goals.js';
import { getActivePlan, isCycleComplete } from './db/queries/plans.js';
import { getSettings } from './db/queries/settings.js';
import { checkAndTriggerReplan, triggerReplan } from './db/queries/replan.js';
import { emitEvent } from './events.js';
import { getDb } from './db/schema.js';
import { addDaysToDateString, diffCalendarDays, formatDateInTimeZone } from './db/date-utils.js';

let scheduledTask: cron.ScheduledTask | null = null;

export function startScheduler(): void {
  const settings = getSettings();
  const [hour, minute] = settings.daily_check_time.split(':').map(Number);

  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }

  scheduledTask = cron.schedule(`${minute ?? 0} ${hour ?? 4} * * *`, () => {
    runSystemCheck().catch(err => console.error('[scheduler] daily-check error:', err));
  }, {
    timezone: settings.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  console.log(`[scheduler] Daily check scheduled at ${settings.daily_check_time}`);
}

export async function runSystemCheck(): Promise<void> {
  const db = getDb();
  const settings = getSettings();
  const today = formatDateInTimeZone(new Date(), settings.timezone);
  const yesterday = addDaysToDateString(today, -1);
  const activeGoals = listGoals('active');
  const goalsChecked: string[] = [];

  for (const goal of activeGoals) {
    // Update streak if yesterday's daily tasks weren't all completed
    const { count: completedCount } = db.prepare(
      `SELECT COUNT(*) as count FROM tasks WHERE goal_id=? AND task_type='daily' AND due_date=? AND status='completed'`
    ).get(goal.id, yesterday) as { count: number };

    const { count: totalCount } = db.prepare(
      `SELECT COUNT(*) as count FROM tasks WHERE goal_id=? AND task_type='daily' AND due_date=?`
    ).get(goal.id, yesterday) as { count: number };

    if (totalCount > 0 && completedCount < totalCount) {
      updateStreakOnSkip(goal.id);
    }

    // Check if cycle is complete
    const plan = getActivePlan(goal.id);
    if (plan && isCycleComplete(plan) && !plan.replan_pending) {
      triggerReplan(goal.id, 'cycle_complete');
    } else if (plan && !plan.replan_pending) {
      // Run comprehensive replan check (skip rate + optional completion)
      checkAndTriggerReplan(goal.id, 'daily_check');
    }

    goalsChecked.push(goal.id);
  }

  // Allocate today's tasks (no-op if already allocated)
  getTodayTasks();

  // Build per-goal metrics for event payload
  const perGoal = goalsChecked.map(goalId => {
    const plan = getActivePlan(goalId);
    const skip_rate_3d = getSkipRateLast3Days(goalId);
    let cycle_day = 0;
    let cycle_days = 0;
    if (plan?.cycle_start_date) {
      cycle_day = diffCalendarDays(plan.cycle_start_date, today) + 1;
      cycle_days = plan.cycle_days;
    }
    return { goal_id: goalId, skip_rate_3d, cycle_day, cycle_days };
  });

  emitEvent('daily_check_ran', {
    title: '每日排程執行',
    reason: `goals: ${goalsChecked.length}`,
    metadata: { goals_checked: goalsChecked.length, per_goal: perGoal },
  });

  console.log(`[scheduler] Daily check complete. ${activeGoals.length} goals checked.`);
}

export function stopScheduler(): void {
  scheduledTask?.stop();
  scheduledTask = null;
}
