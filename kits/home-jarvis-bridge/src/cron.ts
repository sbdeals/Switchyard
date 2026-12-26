const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
const weekdays = 'SUN MON TUE WED THU FRI SAT'.split(' ');

function field(source: string, min: number, max: number, names: string[] = []) {
  const values = new Set<number>();
  function parse(text: string) {
    const value = /^\d+$/.test(text) ? Number(text) : names.indexOf(text.toUpperCase()) + min;
    if (value < min || value > max) throw new Error('Invalid cron value');
    return value;
  }

  for (const item of source.split(',')) {
    const [base, step, ...rest] = item.split('/');
    const stride = step === undefined ? 1 : Number(step);
    if (rest.length || (step !== undefined && !/^\d+$/.test(step)) || stride < 1 || stride > max - min + 1) {
      throw new Error('Invalid cron step');
    }
    const [start, end, ...extra] = base.split('-');
    const first = base === '*' ? min : parse(start);
    const last = end !== undefined ? parse(end) : base === '*' || step ? max : first;
    if (extra.length || first > last) throw new Error('Invalid cron range');
    for (let i = first; i <= last; i += stride) values.add(i);
  }
  return values;
}

/** Five-field cron, in the process time zone. Both 0 and 7 mean Sunday. */
export function parseCron(expression: string): (date: Date) => boolean {
  if (expression.length > 160 || /[\p{Cc}\u2028\u2029]/u.test(expression)) throw new Error('Invalid cron expression');
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('Expected five cron fields');
  const [min, hour, dom, month, dow] = fields;
  const minutes = field(min, 0, 59);
  const hours = field(hour, 0, 23);
  const days = field(dom, 1, 31);
  const monthsOfYear = field(month, 1, 12, months);
  const daysOfWeek = field(dow, 0, 7, weekdays);
  if (daysOfWeek.has(7)) daysOfWeek.add(0);
  return date => {
    const day = days.has(date.getDate());
    const weekday = daysOfWeek.has(date.getDay());
    const matchesDay = dom.startsWith('*') || dow.startsWith('*') ? day && weekday : day || weekday;
    return matchesDay && monthsOfYear.has(date.getMonth() + 1) &&
      hours.has(date.getHours()) && minutes.has(date.getMinutes());
  };
}

export function validCron(value: string) {
  try {
    parseCron(value);
    return true;
  } catch {
    return false;
  }
}
