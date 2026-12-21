from policy import MAX_AGE, MIN_FORECAST_FRACTION, WEEK_SECONDS

ALERT_STEPS = (85, 90, 95)
FORECAST_BASIS = 'calendar-week'


def weekly_forecast(window, stamp, now):
    reset = window['resetsAt']
    elapsed = stamp - (reset - WEEK_SECONDS)
    if not 0 <= now - stamp <= MAX_AGE or now >= reset:
        return None
    if elapsed < WEEK_SECONDS * MIN_FORECAST_FRACTION:
        return None
    burn_per_hour = window['usedPct'] / (elapsed / 3600)
    return round(burn_per_hour * (WEEK_SECONDS / 3600), 1), burn_per_hour


def step_reached(forecast):
    return max((step for step in ALERT_STEPS if forecast >= step), default=None)


def pace_alerts(providers, seen, now):
    lines, seen = [], dict(seen)
    for provider_key, decision in sorted(providers.items()):
        history = decision.get('history') or []
        if not history:
            continue
        latest = history[-1]
        for window_key, window in sorted(latest['windows'].items()):
            if not window_key.startswith('weekly'):
                continue
            estimate = weekly_forecast(window, latest['ts'], now)
            if estimate is None:
                continue
            forecast, burn = estimate
            step = step_reached(forecast)
            if step is None:
                continue
            seen_key = f'{provider_key}/{window_key}'
            last = seen.get(seen_key)
            if (last and last.get('basis') == FORECAST_BASIS and
                    abs(last['resetsAt'] - window['resetsAt']) < 2 and last['step'] >= step):
                continue
            seen[seen_key] = {'step': step, 'resetsAt': window['resetsAt'], 'basis': FORECAST_BASIS}
            hours_left = (window['resetsAt'] - latest['ts']) / 3600
            lines.append(f"{provider_key} {window_key}: forecast {forecast}% at reset (past {step}%), "
                         f"used {window['usedPct']}%, weekly average {burn:.2f}%/h, {hours_left:.1f} h to reset")
    return lines, seen
