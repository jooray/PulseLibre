// Port of support-widget spec/engine.mjs (the in-app support ask). Pure functions: no I/O, no network, no clock.
// It must pass support/engine-vectors.json (a copy of the spec vectors), see __tests__/supportEngine.test.js.
// State: { activeDays, lastActiveDay, actions, asks, lastAskDay, supporter, declined }, days are local ISO dates.

export const DEFAULT_TRIGGER = { minDays: 3, minActions: 3, cooldownDays: [14, 45], maxAsks: 3 };

export const initialState = () => ({
  activeDays: 0,
  lastActiveDay: null,
  actions: 0,
  asks: 0,
  lastAskDay: null,
  supporter: false,
  declined: false,
});

const dayNumber = iso => {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
};
export const daysBetween = (fromIso, toIso) => dayNumber(toIso) - dayNumber(fromIso);

/** Local calendar day as ISO date. */
export const localDay = (date = new Date()) => {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
};

export const onLaunch = (s, today) =>
  s.lastActiveDay === today ? s : { ...s, activeDays: s.activeDays + 1, lastActiveDay: today };
export const onAction = s => ({ ...s, actions: s.actions + 1 });
export const onShown = (s, today) => ({ ...s, asks: s.asks + 1, lastAskDay: today });
export const onSupportTapped = s => ({ ...s, supporter: true });
export const onDeclined = s => ({ ...s, declined: true });

export const shouldAsk = (s, ctx, trigger = DEFAULT_TRIGGER) => {
  if (s.supporter || s.declined || ctx.isSupporter) return false;
  if (!ctx.momentOfValue || ctx.busy) return false;
  if (s.activeDays < trigger.minDays || s.actions < trigger.minActions) return false;
  if (s.asks >= trigger.maxAsks) return false;
  if (s.asks > 0) {
    const wait = trigger.cooldownDays[Math.min(s.asks - 1, trigger.cooldownDays.length - 1)];
    if (s.lastAskDay === null || daysBetween(s.lastAskDay, ctx.today) < wait) return false;
  }
  return true;
};

/** Corrupt or missing stored state means a fresh start, never a crash and never an early ask. */
export const parseState = raw => {
  try {
    const v = JSON.parse(raw);
    const base = initialState();
    if (!v || typeof v !== 'object') return base;
    const num = x => (Number.isInteger(x) && x >= 0 ? x : null);
    const day = x => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : null);
    if ([v.activeDays, v.actions, v.asks].some(x => num(x) === null)) return base;
    return {
      activeDays: v.activeDays,
      lastActiveDay: day(v.lastActiveDay),
      actions: v.actions,
      asks: v.asks,
      lastAskDay: day(v.lastAskDay),
      supporter: v.supporter === true,
      declined: v.declined === true,
    };
  } catch {
    return initialState();
  }
};

export const CHECKOUT_BASE = 'https://hackyourself.io/support/s/pulselibre';
/** The only things the URL carries: language, theme, placement. No id, no version, nothing else. */
export const checkoutUrl = (ref, isDark) =>
  `${CHECKOUT_BASE}?lang=en&theme=${isDark ? 'dark' : 'light'}&ref=${ref}`;
