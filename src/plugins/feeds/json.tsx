import type { Hono } from 'hono';
import { z } from 'zod';
import { dailyTotals, zonedDays, type HistorySegment } from '../../core/history.js';
import type { HubState } from '../../core/hub.js';
import { defineOutput, type OutputContext, type PanelProps } from '../../core/plugin.js';
import { createFeedAccess, FeedLinkCard, parseHistoryQuery } from './shared.js';

const PUBLISH = 'What to publish';

const configSchema = z.object({
  mode: z.enum(['history', 'live']).default('history').meta({
    title: 'Publish', group: PUBLISH, widget: 'segmented',
    labels: { history: 'Past activity', live: 'Current activity' },
    description: 'Past activity from your history, or what the Hub has selected right now.',
  }),
  days: z.number().int().min(1).max(3650).default(90).meta({
    title: 'Days of history', group: PUBLISH, showIf: { field: 'mode', equals: 'history' },
    description: 'Calendar days to include, counting today. Nothing older is published, even when asked for. History older than your retention period is already deleted.',
  }),
  detail: z.enum(['activities', 'daily']).default('activities').meta({
    title: 'Detail', group: PUBLISH, widget: 'segmented', showIf: { field: 'mode', equals: 'history' },
    labels: { activities: 'Each activity', daily: 'Daily totals only' },
    description: 'Every recorded activity with its title, or only time spent watching, listening and playing each day.',
  }),
  includeDisplayed: z.boolean().default(true).meta({
    title: 'Include what outputs showed', group: PUBLISH, showIf: { field: 'mode', equals: 'history' },
    description: 'Adds `outputSegments` (when each output showed which activity), or `displayed` time to daily totals.',
  }),
});

type Config = z.infer<typeof configSchema>;

function createJsonFeed(ctx: OutputContext<Config>) {
  const access = createFeedAccess(ctx, 'json-feed', { file: 'history.json' });
  const labelled = (items: HistorySegment[]) => items.map((item) => ({ ...item, sourceLabel: ctx.history!.label(item.sourceId) }));
  let hub: HubState | undefined;

  const live = () => {
    const selected = hub?.paused ? null : hub?.selected ?? null;
    return {
      generatedAt: Date.now(),
      timeZone: ctx.history!.timeZone(),
      reason: hub?.paused ? 'Publishing is paused' : hub?.selectionReason ?? 'No active source',
      activity: selected && {
        sourceId: selected.sourceId,
        sourceLabel: ctx.history!.label(selected.sourceId),
        changedAt: selected.changedAt,
        ...selected.activity,
      },
    };
  };

  const past = (query: ReturnType<typeof parseHistoryQuery>) => {
    const history = ctx.history!;
    const now = Date.now();
    const timeZone = history.timeZone();
    const days = zonedDays(now, ctx.config.days, timeZone);
    const from = Math.max(days[0]!.startAt, query.from ?? -Infinity);
    const to = Math.min(now, query.to ?? Infinity);
    const window = { from, to: Math.max(from, to), sourceId: query.sourceId };
    if (ctx.config.detail === 'daily') {
      const items = history.query({ ...window, scope: ctx.config.includeDisplayed ? 'all' : 'source' });
      // Days keep their calendar bounds, except where the request's from and to cut them short.
      const inWindow = days.filter((day) => day.endAt > window.from && day.startAt < window.to)
        .map((day) => ({ ...day, startAt: Math.max(day.startAt, window.from), endAt: Math.min(day.endAt, query.to ?? Infinity) }));
      return {
        generatedAt: now, timeZone, from: window.from, to: window.to,
        days: dailyTotals(items, inWindow, now).map(({ displayed, ...day }) => (
          ctx.config.includeDisplayed ? { ...day, displayed } : day
        )),
      };
    }
    return {
      generatedAt: now, timeZone, from: window.from, to: window.to,
      segments: labelled(history.query({ ...window, scope: 'source' })),
      ...(ctx.config.includeDisplayed ? { outputSegments: labelled(history.query({ ...window, scope: 'output' })) } : {}),
    };
  };

  return {
    start() {},
    stop() {},
    onState(state: HubState) {
      hub = state;
    },
    status: () => access.status(),
    routes: (app: Hono) => access.routes(app),
    publicRoutes(app: Hono) {
      app.get('/history.json', (c) => {
        const denied = access.guard(c);
        if (denied) return denied;
        if (ctx.config.mode === 'live') return c.json(live());
        let query;
        try {
          query = parseHistoryQuery(c.req.query());
        } catch (error) {
          return c.json({ error: (error as Error).message }, 400);
        }
        return c.json(past(query));
      });
    },
    panel(props: PanelProps) {
      const description = ctx.config.mode === 'live'
        ? 'For scripts, bots and dashboards. Returns the activity the Hub has selected right now, or null.'
        : ctx.config.detail === 'daily'
          ? 'For scripts, bots and dashboards. Returns time per kind for each day, in milliseconds. Add from and to (ISO dates or epoch milliseconds) or sourceId to narrow it.'
          : 'For scripts, bots and dashboards. Add from and to (ISO dates or epoch milliseconds) or sourceId to narrow it.';
      return <FeedLinkCard access={access} props={props} title="JSON link" description={description} routeBase={ctx.routeBase} />;
    },
  };
}

export const jsonFeedPlugin = defineOutput({
  id: 'json-feed',
  name: 'JSON feed',
  description: 'Publishes your current activity, past activity or daily totals as JSON at a secret link, for scripts, bots and dashboards.',
  publishes: 'history',
  multiple: true,
  configSchema,
  create: createJsonFeed,
});
