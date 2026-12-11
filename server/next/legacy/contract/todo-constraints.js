export function normalizeTodoConstraints(value, patch = false) { const out = {}; for (const k of ['durationMinutes', 'minBlockMinutes']) {
    const v = value[k];
    if (v !== undefined) {
        if (!Number.isSafeInteger(v) || Number(v) < 1 || Number(v) > 10080)
            return null;
        out[k] = v;
    }
} if (out.durationMinutes && out.minBlockMinutes > out.durationMinutes)
    return null; for (const k of ['durationEstimated', 'splitAllowed']) {
    if (value[k] !== undefined) {
        if (typeof value[k] !== 'boolean')
            return null;
        out[k] = value[k];
    }
} if (value.priority !== undefined) {
    if (![1, 2, 3].includes(Number(value.priority)) || typeof value.priority !== 'number')
        return null;
    out.priority = value.priority;
} if (value.deadline !== undefined) {
    if (patch && value.deadline === null)
        out.deadline = null;
    else if (typeof value.deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.deadline) && Number.isFinite(Date.parse(value.deadline)) && new Date(value.deadline).toISOString().slice(0, 10) === value.deadline)
        out.deadline = value.deadline;
    else
        return null;
} if (value.preferredWindow !== undefined) {
    if (patch && value.preferredWindow === null)
        out.preferredWindow = null;
    else if (['morning', 'afternoon', 'evening'].includes(String(value.preferredWindow)))
        out.preferredWindow = value.preferredWindow;
    else if (value.preferredWindow !== 'later')
        return null;
} return out; }
